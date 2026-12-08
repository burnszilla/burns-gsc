// Google Analytics 4 reads (Analytics Data API v1beta, Admin API v1beta), in the same envelope as
// the Search Console tools. GA4 reports its own limits on every response (sampling, thresholding,
// the "(other)" row); they become warnings here, never silent.
//
// Google: "Data processing can take 24-48 hours. During that time, data in your reports may change."
// (Analytics Help, Data freshness). So windows end 3 days before today by default.
import { envelope, badRequest, resolveWindow, baseBody, readTotals } from './contract.mjs';
import { comparisonEventWarnings } from './calendar.mjs';
import { addDays, daysBetween, isIsoDate, todayPacific } from './dates.mjs';
import { pctChange, round, share } from './metrics.mjs';
import { GscError } from './gsc.mjs';

export const GA4_PROCESSING_DAYS = 2; // Google documents 24-48 hours of processing
export const GA4_DEFAULT_END_OFFSET = 3; // days before today (Pacific) when no endDate is given
export const GA4_MAX_LIMIT = 10000;
// Metrics whose row values add up to the report total. Users and rates do not: one user can appear
// in many rows, and a rate is not a sum.
const ADDITIVE = new Set(['sessions', 'engagedSessions', 'screenPageViews', 'eventCount', 'keyEvents', 'conversions', 'totalRevenue',
  'purchaseRevenue', 'transactions', 'ecommercePurchases', 'userEngagementDuration', 'addToCarts', 'checkouts', 'itemsPurchased', 'publisherAdClicks', 'publisherAdImpressions']);
const FILTER_OPS = { EXACT: 'EXACT', CONTAINS: 'CONTAINS', BEGINS_WITH: 'BEGINS_WITH', ENDS_WITH: 'ENDS_WITH', FULL_REGEXP: 'FULL_REGEXP', PARTIAL_REGEXP: 'PARTIAL_REGEXP' };

export function propertyName(id) {
  const s = String(id ?? '').trim();
  const m = s.match(/^(?:properties\/)?(\d+)$/);
  if (!m) throw badRequest(`propertyId must be a GA4 property number like 123456789 or properties/123456789, not "${s}".`, 'Call ga4_list_properties for the IDs this login can read.');
  return `properties/${m[1]}`;
}

function api(gsc, name) {
  const fn = gsc.api?.[name];
  if (!fn) throw new GscError('forbidden', 'Google Analytics 4 is not available with these credentials.', { reason: 'ga4_unavailable', nextStep: 'Sign in again with GA4 turned on (`npx -y burns-gsc login --client <file> --ga4`, or the "Connect Google Analytics 4" setting and sign_in).' });
  return fn;
}

/** Turn GA4 access errors into steps that name GA4, not Search Console. */
function ga4Error(e, property) {
  if (e?.code === 'forbidden' && e.reason === 'no_property_access') {
    e.why = `These credentials cannot read ${property}.`;
    e.nextStep = 'Call ga4_list_properties and use an ID it lists. For a service account, add its email as a Viewer on the GA4 property (Admin > Property access management).';
  }
  if (e?.reason === 'insufficient_scope') {
    e.why = 'This Google login was made without Google Analytics read access.';
    e.nextStep = 'Turn on "Connect Google Analytics 4" in the extension or plugin settings and call sign_in, or from a terminal run `npx -y burns-gsc login --client <file> --ga4` (add --write if you use submits). Also enable the Google Analytics Data API and Admin API in the same Google Cloud project.';
  }
  return e;
}

/** Window: explicit dates, or `days` (default 28) ending 3 days before today. */
export function ga4Window({ startDate, endDate, days }, now = new Date()) {
  const n = days ?? 28;
  if (!Number.isInteger(n) || n < 1 || n > 1100) throw badRequest('days must be an integer from 1 to 1100.');
  for (const [k, v] of [['startDate', startDate], ['endDate', endDate]]) if (v != null && !isIsoDate(v)) throw badRequest(`${k} must be a real date in YYYY-MM-DD format.`);
  const today = todayPacific(now);
  const end = endDate || addDays(today, -GA4_DEFAULT_END_OFFSET);
  const start = startDate || addDays(end, -(n - 1));
  if (start > end) throw badRequest(`startDate ${start} is after endDate ${end}.`);
  if (end > today) throw badRequest(`endDate ${end} is in the future (today is ${today} Pacific).`);
  const warnings = [];
  const freshFrom = addDays(today, -GA4_PROCESSING_DAYS);
  if (end >= freshFrom) warnings.push({ code: 'GA4_RECENT_DAYS', message: `The window reaches ${end}. Google says GA4 processing can take 24-48 hours and numbers can change during that time, so days from ${freshFrom} on may still move. End on ${addDays(freshFrom, -1)} or earlier for stable numbers.` });
  return { startDate: start, endDate: end, days: daysBetween(start, end), endSource: endDate ? 'requested' : `today_minus_${GA4_DEFAULT_END_OFFSET}`, warnings };
}

