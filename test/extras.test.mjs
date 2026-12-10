// Lost queries, multi-site overview, one-shot reports, Google vs Bing, Core Web Vitals, Bing crawl
// issues and URL info, GA4 realtime.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gsc } from '../lib/gsc.mjs';
import { findLostQueries } from '../lib/analyses.mjs';
import { multiSiteOverview, diagnoseTrafficDrop, weeklyReport } from '../lib/reports.mjs';
import { compareSearchEngines, bingSiteFor } from '../lib/engines.mjs';
import { getCoreWebVitals, readRecord, cruxTransport, mapCruxError } from '../lib/cwv.mjs';
import { bingCrawlIssues, bingUrlInfo, decodeCrawlIssues } from '../lib/bing.mjs';
import { ga4Realtime } from '../lib/ga4.mjs';
import { LocalStore } from '../lib/storage.mjs';
import { STORAGE_SCHEMA } from '../lib/history.mjs';
import { crawlFindings } from '../lib/reports.mjs';

const NOW = () => new Date('2026-12-04T20:00:00Z');
const SITE = 'https://www.example.com/';
const bdate = (iso) => `/Date(${Date.parse(`${iso}T12:00:00Z`)}-0800)/`;
const isCurrent = (b) => b.startDate >= '2026-11-05'; // default window 2026-11-05..2026-12-02

// Current period: "shoes" up, "boots" ranks with no clicks, "socks" gone. Pages: /a fell hard.
const ROWS = {
  query: { cur: [['shoes', 120, 2000, 3], ['boots', 0, 300, 14], ['hats', 2, 40, 9]], prev: [['shoes', 100, 1900, 3.5], ['boots', 30, 500, 6], ['socks', 12, 200, 8], ['gloves', 1, 30, 20]] },
  page: { cur: [[`${SITE}a`, 20, 900, 9], [`${SITE}b`, 100, 1500, 3]], prev: [[`${SITE}a`, 90, 1200, 4], [`${SITE}b`, 95, 1400, 3]] },
};

