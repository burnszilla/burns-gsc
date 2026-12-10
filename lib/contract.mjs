import { RE2JS } from 're2js';
// Response contract: windows, settled annotation, filters, coverage, envelopes, errors.
import { addDays, dateRange, daysBetween, isIsoDate, todayPacific } from './dates.mjs';
import { GscError } from './gsc.mjs';
import { comparisonEventWarnings } from './calendar.mjs';
import { aggregate, share, round } from './metrics.mjs';

export const CONTRACT_VERSION = '1';
export const SEARCH_TYPES = ['web', 'image', 'video', 'news', 'discover', 'googleNews', 'webMultimodal'];
export const FILTER_OPERATORS = ['equals', 'contains', 'notEquals', 'notContains', 'includingRegex', 'excludingRegex'];
export const FILTER_DIMENSIONS = ['query', 'page', 'country', 'device', 'searchAppearance', 'brandedClassification'];
export const BRANDED_VALUES = ['BRANDED', 'NON_BRANDED'];
export const BRANDED_DATA_START = '2026-02-21';
export const LIST_DIMENSIONS = ['country', 'device'];
export const RESULT_SCOPES = ['overall', 'generativeAi'];
export const AI_DATA_START = '2026-05-18';
// Discover and Google News do not support byProperty aggregation.
const BY_PAGE_ONLY_TYPES = new Set(['discover', 'googleNews']);

export function badRequest(message, nextStep) {
  return new GscError('bad_request', message, { reason: 'invalid_arguments', why: message, nextStep });
}

/**
 * Resolve the analysis window. Defaults to `days` (28) ending on settledThrough.
 * Never clamps: days past settledThrough are reported as partialDays.
 */
export function resolveWindow({ startDate, endDate, days }, settled, now = new Date()) {
  const warnings = [];
  const n = days ?? 28;
  if (!Number.isInteger(n) || n < 1 || n > 486) throw badRequest('days must be an integer from 1 to 486.', 'Pass days between 1 and 486, or explicit dates.');
  for (const [k, v] of [['startDate', startDate], ['endDate', endDate]]) {
    if (v !== undefined && v !== null && !isIsoDate(v)) throw badRequest(`${k} must be a real date in YYYY-MM-DD format.`, 'Omit the date to use the latest settled window.');
  }
  const today = todayPacific(now);
  let endSource = 'requested';
  let end = endDate;
  if (!end) {
    if (startDate) { end = settled.settledThrough ?? addDays(today, -3); }
    else if (settled.settledThrough) { end = settled.settledThrough; endSource = 'settledThrough'; }
    else {
      end = addDays(today, -3); endSource = 'fallback_today_minus_3';
      warnings.push({ code: 'SETTLED_UNKNOWN', message: 'No settled boundary is known, so the window ends 3 days before today (Pacific). Recent days may be incomplete.' });
    }
    if (startDate) endSource = settled.settledThrough ? 'settledThrough' : 'fallback_today_minus_3';
  }
  const start = startDate || addDays(end, -(n - 1));
  if (start > end) throw badRequest(`startDate ${start} is after endDate ${end}.`, 'Swap the dates or omit one.');
  if (end > today) throw badRequest(`endDate ${end} is in the future (today is ${today} Pacific).`, 'End on or before today.');
  const oldest = addDays(today, -486);
  if (start < oldest) warnings.push({ code: 'BEYOND_RETENTION', message: `Search Console keeps about 16 months; data before ${oldest} may be missing, not zero.` });

  let partialDays = [];
  if (settled.settledThrough) {
    partialDays = dateRange(start, end).filter((d) => d > settled.settledThrough);
    if (partialDays.length) {
      warnings.push({ code: 'PARTIAL_DAYS', message: `Window includes ${partialDays.length} day(s) after settledThrough ${settled.settledThrough} (${partialDays[0]} to ${partialDays.at(-1)}). Those days read low until Search Console finishes processing them. End on ${settled.settledThrough} for settled data only.` });
    }
  } else {
    partialDays = null;
  }
  // Read fresh days only when the window reaches them; otherwise final data.
  const dataState = (partialDays === null || partialDays.length) ? 'all' : 'final';
  return { startDate: start, endDate: end, days: daysBetween(start, end), endSource, partialDays, dataState, warnings };
}

