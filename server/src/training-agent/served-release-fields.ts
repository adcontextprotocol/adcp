import { getSchemaDocumentByRef, getToolInputSchema } from '@adcp/sdk/schemas';
import { sourceSchemaDocument } from './source-schema.js';

/**
 * Fields a response must not carry because the source schemas mark them as
 * added after the release it is served at.
 *
 * versioning.mdx ("Server shapes to the served release"): a response echoing
 * release R validates against R's schema, and the seller omits what R does
 * not define. A field added in 3.3 breaks a 3.2 consumer outright when 3.2
 * closes the object (`core/canonical-product.json` and `installments`, #8487)
 * and is still a claim 3.2 never defined when the object is open (a 3.2
 * `media_buy.features` map accepts any boolean).
 *
 * `x-added-in` is the machine-readable "new in this release" marker the
 * schemas carry for SDK generators (tests/x-added-in-3-3-sweep.test.cjs pins
 * it on the 3.3 additions). Reading it from the source schema keeps this gate
 * in step with the fields a later release adds, with no hand-kept list.
 *
 * The walk follows the source schema alongside the value. Composition
 * (`allOf`/`oneOf`/`anyOf`, `if`/`then`/`else`) is walked as a union: a
 * property is withheld only when every declaration of it the walk reaches is
 * newer than the served release, so a name some branch already had in that
 * release is always kept. Undeclared keys under an open object, `ext` and
 * `context` included, are left alone.
 *
 * The marker describes the declaration, not always the wire: a release can
 * require a key it never declared (3.2 `validate_input` warnings require an
 * undeclared `field`, which 3.3 declares with `x-added-in`). Gate a response
 * only where the served release's own bundle agrees;
 * tenants/served-release-shape.test.ts grades each gated response against it.
 */

type Schema = Readonly<Record<string, unknown>>;

