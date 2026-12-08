import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => JSON.parse(readFileSync(new URL(`../${p}`, import.meta.url), 'utf8'));

test('plugin manifest and server.json pin the same version as package.json', () => {
  const v = read('package.json').version;
  const plugin = read('plugin/.claude-plugin/plugin.json');
  assert.equal(plugin.version, v, 'plugin.json version');
  assert.deepEqual(plugin.mcpServers['burns-gsc'].args, ['-y', `burns-gsc@${v}`], 'plugin pins the released npm version');
  const server = read('server.json');
  assert.equal(server.version, v);
  assert.ok(server.packages.every((p) => p.version === v));
});

test('plugin env only references declared userConfig keys', () => {
  const plugin = read('plugin/.claude-plugin/plugin.json');
  const refs = JSON.stringify(plugin.mcpServers).match(/\$\{user_config\.(\w+)\}/g).map((r) => r.slice(14, -1));
  for (const r of refs) assert.ok(plugin.userConfig[r], r);
});
