// Live QA for the tools qa-live.mjs does not cover: lost queries, one-call reports, Google vs Bing,
// Core Web Vitals, GA4 and Bing. Read-only: no submit, save or import tool is called.
// Usage: QA_SITES="https://example.com/,sc-domain:example.org" node test/qa-extra.mjs
// Bing and CrUX keys come from BURNS_GSC_BING_API_KEY and BURNS_GSC_CRUX_API_KEY when set.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { google } from 'googleapis';
import { fileURLToPath } from 'node:url';
import { loadCredentials, SCOPES } from '../lib/auth.mjs';

const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
const SITES = (process.env.QA_SITES || '').split(',').map((s) => s.trim()).filter(Boolean);
if (!SITES.length) { console.log('Set QA_SITES to one or more Search Console properties.'); process.exit(1); }
let pass = 0; let fail = 0; let skip = 0;
const rec = (area, ok, msg, detail) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} [${area}] ${msg}${!ok && detail !== undefined ? ' :: ' + JSON.stringify(detail).slice(0, 500) : ''}`); };
const skipped = (area, msg) => { skip++; console.log(`SKIP [${area}] ${msg}`); };

const auth = loadCredentials().client([SCOPES.read]);
const wm = google.searchconsole({ version: 'v1', auth });
const raw = async (siteUrl, body) => (await wm.searchanalytics.query({ siteUrl, requestBody: body })).data;

const transport = new StdioClientTransport({ command: 'node', args: [SERVER], env: { ...process.env }, stderr: 'pipe' });
let stderr = ''; transport.stderr?.on('data', (d) => { stderr += d; });
const client = new Client({ name: 'qa-extra', version: '0' });
await client.connect(transport);
await client.listTools();

// Walk a response for values a reader could misquote.
function badValues(o, path = '$', out = []) {
  if (typeof o === 'number' && !Number.isFinite(o)) out.push(`${path}=${o}`);
  else if (typeof o === 'string' && /\b(NaN|undefined|Infinity|\[object Object\])\b/.test(o)) out.push(`${path} has "${o.slice(0, 80)}"`);
  else if (Array.isArray(o)) o.forEach((v, i) => badValues(v, `${path}[${i}]`, out));
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) badValues(v, `${path}.${k}`, out);
  return out;
}

const NOT_CONFIGURED = /not_configured|credentials_missing|BING_API_KEY|CRUX_API_KEY|scope|analytics/i;
async function call(name, args, { allowUnconfigured = false } = {}) {
  let r;
  try { r = await client.callTool({ name, arguments: args }); } catch (e) { rec(name, false, `threw over MCP: ${e.message}`); return null; }
  const text = (r.content || []).map((c) => c.text).join('\n');
  if (r.isError) {
    if (allowUnconfigured && NOT_CONFIGURED.test(text)) { skipped(name, `not configured here: ${text.slice(0, 120)}`); return null; }
    rec(name, false, 'returned an error', text.slice(0, 400));
    return null;
  }
  const s = r.structuredContent;
  rec(name, !!s, 'has structuredContent');
  if (!s) return null;
  const bad = badValues(s);
  rec(name, bad.length === 0, 'no NaN, Infinity or undefined in the response', bad.slice(0, 5));
  rec(name, Array.isArray(s.warnings), 'has a warnings array');
  rec(name, !/—/.test(text), 'no em dash in the text');
  return s;
}

for (const site of SITES) {
  console.log(`\n=== ${site}`);
  // find_lost_queries, then each listed key checked against the raw API.
  for (const dimension of ['query', 'page']) {
    const L = await call('find_lost_queries', { siteUrl: site, dimension, limit: 10 });
    if (!L) continue;
    const listed = [...L.clicksToZero, ...L.notObserved];
    if (L.counts.clicksToZero <= 10 && L.counts.notObserved <= 10) {
      const sum = listed.reduce((n, r) => n + r.comparison.clicks, 0);
      rec('find_lost_queries', sum === L.comparisonClicksOnLostKeys, `${dimension}: comparisonClicksOnLostKeys equals the listed keys' clicks (${sum})`, { sum, reported: L.comparisonClicksOnLostKeys });
    }
    for (const r of listed.slice(0, 4)) {
      const key = r[dimension];
      const cur = await raw(site, { startDate: L.window?.startDate ?? L.startDate, endDate: L.window?.endDate ?? L.endDate, dimensions: [dimension], type: L.searchType || 'web', dimensionFilterGroups: [{ filters: [{ dimension, operator: 'equals', expression: key }] }], rowLimit: 10 });
      const c = (cur.rows || []).reduce((n, x) => n + x.clicks, 0);
      rec('find_lost_queries', c === 0, `${dimension} "${String(key).slice(0, 60)}" (${r.evidence}) has 0 clicks now in the raw API`, { rawClicks: c });
      const prev = await raw(site, { startDate: L.comparison?.startDate ?? L.comparisonStartDate, endDate: L.comparison?.endDate ?? L.comparisonEndDate, dimensions: [dimension], type: L.searchType || 'web', dimensionFilterGroups: [{ filters: [{ dimension, operator: 'equals', expression: key }] }], rowLimit: 10 });
      const p = (prev.rows || []).reduce((n, x) => n + x.clicks, 0);
      rec('find_lost_queries', p === r.comparison.clicks, `${dimension} "${String(key).slice(0, 60)}" comparison clicks match the raw API (${p})`, { raw: p, reported: r.comparison.clicks });
    }
    // A tiny scan budget must never inflate the lost counts.
    const T = await call('find_lost_queries', { siteUrl: site, dimension, scanBudget: 5 });
    if (T && T.fetch.current.stopReason === 'scan_budget' && T.fetch.current.clickFloor > 0) {
      rec('find_lost_queries', T.notObserved.length === 0 && T.warnings.some((w) => w.code === 'CURRENT_READ_CUT'), `${dimension}: scanBudget 5 leaves unread keys out and says so`, { notObserved: T.notObserved.length, counts: T.counts });
    }
  }

  const D = await call('diagnose_traffic_drop', { siteUrl: site });
  if (D) {
    rec('diagnose_traffic_drop', Array.isArray(D.findings) && D.findings.length > 0, `${D.findings?.length} findings`);
    rec('diagnose_traffic_drop', D.findings.every((f) => f.source && f.text), 'every finding cites a source section');
    rec('diagnose_traffic_drop', (D.sectionErrors || []).length === 0, 'no section errors', D.sectionErrors);
    const sum = await raw(site, { startDate: D.window?.startDate, endDate: D.window?.endDate, type: 'web' }).catch(() => null);
    if (sum && D.window?.startDate) {
      const rc = sum.rows?.[0]?.clicks ?? 0;
      rec('diagnose_traffic_drop', D.sections?.summary?.totals?.clicks === rc || D.totals?.clicks === rc || JSON.stringify(D).includes(`${rc} clicks now`), `summary clicks match the raw total (${rc})`);
    }
  }
  const W = await call('weekly_report', { siteUrl: site });
  if (W) rec('weekly_report', Array.isArray(W.highlights), `${W.highlights?.length} highlights`);

  const E = await call('compare_search_engines', { siteUrl: site }, { allowUnconfigured: true });
  if (E) {
    rec('compare_search_engines', E.window.endDate <= (E.settledThrough || E.window.endDate), 'window ends on or before Google\'s settled day');
    const share = E.totals.bingShareOfClicks;
    rec('compare_search_engines', share == null || (share >= 0 && share <= 1), `Bing share of clicks is a fraction (${share})`);
    rec('compare_search_engines', E.counts.both + E.counts.googleOnly + E.counts.bingOnly >= E.both.length, 'counts cover the listed rows');
  }
  const host = site.startsWith('sc-domain:') ? `https://${site.slice(10)}/` : site;
  const V = await call('get_core_web_vitals', { siteUrl: site }, { allowUnconfigured: true });
  if (V) rec('get_core_web_vitals', !!(V.metrics || V.status), `status ${V.status}`);
  await call('get_branded_split', { siteUrl: site, brandTerms: [host.replace(/^https?:\/\/(www\.)?/, '').split('.')[0]] });
  await call('list_sitemaps', { siteUrl: site });
  await call('inspect_url', { siteUrl: site, url: host });
}

const M = await call('multi_site_overview', {});
if (M) rec('multi_site_overview', Array.isArray(M.sites) && M.sites.length > 0 && M.counts.failed === 0, `${M.sites?.length} properties, ${M.counts?.failed} failed`);
await call('bing_list_sites', {}, { allowUnconfigured: true });
const G = await call('ga4_list_properties', {}, { allowUnconfigured: true });
if (G?.properties?.length) {
  const pid = G.properties[0].property || G.properties[0].propertyId || G.properties[0].id;
  await call('ga4_get_summary', { propertyId: pid }, { allowUnconfigured: true });
  await call('ga4_organic_landing_pages', { propertyId: pid }, { allowUnconfigured: true });
  await call('ga4_realtime', { propertyId: pid }, { allowUnconfigured: true });
}

await client.close();
console.log(`\nSTDERR: ${stderr.trim() ? stderr.trim().slice(0, 800) : '(none)'}`);
console.log(`${pass} pass, ${fail} fail, ${skip} skipped`);
process.exit(fail ? 1 : 0);
