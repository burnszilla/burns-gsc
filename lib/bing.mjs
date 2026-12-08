// Bing Webmaster Tools reads and URL submits (JSON API with a user API key), in the same envelope
// as the Search Console tools.
//
// Documented by Microsoft (learn.microsoft.com, IWebmasterApi):
// - GetRankAndTrafficStats: daily; "includes Impressions and Clicks from all verticals i.e. Web, Chat,
//   News, Images, Videos and Knowledge Panel from March 24th, 2023 onwards."
// - GetQueryStats / GetPageStats: "The data will be updated every week."
// - SubmitUrlBatch: at most 500 URLs per batch, within the quota from GetUrlSubmissionQuota.
// The API key is per user and works for every site that user verified. It is never logged or
// returned: errors are rebuilt without the request URL.
import { envelope, badRequest } from './contract.mjs';
import { comparisonEventWarnings } from './calendar.mjs';
import { addDays, daysBetween, isIsoDate, todayPacific } from './dates.mjs';
import { ctrPercent, pctChange, round, share } from './metrics.mjs';
import { GscError } from './gsc.mjs';
import { rules, checkWriteAllowed, requireOnProperty, appendWriteLog, readWriteLog, withLock, RESUBMIT_WINDOW_HOURS } from './indexing.mjs';
import { randomUUID } from 'node:crypto';

export const BING_HOST = 'https://ssl.bing.com/webmaster/api.svc/json/';
export const BING_BATCH_MAX = 500;
export const BING_ALL_VERTICALS_SINCE = '2023-03-24';
const NOT_CONFIGURED = new GscError('forbidden', 'Bing Webmaster Tools is not connected.', { reason: 'bing_not_configured',
  why: 'The Bing tools need your Bing Webmaster Tools API key.',
  nextStep: 'In Bing Webmaster Tools, open Settings > API access, generate an API key, and set it as BURNS_GSC_BING_API_KEY (or the "Bing Webmaster API key" setting in the extension or plugin). Restart the MCP.' });

export function bingKey(env = process.env) {
  const k = (env.BURNS_GSC_BING_API_KEY || '').trim();
  return k || null;
}

/** Map a Bing error body or network failure to a GscError. The message never includes the request URL. */
export function mapBingError(status, body, err) {
  if (err) return new GscError('upstream_error', `Bing request failed: ${err.name === 'TimeoutError' ? 'timed out' : (err.cause?.code || err.code || 'network error')}.`, { reason: 'network', retryable: true, nextStep: 'Check the network and retry.' });
  const m = String(body?.Message || '');
  if (/InvalidApiKey|ApiKey/i.test(m)) return new GscError('forbidden', 'Bing rejected the API key.', { reason: 'credentials_invalid', why: 'The Bing Webmaster API key is wrong, deleted, or regenerated.', nextStep: 'Generate a new key in Bing Webmaster Tools (Settings > API access) and update BURNS_GSC_BING_API_KEY.' });
  if (/NotAuthorized|UserNotAuthorized|NotVerified|SiteNotVerified|Unauthorized/i.test(m) || status === 401 || status === 403) return new GscError('forbidden', `Bing refused access to this site (${m || status}).`, { reason: 'no_property_access', why: 'The site is not verified for the Bing account behind this API key.', nextStep: 'Call bing_list_sites and use a verified site URL exactly as listed.' });
  if (/Throttle|Quota|Exceeded/i.test(m) || status === 429) return new GscError('rate_limited', `Bing quota or rate limit (${m || status}).`, { reason: 'bing_quota', retryable: !/Quota/i.test(m), nextStep: 'Wait and retry, or check the quota with a dry run of bing_submit_urls.' });
  if (status >= 500) return new GscError('upstream_error', `Bing returned a server error (${status}).`, { reason: 'bing_unavailable', retryable: true, nextStep: 'Retry shortly.' });
  return new GscError('bad_request', `Bing rejected the request (${m || status}).`, { reason: 'invalid_request', why: m || null, nextStep: 'Check the site URL with bing_list_sites and the URLs sent.' });
}

/** Default transport. Tests inject gsc.api.bing. */
export function bingTransport(key, fetchFn = fetch) {
  return async (method, { query = {}, body } = {}) => {
    const qs = new URLSearchParams({ ...query, apikey: key });
    let res;
    try {
      res = await fetchFn(`${BING_HOST}${method}?${qs}`, {
        method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json; charset=utf-8' },
        ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000),
      });
    } catch (e) { throw mapBingError(0, null, e); }
    let json = null;
    try { json = await res.json(); } catch { /* empty body */ }
    if (!res.ok) throw mapBingError(res.status, json);
    return json?.d ?? null;
  };
}