function make({ sites = [{ siteUrl: SITE, permissionLevel: 'siteOwner' }], api = {}, inspect } = {}) {
  const calls = { inspect: [], bing: [], crux: [] };
  const queryFn = async (site, b) => {
    const dims = b.dimensions || [];
    if (site === 'https://broken.example/') throw Object.assign(new Error('Backend Error'), { code: 500 });
    if (dims[0] === 'date' && b.dataState === 'all' && dims.length === 1 && b.startDate === '2026-11-24') return { rows: [], metadata: { firstIncompleteDate: '2026-12-03' } };
    if (!dims.length) return { rows: [isCurrent(b) ? { clicks: 150, impressions: 3000, ctr: 0.05, position: 6 } : { clicks: 200, impressions: 3200, ctr: 0.0625, position: 5 }], responseAggregationType: b.aggregationType || 'byProperty' };
    if (dims.length === 1 && (dims[0] === 'query' || dims[0] === 'page')) {
      if (b.startRow > 0) return { rows: [] };
      const set = ROWS[dims[0]][isCurrent(b) ? 'cur' : 'prev'];
      return { rows: set.map(([k, clicks, impressions, position]) => ({ keys: [k], clicks, impressions, position })).sort((x, y) => y.clicks - x.clicks).slice(0, b.rowLimit ?? Infinity), responseAggregationType: dims[0] === 'page' ? 'byPage' : 'byProperty' };
    }
    if (dims[0] === 'date') {
      const rows = [];
      for (let d = new Date(`${b.startDate}T00:00:00Z`); d.toISOString().slice(0, 10) <= b.endDate; d.setUTCDate(d.getUTCDate() + 1)) {
        const iso = d.toISOString().slice(0, 10); rows.push({ keys: [iso], clicks: iso < '2026-11-01' ? 60 : 20, impressions: 600, position: 6 });
      }
      return { rows };
    }
    return { rows: [] };
  };
  const gsc = new Gsc({
    queryFn, listSitesFn: async () => sites, now: NOW, retryDelays: [0, 0],
    api: {
      listSitemaps: async () => [{ path: `${SITE}sitemap.xml`, lastDownloaded: '2026-12-01T00:00:00Z', errors: '2', warnings: '0', contents: [{ type: 'web', submitted: '10' }] }],
      inspect: inspect || (async (s, url) => { calls.inspect.push(url); return { indexStatusResult: url.endsWith('/a') ? { verdict: 'NEUTRAL', coverageState: 'Crawled - currently not indexed', pageFetchState: 'SUCCESSFUL' } : { verdict: 'PASS', coverageState: 'Submitted and indexed', pageFetchState: 'SUCCESSFUL' } }; }),
      bing: async (method, opts) => {
        calls.bing.push({ method, opts });
        if (method === 'GetRankAndTrafficStats') { const out = []; for (let i = 1; i <= 70; i++) { const d = new Date(Date.parse('2026-12-04T00:00:00Z') - i * 86400000).toISOString().slice(0, 10); out.push({ Date: bdate(d), Clicks: 5, Impressions: 100 }); } return out; }
        if (method === 'GetPageStats') return ['2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30'].flatMap((d) => [{ Date: bdate(d), Query: 'https://example.com/a/', Clicks: 10, Impressions: 100, AvgImpressionPosition: 2 }, { Date: bdate(d), Query: 'https://www.example.com/bingonly', Clicks: 3, Impressions: 30, AvgImpressionPosition: 5 }]);
        if (method === 'GetQueryStats') return [{ Date: bdate('2026-11-23'), Query: 'Shoes ', Clicks: 8, Impressions: 90, AvgImpressionPosition: 2 }];
        if (method === 'GetCrawlIssues') return [{ Url: `${SITE}r`, HttpCode: 301, Issues: 1, InLinks: 50 }, { Url: `${SITE}gone`, HttpCode: 404, Issues: 4, InLinks: 2 }, { Url: `${SITE}bad`, HttpCode: 200, Issues: 32, InLinks: 1 }, { Url: `${SITE}err`, HttpCode: 500, Issues: 8 | 256, InLinks: 7 }];
        if (method === 'GetUrlInfo') return opts.query.url.endsWith('/new') ? { Url: opts.query.url, HttpStatus: 0, DiscoveryDate: '/Date(-62135568000000)/', LastCrawledDate: '/Date(-62135568000000)/' } : { Url: opts.query.url, HttpStatus: 200, LastCrawledDate: bdate('2026-11-30'), DiscoveryDate: bdate('2025-01-02'), DocumentSize: 5120, AnchorCount: 4, IsPage: true, TotalChildUrlCount: 0 };
        throw new Error(`unexpected ${method}`);
      },
      crux: async (body) => {
        calls.crux.push(body);
        if (body.url?.endsWith('/b')) return null;
        const m = (p75, d0) => ({ histogram: [{ start: 0, end: 1, density: d0 }], percentiles: { p75 } });
        return { record: { key: body, metrics: { largest_contentful_paint: m(body.url ? 4500 : 2000, 0.5), interaction_to_next_paint: m(120, 0.9), cumulative_layout_shift: m('0.02', 0.97) }, collectionPeriod: { firstDate: { year: 2026, month: 11, day: 3 }, lastDate: { year: 2026, month: 11, day: 30 } } } };
      },
      ...api,
    },
  });
  gsc.writeRules = { enabled: false, sites: [], logPath: join(mkdtempSync(join(tmpdir(), 'gsc-x-')), 'w.jsonl') };
  return { gsc, calls };
}

