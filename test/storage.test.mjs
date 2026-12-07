// Storage, saved daily history, saved results, mirrored logs, and crawl stats import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { Gsc } from '../lib/gsc.mjs';
import { LocalStore, DriveStore, propertyKey, getStore } from '../lib/storage.mjs';
import { saveDailyHistory, readHistory, saveResult, mirrorLog, parsePartitionName, toCsv, parseCsvLine } from '../lib/history.mjs';
import { parseCrawlStatsZip, importCrawlStats, getCrawlStats, propertyForLabel, readZip, canonicalLabel } from '../lib/crawl.mjs';

const SITE = 'https://app.example.com/';
const NOW = () => new Date('2026-12-04T20:00:00Z');
const tmp = (p) => mkdtempSync(join(tmpdir(), p));

/** Fixture: settled through 2026-11-30; per-day totals and rows that vary by date. */
function historyGsc({ perm = 'siteFullUser', firstIncomplete = '2026-12-01', failOn = null, sites } = {}) {
  const calls = [];
  const queryFn = async (siteUrl, body) => {
    calls.push(body);
    if (body.dataState === 'all') return firstIncomplete ? { rows: [], metadata: { firstIncompleteDate: firstIncomplete } } : { rows: [] };
    if (failOn && failOn(body)) { const e = new Error('Quota exceeded'); e.code = 429; e.errors = [{ reason: 'quotaExceeded', message: 'Quota exceeded' }]; throw e; }
    const day = Number(body.startDate.slice(8));
    const dims = body.dimensions || [];
    if (!dims.length) return { rows: [{ clicks: 100 + day, impressions: 1000 + day, ctr: 0.1, position: 5.25 }], responseAggregationType: body.aggregationType };
    if (dims.join() === 'page') return { rows: [{ keys: ['https://app.example.com/a'], clicks: 60, impressions: 600, ctr: 0.1, position: 3 }, { keys: [`https://app.example.com/d${day}`], clicks: 20, impressions: 200, ctr: 0.1, position: 7 }], responseAggregationType: 'byPage' };
    if (dims.join() === 'query') return { rows: [{ keys: ['running, shoes "sale"'], clicks: 50, impressions: 400, ctr: 0.125, position: 2 }], responseAggregationType: 'byProperty' };
    return { rows: [], responseAggregationType: body.aggregationType };
  };
  const gsc = new Gsc({ queryFn, listSitesFn: async () => sites || [{ siteUrl: SITE, permissionLevel: perm }], now: NOW, retryDelays: [] });
  gsc.serviceAccount = 'sa@example.iam.gserviceaccount.com';
  gsc.store = new LocalStore(tmp('gsc-store-'));
  return { gsc, calls };
}

test('propertyKey keeps /a/b/ and /a_b/ apart and stays readable', () => {
  const a = propertyKey('https://x.com/a/b/'); const b = propertyKey('https://x.com/a_b/');
  assert.notEqual(a, b);
  assert.match(a, /^x\.com_a_b-[0-9a-f]{8}$/);
  assert.match(propertyKey('sc-domain:example.com'), /^sc-domain_example\.com-/);
});

test('LocalStore files are write-once', async () => {
  const s = new LocalStore(tmp('ls-'));
  await s.create(SITE, 'logs', 'a.json', Buffer.from('1'));
  await assert.rejects(s.create(SITE, 'logs', 'a.json', Buffer.from('2')), (e) => e.code === 'conflict');
  const { files } = await s.list(SITE, 'logs');
  assert.equal(files.length, 1);
  assert.equal((await s.read(files[0])).toString(), '1');
});

test('storage is off unless configured, with a clear next step', () => {
  const gsc = new Gsc({ queryFn: async () => ({}), listSitesFn: async () => [], now: NOW });
  gsc.storageConfig = { mode: 'off' };
  assert.throws(() => getStore(gsc), (e) => e.reason === 'storage_disabled' && /BURNS_GSC_STORAGE/.test(e.nextStep));
  assert.equal(getStore(gsc, { required: false }), null);
});

test('CSV round-trips commas and quotes in queries', () => {
  const csv = toCsv(['query'], [{ keys: ['a, "b"'], clicks: 1, impressions: 2, ctr: 0.5, position: 1.5 }]);
  assert.deepEqual(parseCsvLine(csv.split('\n')[1]), ['a, "b"', '1', '2', '0.5', '1.5']);
});

