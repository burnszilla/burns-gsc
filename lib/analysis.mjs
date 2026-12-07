// Pure analysis functions. No I/O; every input is normalized rows or a daily series.
import { aggregate, ctrPercent, pctChange, delta, posDelta, round } from './metrics.mjs';

const keyOf = (r, dims) => dims.map((d) => r[d]).join('\u0001');

/**
 * Compare two periods of rows keyed by `dims`. A key missing from one side is reported as
 * "not observed" in that period's fetched rows, never as zero or lost, unless the caller
 * passes complete=true for that side (it never does for query rows).
 */
export function rankingChanges(cur, prev, { dims, minImpressions = 10, positionThreshold = 1 } = {}) {
  const P = new Map(prev.map((r) => [keyOf(r, dims), r]));
  const C = new Map(cur.map((r) => [keyOf(r, dims), r]));
  const improved = []; const declined = []; const onlyCurrent = []; const onlyComparison = [];
  for (const [k, c] of C) {
    const p = P.get(k);
    if (!p) { if (c.impressions >= minImpressions) onlyCurrent.push({ ...pick(c, dims), current: metrics(c), comparison: null }); continue; }
    if (c.impressions < minImpressions && p.impressions < minImpressions) continue;
    const pd = posDelta(c, p);
    const row = { ...pick(c, dims), current: metrics(c), comparison: metrics(p), positionDelta: pd, clicksDelta: c.clicks - p.clicks, impressionsDelta: c.impressions - p.impressions };
    if (pd !== null && pd <= -positionThreshold) improved.push(row);
    else if (pd !== null && pd >= positionThreshold) declined.push(row);
  }
  for (const [k, p] of P) if (!C.has(k) && p.impressions >= minImpressions) onlyComparison.push({ ...pick(p, dims), current: null, comparison: metrics(p) });
  improved.sort((a, b) => b.clicksDelta - a.clicksDelta || a.positionDelta - b.positionDelta);
  declined.sort((a, b) => a.clicksDelta - b.clicksDelta || b.positionDelta - a.positionDelta);
  onlyCurrent.sort((a, b) => b.current.clicks - a.current.clicks || b.current.impressions - a.current.impressions);
  onlyComparison.sort((a, b) => b.comparison.clicks - a.comparison.clicks || b.comparison.impressions - a.comparison.impressions);
  return { improved, declined, onlyCurrent, onlyComparison };
}

function pick(r, dims) { const o = {}; for (const d of dims) o[d] = r[d]; return o; }
function metrics(r) { return { clicks: r.clicks, impressions: r.impressions, ctrPercent: r.ctrPercent ?? round(ctrPercent(r.clicks, r.impressions), 4), position: r.position }; }

/**
 * Decay: keys losing clicks versus a baseline, normalized per day when windows differ.
 * Severity: severe = loss over 50% and at least 5 clicks; moderate = over 25%; mild = over 10%.
 * Keys absent from current fetched rows are listed separately as unobserved, not as 100% loss.
 */
export function decay(cur, prev, { dims, curDays, prevDays, minBaselineClicks = 5, minImpressions = 100 } = {}) {
  const C = new Map(cur.map((r) => [keyOf(r, dims), r]));
  const scale = curDays / prevDays;
  const rows = []; const unobserved = []; let belowClickFloor = 0;
  for (const p of prev) {
    if (p.clicks < minBaselineClicks) { belowClickFloor++; continue; }
    if (p.impressions < minImpressions) continue;
    const c = C.get(keyOf(p, dims));
    if (!c) { unobserved.push({ ...pick(p, dims), comparison: metrics(p) }); continue; }
    const expected = p.clicks * scale;
    const lost = expected - c.clicks;
    const lossPct = expected > 0 ? (100 * lost) / expected : null;
    if (!(lossPct > 10)) continue;
    const severity = lossPct > 50 && lost >= 5 ? 'severe' : lossPct > 25 ? 'moderate' : 'mild';
    const posD = posDelta(c, p);
    const imprPct = pctChange(c.impressions / curDays, p.impressions / prevDays);
    const ctrRel = pctChange(c.ctrPercent ?? 0, p.ctrPercent ?? 0);
    let pattern = 'mixed';
    // A large impressions drop wins: when demand collapses, the remaining impressions come from
    // different queries, which moves the average position without a ranking loss.
    if (imprPct !== null && imprPct <= -50) pattern = 'demand_drop';
    else if (posD !== null && posD >= 1) pattern = 'ranking_loss';
    else if (imprPct !== null && imprPct <= -25) pattern = 'demand_drop';
    else if (ctrRel !== null && ctrRel <= -20) pattern = 'ctr_loss';
    // Two-period Poisson check: Var(cur - scale*prev) = cur + scale^2 * prev.
    const lowConfidence = lost < 2 * Math.sqrt(c.clicks + scale * scale * p.clicks);
    rows.push({ ...pick(p, dims), severity, pattern, lowConfidence, clicksLost: round(lost, 1), lossPct: round(lossPct, 1), expectedClicks: round(expected, 1), positionDelta: posD, impressionsPerDayPct: imprPct, ctrRelativePct: ctrRel, current: metrics(c), comparison: metrics(p) });
  }
  rows.sort((a, b) => b.clicksLost - a.clicksLost);
  unobserved.sort((a, b) => b.comparison.clicks - a.comparison.clicks);
  return { rows, unobserved, belowClickFloor, windowNormalization: curDays === prevDays ? 'none' : `per_day (scale ${round(scale, 4)})` };
}

