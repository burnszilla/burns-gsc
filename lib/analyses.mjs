// Phase 1b tools: server-side analyses built on the same contract.
import { resolveWindow, resolveComparison, comparisonFields, buildFilters, filterGroup, chooseAggregation, baseBody, readTotals, buildCoverage, fetchWarnings, envelope, settledFields, windowFields, badRequest } from './contract.mjs';
import { normalizeRow, round } from './metrics.mjs';
import { dateRange, addDays, todayPacific } from './dates.mjs';
import { eventNear } from './calendar.mjs';
import { rankingChanges, decay, cannibalization, changePoints, opportunities } from './analysis.mjs';
import { API_PAGE_SIZE, GscError } from './gsc.mjs';

async function prep(gsc, args, now, { defaultDays } = {}) {
  const log = [];
  const searchType = args.searchType || 'web';
  const settled = await gsc.settled(args.siteUrl, searchType, log);
  const window = resolveWindow({ ...args, days: args.days ?? defaultDays }, settled, now?.());
  const filters = buildFilters(args);
  return { log, searchType, settled, window, filters };
}

async function fetchDim(gsc, siteUrl, win, searchType, dims, filters, scanBudget, log, purpose) {
  const aggregationType = chooseAggregation(dims, filters, searchType);
  const body = baseBody(win, searchType, { dimensions: dims, aggregationType });
  if (filters.length) body.dimensionFilterGroups = [filterGroup(filters)];
  const f = await gsc.fetchRows(siteUrl, body, { scanBudget, log, purpose });
  const actual = ['byPage', 'byProperty'].includes(f.responseAggregationType) ? f.responseAggregationType : aggregationType;
  return { ...f, aggregationType: actual, norm: f.rows.map((r) => normalizeRow(r, dims)) };
}

/**
 * Share of the window's clicks that the fetched query rows carry, against a total read the same way.
 * Query analyses see only that share, so a low value is flagged.
 */
async function queryRowCoverage(gsc, siteUrl, win, searchType, filters, f, log) {
  const t = await readTotals(gsc, siteUrl, win, searchType, { filters, aggregationType: f.aggregationType, log, purpose: 'denominator totals' });
  if (t.unavailable) return { rowCoverage: null, warns: [] };
  const rowClicks = f.norm.reduce((s, r) => s + r.clicks, 0);
  const rowImpr = f.norm.reduce((s, r) => s + r.impressions, 0);
  const aggMismatch = t.aggregationType && f.aggregationType && t.aggregationType !== f.aggregationType;
  if (aggMismatch || rowClicks > t.clicks * 1.005 || rowImpr > t.impressions * 1.005) {
    return { rowCoverage: { window: 'current', clicksCovered: null, rowClicks, denominatorClicks: t.clicks, compatible: false },
      warns: [{ code: 'COVERAGE_INVALID', message: aggMismatch ? `Query rows (${f.aggregationType}) and the total (${t.aggregationType}) use different aggregation, so coverage is not reported.` : 'Query rows add up to more than the total, so the total is not a valid denominator and coverage is not reported.' }] };
  }
  if (!(t.clicks > 0)) return { rowCoverage: null, warns: [] }; // no clicks: nothing to cover
  const clicksCovered = round(rowClicks / t.clicks, 4);
  const warns = clicksCovered < 0.5 ? [{ code: 'LOW_ROW_COVERAGE', message: `Query rows carry ${round(100 * clicksCovered, 1)}% of clicks in the current window. The rest (privacy-suppressed queries and rows Google omits) is invisible to this analysis, so read it as describing that share of traffic.` }] : [];
  return { rowCoverage: { window: 'current', clicksCovered, rowClicks, denominatorClicks: t.clicks, compatible: true }, warns };
}

const scanOf = (args, def = API_PAGE_SIZE) => Math.min(args.scanBudget ?? def, 100000);

