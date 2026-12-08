// Core Web Vitals from the Chrome UX Report (CrUX) API: field data from real Chrome users over the
// last 28 days, per URL (falling back to the origin), joined to Search Console clicks.
// Thresholds: https://web.dev/articles/vitals (LCP 2.5 s / 4 s, INP 200 ms / 500 ms, CLS 0.1 / 0.25).
import { envelope, badRequest } from './contract.mjs';
import { queryTopPages } from './reads.mjs';
import { GscError } from './gsc.mjs';
import { requireOnProperty } from './indexing.mjs';
import { round } from './metrics.mjs';

export const CRUX_ENDPOINT = 'https://chromeuxreport.googleapis.com/v1/records:queryRecord';
export const CWV = {
  largest_contentful_paint: { name: 'LCP', good: 2500, poor: 4000, unit: 'ms' },
  interaction_to_next_paint: { name: 'INP', good: 200, poor: 500, unit: 'ms' },
  cumulative_layout_shift: { name: 'CLS', good: 0.1, poor: 0.25, unit: 'score' },
};
const EXTRA = { first_contentful_paint: { name: 'FCP', good: 1800, poor: 3000, unit: 'ms' }, experimental_time_to_first_byte: { name: 'TTFB', good: 800, poor: 1800, unit: 'ms' } };
const ALL = { ...CWV, ...EXTRA };

export function cruxKey(env = process.env) { return (env.BURNS_GSC_CRUX_API_KEY || '').trim() || null; }

const NOT_CONFIGURED = new GscError('forbidden', 'Core Web Vitals is not connected.', { reason: 'crux_not_configured',
  why: 'The Chrome UX Report API needs a Google Cloud API key.',
  nextStep: 'In the Google Cloud console, enable the "Chrome UX Report API", create an API key (APIs & Services > Credentials), restrict it to that API, and set it as BURNS_GSC_CRUX_API_KEY (or the "Chrome UX Report API key" setting). Restart the MCP.' });

/** Map a CrUX error. Never includes the key or request URL. */
export function mapCruxError(status, body, err) {
  if (err) return new GscError('upstream_error', `CrUX request failed: ${err.name === 'TimeoutError' ? 'timed out' : (err.cause?.code || err.code || 'network error')}.`, { reason: 'network', retryable: true, nextStep: 'Check the network and retry.' });
  const m = String(body?.error?.message || '').replace(/key=[^&\s]+/g, 'key=…');
  const st = body?.error?.status || '';
  if (status === 404 || st === 'NOT_FOUND') return null; // no data for this URL or origin
  if (/API key not valid|API_KEY_INVALID/i.test(m)) return new GscError('forbidden', 'Google rejected the CrUX API key.', { reason: 'credentials_invalid', nextStep: 'Check BURNS_GSC_CRUX_API_KEY, or create a new key restricted to the Chrome UX Report API.' });
  if (/has not been used|is disabled|SERVICE_DISABLED/i.test(m)) return new GscError('forbidden', 'The Chrome UX Report API is not enabled for this key\'s project.', { reason: 'api_not_enabled', nextStep: 'Enable the "Chrome UX Report API" in that Google Cloud project, wait a few minutes, and retry.' });
  if (status === 429) return new GscError('rate_limited', 'CrUX rate limit (150 queries a minute per project).', { reason: 'crux_quota', retryable: true, nextStep: 'Wait a minute and retry with fewer URLs.' });
  if (status >= 500) return new GscError('upstream_error', `CrUX returned a server error (${status}).`, { reason: 'crux_unavailable', retryable: true, nextStep: 'Retry shortly.' });
  return new GscError('bad_request', `CrUX rejected the request (${m || status}).`, { reason: 'invalid_request', nextStep: 'Check the URL is public and absolute.' });
}

