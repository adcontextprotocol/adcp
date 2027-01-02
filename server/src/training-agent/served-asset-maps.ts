/**
 * Creative asset maps at the served release. AdCP 4.0 removes the
 * single-object slot value (#8477): every slot in `assets` (manifests,
 * list_creatives rows, localized variants) and in each `component_assets`
 * entry is an array, a one-item array for a single-valued slot.
 *
 * Handlers accept both forms from every caller and store what the buyer sent.
 * A response served at 4.x carries each single-object slot as a one-item
 * array. A 3.x caller, or one with no served version, gets the map unchanged,
 * except that `url_type: "file"`, which 3.x schemas do not list (#2986), is
 * left off.
 */

import { servesReleaseBefore, TRAINING_AGENT_CURRENT_ADCP_VERSION } from './types.js';

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isAsset(value: unknown): value is Json {
  return isRecord(value) && typeof value.asset_type === 'string';
}

/** Whether a response served at `servedAdcpVersion` carries asset slots as arrays only. */
export function servesArrayAssetSlots(servedAdcpVersion: string | undefined): boolean {
  return !servesReleaseBefore(servedAdcpVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION, 4, 0);
}

/**
 * The assets in a slot value, in either form. `oneItemArraysOnly` keeps 3.x
 * matching: there a slot array counts only when it holds the single value.
 */
export function slotAssets(value: unknown, oneItemArraysOnly = false): Json[] {
  if (Array.isArray(value)) {
    if (oneItemArraysOnly && value.length !== 1) return [];
    return value.filter(isRecord);
  }
  return isRecord(value) ? [value] : [];
}

/** An asset map with each single-object slot wrapped, or the same map when none is. */
function wrapAssetMap(map: Json): Json {
  if (!Object.values(map).some(isAsset)) return map;
  const out: Json = {};
  for (const [slot, value] of Object.entries(map)) out[slot] = isAsset(value) ? [value] : value;
  return out;
}

function project(value: unknown): unknown {
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map(item => {
      const projected = project(item);
      if (projected !== item) changed = true;
      return projected;
    });
    return changed ? out : value;
  }
  if (!isRecord(value)) return value;
  let out: Json | undefined;
  for (const [key, item] of Object.entries(value)) {
    let projected = project(item);
    if (key === 'assets' && isRecord(projected)) {
      projected = wrapAssetMap(projected);
    } else if (key === 'component_assets' && isRecord(projected)) {
      const components = projected;
      let componentsChanged = false;
      const wrapped: Json = {};
      for (const [component, map] of Object.entries(components)) {
        wrapped[component] = isRecord(map) ? wrapAssetMap(map) : map;
        if (wrapped[component] !== map) componentsChanged = true;
      }
      if (componentsChanged) projected = wrapped;
    }
    if (projected !== item) {
      out ??= { ...value };
      out[key] = projected;
    }
  }
  return out ?? value;
}

/** `value` without `url_type: "file"` on URL assets, copying only what changes. */
function withoutFileUrlType(value: unknown): unknown {
  if (Array.isArray(value)) {
    const out = value.map(withoutFileUrlType);
    return out.some((item, index) => item !== value[index]) ? out : value;
  }
  if (!isRecord(value)) return value;
  if (value.asset_type === 'url' && value.url_type === 'file') {
    const { url_type: _fileUrlType, ...rest } = value;
    return rest;
  }
  let out: Json | undefined;
  for (const [key, item] of Object.entries(value)) {
    const projected = withoutFileUrlType(item);
    if (projected !== item) {
      out ??= { ...value };
      out[key] = projected;
    }
  }
  return out ?? value;
}

/**
 * A schema-validation copy of a 3.x manifest, as 4.0's schema tree can read it.
 * 4.0 requires `duration_ms` on hosted video assets (#5668), which 3.x callers
 * may omit, so each video asset without one gets a stand-in. Never store or
 * return the result: the stand-in says nothing about the file.
 */
export function withVideoDurationStandIns<T>(value: T): T {
  if (Array.isArray(value)) return value.map(item => withVideoDurationStandIns(item)) as T;
  if (!isRecord(value)) return value;
  const out: Json = {};
  for (const [key, item] of Object.entries(value)) out[key] = withVideoDurationStandIns(item);
  if (out.asset_type === 'video' && out.duration_ms === undefined) out.duration_ms = 1;
  return out as T;
}

/**
 * `result` with every creative asset map in the 4.x shape when the caller is
 * served 4.x. Copies only what it changes, so stored session state is never
 * mutated; a 3.x or unversioned caller gets `result` without `url_type: "file"`.
 */
export function assetMapsForServedRelease<T>(result: T, servedAdcpVersion: string | undefined): T {
  if (!servesArrayAssetSlots(servedAdcpVersion)) return withoutFileUrlType(result) as T;
  return project(result) as T;
}

/** `value` with every creative asset map in the 4.x shape, whatever the caller's release. */
export function withArrayAssetSlots<T>(value: T): T {
  return project(value) as T;
}

/**
 * AdCP 4.0 requires `url_type` on URL assets (#2986), and the served source
 * schema is 4.0's. A caller before 4.0, or with no served version, may still
 * omit it, so the copy that is schema-validated gets a placeholder. The
 * placeholder is never stored, served, or read to pick a mechanism.
 */
export function withUrlTypeForSchemaValidation<T>(value: T, servedAdcpVersion: string | undefined): T {
  if (!servesReleaseBefore(servedAdcpVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION, 4, 0)) return value;
  const fill = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(fill);
    if (!isRecord(item)) return item;
    const out: Json = {};
    for (const [key, child] of Object.entries(item)) out[key] = fill(child);
    if (out.asset_type === 'url' && out.url_type === undefined) out.url_type = 'clickthrough';
    return out;
  };
  return fill(value) as T;
}

/**
 * A JSON path into `withArrayAssetSlots(manifest)`, mapped back onto the
 * manifest as the caller sent it: the item index a single-object slot gained
 * is dropped, so a 3.x caller's violation names the field it sent.
 */
export function manifestPathAsSent(manifest: unknown, path: Array<string | number>): Array<string | number> {
  if (!isRecord(manifest)) return path;
  let slotDepth: number | undefined;
  let map: unknown;
  if (path[0] === 'assets') {
    slotDepth = 1;
    map = manifest.assets;
  } else if (path[0] === 'component_assets' && isRecord(manifest.component_assets)) {
    slotDepth = 2;
    map = manifest.component_assets[String(path[1])];
  }
  if (slotDepth === undefined || !isRecord(map) || path.length <= slotDepth + 1) return path;
  const sent = map[String(path[slotDepth])];
  if (!isAsset(sent) || path[slotDepth + 1] !== 0) return path;
  return [...path.slice(0, slotDepth + 1), ...path.slice(slotDepth + 2)];
}
