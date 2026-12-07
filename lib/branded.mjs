// Branded vs non-branded split from Google's brandedClassification dimension (November 2026 API).
import { resolveWindow, resolveComparison, comparisonFields, buildFilters, filterGroup, chooseAggregation, baseBody, readTotals, envelope, settledFields, windowFields, badRequest, BRANDED_DATA_START } from './contract.mjs';
import { aggregate, normalizeRow, pctChange, posDelta, round, ctrPercent } from './metrics.mjs';

const CLASSES = { BRANDED: 'branded', NON_BRANDED: 'nonBranded' };
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function metricsOf(rows) {
  const a = aggregate(rows);
  const out = { clicks: a.clicks, impressions: a.impressions, ctrPercent: a.ctrPercent, position: a.position };
  Object.defineProperty(out, 'positionRaw', { value: a.positionRaw, enumerable: false });
  return out;
}

/** Read the split and the matching total for one window. */
async function readSplit(gsc, siteUrl, win, searchType, filters, log, label) {
  const dims = ['brandedClassification'];
  const aggregationType = chooseAggregation(dims, filters, searchType);
  const body = baseBody(win, searchType, { dimensions: dims, aggregationType, rowLimit: 10 });
  if (filters.length) body.dimensionFilterGroups = [filterGroup(filters)];
  const data = await gsc.query(siteUrl, body, log, `${label} split`);
  const rows = (data.rows || []).map((r) => normalizeRow(r, dims));
  const total = await readTotals(gsc, siteUrl, win, searchType, { filters, aggregationType: data.responseAggregationType || aggregationType, log, purpose: `${label} total` });
  const split = {};
  for (const [key, name] of Object.entries(CLASSES)) split[name] = metricsOf(rows.filter((r) => r.brandedClassification === key));
  const classified = { clicks: split.branded.clicks + split.nonBranded.clicks, impressions: split.branded.impressions + split.nonBranded.impressions };
  const t = total.unavailable ? null : total;
  const unclassified = t ? { clicks: Math.max(0, t.clicks - classified.clicks), impressions: Math.max(0, t.impressions - classified.impressions) } : null;
  // Shares need the total. If it could not be read, they stay null rather than switching denominators.
  const share = (v, d) => (t && d > 0 ? round(v / d, 4) : null);
  for (const c of Object.values(split)) {
    c.clickShare = share(c.clicks, t?.clicks);
    c.impressionShare = share(c.impressions, t?.impressions);
  }
  return { split, unclassified, total: t ? { clicks: t.clicks, impressions: t.impressions, ctrPercent: t.ctrPercent, position: t.position } : null,
    aggregationType: data.responseAggregationType || aggregationType, hasRows: rows.length > 0, totalUnavailable: total.unavailable ? total.message : null };
}

/**
 * Domain properties covering an unclassified property, nearest first, each with the page filter that
 * restricts it to the original property. Works for URL-prefix inputs and for sc-domain subdomains.
 */