test('save_daily_history saves final days, skips saved days, and read_history reads them back', async () => {
  const { gsc } = historyGsc();
  const r = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-28', endDate: '2026-12-01' });
  assert.equal(r.status, 'ok');
  assert.equal(r.counts.saved, 9); // 3 final days x 3 sets
  assert.equal(r.counts.skipped_unsettled, 3); // Dec 1 is not final
  assert.equal(r.settledThrough, '2026-11-30');
  const files = (await gsc.store.list(SITE, 'daily-history')).files.map((f) => f.name);
  assert.ok(files.every((n) => parsePartitionName(n)));
  assert.equal(files.filter((n) => n.endsWith('.meta.json')).length, 9);
  assert.equal(files.filter((n) => n.endsWith('.csv.gz')).length, 6); // totals have no CSV

  const again = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-28', endDate: '2026-11-30' });
  assert.equal(again.counts.skipped_exists, 9);

  const daily = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-27', endDate: '2026-11-30' });
  assert.equal(daily.dataSource, 'storage');
  assert.equal(daily.status, 'partial');
  assert.deepEqual(daily.days.missingDates, ['2026-11-27']);
  assert.deepEqual(daily.rows.map((x) => x.clicks), [128, 129, 130]);
  assert.equal(daily.totalsOfSavedDays.clicks, 387);
  assert.equal(daily.rows[0].position, 5.25);

  const top = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-28', endDate: '2026-11-30', mode: 'top_rows', set: 'page' });
  assert.equal(top.sortScope, 'storedRows');
  assert.equal(top.rows[0].page, 'https://app.example.com/a');
  assert.equal(top.rows[0].clicks, 180);
  assert.equal(top.rows[0].daysObserved, 3);
  assert.equal(top.rows[1].daysObserved, 1);
  assert.ok(top.warnings.some((w) => w.code === 'OBSERVED_ONLY'));
  const q = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-28', endDate: '2026-11-30', mode: 'top_rows', set: 'query' });
  assert.equal(q.rows[0].query, 'running, shoes "sale"');
});

test('overwrite writes a new generation and readers use the newest', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['totals'] });
  gsc.now = () => new Date('2026-12-05T20:00:00Z');
  const r = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['totals'], overwrite: true }, { now: gsc.now });
  assert.equal(r.counts.saved, 1);
  const metas = (await gsc.store.list(SITE, 'daily-history')).files.filter((f) => f.name.endsWith('.meta.json'));
  assert.equal(metas.length, 2); // nothing deleted
  const daily = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30' });
  assert.ok(daily.rows[0]);
  assert.equal(daily.provenance.fetchedTo, '2026-12-05T20:00:00.000Z');
});

test('search types are separate partitions', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['totals'] });
  const img = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['totals'], searchType: 'image' });
  assert.equal(img.counts.saved, 1);
  const web = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', searchType: 'web' });
  assert.equal(web.rows.length, 1);
});

test('a partition with a missing or tampered CSV is skipped, not trusted', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-29', endDate: '2026-11-30', sets: ['page'] });
  const { files } = await gsc.store.list(SITE, 'daily-history');
  const csvs = files.filter((f) => f.name.endsWith('.csv.gz')).sort((a, b) => (a.name < b.name ? -1 : 1));
  unlinkSync(csvs[0].id); // 11-29: CSV gone (crash between files)
  const body = readFileSync(csvs[1].id); body[body.length - 5] ^= 0xff; writeFileSync(csvs[1].id, body); // 11-30: same size, checksum mismatch
  const top = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-29', endDate: '2026-11-30', mode: 'top_rows', set: 'page' });
  assert.ok(top.warnings.some((w) => w.code === 'INCOMPLETE_PARTITION'));
  assert.ok(top.warnings.some((w) => w.code === 'CHECKSUM_MISMATCH'));
  assert.equal(top.rows.length, 0);
});

test('a quota error stops the run, keeps saved days, and lists the rest as unattempted', async () => {
  const { gsc } = historyGsc({ failOn: (b) => b.startDate === '2026-11-29' && (b.dimensions || []).join() === 'page' });
  const r = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-28', endDate: '2026-11-30' });
  assert.equal(r.status, 'partial');
  assert.equal(r.stoppedBecause.code, 'rate_limited');
  assert.equal(r.counts.saved, 4); // 11-28 x3, 11-29 totals
  assert.equal(r.counts.failed, 1);
  assert.equal(r.counts.unattempted, 4);
  assert.ok(r.warnings.some((w) => w.code === 'QUOTA_STOP'));
});

test('without a final-date boundary nothing is saved', async () => {
  const { gsc } = historyGsc({ firstIncomplete: null });
  await assert.rejects(saveDailyHistory(gsc, { siteUrl: SITE }), (e) => e.reason === 'finality_unknown');
  assert.equal((await gsc.store.list(SITE, 'daily-history')).files.length, 0);
});

