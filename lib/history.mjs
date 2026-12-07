// Saved daily history, saved tool results and mirrored logs.
//
// Daily history is one partition per (search type, set, date). A partition is a write-once
// generation: the CSV is written first, then a meta.json that names the CSV and its SHA-256.
// The meta file is the commit marker. Readers use only committed generations whose CSV is
// present and matches its checksum; when several generations exist for one partition, the
// newest generation id wins (deterministic, never by modifiedTime).
import { gunzipSync, gzipSync } from 'node:zlib';
import { randomUUID } from 'node:crypto';
import { addDays, dateRange, isIsoDate, todayPacific, daysBetween } from './dates.mjs';
import { badRequest, chooseAggregation, envelope, settledFields } from './contract.mjs';
import { GscError } from './gsc.mjs';
import { ctrPercent, round } from './metrics.mjs';
import { getStore, requirePropertyAccess, generationId, sha256 } from './storage.mjs';

export const STORAGE_SCHEMA = 1;
import { TOOL_VERSION } from './version.mjs';
export { TOOL_VERSION };
export const HISTORY_SETS = { totals: [], page: ['page'], query: ['query'], query_page: ['query', 'page'] };
const QUERY_SETS = new Set(['query', 'query_page']);
const QUERY_TYPES = new Set(['web', 'image', 'video', 'news']);
export const DAILY_ROW_CAP = 50000; // Google's documented per-day row ceiling
// Grouping one day by query alone returns at most 5,000 rows (verified live December 4, 2026:
// startRow 5000 returns nothing), while query+page pages past 25,000. Record the real ceiling per set.
export const SET_ROW_CAP = { page: DAILY_ROW_CAP, query: 5000, query_page: DAILY_ROW_CAP };
export const RETENTION_DAYS = 486; // about 16 months of Search Console data
const MAX_DAYS_PER_CALL = 31;
const MAX_RESULT_BYTES = 5 * 1024 * 1024;
// Size bounds, shared by writer and reader so anything saved can be read back. A day's CSV holds at
// most 50,000 rows; 256 MB unzipped allows about 5 KB a row. The key caps bound memory when
// aggregating a long window of query+page rows.
export const MAX_CSV_BYTES = 256 * 1024 * 1024;
export const MAX_GZ_BYTES = 128 * 1024 * 1024;
export const MAX_DISTINCT_KEYS = 2000000;
export const MAX_KEY_BYTES = 512 * 1024 * 1024;
const isQuota = (e) => e?.code === 'rate_limited' || e?.reason === 'google_quota';

// ---------- names and CSV ----------

export function partitionName(searchType, set, date, gen, ext) { return `${searchType}~${set}~${date}~${gen}.${ext}`; }

export function parsePartitionName(name) {
  const m = /^([A-Za-z]+)~([a-z_]+)~(\d{4}-\d{2}-\d{2})~([0-9TZ]+-[0-9a-f]{8})\.(csv\.gz|meta\.json)$/.exec(name);
  return m ? { searchType: m[1], set: m[2], date: m[3], gen: m[4], ext: m[5] } : null;
}

const csvField = (v) => {
  const s = String(v ?? '').replace(/[\r\n]+/g, ' ');
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(dims, rows) {
  const lines = [[...dims, 'clicks', 'impressions', 'ctr', 'position'].map(csvField).join(',')];
  for (const r of rows) lines.push([...(r.keys || []), r.clicks ?? 0, r.impressions ?? 0, r.ctr ?? '', r.position ?? ''].map(csvField).join(','));
  return `${lines.join('\n')}\n`;
}

export function parseCsvLine(line) {
  const out = []; let cur = ''; let q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c;
    } else if (c === '"') q = true; else if (c === ',') { out.push(cur); cur = ''; } else cur += c;
  }
  out.push(cur);
  return out;
}

// ---------- shared helpers ----------

function rateLimitStop(e) { return isQuota(e); }

