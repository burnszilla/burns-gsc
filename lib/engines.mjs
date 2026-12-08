// Google against Bing for the same site: totals and the same pages or queries side by side, on one
// shared window. The two engines count different things; every difference is labeled, never hidden.
import { envelope, badRequest } from './contract.mjs';
import { getSiteSummary, queryTopPages, queryTopQueries } from './reads.mjs';
import { bingGetSiteSummary, bingTopPages, bingTopQueries, bingWindow } from './bing.mjs';
import { pageKey } from './ga4.mjs';
import { addDays, todayPacific } from './dates.mjs';
import { round, share } from './metrics.mjs';

/** Bing site URL for a Search Console property: the same URL-prefix, or https://<domain>/ for sc-domain. */
export function bingSiteFor(siteUrl) {
  const m = String(siteUrl).match(/^sc-domain:(.+)$/);
  return m ? `https://${m[1]}/` : siteUrl;
}

const qKey = (q) => String(q || '').toLowerCase().replace(/\s+/g, ' ').trim();

export async function compareSearchEngines(gsc, args, { now } = {}) {
  if (!args.siteUrl) throw badRequest('siteUrl is required (Search Console property from list_sites).');
  const dim = args.dimension || 'page';
  if (!['page', 'query'].includes(dim)) throw badRequest('dimension must be page or query.');
  const bingSite = args.bingSiteUrl || bingSiteFor(args.siteUrl);
  const days = args.days ?? 28;
  const log = [];
  // Shared window: ends at the earlier of Google's settled day and Bing's yesterday.
  const settled = await gsc.settled(args.siteUrl, 'web', log);
  const today = todayPacific(now?.() || new Date());
  // Bing lags a few days: find its latest day so neither engine's side has missing days.
  let bingEnd = addDays(today, -1);
  if (!args.endDate) {
    const probe = await bingGetSiteSummary(gsc, { siteUrl: bingSite, days: 1 }, { now });
    log.push(...(probe.requests || []));
    if (probe.latestDataDate && probe.latestDataDate < bingEnd) bingEnd = probe.latestDataDate;
  }
  const endDate = args.endDate || (settled.settledThrough && settled.settledThrough < bingEnd ? settled.settledThrough : bingEnd);
  const w = bingWindow({ startDate: args.startDate, endDate, days }, now?.());
  const win = { startDate: w.startDate, endDate: w.endDate };

  const g = await getSiteSummary(gsc, { siteUrl: args.siteUrl, ...win }, { now });
  const b = await bingGetSiteSummary(gsc, { siteUrl: bingSite, ...win }, { now });
  const limit = args.limit ?? 50;
  const gRows = await (dim === 'page' ? queryTopPages : queryTopQueries)(gsc, { siteUrl: args.siteUrl, ...win, limit: 1000 }, { now });
  const bRows = await (dim === 'page' ? bingTopPages : bingTopQueries)(gsc, { siteUrl: bingSite, ...win, limit: 1000 }, { now });

  const key = (v) => (dim === 'page' ? pageKey(v) : qKey(v));
  const map = new Map();
  // Several URLs can share a key (http and https, www and bare): add them up, position weighted by impressions.
  const add = (cur, r, pos) => {
    const o = cur || { clicks: 0, impressions: 0, _pw: 0, _w: 0, variants: 0 };
    o.clicks += r.clicks; o.impressions += r.impressions; o.variants += 1;
    if (pos != null && r.impressions > 0) { o._pw += pos * r.impressions; o._w += r.impressions; }
    return o;
  };
  for (const r of gRows.rows) { const k = key(r[dim]); if (!k) continue; const e = map.get(k) || { [dim]: r[dim], google: null, bing: null }; e.google = add(e.google, r, r.position); map.set(k, e); }
  for (const r of bRows.rows) { const k = key(r[dim]); if (!k) continue; const e = map.get(k) || { [dim]: r[dim], google: null, bing: null }; e.bing = add(e.bing, r, r.avgImpressionPosition); map.set(k, e); }
  const fin = (o) => (o ? { clicks: o.clicks, impressions: o.impressions, position: o._w ? round(o._pw / o._w, 2) : null, ...(o.variants > 1 ? { urlVariants: o.variants } : {}) } : null);
  for (const e of map.values()) { e.google = fin(e.google); e.bing = fin(e.bing); }
  const all = [...map.values()].map((e) => {
    const gc = e.google?.clicks ?? 0; const bc = e.bing?.clicks ?? 0;
    return { ...e, bingShareOfClicks: gc + bc > 0 ? round(bc / (gc + bc), 4) : null, totalClicks: gc + bc };
  }).sort((x, y) => y.totalClicks - x.totalClicks);
  const both = all.filter((e) => e.google && e.bing);
  const googleOnly = all.filter((e) => e.google && !e.bing);
  const bingOnly = all.filter((e) => !e.google && e.bing);
  const strip = (a) => a.slice(0, limit).map(({ totalClicks, ...r }) => r);

  const gT = g.totals; const bT = b.totals;
  // No Bing days at all means no data, not zero traffic: never report a 0% Bing share from it.
  const bingEmpty = !(bT.daysWithData > 0);
  const warnings = [
    { code: 'ENGINES_COUNT_DIFFERENTLY', message: 'Bing site totals include Chat, News, Images, Videos and Knowledge Panel since 2023-03-24; Google web totals here are web search only. Bing query and page rows are weekly web rows, and Bing positions are average impression positions. Read shares as rough.' },
    ...(g.warnings || []).filter((x) => x.code === 'CALENDAR_EVENT_IN_WINDOW'),
    ...(b.warnings || []).filter((x) => ['BING_DATA_LAGS', 'BING_DAYS_MISSING', 'BING_NO_DATA'].includes(x.code)),
    ...(bRows.warnings || []).filter((x) => x.code === 'BING_WEEKLY_ROWS'),
  ];
  if (!args.bingSiteUrl && args.siteUrl.startsWith('sc-domain:')) warnings.push({ code: 'BING_SITE_GUESSED', message: `Used ${bingSite} as the Bing site for ${args.siteUrl}. Pass bingSiteUrl if Bing lists the site differently (check bing_list_sites).` });
  return envelope('compare_search_engines', {
    status: all.length ? 'ok' : 'empty', siteUrl: args.siteUrl, bingSiteUrl: bingSite, dimension: dim,
    window: { ...win, days: w.days, endSource: args.endDate ? 'requested' : 'earlier_of_google_settled_and_bing_latest' },
    settledThrough: settled.settledThrough,
    totals: {
      google: { clicks: gT.clicks, impressions: gT.impressions, ctrPercent: gT.ctrPercent, position: gT.position, scope: 'Google web search' },
      bing: bingEmpty ? { clicks: null, impressions: null, ctrPercent: null, scope: 'Bing, all verticals', noData: true } : { clicks: bT.clicks, impressions: bT.impressions, ctrPercent: bT.ctrPercent, scope: 'Bing, all verticals' },
      bingShareOfClicks: bingEmpty ? null : share(bT.clicks, gT.clicks + bT.clicks),
    },
    changes: { google: { clicksPct: g.changes?.clicksPct ?? null }, bing: { clicksPct: bingEmpty ? null : (b.changes?.clicksPct ?? null) } },
    counts: { both: both.length, googleOnly: googleOnly.length, bingOnly: bingOnly.length },
    listKey: 'both', sortedBy: 'google plus bing clicks', sortOrder: 'desc',
    both: strip(both), googleOnly: strip(googleOnly), bingOnly: strip(bingOnly),
    coverage: { googleRows: gRows.coverage?.clicksCovered ?? null, bingRows: bRows.coverage?.clicksShareOfSiteTotals ?? null, note: 'Share of each engine\'s clicks its rows carry. Keys missing from one engine may be past its row limit, not absent.' },
    methodLimits: [dim === 'page' ? 'Pages are joined on host and path (scheme, www, query string and trailing slash ignored); URLs that join are added up and counted in urlVariants.' : 'Queries are joined case-insensitively with whitespace collapsed.', 'Google rows are the top 1,000 by clicks; Bing returns its top rows only.'],
    warnings, requests: [...log, ...(g.requests || []), ...(b.requests || []), ...(gRows.requests || []), ...(bRows.requests || [])],
  });
}
