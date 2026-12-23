import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { findRoleContractDrift, WIDGET_SCOPES } from '../../src/auth/workos-role-contract.js';

const src = fileURLToPath(new URL('../../src/', import.meta.url));

describe('WorkOS role contract', () => {
  it('lists every widget scope the server source names', () => {
    const named = readdirSync(src, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .flatMap((file) => readFileSync(join(src, file), 'utf8').match(/widgets:[a-z-]+:manage/g) ?? []);
    expect(named.length).toBeGreaterThan(0);
    expect(named.filter((scope) => !(WIDGET_SCOPES as readonly string[]).includes(scope))).toEqual([]);
  });

  it('reports exactly the missing role and permission', () => {
    const complete = [...WIDGET_SCOPES];
    expect(findRoleContractDrift([
      { slug: 'owner', permissions: complete.filter((scope) => scope !== 'widgets:api-keys:manage') },
      { slug: 'admin', permissions: complete },
      { slug: 'member', permissions: [] },
    ])).toEqual(['owner:widgets:api-keys:manage']);
  });

  it('reports every permission of a missing role', () => {
    expect(findRoleContractDrift([{ slug: 'owner', permissions: [...WIDGET_SCOPES] }]))
      .toHaveLength(WIDGET_SCOPES.length);
  });
});
