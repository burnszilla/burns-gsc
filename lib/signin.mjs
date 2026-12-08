// Signed-out mode: the server starts without Google credentials and offers a `sign_in` tool, so a
// Claude Desktop extension user can sign in from the chat instead of a terminal. Turned on when
// BURNS_GSC_OAUTH_CLIENT is present in the environment (the extension always sets it).
import { GscError } from './gsc.mjs';
import { defaultLoginPath } from './auth.mjs';

const SETUP = 'Create an OAuth client of type "Desktop app" in Google Cloud (APIs & Services > Credentials), with the Search Console API enabled in the same project, download its JSON, and choose that file as "Google OAuth client file" in the extension settings. See https://github.com/burnszilla/burns-gsc#setup';

/**
 * A stand-in for the Gsc instance until sign-in finishes. Every property read throws a clear
 * not_signed_in error, which the tool wrapper reports like any other error.
 */
export function lazyGsc() {
  let real = null;
  const proxy = new Proxy({}, {
    get(_, prop) {
      if (!real) throw new GscError('not_signed_in', 'burns-gsc is not signed in to Google yet.', { reason: 'no_credentials', nextStep: 'Call the sign_in tool, approve in the browser, then run this again.' });
      const v = real[prop];
      return typeof v === 'function' ? v.bind(real) : v;
    },
    set(_, prop, value) { if (!real) return false; real[prop] = value; return true; },
  });
  return { gsc: proxy, set: (g) => { real = g; }, ready: () => !!real };
}

const text = (t, isError = false) => ({ ...(isError ? { isError: true } : {}), content: [{ type: 'text', text: t }] });

/**
 * Register `sign_in`. makeGsc() builds the real client from the saved login; startLogin is
 * injectable for tests.
 */
export function registerSignIn(server, lazy, { makeGsc, startLogin, env = process.env }) {
  let pending = null; // { url, done }
  let account = null;
  server.registerTool('sign_in', {
    title: 'sign in',
    description: 'Sign in to Google so burns-gsc can read your Search Console data. Opens a Google sign-in page in the browser and returns at once; after the user approves, the other tools work. Only needed once; the login is saved on this computer.',
    inputSchema: {},
    annotations: { title: 'sign in', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async () => {
    if (lazy.ready()) return text(`Already signed in${account ? ` as ${account}` : ''}.`);
    if (pending) return text(`Sign-in is waiting for approval in the browser. If the page did not open, go to:\n${pending.url}`);
    const client = env.BURNS_GSC_OAUTH_CLIENT;
    if (!client) return text(`No Google OAuth client is set, so sign-in cannot start. ${SETUP}`, true);
    const write = /^(on|true|1|yes)$/i.test(env.BURNS_GSC_WRITES || '');
    const drive = (env.BURNS_GSC_STORAGE || '').toLowerCase() === 'drive';
    try {
      pending = await startLogin({ client, write, drive, out: defaultLoginPath(env), browser: true });
    } catch (e) {
      pending = null;
      return text(`Could not start sign-in: ${e.message} ${SETUP}`, true);
    }
    pending.done.then(({ account: a }) => {
      account = a;
      try { lazy.set(makeGsc()); } catch (e) { process.stderr.write(`burns-gsc: signed in but could not load the login: ${e.message}\n`); }
    }, (e) => { process.stderr.write(`burns-gsc: sign-in failed: ${e.message}\n`); }).finally(() => { pending = null; });
    return text(`A Google sign-in page is opening in the browser. Approve access to Search Console${write ? ' (read, plus sitemap and URL submits)' : ' (read-only)'}, then ask again; the other tools work as soon as you approve. If the page did not open, go to:\n${pending.url}`);
  });
}
