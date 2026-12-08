// Sitemaps and URL Inspection, with write rules for sitemap submission.
import { gunzipSync } from 'node:zlib';
import { lookup } from 'node:dns/promises';
import { lookup as lookupCb } from 'node:dns';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, renameSync, rmdirSync, statSync, openSync, fsyncSync, closeSync } from 'node:fs';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { GscError } from './gsc.mjs';
import { envelope, badRequest } from './contract.mjs';
import { todayPacific } from './dates.mjs';
import { mirrorLog } from './history.mjs';
import { TOOL_VERSION } from './version.mjs';

export const SITEMAP_MAX_BYTES = 50 * 1024 * 1024; // Google's uncompressed sitemap limit
export const SITEMAP_MAX_URLS = 50000;
export const INSPECT_PER_MINUTE = 600; // per property, documented by Google
export const INSPECT_PER_DAY = 2000; // per property, documented by Google
const STALE_DOWNLOAD_DAYS = 14; // local heuristic, not a Google threshold
export const RESUBMIT_WINDOW_HOURS = 24;

// ---------- write rules ----------

/** Write rules from the environment. Writes are off unless explicitly turned on. */
export function writeRulesFromEnv(env = process.env) {
  const dir = env.BURNS_GSC_DATA_DIR || join(homedir(), '.burns-gsc');
  return {
    enabled: /^(on|true|1|yes)$/i.test(env.BURNS_GSC_WRITES || ''),
    sites: (env.BURNS_GSC_WRITE_SITES || '').split(',').map((s) => s.trim()).filter(Boolean),
    logPath: join(dir, 'write-log.jsonl'),
    inspectLogPath: join(dir, 'inspect-log.jsonl'),
    quotaPath: join(dir, 'inspect-quota.json'),
  };
}

/** When a URL-prefix site (Bing uses these) is refused but its domain property is allowed, say so. */
function domainHint(siteUrl, sites) {
  const host = String(siteUrl).match(/^https?:\/\/(?:www\.)?([^/]+)/i)?.[1];
  return host && sites.includes(`sc-domain:${host}`) ? `sc-domain:${host} is allowed, but the allow list matches exact siteUrls, and Bing names sites by URL prefix. Add ${siteUrl} to allow it too. ` : '';
}

export function rules(gsc) { return gsc.writeRules || (gsc.writeRules = writeRulesFromEnv()); }

