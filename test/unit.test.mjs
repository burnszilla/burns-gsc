import { test } from 'node:test';
import assert from 'node:assert/strict';
import { aggregate, normalizeRow } from '../lib/metrics.mjs';
import { todayPacific, addDays, priorWindow, daysBetween } from '../lib/dates.mjs';
import { Gsc, API_PAGE_SIZE } from '../lib/gsc.mjs';
import { resolveWindow, chooseAggregation, buildCoverage, buildFilters } from '../lib/contract.mjs';
import { rankingChanges, decay, cannibalization, changePoints, opportunities } from '../lib/analysis.mjs';
import { configureCalendar } from '../lib/calendar.mjs';
configureCalendar({ presets: ['us-holidays'], custom: [{ name: 'Autumn sale', start: '10-08', end: '10-17' }] }); // holidays plus one yearly custom event

const NOW = () => new Date('2026-12-03T20:00:00Z'); // 12:00 PT, Dec 3

test('position is impression-weighted: 1 impr at 1 + 99 impr at 10 = 9.91', () => {
  const a = aggregate([{ clicks: 1, impressions: 1, position: 1 }, { clicks: 0, impressions: 99, position: 10 }]);
  assert.equal(a.position, 9.91);
  assert.equal(a.ctrPercent, 1);
});

test('ratios are null when undefined', () => {
  const a = aggregate([]);
  assert.equal(a.ctrPercent, null);
  assert.equal(a.position, null);
  assert.equal(normalizeRow({ keys: ['q'], clicks: 0, impressions: 0 }, ['query']).ctrPercent, null);
});

test('Pacific date at DST boundaries', () => {
  assert.equal(todayPacific(new Date('2026-03-08T09:30:00Z')), '2026-03-08'); // 01:30 PST
  assert.equal(todayPacific(new Date('2026-03-08T07:59:00Z')), '2026-03-07');
  assert.equal(todayPacific(new Date('2026-11-01T08:30:00Z')), '2026-11-01'); // 01:30 PDT
  assert.equal(todayPacific(new Date('2026-11-02T07:59:00Z')), '2026-11-01'); // 23:59 PST
  assert.equal(addDays('2026-03-07', 2), '2026-03-09');
  assert.equal(daysBetween('2026-03-01', '2026-03-31'), 31);
  assert.deepEqual(priorWindow('2026-11-01', '2026-11-28'), { startDate: '2026-10-04', endDate: '2026-10-31' });
});

test('settled probe reads firstIncompleteDate; missing metadata fails closed', async () => {
  const ok = new Gsc({ queryFn: async (s, b) => { assert.equal(b.dataState, 'all'); assert.deepEqual(b.dimensions, ['date']); return { rows: [], metadata: { firstIncompleteDate: '2026-12-01' } }; }, now: NOW });
  const s = await ok.settled('x', 'web');
  assert.equal(s.settledThrough, '2026-11-30');
  const none = new Gsc({ queryFn: async () => ({ rows: [] }), now: NOW });
  const n = await none.settled('x', 'web');
  assert.equal(n.settledThrough, null);
  assert.equal(n.source, 'unavailable');
  const boom = new Gsc({ queryFn: async () => { const e = new Error('nope'); e.code = 500; throw e; }, now: NOW, retryDelays: [] });
  const b = await boom.settled('x', 'web');
  assert.equal(b.settledThrough, null);
  assert.match(b.note, /failed/);
  // Access failures are surfaced, not disguised as a missing boundary.
  const denied = new Gsc({ queryFn: async () => { const e = new Error('nope'); e.code = 403; throw e; }, now: NOW, retryDelays: [] });
  await assert.rejects(() => denied.settled('x', 'web'), (e) => e.reason === 'no_property_access');
});