/**
 * Cannibalization candidates from query x page rows. Pages per query with at least minShare of
 * the query's impressions; normalized entropy of the impression split (0 = one page, 1 = even).
 * A candidate is a lead to investigate, not proof the pages compete.
 */
export function cannibalization(rows, { minImpressions = 10, minShare = 0.1, minPages = 2 } = {}) {
  const byQ = new Map();
  for (const r of rows) {
    if (!byQ.has(r.query)) byQ.set(r.query, []);
    byQ.get(r.query).push(r);
  }
  const out = [];
  for (const [query, pages] of byQ) {
    const impr = pages.reduce((s, p) => s + p.impressions, 0);
    if (impr < minImpressions) continue;
    const sig = pages.filter((p) => p.impressions / impr >= minShare);
    if (sig.length < minPages) continue;
    const sigImpr = sig.reduce((s, p) => s + p.impressions, 0);
    const H = -sig.reduce((s, p) => { const q = p.impressions / sigImpr; return s + q * Math.log(q); }, 0);
    const entropy = sig.length > 1 ? H / Math.log(sig.length) : 0;
    const agg = aggregate(pages);
    // Several pages near position 1 on one query is the sitelinks pattern, not competition.
    const likelySitelinks = sig.filter((p) => Number.isFinite(p.position) && p.position <= 1.5).length >= 2;
    out.push({
      query, pageCount: sig.length, entropy: round(entropy, 3), impressionsAcrossPages: impr, clicksAcrossPages: agg.clicks, likelySitelinks,
      pages: sig.sort((a, b) => b.impressions - a.impressions).map((p) => ({ page: p.page, impressionShare: round(p.impressions / impr, 4), clicks: p.clicks, impressions: p.impressions, position: p.position, ctrPercent: p.ctrPercent })),
    });
  }
  out.sort((a, b) => (a.likelySitelinks - b.likelySitelinks) || b.impressionsAcrossPages * b.entropy - a.impressionsAcrossPages * a.entropy);
  return out;
}

function mean(a, i, j) { let s = 0; for (let k = i; k < j; k++) s += a[k]; return s / (j - i); }
function median(a) { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }
function sseMean(a, i, j) { const m = mean(a, i, j); let s = 0; for (let k = i; k < j; k++) s += (a[k] - m) ** 2; return s; }
function fitLine(a, i, j) {
  const n = j - i; const xm = (n - 1) / 2; const ym = mean(a, i, j);
  let sxy = 0; let sxx = 0;
  for (let k = 0; k < n; k++) { sxy += (k - xm) * (a[i + k] - ym); sxx += (k - xm) ** 2; }
  const b = sxx ? sxy / sxx : 0;
  return { at: (x) => ym + b * (x - i - xm), slope: b };
}
function sseLine(a, i, j) {
  const L = fitLine(a, i, j); let s = 0;
  for (let k = i; k < j; k++) s += (a[k] - L.at(k)) ** 2;
  return s;
}

/**
 * Change points by binary segmentation. Noise is a robust estimate of day-to-day noise
 * (MAD of first differences / sqrt 2), floored at 1 so near-smooth series cannot produce
 * unbounded scores. A split is kept only when (a) the shift exceeds `threshold` standard
 * errors, (b) it moves the level by at least minRelChange, and (c) the series actually jumps
 * at the break: lines fitted on each side must differ at the break by at least jumpShare of
 * the mean shift (a steady ramp has almost no jump, so it is not reported as a step).
 * Among passing cuts, the one with the largest jump is kept, so a step on top of a trend is
 * dated correctly. Reported means and scores are recomputed from the final adjacent segments.
 */
