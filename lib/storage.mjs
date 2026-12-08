// Storage backends for saved history, results, logs and crawl stats.
// Every file is write-once: a save creates a new uniquely named file and never edits or deletes
// an existing one, so concurrent writers on different machines cannot corrupt each other's data
// and a service account with Contributor access (no delete) is enough.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { google } from 'googleapis';
import { loadCredentials, SCOPES } from './auth.mjs';
import { GscError, mapApiError } from './gsc.mjs';

export const AREAS = ['daily-history', 'tool-results', 'logs', 'crawl-stats'];
const READ_LEVELS = new Set(['siteOwner', 'siteFullUser', 'siteRestrictedUser']);
const FOLDER = 'application/vnd.google-apps.folder';
const REGISTRY_TTL_MS = 10 * 60 * 1000;
const SITES_TTL_MS = 5 * 60 * 1000;

export function storageConfigFromEnv(env = process.env) {
  const mode = (env.BURNS_GSC_STORAGE || 'off').toLowerCase();
  const dataDir = env.BURNS_GSC_DATA_DIR || join(homedir(), '.burns-gsc');
  return {
    mode: ['local', 'drive'].includes(mode) ? mode : 'off',
    invalidMode: !['off', 'local', 'drive', ''].includes(mode) ? mode : null,
    storeDir: env.BURNS_GSC_STORE_DIR || join(dataDir, 'store'),
    driveId: env.BURNS_GSC_DRIVE_ID || null,
    storeQueries: !/^(off|false|0|no)$/i.test(env.BURNS_GSC_STORE_QUERIES || ''),
  };
}

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