function bing(gsc) {
  if (gsc.api?.bing) return gsc.api.bing;
  const key = bingKey();
  if (!key) throw NOT_CONFIGURED;
  gsc.api = gsc.api || {};
  gsc.api.bing = bingTransport(key);
  return gsc.api.bing;
}

async function call(gsc, method, opts, log, purpose) {
  const entry = { purpose, method, siteUrl: opts?.query?.siteUrl || opts?.body?.siteUrl || null, retrievedAt: null };
  log.push(entry);
  const delays = gsc.retryDelays || [1000, 3000];
  for (let attempt = 0; ; attempt++) {
    try {
      const d = await bing(gsc)(method, opts);
      entry.retrievedAt = gsc.now().toISOString();
      return d;
    } catch (e) {
      const mapped = e instanceof GscError ? e : mapBingError(0, null, e);
      if (mapped.retryable && attempt < delays.length) { await new Promise((r) => setTimeout(r, delays[attempt])); continue; }
      entry.error = mapped.code; throw mapped;
    }
  }
}

/** "/Date(1316156400000-0700)/" to a Pacific YYYY-MM-DD (Bing reports on Pacific time). */
export function bingDate(s) {
  const m = String(s || '').match(/\/Date\((-?\d+)/);
  if (m) return todayPacific(new Date(Number(m[1])));
  if (isIsoDate(String(s).slice(0, 10))) return String(s).slice(0, 10);
  return null;
}

/** Window: explicit dates, or `days` (default 28) ending yesterday (Pacific). */
export function bingWindow({ startDate, endDate, days }, now = new Date()) {
  const n = days ?? 28;
  if (!Number.isInteger(n) || n < 1 || n > 486) throw badRequest('days must be an integer from 1 to 486.');
  for (const [k, v] of [['startDate', startDate], ['endDate', endDate]]) if (v != null && !isIsoDate(v)) throw badRequest(`${k} must be a real date in YYYY-MM-DD format.`);
  const today = todayPacific(now);
  const end = endDate || addDays(today, -1);
  const start = startDate || addDays(end, -(n - 1));
  if (start > end) throw badRequest(`startDate ${start} is after endDate ${end}.`);
  if (end > today) throw badRequest(`endDate ${end} is in the future (today is ${today} Pacific).`);
  return { startDate: start, endDate: end, days: daysBetween(start, end), endSource: endDate ? 'requested' : 'yesterday' };
}

function sumDays(rows, w) {
  const inW = rows.filter((r) => r.date && r.date >= w.startDate && r.date <= w.endDate);
  const clicks = inW.reduce((a, r) => a + (r.clicks || 0), 0);
  const impressions = inW.reduce((a, r) => a + (r.impressions || 0), 0);
  return { clicks, impressions, ctrPercent: round(ctrPercent(clicks, impressions), 4), daysWithData: new Set(inW.map((r) => r.date)).size };
}

const VERTICALS_NOTE = `Bing site totals include clicks and impressions from all verticals (Web, Chat, News, Images, Videos, Knowledge Panel) since ${BING_ALL_VERTICALS_SINCE}, so query and page rows (web results) do not add up to them.`;

export async function bingListSites(gsc) {
  const log = [];
  const d = await call(gsc, 'GetUserSites', {}, log, 'sites');
  const sites = (d || []).map((s) => ({ siteUrl: s.Url, verified: !!s.IsVerified })).sort((a, b) => (a.siteUrl < b.siteUrl ? -1 : 1));
  return envelope('bing_list_sites', {
    status: sites.length ? 'ok' : 'empty', listKey: 'sites', sortedBy: 'siteUrl', sortOrder: 'asc', sites, requests: log,
    ...(sites.length ? {} : { emptyBecause: 'The Bing account behind this API key has no sites.', nextStep: 'Add and verify the site in Bing Webmaster Tools (it can import from Search Console).' }),
  });
}

async function dailyStats(gsc, siteUrl, log) {
  const d = await call(gsc, 'GetRankAndTrafficStats', { query: { siteUrl } }, log, 'daily traffic');
  return (d || []).map((r) => ({ date: bingDate(r.Date), clicks: r.Clicks || 0, impressions: r.Impressions || 0 })).sort((a, b) => (a.date < b.date ? -1 : 1));
}

export async function bingGetSiteSummary(gsc, args, { now } = {}) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from bing_list_sites).');
  const log = [];
  const days = await dailyStats(gsc, args.siteUrl, log);
  // Bing lags a few days. Without an endDate, end at its latest day so both windows have full data.
  const latestDay = days.at(-1)?.date || null;
  const yesterday = bingWindow({ days: 1 }, now?.()).endDate;
  const auto = !args.endDate && !args.startDate && latestDay && latestDay < yesterday;
  const w = bingWindow(auto ? { ...args, endDate: latestDay } : args, now?.());
  if (auto) w.endSource = 'bing_latest_data';
  const cEnd = addDays(w.startDate, -1);
  const c = { startDate: addDays(cEnd, -(w.days - 1)), endDate: cEnd, days: w.days, source: 'prior_same_length' };
  const cur = sumDays(days, w); const prev = sumDays(days, c);
  const warnings = [{ code: 'BING_ALL_VERTICALS', message: VERTICALS_NOTE }, ...comparisonEventWarnings(w, c)];
  const latest = days.at(-1)?.date || null;
  if (auto) warnings.push({ code: 'BING_WINDOW_SHIFTED', message: `Bing's latest day of data is ${latestDay}, so the window ends there instead of yesterday (${yesterday}), keeping both periods complete.` });
  if (latest && latest < w.endDate) warnings.push({ code: 'BING_DATA_LAGS', message: `Bing's latest day of data is ${latest}; the window ends ${w.endDate}. Days after ${latest} are missing, not zero.` });
  if (!days.length) warnings.push({ code: 'BING_NO_DATA', message: `Bing returned no traffic data at all for ${args.siteUrl}. The site may be newly added or not yet verified in Bing Webmaster Tools, or Bing has not processed it. The zeros here mean no data, not no traffic.` });
  else if (cur.daysWithData < w.days) warnings.push({ code: 'BING_DAYS_MISSING', message: `Bing returned data for ${cur.daysWithData} of ${w.days} days in the window.` });
  if (w.startDate < BING_ALL_VERTICALS_SINCE || c.startDate < BING_ALL_VERTICALS_SINCE) warnings.push({ code: 'BING_VERTICALS_CHANGED', message: `Bing added Chat and other verticals to these totals on ${BING_ALL_VERTICALS_SINCE}; a window before that date is not comparable.` });
  return envelope('bing_get_site_summary', {
    status: cur.impressions > 0 ? 'ok' : 'empty', siteUrl: args.siteUrl, window: w, comparison: c,
    latestDataDate: latest, totals: cur, comparisonTotals: prev,
    changes: { clicksPct: pctChange(cur.clicks, prev.clicks), impressionsPct: pctChange(cur.impressions, prev.impressions), ctrPoints: cur.ctrPercent != null && prev.ctrPercent != null ? round(cur.ctrPercent - prev.ctrPercent, 4) : null },
    dateBasis: 'Bing reports dates on Pacific time.', warnings, requests: log,
  });
}

