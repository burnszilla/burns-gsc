// Sitemaps, URL Inspection, and the write rules for submit_sitemap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { buildServer } from '../lib/registry.mjs';
import { Gsc } from '../lib/gsc.mjs';
import { propertyContains, isPublicAddress, preflightSitemap, normalizeInspection, readWriteLog, INSPECT_PER_DAY } from '../lib/indexing.mjs';

const NOW = () => new Date('2026-12-04T20:00:00Z');
const SITE = 'https://www.example.com/';
const SM = 'https://www.example.com/sitemap.xml';
const urlset = (urls) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${urls.map((u) => `<url><loc>${u}</loc></url>`).join('')}</urlset>`;

function make({ body = urlset([`${SITE}a`, `${SITE}b`]), status = 200, headers = {}, perm = 'siteFullUser', writes = true, sites = [], api = {}, address = '93.184.216.34' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gsc-idx-'));
  const calls = { submit: 0, inspect: 0, fetch: 0 };
  const gsc = new Gsc({
    queryFn: async () => ({ rows: [] }),
    listSitesFn: async () => [{ siteUrl: SITE, permissionLevel: perm }],
    fetchFn: async () => { calls.fetch += 1; return new Response(body, { status, headers }); },
    api: {
      listSitemaps: async () => [],
      getSitemap: async (s, f) => ({ path: f, isPending: true, lastSubmitted: '2026-12-04T20:00:00Z', errors: '0', warnings: '0' }),
      submitSitemap: async () => { calls.submit += 1; return true; },
      inspect: async () => { calls.inspect += 1; return { indexStatusResult: { verdict: 'PASS', coverageState: 'Submitted and indexed', lastCrawlTime: '2026-11-30T00:00:00Z', pageFetchState: 'SUCCESSFUL' } }; },
      ...api,
    },
    now: NOW, retryDelays: [0, 0],
  });
  gsc.lookupFn = async () => [{ address }];
  gsc.serviceAccount = 'sa@example.iam.gserviceaccount.com';
  gsc.writeRules = { enabled: writes, sites, logPath: join(dir, 'write-log.jsonl'), quotaPath: join(dir, 'quota.json'), inspectLogPath: join(dir, 'inspect-log.jsonl') };
  gsc.store = null; // storage off unless a test sets one
  return { gsc, calls, dir };
}

async function client(gsc) {
  const server = buildServer(McpServer, gsc, { now: NOW });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), c.connect(b)]);
  return c;
}
const detail = (r) => JSON.parse(r.content[1].text);

test('property scope: parsed and normalized, no traversal or credentials', () => {
  assert.equal(propertyContains('https://x.com/blog/', 'https://x.com/blog/a'), true);
  assert.equal(propertyContains('https://x.com/blog/', 'https://x.com/blog/../outside.xml'), false);
  assert.equal(propertyContains('https://x.com/blog/', 'http://x.com/blog/a'), false);
  assert.equal(propertyContains('https://x.com/', 'https://user:pw@x.com/a'), false);
  assert.equal(propertyContains('https://x.com/', 'https://x.com.evil.net/a'), false);
  assert.equal(propertyContains('sc-domain:x.com', 'http://sub.x.com/a'), true);
  assert.equal(propertyContains('sc-domain:x.com', 'https://notx.com/a'), false);
  assert.equal(propertyContains('sc-domain:x.com', 'ftp://x.com/a'), false);
});

test('non-public addresses are refused', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1']) assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ['93.184.216.34', '100.64.1.27', '2606:2800:220:1::1']) assert.equal(isPublicAddress(ip), true, ip);
});

test('preflight: valid urlset, gzip, index children, and every refusal reason', async () => {
  let p = await preflightSitemap(make().gsc, SITE, SM);
  assert.equal(p.ok, true); assert.equal(p.urlCount, 2); assert.equal(p.format, 'urlset');
  p = await preflightSitemap(make({ body: gzipSync(urlset([`${SITE}a`])) }).gsc, SITE, SM);
  assert.equal(p.ok, true); assert.equal(p.compressed, true);
  p = await preflightSitemap(make({ body: `<?xml version="1.0"?><?xml-stylesheet href="s.xsl"?><sitemapindex><sitemap><loc>${SITE}s1.xml</loc></sitemap></sitemapindex>` }).gsc, SITE, SM);
  assert.equal(p.format, 'sitemapindex'); assert.equal(p.childSitemaps, 1); assert.equal(p.urlCount, null);
  const refusals = [
    [{ status: 301, headers: { location: 'https://www.example.com/new.xml' } }, /redirects/],
    [{ status: 404 }, /HTTP 404/],
    [{ body: '<!doctype html><html><body>hi</body></html>' }, /HTML page/],
    [{ body: urlset([]) }, /no URLs/],
    [{ body: urlset(Array.from({ length: 50001 }, (_, i) => `${SITE}${i}`)) }, /50,000/],
    [{ address: '10.0.0.5' }, /non-public/],
  ];
  for (const [opts, re] of refusals) {
    const r = await preflightSitemap(make(opts).gsc, SITE, SM);
    assert.equal(r.ok, false, JSON.stringify(opts).slice(0, 80)); assert.match(r.problems.join(' '), re);
  }
  p = await preflightSitemap(make({ body: urlset([`${SITE}a`, 'https://other.example.net/x']) }).gsc, SITE, SM);
  assert.equal(p.ok, true); assert.equal(p.offPropertyUrls, 1); assert.match(p.warnings[0], /outside/);
});

test('write rules: off by default, allowlist, permission level, all before any fetch', async () => {
  for (const [opts, reason] of [[{ writes: false }, 'writes_disabled'], [{ sites: ['https://other.example/'] }, 'site_not_allowed'], [{ perm: 'siteRestrictedUser' }, 'insufficient_permission']]) {
    const { gsc, calls } = make(opts);
    const r = await (await client(gsc)).callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } });
    assert.equal(r.isError, true); assert.equal(detail(r).reason, reason);
    assert.equal(calls.fetch, 0, reason); assert.equal(calls.submit, 0, reason);
  }
});

test('submit: dry run without confirm, submit with confirm, 24-hour repeat guard, everything logged', async () => {
  const { gsc, calls } = make();
  const c = await client(gsc);
  const dry = (await c.callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM } })).structuredContent;
  assert.equal(dry.action, 'dry_run'); assert.equal(dry.submitted, false); assert.equal(calls.submit, 0);
  const ok = (await c.callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } })).structuredContent;
  assert.equal(ok.submitted, true); assert.equal(calls.submit, 1); assert.equal(ok.sitemap.isPending, true);
  const again = await c.callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } });
  assert.equal(detail(again).reason, 'recently_submitted'); assert.equal(calls.submit, 1);
  const forced = (await c.callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true, resubmit: true } })).structuredContent;
  assert.equal(forced.submitted, true); assert.equal(calls.submit, 2);
  const outcomes = readWriteLog(gsc.writeRules.logPath).map((e) => e.outcome);
  assert.deepEqual(outcomes, ['dry_run', 'submitting', 'submitted', 'refused_recently_submitted', 'submitting', 'submitted']);
  assert.ok(readWriteLog(gsc.writeRules.logPath).every((e) => e.serviceAccount && e.siteUrl === SITE));
});

test('submit: a failed preflight never calls Google; a failed read-back keeps submitted: true', async () => {
  const bad = make({ status: 404 });
  const r = await (await client(bad.gsc)).callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } });
  assert.equal(detail(r).reason, 'preflight_failed'); assert.equal(bad.calls.submit, 0);
  const flaky = make({ api: { getSitemap: async () => { const e = new Error('boom'); e.code = 500; throw e; } } });
  const s = (await (await client(flaky.gsc)).callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } })).structuredContent;
  assert.equal(s.submitted, true); assert.ok(s.warnings.some((w) => w.code === 'SUBMIT_UNCONFIRMED'));
});

test('list_sitemaps: string counts, flags, worst first; get_sitemap 404 is empty', async () => {
  const { gsc } = make({ api: {
    listSitemaps: async () => [
      { path: `${SITE}ok.xml`, lastDownloaded: '2026-12-03T00:00:00Z', errors: '0', warnings: '0', contents: [{ type: 'web', submitted: '120' }] },
      { path: `${SITE}stale.xml`, lastDownloaded: '2026-10-01T00:00:00Z', errors: '0', warnings: '3' },
      { path: `${SITE}bad.xml`, lastDownloaded: '2026-12-03T00:00:00Z', errors: '2', warnings: '0' },
    ],
    getSitemap: async () => { const e = new Error('not found'); e.code = 404; throw e; },
  } });
  const c = await client(gsc);
  const s = (await c.callTool({ name: 'list_sitemaps', arguments: { siteUrl: SITE } })).structuredContent;
  assert.deepEqual(s.sitemaps.map((x) => x.path.split('/').pop()), ['bad.xml', 'stale.xml', 'ok.xml']);
  assert.deepEqual(s.sitemaps[2].flags, []); assert.equal(s.summary.urlsSubmitted, 120);
  assert.ok(s.sitemaps[1].flags.includes('stale_download') && s.sitemaps[1].flags.includes('has_warnings'));
  assert.ok(Array.isArray(s.warnings)); // envelope warnings stay an array; per-sitemap counts are nested
  const g = (await c.callTool({ name: 'get_sitemap', arguments: { siteUrl: SITE, feedpath: `${SITE}missing.xml` } })).structuredContent;
  assert.equal(g.status, 'empty'); assert.equal(g.sitemap, null);
});

test('inspection flags: noindex, robots, canonical mismatch; unknown states are not "not indexed"', () => {
  const now = NOW();
  const r = normalizeInspection('u', { indexStatusResult: { verdict: 'NEUTRAL', coverageState: 'Excluded by noindex tag', indexingState: 'BLOCKED_BY_META_TAG', robotsTxtState: 'DISALLOWED', googleCanonical: 'https://a/', userCanonical: 'https://b/', pageFetchState: 'SOFT_404', lastCrawlTime: '2026-01-01T00:00:00Z' } }, now);
  for (const f of ['not_indexed', 'noindex', 'blocked_by_robots', 'canonical_mismatch', 'fetch_error', 'stale_crawl']) assert.ok(r.flags.includes(f), f);
  const u = normalizeInspection('u', { indexStatusResult: { verdict: 'VERDICT_UNSPECIFIED', pageFetchState: 'PAGE_FETCH_STATE_UNSPECIFIED' } }, now);
  assert.equal(u.indexed, null); assert.ok(u.flags.includes('index_state_unknown')); assert.ok(!u.flags.includes('not_indexed')); assert.ok(!u.flags.includes('fetch_error'));
  assert.ok(u.flags.includes('no_crawl_recorded'));
  const one = normalizeInspection('u', { indexStatusResult: { verdict: 'PASS', googleCanonical: 'https://a/' } }, now);
  assert.ok(!one.flags.includes('canonical_mismatch')); assert.equal(one.indexed, true);
});

test('inspect_urls: dedupes, skips off-property URLs without quota, stops cleanly at the daily quota', async () => {
  const { gsc, calls } = make();
  gsc.inspectQuota = undefined;
  const c = await client(gsc);
  const s = (await c.callTool({ name: 'inspect_urls', arguments: { siteUrl: SITE, urls: [`${SITE}a`, `${SITE}a`, `${SITE}b`, 'https://elsewhere.net/x'] } })).structuredContent;
  assert.equal(s.summary.unique, 3); assert.equal(s.summary.inspected, 2); assert.equal(s.rejected.length, 1); assert.equal(calls.inspect, 2);
  // Use up all but one of today's quota, then ask for three.
  const q = JSON.parse(readFileSync(gsc.writeRules.quotaPath, 'utf8'));
  q[SITE].count = INSPECT_PER_DAY - 1; writeFileSync(gsc.writeRules.quotaPath, JSON.stringify(q));
  const p = (await c.callTool({ name: 'inspect_urls', arguments: { siteUrl: SITE, urls: [`${SITE}1`, `${SITE}2`, `${SITE}3`], concurrency: 1 } })).structuredContent;
  assert.equal(p.status, 'partial'); assert.equal(p.summary.inspected, 1); assert.equal(p.notInspected.length, 2);
  assert.match(p.notInspected[0].reason, /inspect_daily_quota/); assert.match(p.notInspected[1].reason, /not attempted/);
  assert.ok(p.warnings.some((w) => w.code === 'INSPECT_QUOTA'));
});

test('inspection: a Google 429 is not retried and stops the batch with partial results', async () => {
  let n = 0;
  const { gsc } = make({ api: { inspect: async () => { n += 1; if (n === 2) { const e = new Error('Quota exceeded'); e.code = 429; throw e; } return { indexStatusResult: { verdict: 'PASS' } }; } } });
  const p = (await (await client(gsc)).callTool({ name: 'inspect_urls', arguments: { siteUrl: SITE, urls: [`${SITE}1`, `${SITE}2`, `${SITE}3`], concurrency: 1 } })).structuredContent;
  assert.equal(n, 2); // no retries on the quota error
  assert.equal(p.summary.inspected, 1); assert.equal(p.notInspected.length, 2); assert.equal(p.status, 'partial');
});

test('inspect_url refuses a URL outside the property', async () => {
  const { gsc, calls } = make();
  const r = await (await client(gsc)).callTool({ name: 'inspect_url', arguments: { siteUrl: SITE, url: 'https://elsewhere.net/x' } });
  assert.equal(r.isError, true); assert.equal(calls.inspect, 0);
});

// ---------- regressions from the code review ----------
import { createServer } from 'node:http';
import { safeFetch, parseSitemapBody } from '../lib/indexing.mjs';

test('safeFetch refuses non-public destinations at connect time, by name and by IP literal', async () => {
  const srv = createServer((q, r) => r.end('<urlset/>')); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  try {
    await assert.rejects(() => safeFetch(`http://localhost:${port}/s.xml`), (e) => e.code === 'ENONPUBLIC');
    await assert.rejects(() => safeFetch(`http://127.0.0.1:${port}/s.xml`), (e) => e.code === 'ENONPUBLIC');
  } finally { srv.close(); }
});

