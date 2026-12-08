// Credentials: a service account key, or a Google user login (from `burns-gsc login` or
// `gcloud auth application-default login`). Both are JSON files Google's own libraries understand.
//
// Lookup order: an explicit keyFile, then GOOGLE_APPLICATION_CREDENTIALS, then the file
// `burns-gsc login` writes (~/.config/burns-gsc/credentials.json, or BURNS_GSC_CREDENTIALS).
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { google } from 'googleapis';

export const SCOPES = {
  read: 'https://www.googleapis.com/auth/webmasters.readonly',
  write: 'https://www.googleapis.com/auth/webmasters',
  drive: 'https://www.googleapis.com/auth/drive',
  indexing: 'https://www.googleapis.com/auth/indexing',
  analytics: 'https://www.googleapis.com/auth/analytics.readonly',
};

/** Where `burns-gsc login` saves the user login. */
export function defaultLoginPath(env = process.env) {
  return env.BURNS_GSC_CREDENTIALS || join(homedir(), '.config', 'burns-gsc', 'credentials.json');
}

/** The credentials file to use, or null when none is set up. */
export function resolveCredentialsPath(keyFile, env = process.env) {
  if (keyFile) return keyFile;
  if (env.GOOGLE_APPLICATION_CREDENTIALS) return env.GOOGLE_APPLICATION_CREDENTIALS;
  const login = defaultLoginPath(env);
  return existsSync(login) ? login : null;
}

export const NO_CREDENTIALS = 'No Google credentials found. Run `npx -y burns-gsc login` to sign in with your Google account, or set GOOGLE_APPLICATION_CREDENTIALS to a service account JSON key.';

/**
 * Load credentials. Returns { kind, principal, client(scopes) }:
 * - kind: 'service_account' or 'authorized_user'
 * - principal: the service account email, or the signed-in Google account when known
 * - client(scopes): an auth client for google.* APIs. A service account gets exactly the scopes
 *   asked for. A user login carries the scopes granted at sign-in; a call needing more fails with
 *   Google's insufficient-scope error, which the server maps to a clear message.
 */
export function loadCredentials(keyFile, env = process.env) {
  // Hosted deployments: the key or login JSON itself (or base64 of it) in an environment secret.
  if (!keyFile && env.BURNS_GSC_CREDENTIALS_JSON) {
    const raw = env.BURNS_GSC_CREDENTIALS_JSON.trim();
    let key;
    try { key = JSON.parse(raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')); } catch { throw new Error('BURNS_GSC_CREDENTIALS_JSON is not JSON (or base64 of JSON).'); }
    return credentialsFromJson(key, 'BURNS_GSC_CREDENTIALS_JSON');
  }
  const path = resolveCredentialsPath(keyFile, env);
  if (!path) throw new Error(NO_CREDENTIALS);
  let key;
  try { key = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new Error(`Cannot read credentials file ${path}: ${e.message}`); }
  return credentialsFromJson(key, path);
}

export function credentialsFromJson(key, path = 'credentials') {
  if (key.type === 'service_account') {
    if (!key.client_email || !key.private_key) throw new Error(`${path} is a service account key without client_email or private_key.`);
    const clients = new Map();
    return {
      kind: 'service_account',
      principal: key.client_email,
      client: (scopes) => {
        const k = [...scopes].sort().join(' ');
        if (!clients.has(k)) clients.set(k, new google.auth.JWT({ email: key.client_email, key: key.private_key, scopes }));
        return clients.get(k);
      },
    };
  }
  if (key.type === 'authorized_user') {
    if (!key.client_id || !key.client_secret || !key.refresh_token) throw new Error(`${path} is a user login without client_id, client_secret or refresh_token. Run \`npx -y burns-gsc login\` again.`);
    const oauth = new google.auth.OAuth2(key.client_id, key.client_secret);
    oauth.setCredentials({ refresh_token: key.refresh_token });
    return { kind: 'authorized_user', principal: key.account || null, scopes: key.scopes || null, client: () => oauth };
  }
  throw new Error(`${path} has type "${key.type}". Use a service account key (type service_account) or a user login (type authorized_user, from \`npx -y burns-gsc login\`).`);
}