test('history refuses unverified access, query sets for multimodal, and query text when turned off', async () => {
  const un = historyGsc({ perm: 'siteUnverifiedUser' });
  await assert.rejects(saveDailyHistory(un.gsc, { siteUrl: SITE }), (e) => e.reason === 'no_property_access');
  await assert.rejects(readHistory(un.gsc, { siteUrl: SITE, startDate: '2026-11-01', endDate: '2026-11-02' }), (e) => e.reason === 'no_property_access');
  const { gsc } = historyGsc();
  await assert.rejects(saveDailyHistory(gsc, { siteUrl: SITE, searchType: 'webMultimodal', sets: ['query'] }), (e) => e.code === 'bad_request');
  gsc.store.storeQueries = false;
  await assert.rejects(saveDailyHistory(gsc, { siteUrl: SITE, sets: ['query'] }), (e) => /BURNS_GSC_STORE_QUERIES/.test(e.message));
  gsc.store.storeQueries = true;
  await assert.rejects(saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-10-01', endDate: '2026-11-30' }), (e) => /31 days/.test(e.message));
});

test('save_result is idempotent with a key and unique without one', async () => {
  const { gsc } = historyGsc();
  const a = await saveResult(gsc, { siteUrl: SITE, name: 'Decay review', result: { rows: [1] }, idempotencyKey: 'k1' });
  const b = await saveResult(gsc, { siteUrl: SITE, name: 'Decay review', result: { rows: [1] }, idempotencyKey: 'k1' });
  assert.equal(a.saved, true); assert.equal(b.saved, false); assert.equal(b.existing, true);
  await saveResult(gsc, { siteUrl: SITE, name: 'Decay review', result: { rows: [2] } });
  await saveResult(gsc, { siteUrl: SITE, name: 'Decay review', result: { rows: [2] } });
  assert.equal((await gsc.store.list(SITE, 'tool-results')).files.length, 3);
});

test('mirrorLog writes to storage and turns a storage failure into a warning', async () => {
  const { gsc } = historyGsc();
  assert.equal(await mirrorLog(gsc, SITE, 'sitemap', { outcome: 'submitted' }), null);
  assert.equal((await gsc.store.list(SITE, 'logs')).files.length, 1);
  gsc.store = { create: async () => { throw new Error('disk full'); } };
  const w = await mirrorLog(gsc, SITE, 'sitemap', { outcome: 'submitted' });
  assert.equal(w.code, 'LOG_MIRROR_FAILED');
  gsc.store = null;
  assert.equal(await mirrorLog(gsc, SITE, 'sitemap', {}), null);
});

// ---------- Drive backend against a fake Drive API ----------

function fakeDrive({ driveId = 'D1', registry, extraFolders = [] } = {}) {
  let n = 0; const files = new Map(); const queries = [];
  const add = (f) => { files.set(f.id, { createdTime: new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString(), driveId, trashed: false, ...f }); return f.id; };
  add({ id: 'REG', name: 'properties.json', parents: [driveId], mimeType: 'application/json', body: JSON.stringify(registry) });
  add({ id: 'P1', name: 'app.example.com', parents: [driveId], mimeType: 'application/vnd.google-apps.folder' });
  add({ id: 'OUT', name: 'elsewhere', parents: ['X'], mimeType: 'application/vnd.google-apps.folder', driveId: 'OTHER' });
  for (const f of extraFolders) add(f);
  const match = (f, q) => {
    const parent = /'([^']+)' in parents/.exec(q)?.[1];
    const name = /name = '([^']+)'/.exec(q)?.[1];
    if (parent && !f.parents.includes(parent)) return false;
    if (name && f.name !== name) return false;
    if (/mimeType = 'application\/vnd.google-apps.folder'/.test(q) && f.mimeType !== 'application/vnd.google-apps.folder') return false;
    if (/mimeType != 'application\/vnd.google-apps.folder'/.test(q) && f.mimeType === 'application/vnd.google-apps.folder') return false;
    return !f.trashed;
  };
  const drive = {
    files: {
      list: async (p) => { queries.push(p); return { data: { files: [...files.values()].filter((f) => match(f, p.q)).map((f) => ({ id: f.id, name: f.name, mimeType: f.mimeType, size: String((f.body || '').length), modifiedTime: f.createdTime, createdTime: f.createdTime, driveId: f.driveId })) } }; },
      get: async ({ fileId, alt }) => {
        const f = files.get(fileId);
        if (!f) { const e = new Error('File not found'); e.code = 404; throw e; }
        if (alt === 'media') return { data: typeof f.body === 'string' ? f.body : f.body };
        return { data: { id: f.id, name: f.name, parents: f.parents, driveId: f.driveId, mimeType: f.mimeType, trashed: f.trashed } };
      },
      create: async ({ requestBody, media }) => {
        n++;
        let body = '';
        if (media) { const chunks = []; for await (const c of media.body) chunks.push(Buffer.from(c)); body = Buffer.concat(chunks); }
        const id = `F${n}`;
        add({ id, name: requestBody.name, parents: requestBody.parents, mimeType: requestBody.mimeType, body });
        return { data: { id, name: requestBody.name, createdTime: files.get(id).createdTime, webViewLink: `https://drive.google.com/file/d/${id}/view` } };
      },
    },
  };
  return { drive, files, queries };
}

