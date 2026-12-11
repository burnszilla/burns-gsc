// Tool registry: input schemas, output schema, annotations, and handlers.
import { z } from 'zod';
import { toMcp, toMcpError, SEARCH_TYPES, FILTER_OPERATORS, FILTER_DIMENSIONS, CONTRACT_VERSION } from './contract.mjs';
import { listSites, getSiteSummary, queryTopQueries, queryTopPages, querySearchAnalytics, getPagePerformance, getQueryPerformance } from './reads.mjs';
import { getRankingChanges, findDecayingContent, analyzeCannibalization, detectChangePoints, scoreOpportunities, analyzeRowCoverage, findLostQueries } from './analyses.mjs';
import { multiSiteOverview, diagnoseTrafficDrop, weeklyReport } from './reports.mjs';
import { compareSearchEngines } from './engines.mjs';
import { getCoreWebVitals } from './cwv.mjs';
import { getAiPerformance, findAiNoClickPages, AI_BREAKDOWNS } from './ai.mjs';
import { listSitemaps, getSitemap, submitSitemap, inspectUrl, inspectUrls, submitUrls, getUrlSubmissionStatus } from './indexing.mjs';
import { getBrandedSplit } from './branded.mjs';
import { saveDailyHistory, readHistory, saveResult } from './history.mjs';
import { importCrawlStats, getCrawlStats } from './crawl.mjs';
import { ga4ListProperties, ga4GetSummary, ga4RunReport, ga4OrganicLandingPages, compareClicksToSessions, ga4Realtime, GA4_MAX_LIMIT } from './ga4.mjs';
import { bingListSites, bingGetSiteSummary, bingTopQueries, bingTopPages, bingSubmitUrls, bingCrawlIssues, bingUrlInfo, CRAWL_ISSUE_FLAGS, BING_BATCH_MAX } from './bing.mjs';
import { TOOL_VERSION } from './version.mjs';
import { checkPlatformTool } from './platform.mjs';

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('YYYY-MM-DD (Pacific). Optional: omit to use the latest settled window.');
const site = { siteUrl: z.string().min(1).describe('Exact property from list_sites, e.g. https://app.example.com/ or sc-domain:example.com') };
const windowArgs = {
  startDate: date.optional(), endDate: date.optional(),
  days: z.number().int().min(1).max(486).optional().describe('Window length when dates are omitted (default 28).'),
  searchType: z.enum(SEARCH_TYPES).optional().describe('Default web. webMultimodal is Lens, Circle to Search and image uploads; it cannot be grouped or filtered by query.'),
};
const filterArgs = {
  filters: z.array(z.object({ dimension: z.enum(FILTER_DIMENSIONS), operator: z.enum(FILTER_OPERATORS).optional(), expression: z.string().min(1) })).optional()
    .describe('AND-ed filters. Regex operators use RE2 syntax.'),
  country: z.string().length(3).optional().describe('ISO 3166-1 alpha-3, e.g. usa.'),
  device: z.enum(['DESKTOP', 'MOBILE', 'TABLET']).optional(),
  countries: z.array(z.string().length(3)).min(1).max(250).optional().describe('Filter list: any of these countries (ISO alpha-3). Not with country.'),
  devices: z.array(z.enum(['DESKTOP', 'MOBILE', 'TABLET'])).min(1).max(3).optional().describe('Filter list: any of these devices. Not with device.'),
  branded: z.enum(['BRANDED', 'NON_BRANDED']).optional().describe("Google's branded classification (data from 2026-02-21, top-level properties only). Cannot be combined with a query filter."),
};
const scopeArg = { scope: z.enum(['overall', 'generativeAi']).optional().describe('Default overall. generativeAi = only clicks and impressions from AI Overviews, AI Mode and other generative AI features (data from 2026-05-18; web, webMultimodal or discover; no position; cannot group or filter by query, searchAppearance or branded).') };
const cmpArgs = { comparisonStartDate: date.optional(), comparisonEndDate: date.optional() };
const listArgs = {
  limit: z.number().int().min(1).max(25000).optional(),
  scanBudget: z.number().int().min(1).max(100000).optional().describe('Max rows to fetch across pages (default 25,000).'),
};

