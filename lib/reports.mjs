// One-call reports built from the other tools. Each section keeps its source tool's window, coverage
// and warnings; findings are plain statements tied to the section that backs them. Nothing here is a
// new number: every figure comes from a section's own result.
import { envelope, badRequest } from './contract.mjs';
import { getSiteSummary, listSites } from './reads.mjs';
import { getRankingChanges, detectChangePoints, scoreOpportunities, findLostQueries } from './analyses.mjs';
import { inspectUrls, listSitemaps } from './indexing.mjs';
import { ga4GetSummary } from './ga4.mjs';
import { bingGetSiteSummary, bingKey } from './bing.mjs';
import { round } from './metrics.mjs';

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

export async function diagnoseTrafficDrop(gsc, args, { now } = {}) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from list_sites).');
  const out = { sections: {}, sectionErrors: [] };
  const base = { siteUrl: args.siteUrl, searchType: args.searchType, startDate: args.startDate, endDate: args.endDate, days: args.days ?? 28, comparisonStartDate: args.comparisonStartDate, comparisonEndDate: args.comparisonEndDate };
  const summary = await section('summary', () => getSiteSummary(gsc, base, { now }), out);
  if (!summary) throw Object.assign(new Error(out.sectionErrors[0]?.message || 'Could not read the site summary.'), out.sectionErrors[0] || {});
  const changes = await section('changePoints', () => detectChangePoints(gsc, { siteUrl: args.siteUrl, searchType: args.searchType, days: 90, metric: 'clicks' }, { now }), out);
  const pages = await section('pageChanges', () => getRankingChanges(gsc, { ...base, dimension: 'page', limit: 20 }, { now }), out);
  const queries = await section('queryChanges', () => getRankingChanges(gsc, { ...base, dimension: 'query', limit: 20 }, { now }), out);
  const lost = await section('lostQueries', () => findLostQueries(gsc, { ...base, dimension: 'query', limit: 20 }, { now }), out);
  // Pages that lost the most clicks, inspected for index problems.
  const losers = (pages?.declined || []).filter((r) => r.clicksDelta < 0).slice(0, args.inspectTop ?? 5).map((r) => r.page);
  const inspected = losers.length ? await section('indexCheck', () => inspectUrls(gsc, { siteUrl: args.siteUrl, urls: losers }), out) : null;
  const sitemaps = await section('sitemaps', () => listSitemaps(gsc, { siteUrl: args.siteUrl }, { now }), out);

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
    },
    sectionErrors: out.sectionErrors,
    methodLimits: ['Findings restate numbers from the sections; each names its section. They are leads for a person to check, not a verdict on the cause.', 'Change points read the last 90 days of daily clicks, independent of the comparison window.'],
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
  const sitemaps = await section('sitemaps', () => listSitemaps(gsc, { siteUrl: args.siteUrl }, { now }), out);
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
    methodLimits: ['Google, GA4 and Bing windows end on different days (settled day, 3 days back, yesterday) and count different things. Compare each against its own prior period, not against each other.', 'Quick wins use the last 28 days regardless of the report window.'],
    warnings: collectWarnings(out.sections), requests: collectRequests(out.sections),
  });
}