test('errors: bad key, disabled API and missing property access get distinct guidance', () => {
  const bad = mapApiError(Object.assign(new Error('invalid_grant: Invalid JWT Signature.'), { code: 400 }), 'https://x/');
  assert.equal(bad.reason, 'credentials_invalid'); assert.match(bad.nextStep, /GOOGLE_APPLICATION_CREDENTIALS/);
  const off = mapApiError({ code: 403, errors: [{ reason: 'accessNotConfigured', message: 'Google Search Console API has not been used in project 1 before or it is disabled.' }] }, 'https://x/');
  assert.equal(off.reason, 'api_not_enabled');
  const noAccess = mapApiError({ code: 403, errors: [{ reason: 'forbidden', message: 'User does not have sufficient permission' }] }, 'https://x/');
  assert.equal(noAccess.reason, 'no_property_access'); assert.match(noAccess.nextStep, /property owner/);
  const sites = mapApiError({ code: 403, errors: [{ reason: 'forbidden', message: 'denied' }] });
  assert.doesNotMatch(sites.nextStep, /list_sites/);
});

test('settled cache is per property and search type', async () => {
  let calls = 0;
  const g = new Gsc({ queryFn: async () => { calls++; return { metadata: { firstIncompleteDate: '2026-12-01' } }; }, now: NOW });
  await g.settled('a', 'web'); await g.settled('a', 'web'); await g.settled('a', 'image');
  assert.equal(calls, 2);
});

test('default window ends on settledThrough and uses final data', () => {
  const w = resolveWindow({}, { settledThrough: '2026-11-30' }, NOW());
  assert.equal(w.endDate, '2026-11-30'); assert.equal(w.startDate, '2026-11-03');
  assert.equal(w.dataState, 'final'); assert.deepEqual(w.partialDays, []);
});

test('null settled boundary: labeled fallback and a warning', () => {
  const w = resolveWindow({}, { settledThrough: null }, NOW());
  assert.equal(w.endSource, 'fallback_today_minus_3');
  assert.equal(w.endDate, '2026-11-30');
  assert.equal(w.partialDays, null);
  assert.equal(w.dataState, 'all');
  assert.ok(w.warnings.some((x) => x.code === 'SETTLED_UNKNOWN'));
});

test('window past settledThrough is annotated, not clamped', () => {
  const w = resolveWindow({ startDate: '2026-11-25', endDate: '2026-12-02' }, { settledThrough: '2026-11-30' }, NOW());
  assert.equal(w.endDate, '2026-12-02');
  assert.deepEqual(w.partialDays, ['2026-12-01', '2026-12-02']);
  assert.equal(w.dataState, 'all');
  assert.ok(w.warnings.some((x) => x.code === 'PARTIAL_DAYS'));
});

test('invalid dates are refused', () => {
  assert.throws(() => resolveWindow({ startDate: '2026-02-30' }, { settledThrough: '2026-11-30' }, NOW()), /real date/);
  assert.throws(() => resolveWindow({ startDate: '2026-12-01', endDate: '2026-11-01' }, { settledThrough: '2026-11-30' }, NOW()), /after/);
  assert.throws(() => resolveWindow({ endDate: '2026-12-09' }, { settledThrough: '2026-11-30' }, NOW()), /future/);
});

test('aggregation: page grouping or page filter forces byPage; discover is byPage', () => {
  assert.equal(chooseAggregation(['query'], [], 'web'), 'byProperty');
  assert.equal(chooseAggregation(['page'], [], 'web'), 'byPage');
  assert.equal(chooseAggregation(['date'], buildFilters({ filters: [{ dimension: 'page', operator: 'contains', expression: '/x' }] }), 'web'), 'byPage');
  assert.equal(chooseAggregation([], [], 'discover'), 'byPage');
});

function pager(total, { failAtPage } = {}) {
  const seen = [];
  return {
    seen,
    queryFn: async (s, b) => {
      const page = b.startRow / API_PAGE_SIZE;
      if (failAtPage === page) { const e = new Error('server'); e.code = 400; throw e; }
      seen.push(b.startRow);
      const n = Math.max(0, Math.min(b.rowLimit, total - b.startRow));
      return { rows: Array.from({ length: n }, (_, i) => ({ keys: [`q${b.startRow + i}`], clicks: 1, impressions: 2, position: 3 })) };
    },
  };
}

