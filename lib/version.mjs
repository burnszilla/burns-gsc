// The version comes from package.json, so the user agent, stored files and server info never drift.
import { readFileSync } from 'node:fs';

export const TOOL_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
