// Metric formulas. CTR is a percentage (0-100). Position is impression-weighted.
// Weighted aggregates are valid only across compatible, non-overlapping rows
// (for example, all query rows of one byProperty read). Page-row positions cannot
// reconstruct property position, which Search Console computes from the topmost result.

export function round(x, digits = 2) {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  const f = 10 ** digits;
  return Math.round(x * f) / f;
}

/** 100 * clicks / impressions, or null when impressions is 0. */
export function ctrPercent(clicks, impressions) {
  return impressions > 0 ? (100 * clicks) / impressions : null;
}

/** Aggregate API rows: sum clicks/impressions, impression-weighted position. */
export function aggregate(rows) {
  let clicks = 0; let impressions = 0; let posWeighted = 0; let posImpr = 0;
  for (const r of rows) {
    clicks += r.clicks || 0;
    impressions += r.impressions || 0;
    const p = Number.isFinite(r.positionRaw) ? r.positionRaw : r.position;
    if (Number.isFinite(p) && r.impressions > 0) {
      posWeighted += p * r.impressions;
      posImpr += r.impressions;
    }
  }
  const out = {
    clicks,
    impressions,
    ctrPercent: round(ctrPercent(clicks, impressions), 4),
    position: posImpr > 0 ? round(posWeighted / posImpr, 2) : null,
  };
  Object.defineProperty(out, 'positionRaw', { value: posImpr > 0 ? posWeighted / posImpr : null, enumerable: false });
  return out;
}

/** Normalize one API row to the contract shape. */
export function normalizeRow(row, dimensions) {
  const out = {};
  (dimensions || []).forEach((d, i) => { out[d] = row.keys?.[i] ?? null; });
  out.clicks = row.clicks ?? 0;
  out.impressions = row.impressions ?? 0;
  out.ctrPercent = round(ctrPercent(out.clicks, out.impressions), 4);
  // The API reports position 0 on rows with no impressions; position is undefined there.
  const raw = Number.isFinite(row.position) && out.impressions > 0 ? row.position : null;
  out.position = raw === null ? null : round(raw, 2);
  Object.defineProperty(out, 'positionRaw', { value: raw, enumerable: false });
  return out;
}

/** Share a/b as a 0-1 fraction, or null when b is 0 or missing. */
export function share(a, b) {
  return b > 0 && Number.isFinite(a) ? round(a / b, 4) : null;
}

/** Percent change (0-100 scale), null when the base is 0. */
export function pctChange(now, before) {
  return before > 0 ? round((100 * (now - before)) / before, 2) : null;
}

/** Unrounded position when available, so deltas are not computed from rounded values. */
export const posOf = (r) => (r && Number.isFinite(r.positionRaw) ? r.positionRaw : r?.position ?? null);

/** Position change (current minus comparison) from unrounded positions, rounded to 2 decimals. */
export function posDelta(cur, prev) {
  const a = posOf(cur); const b = posOf(prev);
  return Number.isFinite(a) && Number.isFinite(b) ? round(a - b, 2) : null;
}

export function delta(now, before) {
  return Number.isFinite(now) && Number.isFinite(before) ? round(now - before, 4) : null;
}