const REG = { schema: 1, driveId: 'D1', excluded: [{ siteUrl: 'https://other.example.net/', reason: 'Not a team property' }],
  properties: [{ siteUrl: SITE, folderId: 'P1' }, { siteUrl: 'https://bad.example/', folderId: 'OUT' }] };

test('DriveStore: registry, area folders, write-once files, and shared-drive query parameters', async () => {
  const { drive, queries } = fakeDrive({ registry: REG });
  const s = new DriveStore({ driveId: 'D1', drive, now: () => 0 });
  const w = await s.create(SITE, 'logs', 'x.json', Buffer.from('{"a":1}'), 'application/json');
  assert.match(w.location, /^https:\/\/drive\.google\.com\//);
  const { files, warnings } = await s.list(SITE, 'logs');
  assert.deepEqual(files.map((f) => f.name), ['x.json']);
  assert.deepEqual(warnings, []);
  assert.equal((await s.read(files[0], SITE)).toString(), '{"a":1}');
  for (const q of queries) {
    assert.equal(q.corpora, 'drive'); assert.equal(q.driveId, 'D1');
    assert.equal(q.includeItemsFromAllDrives, true); assert.equal(q.supportsAllDrives, true);
    assert.match(q.q, /trashed = false/);
  }
  await assert.rejects(s.create('https://other.example.net/', 'logs', 'y', Buffer.from('')), (e) => e.reason === 'property_excluded');
  await assert.rejects(s.create('https://shop.example.com/', 'logs', 'y', Buffer.from('')), (e) => e.reason === 'property_not_registered');
  await assert.rejects(s.create('https://bad.example/', 'logs', 'y', Buffer.from('')), (e) => e.reason === 'registry_invalid');
});

test('DriveStore reads every duplicate area folder and writes to the oldest', async () => {
  const folder = 'application/vnd.google-apps.folder';
  const { drive } = fakeDrive({ registry: REG, extraFolders: [
    { id: 'L1', name: 'logs', parents: ['P1'], mimeType: folder, createdTime: '2026-02-01T00:00:00Z' },
    { id: 'L2', name: 'logs', parents: ['P1'], mimeType: folder, createdTime: '2026-03-01T00:00:00Z' },
    { id: 'old', name: 'a.json', parents: ['L2'], mimeType: 'application/json', body: '1' },
  ] });
  const s = new DriveStore({ driveId: 'D1', drive, now: () => 0 });
  await s.create(SITE, 'logs', 'b.json', Buffer.from('2'));
  const { files, warnings } = await s.list(SITE, 'logs');
  assert.deepEqual(files.map((f) => f.name).sort(), ['a.json', 'b.json']);
  assert.equal(warnings[0].code, 'DUPLICATE_AREA_FOLDER');
});

test('DriveStore refuses a missing or duplicated registry', async () => {
  const { drive, files } = fakeDrive({ registry: REG });
  files.set('REG2', { ...files.get('REG'), id: 'REG2' });
  const s = new DriveStore({ driveId: 'D1', drive, now: () => 0 });
  await assert.rejects(s.list(SITE, 'logs'), (e) => e.reason === 'registry_invalid');
});

test('history works end to end on the Drive backend', async () => {
  const { drive } = fakeDrive({ registry: REG });
  const { gsc } = historyGsc();
  gsc.store = new DriveStore({ driveId: 'D1', drive, now: () => 0 });
  const r = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['totals', 'page'] });
  assert.equal(r.counts.saved, 2);
  const top = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', mode: 'top_rows', set: 'page' });
  assert.equal(top.rows[0].clicks, 60);
});

// ---------- crawl stats ----------

function makeZip(entries) {
  const locals = []; const central = []; let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const data = Buffer.from(text); const comp = deflateRawSync(data); const nb = Buffer.from(name);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nb, comp); central.push(ch, nb); offset += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length / 2, 8); end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function crawlZip(days, { fiveXX = '0.0000' } = {}) {
  const summary = ['Date,Total crawl requests,Total download size (Bytes),Average response time (ms)', ...days.map(([d, r, t]) => `${d},${r},${r * 1000},${t}`)].join('\n');
  return makeZip({
    'Summary crawl stats chart.csv': `﻿${summary}\n`,
    'Hosts table.csv': 'Host,Crawl requests,Status\napp.example.com,195832,No problems\n',
    'Response table.csv': `Response,Total requests ratio\nOK (200),0.9800\nServer error (5XX),${fiveXX}\n`,
    'File type table.csv': 'File type,Total requests ratio\nHTML,0.6\nJSON,0.4\n',
    'Purpose table.csv': 'Purpose,Total requests ratio\nRefresh,0.9\nDiscovery,0.1\n',
    'Googlebot type table.csv': 'Googlebot type,Total requests ratio\nSmartphone,0.8\nDesktop,0.2\n',
  });
}

