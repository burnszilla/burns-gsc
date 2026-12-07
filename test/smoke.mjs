// Live smoke test: real API through the real MCP server over in-memory transport.
// Usage: node test/smoke.mjs [siteUrl]   (credentials: GOOGLE_APPLICATION_CREDENTIALS or `burns-gsc login`)
// With no siteUrl (argument or GSC_SITE), it uses the first property your credentials can read.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../lib/registry.mjs';
import { Gsc } from '../lib/gsc.mjs';

const server = buildServer(McpServer, new Gsc());
const [a, b] = InMemoryTransport.createLinkedPair();
const client = new Client({ name: 'smoke', version: '0' });
await Promise.all([server.connect(a), client.connect(b)]);
await client.listTools(); // discovery first, so output-schema validation runs on every call

let site = process.argv[2] || process.env.GSC_SITE;
if (!site) {
  const ls = await client.callTool({ name: 'list_sites', arguments: {} });
  if (ls.isError) { console.log('ERROR list_sites:', ls.content.map((c) => c.text).join(' | ')); process.exit(1); }
  site = ls.structuredContent.sites?.find((x) => x.readable)?.siteUrl;
  if (!site) { console.log('These credentials cannot read any property. Sign in with an account that has access, or add the service account email as a user on the property in Search Console.'); process.exit(1); }
}
console.log('Property:', site);