export function changePoints(values, { minSegment = 14, threshold = 5, minRelChange = 0.1, jumpShare = 0.25 } = {}) {
  const n = values.length;
  if (n < 2 * minSegment) return { points: [], noise: null, reason: 'too_short' };
  if (values.every((v) => v === values[0])) return { points: [], noise: 0, reason: 'constant' };
  const diffs = []; for (let i = 1; i < n; i++) diffs.push(values[i] - values[i - 1]);
  const md = median(diffs);
  const noise = (1.4826 * median(diffs.map((d) => Math.abs(d - md)))) / Math.SQRT2;
  const sd = Math.max(noise, 1);
  const cuts = [];
  const split = (i, j) => {
    if (j - i < 2 * minSegment) return;
    // Among cuts that pass the score, level and jump checks, keep the one with the largest
    // jump between the two fitted lines: that dates the break, even on top of a trend.
    let best = null;
    for (let k = i + minSegment; k <= j - minSegment; k++) {
      const a = mean(values, i, k); const b = mean(values, k, j);
      const t = Math.abs(b - a) / (sd * Math.sqrt(1 / (k - i) + 1 / (j - k)));
      if (t < threshold) continue;
      const rel = a !== 0 ? Math.abs(b - a) / Math.abs(a) : Infinity;
      if (rel < minRelChange) continue;
      const jump = Math.abs(fitLine(values, k, j).at(k) - fitLine(values, i, k).at(k - 1));
      if (jump < jumpShare * Math.abs(b - a)) continue;
      if (!best || jump > best.jump) best = { k, jump };
    }
    if (best) {
      cuts.push(best.k);
      split(i, best.k); split(best.k, j);
    }
  };
  split(0, n);
  cuts.sort((a, b) => a - b);
  const bounds = [0, ...cuts, n];
  const points = cuts.map((k, idx) => {
    const i = bounds[idx]; const j = bounds[idx + 2];
    const a = mean(values, i, k); const b = mean(values, k, j);
    const t = Math.abs(b - a) / (sd * Math.sqrt(1 / (k - i) + 1 / (j - k)));
    return { index: k, segmentBefore: [i, k - 1], segmentAfter: [k, j - 1], beforeMean: round(a, 2), afterMean: round(b, 2), relChangePct: a ? round((100 * (b - a)) / a, 1) : null, score: round(t, 2) };
  });
  const trend = sseLine(values, 0, n) < 0.5 * sseMean(values, 0, n);
  return { points, noise: round(noise, 3), trendDominant: trend, reason: points.length ? 'change_points_found' : (trend ? 'trend' : 'no_break_above_threshold') };
}

/**
 * Robust CTR for one position bucket: impression-weighted, but no row weighs more than `cap` times
 * the impressions of all other rows in the bucket, so one anomalous high-impression row (for
 * example automated impressions with no clicks) cannot set the curve. A one-row bucket uses that row.
 */
function robustBucketCtr(rows, cap = 0.25) {
  if (rows.length === 1) return rows[0].impressions ? { ctr: (100 * rows[0].clicks) / rows[0].impressions, weight: rows[0].impressions } : null;
  const total = rows.reduce((s, r) => s + r.impressions, 0);
  let w = 0; let wc = 0;
  for (const r of rows) {
    const wi = Math.min(r.impressions, cap * (total - r.impressions));
    if (wi <= 0) continue;
    w += wi; wc += wi * ((100 * r.clicks) / r.impressions);
  }
  return w ? { ctr: wc / w, weight: w } : null;
}

/** Pool-adjacent-violators: make CTR non-increasing by position, weighted by impressions. */
function monotoneDecreasing(points) {
  const blocks = [];
  for (const p of points) {
    blocks.push({ positions: [p.position], w: p.impressions, v: p.ctr });
    while (blocks.length > 1 && blocks.at(-2).v < blocks.at(-1).v) {
      const b = blocks.pop(); const a = blocks.pop();
      blocks.push({ positions: [...a.positions, ...b.positions], w: a.w + b.w, v: (a.v * a.w + b.v * b.w) / (a.w + b.w) });
    }
  }
  const out = new Map();
  for (const b of blocks) for (const pos of b.positions) out.set(pos, b.v);
  return out;
}

