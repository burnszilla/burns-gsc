// GA4 reads: property IDs, windows, GA4's own limit flags, and the Search Console join.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Gsc } from '../lib/gsc.mjs';
import { propertyName, ga4Window, ga4Limits, pageKey, ga4RunReport, ga4GetSummary, compareClicksToSessions, ga4ListProperties } from '../lib/ga4.mjs';

const NOW = () => new Date('2026-12-04T20:00:00Z'); // 2026-12-04 Pacific
const SITE = 'https://www.example.com/';
const mk = (dv, mv) => ({ dimensionValues: dv.map((value) => ({ value })), metricValues: mv.map((value) => ({ value: String(value) })) });

function make({ report, gscRows = [], gscTotal = { clicks: 0, impressions: 0 }, ga4 = true } = {}) {
  const bodies = [];
  const gsc = new Gsc({
    queryFn: async (site, body) => {
      const dims = body.dimensions || [];
      if (dims.includes('page')) return { rows: gscRows };
      if (dims.includes('date')) return { rows: [], metadata: { firstIncompleteDate: '2026-12-03' } };
      return { rows: [{ keys: [], ...gscTotal }] };
    },
    listSitesFn: async () => [{ siteUrl: SITE, permissionLevel: 'siteOwner' }],
    api: ga4 ? {
      ga4AccountSummaries: async () => [{ account: 'accounts/9', displayName: 'Acct', propertySummaries: [{ property: 'properties/123', displayName: 'Site' }] }],
      ga4RunReport: async (p, body) => { bodies.push(body); return report(body); },
    } : {},
    now: NOW, retryDelays: [0, 0],
  });
  return { gsc, bodies };
}

test('propertyName accepts a number or properties/N and rejects anything else', () => {
  assert.equal(propertyName('123'), 'properties/123');
  assert.equal(propertyName('properties/456'), 'properties/456');
  assert.equal(propertyName(789), 'properties/789');
  for (const bad of ['', 'abc', 'properties/x', '12/34', 'UA-1-1']) assert.throws(() => propertyName(bad), /propertyId/);
});

test('ga4Window ends 3 days back by default and warns when it reaches processing days', () => {
  const w = ga4Window({}, NOW());
  assert.equal(w.endDate, '2026-12-01');
  assert.equal(w.startDate, '2026-11-04');
  assert.equal(w.days, 28);
  assert.equal(w.warnings.length, 0);
  const r = ga4Window({ endDate: '2026-12-03', days: 7 }, NOW());
  assert.equal(r.warnings[0].code, 'GA4_RECENT_DAYS');
  assert.throws(() => ga4Window({ endDate: '2026-12-09' }, NOW()), /future/);
  assert.throws(() => ga4Window({ startDate: '2026-11-10', endDate: '2026-11-01' }, NOW()), /after/);
  assert.throws(() => ga4Window({ days: 0 }, NOW()), /days/);
});

test('ga4Limits turns sampling, thresholding, (other) and truncation into warnings', () => {
  const { limits, warnings } = ga4Limits({ rowCount: 500, metadata: { samplingMetadatas: [{ samplesReadCount: '250', samplingSpaceSize: '1000' }], subjectToThresholding: true, dataLossFromOtherRow: true, timeZone: 'America/New_York' } }, { returnedRows: 100 });
  assert.equal(limits.sampled, true);
  assert.equal(limits.sampledShare, 0.25);
  assert.equal(limits.timeZone, 'America/New_York');
  assert.deepEqual(warnings.map((w) => w.code), ['GA4_SAMPLED', 'GA4_THRESHOLDED', 'GA4_OTHER_ROW', 'GA4_ROWS_TRUNCATED']);
  assert.match(warnings[0].message, /25%/);
  assert.deepEqual(ga4Limits({ rows: [{}], metadata: {} }, { returnedRows: 1 }).warnings, []);
});

test('pageKey joins www, trailing slash and query string variants', () => {
  assert.equal(pageKey('https://www.Example.com/a/?x=1'), 'example.com/a');
  assert.equal(pageKey('example.com', '/a?utm=1'), 'example.com/a');
  assert.equal(pageKey('www.example.com', '/'), 'example.com/');
  assert.equal(pageKey('https://example.com'), 'example.com/');
  assert.equal(pageKey('not a url'), null);
});

test('ga4RunReport: coverage is a share for additive metrics only, and the request asks for totals and quota', async () => {
  const { gsc, bodies } = make({ report: (b) => ({ dimensionHeaders: [{ name: 'country' }], metricHeaders: [{ name: 'sessions' }, { name: 'totalUsers' }],
    rows: [mk(['US'], [60, 50]), mk(['CA'], [20, 15])], rowCount: 2, totals: [mk(['RESERVED_TOTAL'], [100, 60])], metadata: { timeZone: 'America/Los_Angeles' } }) });
  const r = await ga4RunReport(gsc, { propertyId: '123', dimensions: ['country'], metrics: ['sessions', 'totalUsers'] }, { now: NOW });
  assert.equal(r.rows.length, 2);
  assert.equal(r.coverage.sessions.share, 0.8);
  assert.equal(r.coverage.totalUsers.share, null);
  assert.deepEqual(bodies[0].metricAggregations, ['TOTAL']);
  assert.equal(bodies[0].returnPropertyQuota, true);
  assert.equal(bodies[0].dateRanges[0].endDate, '2026-12-01');
});