test('exactly 25,000 rows then an empty page', async () => {
  const p = pager(25000);
  const g = new Gsc({ queryFn: p.queryFn, now: NOW });
  const r = await g.fetchRows('x', { dimensions: ['query'] }, { scanBudget: 100000 });
  assert.equal(r.rows.length, 25000); assert.equal(r.pages, 2); assert.equal(r.stopReason, 'short_page');
  assert.deepEqual(p.seen, [0, 25000]);
});

test('scan budget stops paging and says so', async () => {
  const g = new Gsc({ queryFn: pager(60000).queryFn, now: NOW });
  const r = await g.fetchRows('x', {}, { scanBudget: 30000 });
  assert.equal(r.rows.length, 30000); assert.equal(r.stopReason, 'scan_budget');
  const ids = new Set(r.rows.map((x) => x.keys[0]));
  assert.equal(ids.size, 30000, 'no duplicate rows across pages');
});

test('mid-pagination failure throws instead of returning partial rows', async () => {
  const g = new Gsc({ queryFn: pager(60000, { failAtPage: 1 }).queryFn, now: NOW, retryDelays: [] });
  await assert.rejects(g.fetchRows('x', {}, { scanBudget: 60000 }), (e) => e.code === 'bad_request');
});

test('coverage flags incompatible denominators and never invents attribution', () => {
  const rows = [{ clicks: 80, impressions: 800, position: 2 }];
  const ok = buildCoverage({ fetchedRows: rows, returnedRows: rows, denominator: { clicks: 100, impressions: 1000, aggregationType: 'byProperty' }, stopReason: 'short_page', scanBudget: 25000, dimensions: ['query'] });
  assert.equal(ok.coverage.clicksCovered, 0.8); assert.equal(ok.coverage.unaccountedClicksShare, 0.2);
  assert.match(ok.coverage.unaccountedAttribution, /unknown/);
  assert.equal(ok.coverage.compatible, true);
  const bad = buildCoverage({ fetchedRows: rows, returnedRows: rows, denominator: { clicks: 50, impressions: 1000 }, stopReason: 'short_page', scanBudget: 1, dimensions: ['page'] });
  assert.equal(bad.coverage.compatible, false);
  const na = buildCoverage({ fetchedRows: rows, returnedRows: rows, denominator: { unavailable: true, message: 'x' } });
  assert.equal(na.coverage, null); assert.equal(na.coverageUnavailable, 'x');
});

test('ranking changes: missing comparison rows are unobserved, not lost', () => {
  const cur = [{ query: 'a', clicks: 10, impressions: 100, position: 3 }, { query: 'b', clicks: 5, impressions: 50, position: 9 }];
  const prev = [{ query: 'a', clicks: 4, impressions: 100, position: 6 }, { query: 'c', clicks: 7, impressions: 70, position: 4 }];
  const r = rankingChanges(cur, prev, { dims: ['query'] });
  assert.equal(r.improved[0].query, 'a'); assert.equal(r.improved[0].positionDelta, -3);
  assert.equal(r.onlyCurrent[0].query, 'b'); assert.equal(r.onlyCurrent[0].comparison, null);
  assert.equal(r.onlyComparison[0].query, 'c'); assert.equal(r.onlyComparison[0].current, null);
});

test('decay: per-day normalization, severity, unobserved keys kept apart', () => {
  const prev = [{ page: '/a', clicks: 200, impressions: 2000, position: 3, ctrPercent: 10 }, { page: '/b', clicks: 100, impressions: 1000, position: 4, ctrPercent: 10 }];
  const cur = [{ page: '/a', clicks: 40, impressions: 1000, position: 6, ctrPercent: 4 }];
  const d = decay(cur, prev, { dims: ['page'], curDays: 14, prevDays: 28 });
  assert.equal(d.rows[0].page, '/a');
  assert.equal(d.rows[0].expectedClicks, 100);
  assert.equal(d.rows[0].severity, 'severe');
  assert.equal(d.rows[0].pattern, 'ranking_loss');
  assert.equal(d.unobserved[0].page, '/b');
});

