// Sign-in from the chat. When BURNS_GSC_OAUTH_CLIENT is present in the environment (the Claude
// Desktop extension always sets it), the server starts even without Google credentials and offers a
// `sign_in` tool, which also upgrades a saved login when a turned-on feature needs more access.
import { GscError } from './gsc.mjs';
import { z } from 'zod';
import { defaultLoginPath, SCOPES } from './auth.mjs';
import { loginScopes } from './login.mjs';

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

/** Scopes a login needs for the features turned on. Read/write Search Console covers read-only. */
export function neededScopes(env = process.env) {
  const write = /^(on|true|1|yes)$/i.test(env.BURNS_GSC_WRITES || '');
  const drive = (env.BURNS_GSC_STORAGE || '').toLowerCase() === 'drive';
  const ga4 = /^(on|true|1|yes)$/i.test(env.BURNS_GSC_GA4 || '');
  return { write, drive, ga4, scopes: loginScopes({ write, drive, ga4 }).filter((x) => x.startsWith('https://')) };
}

export function missingScopes(granted, needed) {
  const has = new Set(granted);
  return needed.filter((x) => !has.has(x) && !(x === SCOPES.read && has.has(SCOPES.write)));
}

/**
 * Register `sign_in`. Signs in when there is no login, and signs in again when the saved login
 * lacks access a turned-on feature needs (writes, Drive). makeGsc() builds the real client from the
 * saved login; startLogin is injectable for tests.
 */
export function registerSignIn(server, lazy, { makeGsc, startLogin, env = process.env }) {
  let pending = null; // { url, done }
  server.registerTool('sign_in', {
    title: 'sign in',
    description: 'Sign in to Google so burns-gsc can use your Search Console data. Call it when burns-gsc says it is not signed in, or when a write tool says the login lacks access (for example after turning on sitemap and URL submits). Opens a Google sign-in page in the browser and returns at once; after the user approves, the tools work. Does nothing when the saved login already has the access needed, unless force: true.',
    inputSchema: { force: z.boolean().optional().describe('Sign in again even if the saved login looks sufficient.') },
    annotations: { title: 'sign in', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  }, async (args = {}) => {
    if (pending) return text(`Sign-in is waiting for approval in the browser. If the page did not open, go to:\n${pending.url}`);
    const { write, drive, ga4, scopes: needed } = neededScopes(env);
    const access = `${write ? 'read, plus sitemap and URL submits' : 'read-only'}${ga4 ? ', and Google Analytics 4 read' : ''}`;
    const cur = lazy.ready() ? lazy.gsc.credentials || null : null;
    if (cur?.kind === 'service_account') return text(`burns-gsc is using a service account key (${cur.principal}). sign_in is not needed; access comes from the key and the properties it was added to.`);
    let why = 'Not signed in yet.';
    if (cur && !args.force) {
      const who = cur.principal ? ` as ${cur.principal}` : '';
      if (!cur.scopes) return text(`Already signed in${who}. If a tool says the login lacks access, call sign_in with force: true.`);
      const missing = missingScopes(cur.scopes, needed);
      if (!missing.length) return text(`Already signed in${who} with ${access} access.`);
      why = `The saved login${who} does not include ${missing.map((x) => x.split('/').pop()).join(', ')} access, which the turned-on features need.`;
    }
    const client = env.BURNS_GSC_OAUTH_CLIENT;
    if (!client) return text(`${why} No Google OAuth client is set, so sign-in cannot start. ${SETUP}`, true);
    try {
      pending = await startLogin({ client, write, drive, ga4, out: defaultLoginPath(env), browser: true });
    } catch (e) {
      pending = null;
      return text(`Could not start sign-in: ${e.message} ${SETUP}`, true);
    }
    pending.done.then(() => {
      try { lazy.set(makeGsc()); } catch (e) { process.stderr.write(`burns-gsc: signed in but could not load the login: ${e.message}\n`); }
    }, (e) => { process.stderr.write(`burns-gsc: sign-in failed: ${e.message}\n`); }).finally(() => { pending = null; });
    return text(`${why} A Google sign-in page is opening in the browser. Approve ${access} access, then ask again; the tools work as soon as you approve. If the page did not open, go to:\n${pending.url}`);
  });
}