async function dayTotal(gsc, siteUrl, date, searchType, aggregationType, log) {
  const data = await gsc.query(siteUrl, { startDate: date, endDate: date, type: searchType, dataState: 'final', aggregationType, rowLimit: 1 }, log, `day total ${date} ${aggregationType}`);
  const r = data.rows?.[0];
  return {
    clicks: r?.clicks ?? 0, impressions: r?.impressions ?? 0, ctr: r?.ctr ?? null, position: r?.position ?? null,
    aggregationType: data.responseAggregationType ?? aggregationType, hasRow: !!r,
    // No row on a final day means Google returned nothing for it: it may be zero traffic or missing
    // data. Readers keep it out of totals rather than counting it as zero.
    dataAvailable: !!r,
  };
}

function settledBoundary(settled, { allowProbe = false } = {}) {
  if (settled.settledThrough) return settled.settledThrough;
  const quota = /rate_limited/.test(settled.note || '');
  if (!quota && allowProbe) return null; // caller probes final dates directly
  throw new GscError(quota ? 'rate_limited' : 'upstream_error', quota ? 'Search Console quota was exceeded while checking which dates are final.' : 'Google did not say which dates are final, so nothing was saved.', {
    reason: quota ? 'google_quota' : 'finality_unknown', retryable: true,
    why: 'History saves only dates Google reports as final. Without a final-date boundary, a save could store incomplete numbers.',
    nextStep: quota ? 'Wait 15 minutes and retry.' : 'Retry later.' });
}

async function committedIndex(store, siteUrl) {
  const { files, warnings } = await store.list(siteUrl, 'daily-history');
  const byName = new Map(files.map((f) => [f.name, f]));
  const metas = new Map(); // `${type}~${set}~${date}` -> [{gen, file}]
  for (const f of files) {
    const p = parsePartitionName(f.name);
    if (!p || p.ext !== 'meta.json') continue;
    const k = `${p.searchType}~${p.set}~${p.date}`;
    if (!metas.has(k)) metas.set(k, []);
    metas.get(k).push({ ...p, file: f });
  }
  for (const list of metas.values()) list.sort((a, b) => (a.gen < b.gen ? 1 : -1)); // newest first
  return { byName, metas, warnings };
}

// ---------- save_daily_history ----------