async function coveringDomains(gsc, siteUrl) {
  let host; let pageFilter;
  if (/^https?:\/\//.test(siteUrl)) { host = new URL(siteUrl).hostname.toLowerCase(); pageFilter = `^${escapeRe(siteUrl)}`; }
  else if (siteUrl.startsWith('sc-domain:')) { host = siteUrl.slice(10).toLowerCase(); pageFilter = `^https?://([^/]+\\.)?${escapeRe(host)}(/|$)`; }
  else return [];
  let sites;
  try { sites = await gsc.listSites(); } catch { return []; }
  return sites.filter((s) => s.siteUrl.startsWith('sc-domain:') && s.siteUrl !== siteUrl && s.permissionLevel !== 'siteUnverifiedUser')
    .map((s) => ({ siteUrl: s.siteUrl, domain: s.siteUrl.slice(10).toLowerCase(), pageFilter }))
    .filter((s) => host.endsWith(`.${s.domain}`) || (host === s.domain && /^https?:/.test(siteUrl)))
    .sort((a, b) => b.domain.length - a.domain.length);
}

const BREAKDOWNS = ['page', 'country', 'device', 'date', 'query'];

async function readBreakdown(gsc, source, win, searchType, filters, by, limit, scanBudget, log) {
  const dims = [by, 'brandedClassification'];
  const aggregationType = chooseAggregation(dims, filters, searchType);
  const body = baseBody(win, searchType, { dimensions: dims, aggregationType });
  if (filters.length) body.dimensionFilterGroups = [filterGroup(filters)];
  const f = await gsc.fetchRows(source, body, { scanBudget, log, purpose: `breakdown by ${by}` });
  const rows = f.rows.map((r) => normalizeRow(r, dims));
  const out = { by, aggregationType: f.responseAggregationType || aggregationType, stopReason: f.stopReason, fetchedRows: rows.length };
  if (by === 'query') {
    // Each query has one class, so list the top queries of each class.
    const top = (key) => rows.filter((r) => r.brandedClassification === key).sort((a, b) => b.clicks - a.clicks).slice(0, limit)
      .map((r) => ({ query: r.query, clicks: r.clicks, impressions: r.impressions, ctrPercent: r.ctrPercent, position: r.position }));
    return { ...out, topBranded: top('BRANDED'), topNonBranded: top('NON_BRANDED') };
  }
  const byKey = new Map();
  for (const r of rows) {
    const k = r[by];
    if (!byKey.has(k)) byKey.set(k, { BRANDED: [], NON_BRANDED: [] });
    byKey.get(k)[r.brandedClassification]?.push(r);
  }
  let list = [...byKey.entries()].map(([k, v]) => {
    const b = metricsOf(v.BRANDED); const n = metricsOf(v.NON_BRANDED);
    const clicks = b.clicks + n.clicks;
    return { [by]: k, clicks, branded: b, nonBranded: n, brandedClickShare: clicks > 0 ? round(b.clicks / clicks, 4) : null,
      nonBrandedCtrPercent: round(ctrPercent(n.clicks, n.impressions), 3) };
  });
  list = by === 'date' ? list.sort((a, b) => (a.date < b.date ? -1 : 1)) : list.sort((a, b) => b.clicks - a.clicks).slice(0, limit);
  return { ...out, sortedBy: by === 'date' ? 'date' : 'clicks', rows: list };
}

export async function getBrandedSplit(gsc, args, { now } = {}) {
  const log = [];
  const searchType = args.searchType || 'web';
  for (const f of args.filters || []) {
    if (f.dimension === 'brandedClassification') throw badRequest('get_branded_split already splits by brandedClassification; remove that filter.');
    if (f.dimension === 'query') throw badRequest('A query filter cannot be combined with branded classification (a Google rule).', 'Use breakdown: "query" to see each class\'s top queries.');
  }
  if (args.breakdown && !BREAKDOWNS.includes(args.breakdown)) throw badRequest(`breakdown must be one of ${BREAKDOWNS.join(', ')}.`);
  const settled = await gsc.settled(args.siteUrl, searchType, log);
  const window = resolveWindow(args, settled, now?.());
  const comparison = resolveComparison(window, args, settled, now?.());
  const userFilters = buildFilters({ ...args, branded: undefined });
  const warnings = [...window.warnings, ...comparison.warnings];

  let source = args.siteUrl; let filters = userFilters; let pageFilter = null;
  let cur = await readSplit(gsc, source, window, searchType, filters, log, 'current');
  let fallbackNote = null;
  if (!cur.hasRows && (cur.total?.impressions ?? 0) > 0 && args.useDomainFallback !== false) {
    // URL-prefix and subdomain properties are not eligible; a covering domain property is, filtered to these pages.
    for (const cand of await coveringDomains(gsc, args.siteUrl)) {
      const pf = { dimension: 'page', operator: 'includingRegex', expression: cand.pageFilter };
      const viaFilters = [...userFilters, pf];
      const via = await readSplit(gsc, cand.siteUrl, window, searchType, viaFilters, log, `current (via ${cand.siteUrl})`);
      if (!via.hasRows) continue;
      source = cand.siteUrl; filters = viaFilters; cur = via; pageFilter = pf;
      fallbackNote = `${args.siteUrl} has no branded classification (Google classifies only top-level properties), so the split is read from ${cand.siteUrl} filtered to pages under ${args.siteUrl}. Totals here are by page, so they can differ slightly from the property's own totals.`;
      warnings.push({ code: 'BRANDED_VIA_DOMAIN_PROPERTY', message: fallbackNote });
      break;
    }
  }
  if (window.startDate < BRANDED_DATA_START) warnings.push({ code: 'BRANDED_DATA_START', message: `Branded classification starts ${BRANDED_DATA_START}. Days before it have no classification, so they count as unclassified.` });
  if (comparison.startDate < BRANDED_DATA_START) warnings.push({ code: 'BRANDED_COMPARISON_BEFORE_DATA', message: `The comparison window starts before ${BRANDED_DATA_START}, when branded classification begins, so its split is incomplete.` });

  if (!cur.hasRows) {
    return envelope('get_branded_split', {
      status: 'empty', siteUrl: args.siteUrl, searchType, ...settledFields(settled), ...windowFields(window), total: cur.total, requests: log, warnings,
      emptyBecause: (cur.total?.impressions ?? 0) > 0
        ? 'Google returned no branded classification for this property. Google classifies only top-level properties with enough query volume, and no covering domain property with classification was found.'
        : 'No impressions in this window for this search type and filters.',
      nextStep: 'Try the sc-domain property that covers this site, or a window after 2026-02-21.',
    });
  }
  const prev = await readSplit(gsc, source, comparison, searchType, filters, log, 'comparison');
  for (const [label, x] of [['current', cur], ['comparison', prev]]) {
    if (x.totalUnavailable) warnings.push({ code: 'TOTALS_UNAVAILABLE', message: `The ${label} total could not be read (${x.totalUnavailable}), so its shares are null.` });
  }
  const change = (c, p) => ({ clicksPct: pctChange(c.clicks, p.clicks), impressionsPct: pctChange(c.impressions, p.impressions),
    clickSharePoints: c.clickShare != null && p.clickShare != null ? round(100 * (c.clickShare - p.clickShare), 2) : null, positionDelta: posDelta(c, p) });
  const changes = prev.hasRows ? { basis: window.days === comparison.days ? 'totals' : 'totals (unequal windows)', branded: change(cur.split.branded, prev.split.branded), nonBranded: change(cur.split.nonBranded, prev.split.nonBranded),
    positionNote: 'positionDelta is current minus comparison, so a positive value is worse.' } : null;
  if (cur.unclassified && cur.total && cur.unclassified.clicks > 0.02 * cur.total.clicks) {
    warnings.push({ code: 'UNCLASSIFIED_TRAFFIC', message: `${round(100 * cur.unclassified.clicks / cur.total.clicks, 1)}% of clicks have no branded classification in this window.` });
  }
  const breakdown = args.breakdown ? await readBreakdown(gsc, source, window, searchType, filters, args.breakdown, args.limit ?? 25, args.scanBudget ?? 25000, log) : null;
  if (breakdown && breakdown.stopReason === 'scan_budget') warnings.push({ code: 'BREAKDOWN_TRUNCATED', message: `The breakdown stopped at the scan budget (${breakdown.fetchedRows} rows); later rows were not read.` });
  return envelope('get_branded_split', {
    siteUrl: args.siteUrl, searchType, source: { siteUrl: source, pageFilter: pageFilter?.expression ?? null, aggregationType: cur.aggregationType },
    ...settledFields(settled), ...windowFields(window), ...comparisonFields(comparison),
    split: cur.split, unclassified: cur.unclassified, total: cur.total,
    comparisonSplit: prev.hasRows ? prev.split : null, changes,
    ...(breakdown ? { breakdown } : {}),
    notes: ['Branded classification is Google\'s AI-assisted labeling (brand name in any language, typos, and unique product names), not a keyword list. Google says some queries may be misclassified.',
      `Classification data starts ${BRANDED_DATA_START}. Only top-level properties with enough volume are classified.`],
    warnings, requests: log,
  });
}