test('ga4GetSummary compares against the prior same-length period', async () => {
  let n = 0;
  const { gsc, bodies } = make({ report: (b) => { n += 1; const v = n === 1 ? 120 : 100; return { metricHeaders: b.metrics.map((m) => ({ name: m.name })), rows: [mk([], b.metrics.map(() => v))], rowCount: 1, totals: [mk([], b.metrics.map(() => v))], metadata: {} }; } });
  const r = await ga4GetSummary(gsc, { propertyId: '123', days: 7 }, { now: NOW });
  const ranges = bodies.flatMap((b) => b.dateRanges.map((d) => `${d.startDate}..${d.endDate}`));
  assert.ok(ranges.includes('2026-11-25..2026-12-01'));
  assert.ok(ranges.includes('2026-11-18..2026-11-24'));
  assert.equal(r.status, 'ok');
});

test('compareClicksToSessions flags pages with clicks and no GA4 sessions', async () => {
  const { gsc, bodies } = make({
    gscRows: [
      { keys: ['https://www.example.com/a/'], clicks: 50, impressions: 500 },
      { keys: ['https://www.example.com/b'], clicks: 40, impressions: 400 },
      { keys: ['https://www.example.com/c'], clicks: 30, impressions: 300 },
      { keys: ['https://www.example.com/d'], clicks: 3, impressions: 30 },
      { keys: ['http://example.com/b'], clicks: 2, impressions: 20 },
    ],
    gscTotal: { clicks: 130, impressions: 1300 },
    report: () => ({ dimensionHeaders: [{ name: 'hostName' }, { name: 'landingPage' }], metricHeaders: [{ name: 'sessions' }],
      rows: [mk(['example.com', '/a'], [45]), mk(['www.example.com', '/c?utm=x'], [5]), mk(['example.com', '/zzz'], [7]), mk(['othersite.org', '/x'], [99])], rowCount: 4, totals: [mk([], [156])], metadata: { timeZone: 'America/Los_Angeles' } }),
  });
  const r = await compareClicksToSessions(gsc, { siteUrl: SITE, propertyId: '123' }, { now: NOW });
  const flags = Object.fromEntries(r.flagged.map((f) => [new URL(f.page).pathname, f.flag]));
  assert.equal(flags['/b'], 'clicks_without_sessions');
  const b = r.flagged.find((f) => /\/b$/.test(f.page));
  assert.equal(b.clicks, 42, 'http and https variants add up');
  assert.equal(b.urlVariants, 2);
  assert.equal(flags['/c'], 'sessions_well_below_clicks');
  assert.equal(flags['/a'], undefined);
  assert.equal(flags['/d'], undefined, 'under minClicks');
  assert.equal(r.sessionsOnPagesWithoutSearchConsoleRows, 7, 'sessions on another site in the same GA4 property are not counted');
  assert.equal(r.totals.searchConsoleClicks, 130);
  assert.equal(r.totals.ga4GoogleOrganicSessions, 156);
  assert.equal(r.window.endDate, '2026-12-01', 'ends where GA4 has finished processing, not at settledThrough 2026-12-02');
  assert.equal(r.window.endSource, 'ga4_processing_safe');
  assert.ok(!r.warnings.some((w) => w.code === 'GA4_RECENT_DAYS'));
  const filt = JSON.stringify(bodies[0].dimensionFilter);
  assert.match(filt, /Organic Search/);
  assert.match(filt, /google/);
  assert.ok(r.methodLimits.some((m) => /Discover/.test(m)));
});

test('GA4 without the analytics scope says how to connect it', async () => {
  const { gsc } = make({ ga4: false, report: () => ({}) });
  await assert.rejects(() => ga4ListProperties(gsc), (e) => e.reason === 'ga4_unavailable' && /--ga4/.test(e.nextStep));
});

test('ga4ListProperties lists properties with their account', async () => {
  const { gsc } = make({ report: () => ({}) });
  const r = await ga4ListProperties(gsc);
  assert.equal(JSON.stringify(r).includes('properties/123'), true);
});

test('GA4 insufficient scope: the next step names GA4, --ga4 and the APIs to enable', async () => {
  const { gsc } = make({ report: () => { throw Object.assign(new Error('Request had insufficient authentication scopes.'), { code: 403, errors: [{ reason: 'insufficientPermissions' }] }); } });
  await assert.rejects(() => ga4RunReport(gsc, { propertyId: '123' }, { now: NOW }), (e) => e.reason === 'insufficient_scope' && /--ga4/.test(e.nextStep) && /Analytics Data API/.test(e.nextStep) && /Analytics/.test(e.why));
});

test('GA4 API not enabled names the Analytics Data API', async () => {
  const { gsc } = make({ report: () => { throw Object.assign(new Error('Google Analytics Data API has not been used in project 1 before or it is disabled.'), { code: 403, errors: [{ reason: 'accessNotConfigured' }] }); } });
  await assert.rejects(() => ga4RunReport(gsc, { propertyId: '123' }, { now: NOW }), (e) => e.reason === 'api_not_enabled' && /Google Analytics Data API/.test(e.nextStep));
});

test('ga4RunReport refuses orderBy outside the requested metrics', async () => {
  const { gsc } = make({ report: () => ({}) });
  await assert.rejects(() => ga4RunReport(gsc, { propertyId: '123', metrics: ['sessions'], orderBy: 'totalUsers' }, { now: NOW }), /orderBy/);
});

test('ga4GetSummary refuses a comparison window in the future, or half a window', async () => {
  const { gsc } = make({ report: () => ({}) });
  await assert.rejects(() => ga4GetSummary(gsc, { propertyId: '1', comparisonStartDate: '2026-12-01', comparisonEndDate: '2026-12-20' }, { now: NOW }), /future/);
  await assert.rejects(() => ga4GetSummary(gsc, { propertyId: '1', comparisonStartDate: '2026-11-01' }, { now: NOW }), /both/);
});