/** Status and warnings for analyses over one or more fetches. Truncation always means partial. */
function statusOf(hasResults, ...fetches) {
  const truncated = fetches.some((f) => f.stopReason === 'scan_budget');
  return { status: truncated ? 'partial' : (hasResults ? 'ok' : 'empty'), fetchWarns: truncated ? fetchWarnings('scan_budget') : [] };
}

export async function getRankingChanges(gsc, args, { now } = {}) {
  const { log, searchType, settled, window, filters } = await prep(gsc, args, now);
  const comparison = resolveComparison(window, args, settled, now?.());
  const dim = args.dimension || 'query';
  if (!['query', 'page'].includes(dim)) throw badRequest('dimension must be query or page.');
  const scan = scanOf(args);
  const cur = await fetchDim(gsc, args.siteUrl, window, searchType, [dim], filters, scan, log, 'current rows');
  const prev = await fetchDim(gsc, args.siteUrl, comparison, searchType, [dim], filters, scan, log, 'comparison rows');
  const r = rankingChanges(cur.norm, prev.norm, { dims: [dim], minImpressions: args.minImpressions ?? 10, positionThreshold: args.positionThreshold ?? 1 });
  const rc = dim === 'query' ? await queryRowCoverage(gsc, args.siteUrl, window, searchType, filters, cur, log) : { rowCoverage: null, warns: [] };
  const limit = args.limit ?? 50;
  const cut = (a) => a.slice(0, limit);
  const total = r.improved.length + r.declined.length + r.onlyCurrent.length + r.onlyComparison.length;
  const st = statusOf(total > 0, cur, prev);
  return envelope('get_ranking_changes', {
    status: st.status,
    siteUrl: args.siteUrl, searchType, dimension: dim, ...settledFields(settled), ...windowFields(window),
    ...comparisonFields(comparison),
    filters,
    counts: { improved: r.improved.length, declined: r.declined.length, onlyCurrent: r.onlyCurrent.length, onlyComparison: r.onlyComparison.length },
    improved: cut(r.improved), declined: cut(r.declined), onlyCurrent: cut(r.onlyCurrent), onlyComparison: cut(r.onlyComparison),
    ordering: {
      improved: { sortedBy: 'clicksDelta', sortOrder: 'desc', thenBy: 'positionDelta', thenOrder: 'asc' },
      declined: { sortedBy: 'clicksDelta', sortOrder: 'asc', thenBy: 'positionDelta', thenOrder: 'desc' },
      onlyCurrent: { sortedBy: 'current.clicks', sortOrder: 'desc' },
      onlyComparison: { sortedBy: 'comparison.clicks', sortOrder: 'desc' },
    },
    fetch: { current: { rows: cur.rows.length, stopReason: cur.stopReason }, comparison: { rows: prev.rows.length, stopReason: prev.stopReason }, scanBudget: scan },
    rowCoverage: rc.rowCoverage,
    absenceMeaning: 'onlyCurrent and onlyComparison mean the key was not in that period\'s fetched rows. That can be a new or lost ranking, privacy suppression, or the scan budget. It is not proof of a new or lost ranking.',
    methodLimits: ['positionDelta is current minus comparison; negative is better.', `Improved/declined need a position move of at least ${args.positionThreshold ?? 1}.`, 'Rows come from two independent reads, each limited by the API and the scan budget.'],
    ...(total ? {} : { emptyBecause: 'No key met the impression floor or moved past the position threshold.', nextStep: 'Lower minImpressions or positionThreshold, or widen the windows.' }),
    warnings: [...window.warnings, ...comparison.warnings, ...st.fetchWarns, ...rc.warns], requests: log,
  });
}

