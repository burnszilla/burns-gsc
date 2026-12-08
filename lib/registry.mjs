// Tool registry: input schemas, output schema, annotations, and handlers.
import { z } from 'zod';
import { toMcp, toMcpError, SEARCH_TYPES, FILTER_OPERATORS, FILTER_DIMENSIONS, CONTRACT_VERSION } from './contract.mjs';
import { listSites, getSiteSummary, queryTopQueries, queryTopPages, querySearchAnalytics, getPagePerformance, getQueryPerformance } from './reads.mjs';
import { getRankingChanges, findDecayingContent, analyzeCannibalization, detectChangePoints, scoreOpportunities, analyzeRowCoverage } from './analyses.mjs';
import { listSitemaps, getSitemap, submitSitemap, inspectUrl, inspectUrls, submitUrls, getUrlSubmissionStatus } from './indexing.mjs';
import { getBrandedSplit } from './branded.mjs';
import { saveDailyHistory, readHistory, saveResult } from './history.mjs';
import { importCrawlStats, getCrawlStats } from './crawl.mjs';
import { TOOL_VERSION } from './version.mjs';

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
export const WRITE_TOOLS = new Set(['submit_sitemap', 'submit_urls', 'save_daily_history', 'save_result', 'import_crawl_stats']);
const ANNOTATIONS = { submit_sitemap: WRITE, submit_urls: WRITE, save_daily_history: SAVE, import_crawl_stats: SAVE, save_result: SAVE_ONCE };
const absUrl = z.string().url().refine((u) => /^https?:\/\//.test(u), 'Must be an http(s) URL.');

export const TOOLS = [
  ['list_sites', 'List the Search Console properties the service account can read. Start here for siteUrl values.', {}, listSites],
  ['get_site_summary', 'Property totals for a window (default: last 28 settled days) with the prior same-length period, changes, and per-day rates. Quote totals from here.', { ...site, ...windowArgs, ...filterArgs, ...cmpArgs }, getSiteSummary],
  ['query_search_analytics', 'Flexible rows read for any dimensions, with coverage against a matching total, declared sort, and settled-date annotation.', { ...site, ...windowArgs, ...filterArgs, ...listArgs,
    dimensions: z.array(z.enum(['query', 'page', 'country', 'device', 'date', 'searchAppearance', 'brandedClassification'])).optional(),
    aggregationType: z.enum(['auto', 'byPage', 'byProperty']).optional(),
    sortBy: z.enum(['clicks', 'impressions', 'ctrPercent', 'position']).optional(), sortOrder: z.enum(['asc', 'desc']).optional() }, querySearchAnalytics],
  ['query_top_queries', 'Top queries by clicks, with coverage of the property total.', { ...site, ...windowArgs, ...filterArgs, ...listArgs, sortBy: z.enum(['clicks', 'impressions', 'ctrPercent', 'position']).optional(), sortOrder: z.enum(['asc', 'desc']).optional() }, queryTopQueries],
  ['query_top_pages', 'Top landing pages by clicks (byPage), with coverage of the page total.', { ...site, ...windowArgs, ...filterArgs, ...listArgs, sortBy: z.enum(['clicks', 'impressions', 'ctrPercent', 'position']).optional(), sortOrder: z.enum(['asc', 'desc']).optional() }, queryTopPages],
  ['get_page_performance', 'Daily clicks, impressions, CTR and position for one page, optionally for one query. The drill-down after a top-pages or decay result.', { ...site, ...windowArgs, pageUrl: z.string().url(), query: z.string().optional(), country: filterArgs.country, device: filterArgs.device, countries: filterArgs.countries, devices: filterArgs.devices, branded: filterArgs.branded }, getPagePerformance],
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
];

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
        const result = await handler(gsc, args || {}, { now });
        if (update) result.warnings = [...(result.warnings || []), update];
        return toMcp(result);
      } catch (e) {
        return toMcpError(e, name, update);
      }
    });
  }
  return server;
}
