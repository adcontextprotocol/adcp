/**
 * Response fields AdCP 4.0 renames: so that a suffix names its type (#9122,
 * `_at` a timestamp, `_date` a calendar date), and so that a media buy's
 * lifecycle state has one name, `media_buy_status` (#4905).
 *
 * Handlers read and emit the 4.0 names. A response served at a 3.x release
 * carries that release's names, and a 3.x request's names are read as the
 * 4.0 ones.
 */

import { servesReleaseBefore, TRAINING_AGENT_CURRENT_ADCP_VERSION } from './types.js';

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

/** get_media_buys media_buys[] rows and get_media_buy_delivery
 * media_buy_deliveries[] rows: 4.0 name → 3.x name. */
export const MEDIA_BUY_ROW_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  media_buy_status: 'status',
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

/** A media-buy row spelled for the served release. A caller that names no
 * release gets the 3.x name, as it does today. */
export function mediaBuyRowForRelease<T extends Record<string, unknown>>(row: T, servedVersion: string | undefined): T {
  return servesNamesBefore4_0(servedVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION)
    ? renameKeys(row, MEDIA_BUY_ROW_FIELDS_RENAMED_IN_4_0)
    : row;
}
