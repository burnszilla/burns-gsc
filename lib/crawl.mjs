// Crawl stats: Google offers no API for the Search Console Crawl Stats report, so this imports the
// report's CSV export ZIPs ("<name>-Crawl-stats-<YYYY-MM-DD>.zip") and keeps the history beyond
// the report's 90-day window. Each import is a write-once snapshot; reads merge snapshots, the
// newest export winning for any date they share.
import { inflateRawSync } from 'node:zlib';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { badRequest, envelope } from './contract.mjs';
import { GscError } from './gsc.mjs';
import { round } from './metrics.mjs';
import { changePoints } from './analysis.mjs';
import { isIsoDate } from './dates.mjs';
import { getStore, requirePropertyAccess, sha256 } from './storage.mjs';
import { parseCsvLine, STORAGE_SCHEMA, TOOL_VERSION } from './history.mjs';

const FILE_RE = /^(.+)-Crawl-stats-(\d{4}-\d{2}-\d{2})(?: \(\d+\))?\.zip$/;
const MAX_ZIP_BYTES = 20 * 1024 * 1024;
const MAX_ENTRY_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 64; // a Crawl Stats export has six CSVs
const MAX_TOTAL_BYTES = 40 * 1024 * 1024; // total unzipped size across the entries read
// The six tables in a Crawl Stats export. Only these are unzipped; anything else is ignored.
const TABLES = [/summary crawl stats chart\.csv$/i, /hosts table\.csv$/i, /response table\.csv$/i, /file type table\.csv$/i, /purpose table\.csv$/i, /googlebot type table\.csv$/i];
const wanted = (name) => TABLES.some((re) => re.test(name));

// ---------- ZIP (stored or deflate entries, via the central directory) ----------

export function readZip(buf, { want = () => true } = {}) {
  if (buf.length < 22) throw new Error('not a zip file');
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('not a zip file');
  const count = buf.readUInt16LE(eocd + 10);
  if (count > MAX_ENTRIES) throw new Error(`zip has ${count} entries; a Crawl Stats export has six`);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map(); let total = 0;
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20); const usize = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28); const xlen = buf.readUInt16LE(p + 30); const clen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    p += 46 + nlen + xlen + clen;
    if (!want(name)) continue;
    if (usize > MAX_ENTRY_BYTES) throw new Error(`zip entry ${name} is too large`);
    if (local + 30 > buf.length || start0(buf, local) + csize > buf.length) throw new Error('corrupt zip entry');
    if (buf.readUInt32LE(local) !== 0x04034b50) throw new Error('corrupt zip entry');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + csize);
    let body;
    if (method === 0) body = Buffer.from(data);
    else if (method === 8) body = inflateRawSync(data, { maxOutputLength: Math.min(MAX_ENTRY_BYTES, MAX_TOTAL_BYTES - total) });
    else throw new Error(`unsupported zip compression ${method}`);
    total += body.length;
    if (total > MAX_TOTAL_BYTES) throw new Error('zip expands past 40 MB');
    out.set(name, body);
  }
  return out;
}

function start0(buf, local) { return local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28); }

function csvRows(text) {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter(Boolean);
  if (!lines.length) return { header: [], rows: [] };
  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  return { header, rows: lines.slice(1).map(parseCsvLine) };
}

const num = (s) => { const v = Number(String(s).replace(/,/g, '')); return Number.isFinite(v) ? v : null; };

/** Parse one Crawl Stats export ZIP into a normalized snapshot. */
export function parseCrawlStatsZip(buf) {
  const entries = readZip(buf, { want: wanted });
  const get = (re) => { for (const [n, b] of entries) if (re.test(n)) return csvRows(b.toString('utf8')); return null; };
  const summary = get(/summary crawl stats chart\.csv$/i);
  if (!summary) throw new Error('no "Summary crawl stats chart.csv" in the ZIP; this is not a Crawl Stats export');
  const col = (h, re) => h.findIndex((x) => re.test(x));
  const h = summary.header;
  const di = col(h, /^date$/i); const ri = col(h, /crawl requests/i); const bi = col(h, /download size/i); const ti = col(h, /response time/i);
  if (di < 0 || ri < 0) throw new Error('unexpected summary columns');
  const daily = summary.rows.filter((r) => isIsoDate(r[di])).map((r) => ({
    date: r[di], requests: num(r[ri]), downloadBytes: bi >= 0 ? num(r[bi]) : null, avgResponseMs: ti >= 0 ? num(r[ti]) : null,
  })).sort((a, b) => (a.date < b.date ? -1 : 1));
  const ratioTable = (re) => {
    const t = get(re);
    if (!t) return null;
    return t.rows.filter((r) => r[0]).map((r) => ({ name: r[0], share: num(r[1]) }));
  };
  const hostsT = get(/hosts table\.csv$/i);
  const hosts = hostsT ? hostsT.rows.filter((r) => r[0]).map((r) => ({ host: r[0], requests: num(r[1]), status: r[2] || null })) : null;
  return {
    daily, hosts,
    response: ratioTable(/response table\.csv$/i),
    fileType: ratioTable(/file type table\.csv$/i),
    purpose: ratioTable(/purpose table\.csv$/i),
    googlebotType: ratioTable(/googlebot type table\.csv$/i),
  };
}