test('find_lost_queries separates observed drops to zero from keys missing in the current rows', async () => {
  const { gsc } = make();
  const r = await findLostQueries(gsc, { siteUrl: SITE }, { now: NOW });
  assert.deepEqual(r.clicksToZero.map((x) => x.query), ['boots']);
  assert.equal(r.clicksToZero[0].evidence, 'ranks_without_clicks');
  assert.equal(r.clicksToZero[0].positionDelta, 8);
  assert.deepEqual(r.notObserved.map((x) => x.query), ['socks'], 'gloves had 1 click, under minClicks 3');
  assert.equal(r.comparisonClicksOnLostKeys, 42);
  assert.match(r.absenceMeaning, /not in the current rows/);
});

test('find_lost_queries leaves keys past a cut current read out of the lost counts', async () => {
  const { gsc } = make();
  // Budget 2: current reads shoes (120) and hats (2), so the floor is 2 clicks; boots is past the cut.
  const r = await findLostQueries(gsc, { siteUrl: SITE, scanBudget: 2 }, { now: NOW });
  assert.equal(r.fetch.current.stopReason, 'scan_budget');
  assert.equal(r.fetch.current.clickFloor, 2);
  assert.deepEqual(r.notObserved, []);
  assert.deepEqual(r.clicksToZero, []);
  assert.equal(r.counts.unreadPastScanBudget, 1);
  assert.equal(r.comparisonClicksOnLostKeys, 0);
  assert.match(r.emptyBecause, /1 with at least 3 comparison clicks were past the scan budget/);
  assert.ok(r.warnings.some((w) => w.code === 'CURRENT_READ_CUT' && /1 comparison queries \(30 comparison clicks\)/.test(w.message)), JSON.stringify(r.warnings));
});

test('compare_search_engines: a Bing site with no data reports null, never a 0% Bing share', async () => {
  const { gsc } = make({ api: { bing: async () => [] } });
  const r = await compareSearchEngines(gsc, { siteUrl: SITE, bingSiteUrl: 'https://www.example.com/' }, { now: NOW });
  assert.equal(r.totals.bingShareOfClicks, null);
  assert.equal(r.totals.bing.clicks, null);
  assert.equal(r.totals.bing.noData, true);
  assert.ok(r.warnings.some((w) => w.code === 'BING_NO_DATA'), JSON.stringify(r.warnings.map((w) => w.code)));
});

test('find_lost_queries works on pages and honors minClicks', async () => {
  const { gsc } = make();
  const r = await findLostQueries(gsc, { siteUrl: SITE, dimension: 'page', minClicks: 1 }, { now: NOW });
  assert.equal(r.status, 'empty');
  assert.ok(r.emptyBecause);
});

test('multi_site_overview: one row per readable site, errors kept per site, never a failed call', async () => {
  const { gsc } = make({ sites: [{ siteUrl: SITE, permissionLevel: 'siteOwner' }, { siteUrl: 'https://broken.example/', permissionLevel: 'siteFullUser' }, { siteUrl: 'https://nope.example/', permissionLevel: 'siteUnverifiedUser' }] });
  const r = await multiSiteOverview(gsc, {}, { now: NOW });
  assert.equal(r.status, 'partial');
  assert.equal(r.sites.length, 1);
  assert.equal(r.sites[0].totals.clicks, 150);
  assert.equal(r.sites[0].changes.clicksPct, -25);
  assert.equal(r.errors[0].siteUrl, 'https://broken.example/');
  assert.equal(r.counts.readable, 2, 'unverified excluded');
  assert.match(r.methodLimits[0], /do not add rows up/);
});

test('multi_site_overview: sites filter reports names it cannot read', async () => {
  const { gsc } = make();
  const r = await multiSiteOverview(gsc, { sites: [SITE, 'https://other.example/'] }, { now: NOW });
  assert.equal(r.sites.length, 1);
  assert.ok(r.warnings.some((w) => w.code === 'SITES_NOT_FOUND'));
});