async function topRows(gsc, args, { now, method, key, tool }) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from bing_list_sites).');
  const w = bingWindow(args, now?.());
  const log = [];
  const raw = await call(gsc, method, { query: { siteUrl: args.siteUrl } }, log, `${key} rows`);
  const all = (raw || []).map((r) => ({ key: r.Query, date: bingDate(r.Date), clicks: r.Clicks || 0, impressions: r.Impressions || 0, avgImpressionPosition: r.AvgImpressionPosition, avgClickPosition: r.AvgClickPosition }));
  // Weekly rows are dated by week; keep a week when its date falls in the window.
  const inW = all.filter((r) => r.date && r.date >= w.startDate && r.date <= w.endDate);
  const by = new Map();
  for (const r of inW) {
    const g = by.get(r.key) || { [key]: r.key, clicks: 0, impressions: 0, _ip: 0, _iw: 0, _cp: 0, _cw: 0 };
    g.clicks += r.clicks; g.impressions += r.impressions;
    if (r.avgImpressionPosition > 0 && r.impressions > 0) { g._ip += r.avgImpressionPosition * r.impressions; g._iw += r.impressions; }
    if (r.avgClickPosition > 0 && r.clicks > 0) { g._cp += r.avgClickPosition * r.clicks; g._cw += r.clicks; }
    by.set(r.key, g);
  }
  const sortBy = args.sortBy || 'clicks';
  const rows = [...by.values()].map((g) => ({ [key]: g[key], clicks: g.clicks, impressions: g.impressions, ctrPercent: round(ctrPercent(g.clicks, g.impressions), 4),
    avgImpressionPosition: g._iw ? round(g._ip / g._iw, 2) : null, avgClickPosition: g._cw ? round(g._cp / g._cw, 2) : null }))
    .sort((a, b) => (b[sortBy] ?? 0) - (a[sortBy] ?? 0) || b.impressions - a.impressions);
  const limit = args.limit ?? 50;
  const returned = rows.slice(0, limit);
  const weeks = [...new Set(inW.map((r) => r.date))].sort();
  const days = await dailyStats(gsc, args.siteUrl, log);
  const site = sumDays(days, w);
  const rowsTotal = rows.reduce((a, r) => ({ clicks: a.clicks + r.clicks, impressions: a.impressions + r.impressions }), { clicks: 0, impressions: 0 });
  const allDates = all.map((r) => r.date).filter(Boolean).sort();
  const warnings = [{ code: 'BING_WEEKLY_ROWS', message: `Bing updates ${key} rows weekly. The window ${w.startDate} to ${w.endDate} kept ${weeks.length} weekly row date(s)${weeks.length ? ` (${weeks[0]} to ${weeks.at(-1)})` : ''}, so its edges are rounded to Bing's weeks.` }];
  if (allDates.length && allDates[0] > w.startDate) warnings.push({ code: 'BING_HISTORY_SHORT', message: `Bing returned ${key} rows from ${allDates[0]} only; earlier weeks in the window are missing, not zero.` });
  return envelope(tool, {
    status: returned.length ? 'ok' : 'empty', siteUrl: args.siteUrl, window: w, weeksIncluded: weeks,
    listKey: 'rows', sortedBy: sortBy, sortOrder: 'desc', limitApplied: limit, rows: returned,
    totalsOfAllRows: { ...rowsTotal, rows: rows.length, note: 'Sum of every row in the window, before the limit.' },
    coverage: { siteTotals: site, clicksShareOfSiteTotals: share(rowsTotal.clicks, site.clicks), impressionsShareOfSiteTotals: share(rowsTotal.impressions, site.impressions), note: VERTICALS_NOTE },
    methodLimits: ['Bing returns the top rows only; rare queries and pages are not listed.', 'Positions are averaged across weeks, weighted by impressions (impression position) and by clicks (click position).'],
    dateBasis: 'Bing reports dates on Pacific time.', warnings, requests: log,
    ...(returned.length ? {} : { emptyBecause: `Bing returned no ${key} rows dated inside the window.`, nextStep: 'Widen the window (Bing rows are weekly), or check the site with bing_list_sites.' }),
  });
}