export function readWriteLog(logPath) {
  if (!logPath || !existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

/** Append one audit entry and fsync it. Throws if it cannot be written. */
export function appendWriteLog(logPath, entry) {
  if (!logPath) return;
  mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
  const fd = openSync(logPath, 'a', 0o600); // owner-only, like the credentials
  try { appendFileSync(fd, `${JSON.stringify(entry)}\n`); fsyncSync(fd); } finally { closeSync(fd); }
}

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const inProcessLocks = new Map();

/**
 * Exclusive lock across this process (promise chain) and other MCP processes (an atomic mkdir).
 * A lock older than 60 seconds is treated as abandoned.
 */
export async function withLock(lockPath, fn) {
  const prev = inProcessLocks.get(lockPath) || Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  inProcessLocks.set(lockPath, prev.then(() => mine));
  await prev;
  try {
    if (!lockPath) return await fn();
    mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + 15000;
    for (;;) {
      try { mkdirSync(lockPath); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        try { if (Date.now() - statSync(lockPath).mtimeMs > 60000) { rmdirSync(lockPath); continue; } } catch { /* raced */ }
        if (Date.now() > deadline) throw new GscError('upstream_error', 'Another burns-gsc process holds the write lock.', { reason: 'lock_timeout', retryable: true, nextStep: 'Retry in a few seconds.' });
        await sleepMs(50);
      }
    }
    try { return await fn(); } finally { try { rmdirSync(lockPath); } catch { /* already gone */ } }
  } finally { release(); }
}

export function checkWriteAllowed(gsc, siteUrl) {
  const r = rules(gsc);
  if (!r.enabled) {
    throw new GscError('forbidden', 'Writes are turned off for this burns-gsc install.', { reason: 'writes_disabled',
      why: 'Sitemap and URL submits change things at Google or Bing, so they are off by default.',
      nextStep: 'Set BURNS_GSC_WRITES=on in the MCP server environment (optionally BURNS_GSC_WRITE_SITES to limit properties), then restart the MCP.' });
  }
  if (r.sites.length && !r.sites.includes(siteUrl)) {
    throw new GscError('forbidden', `Writes are not allowed for ${siteUrl} on this install.`, { reason: 'site_not_allowed',
      why: `BURNS_GSC_WRITE_SITES allows only: ${r.sites.join(', ')}.`,
      nextStep: `${domainHint(siteUrl, r.sites)}Add the property to BURNS_GSC_WRITE_SITES (exact siteUrl) and restart the MCP, or use an allowed property.` });
  }
  return r;
}

// ---------- property scope ----------

/** True when url belongs to the Search Console property siteUrl. */
export function propertyContains(siteUrl, url) {
  let u;
  try { u = new URL(url); } catch { return false; }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password) return false;
  if (siteUrl.startsWith('sc-domain:')) {
    const d = siteUrl.slice('sc-domain:'.length).toLowerCase();
    const h = u.hostname.toLowerCase();
    return h === d || h.endsWith(`.${d}`);
  }
  // Compare parsed, normalized URLs, so /a/../b cannot escape a URL-prefix property.
  let p;
  try { p = new URL(siteUrl); } catch { return false; }
  if (u.protocol !== p.protocol || u.host.toLowerCase() !== p.host.toLowerCase()) return false;
  return u.pathname.startsWith(p.pathname);
}

/** Refuse loopback, private, link-local and other non-public destinations before fetching. */
export function isPublicAddress(ip) {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    // 100.64.0.0/10 is allowed: some corporate proxies and VPNs resolve public sites to synthetic
    // addresses in that range. The fetch is still limited to a property the service
    // account has Full access to, and only counts and problems are returned, never the body.
    return !(a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224);
  }
  const x = ip.toLowerCase();
  if (x.startsWith('::ffff:')) return isPublicAddress(x.slice(7));
  return !(x === '::' || x === '::1' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe8') || x.startsWith('fe9') || x.startsWith('fea') || x.startsWith('feb') || x.startsWith('ff'));
}

export function requireOnProperty(siteUrl, url, what) {
  if (!propertyContains(siteUrl, url)) {
    throw badRequest(`${what} ${url} is not inside the property ${siteUrl}.`,
      siteUrl.startsWith('sc-domain:') ? 'Use an http(s) URL on that domain or a subdomain.' : 'Use a URL that starts with the property URL exactly (scheme, host, and path), or pick the matching property from list_sites.');
  }
}

// ---------- sitemaps (read) ----------

const daysSince = (iso, now) => (iso ? (now.getTime() - new Date(iso).getTime()) / 86400000 : null);

export function normalizeSitemap(s, now) {
  const errors = Number(s.errors ?? 0); const warnings = Number(s.warnings ?? 0);
  const contents = (s.contents || []).map((c) => ({ type: c.type, submitted: c.submitted == null ? null : Number(c.submitted) }));
  const sinceDl = daysSince(s.lastDownloaded, now);
  const flags = [];
  if (errors > 0) flags.push('has_errors');
  if (warnings > 0) flags.push('has_warnings');
  if (s.isPending) flags.push('pending');
  if (!s.lastDownloaded) flags.push('never_downloaded');
  else if (sinceDl > STALE_DOWNLOAD_DAYS) flags.push('stale_download');
  return {
    path: s.path, type: s.type ?? null, isSitemapsIndex: !!s.isSitemapsIndex, isPending: !!s.isPending,
    lastSubmitted: s.lastSubmitted ?? null, lastDownloaded: s.lastDownloaded ?? null,
    daysSinceDownload: sinceDl == null ? null : Math.floor(sinceDl),
    errors, warnings, urlsSubmitted: contents.reduce((n, c) => n + (c.submitted || 0), 0), contents, flags,
  };
}

const FLAG_ORDER = ['has_errors', 'never_downloaded', 'stale_download', 'pending', 'has_warnings'];
const flagRank = (r) => { const i = r.flags.map((f) => FLAG_ORDER.indexOf(f)).filter((i) => i >= 0); return i.length ? Math.min(...i) : FLAG_ORDER.length; };

export async function listSitemaps(gsc, args, { now } = {}) {
  const log = [];
  const at = now?.() || gsc.now();
  if (args.sitemapIndex) requireOnProperty(args.siteUrl, args.sitemapIndex, 'sitemapIndex');
  const raw = await gsc.call(args.siteUrl, 'list sitemaps', () => gsc.api.listSitemaps(args.siteUrl, args.sitemapIndex), log);
  const rows = raw.map((s) => normalizeSitemap(s, at)).sort((a, b) => flagRank(a) - flagRank(b) || (a.path < b.path ? -1 : 1));
  const summary = { sitemaps: rows.length, withErrors: rows.filter((r) => r.errors > 0).length, withWarnings: rows.filter((r) => r.warnings > 0).length,
    pending: rows.filter((r) => r.isPending).length, stale: rows.filter((r) => r.flags.includes('stale_download') || r.flags.includes('never_downloaded')).length,
    urlsSubmitted: rows.reduce((n, r) => n + r.urlsSubmitted, 0) };
  return envelope('list_sitemaps', {
    status: rows.length ? 'ok' : 'empty', siteUrl: args.siteUrl, listKey: 'sitemaps', sortedBy: 'flag severity', thenBy: 'path', summary, sitemaps: rows,
    notes: ['urlsSubmitted counts URLs listed in the sitemaps. Search Console no longer reports indexed counts per sitemap here; use inspect_urls or the Page indexing report.',
      'Child sitemaps of an index are listed only when you pass sitemapIndex.'],
    calls: log,
    ...(rows.length ? {} : { emptyBecause: 'No sitemaps are submitted for this property (or under this sitemap index).', nextStep: 'Submit one with submit_sitemap, or check robots.txt Sitemap lines.' }),
  });
}

export async function getSitemap(gsc, args, { now } = {}) {
  const log = [];
  requireOnProperty(args.siteUrl, args.feedpath, 'Sitemap');
  let raw;
  try {
    raw = await gsc.call(args.siteUrl, 'get sitemap', () => gsc.api.getSitemap(args.siteUrl, args.feedpath), log);
  } catch (e) {
    if (e.status === 404) {
      return envelope('get_sitemap', { status: 'empty', siteUrl: args.siteUrl, feedpath: args.feedpath, sitemap: null, calls: log,
        emptyBecause: 'Search Console has no record of this sitemap for this property.', nextStep: 'Check the exact URL with list_sitemaps, or submit it with submit_sitemap.' });
    }
    throw e;
  }
  return envelope('get_sitemap', { siteUrl: args.siteUrl, feedpath: args.feedpath, sitemap: normalizeSitemap(raw, now?.() || gsc.now()), calls: log });
}

// ---------- sitemap preflight ----------

function userAgentFor() {
  const base = `Mozilla/5.0 (compatible; burns-gsc/${TOOL_VERSION}; +https://github.com/burnszilla/burns-gsc; sitemap preflight)`;
  return base;
}

/** Fetch and check a sitemap before submitting. Returns { ok, problems[], ... }. */
export async function preflightSitemap(gsc, siteUrl, feedpath) {
  const out = { url: feedpath, ok: false, problems: [], warnings: [], httpStatus: null, contentType: null, compressed: false, bytes: null, format: null, urlCount: null, offPropertyUrls: 0, offPropertyExamples: [] };
  const host = new URL(feedpath).hostname.replace(/^\[|\]$/g, '');
  try {
    const addrs = isIP(host) ? [{ address: host }] : await (gsc.lookupFn || ((h) => lookup(h, { all: true })))(host);
    if (!addrs.length || addrs.some((a) => !isPublicAddress(a.address))) {
      out.problems.push(`${host} resolves to a non-public address, so it is not fetched.`);
      return out;
    }
  } catch (e) {
    out.problems.push(`Could not resolve ${host}: ${e.code || e.message}`);
    return out;
  }
  let res;
  try {
    res = await (gsc.sitemapFetchFn || safeFetch)(feedpath, { redirect: 'manual', headers: { 'user-agent': userAgentFor(), accept: 'application/xml,text/xml,text/plain,*/*' }, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    out.problems.push(`Could not fetch the sitemap: ${e.cause?.code || e.name || 'error'} ${e.message}`);
    return out;
  }
  out.httpStatus = res.status; out.contentType = res.headers.get('content-type');
  if (res.status >= 300 && res.status < 400) {
    out.problems.push(`The sitemap redirects (${res.status}) to ${res.headers.get('location') || 'an unknown location'}. Submit the final URL instead.`);
    return out;
  }
  if (res.status !== 200) { out.problems.push(`The sitemap returned HTTP ${res.status}, not 200.`); return out; }
  const declared = Number(res.headers.get('content-length'));
  if (declared > SITEMAP_MAX_BYTES * 2) { out.problems.push(`The response is ${declared} bytes, too large to be a valid sitemap.`); return out; }
  let buf;
  try { buf = await readCapped(res, SITEMAP_MAX_BYTES + 1); } catch (e) {
    out.problems.push(e.message === 'too_large' ? 'The response is over 50 MB, Google\'s limit.' : `Reading the body failed: ${e.name === 'TimeoutError' ? 'timed out after 20 seconds' : e.message}`);
    return out;
  }
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    out.compressed = true;
    try { buf = gunzipSync(buf, { maxOutputLength: SITEMAP_MAX_BYTES + 1 }); } catch (e) {
      out.problems.push(/maxOutputLength|buffer/i.test(e.message) ? 'The uncompressed sitemap is over 50 MB, Google\'s limit.' : `The gzip body could not be decompressed: ${e.message}`);
      return out;
    }
  }
  out.bytes = buf.length;
  if (buf.length > SITEMAP_MAX_BYTES) { out.problems.push('The uncompressed sitemap is over 50 MB, Google\'s limit.'); return out; }
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  const parsed = parseSitemapBody(text);
  if (parsed.problem) { out.problems.push(parsed.problem); return out; }
  out.format = parsed.format;
  const locs = parsed.locs;
  if (out.format === 'sitemapindex') out.childSitemaps = locs.length; else out.urlCount = locs.length;
  const what = out.format === 'sitemapindex' ? 'child sitemaps' : 'URLs';
  if (locs.length === 0) out.problems.push(`The sitemap lists no ${what}.`);
  if (locs.length > SITEMAP_MAX_URLS) out.problems.push(`The sitemap lists ${locs.length} ${what}; Google's limit is 50,000 per file.`);
  const off = locs.filter((l) => !propertyContains(siteUrl, l));
  out.offPropertyUrls = off.length; out.offPropertyExamples = off.slice(0, 5);
  if (off.length) out.warnings.push(`${off.length} of ${locs.length} listed ${what} are outside ${siteUrl}; Search Console ignores them for this property.`);
  out.ok = out.problems.length === 0;
  return out;
}

const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const textOf = (v) => (typeof v === 'string' ? v : typeof v === 'number' ? String(v) : v?.['#text'] != null ? String(v['#text']) : '').trim();

/**
 * Parse a sitemap body structurally. XML must be well-formed; entities are not expanded (no XXE).
 * Page URLs are the <loc> directly under each <url> (or <sitemap> in an index), so image:loc and
 * other extension elements are not counted.
 */
export function parseSitemapBody(text) {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('<')) {
    if (/^https?:\/\//.test(trimmed)) {
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.some((l) => !/^https?:\/\/\S+$/.test(l))) return { problem: 'A text sitemap must contain only absolute URLs, one per line.' };
      return { format: 'text', locs: lines };
    }
    return { problem: 'The body is not a recognized sitemap format (urlset, sitemapindex, RSS, Atom, or a text list of URLs).' };
  }
  if (/^(<\?[\s\S]*?\?>\s*|<!--[\s\S]*?-->\s*)*<!doctype html|<html[\s>]/i.test(trimmed)) return { problem: 'The URL returned an HTML page, not a sitemap.' };
  const valid = XMLValidator.validate(text);
  if (valid !== true) return { problem: `The sitemap is not well-formed XML (line ${valid.err?.line}: ${valid.err?.msg}).` };
  let doc;
  try {
    doc = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@', removeNSPrefix: true, processEntities: false, htmlEntities: false, ignoreDeclaration: true, ignorePiTags: true }).parse(text);
  } catch (e) {
    return { problem: `The sitemap XML could not be parsed safely (${e.message}).` };
  }
  const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");
  const locsUnder = (items) => items.map((i) => decode(textOf(asArray(i?.loc)[0]))).filter(Boolean);
  const roots = Object.keys(doc).filter((k) => !k.startsWith('?') && k !== '#comment');
  if (roots.length !== 1) return { problem: `The XML has ${roots.length} root elements; a sitemap has exactly one.` };
  if (Array.isArray(doc[roots[0]])) return { problem: 'The XML repeats its root element; a sitemap has exactly one root.' };
  if (doc.urlset !== undefined) return { format: 'urlset', locs: locsUnder(asArray(doc.urlset?.url)) };
  if (doc.sitemapindex !== undefined) return { format: 'sitemapindex', locs: locsUnder(asArray(doc.sitemapindex?.sitemap)) };
  if (doc.rss !== undefined) return { format: 'rss', locs: asArray(doc.rss?.channel?.item).map((i) => decode(textOf(asArray(i?.link)[0]))).filter(Boolean) };
  if (doc.feed !== undefined) return { format: 'atom', locs: asArray(doc.feed?.entry).map((e) => decode(String(asArray(e?.link).find((l) => !l?.['@rel'] || l['@rel'] === 'alternate')?.['@href'] ?? ''))).filter(Boolean) };
  return { problem: 'The XML root is not urlset, sitemapindex, rss, or feed.' };
}