export async function saveDailyHistory(gsc, args, { now } = {}) {
  const store = getStore(gsc);
  const { siteUrl } = args;
  await requirePropertyAccess(gsc, siteUrl);
  const searchType = args.searchType || 'web';
  const sets = [...new Set(args.sets || ['totals', 'page', 'query'])];
  for (const s of sets) if (!(s in HISTORY_SETS)) throw badRequest(`Unknown set ${s}.`, `Use ${Object.keys(HISTORY_SETS).join(', ')}.`);
  const querySets = sets.filter((s) => QUERY_SETS.has(s));
  if (querySets.length && !QUERY_TYPES.has(searchType)) throw badRequest(`${searchType} data has no query dimension, so ${querySets.join(' and ')} cannot be saved for it.`, 'Use sets totals and page for this search type.');
  if (querySets.length && !store.storeQueries) throw badRequest('Saving query text is turned off on this install (BURNS_GSC_STORE_QUERIES=off).', 'Use sets totals and page.');

  const log = [];
  const nowDate = now?.() || gsc.now();
  const settled = await gsc.settled(siteUrl, searchType, log);
  let settledThrough = settledBoundary(settled, { allowProbe: !!(args.startDate && args.endDate) });
  let finalDates = null;
  if (!settledThrough) {
    // Google gave no final-date boundary. With explicit dates, ask for final data grouped by date and
    // save only the dates Google returns as final.
    const probe = await gsc.query(siteUrl, { startDate: args.startDate, endDate: args.endDate, type: searchType, dataState: 'final', dimensions: ['date'], rowLimit: 1000 }, log, 'final-date probe');
    finalDates = new Set((probe.rows || []).map((r) => r.keys?.[0]).filter(Boolean));
    settledThrough = null;
  }
  const endDate = args.endDate || settledThrough;
  const startDate = args.startDate || addDays(endDate, -6);
  if (!isIsoDate(startDate) || !isIsoDate(endDate) || startDate > endDate) throw badRequest('startDate and endDate must be YYYY-MM-DD with startDate on or before endDate.');
  if (daysBetween(startDate, endDate) > MAX_DAYS_PER_CALL) throw badRequest(`At most ${MAX_DAYS_PER_CALL} days per call.`, 'Call again for the next range to backfill.');
  const oldest = addDays(todayPacific(nowDate), -RETENTION_DAYS);

  const index = await committedIndex(store, siteUrl);
  const warnings = [...index.warnings];
  if (finalDates) warnings.push({ code: 'FINALITY_PROBED', message: `Google did not report which dates are final, so the server asked for final data by date and saves only the ${finalDates.size} date(s) Google returned.` });
  const outcomes = []; let stoppedBecause = null;
  const primaryAgg = chooseAggregation([], [], searchType);

  for (const date of dateRange(startDate, endDate)) {
    const totals = new Map(); // aggregation -> day total (reused across sets)
    const getTotal = async (agg) => { if (!totals.has(agg)) totals.set(agg, await dayTotal(gsc, siteUrl, date, searchType, agg, log)); return totals.get(agg); };
    for (const set of sets) {
      const base = { date, set };
      if (stoppedBecause) { outcomes.push({ ...base, outcome: 'unattempted' }); continue; }
      if (settledThrough && date > settledThrough) { outcomes.push({ ...base, outcome: 'skipped_unsettled' }); continue; }
      if (date < oldest) { outcomes.push({ ...base, outcome: 'skipped_out_of_retention' }); continue; }
      if (finalDates && !finalDates.has(date)) { outcomes.push({ ...base, outcome: 'skipped_unsettled' }); continue; }
      try {
        // Skip only when a stored generation passes validation and its CSV reads back intact; a broken one is replaced.
        if (!args.overwrite && index.metas.has(`${searchType}~${set}~${date}`)) {
          const v = await validGenerations(store, index, siteUrl, searchType, set, date, warnings);
          if (await firstReadable(store, siteUrl, v.metas, warnings)) { outcomes.push({ ...base, outcome: 'skipped_exists' }); continue; }
        }
        const meta = await savePartition(gsc, store, { siteUrl, searchType, set, date, getTotal, primaryAgg, log, nowDate });
        outcomes.push({ ...base, outcome: 'saved', rows: meta.rows, rowCapReached: meta.rowCapReached, clicksCovered: meta.coverage?.clicksCovered ?? null, location: meta.metaLocation });
      } catch (e) {
        outcomes.push({ ...base, outcome: 'failed', reason: e.reason || e.code || 'error', message: e.message });
        if (rateLimitStop(e)) stoppedBecause = { code: 'rate_limited', message: 'Search Console quota was exceeded. Wait about 15 minutes before resuming; already-saved days are kept and will be skipped.' };
      }
    }
  }

  const counts = {};
  for (const o of outcomes) counts[o.outcome] = (counts[o.outcome] || 0) + 1;
  const capped = [...new Set(outcomes.filter((o) => o.rowCapReached).map((o) => o.set))];
  if (capped.length) warnings.push({ code: 'DAILY_ROW_CAP', message: `Some days reached Google's row ceiling for ${capped.join(' and ')} (query alone: 5,000 rows a day; page and query+page: 50,000), so those days hold the top rows only. Each meta file records coverage against the day total.${capped.includes('query') ? ' For fuller query data, add the query_page set.' : ''}` });
  if (stoppedBecause) warnings.push({ code: 'QUOTA_STOP', message: stoppedBecause.message });
  return envelope('save_daily_history', {
    status: counts.failed || counts.unattempted ? 'partial' : 'ok',
    siteUrl, searchType, sets, window: { startDate, endDate }, ...settledFields(settled),
    storage: store.describe(),
    counts, outcomes,
    ...(stoppedBecause ? { stoppedBecause } : {}),
    note: 'Saved days are final data and are skipped on later runs unless overwrite is true, which writes a new version and leaves the old one.',
    warnings, requests: log,
  });
}