// Every result is the contract envelope; tool-specific fields pass through.
const outputSchema = z.object({
  contractVersion: z.literal(CONTRACT_VERSION),
  tool: z.string(),
  status: z.enum(['ok', 'partial', 'empty']),
  dataSource: z.enum(['api', 'storage', 'import']),
  warnings: z.array(z.object({ code: z.string(), message: z.string() })),
}).passthrough();

const READ = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
// Sitemap submission changes Search Console state; it never removes anything.
const WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
// Storage writes create new files only; they never edit or delete saved data.
const SAVE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const SAVE_ONCE = { ...SAVE, idempotentHint: false };
export const WRITE_TOOLS = new Set(['submit_sitemap', 'submit_urls', 'bing_submit_urls', 'save_daily_history', 'save_result', 'import_crawl_stats']);
const ANNOTATIONS = { submit_sitemap: WRITE, submit_urls: WRITE, bing_submit_urls: WRITE, save_daily_history: SAVE, import_crawl_stats: SAVE, save_result: SAVE_ONCE };
const ga4Prop = { propertyId: z.string().min(1).describe('GA4 property ID from ga4_list_properties, e.g. 123456789.') };
const ga4WindowArgs = { startDate: date.optional(), endDate: date.optional(), days: z.number().int().min(1).max(1100).optional().describe('Window length when dates are omitted (default 28, ending 3 days ago).') };
const bingSite = { siteUrl: z.string().min(1).describe('Exact site URL from bing_list_sites, e.g. https://www.example.com/') };
const bingWindowArgs = { startDate: date.optional(), endDate: date.optional(), days: z.number().int().min(1).max(486).optional().describe('Window length when dates are omitted (default 28, ending yesterday).') };
const absUrl = z.string().url().refine((u) => /^https?:\/\//.test(u), 'Must be an http(s) URL.');

export const TOOLS = [
  ['list_sites', 'List the Search Console properties the service account can read. Start here for siteUrl values.', {}, listSites],
  ['get_site_summary', 'Property totals for a window (default: last 28 settled days) with the prior same-length period, changes, and per-day rates. Quote totals from here.', { ...site, ...windowArgs, ...filterArgs, ...cmpArgs, ...scopeArg }, getSiteSummary],
  ['get_ai_performance', 'AI Overviews and AI Mode performance: clicks, impressions and CTR from Google\'s generative AI features next to the overall numbers, the AI share of clicks and impressions, the change from the prior period, and a breakdown by page (default), country, device or date with each row\'s AI share. Data from 2026-05-18. Google gives no query or position for AI data.', { ...site, ...windowArgs, ...cmpArgs,
    searchType: z.enum(['web', 'webMultimodal', 'discover']).optional().describe('Default web. Google reports generative AI data for web, webMultimodal and discover only.'),
    filters: z.array(z.object({ dimension: z.enum(['page', 'country', 'device']), operator: z.enum(FILTER_OPERATORS).optional(), expression: z.string().min(1) })).optional().describe('AND-ed filters on page, country or device (Google does not allow query filters on AI data).'),
    country: filterArgs.country, device: filterArgs.device, countries: filterArgs.countries, devices: filterArgs.devices,
    breakdown: z.enum(AI_BREAKDOWNS).optional().describe('Group AI rows by page (default), country, device or date; none for totals only.'),
    limit: z.number().int().min(1).max(25000).optional().describe('Rows to return in the breakdown (default 50; date returns every day).') }, getAiPerformance],
  ['find_ai_no_click_pages', 'Pages that show in AI Overviews and AI Mode but get no clicks from them, with the clicks each page would have had at its own CTR outside AI features and a flag when zero is unusual rather than chance. Data from 2026-05-18; Google gives no query or position for AI data.', { ...site, ...windowArgs,
    searchType: z.enum(['web', 'webMultimodal', 'discover']).optional().describe('Default web.'),
    filters: z.array(z.object({ dimension: z.enum(['page', 'country', 'device']), operator: z.enum(FILTER_OPERATORS).optional(), expression: z.string().min(1) })).optional().describe('AND-ed filters on page, country or device.'),
    country: filterArgs.country, device: filterArgs.device, countries: filterArgs.countries, devices: filterArgs.devices,
    minAiImpressions: z.number().int().min(1).optional().describe('Only pages with at least this many AI impressions (default 10).'),
    limit: z.number().int().min(1).max(1000).optional().describe('Pages to return (default 50).'),
    scanBudget: listArgs.scanBudget }, findAiNoClickPages],
  ['query_search_analytics', 'Flexible rows read for any dimensions, with coverage against a matching total, declared sort, and settled-date annotation.', { ...site, ...windowArgs, ...filterArgs, ...listArgs, ...scopeArg,
    dimensions: z.array(z.enum(['query', 'page', 'country', 'device', 'date', 'searchAppearance', 'brandedClassification'])).optional(),
    aggregationType: z.enum(['auto', 'byPage', 'byProperty']).optional(),
    sortBy: z.enum(['clicks', 'impressions', 'ctrPercent', 'position']).optional(), sortOrder: z.enum(['asc', 'desc']).optional() }, querySearchAnalytics],
  ['query_top_queries', 'Top queries by clicks, with coverage of the property total.', { ...site, ...windowArgs, ...filterArgs, ...listArgs, sortBy: z.enum(['clicks', 'impressions', 'ctrPercent', 'position']).optional(), sortOrder: z.enum(['asc', 'desc']).optional() }, queryTopQueries],
  ['query_top_pages', 'Top landing pages by clicks (byPage), with coverage of the page total. Pass scope generativeAi for the pages that get AI Overview and AI Mode traffic.', { ...site, ...windowArgs, ...filterArgs, ...listArgs, ...scopeArg, sortBy: z.enum(['clicks', 'impressions', 'ctrPercent', 'position']).optional(), sortOrder: z.enum(['asc', 'desc']).optional() }, queryTopPages],
  ['get_page_performance', 'Daily clicks, impressions, CTR and position for one page, optionally for one query. The drill-down after a top-pages or decay result.', { ...site, ...windowArgs, ...scopeArg, pageUrl: z.string().url(), query: z.string().optional(), country: filterArgs.country, device: filterArgs.device, countries: filterArgs.countries, devices: filterArgs.devices, branded: filterArgs.branded }, getPagePerformance],
  ['get_query_performance', 'Daily metrics for one exact query, optionally on one page.', { ...site, ...windowArgs, query: z.string().min(1), pageUrl: z.string().url().optional(), country: filterArgs.country, device: filterArgs.device, countries: filterArgs.countries, devices: filterArgs.devices, branded: filterArgs.branded }, getQueryPerformance],
  ['get_ranking_changes', 'Queries or pages that improved or declined in position between two periods, plus keys seen in only one period\'s fetched rows.', { ...site, ...windowArgs, ...filterArgs, ...cmpArgs, ...listArgs,
    dimension: z.enum(['query', 'page']).optional(), minImpressions: z.number().int().min(0).optional(), positionThreshold: z.number().min(0).optional() }, getRankingChanges],
  ['find_decaying_content', 'Pages or queries losing clicks against a baseline period, bucketed severe/moderate/mild, with a likely pattern.', { ...site, ...windowArgs, ...filterArgs, ...cmpArgs, ...listArgs,
    dimension: z.enum(['query', 'page']).optional(), minBaselineClicks: z.number().int().min(0).optional(), minImpressions: z.number().int().min(0).optional() }, findDecayingContent],
  ['analyze_cannibalization', 'Queries where two or more pages split impressions, scored by impression-split entropy. Leads to review, not proof.', { ...site, ...windowArgs, ...filterArgs, ...listArgs,
    minImpressions: z.number().int().min(0).optional(), minShare: z.number().min(0).max(1).optional() }, analyzeCannibalization],
  ['detect_change_points', 'Dates where daily clicks or impressions shifted to a new sustained level (binary segmentation over settled days).', { ...site, ...windowArgs, filters: filterArgs.filters, country: filterArgs.country, device: filterArgs.device, countries: filterArgs.countries, devices: filterArgs.devices, branded: filterArgs.branded,
    metric: z.enum(['clicks', 'impressions']).optional(), sensitivity: z.number().min(1).max(20).optional(), minChangePct: z.number().min(1).max(100).optional(), minSegmentDays: z.number().int().min(7).max(60).optional() }, detectChangePoints],
  ['score_opportunities', 'Queries in a position band (default 4-20) ranked by estimated click upside at a target position, using this property\'s own CTR curve.', { ...site, ...windowArgs, ...filterArgs, ...listArgs,
    minPosition: z.number().min(1).optional(), maxPosition: z.number().max(100).optional(), targetPosition: z.number().int().min(1).max(10).optional(), minImpressions: z.number().int().min(0).optional() }, scoreOpportunities],
  ['get_branded_split', "Branded vs non-branded clicks and impressions from Google's branded classification, with the prior period and an optional breakdown by page, country, device, date, or query. For properties Google does not classify (URL-prefix and subdomain), reads a covering sc-domain property filtered to the site's pages.", { ...site, ...windowArgs, ...cmpArgs,
    filters: filterArgs.filters, country: filterArgs.country, device: filterArgs.device, countries: filterArgs.countries, devices: filterArgs.devices,
    breakdown: z.enum(['page', 'country', 'device', 'date', 'query']).optional(), limit: z.number().int().min(1).max(1000).optional(), scanBudget: listArgs.scanBudget,
    useDomainFallback: z.boolean().optional().describe('Default true.') }, getBrandedSplit],
  ['list_sitemaps', 'Sitemaps submitted for a property (or the children of one sitemap index), with errors, warnings, pending and stale-download flags. Worst first.', { ...site,
    sitemapIndex: absUrl.optional().describe('A sitemap index URL, to list its child sitemaps.') }, listSitemaps],
  ['get_sitemap', 'One submitted sitemap: last submitted and downloaded, errors, warnings, URL counts, and flags.', { ...site, feedpath: absUrl.describe('The sitemap URL exactly as submitted.') }, getSitemap],
  ['submit_sitemap', 'Submit a sitemap to Search Console. WRITE TOOL. Off unless BURNS_GSC_WRITES=on. Always fetches and checks the sitemap first (on the property, HTTP 200 without redirect, valid format, under 50 MB and 50,000 URLs). Without confirm: true it is a dry run. Refuses a repeat within 24 hours unless resubmit: true. Every attempt is logged. Needs Owner or Full permission on the property.', { ...site,
    feedpath: absUrl.describe('The sitemap URL to submit.'), confirm: z.boolean().optional().describe('Must be true to submit. Omit for a dry run.'),
    resubmit: z.boolean().optional().describe('Allow a repeat submission within 24 hours.') }, submitSitemap],
  ['submit_urls', 'Notify Google that URLs were added/updated (URL_UPDATED) or removed (URL_DELETED) through the Indexing API. WRITE TOOL. Off unless BURNS_GSC_WRITES=on. Up to 100 URLs on the property per call. Without confirm: true it is a dry run listing what would be sent. Skips a URL already sent with the same type in the last 24 hours unless resubmit: true. Counts against a daily quota (default 200, midnight Pacific reset; BURNS_GSC_INDEXING_DAILY_LIMIT). Every notification is logged. Needs Owner on the property and the Web Search Indexing API enabled. Google documents this API for job posting and livestream pages; for other pages it may not speed up crawling.', { ...site,
    urls: z.array(absUrl).min(1).max(100).describe('Page URLs on the property.'),
    type: z.enum(['URL_UPDATED', 'URL_DELETED']).optional().describe('Default URL_UPDATED. URL_DELETED when the page is gone (404/410).'),
    confirm: z.boolean().optional().describe('Must be true to send. Omit for a dry run.'),
    resubmit: z.boolean().optional().describe('Send again even if sent in the last 24 hours.') }, submitUrls],
  ['get_url_submission_status', 'When Google last received an Indexing API notification (update or removal) for up to 100 URLs. Read only. Shows notifications, not index status; use inspect_url for that.', { ...site,
    urls: z.array(absUrl).min(1).max(100) }, getUrlSubmissionStatus],
  ['inspect_url', "Google's indexed view of one URL (URL Inspection API): verdict, coverage, Google vs declared canonical, robots, noindex, fetch state, last crawl, sitemaps, rich results, with issue flags.", { ...site,
    url: absUrl.describe('A URL inside the property.'), languageCode: z.string().optional().describe('BCP-47 code for issue messages, e.g. en-US.'),
    staleDays: z.number().int().min(1).max(3650).optional().describe('Flag crawls older than this many days (default 90).') }, inspectUrl],
  ['inspect_urls', 'Inspect up to 100 URLs: per-URL results sorted worst first, plus counts by verdict, coverage state and flag. Respects the per-property quota (600/min, 2,000/day) and returns partial results with the URLs not inspected when a quota is hit.', { ...site,
    urls: z.array(z.string()).min(1).max(100), languageCode: z.string().optional(), staleDays: z.number().int().min(1).max(3650).optional(),
    concurrency: z.number().int().min(1).max(5).optional().describe('Parallel requests (default 3).') }, inspectUrls],
  ['save_daily_history', "Save final daily Search Console data for a property to team storage: day totals and the day's page, query and (opt-in) query+page rows, one write-once file per day. STORAGE WRITE. Off unless BURNS_GSC_STORAGE is local or drive. Saves only dates Google reports as final, skips days already saved, at most 31 days per call (call again to backfill up to 16 months), and stops cleanly on a quota error.", { ...site,
    startDate: date.optional(), endDate: date.optional().describe('Default: the latest final date. startDate defaults to 6 days before endDate.'),
    sets: z.array(z.enum(['totals', 'page', 'query', 'query_page'])).min(1).max(4).optional().describe('Default totals, page, query. query_page is the heaviest on quota.'),
    searchType: windowArgs.searchType, overwrite: z.boolean().optional().describe('Save days again as a new version; the old version stays.') }, saveDailyHistory],
  ['read_history', 'Read saved daily history: daily totals over any saved window (beyond the 16 months Search Console keeps), or the top pages/queries summed across saved days. Reports missing days and never treats unsaved traffic as zero.', { ...site,
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    mode: z.enum(['daily_totals', 'top_rows']).optional(), set: z.enum(['totals', 'page', 'query', 'query_page']).optional(),
    searchType: windowArgs.searchType, limit: z.number().int().min(1).max(5000).optional(), sortBy: z.enum(['clicks', 'impressions']).optional(),
    maxRowsScanned: z.number().int().min(1000).max(10000000).optional() }, readHistory],
  ['save_result', 'Save a JSON result (for example an analysis you want to keep or share) to the property\'s tool-results folder in team storage. STORAGE WRITE. Pass idempotencyKey so a retry does not save a second copy (best effort: two writers at the same moment can both save).', { ...site,
    name: z.string().min(1).max(120), result: z.record(z.any()), idempotencyKey: z.string().min(1).max(200).optional() }, saveResult],
  ['import_crawl_stats', 'Import Search Console Crawl Stats export ZIPs (Settings > Crawl stats > Export; there is no API) into team storage, so crawl history builds up past the report\'s 90 days. STORAGE WRITE. Reads a ZIP or every <name>-Crawl-stats-<date>.zip in a folder (default ~/Downloads), matches each to its property, and skips files already imported.', {
    path: z.string().min(1).optional(), siteUrl: z.string().min(1).optional().describe('Force the property. Default: matched from the file name.') }, importCrawlStats],
  ['get_crawl_stats', 'Crawl history for a property from imported Crawl Stats exports: daily requests, download size and response time, gaps, sustained shifts, the latest response code, file type, purpose and Googlebot type mix compared with the previous import, and host status flags.', { ...site,
    label: z.string().optional().describe('Host or property name from the export file, when a property has several.'), startDate: date.optional(), endDate: date.optional() }, getCrawlStats],
  ['analyze_row_coverage', 'How much of the property\'s clicks and impressions the query rows and page rows carry, and how much is unaccounted.', { ...site, ...windowArgs, ...filterArgs, scanBudget: listArgs.scanBudget }, analyzeRowCoverage],
  ['find_lost_queries', 'Queries (or pages) that had clicks in the comparison period and none now. clicksToZero still show impressions (observed loss); notObserved are missing from the current rows (lost, privacy-suppressed, or past the scan budget).', { ...site, ...windowArgs, ...filterArgs, ...cmpArgs, ...listArgs,
    dimension: z.enum(['query', 'page']).optional(), minClicks: z.number().int().min(1).optional().describe('Comparison-period clicks needed to count as lost (default 3).') }, findLostQueries],
  ['multi_site_overview', 'One table of every readable property: clicks, impressions, CTR, position and change against the prior period, each from get_site_summary. Overlapping properties count the same traffic, so never add rows up.', {
    days: z.number().int().min(1).max(486).optional(), searchType: windowArgs.searchType, sites: z.array(z.string().min(1)).max(50).optional().describe('Only these properties (exact siteUrl).'),
    maxSites: z.number().int().min(1).max(50).optional().describe('Default 20.'), sortBy: z.enum(['clicks', 'impressions', 'clicksPct']).optional().describe('clicksPct sorts the biggest drops first.') }, multiSiteOverview],
  ['diagnose_traffic_drop', 'One call for "why did traffic drop?": site summary, change points in daily clicks, pages and queries that lost clicks, lost queries, URL inspection of the pages that lost most, sitemap errors, AI Overviews and AI Mode (AI share before and after, and whether the pages that lost clicks gained AI impressions), and imported Crawl Stats (crawl rate, response time, server errors) lined up against the days clicks fell. Returns findings that each name the section backing them, plus every section\'s warnings.', {
    ...site, ...windowArgs, ...cmpArgs, inspectTop: z.number().int().min(0).max(20).optional().describe('How many of the biggest losing pages to inspect (default 5; uses URL Inspection quota).'),
    crawlLabel: z.string().min(1).optional().describe('Host label for imported crawl stats when the property has several (from get_crawl_stats).') }, diagnoseTrafficDrop],
  ['weekly_report', 'A weekly brief in one call: Google totals against the prior week, biggest query and page moves, lost queries, top quick wins, sitemap errors, and optionally GA4 organic sessions (propertyId) and Bing totals (bingSiteUrl). Each highlight names its source section.', {
    ...site, days: z.number().int().min(1).max(90).optional().describe('Report window (default 7).'), propertyId: z.string().min(1).optional().describe('GA4 property to include.'), bingSiteUrl: z.string().min(1).optional().describe('Bing site to include (needs the Bing API key).') }, weeklyReport],
  ['compare_search_engines', 'Google against Bing for one site on a shared window: totals, Bing\'s share of clicks, and the same pages or queries side by side (both, Google only, Bing only). Labels where the engines count differently.', {
    ...site, bingSiteUrl: z.string().min(1).optional().describe('Bing site URL if it differs (default: the same URL, or https://<domain>/ for sc-domain properties).'),
    dimension: z.enum(['page', 'query']).optional(), startDate: date.optional(), endDate: date.optional(), days: z.number().int().min(1).max(486).optional(), limit: z.number().int().min(1).max(500).optional() }, compareSearchEngines],
  ['get_core_web_vitals', 'Core Web Vitals field data (Chrome UX Report): LCP, INP, CLS at the 75th percentile with good/needs improvement/poor ratings and a pass/fail assessment, for your top pages by clicks or the URLs you pass, plus the origin. Needs a CrUX API key.', {
    ...site, urls: z.array(absUrl).min(1).max(50).optional(), top: z.number().int().min(1).max(50).optional().describe('Top pages by clicks when urls is omitted (default 10).'),
    days: z.number().int().min(1).max(486).optional(), formFactor: z.enum(['PHONE', 'DESKTOP', 'TABLET', 'ALL']).optional().describe('Default PHONE (Google uses mobile data for mobile-first indexing).') }, getCoreWebVitals],
  // Google Analytics 4 (needs the GA4 read scope: login --ga4, or the "Connect Google Analytics 4" setting).
  ['ga4_list_properties', 'List the Google Analytics 4 properties this login can read. Start here for propertyId values.', {}, ga4ListProperties],
  ['ga4_get_summary', 'GA4 property totals (sessions, users, engaged sessions, engagement rate, key events, views by default) for a window against the prior period, with calendar-event and GA4 sampling/thresholding warnings. Windows end 3 days ago by default because GA4 processing takes 24-48 hours. Optional channelGroup, e.g. "Organic Search".', {
    ...ga4Prop, ...ga4WindowArgs, comparisonStartDate: date.optional(), comparisonEndDate: date.optional(),
    metrics: z.array(z.string().min(1)).min(1).max(10).optional(), channelGroup: z.string().min(1).optional().describe('sessionDefaultChannelGroup value, e.g. Organic Search.') }, ga4GetSummary],
  ['ga4_run_report', 'Any GA4 report (Analytics Data API): up to 9 dimensions and 10 metrics, filters, sorting. Returns totals, how much of each additive metric the rows cover, and GA4\'s own limit flags (sampling, thresholding, "(other)" row, truncated rows) as warnings.', {
    ...ga4Prop, ...ga4WindowArgs,
    dimensions: z.array(z.string().min(1)).max(9).optional().describe('GA4 API names, e.g. landingPage, sessionDefaultChannelGroup, deviceCategory, country, date.'),
    metrics: z.array(z.string().min(1)).min(1).max(10).optional().describe('GA4 API names, e.g. sessions, totalUsers, engagedSessions, keyEvents, totalRevenue. Default sessions.'),
    filters: z.array(z.object({ dimension: z.string().min(1), operator: z.enum(['EXACT', 'CONTAINS', 'BEGINS_WITH', 'ENDS_WITH', 'FULL_REGEXP', 'PARTIAL_REGEXP']).optional(), value: z.string(), not: z.boolean().optional() })).max(10).optional().describe('AND-ed dimension filters, case-insensitive.'),
    orderBy: z.string().optional().describe('A requested metric to sort by (default sessions or the first metric).'), order: z.enum(['asc', 'desc']).optional(),
    limit: z.number().int().min(1).max(GA4_MAX_LIMIT).optional() }, ga4RunReport],
  ['ga4_organic_landing_pages', 'Landing pages from organic search in GA4 (default source google): sessions, engaged sessions, engagement rate, key events, with GA4 limit flags.', {
    ...ga4Prop, ...ga4WindowArgs, source: z.string().optional().describe('sessionSource to keep (default google). Pass an empty string for every organic source.'), limit: z.number().int().min(1).max(GA4_MAX_LIMIT).optional() }, ga4OrganicLandingPages],
  ['compare_clicks_to_sessions', 'Join Search Console clicks to GA4 Google organic sessions page by page, over the settled Search Console window. Flags pages with search clicks and no GA4 sessions (missing tag, redirect, consent blocking) and pages where sessions are far below clicks.', {
    ...site, ...ga4Prop, startDate: date.optional(), endDate: date.optional(), days: windowArgs.days,
    minClicks: z.number().int().min(1).optional().describe('Only flag pages with at least this many clicks (default 10).'), limit: z.number().int().min(1).max(1000).optional() }, compareClicksToSessions],
  ['ga4_realtime', 'GA4 active users in the last 30 minutes (60 on Analytics 360), optionally split by one realtime dimension such as country, deviceCategory or unifiedScreenName.', {
    ...ga4Prop, dimension: z.string().min(1).optional(), minutes: z.number().int().min(1).max(60).optional(), limit: z.number().int().min(1).max(250).optional() }, ga4Realtime],
  // Bing Webmaster Tools (needs BURNS_GSC_BING_API_KEY).
  ['bing_list_sites', 'List the sites in the Bing Webmaster Tools account behind the API key, with verification status. Start here for Bing siteUrl values.', {}, bingListSites],
  ['bing_get_site_summary', 'Bing clicks and impressions for a window against the prior period (daily data). Bing totals include Chat, News, Images and Videos since 2023-03-24; the result says so.', { ...bingSite, ...bingWindowArgs }, bingGetSiteSummary],
  ['bing_top_queries', 'Top Bing queries for a window, summed from Bing\'s weekly rows: clicks, impressions, CTR, average impression and click position, with the weeks included and the share of site totals.', { ...bingSite, ...bingWindowArgs, sortBy: z.enum(['clicks', 'impressions']).optional(), limit: z.number().int().min(1).max(1000).optional() }, bingTopQueries],
  ['bing_top_pages', 'Top Bing pages for a window, summed from Bing\'s weekly rows, with the weeks included and the share of site totals.', { ...bingSite, ...bingWindowArgs, sortBy: z.enum(['clicks', 'impressions']).optional(), limit: z.number().int().min(1).max(1000).optional() }, bingTopPages],
  ['bing_crawl_issues', 'URLs with Bing crawl issues (server errors, 4xx, redirects, robots.txt blocks, DNS and timeout errors, malware), worst first, with counts per issue.', { ...bingSite,
    issue: z.enum(CRAWL_ISSUE_FLAGS.map(([, n]) => n)).optional().describe('Only URLs with this issue.'), limit: z.number().int().min(1).max(1000).optional() }, bingCrawlIssues],
  ['bing_url_info', 'Bing\'s crawl record for one URL: HTTP status, last crawled, discovered, size and link counts.', { ...bingSite, url: absUrl }, bingUrlInfo],
  ['bing_submit_urls', `Submit URLs to Bing Webmaster Tools (SubmitUrlBatch). WRITE TOOL. Off unless BURNS_GSC_WRITES=on. Up to ${BING_BATCH_MAX} URLs on a verified site per call, within Bing\'s daily and monthly quota (checked first). Without confirm: true it is a dry run. Skips a URL sent in the last 24 hours unless resubmit: true. Every attempt is logged.`, { ...bingSite,
    urls: z.array(absUrl).min(1).max(BING_BATCH_MAX), confirm: z.boolean().optional().describe('Must be true to send. Omit for a dry run.'), resubmit: z.boolean().optional() }, bingSubmitUrls],
];

/** Bing needs no Google login: when signed out of Google, the Bing tools get a plain client. */
let standalone = null;
function bingClient(gsc, now) {
  try { void gsc.api; return gsc; } catch (e) {
    if (e?.code !== 'not_signed_in') throw e;
    return (standalone ||= { api: {}, now: () => now?.() || new Date() });
  }
}

export function buildServer(McpServer, gsc, { now, updateChecker = null } = {}) {
  const server = new McpServer({ name: 'burns-gsc', version: TOOL_VERSION });
  for (const [name, description, inputShape, handler] of TOOLS) {
    server.registerTool(name, {
      title: name.replace(/_/g, ' '),
      description,
      inputSchema: inputShape,
      outputSchema,
      annotations: { title: name.replace(/_/g, ' '), ...(ANNOTATIONS[name] || READ) },
    }, async (args) => {
      updateChecker?.kick(); // background; never awaited
      const update = updateChecker?.warning() || null;
      try {
        checkPlatformTool(name, args);
        const result = await handler(name.startsWith('bing_') ? bingClient(gsc, now) : gsc, args || {}, { now });
        if (update) result.warnings = [...(result.warnings || []), update];
        return toMcp(result);
      } catch (e) {
        return toMcpError(e, name, update);
      }
    });
  }
  return server;
}