/**
 * Comparison window: explicit dates, or the same-length period immediately before.
 * Both windows get the same dataState ("all" if either reaches past settledThrough or the
 * boundary is unknown), so identical dates always read identical data. Mutates window.dataState.
 */
export function resolveComparison(window, { comparisonStartDate, comparisonEndDate }, settled, now = new Date()) {
  let startDate; let endDate; let source;
  if (comparisonStartDate || comparisonEndDate) {
    if (!comparisonStartDate || !comparisonEndDate) throw badRequest('Pass both comparisonStartDate and comparisonEndDate, or neither.');
    for (const v of [comparisonStartDate, comparisonEndDate]) if (!isIsoDate(v)) throw badRequest('Comparison dates must be real dates in YYYY-MM-DD format.');
    if (comparisonStartDate > comparisonEndDate) throw badRequest('comparisonStartDate is after comparisonEndDate.');
    startDate = comparisonStartDate; endDate = comparisonEndDate; source = 'requested';
  } else {
    endDate = addDays(window.startDate, -1);
    startDate = addDays(endDate, -(window.days - 1));
    source = 'prior_same_length';
  }
  const today = todayPacific(now);
  if (endDate > today) throw badRequest(`comparisonEndDate ${endDate} is in the future (today is ${today} Pacific).`);
  const warnings = [];
  if (startDate < addDays(today, -486)) warnings.push({ code: 'COMPARISON_BEYOND_RETENTION', message: 'The comparison window starts beyond the roughly 16 months Search Console keeps; missing days are not zero.' });
  let partialDays = null;
  if (settled?.settledThrough) {
    partialDays = dateRange(startDate, endDate).filter((d) => d > settled.settledThrough);
    if (partialDays.length) warnings.push({ code: 'COMPARISON_PARTIAL_DAYS', message: `The comparison window includes ${partialDays.length} day(s) after settledThrough ${settled.settledThrough}.` });
  }
  const needsAll = window.dataState === 'all' || partialDays === null || partialDays.length > 0;
  const dataState = needsAll ? 'all' : 'final';
  window.dataState = dataState;
  warnings.push(...comparisonEventWarnings(window, { startDate, endDate }));
  return { startDate, endDate, days: daysBetween(startDate, endDate), source, dataState, partialDays, warnings };
}

export function comparisonFields(c) {
  return { comparison: { startDate: c.startDate, endDate: c.endDate, days: c.days, source: c.source, dataState: c.dataState, partialDays: c.partialDays } };
}

/** Build dimensionFilterGroups from [{dimension, operator, expression}] plus convenience filters. */
/**
 * Search Console silently returns no rows for a regex it cannot parse, so parse it first with
 * re2js, a JavaScript port of RE2 (the syntax Search Console uses).
 */
/**
 * Rewrite the few constructs where re2js and RE2 disagree, token by token so quoting and escaped
 * backslashes are respected: \C (any byte) is valid RE2 but unknown to re2js; \p{LC} is accepted by
 * re2js but not by RE2. Text inside \Q...\E is literal and left alone.
 */
function re2jsCompatible(expression) {
  let out = ''; let i = 0;
  while (i < expression.length) {
    if (expression.startsWith('\\Q', i)) {
      const end = expression.indexOf('\\E', i + 2);
      const stop = end === -1 ? expression.length : end + 2;
      out += expression.slice(i, stop); i = stop; continue;
    }
    if (expression[i] === '\\' && i + 1 < expression.length) {
      const next = expression[i + 1];
      if (next === 'C') { out += '.'; i += 2; continue; }
      if ((next === 'p' || next === 'P') && /^\{\^?L[C&]\}/.test(expression.slice(i + 2))) {
        throw badRequest('Invalid RE2 regex: the \\p{LC} class is not supported by RE2.', 'Fix the pattern. Search Console uses RE2 syntax.');
      }
      out += expression.slice(i, i + 2); i += 2; continue;
    }
    out += expression[i]; i += 1;
  }
  return out;
}