async function savePartition(gsc, store, { siteUrl, searchType, set, date, getTotal, primaryAgg, log, nowDate }) {
  const gen = generationId(nowDate);
  const fetchedAt = nowDate.toISOString();
  const common = { storageSchema: STORAGE_SCHEMA, toolVersion: TOOL_VERSION, siteUrl, searchType, set, date, dataState: 'final', generation: gen, fetchedAt, serviceAccount: gsc.serviceAccount || null };
  let meta;
  if (set === 'totals') {
    const primary = await getTotal(primaryAgg);
    const byPage = primaryAgg === 'byPage' ? primary : await getTotal('byPage');
    meta = { ...common, dimensions: [], aggregationType: primary.aggregationType, dayTotal: primary, byPageTotal: byPage, rows: 0, rowCapReached: false, csv: null };
  } else {
    const dims = HISTORY_SETS[set];
    const agg = chooseAggregation(dims, [], searchType);
    const fetched = await gsc.fetchRows(siteUrl, { startDate: date, endDate: date, type: searchType, dataState: 'final', dimensions: dims, aggregationType: agg }, { scanBudget: DAILY_ROW_CAP, log, purpose: `${set} ${date}` });
    const actualAgg = ['byPage', 'byProperty'].includes(fetched.responseAggregationType) ? fetched.responseAggregationType : agg;
    const total = await getTotal(actualAgg);
    let clicks = 0; let impressions = 0;
    for (const r of fetched.rows) { clicks += r.clicks || 0; impressions += r.impressions || 0; }
    const csvBuf = Buffer.from(toCsv(dims, fetched.rows));
    const gz = gzipSync(csvBuf);
    if (csvBuf.length > MAX_CSV_BYTES || gz.length > MAX_GZ_BYTES) {
      throw new GscError('upstream_error', `The ${set} CSV for ${date} is ${(csvBuf.length / 1048576).toFixed(0)} MB, over the ${MAX_CSV_BYTES / 1048576} MB limit readers accept, so it was not saved.`, { reason: 'csv_too_large', retryable: false, nextStep: 'Save the page set for this day instead.' });
    }
    const csvName = partitionName(searchType, set, date, gen, 'csv.gz');
    const written = await store.create(siteUrl, 'daily-history', csvName, gz, 'application/gzip');
    meta = {
      ...common, dimensions: dims, aggregationType: actualAgg, dayTotal: total,
      rows: fetched.rows.length, stopReason: fetched.stopReason, rowCap: SET_ROW_CAP[set], rowCapReached: fetched.rows.length >= SET_ROW_CAP[set],
      rowSums: { clicks, impressions },
      coverage: {
        clicksCovered: total.clicks ? round(clicks / total.clicks, 4) : null,
        impressionsCovered: total.impressions ? round(impressions / total.impressions, 4) : null,
        note: 'Share of the day total carried by the saved rows. The rest is privacy-suppressed or past the daily row ceiling.',
      },
      csv: { name: csvName, id: written.id, sha256: sha256(gz), bytes: gz.length },
    };
  }
  const metaName = partitionName(searchType, set, date, gen, 'meta.json');
  const w = await store.create(siteUrl, 'daily-history', metaName, Buffer.from(JSON.stringify(meta, null, 1)), 'application/json');
  return { ...meta, metaLocation: w.location };
}

// ---------- read_history ----------

async function mapLimit(items, n, fn) {
  const out = new Array(items.length); let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) { const k = i++; out[k] = await fn(items[k], k); } }));
  return out;
}

/**
 * Committed generations for one date that pass validation, newest first: the meta parses, matches its
 * name and schema, and (for row sets) names a CSV that exists with the recorded size. The CSV checksum is
 * checked when it is read; a reader falls back to the next generation if that fails.
 */
