/**
 * Fields AdCP 4.0 renames: a suffix that names its type (#9122: `_at` a
 * timestamp, `_date` a calendar date) and one spelling per concept (#9497:
 * `min_notice`).
 *
 * Handlers read and emit the 4.0 names. A response served at a 3.x release
 * carries that release's names, and a 3.x request's names are read as the
 * 4.0 ones.
 */

import { servesReleaseBefore } from './types.js';

/** list_creatives creative rows: 4.0 name → 3.x name. */
export const CREATIVE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  created_at: 'created_date',
  updated_at: 'updated_date',
});

/** list_creatives assignments.assigned_packages[] rows: 4.0 name → 3.x name. */
export const ASSIGNMENT_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  assigned_at: 'assigned_date',
});

/** update_rights, update_media_buy and control_media_buy: 4.0 name → 3.x name. */
export const UPDATE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  effective_at: 'implementation_date',
});

/** Change term constraints: 4.0 name → 3.x name. */
export const CHANGE_TERM_CONSTRAINT_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  min_notice: 'minimum_notice',
});

export function servesNamesBefore4_0(servedVersion: string | undefined): boolean {
  return servesReleaseBefore(servedVersion, 4, 0);
}

/** `record` with each 4.0 key in `renames` spelled the 3.x way. */
export function renameKeys<T extends Record<string, unknown>>(record: T, renames: Readonly<Record<string, string>>): T {
  if (!Object.keys(renames).some(key => key in record)) return record;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) out[renames[key] ?? key] = value;
  return out as T;
}

/** A 3.x request's field name, read as its 4.0 name. */
export function fieldNameIn4_0(name: string, renames: Readonly<Record<string, string>>): string {
  for (const [current, previous] of Object.entries(renames)) if (previous === name) return current;
  return name;
}