/** Non-public destinations are refused at connect time, so a DNS change after the check cannot redirect the fetch. */
function guardedLookup(hostname, options, cb) {
  lookupCb(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return cb(err);
    const bad = addrs.find((a) => !isPublicAddress(a.address));
    if (bad) { const e = new Error(`${hostname} resolved to non-public ${bad.address}`); e.code = 'ENONPUBLIC'; return cb(e); }
    if (options?.all) return cb(null, addrs);
    return cb(null, addrs[0].address, addrs[0].family);
  });
}

/** GET with no redirects, a pinned public address, and a timeout covering the whole body. Returns a fetch Response. */
export function safeFetch(url, { headers = {}, signal, lookupFn = guardedLookup } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const literal = u.hostname.replace(/^\[|\]$/g, '');
    if (lookupFn === guardedLookup && isIP(literal) && !isPublicAddress(literal)) { const e = new Error(`${literal} is not a public address`); e.code = 'ENONPUBLIC'; reject(e); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.request(u, { method: 'GET', headers, lookup: lookupFn, signal }, (res) => {
      const h = new Headers();
      for (const [k, v] of Object.entries(res.headers)) if (v != null) h.set(k, Array.isArray(v) ? v.join(', ') : String(v));
      try {
        const nullBody = [204, 205, 304].includes(res.statusCode) || (res.statusCode >= 300 && res.statusCode < 400);
        if (nullBody) res.resume();
        // Response accepts only 200-599; anything else is reported as a fetch failure.
        if (res.statusCode < 200 || res.statusCode > 599) { res.resume(); throw new Error(`unexpected HTTP status ${res.statusCode}`); }
        resolve(new Response(nullBody ? null : Readable.toWeb(res), { status: res.statusCode, headers: h }));
      } catch (e) { reject(e); }
    });
    req.on('error', reject);
    req.end();
  });
}