async function validGenerations(store, index, siteUrl, searchType, set, date, warnings) {
  const cands = index.metas.get(`${searchType}~${set}~${date}`) || [];
  const out = [];
  for (const c of cands) {
    // A quota error propagates and stops the run. Any other failed read (for example a listed file
    // that is gone) skips that generation, so an older stale entry never blocks a healthy one.
    let raw;
    try { raw = await store.read(c.file, siteUrl); } catch (e) {
      if (isQuota(e)) throw e;
      warnings.push({ code: 'INCOMPLETE_PARTITION', message: `Skipped ${c.file.name}: it could not be read (${e.message}).` });
      continue;
    }
    let meta;
    try { meta = JSON.parse(raw.toString('utf8')); } catch { meta = null; }
    const valid = meta && meta.storageSchema === STORAGE_SCHEMA && meta.siteUrl === siteUrl && meta.searchType === searchType && meta.set === set && meta.date === date && meta.generation === c.gen
      && meta.dayTotal && typeof meta.dayTotal === 'object' && (set === 'totals' || (meta.csv && typeof meta.csv.name === 'string' && typeof meta.csv.sha256 === 'string'));
    if (!valid) { warnings.push({ code: 'INVALID_PARTITION', message: `Skipped ${c.file.name}: its contents do not match its name or schema.` }); continue; }
    if (meta.csv) {
      if (!(meta.csv.bytes > 0 && meta.csv.bytes <= MAX_GZ_BYTES)) { warnings.push({ code: 'INVALID_PARTITION', message: `Skipped ${c.file.name}: its CSV size is missing or over the read limit.` }); continue; }
      const f = index.byName.get(meta.csv.name);
      // Drive search can lag behind a new file, so an unlisted CSV with a recorded ID is read by ID
      // (readRef checks it sits in this area folder). Without an ID it counts as missing.
      if (!f && !meta.csv.id) { warnings.push({ code: 'INCOMPLETE_PARTITION', message: `Skipped ${c.file.name}: its CSV ${meta.csv.name} is missing.` }); continue; }
      if (f && f.size != null && Number(f.size) !== meta.csv.bytes) { warnings.push({ code: 'INCOMPLETE_PARTITION', message: `Skipped ${c.file.name}: its CSV size does not match the meta record.` }); continue; }
    }
    out.push(meta);
  }
  return { metas: out, generations: cands.length };
}

async function loadPartitions(store, siteUrl, searchType, set, dates, warnings) {
  const index = await committedIndex(store, siteUrl);
  warnings.push(...index.warnings);
  return mapLimit(dates, 8, async (date) => {
    const v = await validGenerations(store, index, siteUrl, searchType, set, date, warnings);
    return v.metas.length ? { metas: v.metas, generations: v.generations } : null;
  });
}

/** Read and verify one generation's CSV: located by its meta record, checksum checked, unzip bounded. */
async function readCsv(store, siteUrl, meta) {
  let buf;
  try { buf = await store.readRef(siteUrl, 'daily-history', meta.csv, { maxBytes: MAX_GZ_BYTES }); } catch (e) {
    if (isQuota(e)) throw e;
    throw Object.assign(new Error(`${meta.csv.name}: ${e.message}`), { warn: e.reason === 'too_large' ? 'INVALID_PARTITION' : 'INCOMPLETE_PARTITION' });
  }
  if (sha256(buf) !== meta.csv.sha256) throw Object.assign(new Error(`${meta.csv.name}: checksum does not match its meta file.`), { warn: 'CHECKSUM_MISMATCH' });
  let text;
  try { text = gunzipSync(buf, { maxOutputLength: MAX_CSV_BYTES }).toString('utf8'); } catch (e) {
    throw Object.assign(new Error(`${meta.csv.name}: could not be unzipped within ${MAX_CSV_BYTES / 1048576} MB (${e.code || e.message}).`), { warn: 'INVALID_PARTITION' });
  }
  // Schema check: the header must match the set, the row count must match the meta record, and every
  // row must have the right width with numeric metrics. Anything else falls back to an older version.
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  const expected = [...(meta.dimensions || HISTORY_SETS[meta.set]), 'clicks', 'impressions', 'ctr', 'position'].join(',');
  const bad = (why) => Object.assign(new Error(`${meta.csv.name}: ${why}.`), { warn: 'INVALID_PARTITION' });
  if (lines[0] !== expected || lines.length - 1 !== meta.rows) throw bad('its header or row count does not match its meta file');
  const width = expected.split(',').length; const nd = width - 4;
  const isNum = (v) => v !== '' && Number.isFinite(Number(v));
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const f = parseCsvLine(lines[i]);
    if (f.length !== width || !isNum(f[nd]) || !isNum(f[nd + 1]) || (f[nd + 2] !== '' && !isNum(f[nd + 2])) || (f[nd + 3] !== '' && !isNum(f[nd + 3]))) throw bad(`row ${i} is malformed`);
    rows.push(f);
  }
  return { header: parseCsvLine(lines[0]), rows };
}

