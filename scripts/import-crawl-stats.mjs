#!/usr/bin/env node
// Import Crawl Stats export ZIPs into storage without an MCP client (for a scheduled job).
// Usage (credentials: GOOGLE_APPLICATION_CREDENTIALS or `burns-gsc login --drive`): BURNS_GSC_STORAGE=drive BURNS_GSC_DRIVE_ID=<id> node scripts/import-crawl-stats.mjs [folder-or-zip]
// Exit code 0 when every file imported or was skipped for a known reason, 1 when any failed.
import { Gsc } from '../lib/gsc.mjs';
import { importCrawlStats } from '../lib/crawl.mjs';

const r = await importCrawlStats(new Gsc(), { path: process.argv[2] });
console.log(`${new Date().toISOString()} ${JSON.stringify(r.counts)}`);
for (const o of r.outcomes) if (o.outcome === 'failed') console.log(`FAILED ${o.file}: ${o.message}`);
process.exit(r.counts.failed ? 1 : 0);