test('XML is parsed structurally: malformed refused, comments and image:loc not counted, Atom alternates only', () => {
  assert.match(parseSitemapBody('<urlset><url><loc>https://x/a</loc></url>').problem, /well-formed/);
  assert.match(parseSitemapBody('<html><body>x</body></html>').problem, /HTML/);
  assert.deepEqual(parseSitemapBody('<urlset><!-- <url><loc>https://x/c</loc></url> --></urlset>').locs, []);
  const img = '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">'
    + Array.from({ length: 30000 }, (_, i) => `<url><loc>https://x/${i}</loc><image:image><image:loc>https://x/i${i}.jpg</image:loc></image:image></url>`).join('') + '</urlset>';
  const p = parseSitemapBody(img); assert.equal(p.locs.length, 30000); assert.equal(p.locs[1], 'https://x/1');
  assert.deepEqual(parseSitemapBody('<urlset><url><loc>https://x/a?b=1&amp;c=2</loc></url></urlset>').locs, ['https://x/a?b=1&c=2']);
  assert.deepEqual(parseSitemapBody('<feed><entry><link rel="self" href="https://x/self"/><link href="https://x/post"/></entry></feed>').locs, ['https://x/post']);
  assert.match(parseSitemapBody('https://x/a\nnot a url').problem, /absolute URLs/);
  assert.match(parseSitemapBody('<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><urlset><url><loc>&e;</loc></url></urlset>').problem, /could not be parsed safely/); // external entities are refused
});