/** First generation whose CSV reads and validates, newest first; earlier failures become warnings. */
async function firstReadable(store, siteUrl, metas, warnings) {
  for (const m of metas) {
    if (!m.csv) return { meta: m, lines: null };
    try { return { meta: m, lines: await readCsv(store, siteUrl, m) }; } catch (e) {
      if (isQuota(e)) throw e;
      warnings.push({ code: e.warn || 'READ_FAILED', message: `${e.message}${metas.at(-1) === m ? '' : ' Trying an older saved version.'}` });
    }
  }
  return null;
}

export async function readHistory(gsc, args) {
  const store = getStore(gsc);
  const { siteUrl } = args;
  await requirePropertyAccess(gsc, siteUrl);
  const searchType = args.searchType || 'web';
  const mode = args.mode || 'daily_totals';
  const set = args.set || (mode === 'top_rows' ? 'page' : 'totals');
  if (!(set in HISTORY_SETS)) throw badRequest(`Unknown set ${set}.`);
  if (mode === 'top_rows' && set === 'totals') throw badRequest('top_rows needs a row set: page, query or query_page.');
  const { startDate, endDate } = args;
  if (!isIsoDate(startDate) || !isIsoDate(endDate) || startDate > endDate) throw badRequest('startDate and endDate must be YYYY-MM-DD with startDate on or before endDate.');
  if (daysBetween(startDate, endDate) > RETENTION_DAYS + 366) throw badRequest('The window is too long.');
  const dates = dateRange(startDate, endDate);
  const warnings = [];
  const parts = await loadPartitions(store, siteUrl, searchType, set, dates, warnings);
  const provenanceOf = (metas) => ({
    storage: store.describe(), partitions: metas.length,
    fetchedFrom: metas.length ? metas.map((m) => m.fetchedAt).sort()[0] : null,
    fetchedTo: metas.length ? metas.map((m) => m.fetchedAt).sort().at(-1) : null,
    storageSchema: STORAGE_SCHEMA,
  });
  const daysOf = (presentFlags) => {
    const missing = dates.filter((_, i) => !presentFlags[i]);
    if (missing.length) warnings.push({ code: 'DAYS_MISSING', message: `${missing.length} of ${dates.length} days have no readable saved ${set} data. Run save_daily_history for them.` });
    return { requested: dates.length, present: dates.length - missing.length, missing: missing.length, missingDates: missing.slice(0, 60), missingDatesTruncated: missing.length > 60 };
  };
  const base = { siteUrl, searchType, set, mode, window: { startDate, endDate } };

  if (mode === 'daily_totals') {
    const chosen = parts.map((p) => p?.metas[0] || null);
    const days = daysOf(chosen.map(Boolean));
    const noData = [];
    const rows = chosen.map((m, i) => {
      if (!m) return null;
      const t = m.dayTotal;
      const available = t.dataAvailable ?? t.hasRow ?? true;
      if (!available) noData.push(dates[i]);
      return {
        date: dates[i], dataAvailable: available,
        clicks: available ? t.clicks : null, impressions: available ? t.impressions : null,
        ctrPercent: available ? ctrPercent(t.clicks, t.impressions) : null,
        position: !available || t.position == null ? null : round(t.position, 2),
        aggregationType: t.aggregationType,
        rowsSaved: m.rows, clicksCovered: m.coverage?.clicksCovered ?? null,
      };
    }).filter(Boolean);
    if (noData.length) warnings.push({ code: 'NO_DATA_DAYS', message: `Google returned no data for ${noData.length} saved day(s) (${noData.slice(0, 10).join(', ')}${noData.length > 10 ? ', ...' : ''}). They are left out of the totals, not counted as zero.` });
    let clicks = 0; let impressions = 0; let posW = 0; let posImpr = 0; let counted = 0;
    for (const r of rows) { if (!r.dataAvailable) continue; counted++; clicks += r.clicks; impressions += r.impressions; if (r.position != null) { posW += r.position * r.impressions; posImpr += r.impressions; } }
    return envelope('read_history', {
      dataSource: 'storage', status: rows.length ? (days.missing || noData.length ? 'partial' : 'ok') : 'empty', ...base, days, provenance: provenanceOf(chosen.filter(Boolean)),
      listKey: 'rows', rows,
      totalsOfSavedDays: { clicks, impressions, ctrPercent: ctrPercent(clicks, impressions), position: posImpr ? round(posW / posImpr, 2) : null, days: counted, note: 'Sum of the saved days with data only. Position is impression-weighted across days.' },
      warnings,
    });
  }

  // top_rows: read each day's CSV (falling back to an older generation if the newest is unreadable)
  // and aggregate observed rows only.
  const maxRows = Math.min(args.maxRowsScanned ?? 3000000, 10000000);
  const limit = args.limit ?? 100;
  const agg = new Map(); let scanned = 0; let interrupted = null; let keyBytes = 0; let capDays = 0; let dims = HISTORY_SETS[set];
  const readFlags = dates.map(() => false); const used = [];
  for (let di = 0; di < parts.length && !interrupted; di++) {
    const p = parts[di];
    if (!p) continue;
    if (scanned >= maxRows) { interrupted = 'rows'; break; }
    const got = await firstReadable(store, siteUrl, p.metas, warnings);
    if (!got) continue;
    const { meta, lines: parsed } = got;
    readFlags[di] = true; used.push(meta);
    if (meta.rowCapReached) capDays++;
    const nd = parsed.header.length - 4; dims = parsed.header.slice(0, nd);
    for (const f of parsed.rows) {
      if (scanned >= maxRows) { interrupted = 'rows'; break; }
      scanned++;
      const key = f.slice(0, nd).join('\u0001');
      const clicks = Number(f[nd]) || 0; const impr = Number(f[nd + 1]) || 0; const pos = f[nd + 3] === '' ? null : Number(f[nd + 3]);
      let a = agg.get(key);
      if (!a) {
        if (agg.size >= MAX_DISTINCT_KEYS || keyBytes + key.length * 2 > MAX_KEY_BYTES) { interrupted = 'keys'; break; }
        keyBytes += key.length * 2;
        a = { keys: f.slice(0, nd), clicks: 0, impressions: 0, posW: 0, posImpr: 0, daysObserved: 0, lastDate: null }; agg.set(key, a);
      }
      a.clicks += clicks; a.impressions += impr;
      if (pos != null && Number.isFinite(pos)) { a.posW += pos * impr; a.posImpr += impr; }
      if (a.lastDate !== meta.date) { a.daysObserved++; a.lastDate = meta.date; }
    }
  }
  const days = daysOf(readFlags);
  const sortBy = args.sortBy || 'clicks';
  const rows = [...agg.values()].sort((x, y) => y[sortBy] - x[sortBy] || y.impressions - x.impressions).slice(0, limit).map((a) => {
    const r = {};
    dims.forEach((d, i) => { r[d] = a.keys[i]; });
    return { ...r, clicks: a.clicks, impressions: a.impressions, ctrPercent: ctrPercent(a.clicks, a.impressions), position: a.posImpr ? round(a.posW / a.posImpr, 2) : null, daysObserved: a.daysObserved };
  });
  warnings.push({ code: 'OBSERVED_ONLY', message: 'Metrics are sums of the rows saved each day. A key absent from a day was not saved that day (privacy suppression or the daily row ceiling); its traffic that day is unknown, not zero.' });
  if (capDays) warnings.push({ code: 'DAILY_ROW_CAP', message: `${capDays} day(s) hit Google's ${(SET_ROW_CAP[set] || DAILY_ROW_CAP).toLocaleString('en-US')}-row ceiling for ${set}, so lower-traffic keys are under-counted on those days.` });
  if (interrupted === 'rows') warnings.push({ code: 'SCAN_INTERRUPTED', message: `Stopped after ${scanned.toLocaleString('en-US')} rows (maxRowsScanned). Results cover only the rows read.` });
  if (interrupted === 'keys') warnings.push({ code: 'SCAN_INTERRUPTED', message: `Stopped at ${agg.size.toLocaleString('en-US')} distinct keys to bound memory. Use a shorter window or the page set.` });
  return envelope('read_history', {
    dataSource: 'storage', status: rows.length ? (days.missing || interrupted ? 'partial' : 'ok') : 'empty', ...base, days, provenance: provenanceOf(used),
    listKey: 'rows', sortedBy: sortBy, sortOrder: 'desc', sortScope: 'storedRows', rows,
    rowsScanned: scanned, distinctKeys: agg.size, limitApplied: limit,
    warnings,
  });
}

