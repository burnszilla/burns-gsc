// Deploy-your-own remote server: the same tools over Streamable HTTP, for claude.ai, ChatGPT and any
// MCP client that connects by URL. One owner per deployment. The server uses the deployer's own
// Google credentials (a service account key or a burns-gsc login); nothing is shared with anyone else.
//
// Access: an OAuth 2.1 authorization server (dynamic client registration, PKCE) where the owner
// approves each connection with a password, plus an optional static bearer token for clients that
// can send headers. Tokens are random and stored only as SHA-256 hashes.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { InvalidGrantError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_MS = 5 * 60 * 1000;
const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_CLIENTS = 200;
const SCOPE = 'mcp';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const token = () => randomBytes(32).toString('base64url');
export function safeEqual(a, b) {
  const x = Buffer.from(sha(a)); const y = Buffer.from(sha(b)); // equal length, so no length leak
  return timingSafeEqual(x, y) && String(a) === String(b);
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Read and check the remote settings. Throws with a fix when something is missing or unsafe. */
export function remoteConfig(env = process.env) {
  const publicUrl = (env.BURNS_GSC_PUBLIC_URL || '').trim();
  if (!publicUrl) throw new Error('Set BURNS_GSC_PUBLIC_URL to the HTTPS address this server is reached at, e.g. https://gsc.example.com');
  let url;
  try { url = new URL(publicUrl); } catch { throw new Error(`BURNS_GSC_PUBLIC_URL is not a URL: ${publicUrl}`); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !local) throw new Error('BURNS_GSC_PUBLIC_URL must use https (http is allowed only for localhost testing).');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('BURNS_GSC_PUBLIC_URL must be the bare origin, without a path, e.g. https://gsc.example.com');
  const password = env.BURNS_GSC_HTTP_PASSWORD || '';
  const staticToken = env.BURNS_GSC_HTTP_TOKEN || '';
  if (!password && !staticToken) throw new Error('Set BURNS_GSC_HTTP_PASSWORD (owner approves each connection) and/or BURNS_GSC_HTTP_TOKEN (static bearer token). The server refuses to run without access control.');
  if (password && password.length < 12) throw new Error('BURNS_GSC_HTTP_PASSWORD must be at least 12 characters.');
  if (staticToken && staticToken.length < 32) throw new Error('BURNS_GSC_HTTP_TOKEN must be at least 32 characters (try: openssl rand -base64 32).');
  const port = Number(env.PORT || env.BURNS_GSC_HTTP_PORT || 8080);
  const dataDir = join(env.BURNS_GSC_DATA_DIR || join(env.HOME || '.', '.burns-gsc'), 'remote');
  return { url, password, staticToken, port, dataDir, trustProxy: env.BURNS_GSC_TRUST_PROXY ?? '1' };
}

/** BURNS_GSC_TRUST_PROXY: a hop count (default 1, for one load balancer), true, false, or Express's address list. */
export function parseTrustProxy(v) {
  const s = String(v ?? '1').trim().toLowerCase();
  if (s === 'false' || s === '0' || s === 'off' || s === '') return false;
  if (s === 'true' || s === 'on') return true;
  if (/^\d+$/.test(s)) return Number(s);
  return String(v).trim();
}

/** Small JSON file store, written atomically. State survives restarts when the data dir is a volume. */
class JsonStore {
  constructor(path) { this.path = path; this.data = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { clients: {}, codes: {}, access: {}, refresh: {} }; }
  save() { const tmp = `${this.path}.tmp`; writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 }); renameSync(tmp, this.path); }
  prune(now = Date.now()) {
    for (const k of ['codes', 'access', 'refresh']) for (const [h, v] of Object.entries(this.data[k])) if (v.expiresAt < now) delete this.data[k][h];
  }
}

