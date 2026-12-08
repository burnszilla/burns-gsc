---
name: search-console-analysis
description: Use the burns-gsc tools to answer Google Search Console questions with numbers you can quote - traffic drops, quick wins, cannibalization, content decay, branded vs non-branded, index status, sitemaps - and to submit sitemaps or URLs safely. Use when the user asks about their Search Console data, SEO performance, clicks, impressions, rankings, indexing, or wants to submit a sitemap or URL.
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
| Why did traffic drop? | `get_site_summary`, `detect_change_points`, `get_ranking_changes`, then `inspect_url` on the pages that lost the most |
| Quick wins | `score_opportunities` (queries ranking 4 to 20, by estimated extra clicks at a better position) |
| Pages losing traffic over months | `find_decaying_content` |
| Two pages competing for a query | `analyze_cannibalization` |
| Brand vs non-brand | `get_branded_split` |
| One page or one query | `get_page_performance`, `get_query_performance` |
| Is this URL indexed? | `inspect_url`, or `inspect_urls` for up to 100 |
| Sitemap health | `list_sitemaps`, `get_sitemap` |
| How much of the traffic do rows explain? | `analyze_row_coverage` |

## Writes: always two steps

`submit_sitemap` and `submit_urls` change things at Google. They are off unless the user turned writes on.

1. Call without `confirm` first. That is a dry run: show the user what would be sent and any preflight problems.
2. Only call again with `confirm: true` after the user says yes in this conversation.

- `submit_sitemap` needs Owner or Full permission and a sitemap that passes preflight.
- `submit_urls` needs Owner permission and the Web Search Indexing API enabled. Google documents the Indexing API for job posting and livestream pages; for other pages it may not speed up crawling. Say so before submitting ordinary pages, and suggest a sitemap instead when there are many URLs.
- Both skip repeats within 24 hours unless `resubmit: true`, and `submit_urls` stops at the daily quota (200 by default). Report skipped URLs and why.

## Answer format

Lead with the answer in one or two sentences, then the numbers with their window (dates), then caveats from `warnings` and `coverage`. Do not invent figures the tools did not return.
