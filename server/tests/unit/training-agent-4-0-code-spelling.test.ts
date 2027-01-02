import { readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  CODES_RENAMED_IN_4_0,
  codesAsReceived,
  codesForServedRelease,
  codesInSourceSpelling,
  runWithServedCodeRelease,
  servedCodeReleaseInScope,
} from '../../src/training-agent/served-code-spelling.js';

// #8885: 4.0 spells every error, reason and outcome code UPPER_SNAKE_CASE.
// The training agent reads either spelling from every caller and matches the
// 3.x one. A caller served 4.x gets each renamed code upper-cased; a 3.x
// caller, or one with no served version, gets exactly what it got before.

const require = createRequire(import.meta.url);
const {
  isSchema,
  loadSchemaTree,
  resolveRef,
  SCHEMA_ARRAY_KEYS,
  walkSchema,
} = require('../../../scripts/schema-convention-lint.cjs');

const REPO = join(__dirname, '..', '..', '..');
const THREE_X = ['3.2', '3.3', undefined];
const FOUR_X = ['4.0', '4.0-beta.1'];
const CODE_PROPERTY = /^(code|codes|reason|reasons|error)$|_(code|codes|reason|reasons)$/;
const LOWER_SNAKE = /^[a-z][a-z0-9_]*$/;
// brand.json is fetched without version negotiation, so 4.0 keeps its
// lowercase redirect reasons valid beside the new ones. The agent serves the
// document unchanged and never respells them.
const NOT_RESPELLED = new Set(['redirect_reason']);

/** Code property name → every enum/const value reachable from it, in one schema tree. */
function codeValuesByProperty(schemasDir: string): Map<string, Set<string>> {
  const tree = loadSchemaTree(schemasDir);
  const byProperty = new Map<string, Set<string>>();
  const reach = (document: unknown, node: any, seen: Set<unknown>, out: Set<string>) => {
    if (!isSchema(node) || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node.enum)) for (const value of node.enum) if (typeof value === 'string') out.add(value);
    if (typeof node.const === 'string') out.add(node.const);
    if (typeof node.$ref === 'string') {
      const target = resolveRef(node.$ref, document, tree);
      if (target) reach(target.document, target.node, seen, out);
    }
    for (const key of ['items', 'if', 'then', 'else', 'not', 'contains']) reach(document, node[key], seen, out);
    for (const key of SCHEMA_ARRAY_KEYS) if (Array.isArray(node[key])) for (const child of node[key]) reach(document, child, seen, out);
  };
  for (const document of tree.documents) {
    for (const { node } of walkSchema(document.schema)) {
      for (const key of ['properties', 'patternProperties']) {
        if (!isSchema(node[key])) continue;
        for (const [name, child] of Object.entries(node[key] as Record<string, unknown>)) {
          if (!CODE_PROPERTY.test(name)) continue;
          if (!byProperty.has(name)) byProperty.set(name, new Set());
          reach(document, child, new Set(), byProperty.get(name)!);
        }
      }
    }
  }
  return byProperty;
}

/** The newest released bundle of a line, e.g. `3.3` → `dist/schemas/3.3.7`. */
function latestRelease(pattern: RegExp): string {
  const versions = readdirSync(join(REPO, 'dist', 'schemas')).filter(name => pattern.test(name));
  const key = (version: string) => version.split(/[.-]/).map(part => (/^\d+$/.test(part) ? part.padStart(6, '0') : part)).join('.');
  const newest = versions.sort((a, b) => key(a).localeCompare(key(b))).at(-1);
  if (!newest) throw new Error(`no released bundle matches ${pattern}`);
  return join(REPO, 'dist', 'schemas', newest);
}

describe('the renamed-code table', () => {
  const source = codeValuesByProperty(join(REPO, 'static', 'schemas', 'source'));

  it('lists 3.x spellings whose upper-cased form the source schemas define at the same property', () => {
    for (const [property, values] of Object.entries(CODES_RENAMED_IN_4_0)) {
      for (const value of values) {
        expect(value, `${property}: ${value}`).toMatch(LOWER_SNAKE);
        expect(source.get(property)?.has(value.toUpperCase()), `${property}: ${value.toUpperCase()} in static/schemas/source`).toBe(true);
      }
    }
  });

  for (const line of [/^3\.3\.\d+$/, /^4\.0\.0-beta\.\d+$/]) {
    it(`lists every code the newest ${line.source} release spells lowercase and the source schemas upper-case`, () => {
      const released = codeValuesByProperty(latestRelease(line));
      const missing: string[] = [];
      for (const [property, values] of released) {
        if (NOT_RESPELLED.has(property)) continue;
        for (const value of values) {
          if (!LOWER_SNAKE.test(value) || !source.get(property)?.has(value.toUpperCase())) continue;
          if (!CODES_RENAMED_IN_4_0[property]?.includes(value)) missing.push(`${property}: ${value}`);
        }
      }
      expect(missing).toEqual([]);
    });
  }
});

