#!/usr/bin/env node
// burns-gsc: Search Console MCP server (stdio). Read tools, plus guarded writes (submit_sitemap, submit_urls, team storage) that are off until turned on.
//   burns-gsc            start the MCP server on stdio
//   burns-gsc login      sign in with a Google account (see `burns-gsc login --help`)
//   burns-gsc serve      run the remote (HTTP) server you deploy yourself (see `burns-gsc serve --help`)
//   burns-gsc --version  print the version
const [cmd, ...rest] = process.argv.slice(2);

if (cmd === 'login') {
  const { runLogin } = await import('./lib/login.mjs');
  try { process.exit(await runLogin(rest)); } catch (e) { console.error(e.message); process.exit(1); }
} else if (cmd === 'serve') {
  // Deploy-your-own remote server (Streamable HTTP + OAuth). See README "Hosted: deploy your own".
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log('Usage: burns-gsc serve\n\nStarts the remote MCP server at /mcp. Settings come from the environment:\n  BURNS_GSC_PUBLIC_URL      https origin clients use (required)\n  BURNS_GSC_HTTP_PASSWORD   owner password to approve OAuth connections (claude.ai, ChatGPT)\n  BURNS_GSC_HTTP_TOKEN      optional static bearer token (32+ characters)\n  BURNS_GSC_CREDENTIALS_JSON or GOOGLE_APPLICATION_CREDENTIALS   Google access for this server\n  PORT                      listen port (default 8080)');
    process.exit(0);
  }
  const { remoteConfig, createRemoteApp } = await import('./lib/remote.mjs');
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { buildServer } = await import('./lib/registry.mjs');
  const { Gsc } = await import('./lib/gsc.mjs');
  let config, gsc;
  try { config = remoteConfig(process.env); gsc = new Gsc(); } catch (e) { console.error(`burns-gsc serve: ${e.message}`); process.exit(1); }
  const { app, mcpUrl } = createRemoteApp({ config, makeServer: () => buildServer(McpServer, gsc, {}) });
  app.listen(config.port, '0.0.0.0', () => console.error(`burns-gsc remote server on port ${config.port}. Connect clients to ${mcpUrl.href}`));
} else if (cmd === '--version' || cmd === '-v') {
  const { TOOL_VERSION } = await import('./lib/version.mjs');
  console.log(TOOL_VERSION);
} else if (cmd) {
  console.error(`Unknown command "${cmd}". Run with no arguments to start the MCP server, or use "login", "serve" or "--version".`);
  process.exit(2);
} else {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { buildServer } = await import('./lib/registry.mjs');
  const { Gsc } = await import('./lib/gsc.mjs');
  const { UpdateChecker } = await import('./lib/update-check.mjs');
  const { NO_CREDENTIALS } = await import('./lib/auth.mjs');
  const { normalizeHostEnv } = await import('./lib/hostenv.mjs');
  const { signedOutOk } = normalizeHostEnv(process.env); // present (even empty) OAuth client = offer sign_in instead of exiting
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
