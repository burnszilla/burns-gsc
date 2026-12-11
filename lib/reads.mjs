// Phase 1a tools: the core read workflow (sites, summary, rows, top lists, drill-downs).
import {
  resolveWindow, resolveComparison, comparisonFields, buildFilters, filterGroup, chooseAggregation, baseBody, readTotals,
  buildCoverage, fetchWarnings, envelope, settledFields, windowFields, badRequest, aiScopeWarnings, AI_SCOPE_NOTE,
} from './contract.mjs';
import { aggregate, normalizeRow, pctChange, delta, posDelta, round } from './metrics.mjs';
import { propertyType } from './platform.mjs';
import { API_PAGE_SIZE, DOCUMENTED_DAILY_ROW_LIMIT, GscError } from './gsc.mjs';

const SORT_FIELDS = ['clicks', 'impressions', 'ctrPercent', 'position'];
const CONCRETE_AGG = new Set(['byPage', 'byProperty']);

const scopeOf = (args) => args.scope || 'overall';
const scopeFields = (scope) => (scope === 'generativeAi' ? { scope, scopeNote: AI_SCOPE_NOTE } : { scope });

function methodLimitsRows(dimensions, scope = 'overall') {
  const limits = [
    `The API returns at most ${API_PAGE_SIZE} rows per request and documents a limit of about ${DOCUMENTED_DAILY_ROW_LIMIT} rows per day per search type; exhausting pagination does not prove every row was returned.`,
    'The API orders rows by clicks (descending) except when grouped by date; any other order is applied only to the rows fetched.',
  ];
  if (dimensions.includes('query')) limits.push('Queries Google anonymizes for privacy never appear as rows; their traffic is in the totals only.');
  if (dimensions.includes('searchAppearance')) limits.push('Search appearance rows overlap, so they are not summed into coverage.');
  if (scope === 'generativeAi') limits.push('Generative AI rows have no position, and Google does not allow them to be grouped or filtered by query.');
  return limits;
}

/** Rethrow the original error behind an unavailable totals read, keeping its retryability. */
function throwTotals(t) {
  if (t.error instanceof GscError) throw t.error;
  throw new GscError(t.reason || 'upstream_error', t.message, { reason: 'totals_unavailable', why: 'The totals read failed.', nextStep: 'Retry, or check siteUrl with list_sites.' });
}

function validateDimensions(dimensions) {
  if (dimensions.includes('searchAppearance') && dimensions.length > 1) {
    throw badRequest('searchAppearance must be the only dimension.', 'Group by searchAppearance alone, then filter other reads (including date) by a searchAppearance value.');
  }
}