export const bingTopQueries = (gsc, a, o = {}) => topRows(gsc, a, { ...o, method: 'GetQueryStats', key: 'query', tool: 'bing_top_queries' });
export const bingTopPages = (gsc, a, o = {}) => topRows(gsc, a, { ...o, method: 'GetPageStats', key: 'page', tool: 'bing_top_pages' });

/** Submit URLs to Bing: same write rules as the Google submits (dry run, 24-hour repeat guard, local log). */
export async function bingSubmitUrls(gsc, args, { now } = {}) {
  const log = [];
  const at = now?.() || gsc.now();
  const { siteUrl } = args;
  const urls = [...new Set(args.urls || [])];
  const r = rules(gsc);
  const attemptId = randomUUID();
  const logEntry = (outcome, extra = {}) => appendWriteLog(r.logPath, { at: new Date(gsc.now()).toISOString(), attemptId, tool: 'bing_submit_urls', siteUrl, outcome, confirm: args.confirm === true, ...extra });
  const refuse = (e) => { try { logEntry(`refused_${e.reason || e.code}`, { message: e.message, urlCount: urls.length }); } catch { /* the refusal stands */ } return e; };
  try {
    if (!siteUrl) throw badRequest('siteUrl is required (from bing_list_sites).');
    if (!urls.length) throw badRequest('Pass at least one URL in urls.');
    if (urls.length > BING_BATCH_MAX) throw badRequest(`At most ${BING_BATCH_MAX} URLs per call; got ${urls.length}.`, 'Split the list.');
    for (const u of urls) requireOnProperty(siteUrl, u, 'URL');
    checkWriteAllowed(gsc, siteUrl);
    const sites = await call(gsc, 'GetUserSites', {}, log, 'sites (verification check)');
    const site = (sites || []).find((s) => s.Url === siteUrl);
    if (!site) throw new GscError('forbidden', `${siteUrl} is not one of this Bing account's sites.`, { reason: 'no_property_access', nextStep: 'Call bing_list_sites and pass a siteUrl exactly as listed.' });
    if (!site.IsVerified) throw new GscError('forbidden', `${siteUrl} is not verified in Bing Webmaster Tools.`, { reason: 'site_not_verified', nextStep: 'Verify the site in Bing Webmaster Tools first.' });
  } catch (e) { throw refuse(e); }

  const q = await call(gsc, 'GetUrlSubmissionQuota', { query: { siteUrl } }, log, 'submission quota');
  const quota = { dailyRemaining: q?.DailyQuota ?? null, monthlyRemaining: q?.MonthlyQuota ?? null };
  const lockPath = r.logPath ? `${r.logPath}.lock` : null;
  const plan = await withLock(lockPath, async () => {
    const entries = readWriteLog(r.logPath).filter((e) => e.tool === 'bing_submit_urls' && e.siteUrl === siteUrl);
    const failed = new Set(entries.filter((e) => e.outcome === 'failed').map((e) => `${e.attemptId} ${e.url}`));
    const recent = (url) => entries.find((e) => e.url === url && (e.outcome === 'submitted' || (e.outcome === 'submitting' && !failed.has(`${e.attemptId} ${e.url}`))) && at.getTime() - new Date(e.at).getTime() < RESUBMIT_WINDOW_HOURS * 3600000) || null;
    const skipped = []; const send = [];
    for (const url of urls) { const prev = recent(url); if (prev && !args.resubmit) skipped.push({ url, reason: 'recently_submitted', lastSubmitted: prev.at }); else send.push(url); }
    const room = Math.min(quota.dailyRemaining ?? Infinity, quota.monthlyRemaining ?? Infinity);
    for (const url of send.splice(Number.isFinite(room) ? Math.max(0, room) : send.length)) skipped.push({ url, reason: 'bing_quota', detail: `Bing reports ${quota.dailyRemaining} left today and ${quota.monthlyRemaining} this month.` });
    if (args.confirm !== true) { logEntry('dry_run', { urlCount: urls.length, wouldSend: send.length }); return { send, skipped, dry: true }; }
    for (const url of send) logEntry('submitting', { url });
    return { send, skipped, dry: false };
  });
  const base = { siteUrl, quotaBefore: quota, skipped: plan.skipped, calls: log,
    writeRules: { writesEnabled: true, confirmRequired: true, resubmitWindowHours: RESUBMIT_WINDOW_HOURS, auditLog: 'local JSONL, fsynced before and after each submit' } };
  if (plan.dry) {
    return envelope('bing_submit_urls', { ...base, status: 'ok', action: 'dry_run', wouldSubmit: plan.send,
      nextStep: plan.send.length ? 'Show the user this list. Call again with confirm: true only after they say yes.' : 'Nothing to send.' });
  }
  if (!plan.send.length) return envelope('bing_submit_urls', { ...base, status: 'ok', action: 'nothing_sent', submitted: [] });
  try {
    await call(gsc, 'SubmitUrlBatch', { body: { siteUrl, urlList: plan.send } }, log, 'submit batch');
  } catch (e) {
    for (const url of plan.send) { try { logEntry('failed', { url, code: e.code, reason: e.reason || null }); } catch { /* logged best effort */ } }
    throw e;
  }
  for (const url of plan.send) logEntry('submitted', { url });
  return envelope('bing_submit_urls', { ...base, status: 'ok', action: 'submitted', submitted: plan.send.map((url) => ({ url })),
    note: 'Bing accepted the batch. It decides when to crawl; check bing_top_pages or Bing Webmaster Tools URL Inspection later.' });
}

