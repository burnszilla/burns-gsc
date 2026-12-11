// End-to-end MCP tools/call against a fixture transport, validating outputSchema.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStore } from '../lib/storage.mjs';
import { buildServer, TOOLS, WRITE_TOOLS } from '../lib/registry.mjs';
import { Gsc } from '../lib/gsc.mjs';
import { configureCalendar } from '../lib/calendar.mjs';
configureCalendar({ presets: ['us-holidays'], custom: [{ name: 'Autumn sale', start: '10-08', end: '10-17' }] }); // holidays plus one yearly custom event

const NOW = () => new Date('2026-12-03T20:00:00Z');

export function ga4Fixture(body) {
  const dims = (body.dimensions || []).map((d) => d.name); const mets = body.metrics.map((m) => m.name);
  const mk = (dv, mv) => ({ dimensionValues: dv.map((value) => ({ value })), metricValues: mv.map((value) => ({ value: String(value) })) });
  let rows;
  if (dims.join() === 'hostName,landingPage') rows = [mk(['app.example.com', '/a'], mets.map(() => 40)), mk(['www.app.example.com', '/b/'], mets.map(() => 5))];
  else if (!dims.length) rows = [mk([], mets.map((m) => (m === 'engagementRate' ? 0.6 : 100)))];
  else rows = [mk(dims.map(() => 'x'), mets.map(() => 60)), mk(dims.map(() => 'y'), mets.map(() => 30))];
  return { dimensionHeaders: dims.map((name) => ({ name })), metricHeaders: mets.map((name) => ({ name, type: 'TYPE_INTEGER' })), rows, rowCount: rows.length,
    totals: [mk(dims.map(() => 'RESERVED_TOTAL'), mets.map(() => 100))], metadata: { timeZone: 'America/Los_Angeles', currencyCode: 'USD', subjectToThresholding: true } };
}

const bdate = (iso) => `/Date(${Date.parse(`${iso}T12:00:00Z`)}-0800)/`;
export function cruxFixture(body) {
  if (body.url && body.url.endsWith('/b')) return null; // no page data
  const m = (p75, d0) => ({ histogram: [{ start: 0, density: d0 }], percentiles: { p75 } });
  return { record: { key: body, metrics: { largest_contentful_paint: m(body.url ? 3100 : 2200, 0.7), interaction_to_next_paint: m(150, 0.9), cumulative_layout_shift: m('0.05', 0.95) },
    collectionPeriod: { firstDate: { year: 2026, month: 11, day: 3 }, lastDate: { year: 2026, month: 11, day: 30 } } } };
}

export function bingFixture(method) {
  if (method === 'GetUserSites') return [{ Url: 'https://app.example.com/', IsVerified: true }];
  if (method === 'GetRankAndTrafficStats') { const out = []; for (let i = 1; i <= 70; i++) { const d = new Date(Date.parse('2026-12-03T00:00:00Z') - i * 86400000).toISOString().slice(0, 10); out.push({ Date: bdate(d), Clicks: 10, Impressions: 200 }); } return out; }
  if (method === 'GetQueryStats' || method === 'GetPageStats') {
    const key = method === 'GetQueryStats' ? 'shoes' : 'https://app.example.com/a';
    return ['2026-11-08', '2026-11-15', '2026-11-22', '2026-11-29'].flatMap((d) => [{ Date: bdate(d), Query: key, Clicks: 20, Impressions: 400, AvgImpressionPosition: 4, AvgClickPosition: 3 }, { Date: bdate(d), Query: `${key}2`, Clicks: 5, Impressions: 100, AvgImpressionPosition: 9, AvgClickPosition: 8 }]);
  }
  if (method === 'GetUrlSubmissionQuota') return { DailyQuota: 2, MonthlyQuota: 100 };
  if (method === 'SubmitUrlBatch') return null;
  if (method === 'GetCrawlIssues') return [{ Url: 'https://app.example.com/old', HttpCode: 404, Issues: 4, InLinks: 3 }, { Url: 'https://app.example.com/r', HttpCode: 301, Issues: 1, InLinks: 9 }];
  if (method === 'GetUrlInfo') return { Url: 'https://app.example.com/a', HttpStatus: 200, LastCrawledDate: bdate('2026-11-30'), DiscoveryDate: bdate('2025-01-02'), DocumentSize: 5120, AnchorCount: 4, IsPage: true, TotalChildUrlCount: 0 };
  throw new Error(`unexpected ${method}`);
}