/** Shared pipeline for any rows read. */
export async function rowsRead(gsc, tool, args, { dimensions, defaultLimit = 100, extraFilters = [], now } = {}) {
  validateDimensions(dimensions);
  const log = [];
  const searchType = args.searchType || 'web';
  const scope = scopeOf(args);
  const settled = await gsc.settled(args.siteUrl, searchType, log);
  const window = resolveWindow(args, settled, now?.());
  const filters = [...buildFilters(args), ...extraFilters];
  if (scope === 'generativeAi' && (args.sortBy === 'position')) throw badRequest('Generative AI data has no position, so it cannot be sorted by position.', 'Sort by clicks, impressions, or ctrPercent.');
  const requestedAgg = args.aggregationType || chooseAggregation(dimensions, filters, searchType);
  const scanBudget = Math.min(args.scanBudget ?? API_PAGE_SIZE, 100000);
  const limit = args.limit ?? defaultLimit;
  const sortBy = args.sortBy || 'clicks';
  const sortOrder = args.sortOrder || (sortBy === 'position' ? 'asc' : 'desc');
  if (!SORT_FIELDS.includes(sortBy)) throw badRequest(`sortBy must be one of ${SORT_FIELDS.join(', ')}.`);

  const body = baseBody(window, searchType, { dimensions, aggregationType: requestedAgg, scope });
  if (filters.length) body.dimensionFilterGroups = [filterGroup(filters)];
  const fetched = await gsc.fetchRows(args.siteUrl, body, { scanBudget, log, purpose: 'rows' });
  // The denominator must use the aggregation the API actually applied to the rows.
  const rowsAgg = CONCRETE_AGG.has(fetched.responseAggregationType) ? fetched.responseAggregationType
    : (CONCRETE_AGG.has(requestedAgg) ? requestedAgg : chooseAggregation(dimensions, filters, searchType));

  let rows = fetched.rows.map((r) => normalizeRow(r, dimensions));
  const hasDate = dimensions.includes('date');
  const onlyDate = dimensions.length === 1 && hasDate;
  let sortDecl;
  if (hasDate && !args.sortBy) {
    // The API returns date groupings in date order; re-sort explicitly by date, then clicks.
    rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : b.clicks - a.clicks));
    sortDecl = { sortedBy: 'date', sortOrder: 'asc', thenBy: onlyDate ? null : 'clicks', thenOrder: onlyDate ? null : 'desc', sortScope: 'fetchedRows' };
  } else if (sortBy !== 'clicks' || sortOrder !== 'desc') {
    const dir = sortOrder === 'asc' ? 1 : -1;
    rows.sort((a, b) => {
      const av = a[sortBy]; const bv = b[sortBy];
      if (av == null || bv == null) return (av == null) - (bv == null) || b.impressions - a.impressions; // nulls last either way
      return (av - bv) * dir || b.impressions - a.impressions;
    });
    sortDecl = { sortedBy: sortBy, sortOrder, thenBy: 'impressions', thenOrder: 'desc', sortScope: 'fetchedRows' };
  } else if (hasDate) {
    // Explicit clicks sort on a date grouping: the API returned rows in date order, so a
    // truncated fetch is a chronological subset, not the top rows by clicks.
    rows.sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
    sortDecl = { sortedBy: 'clicks', sortOrder: 'desc', thenBy: 'impressions', thenOrder: 'desc', sortScope: 'fetchedRows' };
  } else {
    // The API orders most groupings by clicks, but not search appearance; sort so the declaration holds.
    rows.sort((a, b) => b.clicks - a.clicks || b.impressions - a.impressions);
    const apiOrder = !dimensions.includes('searchAppearance');
    sortDecl = { sortedBy: 'clicks', sortOrder: 'desc', thenBy: 'impressions', thenOrder: 'desc', sortScope: apiOrder ? 'api_order' : 'fetchedRows' };
  }
  const returned = onlyDate ? rows : rows.slice(0, limit);

  const denominator = await readTotals(gsc, args.siteUrl, window, searchType, { filters, aggregationType: rowsAgg, log, purpose: 'denominator totals', scope });
  const siteAgg = chooseAggregation([], [], searchType);
  const siteTotals = (!filters.length && siteAgg === rowsAgg)
    ? denominator
    : await readTotals(gsc, args.siteUrl, window, searchType, { aggregationType: siteAgg, log, purpose: 'site totals (context)', scope });
  const { coverage, coverageUnavailable } = buildCoverage({
    fetchedRows: fetched.rows, returnedRows: returned, denominator, siteTotals,
    stopReason: fetched.stopReason, scanBudget, dimensions, filtered: filters.length > 0, rowsAggregationType: rowsAgg,
  });

  const warnings = [...window.warnings, ...(scope === 'generativeAi' ? aiScopeWarnings(window) : []), ...fetchWarnings(fetched.stopReason, coverage)];
  if (fetched.responseAggregationType && fetched.responseAggregationType !== requestedAgg) {
    warnings.push({ code: 'AGGREGATION_CHANGED', message: `Requested ${requestedAgg}, API answered ${fetched.responseAggregationType}.` });
  }
  const partial = fetched.stopReason === 'scan_budget' || coverage?.compatible === false;
  // The API can return zero-filled rows (for example every date for a query with no data).
  const hasData = returned.some((r) => r.impressions > 0);
  const result = envelope(tool, {
    status: hasData ? (partial ? 'partial' : 'ok') : (partial ? 'partial' : 'empty'),
    siteUrl: args.siteUrl, searchType, ...scopeFields(scope), ...settledFields(settled), ...windowFields(window),
    filters, aggregationType: rowsAgg, requestedAggregationType: requestedAgg, responseAggregationType: fetched.responseAggregationType ?? null,
    listKey: 'rows', ...sortDecl,
    limitApplied: onlyDate ? null : limit,
    rows: returned,
    totalsOfReturnedRows: { ...aggregate(returned), note: 'Sum of the returned rows only. Not a property total.' },
    coverage, ...(coverageUnavailable ? { coverageUnavailable } : {}),
    methodLimits: methodLimitsRows(dimensions, scope),
    warnings,
    requests: log,
  });
  if (!hasData) {
    const hasTraffic = denominator && !denominator.unavailable && denominator.impressions > 0;
    result.emptyBecause = hasTraffic
      ? 'The property has impressions in this window, but no row matched the dimensions and filters (rows may be privacy-suppressed or outside the scan budget).'
      : 'No impressions were recorded for this property, window, search type, and filters.';
    result.nextStep = hasTraffic
      ? 'Loosen the filters, widen the window, or check analyze_row_coverage.'
      : 'Check the siteUrl with list_sites, the searchType, and the window.';
  }
  return result;
}