test('concurrent confirmed submits: exactly one reaches Google', async () => {
  const { gsc, calls } = make();
  const c = await client(gsc);
  const args = { siteUrl: SITE, feedpath: SM, confirm: true };
  const rs = await Promise.all([c.callTool({ name: 'submit_sitemap', arguments: args }), c.callTool({ name: 'submit_sitemap', arguments: args })]);
  assert.equal(calls.submit, 1);
  assert.equal(rs.filter((r) => !r.isError).length, 1);
  assert.equal(detail(rs.find((r) => r.isError)).reason, 'recently_submitted');
});

test('audit log: unwritable before submit means nothing is submitted; failure after acceptance keeps submitted: true', async () => {
  const blocked = make();
  blocked.gsc.writeRules.logPath = '/dev/null/cannot/write-log.jsonl';
  const r = await (await client(blocked.gsc)).callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } });
  assert.equal(r.isError, true); assert.equal(blocked.calls.submit, 0);
  const late = make();
  const rulesObj = late.gsc.writeRules; const goodPath = rulesObj.logPath;
  late.gsc.api.submitSitemap = async () => { late.calls.submit += 1; rulesObj.logPath = '/dev/null/cannot/write-log.jsonl'; return true; };
  const s = (await (await client(late.gsc)).callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } })).structuredContent;
  assert.equal(s.submitted, true); assert.ok(s.warnings.some((w) => w.code === 'AUDIT_LOG_INCOMPLETE'));
  assert.deepEqual(readWriteLog(goodPath).map((e) => e.outcome), ['submitting']); // the reservation still blocks repeats
});