function fixtureGsc() {
  const calls = [];
  const queryFn = async (siteUrl, b) => {
    calls.push(b);
    if (siteUrl === 'https://denied.example/') { const e = new Error('User does not have sufficient permission'); e.code = 403; throw e; }
    if (b.dimensions?.[0] === 'date' && b.dataState === 'all' && !b.dimensionFilterGroups && b.startDate === '2026-11-23') return { rows: [], metadata: { firstIncompleteDate: '2026-12-01' } };
    if (!b.dimensions?.length) return { rows: [{ clicks: 1000, impressions: 20000, ctr: 0.05, position: 7.5 }], responseAggregationType: b.aggregationType };
    if (b.dimensions[0] === 'query' && b.dimensions.length === 1) {
      if (b.startRow > 0) return { rows: [] };
      return { rows: [{ keys: ['shoes'], clicks: 600, impressions: 9000, position: 4 }, { keys: ['returns'], clicks: 200, impressions: 6000, position: 9 }], responseAggregationType: 'byProperty' };
    }
    if (b.dimensions[0] === 'date') {
      const rows = [];
      for (let d = new Date(`${b.startDate}T00:00:00Z`); d.toISOString().slice(0, 10) <= b.endDate; d.setUTCDate(d.getUTCDate() + 1)) rows.push({ keys: [d.toISOString().slice(0, 10)], clicks: 30, impressions: 600, position: 7 });
      return { rows: rows.reverse() };
    }
    return { rows: [] };
  };
  const api = {
    listSitemaps: async () => [{ path: 'https://app.example.com/sitemap.xml', lastDownloaded: '2026-12-01T00:00:00Z', errors: '0', warnings: '0', contents: [{ type: 'web', submitted: '10' }] }],
    getSitemap: async (s, f) => ({ path: f, lastDownloaded: '2026-12-01T00:00:00Z', errors: '0', warnings: '0' }),
    submitSitemap: async () => true,
    publishUrl: async (url) => ({ urlNotificationMetadata: { url, latestUpdate: { notifyTime: '2026-12-04T20:00:00Z' } } }),
    getUrlNotification: async (url) => ({ url, latestUpdate: { notifyTime: '2026-12-04T20:00:00Z' } }),
    ga4AccountSummaries: async () => [{ account: 'accounts/1', displayName: 'Acct', propertySummaries: [{ property: 'properties/123', displayName: 'Example', propertyType: 'PROPERTY_TYPE_ORDINARY' }] }],
    ga4RunReport: async (property, body) => ga4Fixture(body),
    bing: async (method) => bingFixture(method),
    ga4RunRealtimeReport: async (property, body) => ga4Fixture(body),
    crux: async (body) => cruxFixture(body),
    inspect: async () => ({ indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', lastCrawlTime: '2026-11-30T00:00:00Z', pageFetchState: 'SUCCESSFUL', robotsTxtState: 'ALLOWED', indexingState: 'INDEXING_ALLOWED' } }),
  };
  const gsc = new Gsc({ queryFn, api, listSitesFn: async () => [{ siteUrl: 'https://app.example.com/', permissionLevel: 'siteFullUser' }], now: NOW, retryDelays: [] });
  gsc.writeRules = { enabled: false, sites: [], logPath: null, quotaPath: null };
  gsc.store = new LocalStore(mkdtempSync(join(tmpdir(), 'gsc-mcp-store-')));
  return { gsc, calls };
}

async function connect(gsc, opts = {}) {
  const server = buildServer(McpServer, gsc, { now: NOW, ...opts });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

test('tools/list: only the sitemap and URL submit and storage tools write; none is destructive; all have an output schema', async () => {
  const client = await connect(fixtureGsc().gsc);
  const { tools } = await client.listTools();
  assert.equal(tools.length, TOOLS.length);
  assert.deepEqual([...WRITE_TOOLS].sort(), ['bing_submit_urls', 'import_crawl_stats', 'save_daily_history', 'save_result', 'submit_sitemap', 'submit_urls']);
  for (const t of tools) {
    assert.equal(t.annotations.readOnlyHint, !WRITE_TOOLS.has(t.name), t.name);
    assert.equal(t.annotations.destructiveHint, false, t.name);
    assert.ok(t.outputSchema, t.name);
  }
  assert.equal(tools.find((t) => t.name === 'save_result').annotations.idempotentHint, false);
});

test('query_top_queries: coverage, declared sort, settled window, request log', async () => {
  const { gsc, calls } = fixtureGsc();
  const client = await connect(gsc);
  const r = await client.callTool({ name: 'query_top_queries', arguments: { siteUrl: 'https://app.example.com/', limit: 1 } });
  assert.ok(!r.isError, JSON.stringify(r.content));
  const s = r.structuredContent;
  assert.equal(s.status, 'ok'); assert.equal(s.settledThrough, '2026-11-30');
  assert.deepEqual(s.window, { startDate: '2026-11-03', endDate: '2026-11-30', days: 28, endSource: 'settledThrough', dataState: 'final' });
  assert.equal(s.rows.length, 1); assert.equal(s.listKey, 'rows'); assert.equal(s.sortScope, 'api_order');
  assert.equal(s.coverage.denominator.clicks, 1000);
  assert.equal(s.coverage.clicksCovered, 0.8); // fetched 800 of 1000
  assert.equal(s.coverage.returnedClicksShare, 0.6);
  assert.ok(calls.every((c) => c.dataState), 'every request sets dataState explicitly');
  assert.ok(s.requests.length >= 3);
});

test('get_site_summary compares to the prior same-length period', async () => {
  const client = await connect(fixtureGsc().gsc);
  const r = await client.callTool({ name: 'get_site_summary', arguments: { siteUrl: 'https://app.example.com/' } });
  const s = r.structuredContent;
  assert.equal(s.comparison.startDate, '2026-10-06'); assert.equal(s.comparison.endDate, '2026-11-02');
  assert.equal(s.totals.ctrPercent, 5); assert.equal(s.changes.clicksPct, 0);
});

test('refusals: "code: message" then JSON with reason and nextStep', async () => {
  const client = await connect(fixtureGsc().gsc);
  const r = await client.callTool({ name: 'query_top_pages', arguments: { siteUrl: 'https://denied.example/' } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /^forbidden: /);
  const d = JSON.parse(r.content[1].text);
  assert.equal(d.reason, 'no_property_access'); assert.match(d.nextStep, /list_sites/);
});

test('detect_change_points on a flat series returns empty reason and nextStep', async () => {
  const client = await connect(fixtureGsc().gsc);
  const r = await client.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://app.example.com/', days: 90 } });
  const s = r.structuredContent;
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(s.count, 0); assert.equal(s.coverage.daysAnalyzed, 90); assert.ok(s.nextStep);
});

// --- Regression tests for the Codex code review (Dec 3 2026) ---
function semanticGsc({ dateRows, pageAggOnTotals = true, failSummary } = {}) {
  const calls = [];
  const queryFn = async (siteUrl, b) => {
    calls.push(structuredClone(b));
    if (failSummary && !b.dimensions?.length) { const e = new Error('Quota exceeded'); e.code = 403; e.errors = [{ reason: 'quotaExceeded', message: 'Quota exceeded' }]; throw e; }
    if (b.dimensions?.[0] === 'date' && b.dimensions.length === 1 && b.startDate === '2026-11-23') return { rows: [], metadata: { firstIncompleteDate: '2026-12-01' } };
    if (!b.dimensions?.length) {
      // Totals differ by aggregation, as in the real API.
      const byPage = b.aggregationType === 'byPage';
      const days = (Date.parse(b.endDate) - Date.parse(b.startDate)) / 864e5 + 1;
      return { rows: [{ clicks: (byPage ? 2000 : 1000) * days / 28, impressions: (byPage ? 40000 : 20000) * days / 28, position: 7 }], responseAggregationType: b.aggregationType === 'auto' ? 'byProperty' : b.aggregationType };
    }
    if (b.startRow > 0) return { rows: [] };
    if (b.dimensions.join() === 'date,query') return { rows: dateRows };
    if (b.dimensions[0] === 'page') return { rows: [{ keys: ['/a'], clicks: 800, impressions: 9000, position: 3 }], responseAggregationType: pageAggOnTotals ? 'byPage' : 'byProperty' };
    if (b.dimensions[0] === 'query') return { rows: Array.from({ length: Math.min(b.rowLimit, 5) }, (_, i) => ({ keys: [`q${i}`], clicks: 100 - i, impressions: 1000, position: 5 })), responseAggregationType: 'byProperty' };
    if (b.dimensions[0] === 'date') return { rows: [] };
    return { rows: [] };
  };
  return { gsc: new Gsc({ queryFn, listSitesFn: async () => [], now: NOW, retryDelays: [] }), calls };
}

test('every tool can be listed and then called on the same client without schema rejection', async () => {
  const client = await connect(fixtureGsc().gsc);
  await client.listTools();
  const args = { siteUrl: 'https://app.example.com/' };
  const extra = { get_page_performance: { pageUrl: 'https://app.example.com/' }, get_query_performance: { query: 'shoes' }, detect_change_points: { days: 90 },
    get_sitemap: { feedpath: 'https://app.example.com/sitemap.xml' }, inspect_url: { url: 'https://app.example.com/a' }, inspect_urls: { urls: ['https://app.example.com/a'] }, get_url_submission_status: { urls: ['https://app.example.com/a'] },
    read_history: { startDate: '2026-11-01', endDate: '2026-11-07' },
    ga4_get_summary: { propertyId: '123' }, ga4_run_report: { propertyId: '123', dimensions: ['country'] }, ga4_organic_landing_pages: { propertyId: '123' }, compare_clicks_to_sessions: { propertyId: '123' }, ga4_realtime: { propertyId: '123', dimension: 'country' },
    bing_url_info: { url: 'https://app.example.com/a' } };
  for (const [name] of TOOLS) {
    if (WRITE_TOOLS.has(name)) continue; // covered in indexing.test.mjs
    const noArgs = ['list_sites', 'ga4_list_properties', 'bing_list_sites'].includes(name);
    const r = await client.callTool({ name, arguments: noArgs ? {} : { ...args, ...(extra[name] || {}) } });
    assert.ok(!r.isError, `${name}: ${JSON.stringify(r.content).slice(0, 300)}`);
    assert.equal(r.structuredContent.contractVersion, '1', name);
  }
});

test('auto aggregation: the denominator follows the aggregation the API applied to the rows', async () => {
  const { gsc, calls } = semanticGsc();
  const client = await connect(gsc);
  const r = await client.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'https://x/', dimensions: ['page'], aggregationType: 'auto' } });
  const s = r.structuredContent;
  assert.equal(s.aggregationType, 'byPage');
  assert.equal(s.coverage.denominator.aggregationType, 'byPage');
  assert.equal(s.coverage.clicksCovered, 0.4); // 800 of the byPage total 2000, not 800 of 1000
  assert.ok(calls.some((c) => !c.dimensions?.length && c.aggregationType === 'byPage'));
});

test('mixed date dimensions sort by date then clicks and declare it', async () => {
  const dateRows = [
    { keys: ['2026-11-05', 'low'], clicks: 1, impressions: 10, position: 9 },
    { keys: ['2026-11-04', 'mid'], clicks: 5, impressions: 10, position: 9 },
    { keys: ['2026-11-05', 'high'], clicks: 100, impressions: 10, position: 1 },
  ];
  const client = await connect(semanticGsc({ dateRows }).gsc);
  const r = await client.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'https://x/', dimensions: ['date', 'query'], limit: 2 } });
  const s = r.structuredContent;
  assert.equal(s.sortedBy, 'date'); assert.equal(s.thenBy, 'clicks'); assert.equal(s.sortScope, 'fetchedRows');
  assert.deepEqual(s.rows.map((x) => x.query), ['mid', 'high']);
});

