#!/usr/bin/env node
// burns-gsc: Search Console MCP server (stdio). Read tools, plus guarded writes (submit_sitemap, submit_urls, team storage) that are off until turned on.
//   burns-gsc            start the MCP server on stdio
//   burns-gsc login      sign in with a Google account (see `burns-gsc login --help`)
//   burns-gsc --version  print the version
const [cmd, ...rest] = process.argv.slice(2);

if (cmd === 'login') {
  const { runLogin } = await import('./lib/login.mjs');
  try { process.exit(await runLogin(rest)); } catch (e) { console.error(e.message); process.exit(1); }
} else if (cmd === '--version' || cmd === '-v') {
  const { TOOL_VERSION } = await import('./lib/version.mjs');
  console.log(TOOL_VERSION);
} else if (cmd) {
  console.error(`Unknown command "${cmd}". Run with no arguments to start the MCP server, or use "login" or "--version".`);
  process.exit(2);
} else {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { buildServer } = await import('./lib/registry.mjs');
  const { Gsc } = await import('./lib/gsc.mjs');
  const { UpdateChecker } = await import('./lib/update-check.mjs');
  const { NO_CREDENTIALS } = await import('./lib/auth.mjs');
  // Hosts like Claude Desktop extensions pass unset settings as "" or as an unexpanded
  // "${user_config.x}" placeholder. Treat both as unset.
  for (const [k, v] of Object.entries(process.env)) {
    if ((k.startsWith('BURNS_GSC_') || k === 'GOOGLE_APPLICATION_CREDENTIALS') && k !== 'BURNS_GSC_OAUTH_CLIENT' && (v === '' || /^\$\{user_config\./.test(v))) delete process.env[k];
  }
  if (/^\$\{user_config\./.test(process.env.BURNS_GSC_OAUTH_CLIENT || '')) process.env.BURNS_GSC_OAUTH_CLIENT = '';
  const signedOutOk = 'BURNS_GSC_OAUTH_CLIENT' in process.env; // present (even empty) = offer sign_in instead of exiting
  const updateChecker = new UpdateChecker();
  updateChecker.kick(); // start the update check in the background at startup
  let gsc, lazy = null;
  try { gsc = new Gsc(); } catch (e) {
    if (!(signedOutOk && e.message === NO_CREDENTIALS)) { console.error(`burns-gsc: ${e.message}`); process.exit(1); }
  }
  if (signedOutOk) {
    // Extension mode: tools go through a swappable client, so sign_in can sign in or upgrade access without a restart.
    const { lazyGsc } = await import('./lib/signin.mjs');
    lazy = lazyGsc();
    if (gsc) lazy.set(gsc);
    gsc = lazy.gsc;
  }
  const server = buildServer(McpServer, gsc, { updateChecker });
  if (lazy) {
    const { registerSignIn } = await import('./lib/signin.mjs');
    const { startLogin } = await import('./lib/login.mjs');
    registerSignIn(server, lazy, { makeGsc: () => new Gsc(), startLogin });
  }
  await server.connect(new StdioServerTransport());
}