test('crawl stats ZIP parsing reads every table', () => {
  const p = parseCrawlStatsZip(crawlZip([['2026-09-05', 7083, 233], ['2026-09-04', 3048, 254]]));
  assert.deepEqual(p.daily.map((d) => d.date), ['2026-09-04', '2026-09-05']);
  assert.equal(p.daily[1].requests, 7083); assert.equal(p.daily[1].avgResponseMs, 233); assert.equal(p.daily[1].downloadBytes, 7083000);
  assert.equal(p.hosts[0].status, 'No problems');
  assert.equal(p.response[0].share, 0.98);
  assert.equal(p.googlebotType.length, 2);
  assert.throws(() => parseCrawlStatsZip(makeZip({ 'other.csv': 'a\n' })), /not a Crawl Stats export/);
  assert.throws(() => readZip(Buffer.from('nope')), /not a zip/);
});

test('crawl stats exports map to the right property', () => {
  const sites = ['sc-domain:example.com', 'https://app.example.com/', 'https://www.example.org/guides/', 'sc-domain:example.org'];
  // A bare host comes from a domain property's export, never from a prefix property.
  assert.equal(propertyForLabel('app.example.com', sites), 'sc-domain:example.com');
  assert.equal(propertyForLabel('app.example.com', ['https://app.example.com/']), null);
  assert.equal(propertyForLabel('consent.example.com', sites), 'sc-domain:example.com');
  assert.equal(propertyForLabel('example.com', sites), 'sc-domain:example.com');
  assert.equal(propertyForLabel('www.example.org', sites), 'sc-domain:example.org');
  assert.equal(propertyForLabel('example.net', sites), null);
  assert.equal(propertyForLabel('https___app.example.com_', sites), 'https://app.example.com/');
  assert.equal(propertyForLabel('https___www.example.org_guides_', sites), 'https://www.example.org/guides/');
  assert.equal(propertyForLabel('https___blog.app.example.com_', sites), null);
});

test('import_crawl_stats imports a folder once and get_crawl_stats merges history, newest export winning', async () => {
  const dir = tmp('crawl-');
  const days = (start, n, req, t) => Array.from({ length: n }, (_, i) => { const d = new Date(Date.parse(`${start}T00:00:00Z`) + i * 86400000).toISOString().slice(0, 10); return [d, req(i), t(i)]; });
  writeFileSync(join(dir, 'https___app.example.com_-Crawl-stats-2026-10-01.zip'), crawlZip(days('2026-07-03', 90, () => 1000, () => 200)));
  writeFileSync(join(dir, 'https___app.example.com_-Crawl-stats-2026-12-04.zip'), crawlZip(days('2026-09-05', 90, (i) => (i < 60 ? 1000 : 3000), () => 210), { fiveXX: '0.0200' }));
  writeFileSync(join(dir, 'notes.txt'), 'x');
  const { gsc } = historyGsc({ sites: [{ siteUrl: SITE, permissionLevel: 'siteFullUser' }] });
  const r = await importCrawlStats(gsc, { path: dir });
  assert.equal(r.counts.imported, 2);
  assert.equal(r.dataSource, 'import');
  const again = await importCrawlStats(gsc, { path: dir });
  assert.equal(again.counts.skipped_already_imported, 2);

  const c = await getCrawlStats(gsc, { siteUrl: SITE });
  assert.equal(c.label, 'app.example.com');
  assert.equal(c.window.startDate, '2026-07-03'); assert.equal(c.window.endDate, '2026-12-03');
  assert.equal(c.daily.find((d) => d.date === '2026-09-10').avgResponseMs, 210); // newer export wins the overlap
  assert.equal(c.gaps.length, 0);
  assert.ok(c.shifts.requests.some((s) => s.date === '2026-11-04'));
  assert.ok(c.flags.some((f) => f.code === 'SERVER_ERRORS'));
  assert.equal(c.latestBreakdown.comparedTo, '2026-10-01');
  assert.equal(c.latestBreakdown.response.find((x) => /5XX/.test(x.name)).change, 0.02);
});

test('crawl stats import skips hosts with no readable property and refuses a mismatched siteUrl', async () => {
  const dir = tmp('crawl2-');
  writeFileSync(join(dir, 'example.org-Crawl-stats-2026-12-04.zip'), crawlZip([['2026-12-01', 1, 1]]));
  const { gsc } = historyGsc();
  const r = await importCrawlStats(gsc, { path: dir });
  assert.equal(r.counts.skipped_no_property, 1);
  const bad = await importCrawlStats(gsc, { path: dir, siteUrl: SITE });
  assert.equal(bad.counts.failed, 1);
  const empty = await getCrawlStats(gsc, { siteUrl: SITE });
  assert.equal(empty.status, 'empty');
});