test('summary with unequal windows compares per-day rates for every percentage', async () => {
  const client = await connect(semanticGsc().gsc);
  const r = await client.callTool({ name: 'get_site_summary', arguments: { siteUrl: 'https://x/', startDate: '2026-11-03', endDate: '2026-11-30', comparisonStartDate: '2026-10-20', comparisonEndDate: '2026-11-02' } });
  const s = r.structuredContent;
  assert.equal(s.changes.basis, 'per_day');
  assert.equal(s.changes.clicksPct, 0); assert.equal(s.changes.impressionsPct, 0);
});

test('identical recent windows read the same dataState and show no change', async () => {
  const { gsc, calls } = semanticGsc();
  const client = await connect(gsc);
  const r = await client.callTool({ name: 'get_site_summary', arguments: { siteUrl: 'https://x/', startDate: '2026-11-25', endDate: '2026-12-02', comparisonStartDate: '2026-11-25', comparisonEndDate: '2026-12-02' } });
  const totals = calls.filter((c) => !c.dimensions?.length);
  assert.deepEqual(totals.map((c) => c.dataState), ['all', 'all']);
  assert.equal(r.structuredContent.comparison.dataState, 'all');
  assert.equal(r.structuredContent.changes.clicksPct, 0);
});

test('scan-budget truncation is partial for every analysis', async () => {
  const client = await connect(semanticGsc().gsc);
  for (const name of ['get_ranking_changes', 'find_decaying_content', 'score_opportunities', 'analyze_cannibalization']) {
    const r = await client.callTool({ name, arguments: { siteUrl: 'https://x/', scanBudget: 1 } });
    assert.equal(r.structuredContent.status, 'partial', name);
    assert.ok(r.structuredContent.warnings.some((w) => w.code === 'SCAN_BUDGET'), name);
  }
});

