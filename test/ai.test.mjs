// Generative AI scope (AI Overviews, AI Mode): added by Google December 9, 2026.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../lib/registry.mjs';
import { Gsc, validateRequest } from '../lib/gsc.mjs';
import { baseBody } from '../lib/contract.mjs';

const NOW = () => new Date('2026-12-10T20:00:00Z');
const PROBE = (b) => b.dimensions?.[0] === 'date' && b.dataState === 'all' && b.startDate === '2026-11-30';

function gscWith(handler) {
  const calls = [];
  const queryFn = async (siteUrl, b) => {
    calls.push(b);
    if (PROBE(b)) return { rows: [], metadata: { firstIncompleteDate: '2026-12-08' } };
    if (b.startRow > 0) return { rows: [] };
    return handler(b);
  };
  return { gsc: new Gsc({ queryFn, listSitesFn: async () => [], now: NOW, retryDelays: [] }), calls };
}
async function connect(gsc) {
  const server = buildServer(McpServer, gsc, { now: NOW });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}
const isAi = (b) => b.scope === 'generativeAi';
const W = { startDate: '2026-11-01', endDate: '2026-11-28', dataState: 'final' };

test('validateRequest: Google rules for scope generativeAi', () => {
  const ok = (x) => validateRequest({ ...W, type: 'web', scope: 'generativeAi', ...x });
  ok({}); ok({ dimensions: ['page'] }); ok({ dimensions: ['country', 'device'] }); ok({ dimensions: ['date'], type: 'discover' }); ok({ type: 'webMultimodal' });
  assert.throws(() => ok({ dimensions: ['query'] }), /cannot be grouped by query/);
  assert.throws(() => ok({ dimensions: ['searchAppearance'] }), /grouped by search appearance/);
  assert.throws(() => ok({ dimensions: ['brandedClassification'] }), /grouped by branded/);
  assert.throws(() => ok({ dimensionFilterGroups: [{ filters: [{ dimension: 'query', operator: 'contains', expression: 'a' }] }] }), /filtered by query/);
  for (const type of ['image', 'video', 'news', 'googleNews']) assert.throws(() => ok({ type }), /not available for searchType/);
  assert.throws(() => validateRequest({ ...W, scope: 'ai' }), /overall or generativeAi/);
  // overall scope keeps every existing request valid, and is never sent
  validateRequest({ ...W, type: 'image', dimensions: ['query'], scope: 'overall' });
  assert.equal('scope' in baseBody(W, 'web', { scope: 'overall' }), false);
  assert.equal(baseBody(W, 'web', { scope: 'generativeAi' }).scope, 'generativeAi');
  assert.equal('scope' in baseBody(W, 'web', {}), false);
});

test('get_ai_performance: AI vs overall totals, shares, derived non-AI, changes and page breakdown', async () => {
  const { gsc, calls } = gscWith((b) => {
    const prior = b.startDate < '2026-11-01';
    if (b.dimensions?.[0] === 'page') {
      return isAi(b)
        ? { rows: [{ keys: ['https://x.com/a'], clicks: 30, impressions: 1000, ctr: 0.03 }, { keys: ['https://x.com/b'], clicks: 60, impressions: 900, ctr: 0.0667 }], responseAggregationType: 'byPage' }
        : { rows: [{ keys: ['https://x.com/b'], clicks: 300, impressions: 3000, ctr: 0.1, position: 4 }, { keys: ['https://x.com/a'], clicks: 100, impressions: 5000, ctr: 0.02, position: 7 }], responseAggregationType: 'byPage' };
    }
    if (isAi(b)) return { rows: [{ clicks: prior ? 50 : 100, impressions: prior ? 1500 : 2000, ctr: 0.05 }], responseAggregationType: 'byProperty' };
    return { rows: [{ clicks: 1000, impressions: 10000, ctr: 0.1, position: 9 }], responseAggregationType: 'byProperty' };
  });
  const c = await connect(gsc);
  const r = (await c.callTool({ name: 'get_ai_performance', arguments: { siteUrl: 'sc-domain:x.com', ...W } })).structuredContent;
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.current.ai, { clicks: 100, impressions: 2000, ctrPercent: 5 });
  assert.equal(r.current.aiShare.clicks, 0.1); assert.equal(r.current.aiShare.impressions, 0.2);
  assert.deepEqual([r.current.nonAi.clicks, r.current.nonAi.impressions], [900, 8000]);
  assert.equal(r.changes.aiClicksPct, 100); assert.equal(r.changes.aiClicksSharePoints, 5);
  assert.equal(r.breakdown.rows[0].page, 'https://x.com/b'); assert.equal(r.breakdown.rows[0].aiClicksShare, 0.2);
  assert.equal(r.breakdown.rows[1].aiImpressionsShare, 0.2);
  assert.ok(calls.filter(isAi).length >= 3 && calls.filter(isAi).every((b) => !b.dimensions?.includes('query')));
  assert.ok(!r.warnings.some((w) => w.code === 'AI_DATA_START'));
});

