#!/usr/bin/env node
// burns-gsc: read-only Search Console MCP server (stdio). Read tools plus one guarded write (submit_sitemap).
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
  let gsc;
  try { gsc = new Gsc(); } catch (e) { console.error(`burns-gsc: ${e.message}`); process.exit(1); }
  const updateChecker = new UpdateChecker();
  updateChecker.kick(); // start the update check in the background at startup
  const server = buildServer(McpServer, gsc, { updateChecker });
  await server.connect(new StdioServerTransport());
}