test('summary keeps retryability of a quota error', async () => {
  const client = await connect(semanticGsc({ failSummary: true }).gsc);
  const r = await client.callTool({ name: 'get_site_summary', arguments: { siteUrl: 'https://x/' } });
  assert.equal(r.isError, true);
  const d = JSON.parse(r.content[1].text);
  assert.equal(d.code, 'rate_limited'); assert.equal(d.retryable, true);
});

test('change points exclude days before the first observed row instead of zero-filling', async () => {
  const queryFn = async (siteUrl, b) => {
    if (b.dimensions?.[0] === 'date' && b.startDate === '2026-11-23') return { rows: [], metadata: { firstIncompleteDate: '2026-12-01' } };
    if (b.dimensions?.[0] === 'date') {
      const rows = [];
      for (let d = new Date('2026-10-01T00:00:00Z'); d.toISOString().slice(0, 10) <= b.endDate; d.setUTCDate(d.getUTCDate() + 1)) rows.push({ keys: [d.toISOString().slice(0, 10)], clicks: 500 + (d.getUTCDate() % 5), impressions: 9000, position: 5 });
      return { rows };
    }
    return { rows: [] };
  };
  const client = await connect(new Gsc({ queryFn, now: NOW, retryDelays: [] }));
  const r = await client.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/', days: 120 } });
  const s = r.structuredContent;
  assert.equal(s.series.startDate, '2026-10-01');
  assert.equal(s.count, 0, JSON.stringify(s.changePoints));
  assert.ok(s.warnings.some((w) => w.code === 'LEADING_GAP_EXCLUDED'));
});

test('change points refuse an unknown settled boundary without an explicit endDate', async () => {
  // The property has data, but Google gives no settled boundary: refuse.
  const client = await connect(new Gsc({ queryFn: async (site, b) => ({ rows: b.dimensions?.length ? [] : [{ clicks: 5, impressions: 100 }] }), now: NOW, retryDelays: [] }));
  const r = await client.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/' } });
  assert.equal(r.isError, true);
  assert.equal(JSON.parse(r.content[1].text).reason, 'settled_unknown');
  // No data at all (a property verified today): empty, not an error.
  const empty = await connect(new Gsc({ queryFn: async () => ({ rows: [] }), now: NOW, retryDelays: [] }));
  const e = (await empty.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/' } })).structuredContent;
  assert.equal(e.status, 'empty'); assert.match(e.emptyBecause, /no impressions in the window/);
});

// --- Regression tests for the Codex re-verification (Dec 3 2026) ---
test('explicit sortBy is honored when date is a dimension', async () => {
  const dateRows = [
    { keys: ['2026-11-04', 'early'], clicks: 5, impressions: 10, position: 9 },
    { keys: ['2026-11-05', 'late'], clicks: 1, impressions: 1000, position: 9 },
  ];
  const client = await connect(semanticGsc({ dateRows }).gsc);
  const r = await client.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'https://x/', dimensions: ['date', 'query'], sortBy: 'impressions', limit: 1 } });
  const s = r.structuredContent;
  assert.equal(s.sortedBy, 'impressions'); assert.equal(s.sortScope, 'fetchedRows');
  assert.equal(s.rows[0].query, 'late');
});

test('searchAppearance must be the only dimension', async () => {
  const client = await connect(semanticGsc().gsc);
  const r = await client.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'https://x/', dimensions: ['date', 'searchAppearance'] } });
  assert.equal(r.isError, true); assert.match(r.content[0].text, /only dimension/);
});