test('DriveStore uses the created folder ID even when Drive search has not caught up', async () => {
  const { drive } = fakeDrive({ registry: REG });
  const list = drive.files.list;
  let hide = true;
  drive.files.list = async (p) => { const r = await list(p); if (hide && /name = 'logs'/.test(p.q)) r.data.files = []; return r; };
  const s = new DriveStore({ driveId: 'D1', drive, now: () => 0 });
  const a = await s.area(SITE, 'logs');
  assert.equal(a.ids.length, 1);
  assert.ok(a.writeId);
  hide = false;
});

test('a prefix export goes to the prefix property and a host export to the domain property', async () => {
  assert.equal(canonicalLabel('https___app.example.com_'), 'app.example.com');
  assert.equal(canonicalLabel('consent.example.com'), 'consent.example.com');
  const dir = tmp('crawl3-');
  writeFileSync(join(dir, 'https___app.example.com_-Crawl-stats-2026-12-02.zip'), crawlZip([['2026-11-01', 5, 100]]));
  writeFileSync(join(dir, 'app.example.com-Crawl-stats-2026-12-03.zip'), crawlZip([['2026-11-02', 6, 100]]));
  const { gsc } = historyGsc({ sites: [{ siteUrl: SITE, permissionLevel: 'siteFullUser' }, { siteUrl: 'sc-domain:example.com', permissionLevel: 'siteFullUser' }] });
  const r = await importCrawlStats(gsc, { path: dir });
  assert.deepEqual(r.outcomes.map((o) => o.siteUrl).sort(), ['https://app.example.com/', 'sc-domain:example.com']);
  const c = await getCrawlStats(gsc, { siteUrl: SITE });
  assert.deepEqual(c.daily.map((d) => d.date), ['2026-11-01']);
  const d = await getCrawlStats(gsc, { siteUrl: 'sc-domain:example.com' });
  assert.deepEqual(d.daily.map((x) => x.date), ['2026-11-02']);
});

// ---------- regressions for the storage code review ----------

test('ZIP reader caps entry count and expansion, and unzips only Crawl Stats tables', () => {
  const many = {}; for (let i = 0; i < 70; i++) many[`f${i}.csv`] = 'a';
  assert.throws(() => readZip(makeZip(many)), /entries/);
  const bomb = makeZip({ 'Summary crawl stats chart.csv': 'Date,Total crawl requests\n2026-11-01,1\n', 'junk.bin': 'x'.repeat(30 * 1024 * 1024) });
  const p = parseCrawlStatsZip(bomb); // junk.bin is never inflated
  assert.equal(p.daily.length, 1);
  const big = makeZip({ 'Hosts table.csv': 'x'.repeat(21 * 1024 * 1024) });
  assert.throws(() => readZip(big, { want: () => true }), /too large|buffer|output/i);
});

test('a checksum failure falls back to the older saved version for that day', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'], overwrite: true });
  const { files } = await gsc.store.list(SITE, 'daily-history');
  const newest = files.filter((f) => f.name.endsWith('.csv.gz')).sort((a, b) => (a.name < b.name ? 1 : -1))[0];
  const body = readFileSync(newest.id); body[body.length - 5] ^= 0xff; writeFileSync(newest.id, body);
  const top = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', mode: 'top_rows', set: 'page' });
  assert.ok(top.warnings.some((w) => w.code === 'CHECKSUM_MISMATCH'));
  assert.equal(top.days.present, 1);
  assert.equal(top.rows[0].clicks, 60);
});

test('a broken saved day is not skipped: the next save replaces it', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  const { files } = await gsc.store.list(SITE, 'daily-history');
  unlinkSync(files.find((f) => f.name.endsWith('.csv.gz')).id);
  const r = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  assert.equal(r.counts.saved, 1);
  const again = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  assert.equal(again.counts.skipped_exists, 1);
});

test('a final day with no row from Google stays out of totals instead of counting as zero', async () => {
  const { gsc } = historyGsc();
  const q = gsc.queryFn;
  gsc.queryFn = async (siteUrl, body) => (body.startDate === '2026-11-29' && body.dataState === 'final' && !(body.dimensions || []).length ? { rows: [] } : q(siteUrl, body));
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-29', endDate: '2026-11-30', sets: ['totals'] });
  const r = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-29', endDate: '2026-11-30' });
  const day = r.rows.find((x) => x.date === '2026-11-29');
  assert.equal(day.dataAvailable, false); assert.equal(day.clicks, null);
  assert.equal(r.totalsOfSavedDays.days, 1); assert.equal(r.totalsOfSavedDays.clicks, 130);
  assert.ok(r.warnings.some((w) => w.code === 'NO_DATA_DAYS'));
});

