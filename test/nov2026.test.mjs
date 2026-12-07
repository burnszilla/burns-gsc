// November 2026 API additions: branded classification, webMultimodal, filter lists.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../lib/registry.mjs';
import { Gsc, validateRequest } from '../lib/gsc.mjs';
import { buildFilters, filterGroup } from '../lib/contract.mjs';

const NOW = () => new Date('2026-12-04T20:00:00Z');
const PROBE = (b) => b.dimensions?.[0] === 'date' && b.dataState === 'all' && b.startDate === '2026-11-24';

function gscWith(handler, { sites = [] } = {}) {
  const calls = [];
  const queryFn = async (siteUrl, b) => {
    calls.push({ siteUrl, b });
    if (PROBE(b)) return { rows: [], metadata: { firstIncompleteDate: '2026-12-02' } };
    if (b.startRow > 0) return { rows: [] };
    return handler(siteUrl, b);
  };
  return { gsc: new Gsc({ queryFn, listSitesFn: async () => sites, now: NOW, retryDelays: [] }), calls };
}
async function connect(gsc) {
  const server = buildServer(McpServer, gsc, { now: NOW });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}
const err = (r) => JSON.parse(r.content[1].text);
const hasBranded = (b) => b.dimensions?.includes('brandedClassification');
const brandedFilterValue = (b) => b.dimensionFilterGroups?.[0]?.filters?.find((f) => f.dimension === 'brandedClassification')?.expression;

test('filter lists: countries and devices become filterLists, exact and deduped; single + list on one dimension is refused', () => {
  const f = buildFilters({ countries: ['USA', 'can', 'usa'], devices: ['MOBILE'] });
  assert.deepEqual(filterGroup(f), { groupType: 'and', filterLists: [{ dimension: 'country', expressions: ['usa', 'can'] }, { dimension: 'device', expressions: ['MOBILE'] }] });
  const mixed = filterGroup(buildFilters({ filters: [{ dimension: 'page', operator: 'contains', expression: '/x' }], countries: ['usa'] }));
  assert.equal(mixed.filters.length, 1); assert.equal(mixed.filterLists.length, 1);
  assert.throws(() => buildFilters({ country: 'usa', countries: ['can'] }), /single filter and a list/);
  assert.throws(() => buildFilters({ filters: [{ dimension: 'device', expression: 'MOBILE' }], devices: ['TABLET'] }), /single filter and a list/);
});

test('branded filter: equals only, BRANDED or NON_BRANDED, normalized to upper case', () => {
  assert.deepEqual(buildFilters({ branded: 'non_branded' }), [{ dimension: 'brandedClassification', operator: 'equals', expression: 'NON_BRANDED' }]);
  assert.throws(() => buildFilters({ filters: [{ dimension: 'brandedClassification', operator: 'notEquals', expression: 'BRANDED' }] }), /only the equals/);
  assert.throws(() => buildFilters({ filters: [{ dimension: 'brandedClassification', expression: 'brand' }] }), /BRANDED or NON_BRANDED/);
});

test('Google rules are enforced before the request is sent', () => {
  const q = { dimension: 'query', operator: 'contains', expression: 'shoes' };
  const b = { dimension: 'brandedClassification', operator: 'equals', expression: 'BRANDED' };
  const refuse = [
    { type: 'webMultimodal', dimensions: ['query'] },
    { type: 'webMultimodal', dimensionFilterGroups: [{ filters: [q] }] },
    { type: 'webMultimodal', dimensions: ['brandedClassification'] },
    { type: 'discover', dimensions: ['brandedClassification'] },
    { type: 'googleNews', dimensionFilterGroups: [{ filters: [b] }] },
    { dimensionFilterGroups: [{ filters: [b, q] }] },
    { dimensionFilterGroups: [{ filterLists: [{ dimension: 'query', expressions: ['a'] }] }] },
    { dimensionFilterGroups: [{ filters: [{ dimension: 'country', operator: 'equals', expression: 'usa' }], filterLists: [{ dimension: 'country', expressions: ['can'] }] }] },
  ];
  for (const body of refuse) assert.throws(() => validateRequest(body), (e) => e.code === 'bad_request' && e.reason === 'unsupported_combination', JSON.stringify(body));
  const allow = [
    { dimensions: ['query', 'brandedClassification'] }, // grouping by both is allowed (verified live)
    { type: 'image', dimensions: ['brandedClassification'] },
    { type: 'webMultimodal', dimensions: ['page'] },
    { dimensionFilterGroups: [{ filters: [b], filterLists: [{ dimension: 'country', expressions: ['usa', 'can'] }] }] },
  ];
  for (const body of allow) assert.doesNotThrow(() => validateRequest(body), JSON.stringify(body));
});