function priorOf(w, { comparisonStartDate, comparisonEndDate } = {}) {
  if (comparisonStartDate || comparisonEndDate) {
    if (!comparisonStartDate || !comparisonEndDate || !isIsoDate(comparisonStartDate) || !isIsoDate(comparisonEndDate) || comparisonStartDate > comparisonEndDate) throw badRequest('Pass both comparisonStartDate and comparisonEndDate as real dates, start first.');
    return { startDate: comparisonStartDate, endDate: comparisonEndDate, days: daysBetween(comparisonStartDate, comparisonEndDate), source: 'requested' };
  }
  const endDate = addDays(w.startDate, -1);
  return { startDate: addDays(endDate, -(w.days - 1)), endDate, days: w.days, source: 'prior_same_length' };
}

function buildFilter(filters = []) {
  if (!filters.length) return undefined;
  const expressions = filters.map((f) => {
    const op = FILTER_OPS[(f.operator || 'EXACT').toUpperCase()];
    if (!op) throw badRequest(`Unknown filter operator ${f.operator}.`, `Use one of ${Object.keys(FILTER_OPS).join(', ')}.`);
    const filter = { fieldName: f.dimension, stringFilter: { matchType: op, value: f.value, caseSensitive: false } };
    return f.not ? { notExpression: { filter } } : { filter };
  });
  return expressions.length === 1 ? expressions[0] : { andGroup: { expressions } };
}

/** Read GA4's own limit flags from a runReport response into fields and warnings. */
export function ga4Limits(data, { returnedRows }) {
  const md = data.metadata || {};
  const sampling = (md.samplingMetadatas || []).map((s) => ({ samplesReadCount: Number(s.samplesReadCount), samplingSpaceSize: Number(s.samplingSpaceSize) }));
  const sampledShare = sampling.length ? round(Math.min(...sampling.map((s) => (s.samplingSpaceSize > 0 ? s.samplesReadCount / s.samplingSpaceSize : 1))), 4) : null;
  const rowCount = data.rowCount ?? (data.rows?.length || 0);
  const limits = {
    sampled: sampling.length > 0, sampledShare, subjectToThresholding: !!md.subjectToThresholding,
    dataLossFromOtherRow: !!md.dataLossFromOtherRow, rowCount, returnedRows, timeZone: md.timeZone || null, currencyCode: md.currencyCode || null,
  };
  const warnings = [];
  if (limits.sampled) warnings.push({ code: 'GA4_SAMPLED', message: `GA4 sampled this report: it read about ${Math.round((sampledShare ?? 0) * 100)}% of the events and scaled up. Treat the numbers as estimates, or shorten the window to avoid sampling.` });
  if (limits.subjectToThresholding) warnings.push({ code: 'GA4_THRESHOLDED', message: 'GA4 may have withheld rows with small user counts (thresholding, usually when Google signals is on). Rows and totals can read low, and small segments can be missing entirely.' });
  if (limits.dataLossFromOtherRow) warnings.push({ code: 'GA4_OTHER_ROW', message: 'GA4 grouped some values into an "(other)" row because the report hit a cardinality limit. Those values are not in their own rows.' });
  if (rowCount > returnedRows) warnings.push({ code: 'GA4_ROWS_TRUNCATED', message: `GA4 has ${rowCount} rows for this request; ${returnedRows} were returned. Raise limit (up to ${GA4_MAX_LIMIT}) or add filters.` });
  return { limits, warnings };
}