export async function listSites(gsc) {
  const sites = await gsc.listSites();
  const rows = sites.map((s) => ({
    siteUrl: s.siteUrl, permissionLevel: s.permissionLevel, readable: s.permissionLevel !== 'siteUnverifiedUser', propertyType: propertyType(s.siteUrl),
    // Platform properties (YouTube, Instagram, TikTok, X) carry the platform and the account handle.
    ...(s.platformProperty ? { platform: s.platformProperty.platform ?? null, handle: s.platformProperty.handle ?? null } : {}),
  }))
    .sort((a, b) => (a.siteUrl < b.siteUrl ? -1 : 1));
  return envelope('list_sites', {
    status: rows.length ? 'ok' : 'empty', listKey: 'sites', sortedBy: 'siteUrl', sortOrder: 'asc', sites: rows,
    ...(rows.some((r) => r.propertyType === 'platform') ? { platformNote: 'Platform properties (propertyType platform) are social and video profiles. They report Google Search, Discover and News performance only; sitemaps, URL inspection, URL submits, Core Web Vitals, Crawl Stats and Bing do not apply to them.' } : {}),
    ...(rows.length ? {} : { emptyBecause: 'The service account has no Search Console properties.', nextStep: 'Add the service account as a user on the property in Search Console.' }),
  });
}