test('diagnose_traffic_drop: findings cite their sections and inspect the biggest losers', async () => {
  const { gsc, calls } = make();
  const r = await diagnoseTrafficDrop(gsc, { siteUrl: SITE }, { now: NOW });
  assert.equal(r.status, 'ok', JSON.stringify(r.sectionErrors));
  const src = r.findings.map((f) => f.source);
  for (const s of ['summary', 'pageChanges', 'lostQueries', 'indexCheck', 'sitemaps']) assert.ok(src.includes(s), `missing ${s}: ${src}`);
  assert.match(r.findings.find((f) => f.source === 'summary').text, /Clicks -25%/);
  assert.match(r.findings.find((f) => f.source === 'indexCheck').text, /Not indexed now: https:\/\/www\.example\.com\/a/);
  assert.deepEqual(calls.inspect, [`${SITE}a`]);
  assert.ok(r.findings.some((f) => f.source === 'changePoints' && /stepped down/.test(f.text)));
  for (const w of r.warnings) assert.deepEqual(Object.keys(w).sort(), ['code', 'message']);
});

test('diagnose_traffic_drop: a failing section becomes partial, not a failed report', async () => {
  const { gsc } = make({ inspect: async () => { throw Object.assign(new Error('Quota exceeded'), { code: 429 }); } });
  const r = await diagnoseTrafficDrop(gsc, { siteUrl: SITE }, { now: NOW });
  assert.ok(['ok', 'partial'].includes(r.status));
  assert.ok(r.findings.length >= 3);
});