async function readCapped(res, cap) {
  if (!res.body?.getReader) { const b = Buffer.from(await res.arrayBuffer()); if (b.length > cap) throw new Error('too_large'); return b; }
  const reader = res.body.getReader(); const parts = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > cap) { await reader.cancel(); throw new Error('too_large'); }
    parts.push(value);
  }
  return Buffer.concat(parts.map((p) => Buffer.from(p)));
}

/** The property must be one this service account can submit to (Owner or Full), checked before any fetch. */
async function requireSubmitPermission(gsc, siteUrl, log) {
  const sites = await gsc.call('(all)', 'list sites (permission check)', () => gsc.listSitesFn(), log);
  const entry = sites.find((s) => s.siteUrl === siteUrl);
  if (!entry) {
    throw new GscError('forbidden', `${siteUrl} is not one of this service account's properties.`, { reason: 'no_property_access',
      why: 'Submission is only attempted on a property listed by list_sites.', nextStep: 'Call list_sites and pass a siteUrl exactly as listed.' });
  }
  if (!['siteOwner', 'siteFullUser'].includes(entry.permissionLevel)) {
    throw new GscError('forbidden', `The service account is ${entry.permissionLevel} on ${siteUrl}; submitting a sitemap needs Owner or Full.`, { reason: 'insufficient_permission',
      why: 'Restricted users can read data and inspect URLs but cannot submit sitemaps.', nextStep: "Ask a property owner to give your Google account (or the service account's email) Full permission in Search Console." });
  }
  return entry.permissionLevel;
}

// ---------- sitemap submit (write) ----------

/** Recent submissions (or in-flight reservations that did not fail) for this sitemap. */
function recentSubmissions(logPath, siteUrl, feedpath, at) {
  const entries = readWriteLog(logPath).filter((e) => e.tool === 'submit_sitemap' && e.siteUrl === siteUrl && e.feedpath === feedpath);
  const failed = new Set(entries.filter((e) => e.outcome === 'failed').map((e) => e.attemptId));
  return entries.filter((e) => (e.outcome === 'submitted' || (e.outcome === 'submitting' && !failed.has(e.attemptId)))
    && at.getTime() - new Date(e.at).getTime() < RESUBMIT_WINDOW_HOURS * 3600000);
}