export class OwnerOAuthProvider {
  constructor({ password, staticToken, dataDir, now = () => Date.now() }) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.store = new JsonStore(join(dataDir, 'oauth.json'));
    this.password = password; this.staticToken = staticToken; this.now = now;
    this.pending = new Map();
    const s = this.store;
    this.clientsStore = {
      getClient: async (id) => s.data.clients[id],
      registerClient: async (client) => {
        if (Object.keys(s.data.clients).length >= MAX_CLIENTS) throw new Error('Too many registered clients on this server.');
        s.data.clients[client.client_id] = client; s.save(); return client;
      },
    };
  }

  /** Show the owner a consent page. Nothing is granted until the password is entered. */
  async authorize(client, params, res) {
    if (!this.password) { res.status(403).type('text/plain').send('This server accepts a bearer token only (BURNS_GSC_HTTP_TOKEN). OAuth sign-in is off because BURNS_GSC_HTTP_PASSWORD is not set.'); return; }
    const id = token();
    for (const [k, v] of this.pending) if (v.expiresAt < this.now()) this.pending.delete(k);
    this.pending.set(id, { clientId: client.client_id, params, expiresAt: this.now() + PENDING_TTL_MS, attempts: 0 });
    res.set({ 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'", 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' });
    res.type('html').send(consentPage({ id, clientName: client.client_name || 'An MCP client', redirectHost: new URL(params.redirectUri).host }));
  }

  /** POST /approve from the consent page. */
  async approve(id, password, decision) {
    const p = this.pending.get(id);
    if (!p || p.expiresAt < this.now()) return { status: 400, text: 'This sign-in request expired. Start the connection again from your client.' };
    const back = new URL(p.params.redirectUri);
    if (p.params.state) back.searchParams.set('state', p.params.state);
    if (decision === 'deny') { this.pending.delete(id); back.searchParams.set('error', 'access_denied'); return { redirect: back.href }; }
    if (!safeEqual(password || '', this.password)) {
      p.attempts += 1;
      if (p.attempts >= 5) this.pending.delete(id);
      return { status: 401, text: p.attempts >= 5 ? 'Too many wrong passwords. Start the connection again.' : 'Wrong password. Go back and try again.' };
    }
    this.pending.delete(id);
    const code = token();
    this.store.data.codes[sha(code)] = { clientId: p.clientId, challenge: p.params.codeChallenge, redirectUri: p.params.redirectUri, resource: p.params.resource?.href || null, expiresAt: this.now() + CODE_TTL_MS };
    this.store.save();
    back.searchParams.set('code', code);
    return { redirect: back.href };
  }

  #code(client, code) {
    const c = this.store.data.codes[sha(code)];
    if (!c || c.expiresAt < this.now() || c.clientId !== client.client_id) throw new InvalidGrantError('Invalid or expired authorization code.');
    return c;
  }

  async challengeForAuthorizationCode(client, code) { return this.#code(client, code).challenge; }

  #issue(clientId, resource) {
    const access = token(); const refresh = token(); const now = this.now();
    this.store.data.access[sha(access)] = { clientId, resource, expiresAt: now + ACCESS_TTL_S * 1000 };
    this.store.data.refresh[sha(refresh)] = { clientId, resource, expiresAt: now + REFRESH_TTL_S * 1000 };
    this.store.prune(now); this.store.save();
    return { access_token: access, token_type: 'bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: SCOPE };
  }

  async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
    const c = this.#code(client, code);
    if (redirectUri && redirectUri !== c.redirectUri) throw new InvalidGrantError('redirect_uri does not match the authorization request.');
    delete this.store.data.codes[sha(code)]; // one use
    return this.#issue(client.client_id, c.resource);
  }

  async exchangeRefreshToken(client, refreshToken) {
    const h = sha(refreshToken); const r = this.store.data.refresh[h];
    if (!r || r.expiresAt < this.now() || r.clientId !== client.client_id) throw new InvalidGrantError('Invalid or expired refresh token.');
    delete this.store.data.refresh[h]; // rotate
    return this.#issue(client.client_id, r.resource);
  }

  async verifyAccessToken(t) {
    if (this.staticToken && safeEqual(t, this.staticToken)) return { token: t, clientId: 'static-token', scopes: [SCOPE], expiresAt: Math.floor(this.now() / 1000) + ACCESS_TTL_S };
    const a = this.store.data.access[sha(t)];
    if (!a || a.expiresAt < this.now()) throw new InvalidTokenError('Invalid or expired token.');
    return { token: t, clientId: a.clientId, scopes: [SCOPE], expiresAt: Math.floor(a.expiresAt / 1000), ...(a.resource ? { resource: new URL(a.resource) } : {}) };
  }

  async revokeToken(client, { token: t }) {
    const h = sha(t);
    for (const k of ['access', 'refresh']) if (this.store.data[k][h]?.clientId === client.client_id) delete this.store.data[k][h];
    this.store.save();
  }
}

