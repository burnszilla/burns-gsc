// Update check: warns only when the clone is behind origin/main, never blocks, fails quiet.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UpdateChecker, runGit, REPO_DIR } from '../lib/update-check.mjs';
import { realpathSync } from 'node:fs';
const ROOT = realpathSync(REPO_DIR);

const A = 'a'.repeat(40); const B = 'b'.repeat(40);
// Fake git: rev-parse --show-toplevel returns the install root unless overridden; cat-file finds the commit.
const fakeGit = (map) => async (_dir, args) => {
  const key = args[0] === 'rev-parse' && args[1] !== 'HEAD' ? `rev-parse ${args[1]}` : args[0];
  if (map[key]) return map[key](args);
  if (key === 'rev-parse --show-toplevel') return { code: 0, stdout: ROOT };
  if (key === 'cat-file') return { code: 0, stdout: '' };
  return { code: 1, stdout: '' };
};

test('behind main: UPDATE_AVAILABLE with the update steps', async () => {
  const c = new UpdateChecker({ env: {}, run: fakeGit({ 'rev-parse': () => ({ code: 0, stdout: A }), 'ls-remote': () => ({ code: 0, stdout: `${B}\trefs/heads/main` }), 'merge-base': () => ({ code: 1, stdout: '' }), 'rev-parse --is-shallow-repository': () => ({ code: 0, stdout: 'false' }) }) });
  await c.kick();
  const w = c.warning();
  assert.equal(w.code, 'UPDATE_AVAILABLE');
  assert.match(w.message, /aaaaaaa.*bbbbbbb.*git pull && npm install/);
});

test('up to date, or ahead of main: no warning', async () => {
  const same = new UpdateChecker({ env: {}, run: fakeGit({ 'rev-parse': () => ({ code: 0, stdout: A }), 'ls-remote': () => ({ code: 0, stdout: `${A}\trefs/heads/main` }) }) });
  await same.kick(); assert.equal(same.warning(), null);
  const ahead = new UpdateChecker({ env: {}, run: fakeGit({ 'rev-parse': () => ({ code: 0, stdout: A }), 'ls-remote': () => ({ code: 0, stdout: `${B}\trefs/heads/main` }), 'merge-base': () => ({ code: 0, stdout: '' }) }) });
  await ahead.kick(); assert.equal(ahead.warning(), null);
});

test('offline, not a git clone, or turned off: no warning and no git calls when off', async () => {
  const offline = new UpdateChecker({ env: {}, run: fakeGit({ 'rev-parse': () => ({ code: 0, stdout: A }), 'ls-remote': () => ({ code: 128, stdout: '' }) }) });
  await offline.kick(); assert.equal(offline.warning(), null);
  const nogit = new UpdateChecker({ env: {}, run: fakeGit({}) });
  await nogit.kick(); assert.equal(nogit.warning(), null);
  let calls = 0;
  const off = new UpdateChecker({ env: { BURNS_GSC_UPDATE_CHECK: 'off' }, run: async () => { calls++; return { code: 0, stdout: A }; } });
  await off.kick(); assert.equal(calls, 0); assert.equal(off.warning(), null);
});

test('rechecks at most every 6 hours, and a later offline check clears the warning', async () => {
  let t = 0; let calls = 0; let online = true;
  const git = fakeGit({ 'rev-parse': () => ({ code: 0, stdout: A }), 'ls-remote': () => (online ? { code: 0, stdout: `${B}\trefs/heads/main` } : { code: 128, stdout: '' }), 'merge-base': () => ({ code: 1, stdout: '' }), 'rev-parse --is-shallow-repository': () => ({ code: 0, stdout: 'false' }) });
  const c = new UpdateChecker({ env: {}, now: () => t, run: async (d, a) => { calls++; return git(d, a); } });
  await c.kick(); const first = calls;
  assert.equal(c.warning().code, 'UPDATE_AVAILABLE');
  t = 60 * 60 * 1000; assert.equal(c.kick(), null); assert.equal(calls, first);
  online = false; t = 7 * 60 * 60 * 1000; await c.kick();
  assert.equal(c.warning(), null);
});

test('runGit reads this repo without failing', async () => {
  const r = await runGit(REPO_DIR, ['rev-parse', 'HEAD']);
  assert.equal(r.code, 0); assert.match(r.stdout, /^[0-9a-f]{40}$/);
  const bad = await runGit('/nonexistent-dir', ['rev-parse', 'HEAD']);
  assert.notEqual(bad.code, 0);
});

test('main commit missing from the clone means behind; shallow ancestry gaps and foreign repos stay quiet', async () => {
  const missing = new UpdateChecker({ env: {}, run: fakeGit({ 'rev-parse': () => ({ code: 0, stdout: A }), 'ls-remote': () => ({ code: 0, stdout: `${B}\trefs/heads/main` }), 'cat-file': () => ({ code: 1, stdout: '' }) }) });
  await missing.kick(); assert.equal(missing.warning().code, 'UPDATE_AVAILABLE');
  const shallow = new UpdateChecker({ env: {}, run: fakeGit({ 'rev-parse': () => ({ code: 0, stdout: A }), 'ls-remote': () => ({ code: 0, stdout: `${B}\trefs/heads/main` }), 'merge-base': () => ({ code: 1, stdout: '' }), 'rev-parse --is-shallow-repository': () => ({ code: 0, stdout: 'true' }) }) });
  await shallow.kick(); assert.equal(shallow.warning(), null);
  const nested = new UpdateChecker({ env: {}, run: fakeGit({ 'rev-parse --show-toplevel': () => ({ code: 0, stdout: '/Users/someone' }), 'rev-parse': () => ({ code: 0, stdout: A }), 'ls-remote': () => ({ code: 0, stdout: `${B}\trefs/heads/main` }), 'cat-file': () => ({ code: 1, stdout: '' }) }) });
  await nested.kick(); assert.equal(nested.warning(), null);
});