test('cannibalization entropy: even split = 1, dominant page excluded by share floor', () => {
  const rows = [
    { query: 'q1', page: '/a', clicks: 5, impressions: 50, position: 4 }, { query: 'q1', page: '/b', clicks: 5, impressions: 50, position: 5 },
    { query: 'q2', page: '/a', clicks: 9, impressions: 95, position: 2 }, { query: 'q2', page: '/b', clicks: 0, impressions: 5, position: 30 },
  ];
  const c = cannibalization(rows);
  assert.equal(c.length, 1); assert.equal(c[0].query, 'q1'); assert.equal(c[0].entropy, 1);
});

test('change points: finds a step, ignores constant and short series', () => {
  const step = [...Array(40).fill(100), ...Array(40).fill(60)].map((v, i) => v + ((i * 7) % 5) - 2);
  const r = changePoints(step);
  assert.equal(r.points.length, 1); assert.equal(r.points[0].index, 40);
  assert.equal(changePoints(Array(60).fill(5)).reason, 'constant');
  assert.equal(changePoints(Array(20).fill(5)).reason, 'too_short');
  const flat = Array.from({ length: 90 }, (_, i) => 100 + ((i * 7) % 11) - 5);
  assert.equal(changePoints(flat).points.length, 0);
});

test('opportunities use own CTR, and refuse to estimate without data', () => {
  const rows = [
    { query: 't', clicks: 30, impressions: 200, position: 3, ctrPercent: 15 },
    { query: 'o', clicks: 2, impressions: 1000, position: 8, ctrPercent: 0.2 },
  ];
  const o = opportunities(rows);
  assert.equal(o.ctrSource, 'own'); assert.equal(o.targetCtrPercent, 15);
  assert.equal(o.rows[0].query, 'o'); assert.equal(o.rows[0].estimatedClickUpside, 148);
  const none = opportunities([rows[1]]);
  assert.equal(none.ctrSource, 'insufficient_data'); assert.equal(none.rows[0].estimatedClickUpside, null);
});

// --- Regression tests for the Codex code review (Dec 3 2026) ---
import { resolveComparison } from '../lib/contract.mjs';
import { mapApiError } from '../lib/gsc.mjs';

test('comparison shares the current window dataState and exposes its partial days', () => {
  const settled = { settledThrough: '2026-11-30' };
  const w = resolveWindow({ startDate: '2026-11-25', endDate: '2026-12-02' }, settled, NOW());
  const c = resolveComparison(w, { comparisonStartDate: '2026-11-25', comparisonEndDate: '2026-12-02' }, settled, NOW());
  assert.equal(w.dataState, 'all'); assert.equal(c.dataState, 'all');
  assert.deepEqual(c.partialDays, ['2026-12-01', '2026-12-02']);
  const w2 = resolveWindow({}, settled, NOW());
  const c2 = resolveComparison(w2, {}, settled, NOW());
  assert.equal(w2.dataState, 'final'); assert.equal(c2.dataState, 'final');
  assert.throws(() => resolveComparison(w2, { comparisonStartDate: '2026-12-01', comparisonEndDate: '2026-12-09' }, settled, NOW()), /future/);
});

test('coverage: aggregation mismatch below 100% is still invalid', () => {
  const rows = [{ clicks: 40, impressions: 400, position: 2 }];
  const r = buildCoverage({ fetchedRows: rows, returnedRows: rows, denominator: { clicks: 100, impressions: 1000, aggregationType: 'byProperty' }, stopReason: 'short_page', scanBudget: 25000, dimensions: ['page'], rowsAggregationType: 'byPage' });
  assert.equal(r.coverage.compatible, false); assert.equal(r.coverage.clicksCovered, null);
  assert.match(r.coverage.compatibilityNote, /byPage/);
});

test('coverage: search appearance rows are non-additive', () => {
  const rows = [{ clicks: 10, impressions: 100 }, { clicks: 10, impressions: 100 }];
  const r = buildCoverage({ fetchedRows: rows, returnedRows: rows, denominator: { clicks: 30, impressions: 300, aggregationType: 'byProperty' }, stopReason: 'short_page', scanBudget: 1, dimensions: ['searchAppearance'], rowsAggregationType: 'byProperty' });
  assert.equal(r.coverage.compatible, false); assert.equal(r.coverage.fetched.additive, false);
});