// CrawlIssues flags (Microsoft.Bing.Webmaster.Api CrawlIssues enum). Microsoft's own sample maps 32 to ContainsMalware.
export const CRAWL_ISSUE_FLAGS = [[1, 'Code301'], [2, 'Code302'], [4, 'Code4xx'], [8, 'Code5xx'], [16, 'BlockedByRobotsTxt'], [32, 'ContainsMalware'], [64, 'ImportantUrlBlockedByRobotsTxt'], [128, 'DnsErrors'], [256, 'TimeOutErrors']];
const ISSUE_SEVERITY = { ContainsMalware: 0, ImportantUrlBlockedByRobotsTxt: 1, Code5xx: 2, DnsErrors: 2, TimeOutErrors: 2, Code4xx: 3, BlockedByRobotsTxt: 4, Code302: 5, Code301: 6 };

/** Decode a CrawlIssues value: a number bitmask, or names as the XML API returns them. Unknown bits are kept. */
export function decodeCrawlIssues(v) {
  if (typeof v === 'string' && !/^\d+$/.test(v)) return v.split(/[\s,]+/).filter(Boolean);
  let n = Number(v) || 0; const out = [];
  for (const [bit, name] of CRAWL_ISSUE_FLAGS) if (n & bit) { out.push(name); n &= ~bit; }
  for (let bit = 1; n; bit <<= 1) if (n & bit) { out.push(`unknown_${bit}`); n &= ~bit; }
  return out;
}