test('get_ai_performance: pre-May-18 windows warn and suppress AI changes; image type and query filters refused', async () => {
  const { gsc } = gscWith((b) => ({ rows: [{ clicks: 10, impressions: 100, ctr: 0.1 }] }));
  const c = await connect(gsc);
  const r = (await c.callTool({ name: 'get_ai_performance', arguments: { siteUrl: 'sc-domain:x.com', startDate: '2026-05-01', endDate: '2026-06-30', breakdown: 'none' } })).structuredContent;
  assert.ok(r.warnings.some((w) => w.code === 'AI_WINDOW_CLAMPED'));
  assert.equal(r.window.startDate, '2026-05-18'); assert.equal(r.window.days, 44); assert.equal(r.requestedStartDate, '2026-05-01');
  assert.ok(r.warnings.some((w) => w.code === 'AI_DATA_START' && /comparison/.test(w.message)));
  assert.equal(r.changes.aiClicksPct, null); assert.equal(r.breakdown, null);
  // Entirely before the data start: not clamped, warned.
  const e = (await c.callTool({ name: 'get_ai_performance', arguments: { siteUrl: 'sc-domain:x.com', startDate: '2026-03-01', endDate: '2026-04-30', breakdown: 'none' } })).structuredContent;
  assert.equal(e.window.startDate, '2026-03-01'); assert.ok(e.warnings.some((w) => w.code === 'AI_DATA_START'));
  const bad = await c.callTool({ name: 'get_ai_performance', arguments: { siteUrl: 'sc-domain:x.com', searchType: 'image' } });
  assert.equal(bad.isError, true);
  const q = await c.callTool({ name: 'get_ai_performance', arguments: { siteUrl: 'sc-domain:x.com', filters: [{ dimension: 'query', expression: 'a' }] } });
  assert.equal(q.isError, true);
});

test('scope on existing tools: generativeAi is sent on rows and totals; query grouping refused before any call', async () => {
  const { gsc, calls } = gscWith((b) => ({ rows: b.dimensions ? [{ keys: ['https://x.com/a'], clicks: 5, impressions: 50, ctr: 0.1 }] : [{ clicks: 5, impressions: 50, ctr: 0.1 }], responseAggregationType: 'byPage' }));
  const c = await connect(gsc);
  const r = (await c.callTool({ name: 'query_top_pages', arguments: { siteUrl: 'sc-domain:x.com', scope: 'generativeAi', ...W } })).structuredContent;
  assert.equal(r.scope, 'generativeAi'); assert.ok(r.scopeNote);
  assert.ok(calls.filter((b) => !PROBE(b)).every(isAi));
  const s = (await c.callTool({ name: 'get_site_summary', arguments: { siteUrl: 'sc-domain:x.com', scope: 'generativeAi', ...W } })).structuredContent;
  assert.equal(s.scope, 'generativeAi');
  const n = calls.length;
  const q = await c.callTool({ name: 'query_search_analytics', arguments: { siteUrl: 'sc-domain:x.com', scope: 'generativeAi', dimensions: ['query'], ...W } });
  assert.equal(q.isError, true); assert.match(q.content[0].text, /grouped by query/);
  assert.equal(calls.length, n); // refused locally: nothing reached Google
  const o = (await c.callTool({ name: 'get_site_summary', arguments: { siteUrl: 'sc-domain:x.com', ...W } })).structuredContent;
  assert.equal(o.scope, 'overall');
});

test('get_ai_performance: date breakdown lists days with overall traffic but no AI row as zero', async () => {
  const { gsc } = gscWith((b) => {
    if (b.dimensions?.[0] === 'date') {
      return b.scope === 'generativeAi'
        ? { rows: [{ keys: ['2026-11-02'], clicks: 2, impressions: 20, ctr: 0.1 }] }
        : { rows: [{ keys: ['2026-11-01'], clicks: 10, impressions: 100, ctr: 0.1 }, { keys: ['2026-11-02'], clicks: 8, impressions: 80, ctr: 0.1 }] };
    }
    return { rows: [{ clicks: b.scope ? 2 : 18, impressions: b.scope ? 20 : 180, ctr: 0.1 }] };
  });
  const c = await connect(gsc);
  const r = (await c.callTool({ name: 'get_ai_performance', arguments: { siteUrl: 'sc-domain:x.com', startDate: '2026-11-01', endDate: '2026-11-02', breakdown: 'date' } })).structuredContent;
  assert.deepEqual(r.breakdown.rows.map((x) => [x.date, x.aiClicks, x.aiClicksShare]), [['2026-11-01', 0, 0], ['2026-11-02', 2, 0.25]]);
  assert.equal(r.breakdown.rows[0].noAiRow, true); assert.equal(r.breakdown.rows[0].aiCtrPercent, null);
  assert.equal(r.breakdown.zeroAiDays, 1);
});

