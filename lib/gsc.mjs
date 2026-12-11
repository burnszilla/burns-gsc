// Search Console API access: query, paging, retries, settled-date probe.
// The transport is injectable so tests can run against fixtures.
import { google } from 'googleapis';
import { loadCredentials, SCOPES } from './auth.mjs';
import { addDays, todayPacific, DATE_BASIS } from './dates.mjs';

export const API_PAGE_SIZE = 25000; // rows per request (API maximum)
export const DOCUMENTED_DAILY_ROW_LIMIT = 50000; // per day per search type, documented by Google

export class GscError extends Error {
  constructor(code, message, { reason, why, nextStep, retryable = false, status, googleReason } = {}) {
    super(message);
    this.code = code; this.reason = reason; this.why = why;
    this.nextStep = nextStep; this.retryable = retryable; this.status = status; this.googleReason = googleReason ?? null;
  }
}

/** Map a googleapis error to a GscError with a stable reason. */
const RATE_REASONS = new Set(['quotaExceeded', 'rateLimitExceeded', 'userRateLimitExceeded', 'dailyLimitExceeded', 'RESOURCE_EXHAUSTED']);

/** Map a googleapis error to a GscError. Google's reason is checked before the HTTP status. */
export function mapApiError(err, siteUrl) {
  if (err instanceof GscError) return err;
  const status = err?.code ?? err?.response?.status ?? err?.status;
  const first = err?.errors?.[0] || err?.response?.data?.error?.errors?.[0] || {};
  const googleReason = first.reason || err?.response?.data?.error?.status || null;
  const msg = first.message || err?.message || String(err);
  // Google often puts the useful text in the top-level message and a machine reason in details
  // (e.g. errors[0] says "Insufficient Permission" while the message names missing scopes).
  const topMsg = err?.response?.data?.error?.message || '';
  const detailReasons = (err?.response?.data?.error?.details || []).map((d) => d?.reason).filter(Boolean);
  const allMsg = `${msg} ${topMsg} ${err?.message || ''}`;
  const base = { status, googleReason };
  const netCode = err?.code && typeof err.code === 'string' ? err.code : err?.cause?.code;
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(netCode) || /getaddrinfo|socket hang up/i.test(msg)) {
    return new GscError('upstream_error', msg, { ...base, reason: 'network', retryable: true,
      why: 'The request did not reach Search Console (DNS, VPN, or connection reset).', nextStep: 'Check the network or VPN and retry.' });
  }
  if (status === 429 || RATE_REASONS.has(googleReason)) {
    return new GscError('rate_limited', msg, { ...base, reason: 'google_quota', retryable: true,
      why: 'Search Console API quota or rate limit was exceeded.', nextStep: 'Wait a minute and retry.' });
  }
  if (status === 401 || ['authError', 'invalid_grant', 'invalid_client', 'unauthorized_client', 'UNAUTHENTICATED'].includes(googleReason) || /invalid_grant|invalid_client|unauthorized_client|invalid JWT|account not found/i.test(msg)) {
    return new GscError('forbidden', msg, { ...base, reason: 'credentials_invalid',
      why: 'Google rejected the credentials. A service account key may be revoked or rotated; a Google login may be revoked, expired (logins from an OAuth app in Testing last 7 days), or made with a deleted OAuth client.',
      nextStep: 'For a Google login, run `npx -y burns-gsc login --client <oauth-client.json>` again. For a service account, check GOOGLE_APPLICATION_CREDENTIALS points to the current key.' });
  }
  if (['accessNotConfigured', 'SERVICE_DISABLED'].includes(googleReason) || detailReasons.includes('SERVICE_DISABLED') || /has not been used in project|is disabled/i.test(allMsg)) {
    return new GscError('forbidden', msg, { ...base, reason: 'api_not_enabled',
      why: `The ${apiName(allMsg)} is not enabled in the Google Cloud project behind these credentials.`,
      nextStep: `Enable the "${apiName(allMsg)}" in that project (APIs & Services > Library), wait a few minutes, and retry.` });
  }
  if (detailReasons.includes('ACCESS_TOKEN_SCOPE_INSUFFICIENT') || (['ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'insufficientPermissions'].includes(googleReason) && /scope/i.test(allMsg)) || /insufficient authentication scopes/i.test(allMsg)) {
    return new GscError('forbidden', msg, { ...base, reason: 'insufficient_scope',
      why: 'The request was made without the OAuth scope this operation needs.', nextStep: 'Your Google login does not include the access this needs. In the Claude Desktop extension, turn on the setting it needs (Allow sitemap and URL submits, or Connect Google Analytics 4) and call sign_in. From a terminal, sign in again: `npx -y burns-gsc login --client <file>` with `--write` for sitemap and URL submits, `--ga4` for Google Analytics 4, `--drive` for Drive storage. With a service account key, update burns-gsc and retry.' });
  }
  if (status === 403) {
    return new GscError('forbidden', msg, { ...base, reason: 'no_property_access',
      why: siteUrl
        ? `These credentials cannot read ${siteUrl}, or the siteUrl does not match a property exactly.`
        : 'Google refused these credentials.',
      nextStep: siteUrl
        ? `${/^(https?:\/\/|sc-domain:|sc-creator-profile:)/i.test(siteUrl) ? '' : `A siteUrl needs its full form: try sc-domain:${siteUrl.replace(/\/+$/, '')} or https://${siteUrl.replace(/\/+$/, '')}/. `}Call list_sites and pass a siteUrl exactly as listed. If the property is missing, a property owner must add your Google account (or the service account's email) as a user in Search Console.`
        : "A property owner must add your Google account (or the service account's email) as a user in Search Console." });
  }
  if (status === 400) {
    return new GscError('bad_request', msg, { ...base, reason: 'invalid_request',
      why: 'Search Console rejected the request parameters.',
      nextStep: 'Check dates (YYYY-MM-DD), dimensions, filters, and aggregationType compatibility.' });
  }
  if (status >= 500) {
    return new GscError('upstream_error', msg, { ...base, reason: 'google_unavailable', retryable: true,
      why: 'Search Console returned a server error.', nextStep: 'Retry shortly.' });
  }
  return new GscError('upstream_error', msg, { ...base, reason: 'unknown', retryable: false });
}

/** The Google API an error message names, for api_not_enabled messages. */
function apiName(msg) {
  if (/indexing/i.test(msg)) return 'Web Search Indexing API';
  if (/analyticsdata|Analytics Data/i.test(msg)) return 'Google Analytics Data API';
  if (/analyticsadmin|Analytics Admin/i.test(msg)) return 'Google Analytics Admin API';
  return 'Google Search Console API';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BRANDED_UNSUPPORTED_TYPES = new Set(['discover', 'googleNews', 'webMultimodal']);
// scope "generativeAi" (AI Overviews, AI Mode and other generative AI features), added by Google on
// December 9, 2026. Rules verified live against the API on December 10, 2026.
export const AI_SCOPE_TYPES = new Set(['web', 'webMultimodal', 'discover']);
export const AI_SCOPE_BLOCKED_DIMENSIONS = ['query', 'searchAppearance', 'brandedClassification'];

/**
 * Google rules for the November 2026 additions, checked before the request is sent (each verified live
 * against the API on December 4, 2026). Google returns a 400 for each; checking first saves quota and
 * gives a usable next step.
 */
export function validateRequest(body) {
  const dims = body.dimensions || [];
  const groups = body.dimensionFilterGroups || [];
  const filters = groups.flatMap((g) => g.filters || []);
  const lists = groups.flatMap((g) => g.filterLists || []);
  const type = body.type || 'web';
  const bad = (message, nextStep) => new GscError('bad_request', message, { reason: 'unsupported_combination', why: message, nextStep });
  const queryFilter = filters.some((f) => f.dimension === 'query');
  const brandedFilter = filters.some((f) => f.dimension === 'brandedClassification');
  const branded = brandedFilter || dims.includes('brandedClassification');
  if (body.scope !== undefined && !['overall', 'generativeAi'].includes(body.scope)) {
    throw bad(`scope must be overall or generativeAi, not ${body.scope}.`, 'Use generativeAi for AI Overviews and AI Mode, or omit scope.');
  }
  if (body.scope === 'generativeAi') {
    if (!AI_SCOPE_TYPES.has(type)) throw bad(`Generative AI data is not available for searchType ${type}. This is a Google rule.`, 'Use web, webMultimodal, or discover.');
    for (const d of AI_SCOPE_BLOCKED_DIMENSIONS) {
      const label = d === 'brandedClassification' ? 'branded classification' : d === 'searchAppearance' ? 'search appearance' : 'query';
      if (dims.includes(d)) throw bad(`Generative AI data cannot be grouped by ${label}. This is a Google rule.`, 'Group by page, country, device, or date.');
      if (filters.some((f) => f.dimension === d)) throw bad(`Generative AI data cannot be filtered by ${label}. This is a Google rule.`, 'Filter by page, country, or device.');
    }
  }
  if (type === 'webMultimodal' && (dims.includes('query') || queryFilter)) {
    throw bad('Multimodal search data (Lens, Circle to Search, image uploads) cannot be grouped or filtered by query. This is a Google rule.', 'Use page, country, device, date, or searchAppearance with searchType webMultimodal.');
  }
  if (branded && BRANDED_UNSUPPORTED_TYPES.has(type)) {
    throw bad(`Branded classification is not available for searchType ${type}. This is a Google rule.`, 'Use web, image, video, or news.');
  }
  if (brandedFilter && queryFilter) {
    throw bad('A branded filter cannot be combined with a query filter in one request. This is a Google rule.', 'Group by query and brandedClassification instead, or drop one of the filters.');
  }
  for (const l of lists) {
    if (!['country', 'device'].includes(l.dimension)) throw bad(`Filter lists support only country and device, not ${l.dimension}. This is a Google rule.`, 'Use a regex filter for several queries or pages.');
    if (filters.some((f) => f.dimension === l.dimension)) throw bad(`${l.dimension} cannot be filtered with both a single filter and a list in one request. This is a Google rule.`, `Put every ${l.dimension} value in the list.`);
  }
}

export class Gsc {
  /**
   * @param {object} opts
   * @param {(siteUrl:string, body:object)=>Promise<{rows?:any[], responseAggregationType?:string, metadata?:any}>} [opts.queryFn]
   * @param {()=>Promise<any[]>} [opts.listSitesFn]
   * @param {()=>Date} [opts.now]
   */
  constructor({ queryFn, listSitesFn, api, fetchFn, now, keyFile, retryDelays = [1000, 3000, 8000] } = {}) {
    this.now = now || (() => new Date());
    this.retryDelays = retryDelays;
    this.settledCache = new Map();
    this.sitemapFetchFn = fetchFn || null; // tests inject; production uses safeFetch
    this.api = api || {};
    this.keyFile = keyFile || null;
    if (queryFn) {
      this.queryFn = queryFn; this.listSitesFn = listSitesFn;
    } else {
      const creds = loadCredentials(keyFile);
      this.credentials = creds;
      const sc = google.searchconsole({ version: 'v1', auth: creds.client([SCOPES.read]) });
      this.queryFn = async (siteUrl, body) => (await sc.searchanalytics.query({ siteUrl, requestBody: body })).data;
      this.listSitesFn = async () => (await sc.sites.list()).data.siteEntry || [];
      // Logs and stored files record who acted: the service account email or the signed-in account.
      this.serviceAccount = creds.principal;
      // Writes get their own client with the write scope; for a service account, reads never carry it.
      let writeSc = null;
      const writer = () => (writeSc ||= google.searchconsole({ version: 'v1', auth: creds.client([SCOPES.write]) }));
      let indexSc = null; // Indexing API (URL submits): its own scope, used only by submit_urls and get_url_submission_status
      const indexer = () => (indexSc ||= google.indexing({ version: 'v3', auth: creds.client([SCOPES.indexing]) }));
      let ga4Data, ga4Admin;
      const ga4d = () => (ga4Data ||= google.analyticsdata({ version: 'v1beta', auth: creds.client([SCOPES.analytics]) }));
      const ga4a = () => (ga4Admin ||= google.analyticsadmin({ version: 'v1beta', auth: creds.client([SCOPES.analytics]) }));
      this.api = {
        listSitemaps: async (siteUrl, sitemapIndex) => (await sc.sitemaps.list({ siteUrl, ...(sitemapIndex ? { sitemapIndex } : {}) })).data.sitemap || [],
        getSitemap: async (siteUrl, feedpath) => (await sc.sitemaps.get({ siteUrl, feedpath })).data,
        submitSitemap: async (siteUrl, feedpath) => { await writer().sitemaps.submit({ siteUrl, feedpath }); return true; },
        publishUrl: async (url, type) => (await indexer().urlNotifications.publish({ requestBody: { url, type } })).data,
        getUrlNotification: async (url) => (await indexer().urlNotifications.getMetadata({ url })).data,
        ga4AccountSummaries: async () => {
          const out = []; let pageToken;
          do { const r = (await ga4a().accountSummaries.list({ pageSize: 200, ...(pageToken ? { pageToken } : {}) })).data; out.push(...(r.accountSummaries || [])); pageToken = r.nextPageToken; } while (pageToken);
          return out;
        },
        ga4RunReport: async (property, requestBody) => (await ga4d().properties.runReport({ property, requestBody })).data,
        ga4RunRealtimeReport: async (property, requestBody) => (await ga4d().properties.runRealtimeReport({ property, requestBody })).data,
        inspect: async (siteUrl, inspectionUrl, languageCode) => (await sc.urlInspection.index.inspect({ requestBody: { siteUrl, inspectionUrl, ...(languageCode ? { languageCode } : {}) } })).data.inspectionResult,
        ...this.api,
      };
    }
  }

  /** One non-query API call with the same retry and error mapping as query(). */
  async call(siteUrl, purpose, fn, log, { retryQuota = true } = {}) {
    const entry = { purpose, siteUrl, retrievedAt: null };
    if (log) log.push(entry);
    for (let attempt = 0; ; attempt++) {
      try {
        const out = await fn();
        entry.retrievedAt = this.now().toISOString();
        return out;
      } catch (e) {
        const mapped = mapApiError(e, siteUrl);
        if (mapped.retryable && (retryQuota || mapped.code !== 'rate_limited') && attempt < this.retryDelays.length) { await sleep(this.retryDelays[attempt]); continue; }
        entry.error = mapped.code;
        throw mapped;
      }
    }
  }

  async listSites() {
    try { return await this.listSitesFn(); } catch (e) { throw mapApiError(e, '(all)'); }
  }

  /** One API call with retries on retryable errors. Records the call in `log`. */
  async query(siteUrl, body, log, purpose) {
    validateRequest(body);
    const entry = { purpose, siteUrl, body: structuredClone(body), retrievedAt: null };
    if (log) log.push(entry);
    for (let attempt = 0; ; attempt++) {
      try {
        const data = await this.queryFn(siteUrl, body);
        entry.retrievedAt = this.now().toISOString();
        entry.rows = data.rows?.length ?? 0;
        entry.responseAggregationType = data.responseAggregationType ?? null;
        return data;
      } catch (e) {
        const mapped = mapApiError(e, siteUrl);
        if (mapped.retryable && attempt < this.retryDelays.length) { await sleep(this.retryDelays[attempt]); continue; }
        entry.error = mapped.code;
        throw mapped;
      }
    }
  }

  /**
   * Page through rows up to scanBudget. Never claims completeness: stopReason says why it stopped.
   * stopReason: 'short_page' (API returned fewer than a full page), 'scan_budget', 'empty'.
   */
  async fetchRows(siteUrl, body, { scanBudget = API_PAGE_SIZE, log, purpose = 'rows' } = {}) {
    const rows = []; let startRow = 0; let stopReason = 'empty'; let responseAggregationType = null;
    let pages = 0;
    while (rows.length < scanBudget) {
      const rowLimit = Math.min(API_PAGE_SIZE, scanBudget - rows.length);
      const data = await this.query(siteUrl, { ...body, rowLimit, startRow }, log, `${purpose} page ${pages + 1}`);
      pages += 1;
      responseAggregationType = data.responseAggregationType ?? responseAggregationType;
      const got = data.rows || [];
      rows.push(...got);
      if (got.length < rowLimit) { stopReason = rows.length ? 'short_page' : 'empty'; break; }
      startRow += got.length;
      if (rows.length >= scanBudget) { stopReason = 'scan_budget'; break; }
    }
    return { rows, stopReason, pages, responseAggregationType };
  }

  /**
   * Settled boundary for a property and search type. Runs a date-grouped dataState:"all"
   * probe over the last 10 days and reads metadata.firstIncompleteDate. settledThrough is the
   * day before it. If the API gives no usable boundary, both are null (fails closed).
   */
  async settled(siteUrl, searchType = 'web', log) {
    const key = `${siteUrl}|${searchType}`;
    const cached = this.settledCache.get(key);
    if (cached && this.now().getTime() - cached.at < 15 * 60 * 1000) {
      if (log) log.push({ purpose: 'settled probe (cached)', siteUrl, body: cached.probe, retrievedAt: cached.retrievedAt });
      return cached.value;
    }
    const today = todayPacific(this.now());
    const probe = { startDate: addDays(today, -10), endDate: today, dimensions: ['date'], type: searchType, dataState: 'all' };
    let value;
    try {
      const data = await this.query(siteUrl, probe, log, 'settled probe');
      const fid = data.metadata?.firstIncompleteDate || data.metadata?.first_incomplete_date || null;
      value = fid
        ? { settledThrough: addDays(fid, -1), firstIncompleteDate: fid, source: 'api_metadata', dateBasis: DATE_BASIS }
        : { settledThrough: null, firstIncompleteDate: null, source: 'unavailable', dateBasis: DATE_BASIS,
            note: 'The probe returned no firstIncompleteDate, so no settled boundary is known for this property and search type.' };
    } catch (e) {
      // Access and credential failures are not a missing boundary: surface them instead.
      if (e?.code === 'forbidden') throw e;
      value = { settledThrough: null, firstIncompleteDate: null, source: 'unavailable', dateBasis: DATE_BASIS,
        note: `The settled-date probe failed (${e.code || 'error'}).` };
    }
    this.settledCache.set(key, { at: this.now().getTime(), retrievedAt: this.now().toISOString(), probe, value });
    return value;
  }
}