test('every refusal is audited, including guards before any network call', async () => {
  const { gsc } = make({ writes: false });
  await (await client(gsc)).callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } });
  await (await client(gsc)).callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: 'https://elsewhere.net/s.xml', confirm: true } });
  assert.deepEqual(readWriteLog(gsc.writeRules.logPath).map((e) => e.outcome), ['refused_writes_disabled', 'refused_invalid_arguments']);
});

test('inspection quota counts every attempt, including retries', async () => {
  let n = 0;
  const { gsc } = make({ api: { inspect: async () => { n += 1; if (n < 3) { const e = new Error('backend'); e.code = 500; throw e; } return { indexStatusResult: { verdict: 'PASS' } }; } } });
  const s = (await (await client(gsc)).callTool({ name: 'inspect_url', arguments: { siteUrl: SITE, url: `${SITE}a` } })).structuredContent;
  assert.equal(n, 3); assert.equal(s.quota.usedToday, 3);
});

test('two MCP processes share the daily quota file without overwriting each other', async () => {
  const a = make(); const quotaPath = a.gsc.writeRules.quotaPath;
  const b = make(); b.gsc.writeRules.quotaPath = quotaPath;
  writeFileSync(quotaPath, JSON.stringify({ [SITE]: { day: '2026-12-04', count: INSPECT_PER_DAY - 2, minute: [] } }));
  const [ca, cb] = [await client(a.gsc), await client(b.gsc)];
  const urls = [`${SITE}1`, `${SITE}2`];
  const [ra, rb] = await Promise.all([ca.callTool({ name: 'inspect_urls', arguments: { siteUrl: SITE, urls } }), cb.callTool({ name: 'inspect_urls', arguments: { siteUrl: SITE, urls } })]);
  assert.equal(ra.structuredContent.summary.inspected + rb.structuredContent.summary.inspected, 2);
  assert.equal(JSON.parse(readFileSync(quotaPath, 'utf8'))[SITE].count, INSPECT_PER_DAY);
});