function parseRows(data) {
  const dims = (data.dimensionHeaders || []).map((h) => h.name);
  const mets = (data.metricHeaders || []).map((h) => h.name);
  const rows = (data.rows || []).map((r) => {
    const o = {};
    dims.forEach((d, i) => { o[d] = r.dimensionValues?.[i]?.value ?? null; });
    mets.forEach((m, i) => { const v = Number(r.metricValues?.[i]?.value); o[m] = Number.isFinite(v) ? round(v, 4) : null; });
    return o;
  });
  const total = {};
  const t = data.totals?.[0];
  mets.forEach((m, i) => { const v = Number(t?.metricValues?.[i]?.value); total[m] = t && Number.isFinite(v) ? round(v, 4) : null; });
  return { dims, mets, rows, total };
}

function coverageOf(mets, rows, total) {
  const out = {};
  for (const m of mets) {
    if (!ADDITIVE.has(m)) { out[m] = { share: null, note: 'Not additive across rows (users are counted once per row, rates are not sums).' }; continue; }
    const sum = rows.reduce((a, r) => a + (r[m] || 0), 0);
    out[m] = { rowsSum: round(sum, 4), total: total[m], share: share(sum, total[m]) };
  }
  return out;
}

async function runReport(gsc, property, body, log, purpose) {
  const entry = { purpose, property, request: structuredClone(body), retrievedAt: null };
  log.push(entry);
  try {
    const data = await gsc.call(property, purpose, () => api(gsc, 'ga4RunReport')(property, { ...body, returnPropertyQuota: true }), null);
    entry.retrievedAt = gsc.now().toISOString();
    return data;
  } catch (e) { entry.error = e.code || 'error'; throw ga4Error(e, property); }
}

export async function ga4ListProperties(gsc) {
  let accounts;
  try { accounts = await gsc.call('(ga4)', 'GA4 account summaries', () => api(gsc, 'ga4AccountSummaries')(), null); } catch (e) { throw ga4Error(e, 'GA4'); }
  const properties = accounts.flatMap((a) => (a.propertySummaries || []).map((p) => ({
    propertyId: String(p.property).replace('properties/', ''), property: p.property, displayName: p.displayName, propertyType: p.propertyType || null,
    account: a.account, accountName: a.displayName,
  }))).sort((x, y) => (x.displayName || '').localeCompare(y.displayName || ''));
  return envelope('ga4_list_properties', {
    status: properties.length ? 'ok' : 'empty', listKey: 'properties', sortedBy: 'displayName', sortOrder: 'asc', properties,
    ...(properties.length ? {} : { emptyBecause: 'This login can read no GA4 properties.', nextStep: 'Check the Google account, or add the service account as a Viewer on the GA4 property.' }),
  });
}

/** Flexible GA4 report with coverage and GA4's own limit flags. */
export async function ga4RunReport(gsc, args, { now } = {}) {
  const property = propertyName(args.propertyId);
  const w = ga4Window(args, now?.());
  const dimensions = args.dimensions || [];
  const metrics = args.metrics?.length ? args.metrics : ['sessions'];
  if (dimensions.length > 9) throw badRequest('GA4 allows at most 9 dimensions per report.');
  if (metrics.length > 10) throw badRequest('GA4 allows at most 10 metrics per report.');
  const limit = Math.min(args.limit ?? 100, GA4_MAX_LIMIT);
  const orderMetric = args.orderBy || (metrics.includes('sessions') ? 'sessions' : metrics[0]);
  if (!metrics.includes(orderMetric)) throw badRequest(`orderBy ${orderMetric} must be one of the requested metrics.`);
  const log = [];
  const body = {
    dateRanges: [{ startDate: w.startDate, endDate: w.endDate }],
    dimensions: dimensions.map((name) => ({ name })), metrics: metrics.map((name) => ({ name })),
    ...(args.filters?.length ? { dimensionFilter: buildFilter(args.filters) } : {}),
    orderBys: [{ metric: { metricName: orderMetric }, desc: args.order !== 'asc' }],
    limit, metricAggregations: ['TOTAL'],
  };
  const data = await runReport(gsc, property, body, log, 'report');
  const { mets, rows, total } = parseRows(data);
  const { limits, warnings } = ga4Limits(data, { returnedRows: rows.length });
  return envelope('ga4_run_report', {
    status: rows.length ? (limits.rowCount > rows.length ? 'partial' : 'ok') : 'empty', dataSource: 'api',
    property, window: w, dimensions, metrics, filters: args.filters || [], sortedBy: orderMetric, sortOrder: args.order === 'asc' ? 'asc' : 'desc',
    listKey: 'rows', rows, totals: total, coverage: coverageOf(mets, rows, total), limits,
    quota: data.propertyQuota?.tokensPerDay ? { tokensPerDayRemaining: data.propertyQuota.tokensPerDay.remaining ?? null } : null,
    dateBasis: limits.timeZone ? `GA4 property time zone (${limits.timeZone})` : 'GA4 property time zone',
    warnings: [...w.warnings, ...warnings], requests: log,
    ...(rows.length ? {} : { emptyBecause: 'GA4 returned no rows for this window, dimensions and filters.', nextStep: 'Widen the window or loosen the filters. Check the propertyId with ga4_list_properties.' }),
  });
}