function consentPage({ id, clientName, redirectHost }) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect to burns-gsc</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem;color:#1b1f24}h1{font-size:1.3rem}code{background:#f2f4f7;padding:.1rem .3rem;border-radius:4px}label{display:block;margin:1rem 0 .3rem}input[type=password]{width:100%;padding:.5rem;font-size:1rem;box-sizing:border-box}.row{display:flex;gap:.5rem;margin-top:1rem}button{padding:.55rem 1rem;font-size:1rem;cursor:pointer}.go{background:#14365c;color:#fff;border:0;border-radius:6px}.no{background:#fff;border:1px solid #c9ced6;border-radius:6px}</style></head>
<body><h1>Connect ${esc(clientName)} to burns-gsc?</h1>
<p>After you approve, it can use this server's Search Console tools with this server's Google access. It returns to <code>${esc(redirectHost)}</code>.</p>
<form method="post" action="/approve"><input type="hidden" name="id" value="${esc(id)}">
<label for="pw">Owner password</label><input id="pw" type="password" name="password" autocomplete="current-password" autofocus>
<div class="row"><button class="go" name="decision" value="approve">Approve</button><button class="no" name="decision" value="deny">Deny</button></div></form>
<p><small>Only approve a connection you started yourself.</small></p></body></html>`;
}

/**
 * Build the Express app. makeServer() returns a fresh McpServer with every tool registered; each
 * request gets its own (stateless Streamable HTTP), so no session state lives in memory.
 */
export function createRemoteApp({ config, makeServer, provider = new OwnerOAuthProvider(config) }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', parseTrustProxy(config.trustProxy));
  const mcpUrl = new URL('/mcp', config.url);
  app.use((req, res, next) => {
    // Accept only the public host (and localhost for health checks), against DNS rebinding.
    const host = String(req.headers.host || '').toLowerCase();
    const ok = host === config.url.host.toLowerCase() || /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
    if (!ok) { res.status(421).type('text/plain').send('Unknown host.'); return; }
    next();
  });
  app.get('/healthz', (req, res) => res.type('text/plain').send('ok'));
  if (config.password) {
    app.use(mcpAuthRouter({ provider, issuerUrl: config.url, resourceServerUrl: mcpUrl, scopesSupported: [SCOPE], resourceName: 'burns-gsc' }));
    const limiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 20, standardHeaders: 'draft-7', legacyHeaders: false });
    app.post('/approve', limiter, express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
      const r = await provider.approve(String(req.body?.id || ''), String(req.body?.password || ''), String(req.body?.decision || 'approve'));
      res.set('Cache-Control', 'no-store');
      if (r.redirect) res.redirect(302, r.redirect); else res.status(r.status).type('text/plain').send(r.text);
    });
  }
  const auth = requireBearerAuth({ verifier: provider, requiredScopes: [SCOPE], resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });
  app.post('/mcp', auth, express.json({ limit: '1mb' }), async (req, res) => {
    const server = makeServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => { transport.close().catch(() => {}); server.close().catch(() => {}); });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (e) {
      process.stderr.write(`burns-gsc remote: ${e.message}\n`);
      if (!res.headersSent) res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
    }
  });
  // Stateless server: no server-initiated streams or sessions to close.
  for (const m of ['get', 'delete']) app[m]('/mcp', auth, (req, res) => res.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This server is stateless; use POST.' }, id: null }));
  // Last: plain errors with no stack trace, whatever NODE_ENV is. Express's default handler sends the
  // stack (with server file paths) outside production, and /approve is reachable without a token.
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = Number(err?.status || err?.statusCode) || 500;
    if (status >= 500) process.stderr.write(`burns-gsc remote: ${err?.message || err}\n`);
    if (res.headersSent) return;
    res.status(status).type('text/plain').send(status === 413 ? 'Request too large.' : status < 500 ? 'Bad request.' : 'Server error.');
  });
  return { app, provider, mcpUrl };
}