/** Readable, collision-free key for a property: label plus a hash of the exact siteUrl. */
export function propertyKey(siteUrl) {
  const label = siteUrl.replace(/^https?:\/\//, '').replace(/[:/]+/g, '_').replace(/_+$/, '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  return `${label}-${sha256(siteUrl).slice(0, 8)}`;
}

/** Sortable, unique generation id: UTC timestamp plus a random suffix. */
export function generationId(now = new Date()) {
  return `${now.toISOString().replace(/[-:.]/g, '').replace('T', 'T').slice(0, 18)}Z-${randomUUID().slice(0, 8)}`;
}

function storageOff(cfg) {
  return new GscError('forbidden', 'Storage is turned off for this burns-gsc install.', { reason: 'storage_disabled',
    why: cfg?.invalidMode ? `BURNS_GSC_STORAGE=${cfg.invalidMode} is not a valid value.` : 'Saving data is off by default.',
    nextStep: 'Set BURNS_GSC_STORAGE=local (files under ~/.burns-gsc/store) or BURNS_GSC_STORAGE=drive with BURNS_GSC_DRIVE_ID=<shared drive id>, then restart the MCP.' });
}

/**
 * The store for this gsc client, created once from the environment. Tests inject gsc.store.
 * Returns null when storage is off.
 */
export function getStore(gsc, { required = true } = {}) {
  if (gsc.store !== undefined) {
    if (!gsc.store && required) throw storageOff(gsc.storageConfig);
    return gsc.store;
  }
  const cfg = gsc.storageConfig || (gsc.storageConfig = storageConfigFromEnv());
  if (cfg.mode === 'local') gsc.store = new LocalStore(cfg.storeDir, { storeQueries: cfg.storeQueries });
  else if (cfg.mode === 'drive') {
    if (!cfg.driveId) throw new GscError('forbidden', 'BURNS_GSC_DRIVE_ID is not set.', { reason: 'storage_misconfigured', nextStep: 'Set BURNS_GSC_DRIVE_ID to the shared drive ID and restart the MCP.' });
    gsc.store = new DriveStore({ driveId: cfg.driveId, drive: gsc.driveApi || driveFromKey(gsc), storeQueries: cfg.storeQueries });
  } else gsc.store = null;
  if (!gsc.store && required) throw storageOff(cfg);
  return gsc.store;
}

function driveFromKey(gsc) {
  const creds = gsc.credentials || loadCredentials(gsc.keyFile);
  return google.drive({ version: 'v3', auth: creds.client([SCOPES.drive]) });
}

/**
 * Authorization for saving or reading stored data: the caller's service account must hold
 * Owner, Full or Restricted permission on the exact property (unverified users are refused).
 */
export async function requirePropertyAccess(gsc, siteUrl) {
  const now = Date.now();
  if (!gsc.sitesCache || now - gsc.sitesCache.at > SITES_TTL_MS) gsc.sitesCache = { at: now, sites: await gsc.listSites() };
  const entry = gsc.sitesCache.sites.find((s) => s.siteUrl === siteUrl);
  if (!entry || !READ_LEVELS.has(entry.permissionLevel)) {
    throw new GscError('forbidden', `This service account has no verified access to ${siteUrl}.`, { reason: 'no_property_access',
      why: entry ? `Its permission level is ${entry.permissionLevel}.` : 'The property is not in list_sites for this service account.',
      nextStep: "Saved data for a property is only available to service accounts with Owner, Full or Restricted access to it in Search Console. Ask a property owner to add your Google account (or the service account's email)." });
  }
  return entry;
}

// ---------- local backend ----------

export class LocalStore {
  constructor(root, { storeQueries = true } = {}) { this.root = root; this.backend = 'local'; this.storeQueries = storeQueries; }

  describe() { return { backend: 'local', root: this.root }; }

  async area(siteUrl, area) {
    if (!AREAS.includes(area)) throw new Error(`unknown area ${area}`);
    const dir = join(this.root, propertyKey(siteUrl), area);
    return { dir, warnings: [] };
  }

  async list(siteUrl, area) {
    const { dir, warnings } = await this.area(siteUrl, area);
    if (!existsSync(dir)) return { files: [], warnings };
    const files = readdirSync(dir).filter((n) => !n.startsWith('.')).map((name) => {
      const st = statSync(join(dir, name));
      return { id: join(dir, name), name, size: st.size, modifiedTime: st.mtime.toISOString() };
    });
    return { files, warnings };
  }

  async read(file, _siteUrl, { maxBytes = Infinity } = {}) {
    if (Number.isFinite(maxBytes) && statSync(file.id).size > maxBytes) throw new GscError('forbidden', `${file.name || file.id} is larger than the read limit.`, { reason: 'too_large' });
    return readFileSync(file.id);
  }

  /** Read a file named by a meta record, by name inside the area folder only (never by a stored path). */
  async readRef(siteUrl, area, ref, { maxBytes = Infinity } = {}) {
    const { dir } = await this.area(siteUrl, area);
    if (!/^[A-Za-z0-9_~-][A-Za-z0-9._~-]*$/.test(ref.name || '')) throw new GscError('forbidden', 'Invalid file name in meta record.', { reason: 'ref_mismatch' });
    const path = join(dir, ref.name);
    if (statSync(path).size > maxBytes) throw new GscError('forbidden', `${ref.name} is larger than the read limit.`, { reason: 'too_large' });
    return readFileSync(path);
  }

  /** Write-once create: fails if the name already exists. Atomic via temp file plus hard link. */
  async create(siteUrl, area, name, buf) {
    const { dir } = await this.area(siteUrl, area);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const final = join(dir, name);
    const tmp = join(dir, `.${name}.${randomUUID()}.tmp`);
    writeFileSync(tmp, buf, { flag: 'wx', mode: 0o600 });
    try { linkSync(tmp, final); } catch (e) {
      if (e.code === 'EEXIST') throw new GscError('conflict', `${name} already exists.`, { reason: 'exists' });
      throw e;
    } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
    return { id: final, name, location: final };
  }
}

// ---------- Google Drive (shared drive) backend ----------

export class DriveStore {
  constructor({ driveId, drive, storeQueries = true, now = () => Date.now() }) {
    this.driveId = driveId; this.drive = drive; this.backend = 'drive'; this.storeQueries = storeQueries; this.now = now;
    this.registryCache = null; this.areaCache = new Map(); this.verifiedFolders = new Map();
  }

  describe() { return { backend: 'drive', driveId: this.driveId }; }

  async call(fn, siteUrl) {
    try { return await fn(); } catch (e) {
      const m = mapApiError(e, siteUrl);
      if (m.reason === 'no_property_access' || e?.code === 404) {
        throw new GscError('forbidden', `Google Drive refused the request: ${m.message}`, { reason: 'drive_access',
          why: 'The service account is not a member of the shared drive, or a folder ID in properties.json is wrong.',
          nextStep: "Ask a shared drive manager to add your Google account (or the service account's email) as a Contributor (or Content manager) and check properties.json." });
      }
      throw m;
    }
  }

  async listAll(q, siteUrl) {
    const out = []; let pageToken;
    do {
      const r = await this.call(() => this.drive.files.list({ q, corpora: 'drive', driveId: this.driveId, includeItemsFromAllDrives: true, supportsAllDrives: true,
        pageSize: 1000, pageToken, fields: 'nextPageToken, files(id,name,mimeType,size,modifiedTime,createdTime,driveId)' }), siteUrl);
      out.push(...(r.data.files || []));
      pageToken = r.data.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** properties.json at the drive root: exactly one, from this drive, cached 10 minutes. */
  async registry() {
    if (this.registryCache && this.now() - this.registryCache.at < REGISTRY_TTL_MS) return this.registryCache.value;
    const found = await this.listAll(`'${this.driveId}' in parents and name = 'properties.json' and trashed = false`);
    if (found.length !== 1) {
      throw new GscError('forbidden', found.length ? 'The shared drive has more than one properties.json.' : 'The shared drive has no properties.json.', { reason: 'registry_invalid',
        nextStep: 'A shared drive manager must keep exactly one properties.json at the drive root.' });
    }
    const body = await this.call(() => this.drive.files.get({ fileId: found[0].id, alt: 'media', supportsAllDrives: true }, { responseType: 'text' }));
    let value;
    try { value = typeof body.data === 'string' ? JSON.parse(body.data) : body.data; } catch { value = null; }
    if (!value || !Array.isArray(value.properties) || (value.driveId && value.driveId !== this.driveId)) {
      throw new GscError('forbidden', 'properties.json is not valid for this shared drive.', { reason: 'registry_invalid', nextStep: 'Fix properties.json (schema 1, matching driveId).' });
    }
    this.registryCache = { at: this.now(), value };
    return value;
  }

  async property(siteUrl) {
    const reg = await this.registry();
    const ex = (reg.excluded || []).find((x) => x.siteUrl === siteUrl);
    if (ex) throw new GscError('forbidden', `${siteUrl} is excluded from team storage.`, { reason: 'property_excluded', why: ex.reason || null, nextStep: null });
    const p = reg.properties.find((x) => x.siteUrl === siteUrl);
    if (!p) {
      throw new GscError('forbidden', `${siteUrl} has no folder in the team shared drive.`, { reason: 'property_not_registered',
        nextStep: 'Ask a shared drive manager to create the property folder and add it to properties.json (exact siteUrl).' });
    }
    return p;
  }

  /**
   * Folder checks: a folder ID from the registry must be a live folder in this shared drive and,
   * for an area folder, a direct child of its own property folder (so one property's data can
   * never be sent into another property's folder).
   */
  async verifyFolder(folderId, siteUrl, parentId = null) {
    const key = `${folderId}|${parentId || ''}`;
    // Checks expire with the registry, so a folder moved to another property stops being accepted.
    const seen = this.verifiedFolders.get(key);
    if (seen != null && this.now() - seen < REGISTRY_TTL_MS) return;
    const r = await this.call(() => this.drive.files.get({ fileId: folderId, supportsAllDrives: true, fields: 'id,driveId,mimeType,trashed,parents' }), siteUrl);
    const ok = r.data.driveId === this.driveId && r.data.mimeType === FOLDER && !r.data.trashed && (!parentId || (r.data.parents || []).includes(parentId));
    if (!ok) {
      throw new GscError('forbidden', `Folder ${folderId} for ${siteUrl} is not a live folder in this shared drive${parentId ? ' inside the property folder' : ''}.`, { reason: 'registry_invalid', nextStep: 'Fix the folder ID in properties.json.' });
    }
    this.verifiedFolders.set(key, this.now());
  }

  /**
   * Folders for one area. The registry is rechecked on every call (it is cached 10 minutes), so an
   * excluded or removed property stops being readable or writable within that time. Folder
   * discovery is refreshed on the same schedule. Every folder found is read: provisioned IDs
   * (a string or a list) plus any same-name folder under the property folder. Writes go to the
   * first provisioned ID, or the oldest folder found. A folder is created only when none exists.
   */
  async area(siteUrl, area) {
    if (!AREAS.includes(area)) throw new Error(`unknown area ${area}`);
    const p = await this.property(siteUrl);
    const key = `${siteUrl}|${area}`;
    const cached = this.areaCache.get(key);
    if (cached && cached.folderId === p.folderId && this.now() - cached.at < REGISTRY_TTL_MS) return cached.value;
    await this.verifyFolder(p.folderId, siteUrl);
    const provisioned = [].concat(p.areas?.[area] || []).filter(Boolean);
    for (const id of provisioned) await this.verifyFolder(id, siteUrl, p.folderId);
    let found = await this.listAll(`'${p.folderId}' in parents and name = '${area}' and mimeType = '${FOLDER}' and trashed = false`, siteUrl);
    found.sort((a, b) => (a.createdTime < b.createdTime ? -1 : a.createdTime > b.createdTime ? 1 : a.id < b.id ? -1 : 1));
    if (!provisioned.length && !found.length) {
      // Drive search lags behind writes, so use the created folder's ID rather than listing again.
      // A concurrent creator elsewhere shows up as a duplicate on the next refresh, and both are read.
      const c = await this.call(() => this.drive.files.create({ requestBody: { name: area, mimeType: FOLDER, parents: [p.folderId] }, fields: 'id,createdTime', supportsAllDrives: true }), siteUrl);
      found = [{ id: c.data.id, createdTime: c.data.createdTime || '' }];
    }
    const ids = [...new Set([...provisioned, ...found.map((f) => f.id)])];
    const warnings = [];
    if (ids.length > 1) warnings.push({ code: 'DUPLICATE_AREA_FOLDER', message: `${ids.length} "${area}" folders exist for ${siteUrl}; all are read and new files go to ${provisioned.length ? 'the provisioned one' : 'the oldest'}. A drive manager can merge them.` });
    const value = { ids, writeId: ids[0], warnings };
    this.areaCache.set(key, { at: this.now(), folderId: p.folderId, value });
    return value;
  }

  /**
   * Read a file named by a meta record. The ID is used directly (Drive search may not list a new
   * file yet), but only after checking the file sits in this property's area folder and has the
   * expected name, so a tampered meta record cannot point a reader at another file.
   */
  async readRef(siteUrl, area, ref, { maxBytes = Infinity } = {}) {
    const a = await this.area(siteUrl, area);
    const m = await this.call(() => this.drive.files.get({ fileId: ref.id, supportsAllDrives: true, fields: 'id,name,parents,trashed,driveId,size' }), siteUrl);
    if (m.data.size != null && Number(m.data.size) > maxBytes) throw new GscError('forbidden', `${ref.name} is larger than the read limit.`, { reason: 'too_large' });
    if (m.data.name !== ref.name || m.data.trashed || m.data.driveId !== this.driveId || !(m.data.parents || []).some((x) => a.ids.includes(x))) {
      throw new GscError('forbidden', `${ref.name} is not where its meta record says.`, { reason: 'ref_mismatch' });
    }
    return this.read({ id: ref.id, name: ref.name }, siteUrl, { maxBytes });
  }

  async list(siteUrl, area) {
    const a = await this.area(siteUrl, area);
    const files = [];
    for (const id of a.ids) {
      for (const f of await this.listAll(`'${id}' in parents and trashed = false and mimeType != '${FOLDER}'`, siteUrl)) {
        files.push({ id: f.id, name: f.name, size: Number(f.size || 0), modifiedTime: f.modifiedTime });
      }
    }
    return { files, warnings: a.warnings };
  }

  /** Download a file. With maxBytes, the download is streamed and stopped once it passes the limit. */
  async read(file, siteUrl, { maxBytes = Infinity } = {}) {
    if (!Number.isFinite(maxBytes)) {
      const r = await this.call(() => this.drive.files.get({ fileId: file.id, alt: 'media', supportsAllDrives: true }, { responseType: 'arraybuffer' }), siteUrl);
      return Buffer.from(r.data);
    }
    const r = await this.call(() => this.drive.files.get({ fileId: file.id, alt: 'media', supportsAllDrives: true }, { responseType: 'stream' }), siteUrl);
    const tooLarge = () => new GscError('forbidden', `${file.name || file.id} is larger than the read limit.`, { reason: 'too_large' });
    if (!r.data || typeof r.data[Symbol.asyncIterator] !== 'function') {
      const b = Buffer.from(r.data);
      if (b.length > maxBytes) throw tooLarge();
      return b;
    }
    const chunks = []; let n = 0;
    for await (const c of r.data) {
      n += c.length;
      if (n > maxBytes) { r.data.destroy?.(); throw tooLarge(); }
      chunks.push(Buffer.from(c));
    }
    return Buffer.concat(chunks);
  }

  async create(siteUrl, area, name, buf, mimeType = 'application/octet-stream') {
    const a = await this.area(siteUrl, area);
    const { Readable } = await import('node:stream');
    const r = await this.call(() => this.drive.files.create({ requestBody: { name, parents: [a.writeId], mimeType },
      media: { mimeType, body: Readable.from(buf) }, fields: 'id,name,webViewLink', supportsAllDrives: true }), siteUrl);
    return { id: r.data.id, name, location: r.data.webViewLink || `https://drive.google.com/file/d/${r.data.id}/view` };
  }
}