interface Located {
  node: Schema;
  file: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function pointerTarget(document: Schema, fragment: string): unknown {
  if (!fragment) return document;
  return fragment.slice(1).split('/')
    .map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce<unknown>((node, segment) => (isRecord(node) ? node[segment] : undefined), document);
}

/** Follow a `$ref` chain to the schema node it names. */
function dereference(node: unknown, file: string, seen = new Set<string>()): Located | undefined {
  if (!isRecord(node)) return undefined;
  const ref = node.$ref;
  if (typeof ref !== 'string') return { node, file };
  const hash = ref.indexOf('#');
  const target = hash === -1 ? ref : ref.slice(0, hash);
  const fragment = hash === -1 ? '' : ref.slice(hash + 1);
  const targetFile = target ? target.replace(/^\/schemas\//, '') : file;
  const key = `${targetFile}#${fragment}`;
  if (seen.has(key)) return undefined;
  seen.add(key);
  return dereference(pointerTarget(sourceSchemaDocument(targetFile), fragment), targetFile, seen);
}

const alternativesCache = new WeakMap<object, Map<string, Located[]>>();

/** Every schema a value at this node may satisfy, composition flattened. */
function alternatives(node: unknown, file: string): Located[] {
  if (!isRecord(node)) return [];
  let byFile = alternativesCache.get(node);
  const cached = byFile?.get(file);
  if (cached) return cached;
  const out: Located[] = [];
  const visited = new Set<object>();
  const visit = (candidate: unknown, candidateFile: string) => {
    const located = dereference(candidate, candidateFile);
    if (!located || visited.has(located.node)) return;
    visited.add(located.node);
    out.push(located);
    for (const keyword of ['allOf', 'oneOf', 'anyOf'] as const) {
      const branches = located.node[keyword];
      if (Array.isArray(branches)) for (const branch of branches) visit(branch, located.file);
    }
    for (const keyword of ['then', 'else'] as const) {
      if (located.node[keyword] !== undefined) visit(located.node[keyword], located.file);
    }
  };
  visit(node, file);
  if (!byFile) {
    byFile = new Map();
    alternativesCache.set(node, byFile);
  }
  byFile.set(file, out);
  return out;
}

function releaseLine(version: string): [number, number] | undefined {
  const match = /^(\d+)\.(\d+)/.exec(version);
  return match ? [Number(match[1]), Number(match[2])] : undefined;
}

function addedAfter(addedIn: unknown, servedLine: [number, number]): boolean {
  if (typeof addedIn !== 'string') return false;
  const added = releaseLine(addedIn);
  if (!added) return false;
  return added[0] > servedLine[0] || (added[0] === servedLine[0] && added[1] > servedLine[1]);
}

/** A property declaration is newer when it, or the whole schema file it
 * points at (`"hold_policy": { "$ref": "/schemas/core/hold-policy.json" }`),
 * carries a newer `x-added-in`. */
function declaredAfter(declaration: Located, servedLine: [number, number]): boolean {
  if (addedAfter(declaration.node['x-added-in'], servedLine)) return true;
  const target = dereference(declaration.node, declaration.file);
  return target !== undefined && addedAfter(target.node['x-added-in'], servedLine);
}

/** Union of the alternatives of several schemas, each node once. Shared
 * `$ref` targets would otherwise repeat once per branch and compound at every
 * level of a deep value. */
function alternativesOf(schemas: readonly Located[]): Located[] {
  const seen = new Set<object>();
  const out: Located[] = [];
  for (const { node, file } of schemas) {
    for (const located of alternatives(node, file)) {
      if (seen.has(located.node)) continue;
      seen.add(located.node);
      out.push(located);
    }
  }
  return out;
}

function collect(
  value: unknown,
  schemas: readonly Located[],
  servedLine: [number, number],
  path: string[],
  found: string[][],
): void {
  if (schemas.length === 0) return;
  if (Array.isArray(value)) {
    const items = alternativesOf(schemas
      .filter(({ node }) => node.items !== undefined)
      .map(({ node, file }) => ({ node: node.items as Schema, file })));
    value.forEach((item, index) => collect(item, items, servedLine, [...path, String(index)], found));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const declarations: Located[] = [];
    for (const { node, file } of schemas) {
      const properties = node.properties;
      if (isRecord(properties) && properties[key] !== undefined) {
        declarations.push({ node: properties[key] as Schema, file });
      } else if (isRecord(node.additionalProperties)) {
        declarations.push({ node: node.additionalProperties, file });
      }
    }
    if (declarations.length === 0) continue;
    const current = declarations.filter(declaration => !declaredAfter(declaration, servedLine));
    if (current.length === 0) {
      found.push([...path, key]);
      continue;
    }
    collect(child, alternativesOf(current), servedLine, [...path, key], found);
  }
}

function fieldPaths(value: unknown, schemaFile: string, servedVersion: string): string[][] {
  const servedLine = releaseLine(servedVersion);
  if (!servedLine) return [];
  const found: string[][] = [];
  collect(value, alternatives(sourceSchemaDocument(schemaFile), schemaFile), servedLine, [], found);
  return found;
}

/**
 * Top-level properties of `schemaFile` that are added after
 * `servedVersion`'s release line, e.g. `installments` on
 * `core/canonical-product.json` for a 3.2 response.
 */
const addedProperties = new Map<string, ReadonlySet<string>>();

export function propertiesAddedAfterRelease(schemaFile: string, servedVersion: string): ReadonlySet<string> {
  const servedLine = releaseLine(servedVersion);
  if (!servedLine) return new Set();
  const key = `${schemaFile}\0${servedLine.join('.')}`;
  const cached = addedProperties.get(key);
  if (cached) return cached;
  const declarations = new Map<string, Located[]>();
  for (const { node, file } of alternatives(sourceSchemaDocument(schemaFile), schemaFile)) {
    if (!isRecord(node.properties)) continue;
    for (const [name, declaration] of Object.entries(node.properties)) {
      declarations.set(name, [...(declarations.get(name) ?? []), { node: declaration as Schema, file }]);
    }
  }
  const added = new Set([...declarations]
    .filter(([, located]) => located.every(declaration => declaredAfter(declaration, servedLine)))
    .map(([name]) => name));
  addedProperties.set(key, added);
  return added;
}

/**
 * JSON pointers of the fields in `value` that `schemaFile` (relative to
 * static/schemas/source, e.g. `core/canonical-product.json`) marks as added
 * after `servedVersion`'s release line.
 */
export function fieldsAddedAfterRelease(value: unknown, schemaFile: string, servedVersion: string): string[] {
  return fieldPaths(value, schemaFile, servedVersion)
    .map(path => `/${path.map(segment => segment.replaceAll('~', '~0').replaceAll('/', '~1')).join('/')}`);
}

/**
 * `value` without the fields `schemaFile` marks as added after
 * `servedVersion`'s release line. Returns `value` itself when nothing is
 * withheld, otherwise a copy; the input is never mutated.
 */
export function omitFieldsAddedAfterRelease<T>(value: T, schemaFile: string, servedVersion: string): T {
  const paths = fieldPaths(value, schemaFile, servedVersion);
  if (paths.length === 0) return value;
  const copy = structuredClone(value);
  for (const path of paths) {
    const parent = path.slice(0, -1).reduce<unknown>(
      (node, segment) => (isRecord(node) || Array.isArray(node) ? (node as Record<string, unknown>)[segment] : undefined),
      copy,
    );
    if (isRecord(parent)) delete parent[path[path.length - 1]];
  }
  return copy;
}

function collectUndeclared(
  value: unknown,
  schemas: readonly Located[],
  path: string[],
  found: string[][],
): void {
  if (schemas.length === 0) return;
  // context is opaque by definition (core/context.json), so its members are
  // interpreted as opaque correlation data, not as terms.
  if (schemas.some(({ file }) => file === 'core/context.json')) return;
  if (Array.isArray(value)) {
    const items = alternativesOf(schemas
      .filter(({ node }) => node.items !== undefined)
      .map(({ node, file }) => ({ node: node.items as Schema, file })));
    value.forEach((item, index) => collectUndeclared(item, items, [...path, String(index)], found));
    return;
  }
  if (!isRecord(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const declarations: Located[] = [];
    for (const { node, file } of schemas) {
      const properties = node.properties;
      if (isRecord(properties) && properties[key] !== undefined) {
        declarations.push({ node: properties[key] as Schema, file });
      } else if (isRecord(node.additionalProperties)) {
        declarations.push({ node: node.additionalProperties, file });
      }
    }
    if (declarations.length === 0) {
      found.push([...path, key]);
      continue;
    }
    collectUndeclared(child, alternativesOf(declarations), [...path, key], found);
  }
}

/**
 * Paths of the members of `value` that no declaration in `schemaFile`
 * (relative to static/schemas/source) covers, at any depth: keys under an
 * open object that names no such property, `ext` members included. The walk
 * treats composition as a union, like the release gate above, so a key any
 * branch declares counts as declared. A party that interprets exactly the
 * source schemas cannot interpret these members, so it must not accept
 * commercial terms that carry them (media-buy/commercial-terms.json).
 */
export function undeclaredMembers(value: unknown, schemaFile: string): string[][] {
  const found: string[][] = [];
  collectUndeclared(value, alternatives(sourceSchemaDocument(schemaFile), schemaFile), [], found);
  return found;
}

const servedEnums = new Map<string, ReadonlySet<string> | null>();

function enumValues(schemaRef: string, version: string, pointer: string): unknown {
  const schema = getSchemaDocumentByRef(schemaRef, version)?.schema;
  const node = isRecord(schema) ? pointerTarget(schema, pointer) : undefined;
  return isRecord(node) ? node.enum : undefined;
}

/**
 * Values the served release's own enum schema (`enums/specialism.json`)
 * allows, or the enum at JSON pointer `pointer` inside that schema when the
 * release declares it inline. Unlike a field, an enum value carries no
 * `x-added-in`, so the served bundle is the source. A prerelease pin whose
 * bundle the SDK does not ship (`3.1-rc.15`, `3.2-rc.0`) is read from its
 * release line's bundle, which still rejects every value a later line adds.
 * Null when neither bundle is available, in which case callers leave their
 * list as is (the compliance-scenarios precedent), and when the release has
 * no enum there.
 */
export function servedReleaseEnum(
  schemaRef: string,
  servedVersion: string,
  pointer = '',
): ReadonlySet<string> | null {
  const key = `${servedVersion}\0${schemaRef}${pointer}`;
  const cached = servedEnums.get(key);
  if (cached !== undefined) return cached;
  let values: unknown;
  try {
    values = enumValues(schemaRef, servedVersion, pointer);
  } catch {
    const line = /^(\d+\.\d+)-/.exec(servedVersion)?.[1];
    try {
      if (!line) return null;
      values = enumValues(schemaRef, line, pointer);
    } catch {
      // Retry on the next call: the bundle may be registered later.
      return null;
    }
  }
  const allowed = Array.isArray(values)
    ? new Set(values.filter((value): value is string => typeof value === 'string'))
    : null;
  servedEnums.set(key, allowed);
  return allowed;
}

const CAPABILITIES_RESPONSE_SCHEMA = 'protocol/get-adcp-capabilities-response.json';
const LIFECYCLE_TOOLS_ITEMS = '/properties/media_buy/properties/lifecycle_tools/items';

/**
 * `media_buy.lifecycle_tools` for an agent whose tools/list at `servedVersion`
 * is `servedTools`: every compact lifecycle operation it serves, in the
 * release enum's order, and none the release cannot name (`list_proposals`
 * is a 3.3 value). Deriving the list from the served tools keeps the
 * declaration from drifting from what the agent answers (adcp#8981). When the
 * served bundle is unavailable the source vocabulary applies. The field
 * itself is new in 3.2; callers gate on that.
 */
export function servedLifecycleTools(servedTools: Iterable<string>, servedVersion: string): string[] {
  const served = new Set(servedTools);
  const vocabulary = servedReleaseEnum(CAPABILITIES_RESPONSE_SCHEMA, servedVersion, LIFECYCLE_TOOLS_ITEMS)
    ?? sourceLifecycleToolVocabulary();
  return [...vocabulary].filter(tool => served.has(tool));
}

function sourceLifecycleToolVocabulary(): string[] {
  const items = pointerTarget(sourceSchemaDocument(CAPABILITIES_RESPONSE_SCHEMA), LIFECYCLE_TOOLS_ITEMS);
  const values = isRecord(items) ? items.enum : undefined;
  return Array.isArray(values) ? values.filter((value): value is string => typeof value === 'string') : [];
}

/** Stable release lines a tool may first appear in, oldest first. */
const STABLE_RELEASE_LINES = ['3.0', '3.1', '3.2'] as const;
type StableReleaseLine = typeof STABLE_RELEASE_LINES[number];

const firstLineByTool = new Map<string, StableReleaseLine | null>();

/**
 * The oldest stable release line whose schema bundle defines `toolName`, or
 * null when none does (training-only tools such as comply_test_controller, or
 * a tool only a newer candidate release defines).
 */
function firstStableReleaseDefiningTool(toolName: string): StableReleaseLine | null {
  const cached = firstLineByTool.get(toolName);
  if (cached !== undefined) return cached;
  let first: StableReleaseLine | null = null;
  for (const line of STABLE_RELEASE_LINES) {
    let defined: boolean;
    try {
      defined = getToolInputSchema(toolName, { adcpVersion: line }) !== undefined;
    } catch {
      defined = false;
    }
    if (defined) {
      first = line;
      break;
    }
  }
  firstLineByTool.set(toolName, first);
  return first;
}

/**
 * Whether `toolName` first appears in a stable release line newer than the
 * one `servedVersion` is on. That release has no schema for the tool's request
 * or response, so the agent answers VERSION_UNSUPPORTED instead of a payload
 * the caller's release cannot validate. Tools no stable bundle defines are
 * left to their own gates.
 */
export function toolAddedAfterRelease(toolName: string, servedVersion: string): boolean {
  const first = firstStableReleaseDefiningTool(toolName);
  const served = releaseLine(servedVersion);
  if (!first || !served) return false;
  return addedAfter(first, served);
}

/** The compatibility tasks AdCP 4.0 removes (adcp#8757). Every 3.x release keeps them. */
const TOOLS_REMOVED_IN_4_0: ReadonlySet<string> = new Set([
  'get_products',
  'create_media_buy',
  'update_media_buy',
  'list_creative_formats',
]);

/**
 * Whether the release `servedVersion` is on no longer has `toolName`, so the
 * agent neither advertises nor serves it there.
 */
export function toolRemovedFromRelease(toolName: string, servedVersion: string): boolean {
  const served = releaseLine(servedVersion);
  return served !== undefined && served[0] >= 4 && TOOLS_REMOVED_IN_4_0.has(toolName);
}
