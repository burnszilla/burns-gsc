// `burns-gsc login`: sign in with a Google account instead of a service account.
//
// Uses an OAuth client of type "Desktop app" from your own Google Cloud project (Google does not
// allow a shared client for Search Console scopes without app verification). The flow runs a
// one-shot server on 127.0.0.1, uses PKCE and a state check, and saves a refresh token as an
// `authorized_user` file with mode 600. Nothing leaves your machine except the calls to Google.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { google } from 'googleapis';
import { defaultLoginPath, SCOPES } from './auth.mjs';

const TIMEOUT_MS = 5 * 60 * 1000;

export const LOGIN_HELP = `Usage: npx -y burns-gsc login --client <oauth-client.json> [--write] [--ga4] [--drive] [--out <file>]

Signs in with your Google account and saves the login for burns-gsc.

  --client <file>  OAuth client JSON of type "Desktop app" (Google Cloud console >
                   APIs & Services > Credentials > Create credentials > OAuth client ID).
                   Can also be set with BURNS_GSC_OAUTH_CLIENT.
  --write          Also allow sitemap submits and URL submits (Search Console read/write
                   and Indexing API scopes).
  --ga4            Also read Google Analytics 4 (read-only Analytics scope).
  --drive          Also allow saving history to a Google shared drive (Drive scope).
  --out <file>     Where to save the login (default ${defaultLoginPath()}).
  --no-browser     Print the sign-in URL instead of opening a browser.`;

export function parseLoginArgs(argv, env = process.env) {
  const o = { client: env.BURNS_GSC_OAUTH_CLIENT || null, write: false, drive: false, ga4: false, out: defaultLoginPath(env), browser: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--client') o.client = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--write') o.write = true;
    else if (a === '--drive') o.drive = true;
    else if (a === '--ga4') o.ga4 = true;
    else if (a === '--no-browser') o.browser = false;
    else if (a === '-h' || a === '--help') o.help = true;
    else throw new Error(`Unknown option ${a}.\n\n${LOGIN_HELP}`);
  }
  return o;
}

export function loginScopes({ write, drive, ga4 }) {
  return ['openid', 'email', ...(write ? [SCOPES.write, SCOPES.indexing] : [SCOPES.read]), ...(ga4 ? [SCOPES.analytics] : []), ...(drive ? [SCOPES.drive] : [])];
}

/** Read a downloaded OAuth client file ({ installed: {...} } or { web: {...} }). */
export function readOAuthClient(path) {
  const j = JSON.parse(readFileSync(path, 'utf8'));
  const c = j.installed || j.web || j;
  if (!c.client_id || !c.client_secret) throw new Error(`${path} is not an OAuth client file (no client_id or client_secret). Download the JSON of a "Desktop app" OAuth client.`);
  return { clientId: c.client_id, clientSecret: c.client_secret };
}

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try { spawn(cmd, args, { stdio: 'ignore', detached: true }).on('error', () => {}).unref(); } catch { /* the URL is printed anyway */ }
}

export function saveLogin(out, data) {
  mkdirSync(dirname(out), { recursive: true, mode: 0o700 });
  writeFileSync(out, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  chmodSync(out, 0o600);
}

/**
 * Start a sign-in. Returns { url, done } at once: open `url` in a browser; `done` resolves with
 * { account, out } after Google issues tokens and the login is saved, or rejects with the reason.
 * Used by `burns-gsc login` (waits on `done`) and the `sign_in` tool (returns the URL right away).
 */
export async function startLogin({ client, write = false, drive = false, ga4 = false, out = defaultLoginPath(), browser = true }) {
  const { clientId, clientSecret } = readOAuthClient(client);
  const scopes = loginScopes({ write, drive, ga4 });
  const state = randomBytes(16).toString('hex');

  const server = createServer();
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const redirectUri = `http://127.0.0.1:${server.address().port}`;
  const oauth = new google.auth.OAuth2(clientId, clientSecret, redirectUri);
  const { codeVerifier, codeChallenge } = await oauth.generateCodeVerifierAsync();
  const url = oauth.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: scopes, state, code_challenge: codeChallenge, code_challenge_method: 'S256' });

  // The browser tab reports success only after Google has issued tokens.
  const tokens = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Sign-in timed out after 5 minutes.')), TIMEOUT_MS);
    let done = false;
    server.on('request', async (req, res) => {
      const q = new URL(req.url, redirectUri).searchParams;
      if (done || (!q.get('code') && !q.get('error'))) { res.writeHead(404).end(); return; }
      done = true; clearTimeout(timer);
      const reply = (ok, text) => res.writeHead(ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8' }).end(text);
      if (q.get('error')) { reply(false, 'Sign-in was cancelled or refused. You can close this tab.'); reject(new Error(`Google returned: ${q.get('error')}`)); return; }
      if (q.get('state') !== state) { reply(false, 'Sign-in failed. You can close this tab.'); reject(new Error('State mismatch; sign-in aborted.')); return; }
      try {
        const { tokens: t } = await oauth.getToken({ code: q.get('code'), codeVerifier });
        if (!t.refresh_token) throw new Error('Google returned no refresh token. Remove the app at https://myaccount.google.com/permissions and sign in again.');
        reply(true, 'Signed in to burns-gsc. You can close this tab.');
        resolve(t);
      } catch (e) {
        reply(false, 'Sign-in failed. You can close this tab.');
        const why = (e?.response?.data?.error_description || e?.response?.data?.error || e.message).replace(/\.$/, '');
        reject(new Error(`Google refused the sign-in: ${why}. Try again; if it keeps failing, check the OAuth client is a "Desktop app" client from the project where the Search Console API is enabled.`));
      }
    });
  }).finally(() => server.close());

  const done = tokens.then(async (t) => {
    let account = null;
    try { account = (await oauth.getTokenInfo(t.access_token)).email || null; } catch { /* optional */ }
    saveLogin(out, { type: 'authorized_user', client_id: clientId, client_secret: clientSecret, refresh_token: t.refresh_token, account, scopes });
    return { account, out };
  });
  done.catch(() => {}); // callers that only want the URL must not crash the process on a failed sign-in
  if (browser) openBrowser(url);
  return { url, done };
}

export async function runLogin(argv, { log = (s) => process.stderr.write(s + '\n') } = {}) {
  const o = parseLoginArgs(argv);
  if (o.help) { log(LOGIN_HELP); return 0; }
  if (!o.client) { log(`Missing --client.\n\n${LOGIN_HELP}`); return 2; }
  const { url, done } = await startLogin(o);
  log(`Open this URL to sign in${o.browser ? ' (opening your browser now)' : ''}:\n\n${url}\n`);
  const { account, out } = await done;
  log(`Signed in${account ? ` as ${account}` : ''}. Saved to ${out}.`);
  log('burns-gsc finds this file automatically; GOOGLE_APPLICATION_CREDENTIALS, if set, still wins.');
  return 0;
}