export async function submitSitemap(gsc, args, { now } = {}) {
  const log = [];
  const at = (now?.() || gsc.now());
  const { siteUrl, feedpath } = args;
  const r = rules(gsc);
  const attemptId = randomUUID();
  let preflight = null;
  const logEntry = (outcome, extra = {}) => appendWriteLog(r.logPath, { at: new Date(gsc.now()).toISOString(), attemptId, tool: 'submit_sitemap', serviceAccount: gsc.serviceAccount ?? null, siteUrl, feedpath, outcome,
    confirm: args.confirm === true, preflightOk: preflight?.ok ?? null, urlCount: preflight?.urlCount ?? null, ...extra });
  // Every refusal is logged, including the guards that run before any network call.
  const refuse = (e) => { try { logEntry(`refused_${e.reason || e.code}`, { message: e.message }); } catch { /* the refusal stands either way */ } return e; };
  let permissionLevel;
  try {
    requireOnProperty(siteUrl, feedpath, 'Sitemap');
    checkWriteAllowed(gsc, siteUrl);
    permissionLevel = await requireSubmitPermission(gsc, siteUrl, log);
  } catch (e) { throw refuse(e); }
  preflight = await preflightSitemap(gsc, siteUrl, feedpath);
  const base = { siteUrl, feedpath, serviceAccount: gsc.serviceAccount ?? null, permissionLevel, preflight, calls: log, attemptId,
    writeRules: { writesEnabled: true, allowedSites: r.sites.length ? r.sites : 'all', confirmRequired: true, resubmitWindowHours: RESUBMIT_WINDOW_HOURS, auditLog: 'local JSONL, fsynced before and after each submit' } };
  if (!preflight.ok) {
    throw refuse(new GscError('bad_request', `Sitemap preflight failed: ${preflight.problems.join(' ')}`, { reason: 'preflight_failed',
      why: 'Submitting a sitemap Google cannot read adds an error to Search Console and does not help crawling.', nextStep: 'Fix the problems listed, then run submit_sitemap again.' }));
  }
  // Check-and-reserve under a lock, so concurrent calls (in this process or another) cannot both pass the repeat guard.
  const lockPath = r.logPath ? `${r.logPath}.lock` : null;
  const reserved = await withLock(lockPath, async () => {
    const recent = recentSubmissions(r.logPath, siteUrl, feedpath, at);
    if (recent.length && !args.resubmit) {
      throw refuse(new GscError('bad_request', `This sitemap was submitted through burns-gsc at ${recent.at(-1).at}, less than ${RESUBMIT_WINDOW_HOURS} hours ago.`, { reason: 'recently_submitted',
        why: 'Resubmitting an unchanged sitemap does not make Google crawl faster.', nextStep: 'Pass resubmit: true if the sitemap changed materially.' }));
    }
    if (args.confirm !== true) { logEntry('dry_run'); return false; }
    // The reservation must be durable before Google is called; if it cannot be written, nothing is submitted.
    try { logEntry('submitting'); } catch (e) {
      throw new GscError('upstream_error', `The audit log could not be written (${e.code || e.message}), so nothing was submitted.`, { reason: 'audit_log_unwritable', nextStep: 'Fix the log location (BURNS_GSC_DATA_DIR) or free disk space, then retry.' });
    }
    return true;
  });
  const mirror = (outcome, extra = {}) => mirrorLog(gsc, siteUrl, 'sitemap', { at: new Date(gsc.now()).toISOString(), attemptId, tool: 'submit_sitemap', serviceAccount: gsc.serviceAccount ?? null, siteUrl, feedpath, outcome, urlCount: preflight?.urlCount ?? null, ...extra });
  if (!reserved) {
    const mw = await mirror('dry_run');
    return envelope('submit_sitemap', { ...base, action: 'dry_run', submitted: false, nextStep: 'Preflight passed. Call submit_sitemap again with confirm: true to submit.', ...(mw ? { warnings: [mw] } : {}) });
  }
  try {
    await gsc.call(siteUrl, 'submit sitemap', () => gsc.api.submitSitemap(siteUrl, feedpath), log);
  } catch (e) {
    // Only a definite refusal releases the reservation. A network failure or server error may have
    // been accepted by Google, so it is logged as uncertain and still blocks repeats for 24 hours.
    const definite = ['bad_request', 'forbidden', 'rate_limited'].includes(e.code) || (e.status >= 400 && e.status < 500 && e.status !== 408);
    try { logEntry(definite ? 'failed' : 'uncertain', { error: e.code, reason: e.reason ?? null }); } catch { /* the reservation stays */ }
    if (!definite) e.nextStep = 'Google may have accepted it. Check list_sitemaps before retrying; a retry within 24 hours needs resubmit: true.';
    await mirror(definite ? 'failed' : 'uncertain', { error: e.code, reason: e.reason ?? null });
    throw e;
  }
  // Google accepted it. From here the result is submitted: true whatever else fails.
  const warnings = preflight.warnings.map((m) => ({ code: 'SITEMAP_PREFLIGHT', message: m }));
  try { logEntry('submitted'); } catch (e) {
    warnings.push({ code: 'AUDIT_LOG_INCOMPLETE', message: `Google accepted the sitemap, but the "submitted" audit entry could not be written (${e.code || e.message}). The earlier "submitting" entry still blocks repeats.` });
  }
  let after = null;
  try { after = normalizeSitemap(await gsc.call(siteUrl, 'confirm sitemap', () => gsc.api.getSitemap(siteUrl, feedpath), log), at); } catch {
    warnings.push({ code: 'SUBMIT_UNCONFIRMED', message: 'Google accepted the submission, but reading it back failed. Check list_sitemaps shortly.' });
  }
  const mw = await mirror('submitted');
  if (mw) warnings.push(mw);
  // Listed is not processed: Google downloads and parses the file later.
  return envelope('submit_sitemap', { ...base, action: 'submitted', submitted: true, sitemap: after, warnings,
    note: 'Google processes submitted sitemaps on its own schedule. isPending stays true until it downloads the file.' });
}

// ---------- URL inspection ----------

const INDEXED_COVERAGE = /^(Submitted and indexed|Indexed, not submitted in sitemap|Indexed)/i;

export function normalizeInspection(url, r, now, { staleDays = 90 } = {}) {
  const ix = r?.indexStatusResult || {};
  const rich = r?.richResultsResult || null;
  const flags = [];
  // PASS (and the legacy PARTIAL) are indexed; FAIL and NEUTRAL are not; anything else is unknown, never "not indexed".
  const indexed = ['PASS', 'PARTIAL'].includes(ix.verdict) || INDEXED_COVERAGE.test(ix.coverageState || '') ? true
    : ['FAIL', 'NEUTRAL'].includes(ix.verdict) ? false : null;
  if (indexed === false) flags.push('not_indexed');
  if (indexed === null) flags.push('index_state_unknown');
  if (ix.googleCanonical && ix.userCanonical && ix.googleCanonical !== ix.userCanonical) flags.push('canonical_mismatch');
  if (ix.robotsTxtState === 'DISALLOWED') flags.push('blocked_by_robots');
  if (['BLOCKED_BY_META_TAG', 'BLOCKED_BY_HTTP_HEADER'].includes(ix.indexingState)) flags.push('noindex');
  if (ix.pageFetchState && !['SUCCESSFUL', 'PAGE_FETCH_STATE_UNSPECIFIED'].includes(ix.pageFetchState)) flags.push('fetch_error');
  const crawlAge = daysSince(ix.lastCrawlTime, now);
  if (!ix.lastCrawlTime) flags.push('no_crawl_recorded'); // no successful crawl on record, not "never attempted"
  else if (crawlAge > staleDays) flags.push('stale_crawl');
  if (rich && ['FAIL', 'PARTIAL'].includes(rich.verdict)) flags.push('rich_result_issues');
  return {
    url, indexed, verdict: ix.verdict ?? null, coverageState: ix.coverageState ?? null, indexingState: ix.indexingState ?? null,
    robotsTxtState: ix.robotsTxtState ?? null, pageFetchState: ix.pageFetchState ?? null,
    lastCrawlTime: ix.lastCrawlTime ?? null, daysSinceCrawl: crawlAge == null ? null : Math.floor(crawlAge), crawledAs: ix.crawledAs ?? null,
    googleCanonical: ix.googleCanonical ?? null, userCanonical: ix.userCanonical ?? null,
    sitemaps: ix.sitemap || [], referringUrls: ix.referringUrls || [],
    richResults: rich ? { verdict: rich.verdict ?? null, types: (rich.detectedItems || []).map((d) => ({ type: d.richResultType, items: (d.items || []).length,
      issues: (d.items || []).flatMap((i) => (i.issues || []).map((x) => ({ severity: x.severity, message: x.issueMessage }))) })) } : null,
    inspectionResultLink: r?.inspectionResultLink ?? null, retrievedAt: now.toISOString(), flags,
  };
}

/**
 * Per-property URL Inspection quota guard (600/min, 2,000/day Pacific). The count lives in a file that is
 * re-read and rewritten under a lock on every attempt, so separate MCP processes share it.
 */