export async function getSiteSummary(gsc, args, { now } = {}) {
  const log = [];
  const searchType = args.searchType || 'web';
  const settled = await gsc.settled(args.siteUrl, searchType, log);
  const window = resolveWindow(args, settled, now?.());
  const comparison = resolveComparison(window, args, settled, now?.());
  const filters = buildFilters(args);
  const scope = scopeOf(args);
  const aggregationType = chooseAggregation([], filters, searchType);
  const current = await readTotals(gsc, args.siteUrl, window, searchType, { filters, aggregationType, log, purpose: 'current totals', scope });
  if (current.unavailable) throwTotals(current);
  const prior = await readTotals(gsc, args.siteUrl, comparison, searchType, { filters, aggregationType, log, purpose: 'comparison totals', scope });
  const perDay = (t, d) => (t && !t.unavailable ? { clicks: round(t.clicks / d, 2), impressions: round(t.impressions / d, 2) } : null);
  const sameLength = window.days === comparison.days;
  // With unequal windows every percentage change compares per-day rates.
  const cScale = sameLength ? 1 : 1 / window.days; const pScale = sameLength ? 1 : 1 / comparison.days;
  const changes = prior.unavailable ? null : {
    basis: sameLength ? 'totals' : 'per_day',
    clicksPct: pctChange(current.clicks * cScale, prior.clicks * pScale),
    impressionsPct: pctChange(current.impressions * cScale, prior.impressions * pScale),
    ctrPoints: delta(current.ctrPercent, prior.ctrPercent),
    positionDelta: posDelta(current, prior),
    positionNote: 'positionDelta is current minus comparison, so a positive value is worse.',
  };
  return envelope('get_site_summary', {
    status: current.impressions > 0 ? 'ok' : 'empty',
    siteUrl: args.siteUrl, searchType, ...scopeFields(scope), ...settledFields(settled), ...windowFields(window),
    ...comparisonFields(comparison),
    filters, aggregationType,
    totals: { clicks: current.clicks, impressions: current.impressions, ctrPercent: current.ctrPercent, position: current.position, perDay: perDay(current, window.days) },
    comparisonTotals: prior.unavailable ? null : { clicks: prior.clicks, impressions: prior.impressions, ctrPercent: prior.ctrPercent, position: prior.position, perDay: perDay(prior, comparison.days) },
    ...(prior.unavailable ? { comparisonUnavailable: prior.message } : {}),
    changes,
    ...(current.impressions > 0 ? {} : { emptyBecause: 'No impressions in this window for this search type and filters.', nextStep: 'Check siteUrl and searchType, or widen the window.' }),
    warnings: [...window.warnings, ...comparison.warnings, ...(scope === 'generativeAi' ? [...aiScopeWarnings(window), ...aiScopeWarnings(comparison, 'comparison window')] : [])], requests: log,
  });
}

export const queryTopQueries = (gsc, a, o) => rowsRead(gsc, 'query_top_queries', a, { ...o, dimensions: ['query'], defaultLimit: 50 });
export const queryTopPages = (gsc, a, o) => rowsRead(gsc, 'query_top_pages', a, { ...o, dimensions: ['page'], defaultLimit: 50 });

export function querySearchAnalytics(gsc, a, o) {
  const dims = a.dimensions?.length ? a.dimensions : ['query'];
  return rowsRead(gsc, 'query_search_analytics', a, { ...o, dimensions: dims, defaultLimit: 1000 });
}

const ZERO_DAY_NOTE = 'The API omits days with no impressions. On settled days a missing date means no recorded impressions; after settledThrough it can mean the day is not processed yet.';

/** Daily series for one page (and optionally one query): the drill-down. */
export async function getPagePerformance(gsc, a, o) {
  if (!a.pageUrl) throw badRequest('pageUrl is required.');
  const extra = [{ dimension: 'page', operator: 'equals', expression: a.pageUrl }];
  if (a.query) extra.push({ dimension: 'query', operator: 'equals', expression: a.query });
  const r = await rowsRead(gsc, 'get_page_performance', a, { ...o, dimensions: ['date'], extraFilters: extra });
  r.subject = { pageUrl: a.pageUrl, query: a.query ?? null };
  r.windowTotals = r.coverage?.denominator ?? null;
  r.zeroDayNote = ZERO_DAY_NOTE;
  return r;
}

export async function getQueryPerformance(gsc, a, o) {
  if (!a.query) throw badRequest('query is required.');
  const extra = [{ dimension: 'query', operator: 'equals', expression: a.query }];
  if (a.pageUrl) extra.push({ dimension: 'page', operator: 'equals', expression: a.pageUrl });
  const r = await rowsRead(gsc, 'get_query_performance', a, { ...o, dimensions: ['date'], extraFilters: extra });
  r.subject = { query: a.query, pageUrl: a.pageUrl ?? null };
  r.windowTotals = r.coverage?.denominator ?? null;
  r.zeroDayNote = ZERO_DAY_NOTE;
  return r;
}
