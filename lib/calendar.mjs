// Calendar events that move search traffic, used to flag comparisons and change points.
// Windows are deliberately wide: dates shift for weekends, and searches build before them.
//
// BURNS_GSC_CALENDAR picks the built-in sets (comma-separated, default "us-holidays"):
//   us-holidays  Thanksgiving week, Christmas to New Year
//   none         no built-in events
// BURNS_GSC_EVENTS_FILE adds your own events (launches, sales, seasonal peaks, migrations) from a JSON array:
//   [{ "name": "Spring sale", "start": "03-10", "end": "03-17" },          // every year
//    { "name": "Site migration", "start": "2026-05-04", "end": "2026-05-10" }]  // once
import { readFileSync } from 'node:fs';
import { addDays, daysBetween } from './dates.mjs';

const MD = /^\d{2}-\d{2}$/;
const YMD = /^\d{4}-\d{2}-\d{2}$/;

function thanksgiving(y) {
  const dow = new Date(Date.UTC(y, 10, 1)).getUTCDay();
  const day = ((4 - dow + 7) % 7) + 1 + 21;
  return `${y}-11-${String(day).padStart(2, '0')}`;
}

const PRESETS = {
  'us-holidays': (y) => {
    const tg = thanksgiving(y);
    return [
      { type: 'thanksgiving', name: 'Thanksgiving week', start: addDays(tg, -3), end: addDays(tg, 4) },
      { type: 'year_end_holidays', name: 'Christmas to New Year', start: `${y}-12-23`, end: `${y + 1}-01-01` },
    ];
  },
};

/** Validate custom events. Throws with the first problem found. */
export function parseCustomEvents(list) {
  if (!Array.isArray(list)) throw new Error('Custom events must be a JSON array.');
  return list.map((e, i) => {
    const at = `event ${i + 1}${e?.name ? ` (${e.name})` : ''}`;
    if (!e || typeof e.name !== 'string' || !e.name.trim()) throw new Error(`${at}: needs a name.`);
    const yearly = MD.test(e.start) && MD.test(e.end);
    const once = YMD.test(e.start) && YMD.test(e.end);
    if (!yearly && !once) throw new Error(`${at}: start and end must both be MM-DD (every year) or both YYYY-MM-DD (once).`);
    if (once && e.end < e.start) throw new Error(`${at}: end is before start.`);
    const type = `custom_${String(e.type || e.name).toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '')}`;
    return { type, name: e.name.trim(), start: e.start, end: e.end, yearly };
  });
}

let config = null;

/** Set the calendar explicitly (tests, embedders). Pass null to go back to reading the environment. */
export function configureCalendar(c) {
  config = c ? { presets: c.presets ?? ['us-holidays'], custom: parseCustomEvents(c.custom ?? []) } : null;
}

function current() {
  if (config) return config;
  const names = (process.env.BURNS_GSC_CALENDAR || 'us-holidays').split(',').map((s) => s.trim()).filter(Boolean);
  const presets = names.includes('none') ? [] : names.filter((n) => PRESETS[n]);
  let custom = [];
  if (process.env.BURNS_GSC_EVENTS_FILE) {
    try { custom = parseCustomEvents(JSON.parse(readFileSync(process.env.BURNS_GSC_EVENTS_FILE, 'utf8'))); }
    catch (e) { process.stderr.write(`burns-gsc: ignoring BURNS_GSC_EVENTS_FILE: ${e.message}\n`); }
  }
  config = { presets, custom };
  return config;
}

function eventsForYear(y) {
  const { presets, custom } = current();
  const out = presets.flatMap((p) => PRESETS[p](y));
  for (const e of custom) {
    if (!e.yearly) { if (Number(e.start.slice(0, 4)) === y) out.push({ type: e.type, name: e.name, start: e.start, end: e.end }); continue; }
    // A yearly window that wraps the year end (12-28 to 01-03) ends in the next year.
    const end = e.end >= e.start ? `${y}-${e.end}` : `${y + 1}-${e.end}`;
    out.push({ type: e.type, name: e.name, start: `${y}-${e.start}`, end });
  }
  return out;
}

/** Events overlapping [start, end], inclusive, as YYYY-MM-DD strings. */
export function eventsBetween(start, end) {
  const out = [];
  for (let y = Number(start.slice(0, 4)) - 1; y <= Number(end.slice(0, 4)); y++) {
    for (const e of eventsForYear(y)) if (e.start <= end && e.end >= start) out.push(e);
  }
  return out;
}

/** The event within `pad` days of a date, if any. */
export function eventNear(date, pad = 7) {
  return eventsBetween(addDays(date, -pad), addDays(date, pad))[0] ?? null;
}

/** Days of [e.start, e.end] that fall inside [w.startDate, w.endDate]. */
function overlapDays(e, w) {
  const s = e.start > w.startDate ? e.start : w.startDate;
  const t = e.end < w.endDate ? e.end : w.endDate;
  return s <= t ? daysBetween(s, t) : 0;
}

/**
 * Warnings for a comparison whose two windows contain different calendar events. An event that covers
 * about the same number of days in both windows (a year-over-year comparison) is like for like and is
 * not flagged. An event of one type that fills much of one window but only touches the other is flagged.
 */
export function comparisonEventWarnings(window, comparison) {
  const a = eventsBetween(window.startDate, window.endDate);
  const b = eventsBetween(comparison.startDate, comparison.endDate);
  const out = [];
  const days = (list, w, type) => list.filter((e) => e.type === type).reduce((n, e) => n + overlapDays(e, w), 0);
  for (const [list, other, w, ow, label, otherLabel] of [[a, b, window, comparison, 'current', 'comparison'], [b, a, comparison, window, 'comparison', 'current']]) {
    const seen = new Set();
    for (const e of list) {
      if (seen.has(e.type)) continue;
      seen.add(e.type);
      const mine = days(list, w, e.type);
      const theirs = days(other, ow, e.type);
      if (theirs === 0) {
        out.push({ code: 'CALENDAR_EVENT_IN_WINDOW', message: `The ${label} window overlaps the ${e.name} (about ${e.start} to ${e.end}) and the other window does not. Changes may reflect the calendar, not performance; compare the same weeks a year earlier or exclude those days.` });
      } else if (mine >= 2 * theirs && mine - theirs >= 2) {
        out.push({ code: 'CALENDAR_EVENT_IN_WINDOW', message: `The ${e.name} (about ${e.start} to ${e.end}) covers ${mine} days of the ${label} window but only ${theirs} of the ${otherLabel} window. Changes may reflect the calendar, not performance; compare the same weeks a year earlier or exclude those days.` });
      }
    }
  }
  return out;
}