// A crawl stats snapshot as import_crawl_stats writes it.
async function seedCrawl(gsc, { from = '2026-09-05', days = 90, step = '2026-10-30', before = [1000, 200], after = [300, 900], fiveXX = 0.03 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gsc-crawl-'));
  gsc.store = new LocalStore(dir);
  const daily = Array.from({ length: days }, (_, i) => {
    const date = new Date(Date.parse(`${from}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10);
    const [requests, avgResponseMs] = date < step ? before : after;
    return { date, requests, downloadBytes: requests * 1000, avgResponseMs };
  });
  const exportDate = daily.at(-1).date;
  const snap = { storageSchema: STORAGE_SCHEMA, kind: 'crawl-stats', siteUrl: SITE, label: 'www.example.com', exportDate, sourceSha256: 'abc', importedAt: '2026-12-04T00:00:00Z', daily,
    hosts: [{ host: 'www.example.com', status: 'No problems' }], response: [{ name: 'OK (200)', share: 1 - fiveXX }, { name: 'Server error (5XX)', share: fiveXX }], fileType: [], purpose: [], googlebotType: [] };
  await gsc.store.create(SITE, 'crawl-stats', `www.example.com~${exportDate}~abc~1.json`, Buffer.from(JSON.stringify(snap)));
}

test('diagnose_traffic_drop: no crawl stats imported is stated, never read as no crawl problem', async () => {
  const { gsc } = make();
  gsc.store = null; // storage off
  const r = await diagnoseTrafficDrop(gsc, { siteUrl: SITE }, { now: NOW });
  assert.equal(r.crawlStatsChecked, false);
  assert.equal(r.sections.crawlStats, null);
  assert.ok(!r.findings.some((f) => f.source === 'crawlStats'));
  assert.ok(r.methodLimits.some((m) => /not checked: Google has no API for the Crawl Stats report, and storage is off/.test(m)));

  const { gsc: g2 } = make();
  g2.store = new LocalStore(mkdtempSync(join(tmpdir(), 'gsc-empty-'))); // storage on, nothing imported
  const e = await diagnoseTrafficDrop(g2, { siteUrl: SITE }, { now: NOW });
  assert.equal(e.crawlStatsChecked, false);
  assert.deepEqual(e.sectionErrors, []);
  assert.ok(e.methodLimits.some((m) => /no Crawl Stats export has been imported/.test(m)));
});

test('diagnose_traffic_drop: imported crawl stats line up with the clicks step', async () => {
  const { gsc } = make();
  await seedCrawl(gsc);
  const r = await diagnoseTrafficDrop(gsc, { siteUrl: SITE }, { now: NOW });
  assert.equal(r.crawlStatsChecked, true, JSON.stringify(r.sectionErrors));
  const crawl = r.findings.filter((f) => f.source === 'crawlStats').map((f) => f.text);
  assert.ok(crawl.some((t) => /crawl requests fell around 2026-10-30 \(about 1000 to 300 a day\), within 7 days of the 2026-11-01 clicks step/.test(t)), crawl.join('\n'));
  assert.ok(crawl.some((t) => /Average response time rose around 2026-10-30 .*within 7 days/.test(t)), crawl.join('\n'));
  assert.ok(crawl.some((t) => /3\.0% of crawl requests got a 5xx response/.test(t)));
  assert.equal(r.sections.crawlStats.label, 'www.example.com');
  assert.ok(!r.methodLimits.some((m) => /not checked/.test(m)));
});

test('crawlFindings: flat crawl, crawl that misses the step, and stale imports', () => {
  const crawl = (over) => ({ status: 'ok', daily: [{}], window: { startDate: '2026-09-01', endDate: '2026-11-30' }, shifts: { requests: [], avgResponseMs: [] }, flags: [], ...over });
  const step = [{ date: '2026-11-01' }];
  const win = { startDate: '2026-11-05', endDate: '2026-12-02' };
  assert.match(crawlFindings(crawl(), step, win)[0].text, /did not shift within 7 days of the 2026-11-01 clicks step/);
  assert.match(crawlFindings(crawl({ window: { startDate: '2026-10-28', endDate: '2026-11-30' } }), step, win)[0].text, /not the 7 days either side/);
  assert.match(crawlFindings(crawl({ window: { startDate: '2026-07-01', endDate: '2026-10-01' } }), step, win)[0].text, /end on 2026-10-01, before this window/);
  const unmatched = crawlFindings(crawl({ shifts: { requests: [{ date: '2026-11-20', beforeMean: 900, afterMean: 400 }], avgResponseMs: [] } }), [], win);
  assert.match(unmatched[0].text, /fell around 2026-11-20 .* with no matching step in clicks/);
  assert.deepEqual(crawlFindings({ status: 'empty' }, step, win), []);
  assert.deepEqual(crawlFindings(null, step, win), []);
});

test('weekly_report: Google sections plus optional Bing; highlights name their source', async () => {
  const { gsc } = make();
  const r = await weeklyReport(gsc, { siteUrl: SITE, bingSiteUrl: SITE }, { now: NOW });
  assert.equal(r.days, 7);
  const src = r.highlights.map((h) => h.source);
  assert.ok(src.includes('summary'));
  assert.ok(src.includes('bing'));
  assert.ok(src.includes('sitemaps'));
  assert.equal(r.sections.ga4, null, 'no propertyId, no GA4 section');
  assert.match(r.highlights.find((h) => h.source === 'bing').text, /all verticals/);
});

test('compare_search_engines: shared window, joined pages, both/googleOnly/bingOnly, labeled differences', async () => {
  const { gsc } = make();
  const r = await compareSearchEngines(gsc, { siteUrl: SITE }, { now: NOW });
  assert.equal(r.window.endDate, '2026-12-02', 'earlier of Google settled (12-02) and Bing latest day');
  assert.equal(r.bingSiteUrl, SITE);
  const both = r.both.map((x) => x.page);
  assert.ok(both.includes(`${SITE}a`), 'joined across www and trailing slash');
  assert.equal(r.both.find((x) => x.page === `${SITE}a`).bing.clicks, 40);
  assert.deepEqual(r.googleOnly.map((x) => x.page), [`${SITE}b`]);
  assert.deepEqual(r.bingOnly.map((x) => x.page), ['https://www.example.com/bingonly']);
  assert.equal(r.totals.google.clicks, 150);
  assert.equal(r.totals.bing.clicks, 140);
  assert.ok(r.warnings.some((w) => w.code === 'ENGINES_COUNT_DIFFERENTLY'));
});

test('compare_search_engines: queries join case-insensitively; sc-domain maps to https://domain/', async () => {
  assert.equal(bingSiteFor('sc-domain:example.com'), 'https://example.com/');
  assert.equal(bingSiteFor(SITE), SITE);
  const { gsc } = make();
  const r = await compareSearchEngines(gsc, { siteUrl: SITE, dimension: 'query' }, { now: NOW });
  assert.equal(r.both[0].query, 'shoes');
  assert.equal(r.both[0].bing.clicks, 8);
});

test('CrUX readRecord: p75 ratings and pass/fail against the published thresholds', () => {
  const m = (p75) => ({ percentiles: { p75 }, histogram: [{ density: 0.8 }] });
  const rec = (lcp, inp, cls) => ({ record: { metrics: { largest_contentful_paint: m(lcp), interaction_to_next_paint: m(inp), cumulative_layout_shift: m(cls) } } });
  assert.equal(readRecord(rec(2500, 200, '0.1')).assessment, 'passed', 'thresholds are inclusive');
  const f = readRecord(rec(2501, 200, '0.1'));
  assert.equal(f.assessment, 'failed');
  assert.equal(f.metrics.LCP.rating, 'needs_improvement');
  assert.equal(readRecord(rec(4001, 501, '0.26')).metrics.CLS.rating, 'poor');
  assert.equal(readRecord({ record: { metrics: { largest_contentful_paint: m(1000) } } }).assessment, 'insufficient_data');
  assert.equal(readRecord(null), null);
});

test('get_core_web_vitals: top pages by clicks, failing first, no-data pages flagged, origin included', async () => {
  const { gsc, calls } = make();
  const r = await getCoreWebVitals(gsc, { siteUrl: SITE }, { now: NOW });
  assert.equal(r.pages[0].assessment, 'failed');
  assert.equal(r.pages[0].metrics.LCP.p75, 4500);
  assert.equal(r.pages.find((p) => p.url.endsWith('/b')).assessment, 'no_data');
  assert.equal(r.origin.assessment, 'passed');
  assert.equal(r.origin.origin, 'https://www.example.com');
  assert.ok(r.warnings.some((w) => w.code === 'CRUX_NO_URL_DATA'));
  assert.ok(calls.crux.every((b) => b.formFactor === 'PHONE'));
  assert.equal(r.clicksOnFailingPages, 20);
});

test('get_core_web_vitals refuses URLs outside the property and says how to connect when no key', async () => {
  const { gsc } = make();
  await assert.rejects(() => getCoreWebVitals(gsc, { siteUrl: SITE, urls: ['https://evil.example/x'] }, { now: NOW }));
  const bare = new Gsc({ queryFn: async () => ({}), listSitesFn: async () => [], now: NOW, api: {} });
  const saved = process.env.BURNS_GSC_CRUX_API_KEY; delete process.env.BURNS_GSC_CRUX_API_KEY;
  try { await assert.rejects(() => getCoreWebVitals(bare, { siteUrl: SITE }, { now: NOW }), (e) => e.reason === 'crux_not_configured' && /Chrome UX Report API/.test(e.nextStep)); }
  finally { if (saved !== undefined) process.env.BURNS_GSC_CRUX_API_KEY = saved; }
});

test('CrUX transport: 404 is no data, errors never include the key', async () => {
  const KEY = 'AIzaSECRET';
  const nf = cruxTransport(KEY, async () => new Response(JSON.stringify({ error: { code: 404, status: 'NOT_FOUND', message: 'chrome ux report data not found' } }), { status: 404 }));
  assert.equal(await nf({ url: 'https://x.com/' }), null);
  const bad = cruxTransport(KEY, async () => new Response(JSON.stringify({ error: { code: 400, message: `API key not valid. key=${KEY}` } }), { status: 400 }));
  await assert.rejects(() => bad({ url: 'https://x.com/' }), (e) => e.reason === 'credentials_invalid' && !JSON.stringify([e.message, e.why, e.nextStep]).includes(KEY));
  assert.equal(mapCruxError(403, { error: { message: 'Chrome UX Report API has not been used in project 1' } }).reason, 'api_not_enabled');
  assert.equal(mapCruxError(429, {}).code, 'rate_limited');
  let sent;
  const ok = cruxTransport(KEY, async (url, init) => { sent = { url, init }; return new Response('{"record":{}}', { status: 200 }); });
  await ok({ origin: 'https://x.com' });
  assert.equal(sent.init.method, 'POST');
  assert.match(sent.url, /records:queryRecord\?key=AIzaSECRET$/);
});

test('bing_crawl_issues decodes flags, sorts worst first, counts per issue, filters', async () => {
  assert.deepEqual(decodeCrawlIssues(0), []);
  const { gsc } = make();
  const r = await bingCrawlIssues(gsc, { siteUrl: SITE });
  assert.deepEqual(r.urls.map((u) => u.url.replace(SITE, '')), ['bad', 'err', 'gone', 'r']);
  assert.deepEqual(r.urls[1].issues, ['Code5xx', 'TimeOutErrors']);
  assert.equal(r.counts.Code4xx, 1);
  const only = await bingCrawlIssues(gsc, { siteUrl: SITE, issue: 'Code301' });
  assert.deepEqual(only.urls.map((u) => u.httpCode), [301]);
});

test('bing_url_info: crawl record with ISO dates; no record is empty, not an error', async () => {
  const { gsc } = make();
  const r = await bingUrlInfo(gsc, { siteUrl: SITE, url: `${SITE}a` });
  assert.equal(r.info.httpStatus, 200);
  assert.match(r.info.lastCrawled, /^2026-11-30T/);
  const n = await bingUrlInfo(gsc, { siteUrl: SITE, url: `${SITE}new` });
  assert.equal(n.status, 'empty');
  assert.equal(n.info.lastCrawled, null);
  await assert.rejects(() => bingUrlInfo(gsc, { siteUrl: SITE, url: 'https://evil.example/' }));
});

test('ga4_realtime: active users total, rows by dimension, minute range sent', async () => {
  let body;
  const gsc = new Gsc({ queryFn: async () => ({}), listSitesFn: async () => [], now: NOW, api: { ga4RunRealtimeReport: async (p, b) => { body = b; return { dimensionHeaders: [{ name: 'country' }], metricHeaders: [{ name: 'activeUsers' }], rows: [{ dimensionValues: [{ value: 'US' }], metricValues: [{ value: '7' }] }, { dimensionValues: [{ value: 'CA' }], metricValues: [{ value: '2' }] }], totals: [{ metricValues: [{ value: '9' }] }] }; } } });
  const r = await ga4Realtime(gsc, { propertyId: '123', dimension: 'country' });
  assert.equal(r.activeUsers, 9);
  assert.equal(r.rows[0].country, 'US');
  assert.deepEqual(body.minuteRanges, [{ startMinutesAgo: 29, endMinutesAgo: 0 }]);
  await assert.rejects(() => ga4Realtime(gsc, { propertyId: '123', minutes: 90 }), /minutes/);
});

test('compare_search_engines adds up URL variants (http/https, www/bare) instead of overwriting', async () => {
  const { gsc } = make();
  const saved = ROWS.page.cur;
  ROWS.page.cur = [[`${SITE}a`, 20, 900, 9], ['http://example.com/a', 5, 100, 4], [`${SITE}b`, 100, 1500, 3]];
  try {
    const r = await compareSearchEngines(gsc, { siteUrl: SITE }, { now: NOW });
    const a = r.both.find((x) => /\/a$/.test(x.page));
    assert.equal(a.google.clicks, 25);
    assert.equal(a.google.urlVariants, 2);
    assert.equal(a.google.position, 8.5, 'impression-weighted');
  } finally { ROWS.page.cur = saved; }
});

test('diagnose_traffic_drop: AI share and AI impressions on the pages that lost clicks', async () => {
  const { gsc } = make();
  // Wrap the fake: generative AI reads get their own numbers. /a lost clicks while its AI impressions rose.
  const orig = gsc.queryFn;
  const wrap = async (site, b) => {
    if (b.scope !== 'generativeAi') return orig(site, b);
    const cur = isCurrent(b);
    if (!b.dimensions?.length) return { rows: [cur ? { clicks: 15, impressions: 1500, ctr: 0.01 } : { clicks: 20, impressions: 800, ctr: 0.025 }] };
    if (b.dimensions[0] === 'page') return { rows: cur ? [{ keys: [`${SITE}a`], clicks: 2, impressions: 600, ctr: 0.003 }] : [{ keys: [`${SITE}a`], clicks: 5, impressions: 100, ctr: 0.05 }] };
    return { rows: [] };
  };
  gsc.queryFn = wrap;
  const r = await diagnoseTrafficDrop(gsc, { siteUrl: SITE }, { now: NOW });
  assert.equal(r.aiOverviewsChecked, true, JSON.stringify(r.sectionErrors));
  const t = r.findings.filter((f) => f.source === 'aiOverviews' || f.source === 'aiPages').map((f) => f.text);
  assert.ok(t.some((x) => /AI share of impressions 50%, was 25%/.test(x)), t.join('\n'));
  assert.ok(t.some((x) => /More of the impressions now come from AI features \(up 25 points\)/.test(x)), t.join('\n'));
  assert.ok(t.some((x) => /Pages that lost clicks while their AI impressions rose: https:\/\/www\.example\.com\/a \(clicks 90 to 20, AI impressions 100 to 600\)/.test(x)), t.join('\n'));
  assert.equal(r.sections.aiPages.rows[0].aiImpressions.current, 600);
});

test('diagnose_traffic_drop: AI not checked for image search, and says so', async () => {
  const { gsc } = make();
  const r = await diagnoseTrafficDrop(gsc, { siteUrl: SITE, searchType: 'image' }, { now: NOW });
  assert.equal(r.aiOverviewsChecked, false);
  assert.ok(r.methodLimits.some((m) => /AI Overviews and AI Mode were not checked: Google reports generative AI data for web, webMultimodal and discover only/.test(m)));
});

test('aiFindings: no AI data, comparison before the data start, a small share move', async () => {
  const { aiFindings } = await import('../lib/reports.mjs');
  const base = { window: { startDate: '2026-11-05', endDate: '2026-12-02' }, comparison: { startDate: '2026-10-08', endDate: '2026-11-04' } };
  const t = (ai, ch) => aiFindings({ ...base, ...ai }, null, ch).map((f) => f.text);
  assert.match(t({ current: { ai: { clicks: 0, impressions: 0 } }, comparisonPeriod: { ai: { clicks: 0, impressions: 0 } } })[0], /No AI Overview or AI Mode impressions in either window/);
  assert.match(t({ comparison: { startDate: '2026-04-01', endDate: '2026-04-28' }, current: { ai: { clicks: 1, impressions: 10 }, aiShare: { impressions: 0.1 } }, comparisonPeriod: { ai: { clicks: 0, impressions: 0 } }, changes: {} })[0], /starts before 2026-05-18, so the change is not known/);
  const small = t({ current: { ai: { clicks: 10, impressions: 100, ctrPercent: 10 }, aiShare: { impressions: 0.21 }, nonAi: { clicks: 90, ctrPercent: 9 } }, comparisonPeriod: { ai: { clicks: 10, impressions: 100 }, aiShare: { impressions: 0.2 }, nonAi: { clicks: 100 } }, changes: { basis: 'totals', aiClicksPct: 0 } }, { clicksPct: -10 });
  assert.match(small[0], /Clicks outside AI features -10%/);
  assert.match(small[1], /moved \+1 points, so a shift to AI answers does not explain the overall drop/);
});
