import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveVerifiedAcceptancePolicyProfiles, type AcceptancePolicyCatalog } from '@adcp/sdk';
import {
  createLocalAcceptancePolicyRegistry,
  storyboardAcceptancePolicyOptions,
} from '../manual/local-acceptance-policy-registry.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const policiesDir = join(repoRoot, 'static', 'registry', 'policies');
const catalog = JSON.parse(
  readFileSync(join(repoRoot, 'static', 'registry', 'acceptance-policy-catalog.json'), 'utf8'),
) as AcceptancePolicyCatalog;
const profileIds = (catalog.registry_profiles ?? []).map((ref) => ref.profile_id);

describe('storyboard harness acceptance-policy registry', () => {
  it('verifies every registry profile the training catalog pins without the network', async () => {
    // acceptance_policy_discovery flaked when the production registry took
    // longer than the runner's fixed 5s budget. The harness now resolves the
    // pinned policies from the files the registry publishes; this proves that
    // path still satisfies the SDK's full digest-chain verification.
    expect(profileIds).toEqual(
      expect.arrayContaining(['meta_political_advertising_acceptance', 'google_political_advertising_acceptance']),
    );
    const result = await resolveVerifiedAcceptancePolicyProfiles(catalog, profileIds, {
      registryResolver: createLocalAcceptancePolicyRegistry(policiesDir),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.issues ?? []).toEqual([]);
    expect(result.profiles.map((profile) => [profile.profileId, profile.resolution])).toEqual(
      profileIds.map((id) => [id, 'resolved']),
    );
  });

  it('still fails verification when a local policy drifts from the catalog pin', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acceptance-policy-registry-'));
    try {
      const policyId = 'google_political_advertising_acceptance';
      const entry = JSON.parse(readFileSync(join(policiesDir, `${policyId}.json`), 'utf8'));
      writeFileSync(join(dir, `${policyId}.json`), JSON.stringify({ ...entry, description: 'drifted' }));
      const result = await resolveVerifiedAcceptancePolicyProfiles(catalog, [policyId], {
        registryResolver: createLocalAcceptancePolicyRegistry(dir),
      });
      const issues = result.ok ? result.issues ?? [] : [result.error];
      expect(issues.map((value) => value.code)).toContain('registry_policy_digest_mismatch');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null for unknown policies, other versions, and unsafe ids', async () => {
    const registry = createLocalAcceptancePolicyRegistry(policiesDir);
    await expect(registry.resolvePolicy({ policy_id: 'no_such_policy' })).resolves.toBeNull();
    await expect(
      registry.resolvePolicy({ policy_id: 'google_political_advertising_acceptance', version: '0.0.1' }),
    ).resolves.toBeNull();
    await expect(registry.resolvePolicy({ policy_id: '../acceptance-policy-catalog' })).resolves.toBeNull();
  });

  it('uses the local registry by default and the live one on opt-in', () => {
    expect(storyboardAcceptancePolicyOptions(repoRoot, {}).acceptancePolicyDiscovery?.registryResolver).toBeDefined();
    expect(storyboardAcceptancePolicyOptions(repoRoot, { ADCP_STORYBOARD_LIVE_REGISTRY: '1' })).toEqual({});
  });
});