export function checkRe2(expression) {
  const rewritten = re2jsCompatible(expression);
  try { RE2JS.compile(rewritten); } catch (e) {
    throw badRequest(`Invalid RE2 regex: ${e.message}`, 'Fix the pattern. Search Console uses RE2 syntax: no lookahead, lookbehind, or backreferences, and repeat counts up to 1000.');
  }
}

export function buildFilters({ filters = [], country, device, countries, devices, branded } = {}) {
  const out = [];
  for (const f of filters) {
    if (!FILTER_DIMENSIONS.includes(f.dimension)) throw badRequest(`Filter dimension must be one of ${FILTER_DIMENSIONS.join(', ')}.`);
    const operator = f.operator || 'equals';
    if (!FILTER_OPERATORS.includes(operator)) throw badRequest(`Filter operator must be one of ${FILTER_OPERATORS.join(', ')}.`);
    if (typeof f.expression !== 'string' || !f.expression) throw badRequest('Each filter needs a non-empty expression.');
    if (operator === 'includingRegex' || operator === 'excludingRegex') checkRe2(f.expression);
    if (f.dimension === 'brandedClassification') {
      if (operator !== 'equals') throw badRequest('brandedClassification supports only the equals operator.', 'Use equals with BRANDED or NON_BRANDED.');
      if (!BRANDED_VALUES.includes(f.expression.toUpperCase())) throw badRequest('brandedClassification must be BRANDED or NON_BRANDED.');
      out.push({ dimension: f.dimension, operator, expression: f.expression.toUpperCase() });
      continue;
    }
    out.push({ dimension: f.dimension, operator, expression: f.expression });
  }
  if (country) out.push({ dimension: 'country', operator: 'equals', expression: country.toLowerCase() });
  if (device) out.push({ dimension: 'device', operator: 'equals', expression: device.toUpperCase() });
  if (branded) {
    if (out.some((f) => f.dimension === 'brandedClassification')) throw badRequest('Pass branded or a brandedClassification filter, not both.');
    out.push({ dimension: 'brandedClassification', operator: 'equals', expression: String(branded).toUpperCase() });
  }
  // Filter lists: exact-match multi-value filters (Google supports country and device only).
  for (const [dimension, values, norm] of [['country', countries, (v) => v.toLowerCase()], ['device', devices, (v) => v.toUpperCase()]]) {
    if (!values?.length) continue;
    if (out.some((f) => f.dimension === dimension)) throw badRequest(`${dimension} cannot be filtered with both a single filter and a list in one request (a Google rule).`, `Put every ${dimension} value in the list instead.`);
    out.push({ dimension, expressions: [...new Set(values.map(norm))] });
  }
  return out;
}

/** One AND group from the built filters: single filters and filter lists go in their own fields. */
export function filterGroup(filters) {
  const single = filters.filter((f) => !f.expressions);
  const lists = filters.filter((f) => f.expressions);
  return { groupType: 'and', ...(single.length ? { filters: single } : {}), ...(lists.length ? { filterLists: lists } : {}) };
}

/**
 * Aggregation for a read. byPage when rows are grouped or filtered by page, or the search type
 * does not support byProperty; byProperty otherwise. The same value is used for the denominator.
 */
export function chooseAggregation(dimensions = [], filters = [], searchType = 'web') {
  if (BY_PAGE_ONLY_TYPES.has(searchType)) return 'byPage';
  if (dimensions.includes('page') || filters.some((f) => f.dimension === 'page')) return 'byPage';
  // Google aggregates search appearance by page and rejects byProperty for it.
  if (dimensions.includes('searchAppearance') || filters.some((f) => f.dimension === 'searchAppearance')) return 'byPage';
  return 'byProperty';
}