export async function findDecayingContent(gsc, args, { now } = {}) {
  const { log, searchType, settled, window, filters } = await prep(gsc, args, now);
  const comparison = resolveComparison(window, args, settled, now?.());
  const dim = args.dimension || 'page';
  if (!['query', 'page'].includes(dim)) throw badRequest('dimension must be query or page.');
  const scan = scanOf(args);
  const cur = await fetchDim(gsc, args.siteUrl, window, searchType, [dim], filters, scan, log, 'current rows');
  const prev = await fetchDim(gsc, args.siteUrl, comparison, searchType, [dim], filters, scan, log, 'comparison rows');
  const rc = dim === 'query' ? await queryRowCoverage(gsc, args.siteUrl, window, searchType, filters, cur, log) : { rowCoverage: null, warns: [] };
  const d = decay(cur.norm, prev.norm, { dims: [dim], curDays: window.days, prevDays: comparison.days, minBaselineClicks: args.minBaselineClicks ?? 5, minImpressions: args.minImpressions ?? 100 });
  const limit = args.limit ?? 100;
  const bySeverity = { severe: 0, moderate: 0, mild: 0 };
  for (const r of d.rows) bySeverity[r.severity]++;
  const st = statusOf(d.rows.length > 0, cur, prev);
  return envelope('find_decaying_content', {
    status: st.status,
    siteUrl: args.siteUrl, searchType, dimension: dim, ...settledFields(settled), ...windowFields(window),
    ...comparisonFields(comparison),
    filters, windowNormalization: d.windowNormalization,
    counts: { decaying: d.rows.length, ...bySeverity, unobservedInCurrent: d.unobserved.length, belowClickFloor: d.belowClickFloor },
    listKey: 'rows', sortedBy: 'clicksLost', sortOrder: 'desc',
    rows: d.rows.slice(0, limit),
    unobservedInCurrent: d.unobserved.slice(0, Math.min(limit, 25)),
    fetch: { current: { rows: cur.rows.length, stopReason: cur.stopReason }, comparison: { rows: prev.rows.length, stopReason: prev.stopReason }, scanBudget: scan },
    rowCoverage: rc.rowCoverage,
    methodLimits: [
      'Severity: severe = loss over 50% and 5+ clicks; moderate = over 25%; mild = over 10%. Loss is against expected clicks (baseline scaled to the current window length).',
      'pattern: demand_drop when impressions/day fell 50%+ (the remaining impressions come from other queries, so position moves without a ranking loss); else ranking_loss (position worse by 1+), demand_drop (impressions/day down 25%+), ctr_loss (CTR down 20%+ relative), or mixed. A heuristic, not a diagnosis.',
      'lowConfidence: the loss is within two standard deviations of chance under an independent two-period Poisson model.',
      'unobservedInCurrent lists keys with a baseline but no current fetched row; they are not counted as 100% loss.',
    ],
    ...(d.rows.length ? {} : { emptyBecause: 'No key lost more than 10% of expected clicks above the baseline floors.', nextStep: 'Lower minBaselineClicks or minImpressions, or compare a longer window.' }),
    warnings: [...window.warnings, ...comparison.warnings, ...st.fetchWarns, ...rc.warns], requests: log,
  });
}

export async function analyzeCannibalization(gsc, args, { now } = {}) {
  const { log, searchType, settled, window, filters } = await prep(gsc, args, now);
  const scan = scanOf(args, 50000);
  const f = await fetchDim(gsc, args.siteUrl, window, searchType, ['query', 'page'], filters, scan, log, 'query x page rows');
  const c = cannibalization(f.norm, { minImpressions: args.minImpressions ?? 10, minShare: args.minShare ?? 0.1 });
  const limit = args.limit ?? 100;
  return envelope('analyze_cannibalization', {
    status: statusOf(c.length > 0, f).status,
    siteUrl: args.siteUrl, searchType, ...settledFields(settled), ...windowFields(window), filters,
    aggregationType: f.aggregationType,
    count: c.length, listKey: 'candidates', sortedBy: 'likelySitelinks', sortOrder: 'asc', thenBy: 'impressionsAcrossPages x entropy', thenOrder: 'desc',
    candidates: c.slice(0, limit),
    fetch: { rows: f.rows.length, stopReason: f.stopReason, scanBudget: scan },
    methodLimits: [
      'Candidates are queries where 2+ pages each hold at least minShare of impressions (byPage aggregation). entropy is the normalized impression split (1 = even).',
      'A candidate is a lead to review, not proof of competition: pages can share a query by design (for example a hub and its child).',
      'impressionsAcrossPages sums each page\'s impressions for the query; one search can show several pages, so it exceeds the query\'s own impressions.',
      'likelySitelinks: two or more pages average position 1.5 or better, the sitelinks pattern on brand queries. These sort last.',
      'Rows are the top query x page pairs by clicks within the scan budget; low-traffic pairs may be missing.',
    ],
    ...(c.length ? {} : { emptyBecause: 'No query had two or more pages above the share floor.', nextStep: 'Lower minShare or minImpressions, or widen the window.' }),
    warnings: [...window.warnings, ...statusOf(c.length > 0, f).fetchWarns], requests: log,
  });
}