// ---------- regressions from the second review ----------
test('a 205 response is a fetch result, not a crash', async () => {
  const srv = createServer((q, r) => { r.statusCode = 205; r.end(); }); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const testLookup = (h, o, cb) => (o?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4));
  try { const res = await safeFetch(`http://test.local:${srv.address().port}/s.xml`, { lookupFn: testLookup }); assert.equal(res.status, 205); }
  finally { srv.close(); }
});

test('a sitemap with more than one XML root is refused', () => {
  assert.match(parseSitemapBody('<urlset><url><loc>https://x/a</loc></url></urlset><extra/>').problem, /root/);
});

test('an uncertain submit outcome keeps the reservation; a definite refusal releases it', async () => {
  const net = make({ api: { submitSitemap: async () => { const e = new Error('socket hang up'); e.code = 'ECONNRESET'; throw e; } } });
  net.gsc.retryDelays = [];
  const c = await client(net.gsc);
  const first = await c.callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } });
  assert.equal(first.isError, true); assert.match(detail(first).nextStep, /may have accepted/);
  const second = await c.callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } });
  assert.equal(detail(second).reason, 'recently_submitted');
  assert.deepEqual(readWriteLog(net.gsc.writeRules.logPath).map((e) => e.outcome), ['submitting', 'uncertain', 'refused_recently_submitted']);
  const bad = make({ api: { submitSitemap: async () => { const e = new Error('Invalid sitemap'); e.code = 400; throw e; } } });
  const cb2 = await client(bad.gsc);
  await cb2.callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } });
  bad.gsc.api.submitSitemap = async () => true;
  const retry = (await cb2.callTool({ name: 'submit_sitemap', arguments: { siteUrl: SITE, feedpath: SM, confirm: true } })).structuredContent;
  assert.equal(retry.submitted, true);
});

