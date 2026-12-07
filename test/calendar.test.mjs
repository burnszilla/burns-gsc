import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureCalendar, eventsBetween, eventNear, parseCustomEvents } from '../lib/calendar.mjs';

test('default calendar is US holidays only', () => {
  delete process.env.BURNS_GSC_CALENDAR; delete process.env.BURNS_GSC_EVENTS_FILE;
  configureCalendar(null);
  assert.equal(eventNear('2026-10-12'), null);
  assert.equal(eventNear('2026-04-15'), null);
  assert.equal(eventNear('2026-11-26').type, 'thanksgiving');
});

test('BURNS_GSC_CALENDAR selects presets; none turns them off', () => {
  process.env.BURNS_GSC_CALENDAR = 'us-holidays,unknown-set'; configureCalendar(null);
  assert.equal(eventNear('2026-11-26').type, 'thanksgiving'); // unknown names are ignored
  assert.equal(eventNear('2026-04-15'), null);
  process.env.BURNS_GSC_CALENDAR = 'none'; configureCalendar(null);
  assert.equal(eventsBetween('2026-01-01', '2026-12-31').length, 0);
  delete process.env.BURNS_GSC_CALENDAR; configureCalendar(null);
});

test('custom events: yearly, one-off, and year-end wrap', () => {
  configureCalendar({ presets: [], custom: [
    { name: 'Spring sale', start: '03-10', end: '03-17' },
    { name: 'Site migration', start: '2026-05-04', end: '2026-05-10' },
    { name: 'Winter close', start: '12-28', end: '01-03' },
  ] });
  assert.equal(eventNear('2025-03-12').name, 'Spring sale');
  assert.equal(eventNear('2027-03-12').name, 'Spring sale');
  assert.equal(eventNear('2026-05-06').type, 'custom_site_migration');
  assert.equal(eventNear('2027-05-06'), null);
  const w = eventsBetween('2027-01-02', '2027-01-02');
  assert.equal(w[0].name, 'Winter close'); assert.equal(w[0].start, '2026-12-28'); assert.equal(w[0].end, '2027-01-03');
  configureCalendar(null);
});

test('BURNS_GSC_EVENTS_FILE loads from disk; bad entries are refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cal-'));
  const f = join(dir, 'events.json');
  writeFileSync(f, JSON.stringify([{ name: 'Launch', start: '2026-06-01', end: '2026-06-03' }]));
  process.env.BURNS_GSC_CALENDAR = 'none'; process.env.BURNS_GSC_EVENTS_FILE = f; configureCalendar(null);
  assert.equal(eventNear('2026-06-02').name, 'Launch');
  delete process.env.BURNS_GSC_CALENDAR; delete process.env.BURNS_GSC_EVENTS_FILE; configureCalendar(null);
  assert.throws(() => parseCustomEvents([{ name: 'x', start: '03-01', end: '2026-03-02' }]), /both be MM-DD/);
  assert.throws(() => parseCustomEvents([{ start: '03-01', end: '03-02' }]), /needs a name/);
  assert.throws(() => parseCustomEvents([{ name: 'x', start: '2026-03-05', end: '2026-03-01' }]), /end is before start/);
  assert.throws(() => parseCustomEvents({}), /JSON array/);
});
