import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { lazyGsc, registerSignIn } from '../lib/signin.mjs';

function fakeServer() {
  const tools = {};
  return { tools, registerTool: (name, _def, handler) => { tools[name] = handler; } };
}

test('lazy client throws not_signed_in until a real client is set', () => {
  const lazy = lazyGsc();
  assert.equal(lazy.ready(), false);
  assert.throws(() => lazy.gsc.queryFn, (e) => e.code === 'not_signed_in' && /sign_in/.test(e.nextStep));
  lazy.set({ x: 1, f() { return this.x; } });
  assert.equal(lazy.ready(), true);
  assert.equal(lazy.gsc.x, 1);
  assert.equal(lazy.gsc.f(), 1, 'methods keep their this');
});

test('sign_in without an OAuth client explains the setup', async () => {
  const server = fakeServer(); const lazy = lazyGsc();
  registerSignIn(server, lazy, { makeGsc: () => ({}), startLogin: () => { throw new Error('should not start'); }, env: { BURNS_GSC_OAUTH_CLIENT: '' } });
  const r = await server.tools.sign_in({});
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /Desktop app/);
});

test('sign_in returns the URL at once and the client is ready after approval', async () => {
  const server = fakeServer(); const lazy = lazyGsc();
  let approve; const calls = [];
  const startLogin = async (o) => { calls.push(o); return { url: 'https://accounts.google.com/o/oauth2/auth?x', done: new Promise((r) => { approve = r; }) }; };
  registerSignIn(server, lazy, { makeGsc: () => ({ signedIn: true }), startLogin, env: { BURNS_GSC_OAUTH_CLIENT: '/c.json', BURNS_GSC_CREDENTIALS: '/tmp/x.json' } });
  const first = await server.tools.sign_in({});
  assert.match(first.content[0].text, /accounts\.google\.com/);
  assert.match(first.content[0].text, /read-only/);
  assert.deepEqual({ client: calls[0].client, write: calls[0].write, drive: calls[0].drive, out: calls[0].out }, { client: '/c.json', write: false, drive: false, out: '/tmp/x.json' });
  const again = await server.tools.sign_in({});
  assert.match(again.content[0].text, /waiting for approval/);
  assert.equal(calls.length, 1, 'a second call does not start a second login');
  approve({ account: 'me@example.com', out: '/tmp/x.json' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(lazy.ready(), true);
  assert.equal(lazy.gsc.signedIn, true);
  const done = await server.tools.sign_in({});
  assert.match(done.content[0].text, /Already signed in as me@example\.com/);
});

test('sign_in asks for write and drive scopes when those features are on', async () => {
  const server = fakeServer(); const lazy = lazyGsc(); const calls = [];
  registerSignIn(server, lazy, { makeGsc: () => ({}), startLogin: async (o) => { calls.push(o); return { url: 'u', done: new Promise(() => {}) }; }, env: { BURNS_GSC_OAUTH_CLIENT: '/c.json', BURNS_GSC_WRITES: 'on', BURNS_GSC_STORAGE: 'drive' } });
  await server.tools.sign_in({});
  assert.equal(calls[0].write, true);
  assert.equal(calls[0].drive, true);
});

function startServer(env) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, ['server.mjs'], { env: { PATH: process.env.PATH, HOME: '/nonexistent-home', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; if (out.includes('"id":2')) { p.kill(); } });
    p.stderr.on('data', (d) => { err += d; });
    p.on('exit', (code) => resolve({ code, out, err }));
    const send = (m) => p.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    setTimeout(() => p.kill(), 8000);
  });
}

test('server without credentials exits unless the extension setting is present', async () => {
  const r = await startServer({});
  assert.equal(r.code, 1);
  assert.match(r.err, /No Google credentials found/);
});

test('server without credentials starts signed out and lists sign_in when BURNS_GSC_OAUTH_CLIENT is present', async () => {
  const r = await startServer({ BURNS_GSC_OAUTH_CLIENT: '${user_config.oauth_client}', GOOGLE_APPLICATION_CREDENTIALS: '' });
  const list = r.out.split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((m) => m.id === 2);
  const names = list.result.tools.map((t) => t.name);
  assert.ok(names.includes('sign_in'));
  assert.ok(names.includes('list_sites'));
});