test('a refused combination spends no API call through the MCP', async () => {
  const { gsc, calls } = gscWith(() => ({ rows: [] }));
  const r = await (await connect(gsc)).callTool({ name: 'query_top_queries', arguments: { siteUrl: 'https://x.com/', searchType: 'webMultimodal' } });
  assert.equal(r.isError, true); assert.equal(err(r).reason, 'unsupported_combination');
  assert.ok(calls.every((c) => c.b.type !== 'webMultimodal' || !c.b.dimensions?.includes('query')));
});

test('get_branded_split: shares, unclassified remainder, changes, and per-page breakdown', async () => {
  const { gsc } = gscWith((site, b) => {
    const prev = b.startDate < '2026-11-01';
    const k = prev ? 0.5 : 1;
    if (hasBranded(b) && b.dimensions.length === 1) return { rows: [{ keys: ['BRANDED'], clicks: 800 * k, impressions: 4000, position: 1.5 }, { keys: ['NON_BRANDED'], clicks: 150, impressions: 30000, position: 10 }], responseAggregationType: 'byProperty' };
    if (hasBranded(b)) return { rows: [{ keys: ['/a', 'BRANDED'], clicks: 500, impressions: 2000, position: 1 }, { keys: ['/a', 'NON_BRANDED'], clicks: 50, impressions: 5000, position: 8 }, { keys: ['/b', 'NON_BRANDED'], clicks: 100, impressions: 25000, position: 11 }], responseAggregationType: 'byPage' };
    return { rows: [{ clicks: 800 * k + 150 + 50, impressions: 34500, position: 8 }], responseAggregationType: b.aggregationType };
  });
  const s = (await (await connect(gsc)).callTool({ name: 'get_branded_split', arguments: { siteUrl: 'https://x.com/', breakdown: 'page' } })).structuredContent;
  assert.equal(s.status, 'ok');
  assert.equal(s.split.branded.clicks, 800); assert.equal(s.split.nonBranded.clicks, 150);
  assert.equal(s.unclassified.clicks, 50); assert.equal(s.split.branded.clickShare, 0.8);
  assert.ok(s.warnings.some((w) => w.code === 'UNCLASSIFIED_TRAFFIC'));
  assert.equal(s.changes.branded.clicksPct, 100); assert.equal(s.changes.nonBranded.clicksPct, 0);
  assert.equal(s.breakdown.rows[0].page, '/a'); assert.equal(s.breakdown.rows[0].brandedClickShare, round4(500 / 550));
  assert.equal(s.source.siteUrl, 'https://x.com/'); assert.equal(s.source.pageFilter, null);
});
const round4 = (x) => Math.round(x * 1e4) / 1e4;

test('get_branded_split: an unclassified prefix property falls back to its covering domain property, filtered to its pages', async () => {
  const { gsc, calls } = gscWith((site, b) => {
    if (site === 'https://app.example.com/') return hasBranded(b) ? { rows: [] } : { rows: [{ clicks: 700, impressions: 40000, position: 5 }], responseAggregationType: 'byProperty' };
    if (hasBranded(b)) return { rows: [{ keys: ['BRANDED'], clicks: 490, impressions: 20000, position: 4.5 }, { keys: ['NON_BRANDED'], clicks: 208, impressions: 24000, position: 5.8 }], responseAggregationType: 'byPage' };
    return { rows: [{ clicks: 698, impressions: 44000, position: 5.2 }], responseAggregationType: 'byPage' };
  }, { sites: [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteFullUser' }, { siteUrl: 'sc-domain:other.com', permissionLevel: 'siteFullUser' }] });
  const s = (await (await connect(gsc)).callTool({ name: 'get_branded_split', arguments: { siteUrl: 'https://app.example.com/' } })).structuredContent;
  assert.equal(s.status, 'ok'); assert.equal(s.source.siteUrl, 'sc-domain:example.com');
  assert.equal(s.source.pageFilter, '^https://app\\.example\\.com/');
  assert.equal(s.split.branded.clicks + s.split.nonBranded.clicks, s.total.clicks);
  assert.ok(s.warnings.some((w) => w.code === 'BRANDED_VIA_DOMAIN_PROPERTY'));
  assert.ok(calls.some((c) => c.siteUrl === 'sc-domain:example.com' && c.b.dimensionFilterGroups?.[0]?.filters?.some((f) => f.dimension === 'page')));
});

test('get_branded_split: no classification anywhere is empty with a reason; a query filter is refused; early windows warn', async () => {
  const { gsc } = gscWith((site, b) => (hasBranded(b) ? { rows: [] } : { rows: [{ clicks: 10, impressions: 100, position: 5 }], responseAggregationType: 'byProperty' }));
  const c = await connect(gsc);
  const s = (await c.callTool({ name: 'get_branded_split', arguments: { siteUrl: 'https://small.example/', startDate: '2026-01-01', endDate: '2026-03-31' } })).structuredContent;
  assert.equal(s.status, 'empty'); assert.match(s.emptyBecause, /top-level properties/);
  assert.ok(s.warnings.some((w) => w.code === 'BRANDED_DATA_START'));
  const r = await c.callTool({ name: 'get_branded_split', arguments: { siteUrl: 'https://small.example/', filters: [{ dimension: 'query', operator: 'contains', expression: 'x' }] } });
  assert.equal(r.isError, true);
});

test('branded filter reaches other tools; filter lists reach the request body', async () => {
  const { gsc, calls } = gscWith(() => ({ rows: [{ keys: ['/a'], clicks: 5, impressions: 50, position: 3 }], responseAggregationType: 'byPage' }));
  const c = await connect(gsc);
  const r = await c.callTool({ name: 'query_top_pages', arguments: { siteUrl: 'https://x.com/', branded: 'NON_BRANDED', countries: ['usa', 'can'], devices: ['MOBILE', 'TABLET'] } });
  assert.ok(!r.isError, JSON.stringify(r.content).slice(0, 300));
  const body = calls.find((x) => x.b.dimensions?.[0] === 'page').b;
  assert.equal(brandedFilterValue(body), 'NON_BRANDED');
  assert.deepEqual(body.dimensionFilterGroups[0].filterLists, [{ dimension: 'country', expressions: ['usa', 'can'] }, { dimension: 'device', expressions: ['MOBILE', 'TABLET'] }]);
  const q = await c.callTool({ name: 'query_top_queries', arguments: { siteUrl: 'https://x.com/', branded: 'BRANDED', filters: [{ dimension: 'query', operator: 'contains', expression: 'x' }] } });
  assert.equal(err(q).reason, 'unsupported_combination');
  const g = await c.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'https://x.com/', dimensions: ['query', 'brandedClassification'] } });
  assert.ok(!g.isError, JSON.stringify(g.content).slice(0, 300));
});

