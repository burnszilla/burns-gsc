// AI search performance: clicks and impressions from AI Overviews, AI Mode and other generative AI
// features (Search Console API scope "generativeAi", added December 9, 2026), set against the
// overall numbers for the same window, type, filters and aggregation.
import {
  resolveWindow, resolveComparison, comparisonFields, buildFilters, filterGroup, chooseAggregation, baseBody, readTotals,
  envelope, settledFields, windowFields, badRequest, aiScopeWarnings, AI_SCOPE_NOTE, AI_DATA_START,
} from './contract.mjs';
import { normalizeRow, share, pctChange, delta, round } from './metrics.mjs';
import { GscError, AI_SCOPE_TYPES, AI_SCOPE_BLOCKED_DIMENSIONS } from './gsc.mjs';

export const AI_BREAKDOWNS = ['none', 'page', 'country', 'device', 'date'];

function throwIfUnavailable(t) {
  if (!t.unavailable) return;
  if (t.error instanceof GscError) throw t.error;
  throw new GscError(t.reason || 'upstream_error', t.message, { reason: 'totals_unavailable', why: 'The totals read failed.', nextStep: 'Retry, or check siteUrl with list_sites.' });
}

/** AI vs overall for one pair of totals. nonAi is derived: overall includes the AI numbers. */
function split(ai, overall) {
  const nonAiClicks = overall.clicks - ai.clicks;
  const nonAiImpr = overall.impressions - ai.impressions;
  return {
    ai: { clicks: ai.clicks, impressions: ai.impressions, ctrPercent: ai.ctrPercent },
    overall: { clicks: overall.clicks, impressions: overall.impressions, ctrPercent: overall.ctrPercent, position: overall.position },
    nonAi: (nonAiClicks >= 0 && nonAiImpr >= 0)
      ? { clicks: nonAiClicks, impressions: nonAiImpr, ctrPercent: nonAiImpr > 0 ? round((100 * nonAiClicks) / nonAiImpr, 4) : null, derived: true }
      : null,
    aiShare: { clicks: share(ai.clicks, overall.clicks), impressions: share(ai.impressions, overall.impressions) },
  };
}

async function rows(gsc, siteUrl, win, searchType, dim, filters, aggregationType, scope, limit, log, purpose) {
  const body = baseBody(win, searchType, { dimensions: [dim], aggregationType, scope });
  if (filters.length) body.dimensionFilterGroups = [filterGroup(filters)];
  const f = await gsc.fetchRows(siteUrl, body, { scanBudget: limit, log, purpose });
  return { ...f, norm: f.rows.map((r) => normalizeRow(r, [dim])) };
}