class InspectQuota {
  constructor(path, now) { this.path = path; this.now = now; this.mem = {}; }
  read() {
    if (!this.path) return this.mem;
    try { return existsSync(this.path) ? JSON.parse(readFileSync(this.path, 'utf8')) : {}; } catch { return {}; }
  }
  write(state) {
    if (!this.path) { this.mem = state; return; }
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 }); renameSync(tmp, this.path);
  }
  used(site) { const s = this.read()[site]; return s && s.day === todayPacific(this.now()) ? s.count : 0; }
  /** Reserve one call. Returns null, or 'day' / 'minute' when the quota is exhausted. */
  async take(site) {
    return withLock(this.path ? `${this.path}.lock` : null, async () => {
      const state = this.read(); const t = this.now().getTime(); const day = todayPacific(this.now());
      const prevState = state[site] || {};
      // The daily count resets at midnight Pacific; the rolling minute window does not.
      const cur = prevState.day === day ? prevState : { day, count: 0, minute: prevState.minute || [] };
      cur.minute = (cur.minute || []).filter((x) => t - x < 60000);
      if (cur.count >= INSPECT_PER_DAY) return 'day';
      if (cur.minute.length >= INSPECT_PER_MINUTE) return 'minute';
      cur.count += 1; cur.minute.push(t); state[site] = cur;
      this.write(state);
      return null;
    });
  }
}

function quota(gsc) { return gsc.inspectQuota || (gsc.inspectQuota = new InspectQuota(rules(gsc).quotaPath, () => gsc.now())); }

async function inspectOne(gsc, siteUrl, url, args, log) {
  // Quota is reserved per attempt, inside the retry loop, so retries are counted too.
  const r = await gsc.call(siteUrl, `inspect ${url}`, async () => {
    const q = await quota(gsc).take(siteUrl);
    if (q) {
      throw new GscError('rate_limited', q === 'day' ? `The URL Inspection daily quota (${INSPECT_PER_DAY} per property) is used up for ${siteUrl}.` : `The URL Inspection per-minute quota (${INSPECT_PER_MINUTE} per property) is reached.`,
        { reason: q === 'day' ? 'inspect_daily_quota' : 'inspect_minute_quota', retryable: q === 'minute', why: 'Google limits URL Inspection API calls per property.', nextStep: q === 'day' ? 'Retry after midnight Pacific.' : 'Wait a minute and retry.' });
    }
    return gsc.api.inspect(siteUrl, url, args.languageCode);
  }, log, { retryQuota: false });
  return normalizeInspection(url, r, gsc.now(), { staleDays: args.staleDays ?? 90 });
}

export async function inspectUrl(gsc, args) {
  const log = [];
  requireOnProperty(args.siteUrl, args.url, 'URL');
  const row = await inspectOne(gsc, args.siteUrl, args.url, args, log);
  return envelope('inspect_url', { siteUrl: args.siteUrl, result: row, quota: { usedToday: quota(gsc).used(args.siteUrl), dailyLimit: INSPECT_PER_DAY }, calls: log,
    notes: ['This is Google\'s indexed view of the URL, not a live test. The API cannot request indexing.',
      'stale_crawl (default 90 days) is a local heuristic. sitemaps lists only the sitemaps Google associates with the URL, which may be incomplete.'] });
}

