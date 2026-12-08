// Bing Webmaster Tools: dates, weekly rows, the all-verticals caveat, errors that never leak the key,
// and the submit write rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gsc } from '../lib/gsc.mjs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../lib/registry.mjs';
import { lazyGsc } from '../lib/signin.mjs';
import { bingDate, bingWindow, bingKey, bingTransport, mapBingError, bingListSites, bingGetSiteSummary, bingTopQueries, bingSubmitUrls } from '../lib/bing.mjs';

const NOW = () => new Date('2026-12-04T20:00:00Z');
const SITE = 'https://www.example.com/';
const bdate = (iso) => `/Date(${Date.parse(`${iso}T12:00:00Z`)}-0800)/`;
const isoMinus = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) - n * 86400000).toISOString().slice(0, 10);

function make({ handlers = {}, writes = true, sites = [{ Url: SITE, IsVerified: true }], quota = { DailyQuota: 10, MonthlyQuota: 100 } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gsc-bing-'));
  const calls = [];
  const daily = []; for (let i = 1; i <= 70; i++) daily.push({ Date: bdate(isoMinus('2026-12-04', i)), Clicks: 10, Impressions: 100 });
  const base = {
    GetUserSites: () => sites,
    GetRankAndTrafficStats: () => daily,
    GetQueryStats: () => ['2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30', '2026-10-01'].flatMap((d) => [
      { Date: bdate(d), Query: 'shoes', Clicks: 20, Impressions: 400, AvgImpressionPosition: 4, AvgClickPosition: 3 },
      { Date: bdate(d), Query: 'boots', Clicks: 5, Impressions: 100, AvgImpressionPosition: 9, AvgClickPosition: 8 }]),
    GetUrlSubmissionQuota: () => quota,
    SubmitUrlBatch: () => null,
    ...handlers,
  };
  const gsc = new Gsc({ queryFn: async () => ({ rows: [] }), listSitesFn: async () => [], now: NOW, retryDelays: [0, 0],
    api: { bing: async (method, opts) => { calls.push({ method, opts }); return base[method](opts); } } });
  gsc.writeRules = { enabled: writes, sites: [], logPath: join(dir, 'write-log.jsonl'), quotaPath: join(dir, 'quota.json'), inspectLogPath: join(dir, 'inspect-log.jsonl') };
  const log = () => { try { return readFileSync(join(dir, 'write-log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
  return { gsc, calls, log };
}

test('bingDate reads /Date(ms-0700)/ as a Pacific day, and ISO strings as-is', () => {
  assert.equal(bingDate('/Date(1764316800000-0800)/'), '2025-11-28');
  assert.equal(bingDate('2026-11-30T00:00:00'), '2026-11-30');
  assert.equal(bingDate('garbage'), null);
});

test('bingWindow ends yesterday by default and rejects bad input', () => {
  const w = bingWindow({}, NOW());
  assert.equal(w.endDate, '2026-12-03');
  assert.equal(w.days, 28);
  assert.throws(() => bingWindow({ endDate: '2026-12-10' }, NOW()), /future/);
  assert.throws(() => bingWindow({ days: 1000 }, NOW()), /days/);
});

test('bingKey reads the env and treats blank as unset', () => {
  assert.equal(bingKey({ BURNS_GSC_BING_API_KEY: ' k1 ' }), 'k1');
  assert.equal(bingKey({ BURNS_GSC_BING_API_KEY: '  ' }), null);
  assert.equal(bingKey({}), null);
});

test('Bing errors never include the API key or request URL', async () => {
  const KEY = 'SECRETKEY123';
  const t = bingTransport(KEY, async () => new Response(JSON.stringify({ ErrorCode: 3, Message: 'InvalidApiKey' }), { status: 400 }));
  await assert.rejects(() => t('GetUserSites'), (e) => e.reason === 'credentials_invalid' && !JSON.stringify({ m: e.message, w: e.why, n: e.nextStep }).includes(KEY));
  const net = bingTransport(KEY, async () => { const e = new Error(`fetch failed https://ssl.bing.com/x?apikey=${KEY}`); e.code = 'ECONNRESET'; throw e; });
  await assert.rejects(() => net('GetUserSites'), (e) => !e.message.includes(KEY) && e.retryable === true);
  assert.equal(mapBingError(400, { Message: 'UserNotAuthorized' }).reason, 'no_property_access');
  assert.equal(mapBingError(429, {}).code, 'rate_limited');
  assert.equal(mapBingError(503, {}).reason, 'bing_unavailable');
});

test('bing transport unwraps {d}, sends the key as a query param and JSON bodies as POST', async () => {
  let seen;
  const t = bingTransport('K', async (url, init) => { seen = { url, init }; return new Response(JSON.stringify({ d: [1] }), { status: 200 }); });
  assert.deepEqual(await t('SubmitUrlBatch', { body: { siteUrl: SITE, urlList: ['a'] } }), [1]);
  assert.match(seen.url, /SubmitUrlBatch\?apikey=K$/);
  assert.equal(seen.init.method, 'POST');
});

test('no API key: the Bing tools say how to connect', async () => {
  const gsc = new Gsc({ queryFn: async () => ({}), listSitesFn: async () => [], now: NOW, api: {} });
  const saved = process.env.BURNS_GSC_BING_API_KEY; delete process.env.BURNS_GSC_BING_API_KEY;
  try { await assert.rejects(() => bingListSites(gsc), (e) => e.reason === 'bing_not_configured' && /API access/.test(e.nextStep)); }
  finally { if (saved !== undefined) process.env.BURNS_GSC_BING_API_KEY = saved; }
});

test('bingGetSiteSummary: totals, prior period, and the all-verticals warning', async () => {
  const { gsc } = make();
  const r = await bingGetSiteSummary(gsc, { siteUrl: SITE, days: 28 }, { now: NOW });
  assert.equal(r.totals.clicks, 280);
  assert.equal(r.comparisonTotals.clicks, 280);
  assert.equal(r.changes.clicksPct, 0);
  assert.ok(r.warnings.some((w) => w.code === 'BING_ALL_VERTICALS'));
  assert.ok(!r.warnings.some((w) => w.code === 'BING_DAYS_MISSING'));
});

test('bingGetSiteSummary flags lagging data as missing, not zero', async () => {
  const { gsc } = make({ handlers: { GetRankAndTrafficStats: () => [{ Date: bdate('2026-11-20'), Clicks: 5, Impressions: 50 }] } });
  const r = await bingGetSiteSummary(gsc, { siteUrl: SITE, days: 28, endDate: '2026-12-03' }, { now: NOW });
  const codes = r.warnings.map((w) => w.code);
  assert.ok(codes.includes('BING_DATA_LAGS'));
  assert.ok(codes.includes('BING_DAYS_MISSING'));
  const auto = await bingGetSiteSummary(gsc, { siteUrl: SITE, days: 7 }, { now: NOW });
  assert.equal(auto.window.endDate, '2026-11-20', 'no endDate: ends at Bing\'s latest day');
  assert.equal(auto.window.endSource, 'bing_latest_data');
  assert.ok(auto.warnings.some((w) => w.code === 'BING_WINDOW_SHIFTED'));
  assert.ok(!auto.warnings.some((w) => w.code === 'BING_DATA_LAGS'));
});

test('bingTopQueries aggregates weekly rows in the window with weighted positions and coverage', async () => {
  const { gsc } = make();
  const r = await bingTopQueries(gsc, { siteUrl: SITE, days: 28 }, { now: NOW });
  assert.deepEqual(r.weeksIncluded, ['2026-11-09', '2026-11-16', '2026-11-23', '2026-11-30']);
  assert.equal(r.rows[0].query, 'shoes');
  assert.equal(r.rows[0].clicks, 80);
  assert.equal(r.rows[0].avgImpressionPosition, 4);
  assert.equal(r.totalsOfAllRows.clicks, 100);
  assert.equal(r.coverage.siteTotals.clicks, 280);
  assert.ok(r.warnings.some((w) => w.code === 'BING_WEEKLY_ROWS'));
});

test('bing_submit_urls: dry run first, then submit, then the 24-hour repeat guard', async () => {
  const { gsc, calls, log } = make();
  const urls = [`${SITE}a`, `${SITE}b`];
  const dry = await bingSubmitUrls(gsc, { siteUrl: SITE, urls }, { now: NOW });
  assert.equal(dry.action, 'dry_run');
  assert.deepEqual(dry.wouldSubmit, urls);
  assert.ok(!calls.some((c) => c.method === 'SubmitUrlBatch'));
  const sent = await bingSubmitUrls(gsc, { siteUrl: SITE, urls, confirm: true }, { now: NOW });
  assert.equal(sent.action, 'submitted');
  assert.deepEqual(calls.find((c) => c.method === 'SubmitUrlBatch').opts.body, { siteUrl: SITE, urlList: urls });
  const again = await bingSubmitUrls(gsc, { siteUrl: SITE, urls, confirm: true }, { now: NOW });
  assert.equal(again.action, 'nothing_sent');
  assert.ok(again.skipped.every((s) => s.reason === 'recently_submitted'));
  const outcomes = log().map((e) => e.outcome);
  assert.deepEqual(outcomes.filter((o) => o === 'submitted').length, 2);
  assert.ok(outcomes.includes('dry_run'));
});

test('bing_submit_urls stops at the quota', async () => {
  const { gsc } = make({ quota: { DailyQuota: 1, MonthlyQuota: 50 } });
  const r = await bingSubmitUrls(gsc, { siteUrl: SITE, urls: [`${SITE}a`, `${SITE}b`] }, { now: NOW });
  assert.deepEqual(r.wouldSubmit, [`${SITE}a`]);
  assert.equal(r.skipped[0].reason, 'bing_quota');
});

test('bing_submit_urls refuses and logs: writes off, off-property URL, unverified site', async () => {
  const off = make({ writes: false });
  await assert.rejects(() => bingSubmitUrls(off.gsc, { siteUrl: SITE, urls: [`${SITE}a`], confirm: true }, { now: NOW }));
  assert.match(off.log()[0].outcome, /^refused_/);
  const other = make();
  await assert.rejects(() => bingSubmitUrls(other.gsc, { siteUrl: SITE, urls: ['https://evil.example.net/a'] }, { now: NOW }));
  const unv = make({ sites: [{ Url: SITE, IsVerified: false }] });
  await assert.rejects(() => bingSubmitUrls(unv.gsc, { siteUrl: SITE, urls: [`${SITE}a`] }, { now: NOW }), (e) => e.reason === 'site_not_verified');
  assert.ok(!unv.calls.some((c) => c.method === 'SubmitUrlBatch'));
});

test('bing_submit_urls logs failed URLs so a retry is not blocked', async () => {
  let fail = true;
  const { gsc, log } = make({ handlers: { SubmitUrlBatch: () => { if (fail) throw Object.assign(new Error('boom'), { code: 'upstream_error' }); return null; } } });
  await assert.rejects(() => bingSubmitUrls(gsc, { siteUrl: SITE, urls: [`${SITE}a`], confirm: true }, { now: NOW }));
  assert.ok(log().some((e) => e.outcome === 'failed'));
  fail = false;
  const r = await bingSubmitUrls(gsc, { siteUrl: SITE, urls: [`${SITE}a`], confirm: true }, { now: NOW });
  assert.equal(r.action, 'submitted');
});

test('Bing tools work while signed out of Google (Bing needs only its API key)', async () => {
  const lazy = lazyGsc();
  const server = buildServer(McpServer, lazy.gsc, { now: NOW });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), c.connect(b)]);
  const saved = process.env.BURNS_GSC_BING_API_KEY; delete process.env.BURNS_GSC_BING_API_KEY;
  try {
    const r = await c.callTool({ name: 'bing_list_sites', arguments: {} });
    assert.match(r.content[0].text, /bing_not_configured|Bing Webmaster Tools is not connected/);
    const g = await c.callTool({ name: 'list_sites', arguments: {} });
    assert.match(g.content[0].text, /not signed in/i);
  } finally { if (saved !== undefined) process.env.BURNS_GSC_BING_API_KEY = saved; }
});