export async function getAiPerformance(gsc, args, { now } = {}) {
  const searchType = args.searchType || 'web';
  if (!AI_SCOPE_TYPES.has(searchType)) throw badRequest(`Generative AI data is not available for searchType ${searchType}. This is a Google rule.`, 'Use web, webMultimodal, or discover.');
  const breakdown = args.breakdown || 'page';
  if (!AI_BREAKDOWNS.includes(breakdown)) throw badRequest(`breakdown must be one of ${AI_BREAKDOWNS.join(', ')}.`);
  const filters = buildFilters(args);
  const blocked = filters.find((f) => AI_SCOPE_BLOCKED_DIMENSIONS.includes(f.dimension));
  if (blocked) throw badRequest(`Generative AI data cannot be filtered by ${blocked.dimension}. This is a Google rule.`, 'Filter by page, country, or device.');

  const log = [];
  const settled = await gsc.settled(args.siteUrl, searchType, log);
  // Default window: the last 28 settled days. AI data starts May 18, 2026.
  let window = resolveWindow(args, settled, now?.());
  // Google measures generative AI from May 18, 2026. A window that starts earlier would divide AI
  // clicks from part of the window by overall clicks from all of it, so the shares would be too low.
  // Start the window on the first measured day instead, and say so.
  const clamped = window.startDate < AI_DATA_START && window.endDate >= AI_DATA_START
    ? { requestedStartDate: window.startDate, startDate: AI_DATA_START } : null;
  if (clamped) {
    const { endSource } = window;
    window = { ...resolveWindow({ startDate: AI_DATA_START, endDate: window.endDate }, settled, now?.()), endSource };
  }
  const comparison = resolveComparison(window, args, settled, now?.());
  const aggregationType = chooseAggregation([], filters, searchType);

  const read = (win, scope, purpose) => readTotals(gsc, args.siteUrl, win, searchType, { filters, aggregationType, log, purpose, scope });
  const aiNow = await read(window, 'generativeAi', 'AI totals');
  throwIfUnavailable(aiNow);
  const allNow = await read(window, 'overall', 'overall totals');
  throwIfUnavailable(allNow);
  const aiPrev = await read(comparison, 'generativeAi', 'AI comparison totals');
  const allPrev = await read(comparison, 'overall', 'overall comparison totals');

  const warnings = [...window.warnings, ...comparison.warnings, ...aiScopeWarnings(window), ...aiScopeWarnings(comparison, 'comparison window')];
  if (clamped) {
    warnings.unshift({ code: 'AI_WINDOW_CLAMPED', message: `The window was asked to start ${clamped.requestedStartDate}, but Google measures generative AI data from ${AI_DATA_START}. It starts ${AI_DATA_START} here so AI and overall numbers cover the same days.` });
  }
  const current = split(aiNow, allNow);
  if (aiNow.clicks > allNow.clicks || aiNow.impressions > allNow.impressions) {
    warnings.push({ code: 'AI_EXCEEDS_OVERALL', message: 'AI numbers are higher than the overall numbers for the same read, so the shares and the non-AI split are not reliable here.' });
    current.nonAi = null;
  }
  const prior = (aiPrev.unavailable || allPrev.unavailable) ? null : split(aiPrev, allPrev);
  const sameLength = window.days === comparison.days;
  const cS = sameLength ? 1 : 1 / window.days; const pS = sameLength ? 1 : 1 / comparison.days;
  const comparisonStartsBeforeData = comparison.startDate < AI_DATA_START;
  const changes = prior ? {
    basis: sameLength ? 'totals' : 'per_day',
    aiClicksPct: comparisonStartsBeforeData ? null : pctChange(aiNow.clicks * cS, aiPrev.clicks * pS),
    aiImpressionsPct: comparisonStartsBeforeData ? null : pctChange(aiNow.impressions * cS, aiPrev.impressions * pS),
    overallClicksPct: pctChange(allNow.clicks * cS, allPrev.clicks * pS),
    aiClicksSharePoints: comparisonStartsBeforeData || current.aiShare.clicks == null || prior.aiShare.clicks == null ? null : round(100 * (current.aiShare.clicks - prior.aiShare.clicks), 2),
    aiCtrPoints: comparisonStartsBeforeData ? null : delta(aiNow.ctrPercent, aiPrev.ctrPercent),
    ...(comparisonStartsBeforeData ? { note: `The comparison window starts before ${AI_DATA_START}, so AI changes are not reported.` } : {}),
  } : null;

  let breakdownOut = null;
  if (breakdown !== 'none') {
    const limit = Math.min(args.limit ?? (breakdown === 'date' ? 1000 : 50), 25000);
    // Page rows use byPage on both sides; other groupings use the totals aggregation.
    const agg = chooseAggregation([breakdown], filters, searchType);
    const scan = breakdown === 'date' ? 1000 : Math.min(Math.max(limit * 4, 1000), 25000);
    const aiRows = await rows(gsc, args.siteUrl, window, searchType, breakdown, filters, agg, 'generativeAi', scan, log, `AI rows by ${breakdown}`);
    const allRows = await rows(gsc, args.siteUrl, window, searchType, breakdown, filters, agg, 'overall', scan, log, `overall rows by ${breakdown}`);
    const overallBy = new Map(allRows.norm.map((r) => [r[breakdown], r]));
    let joined = aiRows.norm.filter((r) => r.impressions > 0).map((r) => {
      const o = overallBy.get(r[breakdown]);
      return {
        [breakdown]: r[breakdown],
        aiClicks: r.clicks, aiImpressions: r.impressions, aiCtrPercent: r.ctrPercent,
        overallClicks: o ? o.clicks : null, overallImpressions: o ? o.impressions : null, overallCtrPercent: o ? o.ctrPercent : null,
        overallPosition: o ? o.position : null,
        aiClicksShare: o ? share(r.clicks, o.clicks) : null, aiImpressionsShare: o ? share(r.impressions, o.impressions) : null,
      };
    });
    if (breakdown === 'date') {
      // A day with overall traffic but no AI row had no AI impressions. Report it as zero so a
      // chart of the days does not skip it. Days before the AI data start are left out.
      const seen = new Set(joined.map((r) => r.date));
      for (const o of allRows.norm) {
        if (seen.has(o.date) || o.date < AI_DATA_START) continue;
        joined.push({
          date: o.date, aiClicks: 0, aiImpressions: 0, aiCtrPercent: null,
          overallClicks: o.clicks, overallImpressions: o.impressions, overallCtrPercent: o.ctrPercent, overallPosition: o.position,
          aiClicksShare: share(0, o.clicks), aiImpressionsShare: share(0, o.impressions), noAiRow: true,
        });
      }
      joined.sort((a, b) => (a.date < b.date ? -1 : 1));
    }
    else joined.sort((a, b) => b.aiClicks - a.aiClicks || b.aiImpressions - a.aiImpressions);
    const truncated = aiRows.stopReason === 'scan_budget';
    const unmatched = joined.filter((r) => r.overallClicks === null).length;
    const zeroDays = joined.filter((r) => r.noAiRow).length;
    joined = breakdown === 'date' ? joined : joined.slice(0, limit);
    breakdownOut = {
      dimension: breakdown, aggregationType: agg, rows: joined, rowsReturned: joined.length,
      sortedBy: breakdown === 'date' ? 'date' : 'aiClicks', sortOrder: breakdown === 'date' ? 'asc' : 'desc',
      note: 'Rows are this property\'s AI clicks and impressions, joined to the overall numbers for the same key. aiClicksShare is AI clicks over overall clicks for that key (0-1).',
      ...(zeroDays ? { zeroAiDays: zeroDays, zeroAiDaysNote: 'Days with overall traffic but no generative AI impressions are listed with aiClicks 0 and noAiRow true.' } : {}),
      ...(unmatched ? { unmatchedRows: unmatched, unmatchedNote: 'Some AI rows had no overall row in the fetched overall rows (past the scan budget), so their shares are null.' } : {}),
    };
    if (truncated) warnings.push({ code: 'SCAN_BUDGET', message: `AI rows by ${breakdown} stopped at the scan budget; more rows may exist.` });
  }

  const hasData = aiNow.impressions > 0;
  return envelope('get_ai_performance', {
    status: hasData ? 'ok' : 'empty',
    siteUrl: args.siteUrl, searchType, scope: 'generativeAi', scopeNote: AI_SCOPE_NOTE, aiDataStart: AI_DATA_START,
    ...settledFields(settled), ...windowFields(window), ...(clamped ? { requestedStartDate: clamped.requestedStartDate } : {}), ...comparisonFields(comparison),
    filters, aggregationType,
    current,
    comparisonPeriod: prior,
    ...(prior ? {} : { comparisonUnavailable: (aiPrev.message || allPrev.message || 'Comparison totals could not be read.') }),
    changes,
    breakdown: breakdownOut,
    methodLimits: [
      'Google reports no position, query, search appearance or branded split for generative AI data.',
      'nonAi is overall minus AI, derived here; Google does not report it directly.',
      'Clicks and impressions are counted the way the Search Console generative AI report counts them. They are not citations or mentions inside AI answers.',
    ],
    ...(hasData ? {} : {
      emptyBecause: allNow.impressions > 0
        ? 'The property has impressions in this window, but none from generative AI features.'
        : 'No impressions were recorded for this property, window, search type and filters.',
      nextStep: `Widen the window (AI data starts ${AI_DATA_START}), or check siteUrl and searchType.`,
    }),
    warnings, requests: log,
  });
}