test('unknown settlement with an explicit endDate never zero-fills trailing days', async () => {
  const queryFn = async (siteUrl, b) => {
    if (b.dimensions?.[0] === 'date' && b.dataState === 'all' && b.startDate === '2026-11-23') return { rows: [] }; // no metadata
    if (b.dimensions?.[0] === 'date') {
      const rows = [];
      for (let d = new Date(`${b.startDate}T00:00:00Z`); d.toISOString().slice(0, 10) <= '2026-11-20'; d.setUTCDate(d.getUTCDate() + 1)) rows.push({ keys: [d.toISOString().slice(0, 10)], clicks: 500 + (d.getUTCDate() % 5), impressions: 9000, position: 5 });
      return { rows };
    }
    return { rows: [] };
  };
  const client = await connect(new Gsc({ queryFn, now: NOW, retryDelays: [] }));
  const r = await client.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/', endDate: '2026-11-30', days: 90 } });
  const s = r.structuredContent;
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(s.series.endDate, '2026-11-20');
  assert.equal(s.count, 0, JSON.stringify(s.changePoints));
  assert.ok(s.warnings.some((w) => w.code === 'TRAILING_GAP_EXCLUDED'));
  assert.ok(s.warnings.some((w) => w.code === 'RECENT_DAYS_UNVERIFIED'));
});

test('analyze_row_coverage serializes invalid coverage as null shares and partial status', async () => {
  const { gsc } = semanticGsc({ pageAggOnTotals: false }); // page rows come back byProperty
  const client = await connect(gsc);
  const r = await client.callTool({ name: 'analyze_row_coverage', arguments: { siteUrl: 'https://x/' } });
  const s = r.structuredContent;
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(s.status, 'ok');
  assert.equal(s.byDimension.page.aggregationType, 'byProperty');
  // Denominator is requested with the rows' actual aggregation, so these stay compatible.
  assert.equal(s.byDimension.page.denominator.aggregationType, 'byProperty');
});

test('buildCoverage invalid result serializes with null shares through the tool envelope', async () => {
  const queryFn = async (siteUrl, b) => {
    if (b.dimensions?.[0] === 'date' && b.startDate === '2026-11-23') return { rows: [], metadata: { firstIncompleteDate: '2026-12-01' } };
    if (!b.dimensions?.length) return { rows: [{ clicks: 50, impressions: 500, position: 5 }], responseAggregationType: b.aggregationType };
    if (b.startRow > 0) return { rows: [] };
    return { rows: [{ keys: ['q'], clicks: 80, impressions: 800, position: 3 }], responseAggregationType: 'byProperty' };
  };
  const client = await connect(new Gsc({ queryFn, now: NOW, retryDelays: [] }));
  const r = await client.callTool({ name: 'analyze_row_coverage', arguments: { siteUrl: 'https://x/' } });
  const q = r.structuredContent.byDimension.query;
  assert.equal(q.compatible, false); assert.equal(q.clicksCovered, null); assert.equal(q.unaccountedClicksShare, null);
  assert.equal(r.structuredContent.status, 'partial');
  assert.ok(r.structuredContent.warnings.some((w) => w.code === 'COVERAGE_INVALID'));
});

test('a query with no data returns empty even when the API zero-fills every date', async () => {
  const queryFn = async (siteUrl, b) => {
    if (b.dimensions?.[0] === 'date' && b.dataState === 'all' && !b.dimensionFilterGroups) return { rows: [], metadata: { firstIncompleteDate: '2026-11-29' } };
    if (b.dimensions?.[0] === 'date') return { rows: [{ keys: ['2026-11-01'], clicks: 0, impressions: 0, ctr: 0, position: 0 }, { keys: ['2026-11-02'], clicks: 0, impressions: 0, ctr: 0, position: 0 }], responseAggregationType: 'byProperty' };
    if (b.dimensionFilterGroups) return { rows: [{ clicks: 0, impressions: 0, ctr: 0, position: 0 }] };
    return { rows: [{ clicks: 10, impressions: 100, ctr: 0.1, position: 3 }] };
  };
  const client = await connect(new Gsc({ queryFn, now: NOW, retryDelays: [] }));
  const r = await client.callTool({ name: 'get_query_performance', arguments: { siteUrl: 'https://x/', query: 'nothing here' } });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(r.structuredContent.status, 'empty');
  assert.ok(r.structuredContent.emptyBecause);
  assert.ok(r.structuredContent.rows.every((x) => x.position === null));
});

// --- Regression tests for the live QA pass (Dec 4 2026) ---
function scriptedGsc(handler) {
  const queryFn = async (siteUrl, b) => {
    if (b.dimensions?.[0] === 'date' && b.dataState === 'all' && !b.dimensionFilterGroups && b.startDate === '2026-11-23') return { rows: [], metadata: { firstIncompleteDate: '2026-12-01' } };
    if (b.startRow > 0) return { rows: [] };
    return handler(b);
  };
  return new Gsc({ queryFn, now: NOW, retryDelays: [] });
}