export async function inspectUrls(gsc, args) {
  const log = [];
  const seen = new Set(); const urls = []; const rejected = [];
  for (const u of args.urls) {
    if (seen.has(u)) continue; seen.add(u);
    if (propertyContains(args.siteUrl, u)) urls.push(u); else rejected.push({ url: u, reason: 'not inside the property' });
  }
  const results = new Array(urls.length); const errors = []; let stop = null; const refused = new Map();
  let next = 0;
  const concurrency = Math.min(args.concurrency ?? 3, 5);
  const worker = async () => {
    while (!stop && next < urls.length) {
      const i = next++;
      try { results[i] = await inspectOne(gsc, args.siteUrl, urls[i], args, log); } catch (e) {
        // Quota and access failures stop the batch; this URL and the rest are reported as not inspected.
        if (e.code === 'rate_limited' || e.code === 'forbidden') { stop ||= e; refused.set(urls[i], e.reason || e.code); return; }
        errors.push({ url: urls[i], code: e.code, reason: e.reason ?? null, message: e.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
  if (stop && stop.code === 'forbidden' && !results.some(Boolean)) throw stop;
  const done = results.filter(Boolean);
  const notInspected = urls.filter((u, i) => !results[i] && !errors.some((e) => e.url === u))
    .map((u) => ({ url: u, reason: refused.has(u) ? `attempt refused: ${refused.get(u)}` : 'not attempted after the batch stopped' }));
  const count = (key) => done.reduce((m, r) => { const k = r[key] ?? 'unknown'; m[k] = (m[k] || 0) + 1; return m; }, {});
  const flagCounts = done.reduce((m, r) => { for (const f of r.flags) m[f] = (m[f] || 0) + 1; return m; }, {});
  const warnings = [];
  if (stop) warnings.push({ code: stop.code === 'rate_limited' ? 'INSPECT_QUOTA' : 'INSPECT_STOPPED', message: `${stop.message} ${notInspected.length} URL(s) were not inspected.` });
  if (rejected.length) warnings.push({ code: 'URLS_OUTSIDE_PROPERTY', message: `${rejected.length} URL(s) are outside ${args.siteUrl} and were skipped without using quota.` });
  const rank = (r) => (r.flags.includes('noindex') || r.flags.includes('blocked_by_robots') ? 0 : r.flags.includes('fetch_error') ? 1 : r.flags.includes('not_indexed') ? 2 : r.flags.includes('canonical_mismatch') ? 3 : r.flags.length ? 4 : 5);
  done.sort((a, b) => rank(a) - rank(b) || (a.url < b.url ? -1 : 1));
  const logRecord = { at: new Date(gsc.now()).toISOString(), tool: 'inspect_urls', serviceAccount: gsc.serviceAccount ?? null, siteUrl: args.siteUrl,
    inspected: done.length, errors: errors.length, notInspected: notInspected.length, stopped: stop ? (stop.reason || stop.code) : null,
    results: done.map((r) => ({ url: r.url, verdict: r.verdict ?? null, coverageState: r.coverageState ?? null, indexed: r.indexed ?? null, flags: r.flags })) };
  if (done.length || errors.length) {
    try { appendWriteLog(rules(gsc).inspectLogPath, logRecord); } catch (e) { warnings.push({ code: 'INSPECT_LOG_FAILED', message: `The local inspection log could not be written: ${e.code || e.message}` }); }
    const mw = await mirrorLog(gsc, args.siteUrl, 'inspection', logRecord);
    if (mw) warnings.push(mw);
  }
  return envelope('inspect_urls', {
    status: stop || errors.length ? 'partial' : done.length ? 'ok' : 'empty', siteUrl: args.siteUrl,
    summary: { requested: args.urls.length, unique: seen.size, inspected: done.length, indexed: done.filter((r) => r.indexed).length, errors: errors.length, notInspected: notInspected.length, rejected: rejected.length,
      byVerdict: count('verdict'), byCoverageState: count('coverageState'), byFlag: flagCounts },
    listKey: 'results', sortedBy: 'issue severity (noindex/robots, fetch error, not indexed, canonical mismatch, other flags, clean)', thenBy: 'url',
    results: done, errors, notInspected, rejected, quota: { usedToday: quota(gsc).used(args.siteUrl), dailyLimit: INSPECT_PER_DAY, perMinute: INSPECT_PER_MINUTE },
    warnings, calls: log,
    notes: ['Results are Google\'s indexed view, not a live test. The per-property quota is tracked locally, so other tools using the same property also spend it; the project-wide limit is 15,000 per minute and 10,000,000 per day.'],
    ...(done.length || stop || errors.length ? {} : { emptyBecause: 'No URLs inside the property were given.', nextStep: 'Pass URLs that start with the property URL.' }),
  });
}

// ---------- URL submission through the Indexing API (write) ----------

export const INDEXING_DAILY_DEFAULT = 200; // Google's default publish quota per Cloud project per day
export const INDEXING_BATCH_MAX = 100;
const INDEXING_NOTE = 'Google documents the Indexing API for pages with JobPosting or BroadcastEvent (livestream) structured data. For other pages Google may accept the notification and still not crawl sooner; a sitemap and internal links remain the main way Google finds pages.';

function indexingDailyLimit(env = process.env) {
  const n = Number(env.BURNS_GSC_INDEXING_DAILY_LIMIT);
  return Number.isInteger(n) && n > 0 ? n : INDEXING_DAILY_DEFAULT;
}

/** Notifications sent today (Pacific, when Google's quota resets) and recent ones per URL, from the audit log. */
function indexingHistory(logPath, at) {
  const entries = readWriteLog(logPath).filter((e) => e.tool === 'submit_urls');
  const failed = new Set(entries.filter((e) => e.outcome === 'failed').map((e) => `${e.attemptId} ${e.url}`));
  const live = entries.filter((e) => e.outcome === 'submitted' || (e.outcome === 'submitting' && !failed.has(`${e.attemptId} ${e.url}`)));
  const today = todayPacific(at);
  const usedToday = new Set(live.filter((e) => todayPacific(new Date(e.at)) === today).map((e) => `${e.attemptId} ${e.url}`)).size;
  const recent = (url, type) => live.find((e) => e.url === url && e.type === type && at.getTime() - new Date(e.at).getTime() < RESUBMIT_WINDOW_HOURS * 3600000) || null;
  return { usedToday, recent };
}

/** The Indexing API only accepts notifications from a verified owner of the property. */
async function requireOwner(gsc, siteUrl, log) {
  const sites = await gsc.call('(all)', 'list sites (permission check)', () => gsc.listSitesFn(), log);
  const entry = sites.find((s) => s.siteUrl === siteUrl);
  if (!entry) {
    throw new GscError('forbidden', `${siteUrl} is not one of this account's properties.`, { reason: 'no_property_access',
      why: 'URLs are only submitted for a property listed by list_sites.', nextStep: 'Call list_sites and pass a siteUrl exactly as listed.' });
  }
  if (entry.permissionLevel !== 'siteOwner') {
    throw new GscError('forbidden', `This account is ${entry.permissionLevel} on ${siteUrl}; the Indexing API needs Owner.`, { reason: 'insufficient_permission',
      why: 'Google accepts Indexing API notifications only from a verified owner of the property.', nextStep: "A property owner adds this account (or the service account's email) as an Owner in Search Console > Settings > Users and permissions." });
  }
  return entry.permissionLevel;
}

export async function submitUrls(gsc, args, { now } = {}) {
  const log = [];
  const at = (now?.() || gsc.now());
  const { siteUrl } = args;
  const type = args.type || 'URL_UPDATED';
  const urls = [...new Set(args.urls || [])];
  const r = rules(gsc);
  const attemptId = randomUUID();
  const limit = indexingDailyLimit();
  const logEntry = (outcome, extra = {}) => appendWriteLog(r.logPath, { at: new Date(gsc.now()).toISOString(), attemptId, tool: 'submit_urls', serviceAccount: gsc.serviceAccount ?? null, siteUrl, type, outcome, confirm: args.confirm === true, ...extra });
  const refuse = (e) => { try { logEntry(`refused_${e.reason || e.code}`, { message: e.message, urlCount: urls.length }); } catch { /* the refusal stands either way */ } return e; };
  let permissionLevel;
  try {
    if (!urls.length) throw badRequest('Pass at least one URL in urls.', 'Add the page URLs to notify Google about.');
    if (urls.length > INDEXING_BATCH_MAX) throw badRequest(`At most ${INDEXING_BATCH_MAX} URLs per call; got ${urls.length}.`, 'Split the list into batches of 100.');
    for (const u of urls) requireOnProperty(siteUrl, u, 'URL');
    checkWriteAllowed(gsc, siteUrl);
    permissionLevel = await requireOwner(gsc, siteUrl, log);
  } catch (e) { throw refuse(e); }

  const lockPath = r.logPath ? `${r.logPath}.lock` : null;
  const plan = await withLock(lockPath, async () => {
    const h = indexingHistory(r.logPath, at);
    const skipped = []; const send = [];
    for (const url of urls) {
      const prev = h.recent(url, type);
      if (prev && !args.resubmit) skipped.push({ url, reason: 'recently_submitted', lastSubmitted: prev.at });
      else send.push(url);
    }
    const remaining = Math.max(0, limit - h.usedToday);
    const overQuota = send.splice(remaining);
    for (const url of overQuota) skipped.push({ url, reason: 'daily_quota', detail: `${h.usedToday} of ${limit} notifications already sent today (Pacific).` });
    if (args.confirm !== true) { logEntry('dry_run', { urlCount: urls.length, wouldSend: send.length }); return { send, skipped, dry: true, usedToday: h.usedToday }; }
    // Reserve every URL durably before Google is called; if the log cannot be written, nothing is sent.
    try { for (const url of send) logEntry('submitting', { url }); } catch (e) {
      throw new GscError('upstream_error', `The audit log could not be written (${e.code || e.message}), so nothing was submitted.`, { reason: 'audit_log_unwritable', nextStep: 'Fix the log location (BURNS_GSC_DATA_DIR) or free disk space, then retry.' });
    }
    return { send, skipped, dry: false, usedToday: h.usedToday };
  });

  const base = { siteUrl, type, serviceAccount: gsc.serviceAccount ?? null, permissionLevel, attemptId, calls: log,
    quota: { dailyLimit: limit, usedBeforeThisCall: plan.usedToday, resetsAt: 'midnight Pacific' },
    writeRules: { writesEnabled: true, allowedSites: r.sites.length ? r.sites : 'all', confirmRequired: true, resubmitWindowHours: RESUBMIT_WINDOW_HOURS, auditLog: 'local JSONL, fsynced before and after each notification' },
    note: INDEXING_NOTE };
  const warnings = [{ code: 'INDEXING_API_SCOPE', message: INDEXING_NOTE }];
  if (plan.dry) {
    return envelope('submit_urls', { ...base, action: 'dry_run', submitted: [], wouldSubmit: plan.send, skipped: plan.skipped, warnings,
      nextStep: plan.send.length ? `Call submit_urls again with confirm: true to send ${plan.send.length} notification(s).` : 'Nothing to send.' });
  }
  const submitted = []; const failed = [];
  for (let i = 0; i < plan.send.length; i++) {
    const url = plan.send[i];
    try {
      const meta = await gsc.call(siteUrl, `indexing publish ${type}`, () => gsc.api.publishUrl(url, type), log);
      try { logEntry('submitted', { url }); } catch { warnings.push({ code: 'AUDIT_LOG_INCOMPLETE', message: `Google accepted ${url}, but the "submitted" entry could not be written. The "submitting" entry still counts against the quota and blocks repeats.` }); }
      submitted.push({ url, notifyTime: meta?.urlNotificationMetadata?.latestUpdate?.notifyTime || meta?.urlNotificationMetadata?.latestRemove?.notifyTime || null });
    } catch (e) {
      const definite = ['bad_request', 'forbidden'].includes(e.code) || (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429);
      try { logEntry(definite ? 'failed' : 'uncertain', { url, error: e.code, reason: e.reason ?? null }); } catch { /* the reservation stays */ }
      failed.push({ url, code: e.code, reason: e.reason ?? null, message: e.message, nextStep: e.nextStep ?? null });
      if (e.code === 'rate_limited' || e.reason === 'api_not_enabled' || e.reason === 'insufficient_scope' || e.code === 'forbidden') {
        // Stop the batch: the rest would fail the same way. Release their reservations.
        for (const rest of plan.send.slice(i + 1)) { try { logEntry('failed', { url: rest, error: 'not_attempted', reason: e.reason ?? e.code }); } catch { /* best effort */ } plan.skipped.push({ url: rest, reason: 'not_attempted', detail: `Stopped after ${e.code}.` }); }
        break;
      }
    }
  }
  const status = failed.length || plan.skipped.length ? 'partial' : 'ok';
  return envelope('submit_urls', { ...base, status, action: 'submitted', submitted, failed, skipped: plan.skipped, warnings });
}

/** What Google last received through the Indexing API for each URL (read only). */
export async function getUrlSubmissionStatus(gsc, args) {
  const log = [];
  const { siteUrl } = args;
  const urls = [...new Set(args.urls || [])];
  if (!urls.length || urls.length > INDEXING_BATCH_MAX) throw badRequest(`Pass 1 to ${INDEXING_BATCH_MAX} URLs.`, 'Split longer lists.');
  for (const u of urls) requireOnProperty(siteUrl, u, 'URL');
  // Our own record of what submit_urls sent. Google's metadata lookup can return 404 even after
  // a successful submit, so "Google has no record" must not be reported as "never submitted".
  let sentLog = [];
  try { sentLog = readWriteLog(rules(gsc).logPath).filter((e) => e.tool === 'submit_urls' && e.outcome === 'submitted' && e.siteUrl === siteUrl); } catch { /* status still works without the log */ }
  const lastSent = (url, type) => sentLog.filter((e) => e.url === url && e.type === type).map((e) => e.at).sort().pop() || null;
  const results = [];
  for (const url of urls) {
    const localLog = { lastUpdateSent: lastSent(url, 'URL_UPDATED'), lastRemoveSent: lastSent(url, 'URL_DELETED') };
    const sentHere = localLog.lastUpdateSent || localLog.lastRemoveSent;
    try {
      const m = await gsc.call(siteUrl, 'indexing metadata', () => gsc.api.getUrlNotification(url), log);
      results.push({ url, latestUpdate: m?.latestUpdate?.notifyTime || null, latestRemove: m?.latestRemove?.notifyTime || null, localLog });
    } catch (e) {
      if (e.status === 404 || e.code === 'not_found') {
        results.push({ url, latestUpdate: null, latestRemove: null, localLog,
          note: sentHere
            ? `Google accepted a submit_urls notification from this computer at ${sentHere}, but its lookup has no record of it. Google does not always keep one, especially for pages that are not job postings or livestreams. The submit itself succeeded.`
            : 'No Indexing API notification on record at Google, and none sent from this computer.' });
        continue;
      }
      throw e;
    }
  }
  return envelope('get_url_submission_status', { siteUrl, results, calls: log,
    note: 'latestUpdate/latestRemove are what Google reports; localLog is what submit_urls sent from this computer. Neither says whether a page is indexed. Use inspect_url for index status.' });
}
