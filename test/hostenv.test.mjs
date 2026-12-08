import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeHostEnv } from '../lib/hostenv.mjs';

test('plugin options map to burns-gsc variables; unset placeholders are dropped', () => {
  const env = { CLAUDE_PLUGIN_OPTION_OAUTH_CLIENT: '/c.json', CLAUDE_PLUGIN_OPTION_SERVICE_ACCOUNT_KEY: '${user_config.service_account_key}', CLAUDE_PLUGIN_OPTION_ALLOW_WRITES: 'true', CLAUDE_PLUGIN_OPTION_EVENTS_FILE: '' };
  const r = normalizeHostEnv(env);
  assert.equal(r.signedOutOk, true);
  assert.equal(env.BURNS_GSC_OAUTH_CLIENT, '/c.json');
  assert.equal(env.BURNS_GSC_WRITES, 'true');
  assert.ok(!('GOOGLE_APPLICATION_CREDENTIALS' in env));
  assert.ok(!('BURNS_GSC_EVENTS_FILE' in env));
});

test('an empty plugin OAuth option still turns on in-chat sign-in', () => {
  const env = { CLAUDE_PLUGIN_OPTION_OAUTH_CLIENT: '' };
  assert.equal(normalizeHostEnv(env).signedOutOk, true);
  assert.equal(env.BURNS_GSC_OAUTH_CLIENT, '');
});

test('a variable the user set directly wins over the plugin option', () => {
  const env = { GOOGLE_APPLICATION_CREDENTIALS: '/mine.json', CLAUDE_PLUGIN_OPTION_SERVICE_ACCOUNT_KEY: '/plugin.json' };
  normalizeHostEnv(env);
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, '/mine.json');
});

test('Desktop extension names still work, and plain CLI env is untouched', () => {
  const ext = { BURNS_GSC_OAUTH_CLIENT: '${user_config.oauth_client}', GOOGLE_APPLICATION_CREDENTIALS: '', BURNS_GSC_WRITES: 'false' };
  assert.equal(normalizeHostEnv(ext).signedOutOk, true);
  assert.equal(ext.BURNS_GSC_OAUTH_CLIENT, '');
  assert.ok(!('GOOGLE_APPLICATION_CREDENTIALS' in ext));
  const cli = { GOOGLE_APPLICATION_CREDENTIALS: '/k.json' };
  assert.equal(normalizeHostEnv(cli).signedOutOk, false);
  assert.deepEqual(cli, { GOOGLE_APPLICATION_CREDENTIALS: '/k.json' });
});
