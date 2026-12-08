# burns-gsc plugin for Claude

![burns-gsc logo](.claude-plugin/icon.png)

This plugin connects Claude to your Google Search Console data through the burns-gsc MCP server, and adds a skill that teaches Claude to answer with numbers you can quote: totals from the right tool, the share of traffic the rows cover, and which days Google has not finalized yet.

It reads performance, traffic drops, quick wins, cannibalization, content decay, branded split, URL inspection and sitemap status. If you turn writes on, it can also submit sitemaps and notify Google of new, updated or removed URLs through the Indexing API. Every write is a dry run until you confirm it, and every attempt is logged on your computer.

## What it runs

- **MCP server:** `npx -y burns-gsc@0.6.3`, the published [burns-gsc](https://www.npmjs.com/package/burns-gsc) package (source: [github.com/burnszilla/burns-gsc](https://github.com/burnszilla/burns-gsc), MIT). npm downloads it the first time. Node.js 22 or later is needed.
- **Skill:** `search-console-analysis`, instructions only. It runs nothing.

## What it connects to

- Google APIs only: the Search Console API, the Web Search Indexing API (only for `submit_urls`), Google sign-in, and Google Drive only if you turn on Drive storage.
- When you sign in, a one-time page on `127.0.0.1` on your computer receives Google's reply.
- To fetch the sitemap you submit, it requests that URL on your own site before submitting it.
- Nothing is sent to the author or any other service. See [PRIVACY.md](https://github.com/burnszilla/burns-gsc/blob/main/PRIVACY.md).

## Install

In Claude Code:

```
/plugin install burns-gsc --marketplace burnszilla/burns-gsc
```

## Setup

1. In Google Cloud, enable the **Google Search Console API** (and the **Web Search Indexing API** for URL submits), and create an OAuth client of type **Desktop app**. Download its JSON. Full steps: [Setup, Option A](https://github.com/burnszilla/burns-gsc#setup).
2. Install the plugin and set **Google OAuth client file** to that JSON. Or set **Service account key** instead.
3. Ask Claude to sign in to burns-gsc. Your browser opens; approve, and the login is saved on your computer.

To submit sitemaps or URLs, turn on **Allow sitemap and URL submits** and ask Claude to sign in again.

Not made or endorsed by Google.