const SUMMARY_METRICS = ['sessions', 'totalUsers', 'engagedSessions', 'engagementRate', 'keyEvents', 'screenPageViews'];

/** Property totals for a window against the prior period, with calendar warnings. */
export async function ga4GetSummary(gsc, args, { now } = {}) {
  const property = propertyName(args.propertyId);
  const w = ga4Window(args, now?.());
  const c = priorOf(w, args);
  if (c.endDate > todayPacific(now?.() || new Date())) throw badRequest(`comparisonEndDate ${c.endDate} is in the future.`);
  const metrics = args.metrics?.length ? args.metrics : SUMMARY_METRICS;
  const filters = args.channelGroup ? [{ dimension: 'sessionDefaultChannelGroup', operator: 'EXACT', value: args.channelGroup }] : [];
  const log = [];
  const read = async (range, purpose) => {
    const data = await runReport(gsc, property, { dateRanges: [{ startDate: range.startDate, endDate: range.endDate }], metrics: metrics.map((name) => ({ name })), ...(filters.length ? { dimensionFilter: buildFilter(filters) } : {}) }, log, purpose);
    const { rows } = parseRows(data);
    return { values: rows[0] || Object.fromEntries(metrics.map((m) => [m, 0])), data };
  };
  const cur = await read(w, 'current totals');
  const prev = await read(c, 'comparison totals');
  const same = w.days === c.days;
  const changesPct = {};
  for (const m of metrics) {
    const a = cur.values[m]; const b = prev.values[m];
    changesPct[m] = /Rate$|^average|PerSession$|PerUser$/.test(m) ? null : pctChange(same ? a : a / w.days, same ? b : b / c.days);
  }
  const rateDeltas = Object.fromEntries(metrics.filter((m) => /Rate$/.test(m)).map((m) => [m, round((cur.values[m] ?? 0) - (prev.values[m] ?? 0), 4)]));
  const limA = ga4Limits(cur.data, { returnedRows: 1 }); const limB = ga4Limits(prev.data, { returnedRows: 1 });
  const lw = [...limA.warnings, ...limB.warnings.map((x) => ({ ...x, message: `Comparison window: ${x.message}` }))].filter((x) => x.code !== 'GA4_ROWS_TRUNCATED');
  return envelope('ga4_get_summary', {
    status: (cur.values.sessions ?? 1) > 0 ? 'ok' : 'empty', property, window: w,
    comparison: { startDate: c.startDate, endDate: c.endDate, days: c.days, source: c.source },
    channelGroup: args.channelGroup || null, metrics,
    totals: cur.values, comparisonTotals: prev.values,
    changes: { basis: same ? 'totals' : 'per_day', pct: changesPct, rateDeltas },
    limits: { current: limA.limits, comparison: limB.limits },
    dateBasis: limA.limits.timeZone ? `GA4 property time zone (${limA.limits.timeZone})` : 'GA4 property time zone',
    warnings: [...w.warnings, ...comparisonEventWarnings(w, c), ...lw], requests: log,
  });
}

/** Landing pages from organic search (default: Google), for joining with Search Console pages. */
export async function ga4OrganicLandingPages(gsc, args, o = {}) {
  const filters = [{ dimension: 'sessionDefaultChannelGroup', operator: 'EXACT', value: 'Organic Search' }];
  const source = args.source === undefined ? 'google' : args.source;
  if (source) filters.push({ dimension: 'sessionSource', operator: 'EXACT', value: source });
  const r = await ga4RunReport(gsc, { ...args, dimensions: ['hostName', 'landingPage'], metrics: ['sessions', 'engagedSessions', 'engagementRate', 'keyEvents'], filters, orderBy: 'sessions', limit: args.limit ?? 100 }, o);
  r.tool = 'ga4_organic_landing_pages';
  r.source = source || 'all organic';
  r.methodLimits = [
    'Sessions are counted by GA4 in the browser. Consent banners, ad blockers and pages without the GA4 tag lower them; Search Console clicks are counted by Google and are not affected.',
    'landingPage is the path without the query string; hostName is the domain the session landed on.',
  ];
  return r;
}

