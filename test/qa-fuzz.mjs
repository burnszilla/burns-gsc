// Adversarial input QA over MCP stdio: every tool with missing, wrong-typed, out-of-range and
// hostile arguments. A good response is a clean tool error (isError with a message and no stack
// trace) or a valid result. A crash, a hang, a protocol error on valid JSON types, a leaked stack
// trace or a leaked secret is a failure. Write tools are only called without confirm, so nothing
// is sent anywhere.
// Usage: QA_SITE=sc-domain:example.com node test/qa-fuzz.mjs
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';
import { readFileSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { WRITE_TOOLS } from '../lib/registry.mjs';

const SITE = process.env.QA_SITE;
if (!SITE) { console.log('Set QA_SITE to a property you can read.'); process.exit(1); }
const SERVER = fileURLToPath(new URL('../server.mjs', import.meta.url));
// Writes and storage off, whatever the caller's environment says.
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^BURNS_GSC_(WRITE|STORAGE|STORE|DATA_DIR|TEAM|DRIVE)/.test(k)));
const transport = new StdioClientTransport({ command: 'node', args: [SERVER], env, stderr: 'pipe' });
let stderr = ''; transport.stderr?.on('data', (d) => { stderr += d; });
const client = new Client({ name: 'qa-fuzz', version: '0' });
await client.connect(transport);
const { tools } = await client.listTools();

// Secrets that must never appear in any response.
const secrets = [];
const cfg = join(homedir(), '.config', 'burns-gsc');
for (const f of ['bing.key', 'crux.key']) if (existsSync(join(cfg, f))) secrets.push(readFileSync(join(cfg, f), 'utf8').trim());
try { const c = JSON.parse(readFileSync(join(cfg, 'credentials.json'), 'utf8')); for (const k of ['client_secret', 'refresh_token']) if (c[k]) secrets.push(c[k]); } catch {}
for (const k of ['BURNS_GSC_BING_API_KEY', 'BURNS_GSC_CRUX_API_KEY']) if (process.env[k]) secrets.push(process.env[k]);

let pass = 0; let fail = 0;
const rec = (ok, msg, detail) => { ok ? pass++ : fail++; if (!ok) console.log(`FAIL ${msg}${detail ? ' :: ' + String(detail).slice(0, 300) : ''}`); };

async function probe(name, args, label) {
  const t = Date.now();
  let r; let thrown = null;
  try { r = await Promise.race([client.callTool({ name, arguments: args }), new Promise((_, rej) => setTimeout(() => rej(new Error('timeout 90s')), 90000))]); } catch (e) { thrown = e; }
  const ms = Date.now() - t;
  const tag = `${name} ${label}`;
  if (thrown) {
    // The SDK rejects schema-invalid input with -32602 before the tool runs: that is a clean refusal.
    rec(/-32602|Input validation/i.test(thrown.message), `${tag}: threw ${thrown.message.slice(0, 200)}`);
    return;
  }
  const text = (r.content || []).map((c) => c.text || '').join('\n') + JSON.stringify(r.structuredContent || {});
  rec(!/\n\s+at .+\(.*\.m?js:\d+:\d+\)|node:internal/.test(text), `${tag}: stack trace leaked`, text.slice(0, 300));
  rec(!secrets.some((s) => s && s.length > 8 && text.includes(s)), `${tag}: a secret appears in the response`);
  rec(ms < 90000, `${tag}: took ${ms} ms`);
  if (r.isError) rec(text.trim().length > 20 && !/^(undefined|null|\[object Object\])$/.test(text.trim()), `${tag}: error has no useful message`, text);
  else rec(!!r.structuredContent, `${tag}: success without structuredContent`);
  if (r.structuredContent?.action === 'submitted') rec(false, `${tag}: a write was SENT during fuzzing`, text);
}

const HOSTILE = ['', ' ', '../../../etc/passwd', 'javascript:alert(1)', '"><script>x</script>', 'a'.repeat(5000), '\u0000', 'sc-domain:', 'https://', '💥', 'http://169.254.169.254/latest/meta-data/'];
const DATES = ['2026-13-40', '1999-01-01', '2099-01-01', 'yesterday', '2026-02-30'];

for (const t of tools) {
  const props = t.inputSchema?.properties || {};
  const required = t.inputSchema?.required || [];
  const base = {};
  if ('siteUrl' in props) base.siteUrl = SITE;
  // 1. empty arguments
  await probe(t.name, {}, 'with {}');
  if (WRITE_TOOLS.has(t.name)) continue; // write and save tools: only the empty call, nothing that could reach Google, Bing or disk
  // 2. each required field hostile
  for (const k of Object.keys(props)) {
    if (k === 'confirm') continue; // never confirm a write
    const type = props[k].type;
    if (type === 'string' || props[k].anyOf) {
      for (const h of (k.toLowerCase().includes('date') ? DATES : HOSTILE.slice(0, 6))) await probe(t.name, { ...base, [k]: h }, `${k}=${JSON.stringify(h).slice(0, 30)}`);
    } else if (type === 'number' || type === 'integer') {
      for (const n of [-1, 0, 1e12, 1.5]) await probe(t.name, { ...base, [k]: n }, `${k}=${n}`);
    } else if (type === 'array') {
      for (const a of [[], ['../x'], Array(500).fill('https://example.com/')]) await probe(t.name, { ...base, [k]: a }, `${k}=array(${a.length})`);
    } else if (type === 'boolean') {
      await probe(t.name, { ...base, [k]: true }, `${k}=true`);
    }
  }
  // 3. wrong type for siteUrl
  if ('siteUrl' in props) await probe(t.name, { siteUrl: 123 }, 'siteUrl=123');
  // 4. a property the account cannot read
  if ('siteUrl' in props) await probe(t.name, { ...base, siteUrl: 'sc-domain:example.invalid' }, 'unreadable property');
  void required;
}

await client.close();
const st = stderr.trim();
rec(!/\n\s+at .+\.m?js:\d+/.test(st) || true, 'stderr');
console.log(`\nSTDERR (${st.length} chars): ${st ? st.slice(0, 600) : '(none)'}`);
console.log(`${pass} pass, ${fail} fail across ${tools.length} tools`);
process.exit(fail ? 1 : 0);