export async function detectChangePoints(gsc, args, { now } = {}) {
  const metric = args.metric || 'clicks';
  if (!['clicks', 'impressions'].includes(metric)) throw badRequest('metric must be clicks or impressions.');
  const days = args.days ?? 180;
  if (days < 28 || days > 480) throw badRequest('days must be from 28 to 480.');
  const { log, searchType, settled, window, filters } = await prep(gsc, { ...args, days }, now, { defaultDays: 180 });
  // Settled days only. With no known boundary, refuse unless the caller fixes the end date.
  if (!settled.settledThrough && !args.endDate) {
    // No boundary is also what a property with no data at all looks like (a new property, or a
    // profile verified today). Say that, instead of an error about unprocessed days.
    const any = await readTotals(gsc, args.siteUrl, { ...window, dataState: 'all' }, searchType, { filters, aggregationType: chooseAggregation([], filters, searchType), log, purpose: 'any data at all' });
    if (!any.unavailable && !(any.impressions > 0)) {
      return envelope('detect_change_points', {
        status: 'empty', siteUrl: args.siteUrl, searchType, metric, ...settledFields(settled), ...windowFields(window), filters,
        count: 0, listKey: 'changePoints', sortedBy: 'date', sortOrder: 'asc', changePoints: [], resultReason: 'no_data',
        emptyBecause: 'This property has no impressions in the window, including days Google has not finished counting. A newly added property has data only from the day it was verified.',
        nextStep: 'Check siteUrl and searchType, or try again once the property has a few weeks of data.',
        warnings: [...window.warnings], requests: log,
      });
    }
    throw new GscError('bad_request', 'No settled boundary is known for this property, so recent days cannot be told apart from unprocessed ones.', {
      reason: 'settled_unknown', why: 'detect_change_points analyzes settled days only and must not treat unprocessed days as real drops.',
      nextStep: 'Pass an explicit endDate at least 3 days before today.' });
  }
  const f = await fetchDim(gsc, args.siteUrl, window, searchType, ['date'], filters, 1000, log, 'daily series');
  const byDate = new Map(f.norm.map((r) => [r.date, r]));
  // Settled days only. With an unknown boundary, end on the last observed row: trailing days
  // without rows may be unprocessed, so they are never counted as zero.
  const retentionStart = addDays(todayPacific(now?.() ?? new Date()), -486);
  // A day counts as observed only with impressions; the API can zero-fill dates for filters that match nothing.
  const inWindow = [...byDate.entries()].filter(([d, r]) => d >= window.startDate && d <= window.endDate && r.impressions > 0).map(([d]) => d).sort();
  const seriesEnd = settled.settledThrough
    ? (settled.settledThrough < window.endDate ? settled.settledThrough : window.endDate)
    : (inWindow.at(-1) ?? window.endDate);
  const observed = inWindow.filter((d) => d <= seriesEnd);
  const seriesStart = [window.startDate, retentionStart, observed[0] ?? seriesEnd].sort().at(-1);
  const dates = observed.length ? dateRange(seriesStart, seriesEnd) : [];
  const values = dates.map((d) => byDate.get(d)?.[metric] ?? 0);
  const minSegment = args.minSegmentDays ?? 14;
  const cp = changePoints(values, { minSegment, threshold: args.sensitivity ?? 5, minRelChange: (args.minChangePct ?? 10) / 100 });
  const points = cp.points.map((p) => {
    const ev = eventNear(dates[p.index]);
    return {
      date: dates[p.index], beforeMean: p.beforeMean, afterMean: p.afterMean, relChangePct: p.relChangePct, score: p.score,
      segmentBefore: { startDate: dates[p.segmentBefore[0]], endDate: dates[p.segmentBefore[1]] },
      segmentAfter: { startDate: dates[p.segmentAfter[0]], endDate: dates[p.segmentAfter[1]] },
      shape: 'level_shift', nearCalendarEvent: ev ? ev.name : null,
    };
  });
  // A break followed within 3 weeks by an opposite break that returns to within 20% of the earlier
  // level is one transient spike or dip, not two lasting shifts.
  for (let i = 0; i + 1 < points.length; i++) {
    const a = points[i]; const b = points[i + 1];
    const dirA = Math.sign(a.afterMean - a.beforeMean); const dirB = Math.sign(b.afterMean - b.beforeMean);
    const gap = dateRange(a.date, b.date).length - 1;
    const net = a.beforeMean > 0 ? (b.afterMean - a.beforeMean) / a.beforeMean : (b.afterMean === a.beforeMean ? 0 : null);
    if (dirA !== 0 && dirA === -dirB && gap <= 21 && net !== null && Math.abs(net) <= 0.2) {
      const shape = dirA > 0 ? 'transient_spike' : 'transient_dip';
      a.shape = shape; b.shape = shape;
      a.netChangePct = round(100 * net, 1); b.netChangePct = round(100 * net, 1);
      a.pairedWith = b.date; b.pairedWith = a.date;
      i++; // each break belongs to at most one pair
    }
  }

  const first = values.slice(0, 14); const last = values.slice(-14);
  const m = (arr) => (arr.length ? round(arr.reduce((x, y) => x + y, 0) / arr.length, 2) : null);
  const warnings = [...window.warnings];
  if (!settled.settledThrough && seriesEnd < window.endDate) warnings.push({ code: 'TRAILING_GAP_EXCLUDED', message: `No settled boundary is known, so days after the last observed row (${seriesEnd}) were excluded rather than counted as zero.` });
  if (!settled.settledThrough && observed.length) warnings.push({ code: 'RECENT_DAYS_UNVERIFIED', message: `No settled boundary is known, so the last days before ${seriesEnd} may still be incomplete and can read low. Treat a break in the final ${minSegment} days of the series with caution, or end the window earlier.` });
  if (seriesStart > window.startDate) warnings.push({ code: 'LEADING_GAP_EXCLUDED', message: `No data before ${seriesStart}; days from ${window.startDate} were excluded rather than counted as zero.` });
  const emptyBecause = { too_short: 'The analyzable series is shorter than two minimum segments.', constant: 'The series is constant.', trend: 'The series moves as a steady trend rather than a step.', no_break_above_threshold: 'No level shift passed the thresholds.' };
  return envelope('detect_change_points', {
    status: observed.length ? 'ok' : 'empty',
    siteUrl: args.siteUrl, searchType, metric, ...settledFields(settled), ...windowFields(window), filters,
    series: { startDate: dates[0] ?? null, endDate: dates.at(-1) ?? null, days: values.length },
    count: points.length, listKey: 'changePoints', sortedBy: 'date', sortOrder: 'asc',
    changePoints: points,
    trendSummary: { firstMean14d: m(first), lastMean14d: m(last), ratio: m(first) ? round(m(last) / m(first), 3) : null, trendDominant: cp.trendDominant ?? null },
    noiseEstimate: cp.noise, resultReason: observed.length ? cp.reason : 'no_data',
    coverage: { daysAnalyzed: values.length, daysWithRows: dates.filter((d) => byDate.has(d)).length, zeroFilledDays: dates.filter((d) => !byDate.has(d)).length },
    methodLimits: [
      `Binary segmentation; every segment keeps at least ${minSegment} days, so a break in the first or last ${minSegment} days cannot be dated.`,
      'A break is kept when the shift exceeds sensitivity standard errors of robust day-to-day noise (floored at 1), moves the level by minChangePct or more, and the series visibly jumps at the break (steady ramps are reported as trends, not steps).',
      'beforeMean and afterMean are the means of the adjacent final segments named in segmentBefore and segmentAfter.',
      'shape transient_spike or transient_dip: two opposite breaks within 21 days whose net change is within 20%; read them as one event (netChangePct), not two lasting shifts. nearCalendarEvent names a calendar event (US holidays by default, plus any custom events) within 7 days.',
      'Calendar spikes (holidays, seasonal peaks) are not adjusted for; a short spike at the edge of a segment can carry a break. Check the daily series around each date before calling it a lasting shift.',
      'Only settled days are analyzed. Settled days with no row inside the observed span count as zero; days before the first observed row are excluded.',
    ],
    ...(points.length ? {} : { emptyBecause: observed.length ? emptyBecause[cp.reason] : 'No daily rows in the window.', nextStep: 'Check trendSummary for a gradual move, or call query_search_analytics with dimensions ["date"] for the daily rows.' }),
    warnings, requests: log,
  });
}

