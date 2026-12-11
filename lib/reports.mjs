// One-call reports built from the other tools. Each section keeps its source tool's window, coverage
// and warnings; findings are plain statements tied to the section that backs them. Nothing here is a
// new number: every figure comes from a section's own result.
import { envelope, badRequest } from './contract.mjs';
import { getSiteSummary, listSites } from './reads.mjs';
import { getRankingChanges, detectChangePoints, scoreOpportunities, findLostQueries } from './analyses.mjs';
import { inspectUrls, listSitemaps } from './indexing.mjs';
import { ga4GetSummary } from './ga4.mjs';
import { bingGetSiteSummary, bingKey } from './bing.mjs';
import { getCrawlStats } from './crawl.mjs';
import { getStore } from './storage.mjs';
import { isPlatformProperty } from './platform.mjs';
import { addDays } from './dates.mjs';
import { round, pctChange } from './metrics.mjs';
import { getAiPerformance, aiRowsByPage } from './ai.mjs';
import { AI_DATA_START } from './contract.mjs';
import { AI_SCOPE_TYPES } from './gsc.mjs';

const CRAWL_NEAR_DAYS = 7;
// A losing page "gained AI impressions" when they rose at least this much, by this many.
const AI_GAIN_RATIO = 1.25; const AI_GAIN_MIN = 10;

/** Crawl stats findings for a drop report: Google's crawl rate, response time and server errors set
 * against the days clicks stepped down. Crawl stats come only from imported exports (Google has no
 * API for the report), so a missing import is stated, never read as "no crawl problem". */
export function crawlFindings(crawl, clickSteps, window) {
  const out = [];
  if (!crawl || crawl.status === 'empty' || !crawl.daily?.length) return out;
  const cw = crawl.window;
  if (window?.startDate && cw.endDate < window.startDate) {
    out.push({ source: 'crawlStats', text: `Imported crawl stats end on ${cw.endDate}, before this window starts, so they can't speak to it. Import a newer Crawl Stats export.` });
    return out;
  }
  const near = (list, d) => list.filter((x) => x.date && Math.abs(Date.parse(`${x.date}T00:00:00Z`) - Date.parse(`${d}T00:00:00Z`)) <= CRAWL_NEAR_DAYS * 86400000);
  const used = new Set();
  const reqShifts = crawl.shifts?.requests || [];
  const timeShifts = crawl.shifts?.avgResponseMs || [];
  for (const step of clickSteps) {
    const d = step.date;
    if (d < addDays(cw.startDate, CRAWL_NEAR_DAYS) || d > addDays(cw.endDate, -CRAWL_NEAR_DAYS)) {
      out.push({ source: 'crawlStats', text: `Crawl stats cover ${cw.startDate} to ${cw.endDate}, not the ${CRAWL_NEAR_DAYS} days either side of the ${d} clicks step, so crawl rate there is unknown.` });
      continue;
    }
    const r = near(reqShifts, d); const t = near(timeShifts, d).filter((x) => x.afterMean > x.beforeMean);
    for (const x of r) { used.add(`r${x.date}`); out.push({ source: 'crawlStats', text: `Google's crawl requests ${x.afterMean < x.beforeMean ? 'fell' : 'rose'} around ${x.date} (about ${x.beforeMean} to ${x.afterMean} a day), within ${CRAWL_NEAR_DAYS} days of the ${d} clicks step.` }); }
    for (const x of t) { used.add(`t${x.date}`); out.push({ source: 'crawlStats', text: `Average response time rose around ${x.date} (about ${x.beforeMean} to ${x.afterMean} ms), within ${CRAWL_NEAR_DAYS} days of the ${d} clicks step.` }); }
    if (!r.length && !t.length) out.push({ source: 'crawlStats', text: `Crawl requests and response time did not shift within ${CRAWL_NEAR_DAYS} days of the ${d} clicks step, so a crawl slowdown is unlikely to explain it.` });
  }
  // Shifts inside the window that no clicks step accounts for.
  const inWin = (x) => !window?.startDate || (x.date >= window.startDate && x.date <= (window.endDate || x.date));
  for (const x of reqShifts.filter((x) => inWin(x) && !used.has(`r${x.date}`) && x.afterMean < x.beforeMean)) out.push({ source: 'crawlStats', text: `Google's crawl requests fell around ${x.date} (about ${x.beforeMean} to ${x.afterMean} a day) with no matching step in clicks.` });
  for (const x of timeShifts.filter((x) => inWin(x) && !used.has(`t${x.date}`) && x.afterMean > x.beforeMean)) out.push({ source: 'crawlStats', text: `Average response time rose around ${x.date} (about ${x.beforeMean} to ${x.afterMean} ms) with no matching step in clicks.` });
  const shares = crawl.latestBreakdown ? ` Shares cover the ${crawl.latestBreakdown.exportDate} export's whole window (about 90 days).` : '';
  for (const f of crawl.flags || []) out.push({ source: 'crawlStats', text: `${f.message}${f.code === 'HOST_STATUS' ? '' : shares}` });
  return out;
}