test('change points: ramps are trends, staircases give adjacent means, no 1e-9 blowups', () => {
  const ramp = changePoints(Array.from({ length: 90 }, (_, i) => 100 + i));
  assert.equal(ramp.points.length, 0); assert.equal(ramp.reason, 'trend');
  const stairs = changePoints([...Array(40).fill(100), ...Array(40).fill(50), ...Array(40).fill(0)].map((v, i) => v + ((i * 7) % 5) - 2));
  assert.deepEqual(stairs.points.map((p) => [p.index, p.beforeMean, p.afterMean]), [[40, 100, 50], [80, 50, 0]]);
  assert.ok(stairs.points.every((p) => p.score < 1e6));
  const noisyRamp = changePoints(Array.from({ length: 120 }, (_, i) => 1000 + i * 5 + ((i * 13) % 17) * 3 - 24));
  assert.equal(noisyRamp.points.length, 0);
});

test('decay confidence uses both periods (100 -> 78 is low confidence)', () => {
  const d = decay([{ page: '/a', clicks: 78, impressions: 1000, position: 3, ctrPercent: 7.8 }], [{ page: '/a', clicks: 100, impressions: 1000, position: 3, ctrPercent: 10 }], { dims: ['page'], curDays: 28, prevDays: 28 });
  assert.equal(d.rows[0].lowConfidence, true);
});

test('errors: a 403 quota reason is rate_limited and retryable', () => {
  const e = mapApiError({ code: 403, errors: [{ reason: 'quotaExceeded', message: 'Quota exceeded' }] }, 'x');
  assert.equal(e.code, 'rate_limited'); assert.equal(e.retryable, true); assert.equal(e.googleReason, 'quotaExceeded');
  const f = mapApiError({ code: 403, errors: [{ reason: 'forbidden', message: 'no' }] }, 'x');
  assert.equal(f.code, 'forbidden'); assert.equal(f.retryable, false);
});

test('change points: a step on top of a ramp is found and dated exactly', () => {
  const r = changePoints(Array.from({ length: 120 }, (_, i) => 100 + i + (i >= 30 ? 25 : 0)));
  assert.deepEqual(r.points.map((p) => p.index), [30]);
});

test('search appearance forces byPage (Google rejects byProperty for it)', async () => {
  const { chooseAggregation } = await import('../lib/contract.mjs');
  assert.equal(chooseAggregation(['searchAppearance'], [], 'web'), 'byPage');
  assert.equal(chooseAggregation(['query'], [{ dimension: 'searchAppearance', expression: 'REVIEW_SNIPPET' }], 'web'), 'byPage');
  assert.equal(chooseAggregation(['query'], [], 'web'), 'byProperty');
});

test('regex filters are parsed as RE2: invalid or unsupported patterns are refused, valid RE2 passes', async () => {
  const { buildFilters } = await import('../lib/contract.mjs');
  const f = (expression, operator = 'includingRegex') => buildFilters({ filters: [{ dimension: 'query', operator, expression }] });
  for (const bad of ['(', '^how(?=.*shoes)', '(?<!a)b', '(a)\\1', '(?<w>shoes)\\k<w>', 'a{1001}']) assert.throws(() => f(bad), /Invalid RE2 regex/, bad);
  assert.throws(() => f('(a)\\1', 'excludingRegex'), /Invalid RE2 regex/);
  for (const good of ['(?i)shoes', '^how (do|to) ', 'a{1000}', '\\(?=', '[(?=]', '(?P<n>x)']) assert.equal(f(good).length, 1, good);
  assert.equal(buildFilters({ filters: [{ dimension: 'query', operator: 'contains', expression: '(?=' }] }).length, 1);
});