test('without a final-date boundary, explicit dates are probed and only final dates are saved', async () => {
  const { gsc } = historyGsc({ firstIncomplete: null });
  const q = gsc.queryFn; let probe = null;
  gsc.queryFn = async (siteUrl, body) => ((body.dimensions || []).join() === 'date' && (probe = body) ? { rows: [{ keys: ['2026-11-29'], clicks: 1, impressions: 1 }] } : q(siteUrl, body));
  const r = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-29', endDate: '2026-11-30', sets: ['totals'] });
  assert.equal(r.counts.saved, 1); assert.equal(r.counts.skipped_unsettled, 1);
  assert.ok(r.warnings.some((w) => w.code === 'FINALITY_PROBED'));
  assert.equal(probe.dataState, 'final');
});

test('crawl stats: duplicate imports count once, comparison uses an earlier export, unmeasured days stay out of totals', async () => {
  const { gsc } = historyGsc();
  const snap = (exportDate, sha, daily, fiveXX) => ({ storageSchema: 1, kind: 'crawl-stats', siteUrl: SITE, label: 'app.example.com', exportDate, sourceSha256: sha, importedAt: `${exportDate}T00:00:00Z`, daily,
    response: [{ name: 'Server error (5XX)', share: fiveXX }], hosts: [] });
  const put = (n, o) => gsc.store.create(SITE, 'crawl-stats', n, Buffer.from(JSON.stringify(o)));
  await put('a.json', snap('2026-11-01', 'aaa', [{ date: '2026-10-01', requests: 10, avgResponseMs: 100 }], 0));
  await put('b.json', snap('2026-12-01', 'bbb', [{ date: '2026-11-01', requests: 10, avgResponseMs: 300 }, { date: '2026-11-02', requests: null, avgResponseMs: null }], 0.02));
  await put('c.json', snap('2026-12-01', 'bbb', [{ date: '2026-11-01', requests: 10, avgResponseMs: 300 }], 0.02)); // same export again
  await put('d.json', snap('2026-12-01', 'ccc', [{ date: '2026-11-01', requests: 10, avgResponseMs: 300 }], 0.03)); // re-export same day
  await gsc.store.create(SITE, 'crawl-stats', 'e.json', Buffer.from('not json'));
  const c = await getCrawlStats(gsc, { siteUrl: SITE });
  assert.equal(c.snapshots.count, 3);
  assert.equal(c.latestBreakdown.comparedTo, '2026-11-01');
  assert.equal(c.totals.requests, 20); assert.equal(c.totals.avgResponseMs, 200);
  assert.ok(c.warnings.some((w) => w.code === 'UNMEASURED_DAYS'));
  assert.equal(c.status, 'partial');
});

test('readRef refuses a meta record that points outside the area folder', async () => {
  const s = new LocalStore(tmp('ref-'));
  await assert.rejects(s.readRef(SITE, 'daily-history', { name: '../x' }), (e) => e.reason === 'ref_mismatch');
  const { drive } = fakeDrive({ registry: REG });
  const d = new DriveStore({ driveId: 'D1', drive, now: () => 0 });
  const w = await d.create(SITE, 'logs', 'x.json', Buffer.from('1'));
  await assert.rejects(d.readRef(SITE, 'daily-history', { id: w.id, name: 'x.json' }), (e) => e.reason === 'ref_mismatch');
  await assert.rejects(d.readRef(SITE, 'logs', { id: w.id, name: 'other.json' }), (e) => e.reason === 'ref_mismatch');
  assert.equal((await d.readRef(SITE, 'logs', { id: w.id, name: 'x.json' })).toString(), '1');
});

// ---------- regressions for the storage recheck ----------

import { gzipSync as gz } from 'node:zlib';
import { createHash } from 'node:crypto';
const shaOf = (b) => createHash('sha256').update(b).digest('hex');

test('same-size corruption is not skipped: the next save writes a new version', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  const { files } = await gsc.store.list(SITE, 'daily-history');
  const csv = files.find((f) => f.name.endsWith('.csv.gz'));
  const body = readFileSync(csv.id); body[body.length - 5] ^= 0xff; writeFileSync(csv.id, body);
  const r = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  assert.equal(r.counts.saved, 1);
});

test('a newest CSV with a matching checksum but a bad header or row count falls back to the older version', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'], overwrite: true });
  const { files } = await gsc.store.list(SITE, 'daily-history');
  const newestMeta = files.filter((f) => f.name.endsWith('.meta.json')).sort((a, b) => (a.name < b.name ? 1 : -1))[0];
  const meta = JSON.parse(readFileSync(newestMeta.id, 'utf8'));
  const bad = gz(Buffer.from('nope,clicks\nx,1\n'));
  writeFileSync(join(newestMeta.id, '..', meta.csv.name), bad);
  meta.csv.sha256 = shaOf(bad); meta.csv.bytes = bad.length;
  writeFileSync(newestMeta.id, JSON.stringify(meta));
  const top = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', mode: 'top_rows', set: 'page' });
  assert.ok(top.warnings.some((w) => w.code === 'INVALID_PARTITION'));
  assert.equal(top.rows[0].clicks, 60);
});