const fmtPct = (v) => (v == null ? 'n/a' : `${v > 0 ? '+' : ''}${round(v, 1)}%`);

/** Run a section; an error becomes a section error, never a failed report. */
async function section(name, fn, out) {
  try { const r = await fn(); out.sections[name] = r; return r; } catch (e) {
    out.sectionErrors.push({ section: name, code: e.code || 'error', reason: e.reason || null, message: e.message, nextStep: e.nextStep || null });
    return null;
  }
}

const collectWarnings = (sections) => Object.entries(sections).flatMap(([name, r]) => (r?.warnings || []).map((w) => ({ code: w.code, message: `[${name}] ${w.message}` })))
  .filter((w, i, a) => a.findIndex((x) => x.code === w.code && x.message.replace(/^\[[^\]]+\] /, '') === w.message.replace(/^\[[^\]]+\] /, '')) === i);
const collectRequests = (sections) => Object.entries(sections).flatMap(([name, r]) => (r?.requests || r?.calls || []).map((q) => ({ section: name, ...q })));

/** Trim a section to what a report reader needs, keeping its provenance fields. */
function trimSection(r, keep) {
  if (!r) return null;
  const o = { tool: r.tool, status: r.status };
  for (const k of ['window', 'comparison', 'settledThrough', 'coverage', 'rowCoverage', ...keep]) if (r[k] !== undefined) o[k] = r[k];
  return o;
}