export function cruxTransport(key, fetchFn = fetch) {
  return async (body) => {
    let res;
    try { res = await fetchFn(`${CRUX_ENDPOINT}?key=${encodeURIComponent(key)}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) }); }
    catch (e) { throw mapCruxError(0, null, e); }
    let json = null; try { json = await res.json(); } catch { /* empty */ }
    if (res.ok) return json;
    const e = mapCruxError(res.status, json);
    if (!e) return null;
    throw e;
  };
}

function crux(gsc) {
  if (gsc.api?.crux) return gsc.api.crux;
  const key = cruxKey();
  if (!key) throw NOT_CONFIGURED;
  gsc.api = gsc.api || {};
  gsc.api.crux = cruxTransport(key);
  return gsc.api.crux;
}

const rate = (v, t) => (v == null ? null : v <= t.good ? 'good' : v > t.poor ? 'poor' : 'needs_improvement');
const ymd = (d) => (d ? `${d.year}-${String(d.month).padStart(2, '0')}-${String(d.day).padStart(2, '0')}` : null);

/** Read one CrUX record into p75 values, ratings, share of good experiences, and a pass/fail assessment. */
export function readRecord(rec) {
  if (!rec?.record) return null;
  const metrics = {};
  for (const [k, t] of Object.entries(ALL)) {
    const m = rec.record.metrics?.[k];
    if (!m) continue;
    const p75 = m.percentiles?.p75 != null ? Number(m.percentiles.p75) : null;
    metrics[t.name] = { p75: t.unit === 'score' ? round(p75, 3) : p75, unit: t.unit, rating: rate(p75, t), goodShare: m.histogram?.[0]?.density != null ? round(Number(m.histogram[0].density), 4) : null };
  }
  const core = Object.values(CWV).map((t) => metrics[t.name]);
  const assessment = core.some((m) => !m) ? 'insufficient_data' : core.every((m) => m.rating === 'good') ? 'passed' : 'failed';
  return { metrics, assessment, collectionPeriod: { firstDate: ymd(rec.record.collectionPeriod?.firstDate), lastDate: ymd(rec.record.collectionPeriod?.lastDate) },
    normalizedUrl: rec.urlNormalizationDetails?.normalizedUrl || null };
}

export async function getCoreWebVitals(gsc, args, { now } = {}) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (from list_sites).');
  const formFactor = args.formFactor || 'PHONE';
  if (!['PHONE', 'DESKTOP', 'TABLET', 'ALL'].includes(formFactor)) throw badRequest('formFactor must be PHONE, DESKTOP, TABLET or ALL.');
  const send = crux(gsc); // fail fast when not configured
  const log = [];
  let urls = args.urls; let clicksBy = new Map(); let pagesWindow = null;
  if (urls?.length) { for (const u of urls) requireOnProperty(args.siteUrl, u, 'URL'); }
  else {
    const top = await queryTopPages(gsc, { siteUrl: args.siteUrl, limit: args.top ?? 10, days: args.days ?? 28 }, { now });
    urls = top.rows.map((r) => r.page); clicksBy = new Map(top.rows.map((r) => [r.page, r.clicks])); pagesWindow = top.window;
    log.push(...(top.requests || []));
  }
  if (urls.length > 50) throw badRequest('At most 50 URLs per call (CrUX allows 150 queries a minute).');
  const ff = formFactor === 'ALL' ? {} : { formFactor };
  const q = async (target, purpose) => {
    const entry = { purpose, target, formFactor, retrievedAt: null }; log.push(entry);
    const r = await send({ ...target, ...ff }); entry.retrievedAt = new Date().toISOString(); entry.found = !!r; return r;
  };
  const results = new Array(urls.length);
  const queue = urls.map((u, i) => [u, i]);
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const [url, i] = item;
      const rec = readRecord(await q({ url }, 'page record'));
      results[i] = { url, clicks: clicksBy.get(url) ?? null, level: rec ? 'url' : 'no_url_data', ...(rec || { metrics: null, assessment: 'no_data' }) };
    }
  }));
  const origin = (() => { try { const u = new URL(urls[0] || (args.siteUrl.startsWith('sc-domain:') ? `https://${args.siteUrl.slice(10)}/` : args.siteUrl)); return u.origin; } catch { return null; } })();
  const originRec = origin ? readRecord(await q({ origin }, 'origin record')) : null;
  const counts = { passed: 0, failed: 0, insufficient_data: 0, no_data: 0 };
  for (const r of results) counts[r.assessment] = (counts[r.assessment] || 0) + 1;
  const failedClicks = results.filter((r) => r.assessment === 'failed').reduce((s, r) => s + (r.clicks || 0), 0);
  const order = { failed: 0, insufficient_data: 1, no_data: 2, passed: 3 };
  results.sort((a, b) => order[a.assessment] - order[b.assessment] || (b.clicks ?? 0) - (a.clicks ?? 0));
  const warnings = [];
  if (counts.no_data) warnings.push({ code: 'CRUX_NO_URL_DATA', message: `${counts.no_data} URL(s) have too little Chrome traffic for page-level CrUX data. The origin record covers the whole site; it is not that page's score.` });
  return envelope('get_core_web_vitals', {
    status: results.some((r) => r.metrics) || originRec ? 'ok' : 'empty', siteUrl: args.siteUrl, formFactor,
    pagesFrom: args.urls?.length ? 'requested' : { source: 'top pages by Search Console clicks', window: pagesWindow },
    origin: originRec ? { origin, ...originRec } : { origin, assessment: 'no_data' },
    counts, clicksOnFailingPages: args.urls?.length ? null : failedClicks,
    listKey: 'pages', sortedBy: 'assessment (failed first), then clicks', pages: results,
    thresholds: Object.fromEntries(Object.values(ALL).map((t) => [t.name, { good: t.good, poor: t.poor, unit: t.unit }])),
    methodLimits: ['CrUX is field data from opted-in Chrome users over the last 28 days, updated daily with about a 2-day lag. It is what Google uses for the page experience signal; it is not a lab test.',
      'A page passes when LCP, INP and CLS are all good at the 75th percentile. goodShare is the share of experiences in the good bin.',
      'Pages with too little traffic have no URL record; Google then groups them with similar pages or the origin.'],
    warnings, requests: log,
  });
}