/**
 * Opportunity scoring from the property's own CTR curve, by rounded position 1 to max(20, maxPosition). Each bucket's
 * CTR is robust to single dominant rows and the curve is forced to fall with position. Buckets
 * under minBucketImpressions have no CTR, and no external benchmark is assumed.
 * estimatedClickUpside is the upper bound (own-curve CTR at targetPosition). adjustedClickUpside
 * scales the target by the query's own CTR relative to the curve (capped at 1), so queries that
 * underperform the curve today are not assumed to stop underperforming. Rows sort by the adjusted value.
 */
export function opportunities(rows, { minPosition = 4, maxPosition = 20, targetPosition = 3, minImpressions = 10, minBucketImpressions = 100 } = {}) {
  const buckets = new Map();
  for (const r of rows) {
    if (!Number.isFinite(r.position) || r.impressions < minImpressions) continue;
    const b = Math.max(1, Math.round(r.position));
    if (b > Math.max(20, Math.ceil(maxPosition))) continue;
    if (!buckets.has(b)) buckets.set(b, []);
    buckets.get(b).push(r);
  }
  const raw = [...buckets.entries()].sort((a, b) => a[0] - b[0]).map(([position, rs]) => {
    const impressions = rs.reduce((s, r) => s + r.impressions, 0);
    const clicks = rs.reduce((s, r) => s + r.clicks, 0);
    const rb = impressions >= minBucketImpressions ? robustBucketCtr(rs) : null;
    // Pool with the capped weight, so an outlier cannot regain influence through the pooling step.
    return { position, impressions, clicks, rows: rs.length, ctr: rb?.ctr ?? null, weight: rb?.weight ?? 0 };
  });
  const smooth = monotoneDecreasing(raw.filter((p) => p.ctr !== null).map((p) => ({ ...p, impressions: p.weight })));
  const curve = raw.map((p) => ({ position: p.position, impressions: p.impressions, queries: p.rows,
    ctrPercent: round(ctrPercent(p.clicks, p.impressions), 3), robustCtrPercent: p.ctr === null ? null : round(p.ctr, 3),
    curveCtrPercent: smooth.has(p.position) ? round(smooth.get(p.position), 3) : null }));
  const ctrAt = (pos) => (smooth.has(pos) ? smooth.get(pos) : null);
  const targetCtr = ctrAt(targetPosition);
  const out = [];
  for (const r of rows) {
    if (!Number.isFinite(r.position) || r.position < minPosition || r.position > maxPosition || r.impressions < minImpressions) continue;
    const ctr = r.ctrPercent ?? 0;
    const upside = targetCtr === null ? null : Math.max(0, (r.impressions * (targetCtr - ctr)) / 100);
    // Compare with the property's own CTR at this query's position. A far lower CTR means the
    // upside is unlikely to materialize; the cause (SERP features, intent, non-US or automated
    // impressions) is not measured here.
    const ownCtr = ctrAt(Math.max(1, Math.round(r.position)));
    const ratio = ownCtr ? ctr / ownCtr : null;
    const adjusted = targetCtr === null || ratio === null ? null : Math.max(0, (r.impressions * (targetCtr * Math.min(1, ratio) - ctr)) / 100);
    out.push({ query: r.query, ...(r.page ? { page: r.page } : {}), clicks: r.clicks, impressions: r.impressions, ctrPercent: r.ctrPercent, position: r.position,
      ownCtrAtPositionPercent: ownCtr === null ? null : round(ownCtr, 3), ctrVsOwnCurve: ratio === null ? null : round(ratio, 3),
      ctrFlag: ratio !== null && ratio < 0.25 ? 'far_below_own_curve' : null,
      targetCtrPercent: targetCtr === null ? null : round(targetCtr, 3),
      estimatedClickUpside: upside === null ? null : round(upside, 1),
      adjustedClickUpside: adjusted === null ? null : round(adjusted, 1) });
  }
  out.sort((a, b) => (b.adjustedClickUpside ?? -1) - (a.adjustedClickUpside ?? -1) || (b.estimatedClickUpside ?? -1) - (a.estimatedClickUpside ?? -1) || b.impressions - a.impressions);
  return { rows: out, curve, targetCtrPercent: targetCtr === null ? null : round(targetCtr, 3), ctrSource: targetCtr === null ? 'insufficient_data' : 'own' };
}