let failures = 0; let skipped = 0;
const check = (ok, msg) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${msg}`); if (!ok) failures++; };
const skip = (msg) => { console.log(`SKIP ${msg}`); skipped++; };
async function call(name, args) {
  const t = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const ms = Date.now() - t;
  if (r.isError) { console.log(`ERROR ${name} (${ms} ms): ${r.content.map((c) => c.text).join(' | ')}`); failures++; return null; }
  console.log(`-- ${name}: status=${r.structuredContent.status} ${ms} ms, ${r.structuredContent.requests?.length ?? 0} API calls`);
  return r.structuredContent;
}

const sum = await call('get_site_summary', { siteUrl: site });
if (!sum) { console.log('\nget_site_summary failed, so the remaining checks cannot run.'); process.exit(1); }
console.log('   window', sum.window, 'settledThrough', sum.settledThrough, 'firstIncompleteDate', sum.firstIncompleteDate);
console.log('   totals', sum.totals, '\n   changes', sum.changes);
if (sum.settledSource === 'api_metadata') check(true, 'settled boundary came from API metadata');
else skip('settled boundary: the API returned no firstIncompleteDate for this property (tools fall back and say so)');

const pages = await call('query_top_pages', { siteUrl: site, limit: 5 });
if (pages) {
console.log('   coverage', { clicksCovered: pages.coverage?.clicksCovered, unaccounted: pages.coverage?.unaccountedClicksShare, agg: pages.coverage?.denominator.aggregationType, stopReason: pages.coverage?.stopReason });
check(pages.coverage?.compatible === true, 'page rows within the byPage denominator');
}
const top = pages?.rows?.[0];
if (top) console.log('   top page', top);

const queries = await call('query_top_queries', { siteUrl: site, limit: 5 });
if (queries) {
console.log('   query coverage', { clicksCovered: queries.coverage?.clicksCovered, unaccounted: queries.coverage?.unaccountedClicksShare, rowsFetched: queries.coverage?.rowsFetched, stopReason: queries.coverage?.stopReason });
check(queries.coverage?.denominator.clicks === sum.totals.clicks, 'query denominator equals summary property total');
}

const drill = top ? await call('get_page_performance', { siteUrl: site, pageUrl: top.page }) : null;
if (!top) skip('drill-down: the property has no page rows in the window');
else if (drill) {
const drillSum = drill.rows.reduce((s, r) => s + r.clicks, 0);
console.log('   drill days', drill.rows.length, 'sum of daily clicks', drillSum, 'page row clicks', top.clicks, 'drill denominator', drill.windowTotals?.clicks);
check(Math.abs(drillSum - top.clicks) <= Math.max(2, top.clicks * 0.01), 'daily rows of the top page add up to its page row (within 1%)');
}

const rc = await call('get_ranking_changes', { siteUrl: site, limit: 3 });
if (rc) {
  check(rc.improved.every((r) => r.positionDelta < 0) && rc.declined.every((r) => r.positionDelta > 0), 'ranking: improved rows moved up, declined rows moved down');
  check(rc.onlyCurrent.every((r) => r.comparison === null) && rc.onlyComparison.every((r) => r.current === null), 'ranking: one-sided keys carry null for the missing period');
  check(rc.window.dataState === rc.comparison.dataState, 'ranking: both windows read the same dataState');
  console.log('   counts', rc.counts, 'status', rc.status);
}
const dc = await call('find_decaying_content', { siteUrl: site, limit: 3 });
if (dc) {
  check(dc.rows.every((r) => r.clicksLost > 0 && r.lossPct > 10), 'decay: every row lost over 10% of expected clicks');
  check(dc.rows.every((r, i, a) => i === 0 || a[i - 1].clicksLost >= r.clicksLost), 'decay: sorted by clicksLost desc');
  console.log('   counts', dc.counts, 'top', JSON.stringify(dc.rows[0] ?? null).slice(0, 260));
}
const cn = await call('analyze_cannibalization', { siteUrl: site, limit: 3, scanBudget: 25000 });
if (cn) {
  check(cn.candidates.every((c) => c.pageCount >= 2 && c.pages.every((p) => p.impressionShare >= 0.1)), 'cannibalization: every candidate has 2+ pages over the share floor');
  check(cn.status === (cn.fetch?.stopReason === 'scan_budget' ? 'partial' : (cn.count ? 'ok' : 'empty')), 'cannibalization: status reflects truncation and empty results');
  console.log('   count', cn.count, 'status', cn.status, 'top', cn.candidates[0]?.query, cn.candidates[0]?.pageCount, cn.candidates[0]?.entropy);
}
const cp = await call('detect_change_points', { siteUrl: site, days: 180 });
if (cp) {
  check(cp.series.endDate <= cp.settledThrough, 'change points: series ends on or before settledThrough');
  check(cp.changePoints.every((p) => p.segmentBefore.endDate < p.date && p.segmentAfter.startDate === p.date), 'change points: segments bracket each break');
  console.log('   points', JSON.stringify(cp.changePoints), 'trend', cp.trendSummary, 'reason', cp.resultReason);
}
const op = await call('score_opportunities', { siteUrl: site, limit: 3 });
if (op) {
  check(op.rows.every((r) => r.position >= 4 && r.position <= 20 && (r.estimatedClickUpside === null || r.estimatedClickUpside >= 0)), 'opportunities: band respected, upside never negative');
  console.log('   targetCtr', op.targetCtrPercent, op.ctrSource, 'top', JSON.stringify(op.rows[0]));
}
const cv = await call('analyze_row_coverage', { siteUrl: site });
if (cv) {
  const q = cv.byDimension.query; const p = cv.byDimension.page;
  check(q.compatible && p.compatible, 'row coverage: both dimensions compatible with their denominators');
  check(q.denominator.aggregationType === 'byProperty' && p.denominator.aggregationType === 'byPage', 'row coverage: query vs byProperty, page vs byPage');
  check(q.denominator.clicks === sum.totals.clicks, 'row coverage: query denominator equals summary total');
  console.log('   query', { clicksCovered: q.clicksCovered, impressionsCovered: q.impressionsCovered, rows: q.rowsFetched, stop: q.stopReason }, 'page', { clicksCovered: p.clicksCovered, rows: p.rowsFetched });
}
console.log(failures ? `\n${failures} FAILURE(S)` : `\nALL CHECKS PASSED${skipped ? ` (${skipped} skipped: not applicable to this property)` : ''}`);
process.exit(failures ? 1 : 0);