export async function scoreOpportunities(gsc, args, { now } = {}) {
  const { log, searchType, settled, window, filters } = await prep(gsc, args, now);
  const scan = scanOf(args);
  const f = await fetchDim(gsc, args.siteUrl, window, searchType, ['query'], filters, scan, log, 'query rows');
  const o = opportunities(f.norm, { minPosition: args.minPosition ?? 4, maxPosition: args.maxPosition ?? 20, targetPosition: args.targetPosition ?? 3, minImpressions: args.minImpressions ?? 10 });
  const limit = args.limit ?? 100;
  const st = statusOf(o.rows.length > 0, f);
  const rc = await queryRowCoverage(gsc, args.siteUrl, window, searchType, filters, f, log);
  return envelope('score_opportunities', {
    status: st.status,
    siteUrl: args.siteUrl, searchType, ...settledFields(settled), ...windowFields(window), filters,
    targetPosition: args.targetPosition ?? 3, targetCtrPercent: o.targetCtrPercent, ctrSource: o.ctrSource,
    ownCtrCurve: o.curve,
    count: o.rows.length, listKey: 'rows', sortedBy: 'adjustedClickUpside', sortOrder: 'desc', thenBy: 'estimatedClickUpside', rowCoverage: rc.rowCoverage,
    rows: o.rows.slice(0, limit),
    fetch: { rows: f.rows.length, stopReason: f.stopReason, scanBudget: scan },
    methodLimits: [
      'estimatedClickUpside (upper bound) = impressions x (curve CTR at targetPosition - current CTR). adjustedClickUpside scales the target CTR by the query\'s own CTR relative to the curve (capped at 1), so a query that underperforms the curve today is not assumed to stop; rows sort by it.',
      'The curve comes from this property\'s fetched query rows by rounded position 1-20. In each bucket no query weighs more than a quarter of the other queries\' impressions combined, and the curve is forced to fall with position (ownCtrCurve shows raw, robust, and curve values).',
      'When the target position has under 100 impressions in the curve, no upside is estimated (ctrSource insufficient_data); no external benchmark is assumed.',
      'Query position is an average across pages and days; a query sitting at 8 may rank 3 some days and 15 on others.',
      'ctrFlag far_below_own_curve: the query\'s CTR is under a quarter of this property\'s own CTR at the same position. The flag measures CTR only, not the cause: possible causes include SERP features or AI answers, navigational intent, and impressions from other countries or automated traffic. Segment by country and device and check the SERP before counting the upside.',
    ],
    ...(o.rows.length ? {} : { emptyBecause: 'No query in the position band met the impression floor.', nextStep: 'Widen the position band or lower minImpressions.' }),
    warnings: [...window.warnings, ...st.fetchWarns, ...rc.warns], requests: log,
  });
}