// ---------- save_result ----------

const slugify = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'result';

export async function saveResult(gsc, args, { now } = {}) {
  const store = getStore(gsc);
  const { siteUrl } = args;
  await requirePropertyAccess(gsc, siteUrl);
  if (args.result == null || typeof args.result !== 'object') throw badRequest('result must be a JSON object.');
  const nowDate = now?.() || gsc.now();
  const idem = args.idempotencyKey ? `idem-${sha256(String(args.idempotencyKey)).slice(0, 16)}` : null;
  if (idem) {
    const { files } = await store.list(siteUrl, 'tool-results');
    const hit = files.find((f) => f.name.includes(`~${idem}~`));
    if (hit) return envelope('save_result', { dataSource: 'storage', siteUrl, saved: false, existing: true, name: hit.name, storage: store.describe(), warnings: [], note: 'A result with this idempotencyKey was already saved; nothing new was written. The check is best effort: two writers saving the same key at the same moment can both write.' });
  }
  const doc = { storageSchema: STORAGE_SCHEMA, toolVersion: TOOL_VERSION, siteUrl, name: args.name, savedAt: nowDate.toISOString(), serviceAccount: gsc.serviceAccount || null, result: args.result };
  const buf = Buffer.from(JSON.stringify(doc, null, 1));
  if (buf.length > MAX_RESULT_BYTES) throw badRequest(`The result is ${(buf.length / 1048576).toFixed(1)} MB; the limit is 5 MB.`, 'Save a smaller result (fewer rows).');
  const fname = `${nowDate.toISOString().slice(0, 10)}~${slugify(args.name)}~${idem || 'noidem'}~${randomUUID()}.json`;
  const w = await store.create(siteUrl, 'tool-results', fname, buf, 'application/json');
  return envelope('save_result', { dataSource: 'storage', siteUrl, saved: true, name: fname, location: w.location, bytes: buf.length, storage: store.describe(), warnings: [] });
}

// ---------- mirrored logs ----------

/** Best effort: copy one log entry to storage. Returns a warning on failure, null otherwise. */
export async function mirrorLog(gsc, siteUrl, kind, entry) {
  let store;
  try { store = getStore(gsc, { required: false }); } catch (e) { return { code: 'LOG_MIRROR_FAILED', message: e.message }; }
  if (!store) return null;
  try {
    const ts = (gsc.now?.() || new Date()).toISOString().replace(/[-:.]/g, '');
    await store.create(siteUrl, 'logs', `${ts}~${kind}~${randomUUID()}.json`, Buffer.from(JSON.stringify(entry)), 'application/json');
    return null;
  } catch (e) {
    return { code: 'LOG_MIRROR_FAILED', message: `The log entry was kept locally but not copied to storage: ${e.message}` };
  }
}
