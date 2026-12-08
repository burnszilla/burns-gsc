import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { credentialsFromJson, resolveCredentialsPath, loadCredentials, NO_CREDENTIALS } from '../lib/auth.mjs';
import { parseLoginArgs, loginScopes, readOAuthClient, saveLogin } from '../lib/login.mjs';
import { Gsc } from '../lib/gsc.mjs';

const dir = mkdtempSync(join(tmpdir(), 'auth-'));

test('credentials lookup order: keyFile, then GOOGLE_APPLICATION_CREDENTIALS, then the saved login', () => {
  const login = join(dir, 'login.json'); writeFileSync(login, '{}');
  assert.equal(resolveCredentialsPath('/k.json', { GOOGLE_APPLICATION_CREDENTIALS: '/g.json' }), '/k.json');
  assert.equal(resolveCredentialsPath(null, { GOOGLE_APPLICATION_CREDENTIALS: '/g.json', BURNS_GSC_CREDENTIALS: login }), '/g.json');
  assert.equal(resolveCredentialsPath(null, { BURNS_GSC_CREDENTIALS: login }), login);
  assert.equal(resolveCredentialsPath(null, { BURNS_GSC_CREDENTIALS: join(dir, 'missing.json') }), null);
  assert.throws(() => loadCredentials(null, { BURNS_GSC_CREDENTIALS: join(dir, 'missing.json') }), (e) => e.message === NO_CREDENTIALS);
});

test('a user login builds a Search Console client without network calls', () => {
  const f = join(dir, 'user.json');
  writeFileSync(f, JSON.stringify({ type: 'authorized_user', client_id: 'id', client_secret: 's', refresh_token: 'r', account: 'me@example.com' }));
  const c = loadCredentials(f);
  assert.equal(c.kind, 'authorized_user'); assert.equal(c.principal, 'me@example.com');
  assert.equal(c.client(['a']), c.client(['b'])); // one OAuth client; scopes were fixed at sign-in
  const gsc = new Gsc({ keyFile: f });
  assert.equal(gsc.serviceAccount, 'me@example.com');
  assert.equal(typeof gsc.queryFn, 'function');
});

test('bad credential files fail with a clear message', () => {
  assert.throws(() => credentialsFromJson({ type: 'authorized_user', client_id: 'id' }), /burns-gsc login/);
  assert.throws(() => credentialsFromJson({ type: 'external_account' }), /service_account.*authorized_user/s);
  assert.throws(() => credentialsFromJson({ type: 'service_account' }), /client_email or private_key/);
});

test('login: options, scopes, client file, and a private saved file', () => {
  assert.deepEqual(loginScopes({}), ['openid', 'email', 'https://www.googleapis.com/auth/webmasters.readonly']);
  assert.deepEqual(loginScopes({ write: true, drive: true }).slice(2), ['https://www.googleapis.com/auth/webmasters', 'https://www.googleapis.com/auth/indexing', 'https://www.googleapis.com/auth/drive']);
  const o = parseLoginArgs(['--client', 'c.json', '--write', '--no-browser', '--out', '/x.json'], {});
  assert.deepEqual([o.client, o.write, o.drive, o.browser, o.out], ['c.json', true, false, false, '/x.json']);
  assert.equal(parseLoginArgs([], { BURNS_GSC_OAUTH_CLIENT: 'env.json' }).client, 'env.json');
  assert.throws(() => parseLoginArgs(['--nope'], {}), /Unknown option/);
  const cf = join(dir, 'client.json');
  writeFileSync(cf, JSON.stringify({ installed: { client_id: 'cid', client_secret: 'cs' } }));
  assert.deepEqual(readOAuthClient(cf), { clientId: 'cid', clientSecret: 'cs' });
  writeFileSync(cf, '{"other":1}');
  assert.throws(() => readOAuthClient(cf), /not an OAuth client file/);
  const out = join(dir, 'sub', 'credentials.json');
  saveLogin(out, { type: 'authorized_user' });
  assert.equal(statSync(out).mode & 0o777, 0o600);
  assert.equal(JSON.parse(readFileSync(out, 'utf8')).type, 'authorized_user');
});

test('rejected logins map to credentials_invalid with a sign-in-again step', async () => {
  const { mapApiError } = await import('../lib/gsc.mjs');
  for (const err of [new Error('invalid_client'), new Error('invalid_grant'), Object.assign(new Error('x'), { code: 401 })]) {
    const m = mapApiError(err, 'https://x.example/');
    assert.equal(m.reason, 'credentials_invalid', err.message);
    assert.match(m.nextStep, /burns-gsc login/);
  }
});

test('insufficient scope is recognized when Google puts the reason in the top-level message and details', async () => {
  const { mapApiError } = await import('../lib/gsc.mjs');
  const err = Object.assign(new Error('Request had insufficient authentication scopes.'), { code: 403, response: { status: 403, data: { error: {
    code: 403, message: 'Request had insufficient authentication scopes.', status: 'PERMISSION_DENIED',
    errors: [{ message: 'Insufficient Permission', domain: 'global', reason: 'insufficientPermissions' }],
    details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'ACCESS_TOKEN_SCOPE_INSUFFICIENT', domain: 'googleapis.com', metadata: { service: 'indexing.googleapis.com' } }] } } } });
  const m = mapApiError(err, 'https://x/');
  assert.equal(m.reason, 'insufficient_scope');
  assert.match(m.nextStep, /sign_in/);
});