test('search appearance rows are sorted by clicks before the limit, and declare fetchedRows', async () => {
  const gsc = scriptedGsc((b) => {
    if (b.dimensions?.[0] === 'searchAppearance') {
      assert.equal(b.aggregationType, 'byPage');
      return { rows: [{ keys: ['A'], clicks: 6, impressions: 400, position: 1.5 }, { keys: ['B'], clicks: 9000, impressions: 600000, position: 8 }, { keys: ['C'], clicks: 9000, impressions: 700000, position: 7 }], responseAggregationType: 'byPage' };
    }
    return { rows: [{ clicks: 20000, impressions: 2000000, position: 6 }], responseAggregationType: b.aggregationType };
  });
  const client = await connect(gsc);
  const r = await client.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'https://x/', dimensions: ['searchAppearance'], limit: 2 } });
  const s = r.structuredContent;
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.deepEqual(s.rows.map((x) => x.searchAppearance), ['C', 'B']); // tie on clicks broken by impressions
  assert.equal(s.sortScope, 'fetchedRows');
});

test('null positions sort last in either direction, so a limit keeps real rows', async () => {
  const gsc = scriptedGsc((b) => {
    if (b.dimensions?.length) return { rows: [{ keys: ['usa', 'MOBILE'], clicks: 0, impressions: 0, position: 0 }, { keys: ['usa', 'DESKTOP'], clicks: 5, impressions: 100, position: 10 }, { keys: ['can', 'DESKTOP'], clicks: 2, impressions: 50, position: 4 }], responseAggregationType: 'byProperty' };
    return { rows: [{ clicks: 7, impressions: 150, position: 8 }], responseAggregationType: b.aggregationType };
  });
  const client = await connect(gsc);
  for (const sortOrder of ['asc', 'desc']) {
    const r = await client.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'https://x/', dimensions: ['country', 'device'], sortBy: 'position', sortOrder, limit: 2 } });
    const s = r.structuredContent;
    assert.equal(s.status, 'ok', sortOrder);
    assert.ok(s.rows.every((x) => x.position !== null), `${sortOrder}: ${JSON.stringify(s.rows)}`);
    assert.deepEqual(s.rows.map((x) => x.position), sortOrder === 'asc' ? [4, 10] : [10, 4]);
  }
});

test('explicit clicks sort on a date grouping declares fetchedRows, not api_order', async () => {
  const gsc = scriptedGsc((b) => {
    if (b.dimensions?.[0] === 'date') return { rows: [{ keys: ['2026-11-01'], clicks: 5, impressions: 50, position: 3 }, { keys: ['2026-11-02'], clicks: 9, impressions: 60, position: 3 }], responseAggregationType: 'byProperty' };
    return { rows: [{ clicks: 14, impressions: 110, position: 3 }], responseAggregationType: b.aggregationType };
  });
  const client = await connect(gsc);
  const r = await client.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'https://x/', dimensions: ['date'], sortBy: 'clicks', startDate: '2026-11-01', endDate: '2026-11-02' } });
  assert.equal(r.structuredContent.sortScope, 'fetchedRows');
  assert.deepEqual(r.structuredContent.rows.map((x) => x.clicks), [9, 5]);
});

