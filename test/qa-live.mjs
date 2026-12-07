// Live QA harness for burns-gsc (npm run qa). Uses every property your credentials can read;
// set QA_OUT_DIR to keep qa-results.json and qa-samples.json.
// Live QA harness for burns-gsc. Calls every tool through a real MCP client over stdio
// (the same launch path a user gets), checks contract invariants on every response, runs edge
// cases, and cross-checks numbers against raw Search Console API calls that share no code with the server.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { google } from 'googleapis';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { loadCredentials, SCOPES } from '../lib/auth.mjs';

const OUT = process.env.QA_OUT_DIR ? `${process.env.QA_OUT_DIR}/` : null;
const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const results = []; const samples = {};
let pass = 0; let fail = 0;
const rec = (area, ok, msg, detail) => { (ok ? pass++ : fail++); results.push({ area, ok, msg, detail }); console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${msg}${!ok && detail ? ' :: ' + JSON.stringify(detail).slice(0, 400) : ''}`); };

// ---- independent raw API ----
const auth = loadCredentials().client([SCOPES.read]);
const wm = google.searchconsole({ version: 'v1', auth });
async function raw(siteUrl, body) { const r = await wm.searchanalytics.query({ siteUrl, requestBody: body }); return r.data; }

// ---- MCP client over stdio (direct node, as the README registers it) ----
const transport = new StdioClientTransport({ command: 'node', args: [SERVER], env: { ...process.env }, stderr: 'pipe' });
let stderr = ''; transport.stderr?.on('data', (d) => { stderr += d; });
const client = new Client({ name: 'qa', version: '0' });
await client.connect(transport);
const tl = await client.listTools();
rec('discovery', tl.tools.length === 24, `24 tools listed (got ${tl.tools.length})`);
const WRITERS = new Set(['submit_sitemap', 'save_daily_history', 'save_result', 'import_crawl_stats']);
rec('discovery', tl.tools.every((t) => t.annotations?.readOnlyHint === !WRITERS.has(t.name) && t.annotations?.destructiveHint === false), 'only the sitemap submit and storage tools write; none is destructive');
rec('discovery', tl.tools.every((t) => t.outputSchema && t.inputSchema), 'every tool has input and output schemas');

const timings = [];
async function call(name, args, { expectError = false } = {}) {
  const t = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const ms = Date.now() - t; timings.push({ name, ms });
  if (r.isError && !expectError) rec('call', false, `${name} errored`, { args, text: r.content.map((c) => c.text).join(' | ').slice(0, 300) });
  return { r, s: r.structuredContent, ms };
}

// ---- universal invariants ----
function walkNumbers(o, path = '', bad = []) {
  if (typeof o === 'number' && !Number.isFinite(o)) bad.push(path);
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) walkNumbers(v, `${path}.${k}`, bad);
  return bad;
}
function rowsOf(s) { return s?.listKey && Array.isArray(s[s.listKey]) ? s[s.listKey] : null; }
function invariants(name, s, args) {
  const tag = `${name} ${args.siteUrl ?? ''}`;
  const errs = [];
  if (s.contractVersion !== '1') errs.push('contractVersion');
  if (!['ok', 'partial', 'empty'].includes(s.status)) errs.push('status');
  if (s.dataSource !== 'api') errs.push('dataSource');
  if (!Array.isArray(s.warnings)) errs.push('warnings');
  if (name !== 'list_sites' && !(Array.isArray(s.requests) && s.requests.length && s.requests.every((q) => q.retrievedAt))) errs.push('requests log');
  const bad = walkNumbers(s); if (bad.length) errs.push(`non-finite numbers at ${bad.slice(0, 3)}`);
  if (s.listKey && !Array.isArray(s[s.listKey])) errs.push(`listKey ${s.listKey} not an array`);
  if (s.status === 'empty' && !s.emptyBecause && !s.resultReason) errs.push('empty without emptyBecause');
  if (s.settledThrough && Array.isArray(s.partialDays) && s.partialDays.some((d) => d <= s.settledThrough)) errs.push('partialDays not after settledThrough');
  if (s.window && s.window.startDate > s.window.endDate) errs.push('window start after end');
  const c = s.coverage;
  if (c && c.compatible === true && c.clicksCovered != null) {
    if (c.clicksCovered < 0 || c.clicksCovered > 1.0000001) errs.push(`clicksCovered ${c.clicksCovered}`);
    if (c.unaccountedClicksShare != null && Math.abs(c.clicksCovered + c.unaccountedClicksShare - 1) > 0.002) errs.push('covered + unaccounted != 1');
  }
  const rows = rowsOf(s);
  if (rows) {
    for (const r of rows) {
      if (r.ctrPercent != null && (r.ctrPercent < 0 || r.ctrPercent > 100)) { errs.push(`ctr out of range ${r.ctrPercent}`); break; }
      if (r.clicks != null && r.impressions > 0 && r.ctrPercent != null && Math.abs(r.ctrPercent - (100 * r.clicks) / r.impressions) > 0.01) { errs.push(`ctr != clicks/impr (${r.clicks}/${r.impressions} -> ${r.ctrPercent})`); break; }
      if (r.position != null && r.position < 1) { errs.push(`position < 1: ${r.position}`); break; }
      if (r.clicks != null && r.impressions != null && r.clicks > r.impressions) { errs.push('clicks > impressions'); break; }
    }
    if (s.sortedBy && rows.length > 1 && s.sortedBy !== 'date' && rows.every((r) => typeof r[s.sortedBy] === 'number')) {
      const dir = s.sortOrder === 'asc' ? 1 : -1;
      const okSort = rows.every((r, i) => i === 0 || dir * (r[s.sortedBy] - rows[i - 1][s.sortedBy]) >= -1e-9);
      if (!okSort) errs.push(`rows not sorted by ${s.sortedBy} ${s.sortOrder}`);
    }
    if (s.sortedBy === 'date' && rows.length > 1 && rows[0].date) {
      const dir = s.sortOrder === 'desc' ? -1 : 1;
      if (!rows.every((r, i) => i === 0 || dir * (r.date < rows[i - 1].date ? -1 : 1) > 0)) errs.push('date rows not ordered');
    }
  }
  rec('invariants', errs.length === 0, tag, errs.length ? errs : undefined);
}
async function inv(name, args, opts) { const out = await call(name, args, opts); if (out.s && !out.r.isError) invariants(name, out.s, args); return out; }

// ---- 1. every tool on every readable property ----
const { s: sitesRes } = await inv('list_sites', {});
const sites = sitesRes.sites.filter((x) => x.readable).map((x) => x.siteUrl);
rec('sites', sites.length >= 1, `readable properties: ${sites.join(', ')}`);
const summaries = {};
for (const siteUrl of sites) {
  const sum = await inv('get_site_summary', { siteUrl });
  summaries[siteUrl] = sum.s;
  if (!sum.s) continue;
  const W = { startDate: sum.s.window.startDate, endDate: sum.s.window.endDate };
  // independent totals check, same window and dataState
  const rt = await raw(siteUrl, { ...W, dataState: sum.s.window.dataState, type: 'web' });
  const rTot = rt.rows?.[0] || { clicks: 0, impressions: 0 };
  rec('crosscheck', rTot.clicks === sum.s.totals.clicks && rTot.impressions === sum.s.totals.impressions, `${siteUrl} summary totals equal raw API (${sum.s.totals.clicks} / ${sum.s.totals.impressions})`, { raw: rTot, mcp: sum.s.totals });
  // daily sum equals total (byProperty)
  const rd = await raw(siteUrl, { ...W, dataState: sum.s.window.dataState, dimensions: ['date'], rowLimit: 1000 });
  const dsum = (rd.rows || []).reduce((a, r) => a + r.clicks, 0);
  rec('crosscheck', dsum === sum.s.totals.clicks, `${siteUrl} raw daily rows sum to summary clicks (${dsum})`);
  // prior period check
  if (sum.s.comparison) {
    const rp = await raw(siteUrl, { startDate: sum.s.comparison.startDate, endDate: sum.s.comparison.endDate, dataState: sum.s.comparison.dataState ?? sum.s.window.dataState });
    const pc = rp.rows?.[0]?.clicks ?? 0;
    const mc = sum.s.comparisonTotals?.clicks ?? sum.s.comparison.totals?.clicks;
    rec('crosscheck', pc === mc, `${siteUrl} comparison clicks equal raw API (${pc} vs ${mc})`);
  }
  const tq = await inv('query_top_queries', { siteUrl, limit: 10 });
  if (tq.s?.rows?.length) {
    const rq = await raw(siteUrl, { ...W, dataState: sum.s.window.dataState, dimensions: ['query'], rowLimit: 10 });
    const m = new Map((rq.rows || []).map((r) => [r.keys[0], r]));
    const mism = tq.s.rows.filter((r) => m.has(r.query) && (m.get(r.query).clicks !== r.clicks || m.get(r.query).impressions !== r.impressions || Math.abs(m.get(r.query).position - r.position) > 0.01));
    const top1 = rq.rows?.[0]?.keys[0] === tq.s.rows[0].query || rq.rows?.[0]?.clicks === tq.s.rows[0].clicks;
    rec('crosscheck', mism.length === 0 && top1, `${siteUrl} top queries match raw API row values`, mism.slice(0, 2));
    rec('crosscheck', tq.s.coverage.denominator.clicks === sum.s.totals.clicks, `${siteUrl} query denominator equals summary total`);
  }
  const tp = await inv('query_top_pages', { siteUrl, limit: 10 });
  if (tp.s?.rows?.length) {
    const rp = await raw(siteUrl, { ...W, dataState: sum.s.window.dataState, dimensions: ['page'], rowLimit: 10 });
    // Rows tied on clicks come back from Google in no fixed order, so a tie counts as a match (as for queries).
    const ok = rp.rows?.[0]?.keys[0] === tp.s.rows[0].page || rp.rows?.[0]?.clicks === tp.s.rows[0].clicks;
    rec('crosscheck', ok, `${siteUrl} top page matches raw API`, { raw: rp.rows?.[0], mcp: tp.s.rows[0] });
    const rpt = await raw(siteUrl, { ...W, dataState: sum.s.window.dataState, aggregationType: 'byPage' });
    rec('crosscheck', rpt.rows?.[0]?.clicks === tp.s.coverage.denominator.clicks, `${siteUrl} page denominator equals raw byPage total`, { raw: rpt.rows?.[0], den: tp.s.coverage.denominator });
    const pg = await inv('get_page_performance', { siteUrl, pageUrl: tp.s.rows[0].page });
    if (pg.s?.rows) {
      const ds = pg.s.rows.reduce((a, r) => a + r.clicks, 0);
      rec('consistency', Math.abs(ds - tp.s.rows[0].clicks) <= Math.max(2, tp.s.rows[0].clicks * 0.01), `${siteUrl} page daily sum ~ page row (${ds} vs ${tp.s.rows[0].clicks})`);
    }
  }
  if (tq.s?.rows?.[0]) {
    const qp = await inv('get_query_performance', { siteUrl, query: tq.s.rows[0].query });
    if (qp.s?.rows) {
      const ds = qp.s.rows.reduce((a, r) => a + r.clicks, 0);
      rec('consistency', Math.abs(ds - tq.s.rows[0].clicks) <= Math.max(2, tq.s.rows[0].clicks * 0.01), `${siteUrl} query daily sum ~ query row (${ds} vs ${tq.s.rows[0].clicks})`);
    }
  }
  const rc = await inv('get_ranking_changes', { siteUrl, limit: 10 });
  if (rc.s) rec('semantics', rc.s.improved.every((r) => r.positionDelta < 0) && rc.s.declined.every((r) => r.positionDelta > 0), `${siteUrl} ranking: direction signs correct`);
  if (rc.s) {
    const ok = [...rc.s.improved, ...rc.s.declined].every((r) => Math.abs(r.positionDelta - (r.current.position - r.comparison.position)) <= 0.0100001);
    rec('semantics', ok, `${siteUrl} ranking: positionDelta within rounding of displayed positions`);
  }
  const dc = await inv('find_decaying_content', { siteUrl, limit: 10, dimension: 'page' });
  if (dc.s) rec('semantics', dc.s.rows.every((r) => r.clicksLost > 0), `${siteUrl} decay: every row lost clicks`);
  const cn = await inv('analyze_cannibalization', { siteUrl, limit: 5, scanBudget: 25000 });
  if (cn.s) rec('semantics', (cn.s.candidates || []).every((c) => c.pageCount >= 2 && c.entropy >= 0 && c.entropy <= 1.000001), `${siteUrl} cannibalization: pageCount>=2, entropy in [0,1]`);
  const cp = await inv('detect_change_points', { siteUrl, days: 120 });
  if (cp.s && cp.s.settledThrough) rec('semantics', !cp.s.series.endDate || cp.s.series.endDate <= cp.s.settledThrough, `${siteUrl} change points end on settled data`);
  const op = await inv('score_opportunities', { siteUrl, limit: 10 });
  if (op.s) rec('semantics', op.s.rows.every((r) => r.position >= 4 && r.position <= 20), `${siteUrl} opportunities in band`);
  if (op.s) {
    const c = op.s.ownCtrCurve.filter((x) => x.curveCtrPercent != null);
    rec('semantics', c.every((x, i) => i === 0 || x.curveCtrPercent <= c[i - 1].curveCtrPercent + 1e-9), `${siteUrl} own CTR curve falls with position`);
    rec('semantics', op.s.rows.every((r, i, a) => (r.adjustedClickUpside ?? 0) <= (r.estimatedClickUpside ?? 0) + 0.1 && (i === 0 || (a[i - 1].adjustedClickUpside ?? -1) >= (r.adjustedClickUpside ?? -1))), `${siteUrl} adjusted upside <= upper bound and sorted`);
    if (summaries[siteUrl]?.totals?.clicks > 0) rec('semantics', op.s.rowCoverage && op.s.rowCoverage.clicksCovered >= 0 && op.s.rowCoverage.clicksCovered <= 1, `${siteUrl} opportunities report query-row coverage (${op.s.rowCoverage?.clicksCovered})`);
  }
  const cv = await inv('analyze_row_coverage', { siteUrl });
  if (cv.s?.byDimension?.page?.clicksCovered != null) rec('semantics', cv.s.byDimension.page.clicksCovered <= 1.0000001, `${siteUrl} row coverage <= 100%`);
  samples[siteUrl] = { summary: sum.s, topQueries: tq.s?.rows?.slice(0, 5), topPages: tp.s?.rows?.slice(0, 5), ranking: rc.s && { counts: rc.s.counts, window: rc.s.window, comparison: rc.s.comparison, improved: rc.s.improved.slice(0, 5), declined: rc.s.declined.slice(0, 5) }, decay: dc.s && { window: dc.s.window, comparison: dc.s.comparison, rows: dc.s.rows.slice(0, 5) }, cannibalization: cn.s && { window: cn.s.window, candidates: cn.s.candidates?.slice(0, 3) }, changePoints: cp.s && { series: cp.s.series, changePoints: cp.s.changePoints }, opportunities: op.s && { window: op.s.window, rows: op.s.rows.slice(0, 5) }, rowCoverage: cv.s?.byDimension };
}

// ---- 2. edge cases on the biggest and a small property ----
const BIG = sites.includes('https://app.example.com/') ? 'https://app.example.com/' : sites[0];
const SMALL = sites.includes('https://other.example.net/') ? 'https://other.example.net/' : sites.at(-1);
const settled = summaries[BIG]?.settledThrough;
for (const st of ['web', 'image', 'video', 'news', 'discover', 'googleNews']) {
  const r = await inv('get_site_summary', { siteUrl: BIG, searchType: st });
  if (r.s) {
    const rr = await raw(BIG, { startDate: r.s.window.startDate, endDate: r.s.window.endDate, type: st, dataState: r.s.window.dataState, ...(['discover', 'googleNews'].includes(st) ? {} : {}) }).catch((e) => ({ err: e.message }));
    rec('searchType', !rr.err && (rr.rows?.[0]?.clicks ?? 0) === r.s.totals.clicks, `${st} totals equal raw API (${r.s.totals.clicks})`, rr.err || rr.rows?.[0]);
  }
}
{ const r = await inv('query_top_queries', { siteUrl: BIG, country: 'usa', device: 'MOBILE', limit: 5 });
  const rr = await raw(BIG, { startDate: r.s.window.startDate, endDate: r.s.window.endDate, dataState: r.s.window.dataState, dimensionFilterGroups: [{ filters: [{ dimension: 'country', expression: 'usa' }, { dimension: 'device', expression: 'MOBILE' }] }] });
  rec('filters', rr.rows?.[0]?.clicks === r.s.coverage.denominator.clicks, `country+device denominator equals raw filtered total (${r.s.coverage.denominator.clicks})`, rr.rows?.[0]); }
{ const r = await inv('query_search_analytics', { siteUrl: BIG, dimensions: ['query'], filters: [{ dimension: 'query', operator: 'includingRegex', expression: '^how (do|to) ' }], limit: 20 });
  rec('filters', r.s.rows.every((x) => /^how (do|to) /.test(x.query)), 'regex filter respected'); }
{ const r = await inv('query_search_analytics', { siteUrl: BIG, dimensions: ['page'], filters: [{ dimension: 'page', operator: 'contains', expression: '/blog/' }], limit: 20 });
  rec('filters', r.s.rows.every((x) => x.page.includes('/blog/')) && r.s.coverage?.denominator?.aggregationType === 'byPage', 'page contains filter respected, byPage denominator'); }
{ const r = await inv('query_search_analytics', { siteUrl: BIG, dimensions: ['searchAppearance'] });
  rec('edge', r.s && r.s.rows.length > 0 && r.s.coverage?.clicksCovered == null, `searchAppearance: ${r.s?.rows?.length} rows, shares null (non-additive)`); }
{ const r = await inv('query_search_analytics', { siteUrl: BIG, dimensions: ['query'], filters: [{ dimension: 'searchAppearance', expression: 'REVIEW_SNIPPET' }], limit: 5 });
  const rr = await raw(BIG, { startDate: r.s.window.startDate, endDate: r.s.window.endDate, dataState: r.s.window.dataState, aggregationType: 'byPage', dimensionFilterGroups: [{ filters: [{ dimension: 'searchAppearance', expression: 'REVIEW_SNIPPET' }] }] });
  if (!rr.rows?.length || !rr.rows[0].impressions) console.log(`SKIP [filters] ${BIG} has no REVIEW_SNIPPET results; searchAppearance filter not checked`);
  else rec('filters', r.s.status !== 'empty' && rr.rows?.[0]?.clicks === r.s.coverage?.denominator?.clicks, `searchAppearance filter works, denominator equals raw (${r.s.coverage?.denominator?.clicks})`, rr.rows?.[0]); }
{ const r = await inv('query_search_analytics', { siteUrl: BIG, dimensions: ['country', 'device'], limit: 50, sortBy: 'impressions', sortOrder: 'asc' }); }
{ const r = await inv('query_search_analytics', { siteUrl: BIG, dimensions: ['date', 'device'], limit: 100 }); }
{ const r = await inv('query_top_queries', { siteUrl: BIG, limit: 1000, scanBudget: 1000 });
  if (r.s.status === 'ok' && r.s.coverage?.stopReason === 'short_page') console.log(`SKIP [edge] ${BIG} has fewer query rows than the 1,000-row scan budget`);
  else rec('edge', r.s.status === 'partial' && r.s.warnings.some((w) => w.code === 'SCAN_BUDGET'), 'small scanBudget gives partial status + SCAN_BUDGET warning', { status: r.s.status, w: r.s.warnings.map((w) => w.code) }); }
{ const r = await inv('get_site_summary', { siteUrl: BIG, days: 1 }); rec('edge', r.s?.window?.days === 1, 'days=1 window'); }
{ const r = await inv('get_site_summary', { siteUrl: BIG, startDate: '2026-01-01', endDate: '2026-01-31' });
  rec('edge', r.s?.window?.dataState === 'final' && (!r.s.partialDays || r.s.partialDays.length === 0), 'old explicit window reads final data, no partial days'); }
if (settled) { const r = await inv('get_site_summary', { siteUrl: BIG, startDate: settled, endDate: summaries[BIG].firstIncompleteDate });
  rec('edge', r.s?.partialDays?.length >= 1 && r.s.window.dataState === 'all' && r.s.warnings.some((w) => w.code === 'PARTIAL_DAYS'), 'window past settled: partialDays + all + warning, not clamped', { pd: r.s?.partialDays, ds: r.s?.window }); }
{ const r = await inv('get_site_summary', { siteUrl: BIG, startDate: '2026-11-01', endDate: '2026-11-07', comparisonStartDate: '2025-11-02', comparisonEndDate: '2025-11-08' });
  const rr = await raw(BIG, { startDate: '2025-11-02', endDate: '2025-11-08', dataState: r.s.window.dataState });
  const mc = r.s.comparisonTotals?.clicks ?? r.s.comparison?.totals?.clicks;
  rec('edge', rr.rows?.[0]?.clicks === mc, `year-ago custom comparison equals raw (${mc})`); }
{ const a = await call('get_site_summary', { siteUrl: BIG, startDate: '2026-11-01', endDate: '2026-11-14' });
  const b = await call('get_site_summary', { siteUrl: BIG, startDate: '2026-11-01', endDate: '2026-11-14' });
  rec('determinism', JSON.stringify(a.s.totals) === JSON.stringify(b.s.totals) && JSON.stringify(a.s.changes) === JSON.stringify(b.s.changes), 'same call twice gives same numbers'); }
{ const r = await inv('get_site_summary', { siteUrl: BIG, startDate: '2026-11-01', endDate: '2026-11-14', comparisonStartDate: '2026-11-01', comparisonEndDate: '2026-11-14' });
  rec('determinism', ['clicksPct', 'impressionsPct', 'ctrPoints', 'positionDelta'].every((k) => r.s.changes?.[k] === 0), 'identical windows: zero change', r.s.changes); }
{ const r = await inv('get_site_summary', { siteUrl: BIG, startDate: '2026-11-01', endDate: '2026-11-28', comparisonStartDate: '2026-10-01', comparisonEndDate: '2026-10-07' });
  rec('edge', r.s?.changes?.basis === 'per_day', 'unequal windows use per_day basis', r.s?.changes); }
{ const r = await inv('get_query_performance', { siteUrl: BIG, query: 'zzqx nonexistent query 123456' });
  rec('edge', r.s?.status === 'empty' && r.s.emptyBecause && r.s.nextStep, 'nonexistent query: empty with reason and next step', { st: r.s?.status, eb: r.s?.emptyBecause }); }
{ const r = await inv('get_query_performance', { siteUrl: BIG, query: 'impuestos en español' }); }
{ const r = await inv('find_decaying_content', { siteUrl: BIG, dimension: 'query', limit: 5 }); }
{ const r = await inv('get_ranking_changes', { siteUrl: BIG, dimension: 'page', limit: 5 }); }
{ const r = await inv('score_opportunities', { siteUrl: BIG, minPosition: 8, maxPosition: 15, targetPosition: 3, limit: 5 });
  rec('edge', r.s.rows.every((x) => x.position >= 8 && x.position <= 15), 'custom opportunity band respected'); }
{ const r = await inv('detect_change_points', { siteUrl: BIG, metric: 'impressions', days: 365 }); }
{ const r = await inv('analyze_row_coverage', { siteUrl: SMALL }); }
// errors
for (const [name, args, want] of [
  ['get_site_summary', { siteUrl: 'https://not-a-property.example/' }, /forbidden|no_property_access/],
  ['get_site_summary', { siteUrl: BIG, startDate: '2026-11-10', endDate: '2026-11-01' }, /bad_request/],
  ['get_site_summary', { siteUrl: BIG, startDate: '2027-02-01', endDate: '2027-02-05' }, /bad_request|future/i],
  ['get_site_summary', { siteUrl: BIG, startDate: '2026-02-30', endDate: '2026-03-05' }, /bad_request/],
  ['get_site_summary', { siteUrl: BIG, startDate: '2026-11-01', endDate: '2026-11-07', comparisonStartDate: '2026-10-01' }, /bad_request/],
  ['query_search_analytics', { siteUrl: BIG, dimensions: ['searchAppearance', 'query'] }, /only dimension/],
  ['query_search_analytics', { siteUrl: BIG, dimensions: ['query'], filters: [{ dimension: 'query', operator: 'includingRegex', expression: '(' }] }, /bad_request|invalid/i],
  ['get_page_performance', { siteUrl: BIG, pageUrl: 'not a url' }, /./],
  ['query_search_analytics', { siteUrl: BIG, dimensions: ['query'], filters: [{ dimension: 'query', operator: 'includingRegex', expression: '^how(?=.*shoes)' }] }, /RE2/],
]) {
  const r = await call(name, args, { expectError: true });
  const text = r.r.content?.map((c) => c.text).join(' ') || '';
  let structured = true; if (r.r.content?.length >= 2) { try { const j = JSON.parse(r.r.content[1].text); structured = !!(j.reason && j.nextStep !== undefined); } catch { structured = false; } }
  rec('errors', r.r.isError === true && want.test(text) && structured, `${name} rejects ${JSON.stringify(args).slice(0, 90)}`, text.slice(0, 200));
}
// concurrency
{ const t = Date.now(); const rs = await Promise.all(Array.from({ length: 12 }, (_, i) => client.callTool({ name: 'get_site_summary', arguments: { siteUrl: sites[i % sites.length], days: 7 + i } })));
  rec('concurrency', rs.every((r) => !r.isError), `12 parallel calls succeed (${Date.now() - t} ms)`, rs.filter((r) => r.isError).map((r) => r.content[0].text).slice(0, 2)); }

await client.close();
const byTool = {}; for (const t of timings) (byTool[t.name] ??= []).push(t.ms);
const perf = Object.fromEntries(Object.entries(byTool).map(([k, v]) => [k, { calls: v.length, p50: v.sort((a, b) => a - b)[Math.floor(v.length / 2)], max: Math.max(...v) }]));
if (OUT) fs.writeFileSync(OUT + 'qa-results.json', JSON.stringify({ pass, fail, results, perf, stderr: stderr.slice(0, 2000) }, null, 2));
if (OUT) fs.writeFileSync(OUT + 'qa-samples.json', JSON.stringify(samples, null, 2));
console.log('\nPERF', JSON.stringify(perf));
console.log(stderr.trim() ? `STDERR: ${stderr.slice(0, 500)}` : 'STDERR: (none)');
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
