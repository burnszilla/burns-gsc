#!/usr/bin/env node
// One-time admin step: create each registered property's area folders in the team shared drive
// and record their IDs in properties.json, so concurrent first saves cannot create duplicates.
// Usage: BURNS_GSC_DRIVE_ID=<drive id> node scripts/provision-drive.mjs [--apply]
// Credentials: GOOGLE_APPLICATION_CREDENTIALS, or a login from `burns-gsc login --drive`.
import { Readable } from 'node:stream';
import { google } from 'googleapis';
import { AREAS, DriveStore } from '../lib/storage.mjs';
import { loadCredentials, SCOPES } from '../lib/auth.mjs';

const apply = process.argv.includes('--apply');
const driveId = process.env.BURNS_GSC_DRIVE_ID;
if (!driveId) { console.error('Set BURNS_GSC_DRIVE_ID.'); process.exit(1); }
const drive = google.drive({ version: 'v3', auth: loadCredentials().client([SCOPES.drive]) });
const store = new DriveStore({ driveId, drive });
const reg = await store.registry();
const regFile = (await store.listAll(`'${driveId}' in parents and name = 'properties.json' and trashed = false`))[0];
let changed = false;
for (const p of reg.properties) {
  p.areas ||= {};
  for (const area of AREAS) {
    if (p.areas[area]) continue;
    if (!apply) { console.log(`would provision ${p.siteUrl} ${area}`); continue; }
    const a = await store.area(p.siteUrl, area); // finds or creates by name
    // Keep every folder found, so data in a duplicate folder stays readable after pinning.
    p.areas[area] = a.ids.length > 1 ? a.ids : a.writeId; changed = true;
    console.log(`${p.siteUrl} ${area} -> ${a.writeId}${a.ids.length > 1 ? ` (${a.ids.length} duplicates found; merge them)` : ''}`);
  }
}
if (apply && changed) {
  reg.updated = new Date().toISOString().slice(0, 10);
  await drive.files.update({ fileId: regFile.id, supportsAllDrives: true, media: { mimeType: 'application/json', body: Readable.from(Buffer.from(JSON.stringify(reg, null, 2))) } });
  console.log('properties.json updated');
} else if (!apply) console.log('Dry run. Pass --apply to create folders and update properties.json.');
else console.log('Nothing to do.');
