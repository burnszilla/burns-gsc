// Date helpers. Search Console reports on Pacific time (America/Los_Angeles).
export const DATE_BASIS = 'America/Los_Angeles';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Today's calendar date in Pacific time, as YYYY-MM-DD. `now` is injectable for tests. */
export function todayPacific(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: DATE_BASIS, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = (t) => parts.find((p) => p.type === t).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** Calendar arithmetic on YYYY-MM-DD strings (UTC-based, so DST cannot shift the day). */
export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Inclusive day count between two YYYY-MM-DD dates. */
export function daysBetween(start, end) {
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`);
  return Math.round(ms / 86400000) + 1;
}

/** Every date in [start, end], oldest first. */
export function dateRange(start, end) {
  const out = [];
  for (let d = start; d <= end; d = addDays(d, 1)) out.push(d);
  return out;
}

/** The same-length window immediately before [start, end]. */
export function priorWindow(start, end) {
  const n = daysBetween(start, end);
  const prevEnd = addDays(start, -1);
  return { startDate: addDays(prevEnd, -(n - 1)), endDate: prevEnd };
}