test('find_ai_no_click_pages: zero-click AI pages with expected clicks at the page\'s own non-AI CTR', async () => {
  const P = (k) => `https://x.com/${k}`;
  const { gsc } = gscWith((b) => {
    if (b.dimensions?.[0] !== 'page') return { rows: [] };
    return isAi(b)
      ? { rows: [
        { keys: [P('a')], clicks: 0, impressions: 100, ctr: 0 }, // overall 50 of 600: non-AI 10% -> 10 expected, unusual
        { keys: [P('b')], clicks: 0, impressions: 12, ctr: 0 }, // non-AI 1% -> 0.12 expected, chance
        { keys: [P('c')], clicks: 3, impressions: 40, ctr: 0.075 }, // has AI clicks: excluded
        { keys: [P('d')], clicks: 0, impressions: 4, ctr: 0 }, // below minAiImpressions
      ] }
      : { rows: [
        { keys: [P('a')], clicks: 50, impressions: 600, ctr: 0.083 }, { keys: [P('c')], clicks: 20, impressions: 400, ctr: 0.05 },
        { keys: [P('b')], clicks: 2, impressions: 212, ctr: 0.01 }, { keys: [P('d')], clicks: 1, impressions: 20, ctr: 0.05 },
      ] };
  });
  const c = await connect(gsc);
  const r = (await c.callTool({ name: 'find_ai_no_click_pages', arguments: { siteUrl: 'sc-domain:x.com', ...W } })).structuredContent;
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.pages.map((p) => [p.page, p.expectedAiClicksAtNonAiCtr, p.zeroIsUnusual]), [[P('a'), 10, true], [P('b'), 0.12, false]]);
  assert.equal(r.pages[0].nonAiCtrPercent, 10); assert.equal(r.pages[0].nonAiClicks, 50);
  assert.deepEqual([r.counts.pagesWithAiImpressions, r.counts.noClickPages, r.counts.unusual, r.counts.belowMinImpressions], [4, 2, 1, 1]);
  assert.equal(r.counts.aiImpressionsOnNoClickPages, 112);
  const e = (await c.callTool({ name: 'find_ai_no_click_pages', arguments: { siteUrl: 'sc-domain:x.com', ...W, minAiImpressions: 500 } })).structuredContent;
  assert.equal(e.status, 'empty'); assert.match(e.emptyBecause, /at least 500 AI impressions got at least one AI click/);
  const img = await c.callTool({ name: 'find_ai_no_click_pages', arguments: { siteUrl: 'sc-domain:x.com', searchType: 'image' } });
  assert.equal(img.isError, true);
});

test('platform properties: list_sites tags them; website-only tools refuse before any call; reports skip those sections', async () => {
  const YT = 'sc-creator-profile:youtube.com/channel/abc';
  const calls = [];
  const queryFn = async (siteUrl, b) => { calls.push(b); if (PROBE(b)) return { rows: [], metadata: { firstIncompleteDate: '2026-12-08' } }; return { rows: [] }; };
  const sitemapCalls = [];
  const gsc = new Gsc({ queryFn, now: NOW, retryDelays: [],
    listSitesFn: async () => [{ siteUrl: YT, permissionLevel: 'siteOwner', platformProperty: { platform: 'youtube', handle: 'someone' } }, { siteUrl: 'sc-domain:x.com', permissionLevel: 'siteOwner' }],
    api: { listSitemaps: async () => { sitemapCalls.push(1); return []; }, inspect: async () => { throw new Error('should not inspect'); } } });
  gsc.store = null;
  const c = await connect(gsc);
  const L = (await c.callTool({ name: 'list_sites', arguments: {} })).structuredContent;
  const y = L.sites.find((s) => s.siteUrl === YT);
  assert.deepEqual([y.propertyType, y.platform, y.handle], ['platform', 'youtube', 'someone']);
  assert.equal(L.sites.find((s) => s.siteUrl === 'sc-domain:x.com').propertyType, 'domain');
  assert.match(L.platformNote, /Google Search, Discover and News performance only/);
  for (const [name, args] of [['list_sitemaps', {}], ['inspect_url', { url: 'https://www.youtube.com/@someone' }], ['get_core_web_vitals', {}], ['compare_search_engines', {}], ['submit_urls', { urls: ['https://www.youtube.com/@someone'] }]]) {
    const r = await c.callTool({ name, arguments: { siteUrl: YT, ...args } });
    assert.equal(r.isError, true, name); assert.match(r.content[0].text, /is a platform property/, name);
  }
  assert.equal(sitemapCalls.length, 0);
  const s = (await c.callTool({ name: 'get_site_summary', arguments: { siteUrl: YT, ...W } })).structuredContent;
  assert.equal(s.status, 'empty');
  const d = (await c.callTool({ name: 'diagnose_traffic_drop', arguments: { siteUrl: YT, ...W } })).structuredContent;
  assert.ok(!d.sectionErrors.some((e) => ['sitemaps', 'indexCheck', 'crawlStats'].includes(e.section)), JSON.stringify(d.sectionErrors));
  assert.ok(d.methodLimits.some((m) => /platform property/.test(m)));
  const w = (await c.callTool({ name: 'weekly_report', arguments: { siteUrl: YT } })).structuredContent;
  assert.ok(!w.sectionErrors.some((e) => e.section === 'sitemaps'));
  assert.equal(sitemapCalls.length, 0);
});
