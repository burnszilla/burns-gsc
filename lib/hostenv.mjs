// Settings handed over by the app that starts the server: Claude Desktop extensions pass
// BURNS_GSC_* names, Claude Code plugins pass CLAUDE_PLUGIN_OPTION_<KEY> (the only names the plugin
// directory accepts). Unset options arrive as "" or as an unexpanded "${user_config.x}" placeholder.

/** Plugin option name -> the variable burns-gsc reads. */
export const PLUGIN_OPTIONS = {
  CLAUDE_PLUGIN_OPTION_OAUTH_CLIENT: 'BURNS_GSC_OAUTH_CLIENT',
  CLAUDE_PLUGIN_OPTION_SERVICE_ACCOUNT_KEY: 'GOOGLE_APPLICATION_CREDENTIALS',
  CLAUDE_PLUGIN_OPTION_ALLOW_WRITES: 'BURNS_GSC_WRITES',
  CLAUDE_PLUGIN_OPTION_EVENTS_FILE: 'BURNS_GSC_EVENTS_FILE',
  CLAUDE_PLUGIN_OPTION_CONNECT_GA4: 'BURNS_GSC_GA4',
  CLAUDE_PLUGIN_OPTION_BING_API_KEY: 'BURNS_GSC_BING_API_KEY',
  CLAUDE_PLUGIN_OPTION_CRUX_API_KEY: 'BURNS_GSC_CRUX_API_KEY',
};

const unset = (v) => v === undefined || v === '' || /^\$\{user_config\./.test(v);

/**
 * Normalize the environment in place. Returns { signedOutOk }: true when the host offers in-chat
 * sign-in (an OAuth client setting is present, even empty), so the server starts without credentials.
 */
export function normalizeHostEnv(env = process.env) {
  let signedOutOk = 'BURNS_GSC_OAUTH_CLIENT' in env || 'CLAUDE_PLUGIN_OPTION_OAUTH_CLIENT' in env;
  // A plugin option fills the matching variable unless the user set that variable directly.
  for (const [opt, name] of Object.entries(PLUGIN_OPTIONS)) {
    if (!(opt in env)) continue;
    if (unset(env[name]) && !unset(env[opt])) env[name] = env[opt];
  }
  for (const k of Object.keys(env)) {
    if ((k.startsWith('BURNS_GSC_') || k === 'GOOGLE_APPLICATION_CREDENTIALS') && unset(env[k])) delete env[k];
  }
  if (signedOutOk && !('BURNS_GSC_OAUTH_CLIENT' in env)) env.BURNS_GSC_OAUTH_CLIENT = '';
  return { signedOutOk };
}
