<p align="center"><img src="assets/logo.png" alt="burns-gsc logo: a toolbox with a rising bar chart, on fire" width="160"></p>

# burns-gsc

A Google Search Console MCP server for SEO teams: analysis you can quote, plus sitemap and URL submits. Every answer states what it covers, so an agent can quote verified totals instead of adding up partial rows.

It works on the live Search Console API with your own Google login or a service account.

- **Read:** always on. Performance, traffic drops, quick wins, cannibalization, content decay, branded split, URL inspection and sitemap status.
- **Write:** you turn it on. `submit_sitemap` submits sitemaps through the Search Console API. `submit_urls` notifies Google of new, updated or removed URLs through the Indexing API. Both run a dry run until you confirm, refuse repeats within 24 hours and log every attempt (see [write rules](#sitemaps-url-submits-url-inspection-and-write-rules)). Team storage saves daily history, results, logs and crawl stats to a folder or a Google shared drive (see [Team storage and crawl stats](#team-storage-and-crawl-stats)).

## Install

| Where | How |
|---|---|
| **Claude Desktop** | Download `burns-gsc-<version>.mcpb` from the [latest release](https://github.com/burnszilla/burns-gsc/releases/latest) and double-click it. Sign in from the chat; no terminal or Node.js needed. [Steps](#claude-desktop-one-click-install) |
| **Claude Code (plugin)** | `/plugin install burns-gsc --marketplace burnszilla/burns-gsc`: the server plus a skill that teaches Claude the tools. See [plugin/](plugin/). |
| **Claude Code (server only)** | `claude mcp add --scope user burns-gsc -- npx -y burns-gsc@latest` |
| **Codex, Cursor, other MCP clients** | Run `npx -y burns-gsc@latest` as a stdio server. [Register it](#register-it) |
| **Docker** | [Build the image](#docker) and mount a service account key. |

All of them need a Google sign-in or a service account first: see [Setup](#setup).

## Tools

| Tool | What it answers |
|---|---|
| `sign_in` | Claude Desktop extension: sign in to Google from the chat, or sign in again to add write access after turning writes on. |
| `list_sites` | Which properties can I read? |
| `get_site_summary` | Totals for a window and the prior period, with changes. Quote totals from here. |
| `query_search_analytics` | Any dimensions, with coverage against a matching total. |
| `query_top_queries`, `query_top_pages` | Top rows by clicks, with coverage. |
| `get_page_performance`, `get_query_performance` | Daily series for one page or query (the drill-down). |
| `get_ranking_changes` | Queries or pages that moved in position between two periods. |
| `find_decaying_content` | Pages or queries losing clicks against a baseline, by severity and likely pattern. |
| `analyze_cannibalization` | Queries where several pages split impressions. Leads to review, not proof. |
| `detect_change_points` | Dates where daily clicks or impressions moved to a new level. |
| `score_opportunities` | Queries in positions 4-20 ranked by estimated click upside, from the property's own CTR curve. |
| `analyze_row_coverage` | How much traffic the query rows and page rows carry. |
| `get_branded_split` | Branded vs non-branded traffic from Google's classification, with changes and breakdowns. |
| `list_sitemaps`, `get_sitemap` | Submitted sitemaps with errors, warnings, pending and stale flags. |
| `inspect_url`, `inspect_urls` | Google's indexed view of URLs: verdict, canonicals, robots, noindex, last crawl. |
| `submit_urls`, `get_url_submission_status` | **Write.** Tell Google up to 100 URLs were updated or deleted (Indexing API), then check when Google received each notification. Same switch as `submit_sitemap`. |
| `submit_sitemap` | **Write.** Submit a sitemap to Search Console, with preflight checks and write rules. Turn on with `BURNS_GSC_WRITES=on` (or the extension setting). |
| `save_daily_history`, `read_history` | Save final daily totals and page/query rows to team storage, then read them back past the 16 months Search Console keeps. Storage off by default. |
| `save_result` | Save a JSON result to the property's folder in team storage. |
| `import_crawl_stats`, `get_crawl_stats` | Import Crawl Stats export ZIPs (no API exists) and read the crawl history: daily requests, bytes, response time, shifts, response code and Googlebot mix, host status. |

Dates are optional. With no dates, a tool reads the last 28 days that Search Console has finished processing.

## Response contract (version 1)

Every successful result has `contractVersion`, `tool`, `status` (`ok`, `partial`, or `empty`), `dataSource: "api"`, `warnings`, and `requests`. The fields below appear where they apply.

| Field | Meaning |
|---|---|
| `settledThrough`, `firstIncompleteDate`, `settledSource` | The last finished day. It comes from the API's `metadata.firstIncompleteDate` in a date-grouped `dataState: "all"` probe over the last 10 days. It is null when the API gives no boundary. |
| `window` | The dates read, why the end date was chosen (`endSource`), and the `dataState` sent to the API. |
| `partialDays` | Days in the window after `settledThrough`. They read low. The window is reported, never shortened. |
| `coverage.denominator` | Totals read with the same window, search type, `dataState`, filters, and aggregation as the rows. Quote totals from here. |
| `coverage.siteTotals` | Unfiltered property totals, for context. |
| `coverage.clicksCovered`, `impressionsCovered` | Share of the denominator that the fetched rows carry (0-1). |
| `coverage.unaccountedClicksShare` | The rest. The cause is unknown: privacy-suppressed queries, rows Google omits, and the scan budget all contribute. |
| `coverage.stopReason` | `short_page` (the API ran out), `scan_budget` (we stopped), or `empty`. Neither proves every row was returned. |
| `listKey`, `sortedBy`, `sortOrder`, `sortScope` | Which field holds the rows and how they are sorted. `sortScope: "fetchedRows"` means the sort was applied only to fetched rows. |
| `emptyBecause`, `nextStep`, `methodLimits` | Why a result is empty, what to call next, and what the method cannot see. |
| `requests` | Every API request the tool made, including probes and totals, with retrieval times. |

Units: `ctrPercent` is 0-100; CTR changes are percentage points; `position` is impression-weighted and lower is better; `positionDelta` is current minus comparison, so positive is worse.

Errors set `isError: true`. The first text block is `code: message`. The second is JSON with `reason`, `why`, `nextStep`, `retryable`, and `googleReason`. One exception: arguments that fail the input schema (a wrong enum value, a missing required field) are rejected by the MCP SDK before the tool runs, so those errors have only the SDK's single text block.

Both windows of a comparison read the same `dataState`, so identical dates always return identical numbers. When the two windows differ in length, every percentage change compares per-day rates (`changes.basis: "per_day"`).

## Setup

You need Node.js 22 or later and a Google account that can see your Search Console properties. Pick one way to sign in.

### Claude Desktop: one-click install

1. Download `burns-gsc-<version>.mcpb` from the [latest release](https://github.com/burnszilla/burns-gsc/releases/latest).
2. Double-click it, or drag it into Claude Desktop (Settings > Extensions), and click **Install**.
3. In the extension settings, choose your **Google OAuth client file** (steps 1 to 3 of Option A below), or a **service account key** (Option B).
4. In a chat, ask Claude to sign in to burns-gsc. It calls the `sign_in` tool, your browser opens, and once you approve, every tool works. The login is saved on your computer, so this happens once.
5. To submit sitemaps or URLs later, turn on **Allow sitemap and URL submits** in the extension settings, then ask Claude to sign in to burns-gsc again. `sign_in` sees the saved login lacks write access and asks Google for it.

Claude Desktop runs the extension with its own Node.js, so you do not need Node installed. Claude Code, Codex and other MCP clients use the options below.

### Option A: sign in with your Google account (simplest)

You use the Search Console access you already have. No one has to add a service account to your properties.

1. In the [Google Cloud console](https://console.cloud.google.com/), pick or create a project and enable the **Google Search Console API** (APIs & Services > Library). To submit URLs, also enable the **Web Search Indexing API**.
2. Set up the OAuth consent screen (APIs & Services > OAuth consent screen). Choose **External**, leave it in **Testing**, and add your own Google account as a test user.
3. Create an OAuth client: APIs & Services > Credentials > Create credentials > OAuth client ID > **Desktop app**. Download the JSON.
4. Sign in:

```bash
npx -y burns-gsc@latest login --client ~/Downloads/client_secret_XXXX.json
```

Your browser opens. Approve the access and the login is saved to `~/.config/burns-gsc/credentials.json` (mode 600). burns-gsc finds it automatically.

Add `--write` to allow sitemap and URL submits, or `--drive` to allow Drive storage. A login made without them can only read. Google asks you to sign in again every 7 days while the consent screen is in Testing; publish the app (APIs & Services > OAuth consent screen > Publish) to keep a login longer.

### Option B: use a service account (teams, servers, scheduled jobs)

1. In a Google Cloud project with the **Google Search Console API** enabled, create a service account (IAM & Admin > Service Accounts > Create) and add a JSON key. Give each person their own service account. Share keys only through a secrets manager, never chat or email, and rotate them regularly.
2. Save the key as `~/.config/gsc/credentials.json` and make it private:

```bash
mkdir -p ~/.config/gsc && chmod 700 ~/.config/gsc
chmod 600 ~/.config/gsc/credentials.json
```

3. Give it access. A **property owner** must do this; Full and Restricted users cannot add users. In Search Console, open each property, then **Settings > Users and permissions > Add user**. Enter the service account's email (the `client_email` value in the key file) with **Restricted** permission. Restricted is enough for reads.
4. Set `GOOGLE_APPLICATION_CREDENTIALS` to the key file when you register the server (below). If it is set, it wins over a saved login.

### Register it

Claude Code:

```bash
claude mcp add --scope user burns-gsc -- npx -y burns-gsc@latest
```

With a service account:

```bash
claude mcp add --scope user burns-gsc \
  -e GOOGLE_APPLICATION_CREDENTIALS=$HOME/.config/gsc/credentials.json \
  -- npx -y burns-gsc@latest
```

Codex:

```bash
codex mcp add burns-gsc -- npx -y burns-gsc@latest
```

Any other MCP client: run `npx -y burns-gsc@latest` as a stdio server.

Start a new session, then ask: "Use burns-gsc to list my sites."

`@latest` checks npm for a new version each time the server starts, so you stay current without doing anything.

### Docker

```bash
docker build -t burns-gsc .
docker run -i --rm -v /path/to/key.json:/key.json:ro -e GOOGLE_APPLICATION_CREDENTIALS=/key.json burns-gsc
```

Use a service account key, or a login file made on the host with `burns-gsc login` (mount it and point `GOOGLE_APPLICATION_CREDENTIALS` at it). The browser sign-in does not work inside a container.

### Run from a clone (contributors)

```bash
git clone https://github.com/burnszilla/burns-gsc.git
cd burns-gsc
npm install
npm test
npm run smoke
```

Register `node /path/to/burns-gsc/server.mjs` instead of `npx`. A clone checks GitHub every 6 hours and adds an `UPDATE_AVAILABLE` warning to results when it is behind `main`; run `git pull && npm install` to update. Set `BURNS_GSC_UPDATE_CHECK=off` to turn the check off.

`npm run smoke` reads the first property your credentials can see and runs 17 live checks (`npm run smoke -- https://www.example.com/` for a specific one). `npm run qa` is a full live pass: the 13 analysis tools on every property you can read, edge cases, error handling, and numbers cross-checked against raw API calls. It takes a few minutes. `SKIP` lines are checks that do not apply to that property.

### Settings

| Variable | Default | What it does |
|---|---|---|
| `GOOGLE_APPLICATION_CREDENTIALS` | unset | Service account key (or any credentials file). Wins over a saved login. |
| `BURNS_GSC_CREDENTIALS` | `~/.config/burns-gsc/credentials.json` | Where `login` saves and the server looks for the login. |
| `BURNS_GSC_OAUTH_CLIENT` | unset | OAuth client file for `login`, instead of `--client`. If set (even empty) and there is no login yet, the server starts signed out and offers the `sign_in` tool instead of exiting. |
| `BURNS_GSC_CALENDAR` | `us-holidays` | Built-in calendar events: `us-holidays` (Thanksgiving week, Christmas to New Year) or `none`. |
| `BURNS_GSC_EVENTS_FILE` | unset | JSON file of your own events, below. |
| `BURNS_GSC_WRITES`, `BURNS_GSC_WRITE_SITES` | off | Allow `submit_sitemap` and `submit_urls`, optionally only for listed properties. |
| `BURNS_GSC_INDEXING_DAILY_LIMIT` | `200` | Indexing API notifications `submit_urls` sends per day (Pacific). Raise it only if Google raised your project's quota. |
| `BURNS_GSC_DATA_DIR` | `~/.burns-gsc` | Local write log and quota state. |
| `BURNS_GSC_STORAGE`, `BURNS_GSC_STORE_DIR`, `BURNS_GSC_DRIVE_ID`, `BURNS_GSC_STORE_QUERIES` | off | Saved history, below. |
| `BURNS_GSC_UPDATE_CHECK` | on | Clone installs only: `off` stops the GitHub update check. |

### Calendar events

Comparisons and change points are flagged when they sit near an event that moves traffic, so a holiday dip is not read as a ranking loss. US holidays are on by default. Add your own launches, sales, seasonal peaks or migrations with `BURNS_GSC_EVENTS_FILE`:

```json
[
  { "name": "Spring sale", "start": "03-10", "end": "03-17" },
  { "name": "Site migration", "start": "2026-05-04", "end": "2026-05-10" }
]
```

`MM-DD` dates repeat every year; `YYYY-MM-DD` dates happen once. A yearly event can wrap the new year (`"12-28"` to `"01-03"`).

### Sitemaps, URL submits, URL inspection, and write rules

`list_sitemaps`, `get_sitemap`, `inspect_url`, and `inspect_urls` are reads. `inspect_urls` takes up to 100 URLs, sorts the worst first, and stops cleanly at Google's per-property quota (600 a minute, 2,000 a day), returning the URLs it did not inspect. The quota count is shared by every burns-gsc process on the machine.

`submit_sitemap` and `submit_urls` are the tools that change anything at Google. Rules for `submit_sitemap`:

- **Off by default.** Set `BURNS_GSC_WRITES=on` in the server's environment. Optionally set `BURNS_GSC_WRITE_SITES` to a comma-separated list of exact `siteUrl` values.
- **Permission.** Your account or service account must be Owner or Full on the property (checked with `list_sites` first). Restricted users can inspect URLs but cannot submit.
- **Preflight.** The sitemap must be inside the property, resolve to a public address (checked again at connect time), return HTTP 200 without a redirect, and parse as a well-formed urlset, sitemap index, RSS, Atom, or text list under 50 MB and 50,000 entries. External XML entities are refused.
- **Two steps.** Without `confirm: true` the call is a dry run.
- **No repeats.** A sitemap submitted through burns-gsc in the last 24 hours is refused unless `resubmit: true`. The check and reservation run under a lock, so concurrent calls cannot both pass.
- **Audit log.** Every attempt, including refusals, is appended and fsynced to `write-log.jsonl` in `BURNS_GSC_DATA_DIR` (default `~/.burns-gsc`). A `submitting` entry is written before Google is called; if it cannot be written, nothing is submitted.
- There are no add-site or remove-site tools, and no tool deletes a sitemap.

Rules for `submit_urls` (Indexing API):

- **Same switch.** Off unless `BURNS_GSC_WRITES=on`, limited by `BURNS_GSC_WRITE_SITES` when set.
- **Setup.** Enable the **Web Search Indexing API** in the same Google Cloud project as the Search Console API. A Google login needs `login --write`, which asks for the Indexing API scope too.
- **Owner only.** Google accepts notifications only from a verified Owner of the property (checked with `list_sites` first). Full users cannot submit URLs.
- **Up to 100 URLs per call**, all inside the property. `type` is `URL_UPDATED` (default) or `URL_DELETED` for pages that are gone.
- **Two steps.** Without `confirm: true` the call is a dry run that lists what would be sent.
- **No repeats.** A URL sent with the same type in the last 24 hours is skipped unless `resubmit: true`.
- **Daily quota.** Google's default is 200 notifications a day per Cloud project, reset at midnight Pacific. burns-gsc counts what it sent today and skips the rest; set `BURNS_GSC_INDEXING_DAILY_LIMIT` if Google raised your quota.
- **Audit log.** Each URL gets a `submitting` entry before Google is called and a `submitted` or `failed` entry after, in the same `write-log.jsonl`.
- **What it does and does not do.** Google documents the Indexing API for pages with job posting or livestream structured data. For other pages Google may accept the notification and still not crawl sooner. Sitemaps and internal links stay the main way Google finds pages. `get_url_submission_status` shows when Google received a notification, not whether a page is indexed; use `inspect_url` for that.

### Team storage and crawl stats

Storage is off unless `BURNS_GSC_STORAGE` is set:

- `BURNS_GSC_STORAGE=local` saves under `BURNS_GSC_STORE_DIR` (default `~/.burns-gsc/store`), one folder per property.
- `BURNS_GSC_STORAGE=drive` with `BURNS_GSC_DRIVE_ID=<shared drive id>` saves to the team's Google shared drive. Your account or service account must be a member of the drive (Contributor is enough); a Google login needs `login --drive`. The drive root holds `properties.json`, which maps each exact `siteUrl` to its folders; properties not listed there, or listed as excluded, are refused. A drive manager adds properties and runs `node scripts/provision-drive.mjs --apply` to create their folders.
- `BURNS_GSC_STORE_QUERIES=off` stops query text from being saved (page and totals still save).

Rules that hold in both modes:

- **Access follows Search Console.** Saving or reading a property's stored data needs Owner, Full or Restricted access to that property for your account or service account. Who can open the files directly is set by the drive's sharing, so share property folders only with people who may see that property's queries and URLs.
- **Write once.** Every save is a new file; nothing is edited or deleted. Daily history writes the day's CSV first and a `.meta.json` with its checksum last; readers use only days whose meta file and matching CSV are both present, and the newest version of a day wins.
- **Final data only.** `save_daily_history` saves days Google reports as final, skips days already saved (unless `overwrite: true`, which writes a new version), handles up to 31 days per call, and stops cleanly on a quota error, listing the days it did not attempt. Call it again to continue a backfill.
- **Row ceilings.** Google returns at most 5,000 rows a day grouped by query alone and 50,000 for page or query plus page. `query_page` gives fuller query data at a higher quota cost. Each day's meta file records how much of the day total its rows carry.
- **Observed only.** `read_history` in `top_rows` mode sums the rows that were saved. A page or query missing on a day was not saved that day; its traffic is unknown, not zero. Missing days are listed.
- **Crawl stats.** Google has no Crawl Stats API. Export the report (Settings > Crawl stats > Export > Download CSV), then run `import_crawl_stats` on the ZIP or on a folder of them (default `~/Downloads`). Each export is matched to its property by file name, imported once (by checksum), and kept, so the daily history grows past the report's 90 days. A URL-prefix export (file name like `https___host_`) is filed under that prefix property; a host or domain export (bare host name) is filed under the covering `sc-domain:` property. `node scripts/import-crawl-stats.mjs <folder>` runs the same import from a scheduler and exits 1 if any file failed. The breakdown tables (response, file type, purpose, Googlebot type) cover the export's whole window, so they are compared export to export.
- Sitemap submissions and `inspect_urls` runs are also copied to the property's `logs` folder when storage is on. The local fsynced logs in `BURNS_GSC_DATA_DIR` stay the record of truth.

### November 2026 API options

- `get_branded_split` reports branded and non-branded clicks and impressions from Google's `brandedClassification` (data from 2026-02-21; top-level properties only), with the prior period and an optional breakdown by page, country, device, date, or query. URL-prefix and subdomain properties are not classified by Google, so the tool reads a covering `sc-domain:` property filtered to the site's pages and says so in a warning.
- Every read accepts `branded: "BRANDED" | "NON_BRANDED"`, plus `countries` and `devices` lists (exact-match filter lists).
- `searchType: "webMultimodal"` reads Lens, Circle to Search, and image-upload traffic.
- Google rules, checked before the request is sent: multimodal data cannot be grouped or filtered by query; branded data is not available for Discover, Google News, or multimodal; a branded filter cannot be combined with a query filter (grouping by query and brandedClassification together works); filter lists support only country and device, and not together with a single filter on the same dimension.
- AI Overviews and AI Mode data (the Generative AI report in Search Console) is not in the API, so this server cannot read it.

## Limits

- The API returns at most 25,000 rows per request. Google documents a limit of about 50,000 rows per day per search type. On large properties, query rows cover roughly 70% of clicks; the rest is in the totals only.
- The live API keeps 16 months. Saved history (`save_daily_history`) keeps days past that, from the day you start saving. A BigQuery bulk export would capture fuller rows going forward.
- `score_opportunities` returns two estimates. `estimatedClickUpside` is the upper bound: the property's own CTR at the target position. `adjustedClickUpside` scales that target by how the query performs against the curve today (capped at 1), and rows sort by it. The CTR curve is built so that one anomalous high-impression query cannot set it, and it always falls with position. `score_opportunities`, and `get_ranking_changes` and `find_decaying_content` in query mode, also report `rowCoverage` (the share of clicks the query rows carry) and warn with `LOW_ROW_COVERAGE` under 50%, or `COVERAGE_INVALID` when the total cannot serve as a denominator. Rows with `ctrFlag: "far_below_own_curve"` have under a quarter of the property's own CTR at that position, The flag measures CTR only, not its cause. Possible causes include SERP features or AI answers, navigational intent, and impressions from other countries or automated traffic. Segment by country and device and check the SERP before counting that upside.
- `detect_change_points` excludes known unsettled days and refuses to run when the settled boundary is unknown and no `endDate` is given. With an explicit `endDate` and no known boundary, recent days may be incomplete; the result carries a `RECENT_DAYS_UNVERIFIED` warning. Two opposite breaks within 21 days that net out within 20% are marked `shape: "transient_spike"` (or `transient_dip`) with `netChangePct`; read them as one event. Breaks within 7 days of a calendar event carry `nearCalendarEvent`. Days before the first observed row are excluded, not counted as zero. Steady ramps are reported as `trend`, not as steps.
- Comparisons warn (`CALENDAR_EVENT_IN_WINDOW`) when one window contains a calendar event (Thanksgiving week, Christmas to New Year, or one of your own) and the other does not. Year-over-year windows are like for like and are not flagged. Event dates are approximate US windows.
- `analyze_cannibalization` sums each page's impressions and clicks as `impressionsAcrossPages` and `clicksAcrossPages` (they can exceed the query's own totals) and tags `likelySitelinks` when two or more pages average position 1.5 or better; those sort last.
- Regex filters are parsed with an RE2 parser before the request, because Search Console returns no rows, not an error, for a pattern it cannot read.
- Search appearance rows overlap, so coverage shares are null for them. `searchAppearance` can be grouped only on its own; filter other reads by a search appearance value instead.

## Privacy

burns-gsc talks only to Google's APIs (and your own sitemap URLs) and sends nothing to the author or anyone else. See [PRIVACY.md](PRIVACY.md).

## License

MIT. See [LICENSE](LICENSE).