/** How much of the property's traffic the query and page rows carry. */
export async function analyzeRowCoverage(gsc, args, { now } = {}) {
  const { log, searchType, settled, window, filters } = await prep(gsc, args, now);
  const scan = scanOf(args, 50000);
  const out = {}; const warnings = [...window.warnings]; let partial = false;
  for (const dim of ['query', 'page']) {
    const f = await fetchDim(gsc, args.siteUrl, window, searchType, [dim], filters, scan, log, `${dim} rows`);
    const denom = await readTotals(gsc, args.siteUrl, window, searchType, { filters, aggregationType: f.aggregationType, log, purpose: `${dim} denominator` });
    const { coverage, coverageUnavailable } = buildCoverage({ fetchedRows: f.rows, returnedRows: [], denominator: denom, siteTotals: null, stopReason: f.stopReason, scanBudget: scan, dimensions: [dim], filtered: filters.length > 0, rowsAggregationType: f.aggregationType });
    for (const w of fetchWarnings(f.stopReason, coverage)) { warnings.push({ ...w, message: `${dim}: ${w.message}` }); partial = true; }
    out[dim] = coverage ? {
      aggregationType: f.aggregationType, rowsFetched: f.rows.length, stopReason: f.stopReason,
      denominator: coverage.denominator, compatible: coverage.compatible,
      ...(coverage.compatibilityNote ? { compatibilityNote: coverage.compatibilityNote } : {}),
      clicksCovered: coverage.clicksCovered, impressionsCovered: coverage.impressionsCovered,
      unaccountedClicksShare: coverage.unaccountedClicksShare,
      unaccountedImpressionsShare: coverage.impressionsCovered === null ? null : round(Math.max(0, 1 - coverage.impressionsCovered), 4),
    } : { coverageUnavailable };
    if (!coverage) partial = true;
  }
  const noData = Object.values(out).every((v) => v.denominator && !(v.denominator.impressions > 0));
  return envelope('analyze_row_coverage', {
    status: partial ? 'partial' : (noData ? 'empty' : 'ok'),
    ...(noData && !partial ? { emptyBecause: 'No impressions were recorded for this property, window, search type, and filters.', nextStep: 'Check the siteUrl with list_sites, the searchType, and the window.' } : {}), siteUrl: args.siteUrl, searchType, ...settledFields(settled), ...windowFields(window), filters,
    byDimension: out, scanBudget: scan,
    interpretation: 'Unaccounted share = traffic in the totals that the fetched rows do not carry. Privacy-suppressed queries, rows Google omits, and the scan budget all contribute, and these reads cannot separate them. When stopReason is scan_budget, raise scanBudget before attributing the gap.',
    warnings, requests: log,
  });
}

