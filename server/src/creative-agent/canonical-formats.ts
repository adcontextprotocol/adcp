/**
 * Canonical format definitions for the reference creative agent.
 *
 * The canonical format schemas live in `static/schemas/source/formats/canonical/`
 * at the repository root, outside `server/src`, so `copy-server-assets` does not
 * mirror them into `dist/`. The module therefore resolves the directory relative
 * to itself, and the result differs by layout:
 *
 *   - compiled (`dist/creative-agent/`, and `/app/dist/creative-agent/` in the
 *     Docker image): `../../static/...` -> `/app/static/...`
 *   - source (`server/src/creative-agent/`, under tsx or vitest):
 *     `../../../static/...` -> `<repo>/static/...`
 *
 * A single hard-coded `../../../static` only works for the source layout. In the
 * image it resolved to `/static/...`, every lookup threw, and a swallowed error
 * silently dropped the default slots (#9242). A missing directory or a canonical
 * kind the reference catalog needs now throws instead.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const referenceFormatsData = require('./reference-formats.json') as Array<{
  canonical?: { kind?: unknown };
}>;

const CANONICAL_FORMAT_SUBDIR = 'static/schemas/source/formats/canonical';
/** Present in every canonical format directory; used to recognize one. */
const CANONICAL_FORMAT_SENTINEL = '_base.json';

/**
 * Resolve the canonical format schema directory for a module at `moduleUrl`.
 * Throws when no candidate directory exists.
 */
export function resolveCanonicalFormatDir(
  moduleUrl: string = import.meta.url,
  pathExists: (candidate: string) => boolean = existsSync,
): string {
  const candidates = [
    // Compiled layout: <root>/dist/creative-agent/ -> <root>/static
    fileURLToPath(new URL(`../../${CANONICAL_FORMAT_SUBDIR}/`, moduleUrl)),
    // Source layout: <repo>/server/src/creative-agent/ -> <repo>/static
    fileURLToPath(new URL(`../../../${CANONICAL_FORMAT_SUBDIR}/`, moduleUrl)),
  ];
  const dir = candidates.find(candidate => pathExists(path.join(candidate, CANONICAL_FORMAT_SENTINEL)));
  if (!dir) {
    throw new Error(
      `Creative agent canonical format definitions are missing; checked ${candidates.join(', ')}`,
    );
  }
  return dir;
}

/** Canonical kinds the reference format catalog projects to. */
export function referencedCanonicalKinds(): string[] {
  return [...new Set(referenceFormatsData.flatMap(format =>
    typeof format.canonical?.kind === 'string' ? [format.canonical.kind] : []
  ))].sort();
}

let defaultSlotsByKind: ReadonlyMap<string, readonly unknown[]> | undefined;

/**
 * Load every canonical format's default slots, keyed by kind. Throws if the
 * directory is missing, a definition does not parse, or a kind the reference
 * catalog uses has no definition. The result is cached for the process.
 */
export function loadCanonicalDefaultSlots(): ReadonlyMap<string, readonly unknown[]> {
  if (defaultSlotsByKind) return defaultSlotsByKind;
  const dir = resolveCanonicalFormatDir();
  const slotsByKind = new Map<string, readonly unknown[]>();
  for (const entry of readdirSync(dir)) {
    if (!entry.endsWith('.json') || entry.startsWith('_')) continue;
    const file = path.join(dir, entry);
    let schema: { properties?: { slots?: { default?: unknown } } };
    try {
      schema = JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      throw new Error(`Creative agent canonical format ${file} is not valid JSON: ${String(error)}`);
    }
    const slots = schema.properties?.slots?.default;
    slotsByKind.set(entry.slice(0, -'.json'.length), Array.isArray(slots) ? slots : []);
  }
  const missing = referencedCanonicalKinds().filter(kind => !slotsByKind.has(kind));
  if (missing.length > 0) {
    throw new Error(
      `Creative agent canonical format definitions in ${dir} are missing kinds used by the reference catalog: ${missing.join(', ')}`,
    );
  }
  defaultSlotsByKind = slotsByKind;
  return slotsByKind;
}

/**
 * Default slots for a canonical kind. An unknown kind (for example a
 * buyer-supplied `format_kind` the agent does not define) has none.
 */
export function canonicalDefaultSlots(kind: string): unknown[] {
  return [...(loadCanonicalDefaultSlots().get(kind) ?? [])];
}