/** Normalize a page URL or a GA4 host plus path for joining: lowercase host, no query or fragment, no trailing slash except the root. */
export function pageKey(hostOrUrl, path) {
  let host; let p;
  if (path === undefined) {
    try { const u = new URL(hostOrUrl); host = u.hostname; p = u.pathname; } catch { return null; }
  } else { host = hostOrUrl; p = String(path || '/').split(/[?#]/)[0]; }
  if (!host) return null;
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return `${String(host).toLowerCase().replace(/^www\./, '')}${p || '/'}`;
}

/**
 * Join Search Console clicks to GA4 organic sessions by page. A page with search clicks and no
 * sessions usually means a missing tag, a redirect that drops the source, or consent blocking.
 */
export async function compareClicksToSessions(gsc, args, { now } = {}) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from list_sites).');
  const property = propertyName(args.propertyId);
  const log = [];
  const settled = await gsc.settled(args.siteUrl, 'web', log);
  // Default end: the earlier of Search Console's last settled day and GA4's last processed day.
  const ga4Safe = addDays(todayPacific(now?.() || new Date()), -GA4_DEFAULT_END_OFFSET);
  const autoEnd = !args.endDate && !args.startDate;
  const endDate = autoEnd && (!settled.settledThrough || settled.settledThrough > ga4Safe) ? ga4Safe : args.endDate;
  const w = resolveWindow({ ...args, endDate }, settled, now?.());
  if (autoEnd && endDate) w.endSource = 'ga4_processing_safe';
  const warnings = [...w.warnings];
  const freshFrom = addDays(todayPacific(now?.() || new Date()), -GA4_PROCESSING_DAYS);
  if (w.endDate >= freshFrom) warnings.push({ code: 'GA4_RECENT_DAYS', message: `GA4 processing can take 24-48 hours; days from ${freshFrom} on may still change in GA4.` });
  const minClicks = args.minClicks ?? 10;
  const fetched = await gsc.fetchRows(args.siteUrl, { ...baseBody(w, 'web', { dimensions: ['page'], aggregationType: 'byPage' }) }, { scanBudget: 25000, log, purpose: 'Search Console pages' });
  const gscTotals = await readTotals(gsc, args.siteUrl, w, 'web', { aggregationType: 'byPage', log, purpose: 'Search Console page totals' });
  const filters = [{ dimension: 'sessionDefaultChannelGroup', operator: 'EXACT', value: 'Organic Search' }, { dimension: 'sessionSource', operator: 'EXACT', value: 'google' }];
  const ga4log = [];
  const data = await runReport(gsc, property, {
    dateRanges: [{ startDate: w.startDate, endDate: w.endDate }], dimensions: [{ name: 'hostName' }, { name: 'landingPage' }], metrics: [{ name: 'sessions' }],
    dimensionFilter: buildFilter(filters), orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: GA4_MAX_LIMIT, metricAggregations: ['TOTAL'],
  }, ga4log, 'GA4 Google organic landing pages');
  const ga = parseRows(data);
  const { limits, warnings: lw } = ga4Limits(data, { returnedRows: ga.rows.length });
  const sessionsByKey = new Map();
  for (const r of ga.rows) { const k = pageKey(r.hostName, r.landingPage); if (k) sessionsByKey.set(k, (sessionsByKey.get(k) || 0) + (r.sessions || 0)); }
  // Search Console can list the same page under http and https or www and bare; add their clicks.
  const byKey = new Map();
  for (const r of fetched.rows) {
    const k = pageKey(r.keys[0]); if (!k) continue;
    const e = byKey.get(k) || { page: r.keys[0], clicks: 0, variants: 0, top: -1 };
    e.clicks += r.clicks; e.variants += 1;
    if (r.clicks > e.top) { e.top = r.clicks; e.page = r.keys[0]; }
    byKey.set(k, e);
  }
  const seen = new Set(byKey.keys());
  const pages = [...byKey.entries()].map(([k, e]) => {
    const sessions = sessionsByKey.get(k) ?? 0;
    return { page: e.page, clicks: e.clicks, sessions, sessionsPerClick: e.clicks > 0 ? round(sessions / e.clicks, 2) : null, ...(e.variants > 1 ? { urlVariants: e.variants } : {}) };
  });
  const flagged = pages.filter((p) => p.clicks >= minClicks && p.sessions === 0).map((p) => ({ ...p, flag: 'clicks_without_sessions' }));
  const low = pages.filter((p) => p.clicks >= minClicks && p.sessions > 0 && p.sessionsPerClick < 0.5).map((p) => ({ ...p, flag: 'sessions_well_below_clicks' }));
  // Sessions on hosts this Search Console property covers, on pages with no Search Console row.
  const hosts = new Set([...seen].filter(Boolean).map((k) => k.split('/')[0]));
  const orphanSessions = [...sessionsByKey.entries()].filter(([k]) => !seen.has(k) && hosts.has(k.split('/')[0])).reduce((a, [, v]) => a + v, 0);
  const totalClicks = gscTotals.unavailable ? null : gscTotals.clicks;
  const totalSessions = ga.total.sessions ?? null;
  const limit = args.limit ?? 50;
  return envelope('compare_clicks_to_sessions', {
    status: pages.length ? 'ok' : 'empty', siteUrl: args.siteUrl, property,
    window: { startDate: w.startDate, endDate: w.endDate, days: w.days, endSource: w.endSource },
    settledThrough: settled.settledThrough,
    totals: { searchConsoleClicks: totalClicks, ga4GoogleOrganicSessions: totalSessions, sessionsPerClick: totalClicks ? round(totalSessions / totalClicks, 2) : null },
    listKey: 'flagged', minClicks,
    flagged: [...flagged, ...low].sort((a, b) => b.clicks - a.clicks).slice(0, limit),
    counts: { pagesWithClicks: pages.length, clicksWithoutSessions: flagged.length, sessionsWellBelowClicks: low.length, ga4LandingPages: ga.rows.length },
    sessionsOnPagesWithoutSearchConsoleRows: round(orphanSessions, 0),
    limits, dateBasis: `Search Console: Pacific time. GA4: property time zone${limits.timeZone ? ` (${limits.timeZone})` : ''}. Day edges can differ by a few hours.`,
    methodLimits: [
      'A click is not a session. GA4 loses sessions to consent banners, ad blockers, redirects that drop the referrer, and pages without the tag; one click can also start more than one session.',
      'Pages are joined on host and path, without query strings, ignoring www and a trailing slash.',
      'sessionSource "google" includes Google Discover and some Google News traffic, which Search Console web data does not.',
    ],
    warnings: [...warnings, ...lw], requests: [...log, ...ga4log],
  });
}

/** Realtime: active users in the last 30 minutes (59 on Analytics 360), optionally by one dimension. */
export async function ga4Realtime(gsc, args) {
  const property = propertyName(args.propertyId);
  const dimension = args.dimension || null;
  const minutes = args.minutes ?? 30;
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 60) throw badRequest('minutes must be an integer from 1 to 60 (standard properties allow 30).');
  const log = [];
  const entry = { purpose: 'realtime report', property, retrievedAt: null };
  log.push(entry);
  const body = { metrics: [{ name: 'activeUsers' }], ...(dimension ? { dimensions: [{ name: dimension }] } : {}),
    minuteRanges: [{ startMinutesAgo: minutes - 1, endMinutesAgo: 0 }], limit: args.limit ?? 25, metricAggregations: ['TOTAL'], returnPropertyQuota: true };
  let data;
  try { data = await gsc.call(property, 'GA4 realtime', () => api(gsc, 'ga4RunRealtimeReport')(property, body), null); entry.retrievedAt = gsc.now().toISOString(); }
  catch (e) { entry.error = e.code || 'error'; throw ga4Error(e, property); }
  const { rows, total } = parseRows(data);
  return envelope('ga4_realtime', {
    status: 'ok', property, minutes, dimension, activeUsers: total.activeUsers ?? rows.reduce((a, r) => a + (r.activeUsers || 0), 0),
    listKey: 'rows', rows, sortedBy: 'activeUsers', sortOrder: 'desc',
    methodLimits: ['Realtime counts users active in the last minutes, before GA4 processing, so they will not match standard reports exactly.', 'Standard properties read at most the last 30 minutes; Analytics 360 reads 60.', 'activeUsers in rows can overlap: one user can appear under more than one value.'],
    requests: log, warnings: [],
  });
}