export async function multiSiteOverview(gsc, args, { now } = {}) {
  const max = Math.min(args.maxSites ?? 20, 50);
  const listed = (await listSites(gsc)).sites.filter((s) => s.readable);
  const wanted = args.sites?.length ? listed.filter((s) => args.sites.includes(s.siteUrl)) : listed;
  const missing = args.sites?.length ? args.sites.filter((u) => !listed.some((s) => s.siteUrl === u)) : [];
  const run = wanted.slice(0, max);
  const rows = []; const errors = [];
  const queue = [...run];
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (let s = queue.shift(); s; s = queue.shift()) {
      try {
        const r = await getSiteSummary(gsc, { siteUrl: s.siteUrl, days: args.days ?? 28, searchType: args.searchType }, { now });
        rows.push({ siteUrl: s.siteUrl, permissionLevel: s.permissionLevel, window: { startDate: r.window?.startDate ?? r.startDate, endDate: r.window?.endDate ?? r.endDate },
          settledThrough: r.settledThrough, totals: { clicks: r.totals.clicks, impressions: r.totals.impressions, ctrPercent: r.totals.ctrPercent, position: r.totals.position },
          changes: r.changes ? { clicksPct: r.changes.clicksPct, impressionsPct: r.changes.impressionsPct, positionDelta: r.changes.positionDelta } : null,
          warningCodes: [...new Set((r.warnings || []).map((w) => w.code))] });
      } catch (e) { errors.push({ siteUrl: s.siteUrl, code: e.code || 'error', message: e.message }); }
    }
  }));
  const sortBy = args.sortBy || 'clicks';
  const val = (r) => (sortBy === 'clicksPct' ? r.changes?.clicksPct ?? Infinity : r.totals[sortBy] ?? 0);
  rows.sort((a, b) => (sortBy === 'clicksPct' ? val(a) - val(b) : val(b) - val(a)));
  const warnings = [];
  if (wanted.length > run.length) warnings.push({ code: 'SITES_CAPPED', message: `${wanted.length} properties are readable; ${run.length} were read (maxSites ${max}).` });
  if (missing.length) warnings.push({ code: 'SITES_NOT_FOUND', message: `Not readable with these credentials: ${missing.join(', ')}.` });
  const ends = [...new Set(rows.map((r) => r.window.endDate))];
  if (ends.length > 1) warnings.push({ code: 'WINDOWS_DIFFER', message: `Each property's window ends at its own settled day (${ends.sort().join(', ')}), so rows are not exactly the same dates.` });
  return envelope('multi_site_overview', {
    status: errors.length ? 'partial' : rows.length ? 'ok' : 'empty',
    listKey: 'sites', sortedBy: sortBy, sortOrder: sortBy === 'clicksPct' ? 'asc' : 'desc', sites: rows, errors,
    counts: { readable: listed.length, read: rows.length, failed: errors.length },
    methodLimits: ['Totals and changes come from get_site_summary for each property (window against the prior same-length period). Overlapping properties (a domain property and its URL-prefix properties) count the same traffic more than once; do not add rows up.'],
    warnings,
  });
}

const pts = (a, b) => (a == null || b == null ? null : round(100 * (a - b), 1));
const pct1 = (v) => (v == null ? 'n/a' : `${round(100 * v, 1)}%`);

/** Findings from the AI Overviews and AI Mode sections of diagnose_traffic_drop. */
export function aiFindings(ai, aiPages, summaryChanges) {
  const out = [];
  if (!ai) return out;
  const cur = ai.current; const prev = ai.comparisonPeriod; const ch = ai.changes;
  if (!(cur.ai.impressions > 0) && !(prev?.ai?.impressions > 0)) {
    out.push({ source: 'aiOverviews', text: `No AI Overview or AI Mode impressions in either window (${ai.window.startDate} to ${ai.window.endDate}), so AI features do not explain this drop.` });
    return out;
  }
  if (!prev || ch?.aiClicksPct === undefined || ai.comparison.startDate < AI_DATA_START) {
    out.push({ source: 'aiOverviews', text: `AI Overviews and AI Mode: ${cur.ai.clicks} clicks and ${cur.ai.impressions} impressions, ${pct1(cur.aiShare.impressions)} of impressions, ${ai.window.startDate} to ${ai.window.endDate}. The comparison window starts before ${AI_DATA_START}, so the change is not known.` });
    return out;
  }
  const nonAiPct = ch.basis === 'totals' && cur.nonAi && prev.nonAi ? pctChange(cur.nonAi.clicks, prev.nonAi.clicks) : null;
  const sharePts = pts(cur.aiShare.impressions, prev.aiShare.impressions);
  out.push({ source: 'aiOverviews', text: `AI Overviews and AI Mode: ${cur.ai.clicks} clicks and ${cur.ai.impressions} impressions now, ${prev.ai.clicks} and ${prev.ai.impressions} before (AI clicks ${fmtPct(ch.aiClicksPct)}). AI share of impressions ${pct1(cur.aiShare.impressions)}, was ${pct1(prev.aiShare.impressions)}. Clicks outside AI features ${fmtPct(nonAiPct)}.` });
  const fell = summaryChanges?.clicksPct != null && summaryChanges.clicksPct < 0;
  const aiCtr = cur.ai.ctrPercent; const otherCtr = cur.nonAi?.ctrPercent;
  if (fell && sharePts != null && sharePts >= 2 && aiCtr != null && otherCtr != null && aiCtr < otherCtr) {
    out.push({ source: 'aiOverviews', text: `More of the impressions now come from AI features (up ${sharePts} points), where CTR is ${round(aiCtr, 2)}% against ${round(otherCtr, 2)}% elsewhere. Searches answered inside AI Overviews and AI Mode may explain part of the drop.` });
  } else if (fell && sharePts != null && sharePts < 2) {
    out.push({ source: 'aiOverviews', text: `The AI share of impressions moved ${sharePts > 0 ? '+' : ''}${sharePts} points, so a shift to AI answers does not explain the overall drop.` });
  }
  if (aiPages?.rows?.length) {
    const gained = aiPages.rows.filter((r) => r.aiImpressions.current - r.aiImpressions.comparison >= AI_GAIN_MIN && r.aiImpressions.current >= AI_GAIN_RATIO * r.aiImpressions.comparison);
    if (gained.length) {
      out.push({ source: 'aiPages', text: `Pages that lost clicks while their AI impressions rose: ${gained.slice(0, 5).map((r) => `${r.page} (clicks ${r.clicks.comparison} to ${r.clicks.current}, AI impressions ${r.aiImpressions.comparison} to ${r.aiImpressions.current})`).join('; ')}.` });
    } else {
      out.push({ source: 'aiPages', text: `None of the ${aiPages.rows.length} pages that lost the most clicks gained AI impressions, so AI features are an unlikely cause for those pages.` });
    }
  }
  return out;
}