test('zero-impression rows have null position; network failures are retryable', () => {
  const r = normalizeRow({ keys: ['2026-11-05'], clicks: 0, impressions: 0, ctr: 0, position: 0 }, ['date']);
  assert.equal(r.position, null); assert.equal(r.ctrPercent, null);
  const e = mapApiError(Object.assign(new Error('request failed, reason: getaddrinfo ENOTFOUND searchconsole.googleapis.com'), { code: 'ENOTFOUND' }), 'https://x/');
  assert.equal(e.reason, 'network'); assert.equal(e.retryable, true);
});

test('network routing failures are retried through Gsc.query and give up after the retry budget', async () => {
  for (const code of ['ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'ECONNRESET']) {
    let n = 0;
    const g = new Gsc({ queryFn: async () => { n++; if (n === 1) throw Object.assign(new Error(`connect ${code}`), { code }); return { rows: [] }; }, now: NOW, retryDelays: [0] });
    await g.query('https://x/', {}, [], 't'); assert.equal(n, 2, code);
  }
  let m = 0;
  const g = new Gsc({ queryFn: async () => { m++; throw Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' }); }, now: NOW, retryDelays: [0, 0] });
  await assert.rejects(() => g.query('https://x/', {}, [], 't'), (e) => e.reason === 'network' && e.retryable === true);
  assert.equal(m, 3);
});

test('position deltas use unrounded positions', async () => {
  const { posDelta } = await import('../lib/metrics.mjs');
  const a = normalizeRow({ keys: ['q'], clicks: 1, impressions: 10, position: 9.6634 }, ['query']);
  const b = normalizeRow({ keys: ['q'], clicks: 1, impressions: 10, position: 8.8464 }, ['query']);
  assert.equal(a.position, 9.66); assert.equal(b.position, 8.85);
  assert.equal(posDelta(a, b), 0.82); // 0.817, not 9.66 - 8.85 = 0.81
  assert.equal(Object.keys(a).includes('positionRaw'), false); // not serialized
  const r = rankingChanges([a], [b], { dims: ['query'], minImpressions: 1, positionThreshold: 0.5 });
  assert.equal(r.declined[0].positionDelta, 0.82);
});

test('decay: a 50%+ impressions collapse is demand_drop even when position moved', () => {
  const prev = [{ page: '/a', clicks: 1000, impressions: 50000, ctrPercent: 2, position: 4 }];
  const cur = [{ page: '/a', clicks: 100, impressions: 5000, ctrPercent: 2, position: 7 }];
  assert.equal(decay(cur, prev, { dims: ['page'], curDays: 28, prevDays: 28 }).rows[0].pattern, 'demand_drop');
  const cur2 = [{ page: '/a', clicks: 500, impressions: 40000, ctrPercent: 1.25, position: 7 }];
  assert.equal(decay(cur2, prev, { dims: ['page'], curDays: 28, prevDays: 28 }).rows[0].pattern, 'ranking_loss');
});

test('cannibalization: sitelink pattern is tagged and sorted last; field names say pages are summed', () => {
  const rows = [
    { query: 'brand', page: '/', clicks: 900, impressions: 1000, position: 1.0 },
    { query: 'brand', page: '/login', clicks: 5, impressions: 900, position: 1.02 },
    { query: 'topic', page: '/x', clicks: 10, impressions: 100, position: 6 },
    { query: 'topic', page: '/y', clicks: 8, impressions: 90, position: 8 },
  ];
  const c = cannibalization(rows);
  assert.equal(c.at(-1).query, 'brand'); assert.equal(c.at(-1).likelySitelinks, true);
  assert.equal(c[0].likelySitelinks, false); assert.equal(c[0].impressionsAcrossPages, 190);
  assert.equal('impressions' in c[0], false);
});

test('opportunities: one anomalous row cannot set the curve, the curve falls with position, adjusted upside ranks', () => {
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push({ query: `p3-${i}`, clicks: 100, impressions: 1000, ctrPercent: 10, position: 3 });
  for (let i = 0; i < 10; i++) rows.push({ query: `p8-${i}`, clicks: 30, impressions: 1000, ctrPercent: 3, position: 8 });
  rows.push({ query: 'bot-ish', clicks: 1, impressions: 1000000, ctrPercent: 0.0001, position: 8 });
  for (let i = 0; i < 10; i++) rows.push({ query: `p9-${i}`, clicks: 25, impressions: 1000, ctrPercent: 2.5, position: 9 });
  const o = opportunities(rows);
  const at = (p) => o.curve.find((c) => c.position === p).curveCtrPercent;
  assert.ok(at(8) >= at(9), JSON.stringify(o.curve));
  assert.ok(at(8) > 1, `bucket 8 not dragged down by one row: ${at(8)}`);
  const bot = o.rows.find((r) => r.query === 'bot-ish');
  assert.equal(bot.ctrFlag, 'far_below_own_curve');
  assert.ok(bot.estimatedClickUpside > 50000 && bot.adjustedClickUpside < 100, JSON.stringify(bot));
  assert.notEqual(o.rows[0].query, 'bot-ish');
  assert.ok(o.rows.every((r, i, a) => i === 0 || (a[i - 1].adjustedClickUpside ?? -1) >= (r.adjustedClickUpside ?? -1)));
});

test('calendar: comparison windows with different events are flagged; year-over-year is not', async () => {
  const { comparisonEventWarnings, eventNear } = await import('../lib/calendar.mjs');
  const w = comparisonEventWarnings({ startDate: '2026-11-05', endDate: '2026-12-02' }, { startDate: '2026-10-08', endDate: '2026-11-04' });
  assert.ok(w.some((x) => /comparison window overlaps the Autumn sale/.test(x.message)), JSON.stringify(w));
  assert.ok(w.some((x) => /current window overlaps the Thanksgiving week/.test(x.message)));
  const yoy = comparisonEventWarnings({ startDate: '2026-10-01', endDate: '2026-10-31' }, { startDate: '2025-10-01', endDate: '2025-10-31' });
  assert.equal(yoy.length, 0, JSON.stringify(yoy));
  // Thanksgiving week fills the current window and only touches the comparison window: still flagged.
  const part = comparisonEventWarnings({ startDate: '2026-11-24', endDate: '2026-11-30' }, { startDate: '2026-11-17', endDate: '2026-11-23' });
  assert.ok(part.some((x) => /covers 7 days of the current window but only 1 of the comparison window/.test(x.message)), JSON.stringify(part));
  assert.equal(eventNear('2026-10-12').type, 'custom_autumn_sale');
  assert.equal(eventNear('2026-11-26').type, 'thanksgiving'); // Thanksgiving 2026 is Nov 26
  assert.equal(eventNear('2026-07-15'), null);
});

test('RE2 compatibility: \\C accepted, \\p{LC} refused, \\pL followed by C accepted', async () => {
  const { checkRe2 } = await import('../lib/contract.mjs');
  assert.doesNotThrow(() => checkRe2('a\\Cb'));
  assert.doesNotThrow(() => checkRe2('\\pLC'));
  assert.throws(() => checkRe2('\\p{LC}'), /not supported/);
  assert.doesNotThrow(() => checkRe2('\\Q\\p{LC}\\E')); // quoted literal
  assert.doesNotThrow(() => checkRe2('\\\\p{LC}')); // escaped backslash, then literal text
  assert.doesNotThrow(() => checkRe2('a\\C\\Cb')); // consecutive \C
  assert.throws(() => checkRe2('(?=x)'), /Invalid RE2/);
});

test('raw positions survive aggregate and decay subtraction', async () => {
  const { aggregate, posDelta } = await import('../lib/metrics.mjs');
  const cur = aggregate([normalizeRow({ keys: ['/a'], clicks: 100, impressions: 1000, position: 9.6634 }, ['page'])]);
  const prev = aggregate([normalizeRow({ keys: ['/a'], clicks: 300, impressions: 1000, position: 8.8464 }, ['page'])]);
  assert.equal(cur.position, 9.66); assert.equal(posDelta(cur, prev), 0.82);
  const c = normalizeRow({ keys: ['/a'], clicks: 100, impressions: 1000, position: 9.6634 }, ['page']);
  const p = normalizeRow({ keys: ['/a'], clicks: 300, impressions: 1000, position: 8.8464 }, ['page']);
  assert.equal(decay([c], [p], { dims: ['page'], curDays: 28, prevDays: 28 }).rows[0].positionDelta, 0.82);
});

test('opportunities: maxPosition above 20 keeps own CTR buckets and adjusted upside', () => {
  const rows = [];
  for (let i = 0; i < 5; i++) rows.push({ query: `p3-${i}`, clicks: 100, impressions: 1000, ctrPercent: 10, position: 3 });
  for (let i = 0; i < 5; i++) rows.push({ query: `p30-${i}`, clicks: 5, impressions: 1000, ctrPercent: 0.5, position: 30 });
  const o = opportunities(rows, { maxPosition: 30 });
  const r = o.rows.find((x) => x.query === 'p30-0');
  assert.ok(r, JSON.stringify(o.rows));
  assert.equal(o.curve.some((b) => b.position === 30 && b.curveCtrPercent !== null), true);
  assert.ok(Number.isFinite(r.adjustedClickUpside), JSON.stringify(r));
});

test('opportunities: an upward outlier cannot pull the target CTR through curve pooling', () => {
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push({ query: `p3-${i}`, clicks: 100, impressions: 1000, ctrPercent: 10, position: 3 });
  for (let i = 0; i < 10; i++) rows.push({ query: `p8-${i}`, clicks: 30, impressions: 1000, ctrPercent: 3, position: 8 });
  const base = opportunities(rows).targetCtrPercent;
  const withOutlier = opportunities([...rows, { query: 'outlier', clicks: 800000, impressions: 1000000, ctrPercent: 80, position: 8 }]).targetCtrPercent;
  const bigger = opportunities([...rows, { query: 'outlier', clicks: 8000000, impressions: 10000000, ctrPercent: 80, position: 8 }]).targetCtrPercent;
  assert.equal(base, 10);
  assert.ok(withOutlier < 15, `target ${withOutlier}`); // was 18.3 when pooling used raw impressions
  assert.equal(bigger, withOutlier); // more outlier impressions add no influence past the cap
});

test('aggregate keeps an unrounded position for deltas; renamed cannibalization fields serialize', () => {
  const a = aggregate([{ clicks: 1, impressions: 10, position: 9.6634 }]);
  const b = aggregate([{ clicks: 1, impressions: 10, position: 8.8464 }]);
  assert.equal(a.positionRaw, 9.6634);
  const c = cannibalization([{ query: 'q', page: '/x', clicks: 3, impressions: 60, position: 5 }, { query: 'q', page: '/y', clicks: 2, impressions: 40, position: 6 }]);
  const j = JSON.parse(JSON.stringify(c[0]));
  assert.equal(j.impressionsAcrossPages, 100); assert.equal(j.clicksAcrossPages, 5);
  assert.ok(!('impressions' in j) && !('clicks' in j) && !('positionRaw' in j));
  assert.ok(b.positionRaw < a.positionRaw);
});

test('calendar: exact Thanksgiving dates across years and event boundaries', async () => {
  const { eventsBetween } = await import('../lib/calendar.mjs');
  const tg = (y) => eventsBetween(`${y}-11-01`, `${y}-11-30`).find((e) => e.type === 'thanksgiving');
  assert.equal(tg(2025).start, '2025-11-24'); // Thanksgiving Nov 27, 2025
  assert.equal(tg(2026).start, '2026-11-23'); // Nov 26, 2026
  assert.equal(tg(2027).start, '2027-11-22'); // Nov 25, 2027
  assert.equal(tg(2028).start, '2028-11-20'); // Nov 23, 2028
  assert.equal(eventsBetween('2026-10-18', '2026-10-31').length, 0);
  assert.equal(eventsBetween('2026-10-17', '2026-10-17')[0].type, 'custom_autumn_sale');
  assert.equal(eventsBetween('2027-01-01', '2027-01-01')[0].type, 'year_end_holidays');
});