test('get_branded_split: an unreadable total leaves shares null with a warning, never a different denominator', async () => {
  const { gsc } = gscWith((site, b) => {
    if (hasBranded(b)) return { rows: [{ keys: ['BRANDED'], clicks: 80, impressions: 400, position: 2 }, { keys: ['NON_BRANDED'], clicks: 20, impressions: 600, position: 9 }], responseAggregationType: 'byProperty' };
    const e = new Error('backend'); e.code = 500; throw e;
  });
  const s = (await (await connect(gsc)).callTool({ name: 'get_branded_split', arguments: { siteUrl: 'https://x.com/' } })).structuredContent;
  assert.equal(s.split.branded.clickShare, null); assert.equal(s.changes.branded.clickSharePoints, null);
  assert.ok(s.warnings.some((w) => w.code === 'TOTALS_UNAVAILABLE'));
});

test('get_branded_split: an sc-domain subdomain falls back to its parent domain, skipping unclassified candidates', async () => {
  const sites = [{ siteUrl: 'sc-domain:example.com', permissionLevel: 'siteFullUser' }, { siteUrl: 'sc-domain:help.example.com', permissionLevel: 'siteFullUser' }, { siteUrl: 'sc-domain:c.help.example.com', permissionLevel: 'siteFullUser' }];
  const { gsc } = gscWith((site, b) => {
    if (!hasBranded(b)) return { rows: [{ clicks: 100, impressions: 1000, position: 5 }], responseAggregationType: b.aggregationType };
    return site === 'sc-domain:example.com' ? { rows: [{ keys: ['BRANDED'], clicks: 60, impressions: 500, position: 3 }, { keys: ['NON_BRANDED'], clicks: 40, impressions: 500, position: 7 }], responseAggregationType: 'byPage' } : { rows: [] };
  }, { sites });
  const s = (await (await connect(gsc)).callTool({ name: 'get_branded_split', arguments: { siteUrl: 'sc-domain:c.help.example.com' } })).structuredContent;
  assert.equal(s.status, 'ok'); assert.equal(s.source.siteUrl, 'sc-domain:example.com');
  assert.match(s.source.pageFilter, /c\\\.help\\\.example\\\.com/);
});

test('filter lists reach the drill-down and change-point tools', async () => {
  const { gsc, calls } = gscWith(() => ({ rows: [{ keys: ['2026-11-01'], clicks: 5, impressions: 50, position: 3 }], responseAggregationType: 'byPage' }));
  const c = await connect(gsc);
  for (const [name, extra] of [['get_page_performance', { pageUrl: 'https://x.com/a' }], ['get_query_performance', { query: 'shoes' }], ['detect_change_points', { days: 90 }]]) {
    calls.length = 0;
    await c.callTool({ name, arguments: { siteUrl: 'https://x.com/', countries: ['usa', 'can'], ...extra } });
    assert.ok(calls.some((x) => x.b.dimensionFilterGroups?.[0]?.filterLists?.[0]?.expressions?.length === 2), name);
  }
});