export async function diagnoseTrafficDrop(gsc, args, { now } = {}) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from list_sites).');
  const out = { sections: {}, sectionErrors: [] };
  const base = { siteUrl: args.siteUrl, searchType: args.searchType, startDate: args.startDate, endDate: args.endDate, days: args.days ?? 28, comparisonStartDate: args.comparisonStartDate, comparisonEndDate: args.comparisonEndDate };
  const summary = await section('summary', () => getSiteSummary(gsc, base, { now }), out);
  if (!summary) throw Object.assign(new Error(out.sectionErrors[0]?.message || 'Could not read the site summary.'), out.sectionErrors[0] || {});
  // Platform properties (social and video profiles) have no URL inspection, sitemaps or Crawl Stats.
  const platform = isPlatformProperty(args.siteUrl);
  let store = null; if (!platform) { try { store = getStore(gsc, { required: false }); } catch { store = null; } }
  const aiType = AI_SCOPE_TYPES.has(args.searchType || 'web');
  const sumWin = summary.window ?? { startDate: summary.startDate, endDate: summary.endDate };
  // The sections below do not depend on each other, so they run together; a slow one does not hold
  // the rest back, and the whole report stays well inside client timeouts.
  const [changes, pages, queries, lost, sitemaps, crawl, ai] = await Promise.all([
    section('changePoints', () => detectChangePoints(gsc, { siteUrl: args.siteUrl, searchType: args.searchType, days: 90, metric: 'clicks' }, { now }), out),
    section('pageChanges', () => getRankingChanges(gsc, { ...base, dimension: 'page', limit: 20 }, { now }), out),
    section('queryChanges', () => getRankingChanges(gsc, { ...base, dimension: 'query', limit: 20 }, { now }), out),
    section('lostQueries', () => findLostQueries(gsc, { ...base, dimension: 'query', limit: 20 }, { now }), out),
    platform ? null : section('sitemaps', () => listSitemaps(gsc, { siteUrl: args.siteUrl }, { now }), out),
    // Crawl stats: only from imported exports, and only when storage is on.
    store ? section('crawlStats', async () => {
      try { return await getCrawlStats(gsc, { siteUrl: args.siteUrl, label: args.crawlLabel }); } catch (e) {
        if (/several hosts/.test(e.message)) e.nextStep = 'Pass crawlLabel with one of them.';
        throw e;
      }
    }, out) : null,
    // AI Overviews and AI Mode: Google's generative AI data (scope generativeAi, from 2026-05-18).
    aiType && sumWin.endDate >= AI_DATA_START ? section('aiOverviews', () => getAiPerformance(gsc, { ...base, breakdown: 'none' }, { now }), out) : null,
  ]);
  const crawlChecked = !!(crawl && crawl.status !== 'empty' && crawl.daily?.length);

  // Then the two sections that need the pages that lost clicks: URL inspection and their AI impressions.
  const losers = platform ? [] : (pages?.declined || []).filter((r) => r.clicksDelta < 0).slice(0, args.inspectTop ?? 5).map((r) => r.page);
  const aiLosers = (pages?.declined || []).filter((r) => r.clicksDelta < 0).slice(0, 10);
  const pagesWin = pages?.window; const pagesCmp = pages?.comparison;
  const aiPagesOk = !!(ai && aiLosers.length && pagesWin && pagesCmp && pagesCmp.startDate >= AI_DATA_START);
  const [inspected, aiPages] = await Promise.all([
    losers.length ? section('indexCheck', () => inspectUrls(gsc, { siteUrl: args.siteUrl, urls: losers }), out) : null,
    aiPagesOk ? section('aiPages', async () => {
      const log = [];
      const st = args.searchType || 'web';
      const [now_, before] = await Promise.all([
        aiRowsByPage(gsc, args.siteUrl, { ...pagesWin, dataState: pagesWin.dataState || 'final' }, st, { log, purpose: 'AI rows by page (current)' }),
        aiRowsByPage(gsc, args.siteUrl, { ...pagesCmp, dataState: pagesCmp.dataState || 'final' }, st, { log, purpose: 'AI rows by page (comparison)' }),
      ]);
      const rows = aiLosers.map((r) => {
        const a = now_.byPage.get(r.page); const b = before.byPage.get(r.page);
        return { page: r.page, clicksDelta: r.clicksDelta, clicks: { comparison: r.comparison?.clicks ?? null, current: r.current?.clicks ?? null },
          aiImpressions: { comparison: b?.impressions ?? 0, current: a?.impressions ?? 0 }, aiClicks: { comparison: b?.clicks ?? 0, current: a?.clicks ?? 0 } };
      });
      const warnings = (now_.truncated || before.truncated) ? [{ code: 'SCAN_BUDGET', message: 'AI rows by page stopped at the scan budget; a page missing from them reads as 0 AI impressions.' }] : [];
      return { tool: 'get_ai_performance', status: 'ok', window: pagesWin, comparison: pagesCmp, rows, warnings, requests: log };
    }, out) : null,
  ]);
  const aiChecked = !!ai;

  const findings = [];
  const c = summary.changes;
  if (c) findings.push({ source: 'summary', text: `Clicks ${fmtPct(c.clicksPct)} and impressions ${fmtPct(c.impressionsPct)}, ${summary.window?.startDate ?? summary.startDate} to ${summary.window?.endDate ?? summary.endDate} against the prior period (${summary.totals.clicks} clicks now, ${summary.comparisonTotals?.clicks ?? 'n/a'} before). Position moved ${c.positionDelta ?? 'n/a'} (positive is worse).` });
  if (c && c.clicksPct != null && c.clicksPct >= 0) findings.push({ source: 'summary', text: 'Clicks did not fall in this window against the prior period, so there is no overall drop to explain. The sections below still list pages and queries that lost clicks.' });
  const ev = (summary.warnings || []).filter((w) => w.code === 'CALENDAR_EVENT_IN_WINDOW');
  for (const w of ev) findings.push({ source: 'summary', text: `Calendar effect: ${w.message}` });
  for (const p of (changes?.changePoints || []).filter((p) => p.afterMean < p.beforeMean).slice(-3)) findings.push({ source: 'changePoints', text: `Daily clicks stepped down on ${p.date} (from about ${p.beforeMean} to ${p.afterMean} a day${p.shape !== 'level_shift' ? `, ${p.shape}` : ''}${p.nearCalendarEvent ? `, near ${p.nearCalendarEvent}` : ''}).` });
  const topPages = (pages?.declined || []).slice(0, 5);
  if (topPages.length) findings.push({ source: 'pageChanges', text: `Pages that lost the most clicks: ${topPages.map((r) => `${r.page} (${r.clicksDelta}, position ${r.comparison.position} to ${r.current.position})`).join('; ')}.` });
  const qDecl = (queries?.declined || []).slice(0, 5);
  if (qDecl.length) findings.push({ source: 'queryChanges', text: `Queries that lost the most clicks: ${qDecl.map((r) => `"${r.query}" (${r.clicksDelta})`).join(', ')}.` });
  if (lost?.counts && lost.counts.clicksToZero + lost.counts.notObserved > 0) findings.push({ source: 'lostQueries', text: `${lost.counts.clicksToZero} queries still show impressions but went to zero clicks; ${lost.counts.notObserved} more are not in the current rows (lost, or privacy-suppressed).` });
  if (lost?.counts?.unreadPastScanBudget) findings.push({ source: 'lostQueries', text: `${lost.counts.unreadPastScanBudget} queries from the prior period were past the current read's scan budget, so whether they lost clicks is unknown. Run find_lost_queries with a higher scanBudget to check them.` });
  const notIndexed = (inspected?.results || []).filter((r) => r.indexed === false);
  if (notIndexed.length) findings.push({ source: 'indexCheck', text: `Not indexed now: ${notIndexed.map((r) => `${r.url} (${r.coverageState || r.verdict})`).join('; ')}.` });
  else if (inspected?.results?.length) findings.push({ source: 'indexCheck', text: `The ${inspected.results.length} pages that lost the most clicks are all still indexed, so look at ranking and demand before indexing.` });
  if (sitemaps?.summary?.withErrors) findings.push({ source: 'sitemaps', text: `${sitemaps.summary.withErrors} submitted sitemap(s) report errors.` });
  const steps = (changes?.changePoints || []).filter((p) => p.afterMean < p.beforeMean).slice(-3);
  findings.push(...crawlFindings(crawl, steps, summary.window ?? { startDate: summary.startDate, endDate: summary.endDate }));
  findings.push(...aiFindings(ai, aiPages, c));
  const aiNote = ai ? (aiLosers.length && !aiPagesOk ? `AI impressions on the pages that lost clicks were not compared: the comparison window starts before ${AI_DATA_START}, when Google began measuring them.` : null)
    : !aiType ? `AI Overviews and AI Mode were not checked: Google reports generative AI data for web, webMultimodal and discover only.`
      : sumWin.endDate < AI_DATA_START ? `AI Overviews and AI Mode were not checked: the window ends before ${AI_DATA_START}, when Google began measuring them.`
        : 'AI Overviews and AI Mode could not be read; see sectionErrors.';
  const crawlNote = platform ? 'This is a platform property (a social or video profile): URL inspection, sitemaps and Crawl Stats do not apply and were not checked.' : crawlChecked ? null : !store
    ? 'Crawl rate and server errors were not checked: Google has no API for the Crawl Stats report, and storage is off, so no export can be imported. Turn on storage and run import_crawl_stats on the Crawl Stats export to add them.'
    : (crawl ? 'Crawl rate and server errors were not checked: no Crawl Stats export has been imported for this property. Export it from Search Console > Settings > Crawl stats and run import_crawl_stats.' : null);

  return envelope('diagnose_traffic_drop', {
    status: out.sectionErrors.length ? 'partial' : 'ok', siteUrl: args.siteUrl,
    window: summary.window ?? { startDate: summary.startDate, endDate: summary.endDate }, comparison: summary.comparison, settledThrough: summary.settledThrough,
    findings, listKey: 'findings',
    sections: {
      summary: trimSection(summary, ['totals', 'comparisonTotals', 'changes']),
      changePoints: trimSection(changes, ['changePoints', 'trendSummary']),
      pageChanges: trimSection(pages, ['counts', 'declined']),
      queryChanges: trimSection(queries, ['counts', 'declined']),
      lostQueries: trimSection(lost, ['counts', 'clicksToZero']),
      indexCheck: trimSection(inspected, ['summary', 'results']),
      sitemaps: trimSection(sitemaps, ['summary']),
      aiOverviews: ai ? { tool: ai.tool, status: ai.status, window: ai.window, comparison: ai.comparison, current: ai.current, comparisonPeriod: ai.comparisonPeriod, changes: ai.changes } : null,
      aiPages: aiPages ? { window: aiPages.window, comparison: aiPages.comparison, rows: aiPages.rows } : null,
      crawlStats: crawlChecked ? { tool: crawl.tool, status: crawl.status, dataSource: crawl.dataSource, label: crawl.label, window: crawl.window, snapshots: crawl.snapshots, totals: crawl.totals, shifts: crawl.shifts, flags: crawl.flags, latestBreakdown: { exportDate: crawl.latestBreakdown.exportDate, comparedTo: crawl.latestBreakdown.comparedTo, response: crawl.latestBreakdown.response, hosts: crawl.latestBreakdown.hosts } } : null,
    },
    crawlStatsChecked: crawlChecked,
    aiOverviewsChecked: aiChecked,
    sectionErrors: out.sectionErrors,
    methodLimits: ['Findings restate numbers from the sections; each names its section. They are leads for a person to check, not a verdict on the cause.', 'Change points read the last 90 days of daily clicks, independent of the comparison window.', `Crawl findings match crawl request and response-time shifts within ${CRAWL_NEAR_DAYS} days of a clicks step; a match is timing, not proof of cause.`, 'AI findings compare Google\'s generative AI clicks and impressions (AI Overviews, AI Mode) between the two windows. More AI impressions on a page that lost clicks is a lead, not proof that AI answers took the clicks.', ...(aiNote ? [aiNote] : []), ...(crawlNote ? [crawlNote] : [])],
    warnings: collectWarnings(out.sections), requests: collectRequests(out.sections),
  });
}