test('the rolling minute window survives the midnight reset of the daily count', async () => {
  const { gsc } = make();
  const t = NOW().getTime();
  writeFileSync(gsc.writeRules.quotaPath, JSON.stringify({ [SITE]: { day: '2026-12-03', count: 5, minute: Array.from({ length: 600 }, () => t - 1000) } }));
  const r = await (await client(gsc)).callTool({ name: 'inspect_url', arguments: { siteUrl: SITE, url: `${SITE}a` } });
  assert.equal(r.isError, true); assert.equal(detail(r).reason, 'inspect_minute_quota');
});

// ---------- submit_urls (Indexing API) ----------

function makeIdx(opts = {}) {
  const sent = [];
  const m = make({ perm: 'siteOwner', ...opts, api: { publishUrl: async (url, type) => { sent.push([url, type]); return { urlNotificationMetadata: { url, latestUpdate: { notifyTime: '2026-12-04T20:00:01Z' } } }; }, ...(opts.api || {}) } });
  return { ...m, sent };
}
const U = (p) => `${SITE}${p}`;

test('submit_urls: writes off, not owner, or off-property URL are refused before Google is called, and logged', async () => {
  for (const [opts, urls, reason] of [[{ writes: false }, [U('a')], 'writes_disabled'], [{ perm: 'siteFullUser' }, [U('a')], 'insufficient_permission'], [{}, ['https://other.example.net/a'], 'invalid_arguments']]) {
    const { gsc, sent } = makeIdx(opts);
    const r = await (await client(gsc)).callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls, confirm: true } });
    assert.equal(r.isError, true, reason);
    assert.equal(detail(r).reason, reason);
    assert.equal(sent.length, 0);
    assert.ok(readWriteLog(gsc.writeRules.logPath).some((e) => e.tool === 'submit_urls' && e.outcome === `refused_${reason}`), reason);
  }
});