export async function bingCrawlIssues(gsc, args) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from bing_list_sites).');
  const log = [];
  const d = await call(gsc, 'GetCrawlIssues', { query: { siteUrl: args.siteUrl } }, log, 'crawl issues');
  const rows = (d || []).map((r) => {
    const issues = decodeCrawlIssues(r.Issues);
    return { url: r.Url, httpCode: r.HttpCode ?? null, issues, inLinks: r.InLinks ?? null, severity: Math.min(...issues.map((i) => ISSUE_SEVERITY[i] ?? 9), 9) };
  });
  const filter = args.issue ? rows.filter((r) => r.issues.includes(args.issue)) : rows;
  filter.sort((a, b) => a.severity - b.severity || (b.inLinks ?? 0) - (a.inLinks ?? 0));
  const counts = {};
  for (const r of rows) for (const i of r.issues) counts[i] = (counts[i] || 0) + 1;
  const limit = args.limit ?? 100;
  return envelope('bing_crawl_issues', {
    status: filter.length ? 'ok' : 'empty', siteUrl: args.siteUrl, issueFilter: args.issue || null,
    counts, totalUrls: rows.length, listKey: 'urls', sortedBy: 'severity, then inLinks', sortOrder: 'asc, desc',
    urls: filter.slice(0, limit).map(({ severity, ...r }) => r),
    methodLimits: ['Microsoft says a fixed issue can take a few days to leave this list.', 'Severity order: malware, important URL blocked by robots.txt, server/DNS/timeout errors, 4xx, robots.txt blocks, then redirects.'],
    requests: log, warnings: [],
    ...(filter.length ? {} : { emptyBecause: args.issue ? `Bing lists no URLs with ${args.issue}.` : 'Bing lists no crawl issues for this site.' }),
  });
}

export async function bingUrlInfo(gsc, args) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from bing_list_sites).');
  if (!args.url) throw badRequest('url is required.');
  requireOnProperty(args.siteUrl, args.url, 'URL');
  const log = [];
  const d = await call(gsc, 'GetUrlInfo', { query: { siteUrl: args.siteUrl, url: args.url } }, log, 'url info');
  // Bing returns /Date(-62135568000000)/ (year 0001) for dates it does not have.
  const iso = (s) => { const m = String(s || '').match(/\/Date\((-?\d+)/); return m && Number(m[1]) > 0 ? new Date(Number(m[1])).toISOString() : null; };
  const known = !!(d && (iso(d.DiscoveryDate) || iso(d.LastCrawledDate) || d.HttpStatus));
  return envelope('bing_url_info', {
    status: known ? 'ok' : 'empty', siteUrl: args.siteUrl, url: args.url,
    info: d ? { url: d.Url, httpStatus: d.HttpStatus ?? null, lastCrawled: iso(d.LastCrawledDate), discovered: iso(d.DiscoveryDate), documentSizeBytes: d.DocumentSize ?? null, anchorCount: d.AnchorCount ?? null, isPage: d.IsPage ?? null, childUrlCount: d.TotalChildUrlCount ?? null } : null,
    methodLimits: ['This is Bing\'s crawl record for the URL, not a statement that it ranks. httpStatus 0 means Bing has no fetch result on record.'],
    requests: log, warnings: [],
    ...(known ? {} : { emptyBecause: 'Bing has no crawl record for this URL.', nextStep: 'Submit it with bing_submit_urls (writes on), or check the URL is exactly as Bing would see it.' }),
  });
}