export async function weeklyReport(gsc, args, { now } = {}) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from list_sites).');
  const out = { sections: {}, sectionErrors: [] };
  const days = args.days ?? 7;
  const base = { siteUrl: args.siteUrl, days };
  const summary = await section('summary', () => getSiteSummary(gsc, base, { now }), out);
  if (!summary) throw Object.assign(new Error(out.sectionErrors[0]?.message || 'Could not read the site summary.'), out.sectionErrors[0] || {});
  const queries = await section('queryChanges', () => getRankingChanges(gsc, { ...base, dimension: 'query', limit: 5 }, { now }), out);
  const pages = await section('pageChanges', () => getRankingChanges(gsc, { ...base, dimension: 'page', limit: 5 }, { now }), out);
  const lost = await section('lostQueries', () => findLostQueries(gsc, { ...base, limit: 5 }, { now }), out);
  const opps = await section('opportunities', () => scoreOpportunities(gsc, { siteUrl: args.siteUrl, days: 28, limit: 5 }, { now }), out);
  const platform = isPlatformProperty(args.siteUrl);
  const sitemaps = platform ? null : await section('sitemaps', () => listSitemaps(gsc, { siteUrl: args.siteUrl }, { now }), out);
  const ga4 = args.propertyId ? await section('ga4', () => ga4GetSummary(gsc, { propertyId: args.propertyId, days, channelGroup: 'Organic Search' }, { now }), out) : null;
  const bingSite = args.bingSiteUrl || null;
  const bing = bingSite && (gsc.api?.bing || bingKey()) ? await section('bing', () => bingGetSiteSummary(gsc, { siteUrl: bingSite, days }, { now }), out) : null;

  const highlights = [];
  const c = summary.changes;
  if (c) highlights.push({ source: 'summary', text: `Google: ${summary.totals.clicks} clicks (${fmtPct(c.clicksPct)}), ${summary.totals.impressions} impressions (${fmtPct(c.impressionsPct)}).` });
  const up = (queries?.improved || [])[0]; const down = (queries?.declined || [])[0];
  if (up) highlights.push({ source: 'queryChanges', text: `Biggest query gain: "${up.query}" (+${up.clicksDelta} clicks, position ${up.comparison.position} to ${up.current.position}).` });
  if (down) highlights.push({ source: 'queryChanges', text: `Biggest query loss: "${down.query}" (${down.clicksDelta} clicks, position ${down.comparison.position} to ${down.current.position}).` });
  const pDown = (pages?.declined || [])[0];
  if (pDown) highlights.push({ source: 'pageChanges', text: `Page with the biggest loss: ${pDown.page} (${pDown.clicksDelta} clicks).` });
  if (lost?.counts?.clicksToZero) highlights.push({ source: 'lostQueries', text: `${lost.counts.clicksToZero} queries went to zero clicks while still showing.` });
  const o = (opps?.rows || [])[0];
  if (o) highlights.push({ source: 'opportunities', text: `Top quick win: "${o.query}" at position ${o.position}, about ${o.adjustedClickUpside} more clicks a period if it reached position ${opps.targetPosition}.` });
  if (sitemaps?.summary?.withErrors) highlights.push({ source: 'sitemaps', text: `${sitemaps.summary.withErrors} sitemap(s) report errors.` });
  if (ga4?.totals) highlights.push({ source: 'ga4', text: `GA4 organic search: ${ga4.totals.sessions} sessions (${fmtPct(ga4.changes?.pct?.sessions)}), window ${ga4.window.startDate} to ${ga4.window.endDate}.` });
  if (bing?.totals) highlights.push({ source: 'bing', text: `Bing (all verticals): ${bing.totals.clicks} clicks (${fmtPct(bing.changes?.clicksPct)}), ${bing.totals.impressions} impressions.` });

  return envelope('weekly_report', {
    status: out.sectionErrors.length ? 'partial' : 'ok', siteUrl: args.siteUrl, days,
    window: summary.window ?? { startDate: summary.startDate, endDate: summary.endDate }, settledThrough: summary.settledThrough,
    highlights, listKey: 'highlights',
    sections: {
      summary: trimSection(summary, ['totals', 'comparisonTotals', 'changes']),
      queryChanges: trimSection(queries, ['counts', 'improved', 'declined']),
      pageChanges: trimSection(pages, ['counts', 'improved', 'declined']),
      lostQueries: trimSection(lost, ['counts', 'clicksToZero']),
      opportunities: trimSection(opps, ['rows', 'targetPosition']),
      sitemaps: trimSection(sitemaps, ['summary']),
      ga4: trimSection(ga4, ['totals', 'comparisonTotals', 'changes', 'channelGroup']),
      bing: trimSection(bing, ['totals', 'comparisonTotals', 'changes']),
    },
    sectionErrors: out.sectionErrors,
    methodLimits: ['Google, GA4 and Bing windows end on different days (settled day, 3 days back, yesterday) and count different things. Compare each against its own prior period, not against each other.', 'Quick wins use the last 28 days regardless of the report window.', ...(platform ? ['This is a platform property (a social or video profile), so sitemaps were not checked.'] : [])],
    warnings: collectWarnings(out.sections), requests: collectRequests(out.sections),
  });
}
