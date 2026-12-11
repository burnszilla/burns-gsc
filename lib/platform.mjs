// Platform properties: YouTube, Instagram, TikTok and X profiles verified in Search Console (added to
// the API on December 9, 2026). Their siteUrl starts with "sc-creator-profile:". They report Google
// Search, Discover and News performance for the profile; they have no sitemaps, no URL inspection,
// no Indexing API, no Chrome UX Report origin and no Bing site.
import { GscError } from './gsc.mjs';

export const PLATFORM_PREFIX = 'sc-creator-profile:';
export const isPlatformProperty = (siteUrl) => typeof siteUrl === 'string' && siteUrl.toLowerCase().startsWith(PLATFORM_PREFIX);

/** Kind of Search Console property, from its siteUrl. */
export function propertyType(siteUrl) {
  if (isPlatformProperty(siteUrl)) return 'platform';
  if (String(siteUrl).startsWith('sc-domain:')) return 'domain';
  return 'urlPrefix';
}

// Tools that read or write something only a website has, with what is missing.
export const WEBSITE_ONLY_TOOLS = new Map([
  ['list_sitemaps', 'sitemaps'], ['get_sitemap', 'sitemaps'], ['submit_sitemap', 'sitemaps'],
  ['inspect_url', 'URL inspection'], ['inspect_urls', 'URL inspection'],
  ['submit_urls', 'Indexing API submits'], ['get_url_submission_status', 'Indexing API submits'],
  ['get_core_web_vitals', 'Core Web Vitals (Chrome measures websites, not profiles)'],
  ['compare_search_engines', 'a Bing Webmaster Tools site'],
  ['import_crawl_stats', 'Crawl Stats'], ['get_crawl_stats', 'Crawl Stats'],
  ['compare_clicks_to_sessions', 'GA4 sessions for its pages'],
]);

/** Refuse a website-only tool on a platform property before anything is sent. */
export function checkPlatformTool(name, args) {
  const missing = WEBSITE_ONLY_TOOLS.get(name);
  if (!missing || !isPlatformProperty(args?.siteUrl)) return;
  throw new GscError('bad_request', `${args.siteUrl} is a platform property (a social or video profile), and platform properties have no ${missing}.`, {
    reason: 'platform_property', why: 'Search Console reports only Google Search, Discover and News performance for platform properties.',
    nextStep: 'Use get_site_summary, query_top_queries, query_top_pages, get_ai_performance or weekly_report for this profile, or pass a website property from list_sites.',
  });
}
