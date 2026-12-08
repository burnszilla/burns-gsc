#!/usr/bin/env node
// Build the Claude Desktop extension: dist/burns-gsc-<version>.mcpb
//   node extension/build.mjs
// Stages the runtime files with production dependencies, writes manifest.json from package.json
// and the tool list, then packs and validates with Anthropic's mcpb CLI.
import { cpSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOOLS } from '../lib/registry.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const stage = join(root, 'dist', 'mcpb');
const out = join(root, 'dist', `burns-gsc-${pkg.version}.mcpb`);
const MCPB = ['-y', '@anthropic-ai/mcpb@2.1.2'];

rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });
for (const f of ['server.mjs', 'lib', 'package.json', 'package-lock.json', 'README.md', 'LICENSE']) cpSync(join(root, f), join(stage, f), { recursive: true });
cpSync(join(root, 'assets', 'logo.png'), join(stage, 'icon.png'));
execFileSync('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: stage, stdio: 'inherit' });

const firstSentence = (d) => d.split(/(?<=\.)\s/)[0];
const manifest = {
  manifest_version: '0.3',
  name: 'burns-gsc',
  display_name: 'burns-gsc: Google Search Console',
  version: pkg.version,
  description: 'Google Search Console analysis that states its coverage, settled dates and data source, plus guarded sitemap and URL submits.',
  long_description: 'Reads: traffic drops, quick wins, cannibalization, content decay, branded vs non-branded, URL inspection and sitemaps from the live Search Console API. Every answer says how much of the data it covers and which days Google has finalized. Writes: submit sitemaps (Search Console API) and notify Google of new, updated or removed URLs (Indexing API). Turn on "Allow sitemap and URL submits"; every write is a dry run until confirmed, and logged and optional team storage of daily history. Sign in with your Google account from the chat (the sign_in tool) or use a service account key. Not made or endorsed by Google.',
  author: { name: pkg.author?.name || 'Stephen Burns', url: 'https://github.com/burnszilla' },
  repository: { type: 'git', url: 'https://github.com/burnszilla/burns-gsc.git' },
  homepage: 'https://github.com/burnszilla/burns-gsc',
  documentation: 'https://github.com/burnszilla/burns-gsc#readme',
  support: 'https://github.com/burnszilla/burns-gsc/issues',
  icon: 'icon.png',
  license: 'MIT',
  keywords: ['google-search-console', 'seo', 'search-analytics', 'mcp'],
  server: {
    type: 'node',
    entry_point: 'server.mjs',
    mcp_config: {
      command: 'node',
      args: ['${__dirname}/server.mjs'],
      env: {
        BURNS_GSC_OAUTH_CLIENT: '${user_config.oauth_client}',
        GOOGLE_APPLICATION_CREDENTIALS: '${user_config.service_account_key}',
        BURNS_GSC_EVENTS_FILE: '${user_config.events_file}',
        BURNS_GSC_WRITES: '${user_config.allow_writes}',
        BURNS_GSC_UPDATE_CHECK: 'off',
      },
    },
  },
  tools: [
    { name: 'sign_in', description: 'Sign in to Google from the chat (only offered until you are signed in).' },
    ...TOOLS.map(([name, description]) => ({ name, description: firstSentence(description) })),
  ],
  user_config: {
    oauth_client: {
      type: 'file', title: 'Google OAuth client file',
      description: 'JSON of a "Desktop app" OAuth client from your Google Cloud project, with the Search Console API enabled. Needed to sign in with your Google account (README, Setup, Option A).',
      required: false,
    },
    service_account_key: {
      type: 'file', title: 'Service account key (instead of signing in)',
      description: 'Optional. A service account JSON key that has been added as a user on your Search Console properties. Wins over a Google sign-in.',
      required: false, sensitive: true,
    },
    events_file: {
      type: 'file', title: 'Custom calendar events',
      description: 'Optional. JSON list of your own launches, sales or migrations, so comparisons that span them are flagged (README, Calendar events).',
      required: false,
    },
    allow_writes: {
      type: 'boolean', title: 'Allow sitemap and URL submits (write)',
      description: 'Turn on to let Claude submit sitemaps (submit_sitemap) and URLs through the Indexing API (submit_urls). Each is a dry run until confirmed, and logged. URL submits need Owner on the property and the Web Search Indexing API enabled. Off: burns-gsc only reads. Sign in again after turning it on so Google grants write access.',
      default: false, required: false,
    },
  },
  compatibility: { platforms: ['darwin', 'win32', 'linux'], runtimes: { node: '>=22.0.0' } },
};
writeFileSync(join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

execFileSync('npx', [...MCPB, 'validate', join(stage, 'manifest.json')], { stdio: 'inherit' });
rmSync(out, { force: true });
execFileSync('npx', [...MCPB, 'pack', stage, out], { stdio: 'inherit' });
console.log(`\nBuilt ${out}`);