describe('codes at the served release', () => {
  const response = () => ({
    results: [{ outcome: 'unable', reason_code: 'hold_unavailable', reason: 'The hold expired before finalize.' }],
    excluded: [{ reason: 'capacity' }, { reason: 'overridden', overridden_by: { delivery_config_id: 'acme' } }],
    accounts_with_exceptions: [{ account_id: 'acc_1', reasons: ['capacity', 'offering_unsupported'] }],
    language_code: 'en',
    errors: [{ code: 'INVALID_REQUEST', details: { reason: 'wrong_status' } }],
  });

  it('returns the result itself for 3.x and for no served version', () => {
    for (const version of THREE_X) {
      const result = response();
      expect(codesForServedRelease(result, version)).toBe(result);
    }
  });

  it('upper-cases listed codes at listed properties from 4.0, without touching the input', () => {
    for (const version of FOUR_X) {
      const result = response();
      const served = codesForServedRelease(result, version);
      expect(served.results[0]).toEqual({ outcome: 'unable', reason_code: 'HOLD_UNAVAILABLE', reason: 'The hold expired before finalize.' });
      expect(served.excluded).toEqual([{ reason: 'CAPACITY' }, { reason: 'OVERRIDDEN', overridden_by: { delivery_config_id: 'acme' } }]);
      expect(served.accounts_with_exceptions[0].reasons).toEqual(['CAPACITY', 'OFFERING_UNSUPPORTED']);
      expect(served.language_code).toBe('en');
      expect(served.errors[0]).toEqual({ code: 'INVALID_REQUEST', details: { reason: 'WRONG_STATUS' } });
      expect(result.excluded[0].reason).toBe('capacity');
    }
    const upper = { reason_code: 'HOLD_UNAVAILABLE' };
    expect(codesForServedRelease(upper, '4.0')).toBe(upper);
  });

  it('passes the echoed context and ext bags through as written', () => {
    const result = { reason: 'capacity', context: { reason: 'capacity' }, ext: { vendor: { reason_code: 'other' } } };
    const served = codesForServedRelease(result, '4.0');
    expect(served).toEqual({ reason: 'CAPACITY', context: { reason: 'capacity' }, ext: { vendor: { reason_code: 'other' } } });
    expect(codesAsReceived({ context: { reason: 'PRICE' } })).toEqual({ context: { reason: 'PRICE' } });
  });

  it('never assigns through a prototype key a payload carries', () => {
    const request = JSON.parse('{"__proto__": {"reason": "PRICE"}, "declines": [{"reason": "PRICE"}]}');
    const received = codesAsReceived(request) as Record<string, unknown>;
    expect(Object.getPrototypeOf(received)).toBe(Object.prototype);
    expect(received.declines).toEqual([{ reason: 'price' }]);
    expect(({} as Record<string, unknown>).reason).toBeUndefined();
  });

  it('reads a request in either spelling as the 3.x one, but never an error code', () => {
    const request = {
      declines: [{ proposal_id: 'p1', reason: 'PRICE' }, { proposal_id: 'p2', reason: 'timing' }],
      params: { code: 'INVALID_REQUEST', reason: 'CONSENT_EXPIRED', status: 'SUSPENDED' },
    };
    const received = codesAsReceived(request);
    expect(received.declines.map(entry => entry.reason)).toEqual(['price', 'timing']);
    expect(received.params).toEqual({ code: 'INVALID_REQUEST', reason: 'consent_expired', status: 'SUSPENDED' });
    expect(request.declines[0].reason).toBe('PRICE');
  });

  it('checks an in-process value against the source schemas in the 4.0 spelling', () => {
    expect(codesInSourceSpelling({ mismatch_code: 'coverage_short' })).toEqual({ mismatch_code: 'COVERAGE_SHORT' });
  });

  it('keeps the served release in scope for work a request triggers', async () => {
    expect(servedCodeReleaseInScope()).toBeUndefined();
    await runWithServedCodeRelease('4.0-beta.1', async () => {
      await Promise.resolve();
      expect(servedCodeReleaseInScope()).toBe('4.0-beta.1');
    });
  });
});