test('a CSV that Drive search does not list yet is read by its recorded ID', async () => {
  const { drive } = fakeDrive({ registry: REG });
  const list = drive.files.list;
  drive.files.list = async (p) => { const r = await list(p); r.data.files = r.data.files.filter((f) => !f.name.endsWith('.csv.gz')); return r; };
  const { gsc } = historyGsc();
  gsc.store = new DriveStore({ driveId: 'D1', drive, now: () => 0 });
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  const top = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', mode: 'top_rows', set: 'page' });
  assert.equal(top.rows[0].clicks, 60);
});

test('a verified folder moved to another property is refused after the cache expires', async () => {
  const folder = 'application/vnd.google-apps.folder';
  const reg = { ...REG, properties: [{ siteUrl: SITE, folderId: 'P1', areas: { logs: 'L1' } }] };
  const { drive, files } = fakeDrive({ registry: reg, extraFolders: [{ id: 'L1', name: 'logs', parents: ['P1'], mimeType: folder }] });
  let t = 0;
  const s = new DriveStore({ driveId: 'D1', drive, now: () => t });
  await s.area(SITE, 'logs');
  files.get('L1').parents = ['P9'];
  t = 11 * 60 * 1000;
  await assert.rejects(s.area(SITE, 'logs'), (e) => e.reason === 'registry_invalid');
});

test('a quota error while checking saved days stops the save instead of rewriting them', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  const before = (await gsc.store.list(SITE, 'daily-history')).files.length;
  const read = gsc.store.read.bind(gsc.store);
  gsc.store.read = async (f, site) => { if (f.name.endsWith('.meta.json')) { const e = new Error('quota'); e.code = 'rate_limited'; throw e; } return read(f, site); };
  const r = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  assert.equal(r.counts.failed, 1);
  assert.ok(r.warnings.some((w) => w.code === 'QUOTA_STOP'));
  assert.equal((await gsc.store.list(SITE, 'daily-history')).files.length, before);
});

// ---------- regressions for the second storage recheck ----------

test('a newest CSV with a non-numeric metric falls back to the older version', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'], overwrite: true });
  const { files } = await gsc.store.list(SITE, 'daily-history');
  const newestMeta = files.filter((f) => f.name.endsWith('.meta.json')).sort((a, b) => (a.name < b.name ? 1 : -1))[0];
  const meta = JSON.parse(readFileSync(newestMeta.id, 'utf8'));
  const bad = gz(Buffer.from('page,clicks,impressions,ctr,position\nhttps://app.example.com/a,lots,600,0.1,3\nhttps://app.example.com/b,1,2,0.5,4\n'));
  writeFileSync(join(newestMeta.id, '..', meta.csv.name), bad);
  meta.csv.sha256 = shaOf(bad); meta.csv.bytes = bad.length;
  writeFileSync(newestMeta.id, JSON.stringify(meta));
  const top = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', mode: 'top_rows', set: 'page' });
  assert.ok(top.warnings.some((w) => w.code === 'INVALID_PARTITION' && /malformed/.test(w.message)));
  assert.equal(top.rows[0].clicks, 60);
});

test('a listed version that can no longer be read is skipped, not fatal', async () => {
  const { gsc } = historyGsc();
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'], overwrite: true });
  const read = gsc.store.read.bind(gsc.store);
  let first = null;
  gsc.store.read = async (f, site, o) => {
    if (f.name.endsWith('.meta.json')) { first = first || f.name; if (f.name !== first) { const e = new Error('File not found'); e.code = 404; throw e; } }
    return read(f, site, o);
  };
  const top = await readHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', mode: 'top_rows', set: 'page' });
  assert.equal(top.rows[0].clicks, 60);
  assert.ok(top.warnings.some((w) => w.code === 'INCOMPLETE_PARTITION'));
  const again = await saveDailyHistory(gsc, { siteUrl: SITE, startDate: '2026-11-30', endDate: '2026-11-30', sets: ['page'] });
  assert.equal(again.counts.skipped_exists, 1);
});

test('Drive downloads stop once they pass the read limit', async () => {
  const { drive } = fakeDrive({ registry: REG });
  const s = new DriveStore({ driveId: 'D1', drive, now: () => 0 });
  const w = await s.create(SITE, 'logs', 'big.json', Buffer.alloc(1000));
  const get = drive.files.get;
  drive.files.get = async (p, o) => {
    const r = await get(p, o);
    if (p.alt === 'media' && o?.responseType === 'stream') { const b = Buffer.from(r.data); r.data = (async function* () { for (let i = 0; i < b.length; i += 100) yield b.subarray(i, i + 100); })(); }
    return r;
  };
  await assert.rejects(s.readRef(SITE, 'logs', { id: w.id, name: 'big.json' }, { maxBytes: 500 }), (e) => e.reason === 'too_large');
  assert.equal((await s.read({ id: w.id }, SITE, { maxBytes: 5000 })).length, 1000);
});