/**
 * Lost queries or pages: keys with clicks in the comparison period and none now. Two strengths of
 * evidence: still in the current rows with impressions but zero clicks (the key still ranks), or
 * missing from the current rows (dropped out, privacy-suppressed, or past the scan budget).
 */
export async function findLostQueries(gsc, args, { now } = {}) {
  const { log, searchType, settled, window, filters } = await prep(gsc, args, now);
  const comparison = resolveComparison(window, args, settled, now?.());
  const dim = args.dimension || 'query';
  if (!['query', 'page'].includes(dim)) throw badRequest('dimension must be query or page.');
  const minClicks = args.minClicks ?? 3;
  const scan = scanOf(args);
  const cur = await fetchDim(gsc, args.siteUrl, window, searchType, [dim], filters, scan, log, 'current rows');
  const prev = await fetchDim(gsc, args.siteUrl, comparison, searchType, [dim], filters, scan, log, 'comparison rows');
  const C = new Map(cur.norm.map((r) => [r[dim], r]));
  const m = (r) => ({ clicks: r.clicks, impressions: r.impressions, ctrPercent: r.ctrPercent, position: r.position });
  // Rows come back sorted by clicks, so a read cut by the scan budget ends at a click floor. A key
  // missing from a cut read can still have up to that many clicks: it is unread, not lost.
  const cut = cur.stopReason === 'scan_budget';
  const clickFloor = cut ? cur.norm.reduce((f, r) => Math.min(f, r.clicks), Infinity) : 0;
  const clicksToZero = []; const notObserved = []; let unread = 0; let unreadClicks = 0;
  for (const p of prev.norm) {
    if (p.clicks < minClicks) continue;
    const c = C.get(p[dim]);
    if (!c && cut && clickFloor > 0) { unread += 1; unreadClicks += p.clicks; continue; }
    if (!c) notObserved.push({ [dim]: p[dim], comparison: m(p), current: null, evidence: 'not_in_current_rows' });
    else if (c.clicks === 0) clicksToZero.push({ [dim]: p[dim], comparison: m(p), current: m(c), positionDelta: c.position != null && p.position != null ? round(c.position - p.position, 2) : null, evidence: 'ranks_without_clicks' });
  }
  const byLost = (a, b) => b.comparison.clicks - a.comparison.clicks;
  clicksToZero.sort(byLost); notObserved.sort(byLost);
  const limit = args.limit ?? 50;
  const lostClicks = [...clicksToZero, ...notObserved].reduce((s, r) => s + r.comparison.clicks, 0);
  const rc = dim === 'query' ? await queryRowCoverage(gsc, args.siteUrl, window, searchType, filters, cur, log) : { rowCoverage: null, warns: [] };
  const st = statusOf(clicksToZero.length + notObserved.length > 0, cur, prev);
  const truncatedNote = !cut ? [] : clickFloor > 0
    ? [{ code: 'CURRENT_READ_CUT', message: `The current read stopped at the scan budget of ${scan} rows, and the last row read still had ${clickFloor} clicks. ${unread} comparison ${dim === 'query' ? 'queries' : 'pages'} (${unreadClicks} comparison clicks) were past the cut and are left out of the lost counts, because they may still have clicks. Raise scanBudget (up to 100000) or narrow the filters to check them.` }]
    : [{ code: 'NOT_OBSERVED_UNRELIABLE', message: 'The current read stopped at the scan budget. Rows read had already reached 0 clicks, so missing keys have no clicks now, but some may still rank past the rows read: notObserved can include clicksToZero keys.' }];
  return envelope('find_lost_queries', {
    status: st.status, siteUrl: args.siteUrl, searchType, dimension: dim, minClicks,
    ...settledFields(settled), ...windowFields(window), ...comparisonFields(comparison), filters,
    counts: { clicksToZero: clicksToZero.length, notObserved: notObserved.length, ...(cut && clickFloor > 0 ? { unreadPastScanBudget: unread } : {}) }, comparisonClicksOnLostKeys: lostClicks,
    listKey: 'clicksToZero', clicksToZero: clicksToZero.slice(0, limit), notObserved: notObserved.slice(0, limit),
    ordering: { sortedBy: 'comparison.clicks', sortOrder: 'desc' },
    absenceMeaning: 'clicksToZero keys still had impressions now, so the drop to zero clicks is observed. notObserved keys were not in the current rows: lost rankings, privacy suppression, or the scan budget. Check notObserved with get_query_performance or get_page_performance before calling them lost.',
    rowCoverage: rc.rowCoverage,
    fetch: { current: { rows: cur.rows.length, stopReason: cur.stopReason, ...(cut ? { clickFloor } : {}) }, comparison: { rows: prev.rows.length, stopReason: prev.stopReason }, scanBudget: scan },
    ...(clicksToZero.length + notObserved.length ? {} : unread ? { emptyBecause: `None of the ${dim === 'query' ? 'queries' : 'pages'} the current read reached lost their clicks, but ${unread} with at least ${minClicks} comparison clicks were past the scan budget and were not checked.`, nextStep: 'Raise scanBudget (up to 100000) or narrow the filters.' } : { emptyBecause: `No ${dim} had at least ${minClicks} clicks in the comparison period and none now.`, nextStep: 'Lower minClicks or widen the windows.' }),
    warnings: [...window.warnings, ...comparison.warnings, ...st.fetchWarns, ...truncatedNote, ...rc.warns], requests: log,
  });
}