test('change points: an all-zero-filled series is empty, and zero-filled edges never create breaks', async () => {
  const mk = (fill) => scriptedGsc((b) => {
    if (b.dimensions?.[0] === 'date') {
      const rows = [];
      for (let d = new Date(`${b.startDate}T00:00:00Z`); d.toISOString().slice(0, 10) <= b.endDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const day = d.toISOString().slice(0, 10);
        const live = fill(day);
        rows.push({ keys: [day], clicks: live, impressions: live * 20, position: live ? 5 : 0 });
      }
      return { rows };
    }
    return { rows: [{ clicks: 0, impressions: 0, position: 0 }] };
  });
  const allZero = await connect(mk(() => 0));
  const a = (await allZero.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/', days: 90 } })).structuredContent;
  assert.equal(a.status, 'empty'); assert.equal(a.resultReason, 'no_data');
  const edges = await connect(mk((d) => (d >= '2026-10-01' && d <= '2026-11-10' ? 500 + (Number(d.slice(-2)) % 3) : 0)));
  const e = (await edges.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/', days: 120 } })).structuredContent;
  assert.equal(e.series.startDate, '2026-10-01');
  assert.ok(e.changePoints.every((p) => p.date !== '2026-10-01'), JSON.stringify(e.changePoints));
});

test('change points: a spike that reverts within three weeks is one transient event, tagged near a calendar event', async () => {
  const gsc = scriptedGsc((b) => {
    if (b.dimensions?.[0] === 'date') {
      const rows = [];
      for (let d = new Date(`${b.startDate}T00:00:00Z`); d.toISOString().slice(0, 10) <= b.endDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const day = d.toISOString().slice(0, 10);
        const v = (day >= '2026-10-05' && day <= '2026-10-18' ? 9000 : 5000) + (Number(day.slice(-2)) % 4) * 20;
        rows.push({ keys: [day], clicks: v, impressions: v * 30, position: 5 });
      }
      return { rows };
    }
    return { rows: [{ clicks: 1, impressions: 10, position: 5 }] };
  });
  const client = await connect(gsc);
  const s = (await client.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/', days: 120, minSegmentDays: 7 } })).structuredContent;
  const spike = s.changePoints.filter((p) => p.shape === 'transient_spike');
  assert.equal(spike.length, 2, JSON.stringify(s.changePoints));
  assert.equal(spike[0].pairedWith, spike[1].date);
  assert.ok(Math.abs(spike[0].netChangePct) < 5);
  assert.equal(spike[0].nearCalendarEvent, 'Autumn sale');
});

test('analyze_row_coverage is empty with a reason when neither denominator has data', async () => {
  const gsc = scriptedGsc((b) => (b.dimensions?.length ? { rows: [] } : { rows: [{ clicks: 0, impressions: 0, position: 0 }], responseAggregationType: b.aggregationType }));
  const client = await connect(gsc);
  const s = (await client.callTool({ name: 'analyze_row_coverage', arguments: { siteUrl: 'https://x/' } })).structuredContent;
  assert.equal(s.status, 'empty'); assert.ok(s.emptyBecause);
});

test('query analyses report query-row coverage and warn when it is low', async () => {
  const gsc = scriptedGsc((b) => {
    if (b.dimensions?.[0] === 'query') return { rows: [{ keys: ['a'], clicks: 100, impressions: 1000, position: 5 }, { keys: ['b'], clicks: 50, impressions: 2000, position: 9 }], responseAggregationType: 'byProperty' };
    return { rows: [{ clicks: 1000, impressions: 30000, position: 6 }], responseAggregationType: b.aggregationType };
  });
  const client = await connect(gsc);
  for (const name of ['score_opportunities', 'get_ranking_changes']) {
    const s = (await client.callTool({ name, arguments: { siteUrl: 'https://x/' } })).structuredContent;
    assert.equal(s.rowCoverage.clicksCovered, 0.15, name);
    assert.ok(s.warnings.some((w) => w.code === 'LOW_ROW_COVERAGE'), name);
  }
});

function seriesGsc(levelOf) {
  return scriptedGsc((b) => {
    if (b.dimensions?.[0] === 'date') {
      const rows = [];
      for (let d = new Date(`${b.startDate}T00:00:00Z`); d.toISOString().slice(0, 10) <= b.endDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const day = d.toISOString().slice(0, 10);
        const lv = levelOf(day);
        const v = lv === 0 ? 0 : lv + (Number(day.slice(-2)) % 3); // a true zero trough, no jitter
        rows.push({ keys: [day], clicks: v, impressions: 50000, position: 5 });
      }
      return { rows };
    }
    return { rows: [{ clicks: 1, impressions: 10, position: 5 }] };
  });
}

test('change points: a dip to zero clicks that recovers pairs as one transient dip', async () => {
  const client = await connect(seriesGsc((d) => (d >= '2026-09-20' && d <= '2026-10-03' ? 0 : 100)));
  const s = (await client.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/', days: 120, minSegmentDays: 7 } })).structuredContent;
  const dips = s.changePoints.filter((p) => p.shape === 'transient_dip');
  assert.equal(dips.length, 2, JSON.stringify(s.changePoints));
  assert.equal(dips[0].pairedWith, dips[1].date); assert.equal(dips[1].pairedWith, dips[0].date);
  assert.ok(Math.abs(dips[0].netChangePct) < 3);
});

test('change points: overlapping pairs are not reused, and a final lasting rise stays a level shift', async () => {
  // 100 -> 200 (14d) -> 100 (14d) -> 200 (lasting)
  const client = await connect(seriesGsc((d) => (d < '2026-09-15' ? 100 : d < '2026-09-29' ? 200 : d < '2026-10-13' ? 100 : 200)));
  const s = (await client.callTool({ name: 'detect_change_points', arguments: { siteUrl: 'https://x/', days: 120, minSegmentDays: 7 } })).structuredContent;
  const pts = s.changePoints;
  for (const p of pts) if (p.pairedWith) assert.equal(pts.find((q) => q.date === p.pairedWith)?.pairedWith, p.date, JSON.stringify(pts));
  assert.equal(pts.at(-1).shape, 'level_shift', JSON.stringify(pts));
  assert.ok(pts.at(-1).afterMean > pts.at(-1).beforeMean);
});

test('query coverage: rows exceeding the total are invalid, not clamped to 100%', async () => {
  const gsc = scriptedGsc((b) => (b.dimensions?.[0] === 'query'
    ? { rows: [{ keys: ['a'], clicks: 200, impressions: 1000, position: 5 }], responseAggregationType: 'byProperty' }
    : { rows: [{ clicks: 100, impressions: 5000, position: 6 }], responseAggregationType: b.aggregationType }));
  const client = await connect(gsc);
  const s = (await client.callTool({ name: 'score_opportunities', arguments: { siteUrl: 'https://x/' } })).structuredContent;
  assert.equal(s.rowCoverage.clicksCovered, null); assert.equal(s.rowCoverage.compatible, false);
  assert.ok(s.warnings.some((w) => w.code === 'COVERAGE_INVALID'));
});

test('LOW_ROW_COVERAGE boundary and query-mode decay coverage; calendar warning reaches the MCP result', async () => {
  const mk = (rowClicks) => scriptedGsc((b) => (b.dimensions?.[0] === 'query'
    ? { rows: [{ keys: ['a'], clicks: rowClicks, impressions: 9000, position: 5 }], responseAggregationType: 'byProperty' }
    : { rows: [{ clicks: 1000, impressions: 30000, position: 6 }], responseAggregationType: b.aggregationType }));
  const low = await connect(mk(490));
  const d = (await low.callTool({ name: 'find_decaying_content', arguments: { siteUrl: 'https://x/', dimension: 'query' } })).structuredContent;
  assert.equal(d.rowCoverage.clicksCovered, 0.49); assert.ok(d.warnings.some((w) => w.code === 'LOW_ROW_COVERAGE'));
  const ok = await connect(mk(500));
  const o = (await ok.callTool({ name: 'score_opportunities', arguments: { siteUrl: 'https://x/' } })).structuredContent;
  assert.ok(!o.warnings.some((w) => w.code === 'LOW_ROW_COVERAGE'));
  const sum = (await ok.callTool({ name: 'get_site_summary', arguments: { siteUrl: 'https://x/', startDate: '2026-11-01', endDate: '2026-11-28', comparisonStartDate: '2026-10-04', comparisonEndDate: '2026-10-31' } })).structuredContent;
  assert.ok(sum.warnings.some((w) => w.code === 'CALENDAR_EVENT_IN_WINDOW' && /Autumn sale/.test(w.message)), JSON.stringify(sum.warnings));
});

test('cannibalization declares its two-key sort', async () => {
  const gsc = scriptedGsc((b) => (b.dimensions?.length === 2
    ? { rows: [{ keys: ['q', '/x'], clicks: 3, impressions: 60, position: 5 }, { keys: ['q', '/y'], clicks: 2, impressions: 40, position: 6 }], responseAggregationType: 'byPage' }
    : { rows: [{ clicks: 5, impressions: 100, position: 5 }], responseAggregationType: b.aggregationType }));
  const client = await connect(gsc);
  const s = (await client.callTool({ name: 'analyze_cannibalization', arguments: { siteUrl: 'https://x/' } })).structuredContent;
  assert.equal(s.sortedBy, 'likelySitelinks'); assert.equal(s.sortOrder, 'asc'); assert.equal(s.thenOrder, 'desc');
  assert.equal(s.candidates[0].impressionsAcrossPages, 100);
  assert.equal(s.candidates[0].clicksAcrossPages, 5);
  assert.equal(s.thenBy, 'impressionsAcrossPages x entropy');
  assert.equal('impressions' in s.candidates[0] || 'clicks' in s.candidates[0], false);
});

test('query coverage: zero total with row clicks, and row impressions above the total, are invalid', async () => {
  for (const [rows, total] of [[{ clicks: 5, impressions: 100 }, { clicks: 0, impressions: 1000 }], [{ clicks: 50, impressions: 9000 }, { clicks: 100, impressions: 5000 }]]) {
    const gsc = scriptedGsc((b) => (b.dimensions?.[0] === 'query'
      ? { rows: [{ keys: ['a'], ...rows, position: 5 }], responseAggregationType: 'byProperty' }
      : { rows: [{ ...total, position: 6 }], responseAggregationType: b.aggregationType }));
    const s = (await (await connect(gsc)).callTool({ name: 'score_opportunities', arguments: { siteUrl: 'https://x/' } })).structuredContent;
    assert.equal(s.rowCoverage?.compatible, false, JSON.stringify(s.rowCoverage));
    assert.ok(s.warnings.some((w) => w.code === 'COVERAGE_INVALID'));
  }
});

test('query coverage: mismatched aggregation is invalid even when rows are below the total', async () => {
  const gsc = scriptedGsc((b) => (b.dimensions?.[0] === 'query'
    ? { rows: [{ keys: ['a'], clicks: 50, impressions: 1000, position: 5 }], responseAggregationType: 'byProperty' }
    : { rows: [{ clicks: 100, impressions: 5000, position: 6 }], responseAggregationType: 'byPage' }));
  const s = (await (await connect(gsc)).callTool({ name: 'score_opportunities', arguments: { siteUrl: 'https://x/' } })).structuredContent;
  assert.equal(s.rowCoverage?.compatible, false, JSON.stringify(s.rowCoverage));
  assert.equal(s.rowCoverage.clicksCovered, null);
  assert.ok(s.warnings.some((w) => w.code === 'COVERAGE_INVALID' && /different aggregation/.test(w.message)));
});

test('summary positionDelta subtracts unrounded positions through readTotals', async () => {
  const gsc = scriptedGsc((b) => (b.startDate === '2026-11-01'
    ? { rows: [{ clicks: 10, impressions: 100, position: 9.6634 }], responseAggregationType: b.aggregationType }
    : { rows: [{ clicks: 10, impressions: 100, position: 8.8464 }], responseAggregationType: b.aggregationType }));
  const s = (await (await connect(gsc)).callTool({ name: 'get_site_summary', arguments: { siteUrl: 'https://x/', startDate: '2026-11-01', endDate: '2026-11-28', comparisonStartDate: '2026-10-04', comparisonEndDate: '2026-10-31' } })).structuredContent;
  assert.equal(s.changes.positionDelta, 0.82, JSON.stringify(s.changes));
});

test('update check: an available update rides along on results and errors; tool calls never wait for it', async () => {
  let kicks = 0;
  const update = { code: 'UPDATE_AVAILABLE', message: 'A newer burns-gsc is available.' };
  const updateChecker = { kick: () => { kicks++; return new Promise(() => {}); }, warning: () => update }; // kick never settles
  const client = await connect(fixtureGsc().gsc, { updateChecker });
  const ok = await client.callTool({ name: 'list_sites', arguments: {} });
  assert.ok(ok.structuredContent.warnings.some((w) => w.code === 'UPDATE_AVAILABLE'));
  const bad = await client.callTool({ name: 'get_site_summary', arguments: { siteUrl: 'https://app.example.com/', startDate: '2026-11-30', endDate: '2026-11-01' } });
  assert.ok(bad.isError);
  assert.equal(JSON.parse(bad.content[1].text).warnings[0].code, 'UPDATE_AVAILABLE');
  assert.equal(kicks, 2);
});