export function baseBody(window, searchType, extra = {}) {
  const { scope, ...rest } = extra;
  const body = { startDate: window.startDate, endDate: window.endDate, type: searchType, dataState: window.dataState, ...rest };
  // Send scope only for generative AI reads, so every existing request stays byte-identical.
  if (scope && scope !== 'overall') body.scope = scope;
  return body;
}

/** Warnings for a generative AI read: data starts May 18, 2026 and has no position. */
export function aiScopeWarnings(window, label = 'window') {
  const w = [];
  if (window.startDate < AI_DATA_START) {
    w.push({ code: 'AI_DATA_START', message: `Generative AI data starts ${AI_DATA_START}. Days in the ${label} before that read as zero but are not measured.` });
  }
  return w;
}

export const AI_SCOPE_NOTE = 'scope generativeAi counts clicks and impressions from AI Overviews, AI Mode and other generative AI features in Google Search (and Discover). Google does not report position, query, search appearance or branded classification for it. Overall data already includes these AI clicks and impressions.';

/**
 * Read totals for a window with no dimensions. Returns null with a reason on failure.
 */
export async function readTotals(gsc, siteUrl, window, searchType, { filters = [], aggregationType, log, purpose, scope }) {
  const body = baseBody(window, searchType, { aggregationType, scope });
  if (filters.length) body.dimensionFilterGroups = [filterGroup(filters)];
  try {
    const data = await gsc.query(siteUrl, { ...body, rowLimit: 1 }, log, purpose);
    const row = data.rows?.[0];
    const t = row ? aggregate([row]) : { clicks: 0, impressions: 0, ctrPercent: null, position: null };
    const res = { ...t, aggregationType: data.responseAggregationType ?? aggregationType, filtered: filters.length > 0 };
    Object.defineProperty(res, 'positionRaw', { value: t.positionRaw ?? null, enumerable: false });
    return res;
  } catch (e) {
    return { unavailable: true, reason: e.code || 'error', message: e.message, error: e };
  }
}

/**
 * Coverage of returned rows against a compatible denominator (same window, type, dataState,
 * filters, aggregation). The unaccounted share mixes privacy suppression, upstream omissions,
 * and this tool's own scan budget; its attribution is unknown.
 */
