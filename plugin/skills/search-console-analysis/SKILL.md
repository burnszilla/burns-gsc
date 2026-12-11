---
name: search-console-analysis
description: Use the burns-gsc tools to answer Google Search Console questions with numbers you can quote - traffic drops, quick wins, cannibalization, content decay, branded vs non-branded, index status, sitemaps - and to submit sitemaps or URLs safely. Use when the user asks about their Search Console data, SEO performance, clicks, impressions, rankings, indexing, or wants to submit a sitemap or URL. Also covers one-call reports (traffic-drop diagnosis, weekly brief, all properties), Core Web Vitals, Google Analytics 4 sessions and Bing Webmaster Tools data when connected.
---

# Search Console analysis with burns-gsc

burns-gsc returns every result in one envelope: `status`, `dataSource`, `warnings`, the date `window`, `settledThrough`, and a `coverage` block. Read those before the numbers.

## Ground rules

1. **Start with `list_sites`.** Pass `siteUrl` exactly as listed (`https://www.example.com/` or `sc-domain:example.com`). A near match fails.
2. **Quote totals from `get_site_summary`**, not by adding up rows. Rows from `query_top_queries` and `query_top_pages` cover part of the traffic; their `coverage.clicksCovered` says how much. Say so when it is below about 0.9.
3. **Recent days are not final.** Windows end at `settledThrough` by default. If the user asks about "today" or "yesterday", say Google has not finalized those days and the numbers will change.
4. **Repeat the warnings.** `CALENDAR_EVENT_IN_WINDOW` (a holiday or custom event in one window only), coverage and sampling warnings change what a comparison means. Mention them in the answer.
5. **Not signed in?** If a tool returns `not_signed_in`, call `sign_in`, tell the user to approve in the browser, then retry. If a write returns `insufficient_scope`, the user turns on "Allow sitemap and URL submits" in the plugin settings and you call `sign_in` again.

## Common questions

| Question | Tools, in order |
|---|---|
| How is the site doing? | `get_site_summary` (window vs the prior period) |
| Why did traffic drop? | `diagnose_traffic_drop` (one call), then drill in with `get_page_performance` or `inspect_url`. If `crawlStatsChecked` is false, say crawl rate and server errors were not checked; don't claim Google's crawl was fine. AI findings (`aiOverviews`, `aiPages`) are leads, not proof that AI answers took the clicks |
| Weekly update | `weekly_report` (add `propertyId` for GA4, `bingSiteUrl` for Bing) |
| All my sites at once | `multi_site_overview` (`sortBy: clicksPct` puts the biggest drops first) |
| Queries we lost | `find_lost_queries` (clicksToZero is observed; check notObserved before calling it lost) |
| Page speed / Core Web Vitals | `get_core_web_vitals` (field data; needs a CrUX key) |
| Quick wins | `score_opportunities` (queries ranking 4 to 20, by estimated extra clicks at a better position) |
| Pages losing traffic over months | `find_decaying_content` |
| Two pages competing for a query | `analyze_cannibalization` |
| Brand vs non-brand | `get_branded_split` |
| AI Overviews / AI Mode traffic | `get_ai_performance` (AI share of clicks and impressions, by page, country, device or date; data from 2026-05-18; no query or position, a Google limit). `scope: "generativeAi"` on `get_site_summary`, `query_top_pages`, `get_page_performance` |
| YouTube, Instagram, TikTok or X profile | `list_sites` shows `propertyType: platform` with `platform` and `handle`. Use the search reads and reports; sitemaps, inspection, submits, Core Web Vitals and Bing do not apply |
| Pages in AI answers with no clicks | `find_ai_no_click_pages`. Lead with `zeroIsUnusual` pages, but say the expectation assumes AI impressions click at the page's usual rate, which varies by site; a zero under 3 expected clicks is chance, say so |
| One page or one query | `get_page_performance`, `get_query_performance` |
| Is this URL indexed? | `inspect_url`, or `inspect_urls` for up to 100 |
| Sitemap health | `list_sitemaps`, `get_sitemap` |
| How much of the traffic do rows explain? | `analyze_row_coverage` |
| GA4 traffic, organic landing pages | `ga4_list_properties`, then `ga4_get_summary` or `ga4_organic_landing_pages` |
| Are Search Console clicks reaching GA4? | `compare_clicks_to_sessions` (needs `siteUrl` and `propertyId`) |
| How does Bing compare? | `compare_search_engines`, or `bing_get_site_summary`, `bing_top_queries`, `bing_top_pages` |
| Bing crawl problems | `bing_crawl_issues`, `bing_url_info` |
| Who is on the site now? | `ga4_realtime` |

## GA4 and Bing caveats

- GA4 numbers for the last 2 days can still change. Repeat `GA4_SAMPLED` and `GA4_THRESHOLDED` warnings; they mean estimates or missing small rows.
- A click is not a session. Treat `clicks_without_sessions` as something to check (tag, redirect, consent), not as lost traffic.
- Bing site totals include Chat, News, Images and other verticals; Bing query and page rows are weekly web rows. Never add Bing rows up and call them the total, and never add Bing to Google without saying the definitions differ.
- Report findings and highlights keep their `source` section. Quote them as leads to check, not as the cause.
- Core Web Vitals are field data over 28 days; a page with no record is shown with the origin, which is the whole site, not that page.
- If a GA4 tool returns `ga4_unavailable` or `insufficient_scope`, the user turns on "Connect Google Analytics 4" and you call `sign_in` again. If a Bing tool returns `bing_not_configured`, the user adds the Bing API key in settings; `crux_not_configured` means the Chrome UX Report API key.

## Writes: always two steps

`submit_sitemap`, `submit_urls` and `bing_submit_urls` change things at Google or Bing. They are off unless the user turned writes on.

1. Call without `confirm` first. That is a dry run: show the user what would be sent and any preflight problems.
2. Only call again with `confirm: true` after the user says yes in this conversation.

- `submit_sitemap` needs Owner or Full permission and a sitemap that passes preflight.
- `submit_urls` needs Owner permission and the Web Search Indexing API enabled. Google documents the Indexing API for job posting and livestream pages; for other pages it may not speed up crawling. Say so before submitting ordinary pages, and suggest a sitemap instead when there are many URLs.
- Both skip repeats within 24 hours unless `resubmit: true`, and `submit_urls` stops at the daily quota (200 by default). Report skipped URLs and why.

## Answer format

Lead with the answer in one or two sentences, then the numbers with their window (dates), then caveats from `warnings` and `coverage`. Do not invent figures the tools did not return.
