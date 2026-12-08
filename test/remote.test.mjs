// Remote server: config checks, the full OAuth flow (register, consent, PKCE, token, refresh), the
// static token, host checks, and tool calls over Streamable HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { remoteConfig, createRemoteApp, safeEqual } from '../lib/remote.mjs';
import { buildServer } from '../lib/registry.mjs';
import { Gsc } from '../lib/gsc.mjs';
import { credentialsFromJson, loadCredentials } from '../lib/auth.mjs';

const PASSWORD = 'correct horse battery';
const STATIC = 'S'.repeat(40);
let srv, base, provider;

before(async () => {
  const gsc = new Gsc({ queryFn: async () => ({ rows: [] }), listSitesFn: async () => [{ siteUrl: 'https://www.example.com/', permissionLevel: 'siteOwner' }], now: () => new Date('2026-12-04T20:00:00Z'), api: {} });
  await new Promise((resolve) => {
    const tmp = require_free_port();
    tmp.then((port) => {
      const config = remoteConfig({ BURNS_GSC_PUBLIC_URL: `http://localhost:${port}`, BURNS_GSC_HTTP_PASSWORD: PASSWORD, BURNS_GSC_HTTP_TOKEN: STATIC, PORT: String(port), BURNS_GSC_DATA_DIR: mkdtempSync(join(tmpdir(), 'gsc-remote-')), BURNS_GSC_TRUST_PROXY: 'false' });
      const r = createRemoteApp({ config, makeServer: () => buildServer(McpServer, gsc, {}) });
      provider = r.provider;
      srv = r.app.listen(port, '127.0.0.1', resolve);
      base = `http://localhost:${port}`;
    });
  });
});
after(() => srv?.close());

async function require_free_port() {
  const { createServer } = await import('node:net');
  return new Promise((res) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
}

const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }; };
const REDIRECT = 'http://localhost:9999/callback';

async function register() {
  const r = await fetch(`${base}/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Test <Client>', token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }) });
  assert.equal(r.status, 201, await r.clone().text());
  return r.json();
}

async function consent(client, challenge, state = 'st8') {
  const u = new URL(`${base}/authorize`);
  Object.entries({ response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state, scope: 'mcp' }).forEach(([k, v]) => u.searchParams.set(k, v));
  const r = await fetch(u, { redirect: 'manual' });
  assert.equal(r.status, 200);
  const html = await r.text();
  return { html, id: html.match(/name="id" value="([^"]+)"/)[1] };
}

const approve = (id, password, decision = 'approve') => fetch(`${base}/approve`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ id, password, decision }) });
const tokenReq = (params) => fetch(`${base}/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params) });