test('submit_urls: dry run sends nothing; confirm sends, logs, then skips repeats unless resubmit', async () => {
  const { gsc, sent } = makeIdx();
  const c = await client(gsc);
  const dry = (await c.callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a'), U('b'), U('a')] } })).structuredContent;
  assert.equal(dry.action, 'dry_run'); assert.deepEqual(dry.wouldSubmit, [U('a'), U('b')]); assert.equal(sent.length, 0);
  assert.ok(dry.warnings.some((w) => w.code === 'INDEXING_API_SCOPE'));
  const done = (await c.callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a'), U('b')], confirm: true } })).structuredContent;
  assert.equal(done.status, 'ok'); assert.deepEqual(done.submitted.map((s) => s.url), [U('a'), U('b')]);
  assert.deepEqual(sent, [[U('a'), 'URL_UPDATED'], [U('b'), 'URL_UPDATED']]);
  const outcomes = readWriteLog(gsc.writeRules.logPath).filter((e) => e.url === U('a')).map((e) => e.outcome);
  assert.deepEqual(outcomes, ['submitting', 'submitted']);
  const again = (await c.callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a')], confirm: true } })).structuredContent;
  assert.equal(again.submitted.length, 0); assert.equal(again.skipped[0].reason, 'recently_submitted'); assert.equal(sent.length, 2);
  const del = (await c.callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a')], type: 'URL_DELETED', confirm: true } })).structuredContent;
  assert.equal(del.submitted.length, 1, 'a different type is not a repeat');
  await c.callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a')], confirm: true, resubmit: true } });
  assert.equal(sent.length, 4);
});

test('submit_urls: daily quota counts what was sent today and skips the rest', async () => {
  process.env.BURNS_GSC_INDEXING_DAILY_LIMIT = '2';
  try {
    const { gsc, sent } = makeIdx();
    const r = (await (await client(gsc)).callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a'), U('b'), U('c')], confirm: true } })).structuredContent;
    assert.equal(r.status, 'partial'); assert.equal(sent.length, 2);
    assert.deepEqual(r.skipped.map((s) => [s.url, s.reason]), [[U('c'), 'daily_quota']]);
    assert.equal(r.quota.dailyLimit, 2);
  } finally { delete process.env.BURNS_GSC_INDEXING_DAILY_LIMIT; }
});

test('submit_urls: API not enabled stops the batch and releases the unsent reservations', async () => {
  const err = Object.assign(new Error('Web Search Indexing API has not been used in project 1 before or it is disabled.'), { code: 403, errors: [{ reason: 'accessNotConfigured', message: 'Web Search Indexing API has not been used in project 1 before or it is disabled.' }] });
  const { gsc } = makeIdx({ api: { publishUrl: async () => { throw err; } } });
  const r = (await (await client(gsc)).callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a'), U('b')], confirm: true } })).structuredContent;
  assert.equal(r.failed.length, 1); assert.equal(r.failed[0].reason, 'api_not_enabled'); assert.match(r.failed[0].nextStep, /Web Search Indexing API/);
  assert.deepEqual(r.skipped.map((s) => s.reason), ['not_attempted']);
  // Nothing counts against the quota: a retry after enabling the API is not a repeat.
  const { gsc: g2, sent } = makeIdx(); g2.writeRules = gsc.writeRules;
  const retry = (await (await client(g2)).callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a'), U('b')], confirm: true } })).structuredContent;
  assert.equal(sent.length, 2, JSON.stringify(retry.skipped));
});

test('get_url_submission_status: notify times, and no record is not an error', async () => {
  const notFound = Object.assign(new Error('Requested entity was not found.'), { code: 404 });
  const { gsc } = makeIdx({ api: { getUrlNotification: async (url) => { if (url.endsWith('/b')) throw notFound; return { url, latestUpdate: { notifyTime: '2026-12-01T00:00:00Z' } }; } } });
  const r = (await (await client(gsc)).callTool({ name: 'get_url_submission_status', arguments: { siteUrl: SITE, urls: [U('a'), U('b')] } })).structuredContent;
  assert.deepEqual(r.results.map((x) => [x.url, x.latestUpdate]), [[U('a'), '2026-12-01T00:00:00Z'], [U('b'), null]]);
  assert.match(r.results[1].note, /none sent from this computer/);
});

test('get_url_submission_status: a 404 after our own submit says it was sent, not never submitted', async () => {
  const notFound = Object.assign(new Error('Requested entity was not found.'), { code: 404 });
  const { gsc } = makeIdx({ api: { getUrlNotification: async () => { throw notFound; } } });
  const c = await client(gsc);
  await c.callTool({ name: 'submit_urls', arguments: { siteUrl: SITE, urls: [U('a')], confirm: true } });
  const r = (await c.callTool({ name: 'get_url_submission_status', arguments: { siteUrl: SITE, urls: [U('a'), U('b')] } })).structuredContent;
  assert.ok(r.results[0].localLog.lastUpdateSent);
  assert.equal(r.results[0].localLog.lastRemoveSent, null);
  assert.match(r.results[0].note, /The submit itself succeeded/);
  assert.equal(r.results[1].localLog.lastUpdateSent, null);
});

test('a refused Bing URL-prefix site names the allowed domain property and what to add', async () => {
  const { checkWriteAllowed } = await import('../lib/indexing.mjs');
  const gsc = { writeRules: { enabled: true, sites: ['sc-domain:example.com'] } };
  assert.throws(() => checkWriteAllowed(gsc, 'https://www.example.com/'), (e) => e.reason === 'site_not_allowed' && /sc-domain:example\.com is allowed.*Add https:\/\/www\.example\.com\/ to allow it too/.test(e.nextStep));
  assert.throws(() => checkWriteAllowed(gsc, 'https://other.example/'), (e) => !/is allowed/.test(e.nextStep));
});