/**
 * One name per crawled host. Search Console reports crawl stats per host, so a root URL-prefix
 * property's export ("https___host_") and a host export ("host") are the same series.
 */
export function canonicalLabel(label) {
  const m = /^https?___([^_/]+)_$/.exec(label);
  return m ? m[1].toLowerCase() : label.toLowerCase();
}

/**
 * Which property a crawl stats export belongs to. Prefix properties are exported under their
 * host; a domain property is exported under its domain or, when filtered, under one host.
 */
export function propertyForLabel(label, siteUrls) {
  // URL-prefix exports name the file after the property with ':' and '/' replaced by '_'.
  const encoded = siteUrls.find((s) => /^https?:\/\//.test(s) && s.replace(/[:/]/g, '_') === label);
  if (encoded) return encoded;
  if (/^https?___/.test(label)) return null;
  // A bare host or domain name comes from a domain property's export (whole domain, or one host
  // selected in the report), so it maps only to the covering sc-domain property.
  const host = label.toLowerCase();
  const domains = siteUrls.filter((s) => s.startsWith('sc-domain:')).map((s) => s.slice(10))
    .filter((d) => host === d || host.endsWith(`.${d}`)).sort((a, b) => b.length - a.length);
  return domains.length ? `sc-domain:${domains[0]}` : null;
}

// ---------- import_crawl_stats ----------

export async function importCrawlStats(gsc, args, { now } = {}) {
  const store = getStore(gsc);
  const source = args.path || join(homedir(), 'Downloads');
  if (!existsSync(source)) throw badRequest(`${source} does not exist.`, 'Pass the path of a Crawl Stats export ZIP or a folder of them.');
  const files = statSync(source).isDirectory()
    ? readdirSync(source).filter((n) => FILE_RE.test(n)).map((n) => join(source, n))
    : [source];
  if (!files.length) throw badRequest(`No Crawl Stats export ZIPs (<name>-Crawl-stats-<date>.zip) in ${source}.`, 'Export the report from Search Console > Settings > Crawl stats > Export, or pass a file path.');
  const nowDate = now?.() || gsc.now();
  const sites = (await gsc.listSites()).map((s) => s.siteUrl);
  const outcomes = []; const indexCache = new Map(); const warnings = [];
  for (const file of files.sort()) {
    const name = basename(file);
    const m = FILE_RE.exec(name);
    const label = m ? m[1] : null; const exportDate = m ? m[2] : null;
    try {
      if (!label) throw badRequest('The file name does not look like a Crawl Stats export.');
      const siteUrl = args.siteUrl || propertyForLabel(label, sites);
      if (!siteUrl) { outcomes.push({ file: name, label, outcome: 'skipped_no_property', message: 'No Search Console property this service account can read covers this host. Pass siteUrl.' }); continue; }
      if (args.siteUrl && propertyForLabel(label, [args.siteUrl]) !== args.siteUrl) throw badRequest(`${label} is not covered by ${args.siteUrl}.`);
      await requirePropertyAccess(gsc, siteUrl);
      const buf = readFileSync(file);
      if (buf.length > MAX_ZIP_BYTES) throw badRequest('The ZIP is larger than 20 MB.');
      const digest = sha256(buf);
      if (!indexCache.has(siteUrl)) indexCache.set(siteUrl, await store.list(siteUrl, 'crawl-stats'));
      const listing = indexCache.get(siteUrl);
      if (listing.files.some((f) => f.name.includes(`~${digest.slice(0, 16)}~`))) { outcomes.push({ file: name, label, siteUrl, outcome: 'skipped_already_imported' }); continue; }
      const parsed = parseCrawlStatsZip(buf);
      const snap = { storageSchema: STORAGE_SCHEMA, toolVersion: TOOL_VERSION, kind: 'crawl-stats', siteUrl, label: canonicalLabel(label), fileLabel: label, exportDate, sourceFile: name, sourceSha256: digest,
        importedAt: nowDate.toISOString(), serviceAccount: gsc.serviceAccount || null, ...parsed };
      const sname = `${label}~${exportDate}~${digest.slice(0, 16)}~${randomUUID().slice(0, 8)}.json`;
      const w = await store.create(siteUrl, 'crawl-stats', sname, Buffer.from(JSON.stringify(snap)), 'application/json');
      listing.files.push({ name: sname, id: w.id });
      outcomes.push({ file: name, label, siteUrl, outcome: 'imported', days: parsed.daily.length, firstDate: parsed.daily[0]?.date ?? null, lastDate: parsed.daily.at(-1)?.date ?? null, location: w.location });
    } catch (e) {
      if (e.reason === 'property_excluded') { outcomes.push({ file: name, label, outcome: 'skipped_excluded', message: e.message }); continue; }
      outcomes.push({ file: name, label, outcome: 'failed', reason: e.reason || e.code || 'error', message: e.message });
    }
  }
  const counts = {};
  for (const o of outcomes) counts[o.outcome] = (counts[o.outcome] || 0) + 1;
  return envelope('import_crawl_stats', { dataSource: 'import', status: counts.failed ? 'partial' : 'ok', source, storage: store.describe(), counts, outcomes, warnings });
}

// ---------- get_crawl_stats ----------

const shareOf = (table, re) => (table || []).filter((r) => re.test(r.name)).reduce((s, r) => s + (r.share || 0), 0);

function breakdownDelta(cur, prev) {
  if (!cur) return null;
  const p = new Map((prev || []).map((r) => [r.name, r.share]));
  return cur.map((r) => ({ name: r.name, share: r.share, previousShare: prev ? (p.get(r.name) ?? 0) : null, change: prev ? round((r.share ?? 0) - (p.get(r.name) ?? 0), 4) : null }));
}

export async function getCrawlStats(gsc, args) {
  const store = getStore(gsc);
  const { siteUrl } = args;
  await requirePropertyAccess(gsc, siteUrl);
  const { files, warnings: lw } = await store.list(siteUrl, 'crawl-stats');
  const warnings = [...lw];
  const snaps = []; const seen = new Set(); let unreadable = 0;
  for (const f of files) {
    if (!f.name.endsWith('.json')) continue;
    let s;
    try { s = JSON.parse((await store.read(f, siteUrl, { maxBytes: 50 * 1024 * 1024 })).toString('utf8')); } catch (e) {
      if (e.code === 'rate_limited' || e.reason === 'google_quota') throw e;
      unreadable++; warnings.push({ code: 'INVALID_SNAPSHOT', message: `Skipped unreadable ${f.name}.` }); continue;
    }
    if (!(s && s.kind === 'crawl-stats' && s.siteUrl === siteUrl && s.storageSchema === STORAGE_SCHEMA && Array.isArray(s.daily) && isIsoDate(s.exportDate))) {
      unreadable++; warnings.push({ code: 'INVALID_SNAPSHOT', message: `Skipped ${f.name}: not a crawl stats snapshot for this property.` }); continue;
    }
    // The same export imported twice (two writers at once) counts once.
    if (s.sourceSha256 && seen.has(s.sourceSha256)) continue;
    if (s.sourceSha256) seen.add(s.sourceSha256);
    snaps.push({ ...s, label: canonicalLabel(s.label) });
  }
  const labels = [...new Set(snaps.map((s) => s.label))].sort();
  if (!snaps.length) {
    return envelope('get_crawl_stats', { dataSource: 'import', status: 'empty', siteUrl, labels, emptyBecause: 'No crawl stats have been imported for this property.', nextStep: 'Run import_crawl_stats on the Crawl Stats export ZIPs.', warnings });
  }
  const label = args.label ? canonicalLabel(args.label) : (labels.length === 1 ? labels[0] : null);
  if (!label) throw badRequest(`This property has crawl stats for several hosts: ${labels.join(', ')}.`, 'Pass label with one of them.');
  if (!labels.includes(label)) throw badRequest(`No crawl stats for ${label}. Available: ${labels.join(', ')}.`);
  const mine = snaps.filter((s) => s.label === label).sort((a, b) => (a.exportDate < b.exportDate ? -1 : a.exportDate > b.exportDate ? 1 : a.importedAt < b.importedAt ? -1 : 1));
  const byDate = new Map();
  for (const s of mine) for (const d of s.daily) byDate.set(d.date, { ...d, fromExport: s.exportDate }); // newest export wins
  let daily = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
  if (args.startDate) daily = daily.filter((d) => d.date >= args.startDate);
  if (args.endDate) daily = daily.filter((d) => d.date <= args.endDate);
  // Gaps between consecutive saved dates.
  const gaps = [];
  for (let i = 1; i < daily.length; i++) {
    const a = Date.parse(`${daily[i - 1].date}T00:00:00Z`); const b = Date.parse(`${daily[i].date}T00:00:00Z`);
    if (b - a > 86400000) gaps.push({ after: daily[i - 1].date, before: daily[i].date, missingDays: (b - a) / 86400000 - 1 });
  }
  if (gaps.length) warnings.push({ code: 'GAPS', message: `${gaps.length} gap(s) in the saved daily history. Import more often than every 90 days to keep it continuous.` });
  const shifts = (metric) => {
    const vals = daily.map((d) => d[metric]);
    if (vals.length < 28 || vals.some((v) => v == null)) return [];
    const r = changePoints(vals, { minSegment: 7 });
    return r.points.map((c) => ({ date: daily[c.index]?.date ?? null, beforeMean: c.beforeMean, afterMean: c.afterMean, relChangePct: c.relChangePct, score: c.score }));
  };
  const latest = mine.at(-1);
  // Compare with the newest export from an earlier date, not a re-export of the same day.
  const previous = [...mine].reverse().find((s) => s.exportDate < latest.exportDate) || null;
  const flags = [];
  const s5xx = shareOf(latest.response, /5\d\d|server error/i);
  if (s5xx >= 0.01) flags.push({ code: 'SERVER_ERRORS', message: `${(s5xx * 100).toFixed(1)}% of crawl requests got a 5xx response in the latest export window.` });
  const robots = shareOf(latest.response, /robots\.txt/i);
  if (robots > 0) flags.push({ code: 'ROBOTS_TXT_FETCH', message: `${(robots * 100).toFixed(2)}% of requests were robots.txt fetch problems.` });
  for (const h of latest.hosts || []) if (h.status && !/no problems/i.test(h.status)) flags.push({ code: 'HOST_STATUS', message: `${h.host}: ${h.status}` });
  // Totals use measured days only; a day without a value is unknown, not zero.
  const measured = (k) => daily.filter((d) => d[k] != null);
  const sum = (k) => { const m = measured(k); return m.length ? m.reduce((s, d) => s + d[k], 0) : null; };
  const timed = daily.filter((d) => d.avgResponseMs != null && d.requests != null);
  const timedReq = timed.reduce((s, d) => s + d.requests, 0);
  const unmeasured = daily.filter((d) => d.requests == null || d.avgResponseMs == null).length;
  if (unmeasured) warnings.push({ code: 'UNMEASURED_DAYS', message: `${unmeasured} day(s) lack a request count or response time and are left out of those totals.` });
  return envelope('get_crawl_stats', {
    dataSource: 'import', status: daily.length ? (unreadable ? 'partial' : 'ok') : 'empty', siteUrl, label, labels,
    window: { startDate: daily[0]?.date ?? null, endDate: daily.at(-1)?.date ?? null, days: daily.length },
    snapshots: { count: mine.length, firstExport: mine[0].exportDate, latestExport: latest.exportDate },
    totals: { requests: sum('requests'), downloadBytes: sum('downloadBytes'), avgResponseMs: timedReq ? round(timed.reduce((s, d) => s + d.avgResponseMs * d.requests, 0) / timedReq, 0) : null, daysMeasured: { requests: measured('requests').length, avgResponseMs: timed.length }, note: 'Average response time is weighted by daily requests over days that report both.' },
    listKey: 'daily', daily, gaps,
    shifts: { requests: shifts('requests'), avgResponseMs: shifts('avgResponseMs') },
    latestBreakdown: {
      exportDate: latest.exportDate, comparedTo: previous?.exportDate ?? null,
      note: "Shares cover the export's whole window (about 90 days), not one day. Changes compare with the previous import.",
      hosts: latest.hosts, response: breakdownDelta(latest.response, previous?.response), fileType: breakdownDelta(latest.fileType, previous?.fileType),
      purpose: breakdownDelta(latest.purpose, previous?.purpose), googlebotType: breakdownDelta(latest.googlebotType, previous?.googlebotType),
    },
    flags,
    warnings,
  });
}

export { FILE_RE as CRAWL_FILE_RE };