async function fullFlow() {
  const client = await register();
  const { verifier, challenge } = pkce();
  const { id } = await consent(client, challenge);
  const a = await approve(id, PASSWORD);
  assert.equal(a.status, 302);
  const loc = new URL(a.headers.get('location'));
  const t = await tokenReq({ grant_type: 'authorization_code', code: loc.searchParams.get('code'), code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
  assert.equal(t.status, 200, await t.clone().text());
  return { client, tokens: await t.json(), code: loc.searchParams.get('code'), verifier };
}

async function mcp(tok) {
  const c = new Client({ name: 't', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${tok}` } } }));
  return c;
}

test('remoteConfig refuses unsafe or incomplete settings', () => {
  assert.throws(() => remoteConfig({}), /BURNS_GSC_PUBLIC_URL/);
  assert.throws(() => remoteConfig({ BURNS_GSC_PUBLIC_URL: 'http://gsc.example.com', BURNS_GSC_HTTP_PASSWORD: PASSWORD }), /https/);
  assert.throws(() => remoteConfig({ BURNS_GSC_PUBLIC_URL: 'https://gsc.example.com/mcp', BURNS_GSC_HTTP_PASSWORD: PASSWORD }), /bare origin/);
  assert.throws(() => remoteConfig({ BURNS_GSC_PUBLIC_URL: 'https://gsc.example.com' }), /refuses to run without access control/);
  assert.throws(() => remoteConfig({ BURNS_GSC_PUBLIC_URL: 'https://gsc.example.com', BURNS_GSC_HTTP_PASSWORD: 'short' }), /12 characters/);
  assert.throws(() => remoteConfig({ BURNS_GSC_PUBLIC_URL: 'https://gsc.example.com', BURNS_GSC_HTTP_TOKEN: 'short' }), /32 characters/);
  const c = remoteConfig({ BURNS_GSC_PUBLIC_URL: 'https://gsc.example.com', BURNS_GSC_HTTP_TOKEN: STATIC, PORT: '9000' });
  assert.equal(c.port, 9000);
  assert.equal(safeEqual('a', 'a'), true);
  assert.equal(safeEqual('a', 'b'), false);
});

test('discovery: protected resource and authorization server metadata', async () => {
  const pr = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  assert.equal(pr.resource, `${base}/mcp`);
  const as = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
  assert.ok(as.registration_endpoint && as.token_endpoint && as.authorization_endpoint);
  assert.ok(as.code_challenge_methods_supported.includes('S256'));
});

test('/mcp without a token is 401 and points at the resource metadata', async () => {
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
  assert.match(r.headers.get('www-authenticate') || '', /resource_metadata=.*oauth-protected-resource/);
});

test('full OAuth flow: consent page escapes the client name, tokens call tools over HTTP', async () => {
  const client = await register();
  const { html } = await consent(client, pkce().challenge);
  assert.ok(html.includes('Test &lt;Client&gt;'));
  assert.ok(!html.includes('<Client>'));
  const { tokens } = await fullFlow();
  assert.equal(tokens.token_type.toLowerCase(), 'bearer');
  const c = await mcp(tokens.access_token);
  const { tools } = await c.listTools();
  assert.ok(tools.length >= 45, `${tools.length}`);
  assert.ok(!tools.some((t) => t.name === 'sign_in'), 'no sign_in on a hosted server');
  const r = await c.callTool({ name: 'list_sites', arguments: {} });
  assert.equal(r.structuredContent.sites[0].siteUrl, 'https://www.example.com/');
  await c.close();
});

test('wrong password is refused, deny returns access_denied, five misses end the request', async () => {
  const client = await register();
  const { id } = await consent(client, pkce().challenge);
  assert.equal((await approve(id, 'nope')).status, 401);
  const d = await approve(id, '', 'deny');
  assert.equal(d.status, 302);
  const loc = new URL(d.headers.get('location'));
  assert.equal(loc.searchParams.get('error'), 'access_denied');
  assert.equal(loc.searchParams.get('state'), 'st8');
  const { id: id2 } = await consent(client, pkce().challenge);
  for (let i = 0; i < 5; i++) await approve(id2, 'nope');
  assert.equal((await approve(id2, PASSWORD)).status, 400, 'request gone after 5 misses');
});

test('PKCE is enforced and codes are single use', async () => {
  const client = await register();
  const { verifier, challenge } = pkce();
  const { id } = await consent(client, challenge);
  const code = new URL((await approve(id, PASSWORD)).headers.get('location')).searchParams.get('code');
  const bad = await tokenReq({ grant_type: 'authorization_code', code, code_verifier: pkce().verifier, client_id: client.client_id, redirect_uri: REDIRECT });
  assert.equal(bad.status, 400);
  const ok = await tokenReq({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
  assert.equal(ok.status, 200);
  const again = await tokenReq({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: client.client_id, redirect_uri: REDIRECT });
  assert.equal(again.status, 400);
});

test('refresh tokens rotate; the old one stops working; a revoked token is rejected', async () => {
  const { client, tokens } = await fullFlow();
  const r1 = await tokenReq({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
  assert.equal(r1.status, 200);
  const t2 = await r1.json();
  assert.notEqual(t2.access_token, tokens.access_token);
  const reuse = await tokenReq({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
  assert.equal(reuse.status, 400);
  const rv = await fetch(`${base}/revoke`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t2.access_token, client_id: client.client_id }) });
  assert.equal(rv.status, 200);
  const after = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${t2.access_token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(after.status, 401);
});

test('static bearer token works; a wrong one does not; tokens are stored only as hashes', async () => {
  const c = await mcp(STATIC);
  assert.ok((await c.listTools()).tools.length > 40);
  await c.close();
  const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${'X'.repeat(40)}`, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(r.status, 401);
  const { tokens } = await fullFlow();
  const raw = JSON.stringify(provider.store.data);
  assert.ok(!raw.includes(tokens.access_token) && !raw.includes(tokens.refresh_token));
});

test('unknown Host header is refused (DNS rebinding); GET /mcp is 405 for a stateless server', async () => {
  const { request } = await import('node:http');
  const port = new URL(base).port;
  const status = await new Promise((res) => { const q = request({ host: '127.0.0.1', port, path: '/healthz', headers: { Host: 'evil.example' } }, (r) => { r.resume(); res(r.statusCode); }); q.end(); });
  assert.equal(status, 421);
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  const g = await fetch(`${base}/mcp`, { headers: { Authorization: `Bearer ${STATIC}` } });
  assert.equal(g.status, 405);
});

test('BURNS_GSC_CREDENTIALS_JSON accepts raw JSON or base64', () => {
  const sa = { type: 'service_account', client_email: 'sa@x.iam.gserviceaccount.com', private_key: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n' };
  assert.equal(loadCredentials(undefined, { BURNS_GSC_CREDENTIALS_JSON: JSON.stringify(sa) }).principal, sa.client_email);
  assert.equal(loadCredentials(undefined, { BURNS_GSC_CREDENTIALS_JSON: Buffer.from(JSON.stringify(sa)).toString('base64') }).kind, 'service_account');
  assert.throws(() => loadCredentials(undefined, { BURNS_GSC_CREDENTIALS_JSON: 'not json!!' }), /not JSON/);
  assert.ok(credentialsFromJson);
});

test('errors never send a stack trace, whatever NODE_ENV is', async () => {
  const bad = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${STATIC}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{not json' });
  assert.equal(bad.status, 400);
  const t = await bad.text();
  assert.equal(t, 'Bad request.');
  const big = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${STATIC}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ x: 'a'.repeat(1_100_000) }) });
  assert.equal(big.status, 413);
  const b = await big.text();
  assert.doesNotMatch(b, /\bat \w|node_modules|\.js:\d+/);
});