export function buildCoverage({ fetchedRows, returnedRows, denominator, siteTotals, stopReason, scanBudget, dimensions = [], filtered, rowsAggregationType }) {
  if (!denominator || denominator.unavailable) {
    return { coverage: null, coverageUnavailable: denominator?.message || 'Totals could not be read.' };
  }
  const fetched = aggregate(fetchedRows);
  const returned = aggregate(returnedRows);
  const nonAdditive = dimensions.includes('searchAppearance');
  const aggMismatch = !!(rowsAggregationType && denominator.aggregationType && rowsAggregationType !== denominator.aggregationType);
  let clicksCovered = share(fetched.clicks, denominator.clicks);
  let impressionsCovered = share(fetched.impressions, denominator.impressions);
  const exceeds = clicksCovered > 1.001 || impressionsCovered > 1.001;
  const compatible = !aggMismatch && !exceeds && !nonAdditive;
  const reasons = [];
  if (aggMismatch) reasons.push(`rows were aggregated ${rowsAggregationType} but the totals ${denominator.aggregationType}`);
  if (exceeds) reasons.push('fetched rows exceed the denominator');
  if (nonAdditive) reasons.push('search appearance rows overlap (one impression can carry several appearances), so they do not add up to distinct traffic');
  let returnedClicksShare = share(returned.clicks, denominator.clicks);
  if (!compatible) { clicksCovered = null; impressionsCovered = null; returnedClicksShare = null; }
  const cov = {
    scope: filtered ? 'filtered' : 'property',
    denominator: { clicks: denominator.clicks, impressions: denominator.impressions, ctrPercent: denominator.ctrPercent, position: denominator.position, aggregationType: denominator.aggregationType, filtered: !!filtered },
    siteTotals: siteTotals && !siteTotals.unavailable ? { clicks: siteTotals.clicks, impressions: siteTotals.impressions, ctrPercent: siteTotals.ctrPercent, position: siteTotals.position, aggregationType: siteTotals.aggregationType } : null,
    dimensions,
    rowsAggregationType: rowsAggregationType ?? null,
    rowsFetched: fetchedRows.length,
    rowsReturned: returnedRows.length,
    rowsTotal: null,
    stopReason,
    scanBudget,
    fetched: { clicks: fetched.clicks, impressions: fetched.impressions, additive: !nonAdditive },
    returned: { clicks: returned.clicks, impressions: returned.impressions },
    clicksCovered,
    impressionsCovered,
    returnedClicksShare,
    unaccountedClicksShare: clicksCovered === null ? null : round(Math.max(0, 1 - clicksCovered), 4),
    unaccountedAttribution: 'unknown: privacy-suppressed queries, rows Google does not return, and rows past the scan budget are not separable here',
    compatible,
    note: 'Quote totals from coverage.denominator (or coverage.siteTotals), never from summed rows. Shares are 0-1 fractions.',
  };
  if (!compatible) cov.compatibilityNote = `Shares are null because ${reasons.join('; ')}.`;
  if (filtered) cov.filterNote = 'Query filters exclude anonymized queries from the denominator, so filtered totals can be lower than the unfiltered property total for the same pages.';
  if (stopReason === 'scan_budget') cov.budgetNote = `Stopped at the scan budget of ${scanBudget} rows; more rows may exist.`;
  return { coverage: cov };
}

/** Warnings for a rows fetch that stopped early or a coverage that is invalid. */
export function fetchWarnings(stopReason, coverage) {
  const w = [];
  if (stopReason === 'scan_budget') w.push({ code: 'SCAN_BUDGET', message: 'Fetching stopped at the scan budget; results cover only the fetched rows. Raise scanBudget for more.' });
  if (coverage && coverage.compatible === false) w.push({ code: 'COVERAGE_INVALID', message: coverage.compatibilityNote });
  return w;
}

/** Standard success envelope. */
export function envelope(tool, fields) {
  const warnings = fields.warnings || [];
  return {
    contractVersion: CONTRACT_VERSION,
    tool,
    status: fields.status || 'ok',
    dataSource: 'api',
    ...fields,
    warnings,
  };
}

export function settledFields(settled) {
  return {
    settledThrough: settled.settledThrough,
    firstIncompleteDate: settled.firstIncompleteDate,
    settledSource: settled.source,
    dateBasis: settled.dateBasis,
    ...(settled.note ? { settledNote: settled.note } : {}),
  };
}

export function windowFields(window) {
  return {
    window: { startDate: window.startDate, endDate: window.endDate, days: window.days, endSource: window.endSource, dataState: window.dataState },
    partialDays: window.partialDays,
  };
}

/** MCP tool result for success. */
export function toMcp(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }], structuredContent: result };
}

/** MCP tool result for a refusal or failure: "code: message", then JSON detail. */
export function toMcpError(err, tool, update = null) {
  const e = err instanceof GscError ? err : new GscError('internal_error', err?.message || String(err), { reason: 'unexpected' });
  const detail = { contractVersion: CONTRACT_VERSION, tool, status: 'error', code: e.code, message: e.message, reason: e.reason ?? null, why: e.why ?? null, nextStep: e.nextStep ?? null, retryable: !!e.retryable, googleReason: e.googleReason ?? null, ...(update ? { warnings: [update] } : {}) };
  return { isError: true, content: [{ type: 'text', text: `${e.code}: ${e.message}` }, { type: 'text', text: JSON.stringify(detail) }] };
}
