import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  listStoryboards,
  getStoryboard,
  getAllStoryboards,
  getTestKit,
  getTestKitForStoryboard,
  compareAdcpVersions,
  getStoryboardsForVersion,
  getStoryboardIdsForVersion,
  type StoryboardSummary,
} from '../../src/services/storyboards.js';
import {
  DEFAULT_HOSTED_COMPLIANCE_LINE,
  DEFAULT_HOSTED_COMPLIANCE_VERSION,
  HOSTED_FULL_COMPLIANCE_TIMEOUT_MS,
  HOSTED_INTERACTIVE_COMPLIANCE_TIMEOUT_MS,
  badgeEligibleVersionsForHostedComplianceTarget,
  hostedAuthProbeTaskForProfile,
  hostedStaticApiKeyForProfile,
  hostedComplianceOptions,
  hostedComplianceTargetPreference,
  hostedComplianceTarget,
  isDefaultHostedComplianceTarget,
  agentAdvertisesHostedComplianceTarget,
  agentAdvertisesBadgeEligibleHostedComplianceTarget,
  badgeEligibleVersionsForGradedTarget,
  selectCanonicalHostedComplianceTargetForSupportedVersions,
  selectHostedComplianceTargetForSupportedVersions,
  withHostedAuthTestKit,
  withHostedComplianceOptions,
  withHostedTestOptions,
} from '../../src/services/hosted-compliance-version.js';
import {
  getComplianceStoryboardById,
  isComplianceVersionSupported,
  loadComplianceIndex,
  resolveStoryboardsForCapabilities,
} from '@adcp/sdk/testing';
import {
  badgeEligibleVersionsForTargetSelection,
  isTrustedAdcp3_0OnlyGrade,
  recordAdcp3_0OnlyGradeProvenance,
  selectedComplianceTargetMatchesObservedProfile,
} from '../../src/addie/services/compliance-testing.js';
import { complianceRunProvenance } from '../../src/compliance/run-provenance.js';
import { SUPPORTED_BADGE_VERSIONS } from '../../src/services/adcp-taxonomy.js';

/**
 * These tests cover the wrapper in services/storyboards.ts. Catalog content
 * (which storyboards exist, their tasks, phases, etc.) is owned upstream by
 * @adcp/sdk's compliance cache; upstream has its own catalog tests.
 */

const REGISTERED_COMPLIANCE_VERSIONS: readonly string[] = (
  JSON.parse(
    readFileSync(resolve(process.cwd(), 'static', 'compliance', 'published-versions.json'), 'utf8'),
  ) as { published_versions: string[] }
).published_versions;

function releaseVersionKey(version: string): number[] {
  const match = version.match(/^(\d+)\.(\d+)\.(\d+)(?:-(beta|rc)\.(\d+))?$/);
  if (!match) throw new Error(`Unexpected compliance version ${version}`);
  const stage = match[4] === 'beta' ? 0 : match[4] === 'rc' ? 1 : 2;
  return [Number(match[1]), Number(match[2]), Number(match[3]), stage, Number(match[5] ?? 0)];
}

function compareReleaseVersions(a: string, b: string): number {
  const aKey = releaseVersionKey(a);
  const bKey = releaseVersionKey(b);
  for (let i = 0; i < aKey.length; i++) {
    if (aKey[i] !== bKey[i]) return aKey[i] - bKey[i];
  }
  return 0;
}

function highestRegisteredComplianceVersion(channel: RegExp): string {
  const registered = REGISTERED_COMPLIANCE_VERSIONS.filter(version => channel.test(version)).sort(compareReleaseVersions);
  const highest = registered.at(-1);
  if (!highest) throw new Error(`No registered compliance version matches ${channel}`);
  return highest;
}

function checkedInComplianceBundles(): string[] {
  const complianceRoot = resolve(process.cwd(), 'dist', 'compliance');
  return readdirSync(complianceRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(complianceRoot, entry.name, 'index.json')))
    .map(entry => entry.name);
}

describe('listStoryboards', () => {
  it('returns a non-empty list from the compliance cache', () => {
    const results = listStoryboards();
    expect(results.length).toBeGreaterThan(0);
  });

  it('each summary has the fields the wrapper promises', () => {
    const results = listStoryboards();
    expect(results.length).toBeGreaterThan(0);
    for (const sb of results) {
      expect(sb.id).toBeTruthy();
      expect(sb.title).toBeTruthy();
      expect(typeof sb.summary).toBe('string');
      expect(typeof sb.interaction_model).toBe('string');
      expect(Array.isArray(sb.examples)).toBe(true);
      // Some baseline storyboards ship as stubs (0 phases). The wrapper
      // still reports correct counts — the assertion is that phase_count
      // equals step_count's arithmetic.
      expect(typeof sb.phase_count).toBe('number');
      expect(typeof sb.step_count).toBe('number');
    }
  });

  it('filters by category', () => {
    const all = listStoryboards();
    const withCategory = all.find((s) => s.category);
    expect(withCategory).toBeDefined();
    const filtered = listStoryboards(withCategory!.category);
    expect(filtered.length).toBeGreaterThan(0);
    for (const sb of filtered) {
      expect(sb.category).toBe(withCategory!.category);
    }
  });

  it('returns empty array for unknown category', () => {
    expect(listStoryboards('nonexistent_category_xyz')).toEqual([]);
  });

  it('step counts match actual phase steps', () => {
    const summaries = listStoryboards();
    const byId = new Map(getAllStoryboards().map((sb) => [sb.id, sb] as const));
    for (const summary of summaries) {
      const full = byId.get(summary.id);
      expect(full).toBeDefined();
      const actualSteps = full!.phases.reduce((sum, p) => sum + p.steps.length, 0);
      expect(summary.step_count).toBe(actualSteps);
      expect(summary.phase_count).toBe(full!.phases.length);
    }
  });
});

describe('getStoryboard', () => {
  it('returns undefined for unknown id', () => {
    expect(getStoryboard('nonexistent_id_xyz')).toBeUndefined();
  });

  it('round-trips an id from listStoryboards', () => {
    const [first] = listStoryboards();
    expect(first).toBeDefined();
    const full = getStoryboard(first.id);
    expect(full).toBeDefined();
    expect(full!.id).toBe(first.id);
  });

  it('every step has required fields', () => {
    for (const sb of getAllStoryboards()) {
      for (const phase of sb.phases) {
        expect(phase.id).toBeTruthy();
        expect(phase.title).toBeTruthy();
        for (const step of phase.steps) {
          expect(step.id).toBeTruthy();
          expect(step.title).toBeTruthy();
          expect(step.task).toBeTruthy();
        }
      }
    }
  });
});

describe('getTestKit', () => {
  it('returns undefined for unknown kit', () => {
    expect(getTestKit('nonexistent_kit_xyz')).toBeUndefined();
  });

  it('loads known kits bundled with the compliance cache', () => {
    // Any kit that the wrapper loads should have an id and name
    const kit = getTestKit('acme_outdoor');
    if (kit) {
      expect(kit.id).toBe('acme_outdoor');
      expect(kit.name).toBeTruthy();
    }
  });
});

describe('getTestKitForStoryboard', () => {
  it('returns undefined for unknown storyboard', () => {
    expect(getTestKitForStoryboard('nonexistent_id_xyz')).toBeUndefined();
  });

  it('resolves to a kit when a storyboard declares prerequisites.test_kit', () => {
    const summaries = listStoryboards();
    for (const summary of summaries) {
      const sb = getStoryboard(summary.id);
      if (!sb?.prerequisites?.test_kit) continue;
      const kit = getTestKitForStoryboard(sb.id);
      expect(kit).toBeDefined();
      expect(kit!.id).toBeTruthy();
      return; // one positive case is enough to cover the resolver path
    }
    throw new Error('Expected at least one storyboard to declare prerequisites.test_kit');
  });

  // adcp#6735 — the mode-gate storyboard's declared kit must resolve WITH its
  // auth block: the hosted call sites pre-populate options.test_kit from this
  // resolver, and withHostedAuthTestKit's !nextAuth.api_key guard relies on
  // the kit carrying the credential to no-op the run-auth bearer substitution.
  it('resolves the mode-gate kit with its live credential', () => {
    const kit = getTestKitForStoryboard('comply_controller_mode_gate');
    expect(kit).toBeDefined();
    const auth = kit!.auth as { api_key?: string } | undefined;
    expect(auth?.api_key).toBeTruthy();
  });

  it('resolves a storyboard kit from the selected compliance target', () => {
    const target = hostedComplianceTarget('3.1');
    const options = hostedComplianceOptions(target);
    const kit = getTestKitForStoryboard('media_buy_seller/canonical_formats', options);

    expect(kit?.id).toBe('acme_outdoor');
    const auth = kit!.auth as { api_key?: string } | undefined;
    expect(auth?.api_key).toBeTruthy();
  });
});

describe('wrapper contract', () => {
  it('StoryboardSummary type is structurally usable', () => {
    const [first] = listStoryboards();
    const summary: StoryboardSummary = first;
    expect(typeof summary.phase_count).toBe('number');
    expect(typeof summary.step_count).toBe('number');
  });

  it('uses the hosted badge-eligible compliance bundle by default', () => {
    const target = hostedComplianceTarget();
    const index = loadComplianceIndex(hostedComplianceOptions(target));
    expect(index.adcp_version).toBe(DEFAULT_HOSTED_COMPLIANCE_VERSION);
    expect(DEFAULT_HOSTED_COMPLIANCE_VERSION).toBe('3.0.28');
    expect(DEFAULT_HOSTED_COMPLIANCE_LINE).toBe('3.0');
    expect(HOSTED_FULL_COMPLIANCE_TIMEOUT_MS).toBe(600_000);
    expect(HOSTED_INTERACTIVE_COMPLIANCE_TIMEOUT_MS).toBe(1_800_000);
    expect(target.requested).toBe(DEFAULT_HOSTED_COMPLIANCE_LINE);
    expect(target.version).toBe(DEFAULT_HOSTED_COMPLIANCE_VERSION);
    expect(target.version).toMatch(/^3\.0\.\d+$/);
    expect(isDefaultHostedComplianceTarget(target)).toBe(true);
  });

  it('resolves compliance target aliases against checked-in caches', () => {
    const stable = hostedComplianceTarget('3.0');
    expect(stable.requested).toBe('3.0');
    expect(stable.version).toBe('3.0.28');
    expect(stable.version).toMatch(/^3\.0\.\d+$/);

    const beta = hostedComplianceTarget('3.1-beta');
    expect(beta.requested).toBe('3.1-beta');
    expect(beta.version).toMatch(/^3\.1\.0-beta\.\d+$/);

    const rc = hostedComplianceTarget('3.1-rc');
    expect(rc.requested).toBe('3.1-rc');
    expect(rc.version).toMatch(/^3\.1\.0-rc\.\d+$/);

    const wireRc = hostedComplianceTarget('3.1-rc.4');
    expect(wireRc.requested).toBe('3.1-rc.4');
    expect(wireRc.version).toBe('3.1.0-rc.4');
  });

  it('keeps explicit beta targets diagnostic-only', () => {
    expect(isDefaultHostedComplianceTarget(hostedComplianceTarget('3.0'))).toBe(true);
    expect(isDefaultHostedComplianceTarget(hostedComplianceTarget('3.1-beta'))).toBe(false);
    expect(badgeEligibleVersionsForHostedComplianceTarget(hostedComplianceTarget('3.0'))).toEqual(['3.0']);
    expect(badgeEligibleVersionsForHostedComplianceTarget(hostedComplianceTarget('3.1-beta'))).toEqual([]);
  });

  it('recognizes badge-eligible line targets advertised by the agent', () => {
    const stableLine = hostedComplianceTarget('3.0');
    const exactHistoricalCache = hostedComplianceTarget('3.0.5');

    expect(badgeEligibleVersionsForHostedComplianceTarget(stableLine)).toEqual(['3.0']);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.0'], stableLine)).toBe(true);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.0.5'], stableLine)).toBe(true);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.1'], stableLine)).toBe(false);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.0-beta.1'], stableLine)).toBe(false);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(undefined, stableLine)).toBe(false);

    expect(isDefaultHostedComplianceTarget(exactHistoricalCache)).toBe(false);
    expect(badgeEligibleVersionsForHostedComplianceTarget(exactHistoricalCache)).toEqual([]);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.0.5'], exactHistoricalCache)).toBe(false);
  });

  it('selects the highest hosted target advertised by the agent', () => {
    // 3.3 is newest first: its stable alias resolves now that 3.3.x is
    // registered in published-versions.json, ahead of its prerelease aliases.
    expect(hostedComplianceTargetPreference().map(t => t.requested)).toEqual([
      '3.3',
      '3.3-rc',
      '3.3-beta',
      '3.2',
      '3.1',
      '3.1-rc',
      '3.1-beta',
      '3.0',
    ]);

    // 3.2 GA: stable 3.2 wins over 3.1, and a 3.2 prerelease pin stays on
    // that prerelease instead of being upgraded to the GA bundle.
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1', '3.2']).requested).toBe('3.2');
    const latestRegistered32 = highestRegisteredComplianceVersion(/^3\.2\.\d+$/);
    const latestRegistered31 = highestRegisteredComplianceVersion(/^3\.1\.\d+$/);
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1', '3.2']).version).toBe(latestRegistered32);
    // The 3.2.0 prereleases left hosted grading once 3.2 shipped, so a pin to
    // one falls back to the canonical 3.0 target instead of being upgraded.
    expect(selectHostedComplianceTargetForSupportedVersions(['3.2-rc.7']).requested).toBe('3.0');
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.1', '3.2']).version).toBe(latestRegistered32);
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.1', '3.2-rc.7']).version).toBe(latestRegistered31);

    // 3.3 GA: an agent advertising 3.3 alongside older lines grades on the
    // newest registered 3.3.x patch, in preferred and canonical selection.
    const latestRegistered33 = highestRegisteredComplianceVersion(/^3\.3\.\d+$/);
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1', '3.2', '3.3']).requested).toBe('3.3');
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1', '3.2', '3.3']).version).toBe(latestRegistered33);
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1', '3.2', '3.3']).version).toBe(latestRegistered33);
    expect(selectHostedComplianceTargetForSupportedVersions(['3.3']).requested).toBe('3.3');
    // A pin to the retained 3.3 release candidate grades the 3.3.0-rc.3 bundle
    // in preferred selection and falls back to 3.0 in canonical selection.
    expect(selectHostedComplianceTargetForSupportedVersions(['3.3-rc.3']).version).toBe('3.3.0-rc.3');
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.3-rc.3']).requested).toBe('3.0');
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.2', '3.3-rc.2']).version).toBe(latestRegistered32);

    expect(selectHostedComplianceTargetForSupportedVersions(['3.0']).requested).toBe('3.0');
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1-beta.7']).requested).toBe('3.1-beta');
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1-rc.4']).requested).toBe('3.1-rc.4');
    // 3.1.0-beta.7 is the only 3.1 beta bundle still hosted; exact pins to it
    // resolve to that bundle whether or not the agent also advertises 3.0.
    expect(selectHostedComplianceTargetForSupportedVersions(['3.1-beta.7']).version).toBe('3.1.0-beta.7');
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1-beta.7']).version).toBe('3.1.0-beta.7');
    // Retired beta checkpoints are no longer hosted, so an agent pinned only to
    // one falls back to the canonical 3.0 target instead of being upgraded.
    expect(selectHostedComplianceTargetForSupportedVersions(['3.1-beta.5']).requested).toBe('3.0');
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1-beta.5']).requested).toBe('3.0');
    expect(selectHostedComplianceTargetForSupportedVersions(['3.0', '3.1-rc.4']).requested).toBe('3.1-rc.4');
    expect(selectHostedComplianceTargetForSupportedVersions(['3.1']).requested).toBe('3.1');
    expect(selectHostedComplianceTargetForSupportedVersions(undefined).requested).toBe('3.0');

    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1-rc.4']).requested).toBe('3.0');
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.1-rc.4']).requested).toBe('3.1-rc.4');
  });

  it('caps hosted aliases at explicitly registered released compliance bundles', () => {
    // The release `version` script registers each new patch in
    // static/compliance/published-versions.json, and a forward merge carries a
    // maintenance line's registration onto main, so the alias legitimately
    // moves. Expect the highest registered version per channel rather than a
    // literal, and pin a floor so the manifest cannot silently lose a hosted
    // release.
    const aliases: Array<{ alias: string; channel: RegExp; floor: string }> = [
      { alias: '3.0', channel: /^3\.0\.\d+$/, floor: '3.0.28' },
      { alias: '3.1', channel: /^3\.1\.\d+$/, floor: '3.1.34' },
      { alias: '3.2', channel: /^3\.2\.\d+$/, floor: '3.2.13' },
      { alias: '3.3', channel: /^3\.3\.\d+$/, floor: '3.3.6' },
      { alias: '3.1-beta', channel: /^3\.1\.0-beta\.\d+$/, floor: '3.1.0-beta.7' },
      { alias: '3.1-rc', channel: /^3\.1\.0-rc\.\d+$/, floor: '3.1.0-rc.14' },
      { alias: '3.3-beta', channel: /^3\.3\.0-beta\.\d+$/, floor: '3.3.0-beta.6' },
      { alias: '3.3-rc', channel: /^3\.3\.0-rc\.\d+$/, floor: '3.3.0-rc.3' },
    ];
    for (const retired of ['3.2-rc', '3.2-beta', '3.2-rc.7']) {
      expect(() => hostedComplianceTarget(retired), retired).toThrow();
    }
    const checkedIn = checkedInComplianceBundles();
    const cappedAliases: string[] = [];
    for (const { alias, channel, floor } of aliases) {
      const ceiling = highestRegisteredComplianceVersion(channel);
      expect(compareReleaseVersions(ceiling, floor), alias).toBeGreaterThanOrEqual(0);
      expect(hostedComplianceTarget(alias).version, alias).toBe(ceiling);
      if (checkedIn.some(version => channel.test(version) && compareReleaseVersions(version, ceiling) > 0)) {
        cappedAliases.push(alias);
      }
    }
    // A newer checked-in bundle that is not registered (3.1.0-rc.15 when this
    // was written) proves the cap is exercised: an alias that resolved to the
    // newest bundle on disk would fail above.
    expect(cappedAliases.length).toBeGreaterThan(0);
    expect(hostedComplianceTarget('3.2.2').version).toBe('3.2.2');
    expect(hostedComplianceTarget('3.2.3').version).toBe('3.2.3');
    expect(hostedComplianceTarget('3.2.4').version).toBe('3.2.4');
    expect(hostedComplianceTarget('3.1.27').version).toBe('3.1.27');
    expect(() => hostedComplianceTarget('3.2.0')).toThrow(/not available from a published/);
    expect(() => hostedComplianceTarget('3.1.12')).toThrow(/not available from a published/);
    // 3.1.28's records are on main, but the hosted 3.1 alias moved straight
    // from 3.1.27 to 3.1.29, so 3.1.28 is not a hosted grading target.
    expect(() => hostedComplianceTarget('3.1.28')).toThrow(/not available from a published/);
    expect(() => hostedComplianceTarget('3.1-rc.15')).toThrow(/not available from a published/);
  });

  it('loads the released 3.0.28 bundle with the pinned hosted SDK', () => {
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0']);
    const options = hostedComplianceOptions(target);

    expect(target.requested).toBe('3.0');
    expect(target.version).toBe('3.0.28');
    expect(options.complianceDir).toMatch(/\/dist\/compliance\/3\.0\.28$/);
    expect(options.schemaRoot).toMatch(/\/dist\/schemas\/3\.0\.28$/);
    expect(loadComplianceIndex(options).adcp_version).toBe('3.0.28');
  });

  // #7908 backported `depends_on: []` onto the three deterministic_testing
  // phases that establish their own state. Without it the 3.0.x runner falls
  // back to "depend on all prior phases", so a seller with no Sponsored
  // Intelligence loses deterministic_delivery and deterministic_budget to a
  // prerequisite_failed cascade behind deterministic_session's missing
  // si_initiate_session (#7824). The backport exists only from 3.0.28, so this
  // asserts the hosted 3.0 alias resolves to a bundle that carries it — the
  // runner behaviour itself is graded by the 3.0-compat storyboard matrix.
  it('grades hosted 3.0 on a bundle whose deterministic_testing phases are independent', () => {
    const options = hostedComplianceOptions(hostedComplianceTarget('3.0'));
    const storyboard = getComplianceStoryboardById('deterministic_testing', options);

    for (const phaseId of ['deterministic_session', 'deterministic_delivery', 'deterministic_budget']) {
      const phase = storyboard.phases.find(item => item.id === phaseId);
      expect(phase, `${phaseId} is missing from the hosted 3.0 deterministic_testing storyboard`).toBeDefined();
      expect(phase?.depends_on, `${phaseId} must declare no prior-phase dependency`).toEqual([]);
    }
  });

  it('loads the current released 3.1 bundle with the pinned hosted SDK', () => {
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1']);
    const options = hostedComplianceOptions(target);

    expect(target.requested).toBe('3.1');
    expect(target.version).toBe(highestRegisteredComplianceVersion(/^3\.1\.\d+$/));
    expect(options.complianceDir).toBe(resolve('dist/compliance', target.version));
    expect(options.schemaRoot).toBe(resolve('dist/schemas', target.version));
    expect(loadComplianceIndex(options).adcp_version).toBe(target.version);
  });

  it.each([
    ['3.1.29', /\/dist\/compliance\/3\.1\.29$/, /\/dist\/schemas\/3\.1\.29$/],
    ['3.2.1', /\/dist\/compliance\/3\.2\.1$/, /\/dist\/schemas\/3\.2\.1$/],
    ['3.2.2', /\/dist\/compliance\/3\.2\.2$/, /\/dist\/schemas\/3\.2\.2$/],
    ['3.2.3', /\/dist\/compliance\/3\.2\.3$/, /\/dist\/schemas\/3\.2\.3$/],
    ['3.2.4', /\/dist\/compliance\/3\.2\.4$/, /\/dist\/schemas\/3\.2\.4$/],
    ['3.2.5', /\/dist\/compliance\/3\.2\.5$/, /\/dist\/schemas\/3\.2\.5$/],
  ] as const)('loads the explicitly pinned %s bundle with the hosted SDK', (version, complianceDir, schemaRoot) => {
    const target = hostedComplianceTarget(version);
    const options = hostedComplianceOptions(target);

    expect(target.requested).toBe(version);
    expect(target.version).toBe(version);
    expect(options.complianceDir).toMatch(complianceDir);
    expect(options.schemaRoot).toMatch(schemaRoot);
    expect(loadComplianceIndex(options).adcp_version).toBe(version);
  });

  it('uses canonical hosted targets without silently upgrading 3.0-only agents', () => {
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0']).requested).toBe('3.0');
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1-rc.6']).requested).toBe('3.0');
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.1']).requested).toBe('3.1');
    const rc6Target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.1-rc.6']);
    expect(rc6Target.version).toBe('3.1.0-rc.6');
  });

  it('requires agents to advertise non-3.0 hosted targets before selecting them', () => {
    const stableTarget = hostedComplianceTarget('3.1');
    const rcTarget = hostedComplianceTarget('3.1-rc');
    const latestRcWireVersion = rcTarget.version.replace(/^([0-9]+\.[0-9]+)\.0-/, '$1-');
    expect(agentAdvertisesHostedComplianceTarget(['3.0'], stableTarget)).toBe(false);
    expect(agentAdvertisesHostedComplianceTarget(['3.1'], stableTarget)).toBe(true);
    expect(agentAdvertisesHostedComplianceTarget(['3.1-rc.6'], stableTarget)).toBe(false);
    expect(agentAdvertisesHostedComplianceTarget(['3.0'], rcTarget)).toBe(false);
    expect(agentAdvertisesHostedComplianceTarget(undefined, rcTarget)).toBe(false);
    expect(agentAdvertisesHostedComplianceTarget(['3.0', latestRcWireVersion], rcTarget)).toBe(true);
  });

  it('does not treat an unconfirmed fallback target as badge eligible', () => {
    const stable = hostedComplianceTarget('3.0');

    expect(badgeEligibleVersionsForTargetSelection({ target: stable, confirmed: false, source: 'default' })).toEqual([]);
    expect(badgeEligibleVersionsForTargetSelection(
      { target: stable, confirmed: false, source: 'stored' },
      { adcp_supported_versions: ['3.0'] },
    )).toEqual(['3.0']);
    expect(badgeEligibleVersionsForTargetSelection(
      { target: stable, confirmed: false, source: 'explicit' },
      { adcp_supported_versions: ['3.0'] },
    )).toEqual(['3.0']);
    expect(badgeEligibleVersionsForTargetSelection(
      { target: stable, confirmed: true, source: 'live', supportedVersions: ['3.0'] },
    )).toEqual(['3.0']);
    expect(badgeEligibleVersionsForTargetSelection(
      { target: stable, confirmed: true, source: 'live', supportedVersions: ['3.0'] },
      { adcp_supported_versions: ['3.1'] },
    )).toEqual([]);
  });

  it('lets the live run profile supersede a stored compliance target before publication', () => {
    const stable = hostedComplianceTarget('3.0');
    const storedSelection = { target: stable, confirmed: false, source: 'stored' as const };

    expect(selectedComplianceTargetMatchesObservedProfile(
      storedSelection,
      { adcp_supported_versions: ['3.0'] },
    )).toBe(true);
    expect(selectedComplianceTargetMatchesObservedProfile(
      storedSelection,
      { adcp_supported_versions: ['3.1'] },
    )).toBe(false);

    const liveSelection = { target: stable, confirmed: true, source: 'live' as const };
    expect(selectedComplianceTargetMatchesObservedProfile(
      liveSelection,
      { adcp_supported_versions: ['3.0'] },
    )).toBe(true);
    expect(selectedComplianceTargetMatchesObservedProfile(
      liveSelection,
      { adcp_supported_versions: ['3.1'] },
    )).toBe(false);
    // A range-confirmed selection still needs the run to list that range.
    expect(selectedComplianceTargetMatchesObservedProfile(
      liveSelection,
      { adcp_major_versions: [3] },
    )).toBe(false);
  });

  it('keeps a 3.0-only selection while the run still answers as AdCP 3 without versions', () => {
    const stable = hostedComplianceTarget('3.0');
    const selection = { target: stable, confirmed: true, source: 'live' as const, adcp3_0Only: true as const };

    expect(selectedComplianceTargetMatchesObservedProfile(
      selection,
      { adcp_major_versions: [3], adcp_version: 'v3' },
    )).toBe(true);
    expect(selectedComplianceTargetMatchesObservedProfile(
      selection,
      { adcp_supported_versions: ['3.0'] },
    )).toBe(true);
    // Newer evidence that contradicts the 3.0-only answer supersedes it.
    expect(selectedComplianceTargetMatchesObservedProfile(
      selection,
      { adcp_supported_versions: ['3.1'] },
    )).toBe(false);
    expect(selectedComplianceTargetMatchesObservedProfile(
      selection,
      { capabilities_probe_error: 'connect ECONNREFUSED' },
    )).toBe(false);
    expect(selectedComplianceTargetMatchesObservedProfile(selection, undefined)).toBe(false);
  });

  describe('3.0 badges for agents that serve only AdCP 3.0', () => {
    const stable = hostedComplianceTarget('3.0');
    const adcp3_0Only = { target: stable, confirmed: true, source: 'live' as const, adcp3_0Only: true as const };
    // What a 3.0-only agent returns: an AdCP 3 answer without supported_versions.
    const answeredAs3_0 = { adcp_major_versions: [3], adcp_version: 'v3' };

    it('lets a trusted 3.0-only grade update the 3.0 badge', () => {
      expect(isTrustedAdcp3_0OnlyGrade(adcp3_0Only, answeredAs3_0)).toBe(true);
      expect(badgeEligibleVersionsForTargetSelection(adcp3_0Only, answeredAs3_0)).toEqual(['3.0']);
    });

    it('never lets an untrusted, stored or explicit selection qualify as 3.0-only', () => {
      for (const source of ['default', 'stored', 'explicit'] as const) {
        const selection = { ...adcp3_0Only, source };
        expect(isTrustedAdcp3_0OnlyGrade(selection, answeredAs3_0)).toBe(false);
        expect(badgeEligibleVersionsForTargetSelection(selection, answeredAs3_0)).toEqual([]);
      }
      const unconfirmed = { ...adcp3_0Only, confirmed: false };
      expect(badgeEligibleVersionsForTargetSelection(unconfirmed, answeredAs3_0)).toEqual([]);
      // The ordinary live selection of an agent that lists no versions is unchanged.
      const plainLive = { target: stable, confirmed: true, source: 'live' as const };
      expect(badgeEligibleVersionsForTargetSelection(plainLive, answeredAs3_0)).toEqual([]);
    });

    it('requires the completed run to answer as AdCP 3 again', () => {
      expect(badgeEligibleVersionsForTargetSelection(adcp3_0Only, undefined)).toEqual([]);
      expect(badgeEligibleVersionsForTargetSelection(
        adcp3_0Only,
        { capabilities_probe_error: 'connect ECONNREFUSED' },
      )).toEqual([]);
      expect(badgeEligibleVersionsForTargetSelection(adcp3_0Only, { adcp_major_versions: [4] })).toEqual([]);
    });

    it('never yields a 3.1+ badge from 3.0-only evidence', () => {
      for (const line of SUPPORTED_BADGE_VERSIONS.filter(version => version !== '3.0')) {
        const newer = hostedComplianceTarget(line);
        const forged = { target: newer, confirmed: true, source: 'live' as const, adcp3_0Only: true as const };
        expect(isTrustedAdcp3_0OnlyGrade(forged, answeredAs3_0)).toBe(false);
        expect(badgeEligibleVersionsForTargetSelection(forged, answeredAs3_0)).toEqual([]);
        expect(badgeEligibleVersionsForGradedTarget(newer, undefined, { adcp3_0Only: true })).toEqual([]);
        expect(badgeEligibleVersionsForGradedTarget(newer, [], { adcp3_0Only: true })).toEqual([]);
      }
      expect(badgeEligibleVersionsForGradedTarget(stable, undefined, { adcp3_0Only: true })).toEqual(['3.0']);
      expect(badgeEligibleVersionsForGradedTarget(stable, undefined)).toEqual([]);
      expect(badgeEligibleVersionsForGradedTarget(hostedComplianceTarget('3.0.5'), undefined, { adcp3_0Only: true }))
        .toEqual([]);
    });

    it('follows the listed range once the agent lists supported versions', () => {
      expect(isTrustedAdcp3_0OnlyGrade(adcp3_0Only, { adcp_supported_versions: ['3.0'] })).toBe(false);
      expect(badgeEligibleVersionsForTargetSelection(adcp3_0Only, { adcp_supported_versions: ['3.0'] }))
        .toEqual(['3.0']);
      expect(badgeEligibleVersionsForTargetSelection(adcp3_0Only, { adcp_supported_versions: ['3.1'] }))
        .toEqual([]);
      // Stored evidence too: the listed range decides, whatever the provenance says.
      expect(badgeEligibleVersionsForGradedTarget(stable, ['3.1'], { adcp3_0Only: true })).toEqual([]);
      expect(badgeEligibleVersionsForGradedTarget(stable, ['3.0', '3.1'], { adcp3_0Only: true })).toEqual(['3.0']);
    });

    it('leaves agents with stored or listed versions on the existing rule', () => {
      const listed = { target: hostedComplianceTarget('3.1'), confirmed: true, source: 'live' as const, supportedVersions: ['3.1'] };
      expect(badgeEligibleVersionsForTargetSelection(listed, { adcp_supported_versions: ['3.1'] })).toEqual(['3.1']);
      expect(badgeEligibleVersionsForTargetSelection(listed, { adcp_supported_versions: ['3.0'] })).toEqual([]);
      expect(badgeEligibleVersionsForGradedTarget(hostedComplianceTarget('3.1'), ['3.1'])).toEqual(['3.1']);
      expect(badgeEligibleVersionsForGradedTarget(hostedComplianceTarget('3.1'), ['3.0'])).toEqual([]);
    });

    it('records the 3.0-only grade on the run provenance, and nothing else', () => {
      const provenance = complianceRunProvenance({ adcp_version: stable.version, agent_profile: undefined });

      const trusted = { provenance_json: { ...provenance } };
      expect(recordAdcp3_0OnlyGradeProvenance(trusted, adcp3_0Only, answeredAs3_0)).toBe(true);
      expect(trusted.provenance_json).toEqual({ ...provenance, adcp3_0_only: true });

      const listed = { provenance_json: { ...provenance } };
      expect(recordAdcp3_0OnlyGradeProvenance(listed, adcp3_0Only, { adcp_supported_versions: ['3.0'] })).toBe(false);
      expect(listed.provenance_json).toEqual(provenance);

      const untrusted = { provenance_json: { ...provenance } };
      expect(recordAdcp3_0OnlyGradeProvenance(
        untrusted,
        { ...adcp3_0Only, source: 'default' },
        answeredAs3_0,
      )).toBe(false);
      expect(untrusted.provenance_json).not.toHaveProperty('adcp3_0_only');
    });
  });

  it('rejects unsupported compliance targets before path resolution', () => {
    expect(() => hostedComplianceTarget('../3.0.12')).toThrow(/Unsupported AdCP compliance target/);
    expect(() => hostedComplianceTarget('3.1-latest')).toThrow(/Unsupported AdCP compliance target/);
  });

  it('canonicalizes alias versions passed through SDK option helpers', () => {
    const target = hostedComplianceTarget('3.0');
    const options = withHostedComplianceOptions({ version: '3.0' }, target);
    expect(options.version).toBe(target.version);
    expect(options.complianceDir).toContain(target.version);
  });

  it.each(['3.1.18', '3.1.20', '3.1.22', '3.1.23', '3.1.24'])('keeps exact stable target %s pinned for capability discovery', (version) => {
    const target = hostedComplianceTarget(version);
    const options = withHostedTestOptions({}, target);

    expect(target.version).toBe(version);
    expect(options.adcpVersion).toBe(version);
  });

  it('threads bearer auth into the hosted runtime test kit', () => {
    const options = withHostedAuthTestKit({
      auth: { type: 'bearer', token: 'secret-token' },
    });

    expect(options.test_kit?.auth?.api_key).toBe('secret-token');
    expect(options.test_kit?.auth?.probe_task).toBe('list_creatives');
  });

  // adcp#6735 — the load-bearing guard for declared-kit pre-population: when
  // the call site placed the storyboard-declared kit (with its own api_key)
  // into options.test_kit, the run-auth bearer must NOT substitute over it.
  it('does not substitute the run bearer over a pre-populated declared kit credential', () => {
    const declaredKit = getTestKitForStoryboard('comply_controller_mode_gate');
    expect(declaredKit).toBeDefined();
    const options = withHostedAuthTestKit({
      test_kit: declaredKit,
      auth: { type: 'bearer', token: 'seller-run-bearer' },
    });

    const declaredKey = (declaredKit!.auth as { api_key?: string }).api_key;
    expect(declaredKey).toBeTruthy();
    expect(options.test_kit?.auth?.api_key).toBe(declaredKey);
    expect(options.test_kit?.auth?.api_key).not.toBe('seller-run-bearer');
  });

  it('threads hosted static fixture auth into the runtime test kit when no operator auth is supplied', () => {
    const apiKey = hostedStaticApiKeyForProfile({
      tools: ['get_adcp_capabilities', 'get_products'],
      supported_protocols: ['media_buy'],
    });
    const options = withHostedAuthTestKit({}, 'list_creatives', apiKey);

    expect(options.test_kit?.auth?.api_key).toBe('demo-acme-outdoor-v1');
    expect(options.test_kit?.auth?.probe_task).toBe('list_creatives');
  });

  it('does not override operator bearer auth with hosted static fixture auth', () => {
    const options = withHostedAuthTestKit({
      auth: { type: 'bearer', token: 'secret-token' },
    }, 'list_creatives', 'demo-acme-outdoor-v1');

    expect(options.auth).toEqual({ type: 'bearer', token: 'secret-token' });
    expect(options.test_kit?.auth?.api_key).toBe('secret-token');
  });

  it('does not override operator basic auth with hosted static fixture auth', () => {
    const options = withHostedAuthTestKit({
      auth: { type: 'basic', username: 'agent-user', password: 'agent-pass' },
    }, 'list_creatives', 'demo-acme-outdoor-v1');

    expect((options.test_kit?.auth as any)?.basic).toEqual({
      username: 'agent-user',
      password: 'agent-pass',
    });
    expect(options.test_kit?.auth?.api_key).toBeUndefined();
  });

  it('selects hosted static fixture auth from the discovered protocol profile', () => {
    expect(hostedStaticApiKeyForProfile({
      supported_protocols: ['media_buy'],
    })).toBe('demo-acme-outdoor-v1');
    expect(hostedStaticApiKeyForProfile({
      supported_protocols: ['signals'],
    })).toBe('demo-nova-motors-v1');
    expect(hostedStaticApiKeyForProfile({
      supported_protocols: ['unknown'],
    })).toBeUndefined();
  });

  it('threads Basic auth into the hosted runtime test kit', () => {
    const options = withHostedAuthTestKit({
      auth: { type: 'basic', username: 'agent-user', password: 'agent-pass' },
    });

    expect((options.test_kit?.auth as any)?.basic).toEqual({
      username: 'agent-user',
      password: 'agent-pass',
    });
    expect(options.test_kit?.auth?.probe_task).toBe('list_creatives');
  });

  it('selects a hosted auth probe task from the discovered agent profile', () => {
    expect(hostedAuthProbeTaskForProfile({
      tools: ['get_adcp_capabilities', 'get_media_buy_delivery'],
      supported_protocols: ['media_buy'],
    })).toBe('get_media_buy_delivery');

    expect(hostedAuthProbeTaskForProfile({
      tools: ['get_adcp_capabilities', 'get_signals'],
      supported_protocols: ['signals'],
    })).toBe('get_signals');

    expect(hostedAuthProbeTaskForProfile({
      tools: ['get_adcp_capabilities', 'list_content_standards'],
      supported_protocols: ['governance'],
    })).toBe('list_content_standards');

    expect(hostedAuthProbeTaskForProfile({
      tools: ['get_adcp_capabilities', 'unknown_read'],
      supported_protocols: ['unknown'],
    })).toBe('list_creatives');
  });

  it('does not let explicit beta targets run for sellers advertising only the future stable line', () => {
    const defaultTarget = hostedComplianceTarget('3.0');
    const betaTarget = hostedComplianceTarget('3.1-beta');

    expect(isComplianceVersionSupported(defaultTarget.version, ['3.0'])).toBe(true);

    const rawTarget = hostedComplianceTarget('3.0');
    const rawResolve = () => resolveStoryboardsForCapabilities({
      supported_versions: ['3.0'],
    }, hostedComplianceOptions(rawTarget));
    expect(rawResolve).not.toThrow();

    const target = hostedComplianceTarget('3.0');
    const caps = {
      supported_versions: ['3.0'],
    };
    const resolved = resolveStoryboardsForCapabilities({
      supported_versions: caps.supported_versions,
    }, hostedComplianceOptions(target));
    expect(resolved.storyboards.length).toBeGreaterThan(0);

    const betaResolveWithStableOnly = () => resolveStoryboardsForCapabilities({
      supported_versions: ['3.1'],
    }, hostedComplianceOptions(betaTarget));
    if (/-/.test(betaTarget.version)) {
      expect(betaResolveWithStableOnly).toThrow(/not supported by this seller/);
    } else {
      expect(betaResolveWithStableOnly).not.toThrow();
    }
  });
});

describe('compareAdcpVersions', () => {
  it('returns 0 for equal versions', () => {
    expect(compareAdcpVersions('3.0', '3.0')).toBe(0);
    expect(compareAdcpVersions('3.10', '3.10')).toBe(0);
  });

  it('returns negative when a < b', () => {
    expect(compareAdcpVersions('3.0', '3.1')).toBeLessThan(0);
    expect(compareAdcpVersions('3.0', '4.0')).toBeLessThan(0);
  });

  it('returns positive when a > b', () => {
    expect(compareAdcpVersions('3.1', '3.0')).toBeGreaterThan(0);
    expect(compareAdcpVersions('4.0', '3.99')).toBeGreaterThan(0);
  });

  it('compares minors numerically (the fix that motivated this helper)', () => {
    // String compare would say '3.10' < '3.2' (lex) — wrong.
    expect(compareAdcpVersions('3.10', '3.2')).toBeGreaterThan(0);
    expect(compareAdcpVersions('3.2', '3.10')).toBeLessThan(0);
  });

  it('compares double-digit majors numerically', () => {
    expect(compareAdcpVersions('10.0', '3.0')).toBeGreaterThan(0);
    expect(compareAdcpVersions('3.99', '10.0')).toBeLessThan(0);
  });

  it('treats prereleases as part of their target compliance feature line', () => {
    expect(compareAdcpVersions('3.2', '3.2-beta.2')).toBe(0);
    expect(compareAdcpVersions('3.2-beta.2', '3.2')).toBe(0);
    expect(compareAdcpVersions('3.2-beta.2', '3.1')).toBeGreaterThan(0);
    expect(compareAdcpVersions('3.1', '3.2-beta.2')).toBeLessThan(0);
  });

  it('accepts exact stable and prerelease patch versions', () => {
    expect(compareAdcpVersions('3.1', '3.1.18')).toBe(0);
    expect(compareAdcpVersions('3.2.0-beta.9', '3.2')).toBe(0);
    expect(compareAdcpVersions('3.2.0-beta.9', '3.1.99')).toBeGreaterThan(0);
  });

  it('treats malformed values as 0.0 (sort first, fail loudly elsewhere)', () => {
    // Defensive: malformed values should not crash the comparator. The DB
    // CHECK constraint ensures they never reach the comparator in
    // production; this guards a debugging path.
    expect(compareAdcpVersions('garbage', '3.0')).toBeLessThan(0);
    expect(compareAdcpVersions('3.0', '')).toBeGreaterThan(0);
  });
});

describe('getStoryboardsForVersion', () => {
  it('keeps exact stable snapshots pinned while line aliases advance', () => {
    const frozen = getStoryboardsForVersion('3.1.18');
    const current = getStoryboardsForVersion('3.1');
    expect(frozen).toHaveLength(122);
    expect(frozen.every(storyboard => storyboard.adcp_version === '3.1.18')).toBe(true);
    expect(current.every(storyboard => storyboard.adcp_version === hostedComplianceTarget('3.1').version)).toBe(true);
    for (const id of [
      'media_buy_seller/canonical_custom_formats',
      'media_buy_seller/canonical_experimental_formats',
      'media_buy_seller/product_filter_behavior',
    ]) {
      expect(current.some(storyboard => storyboard.id === id)).toBe(true);
      expect(frozen.some(storyboard => storyboard.id === id)).toBe(false);
    }
    expect(getStoryboardsForVersion('3.2.0-beta.9').length).toBe(
      getStoryboardsForVersion('3.2-beta.9').length,
    );
  });

  it('returns every storyboard when target is the highest supported version', () => {
    const all = getAllStoryboards();
    const highestIntroduced = all.reduce((highest, sb) => {
      if (!sb.introduced_in) return highest;
      return compareAdcpVersions(sb.introduced_in, highest) > 0 ? sb.introduced_in : highest;
    }, '3.0');
    const forHighest = getStoryboardsForVersion(highestIntroduced);
    expect(forHighest.length).toBe(all.length);
  });

  it('omits storyboards with introduced_in above the target', () => {
    // Synthetic check: build the same filter logic against a fake catalog
    // since no current storyboard has introduced_in set. The behavior we
    // care about is the contract — we re-test it via the comparator.
    const sb = getAllStoryboards()[0];
    expect(sb).toBeDefined();
    // If we were to add introduced_in: '3.1' to this storyboard, a 3.0
    // target would skip it. The filter is `introduced_in <= target`.
    const target = '3.0';
    const introducedIn = '3.1';
    expect(compareAdcpVersions(introducedIn, target)).toBeGreaterThan(0);
    // Real assertion using the same predicate the function uses:
    const wouldKeep = compareAdcpVersions(introducedIn, target) <= 0;
    expect(wouldKeep).toBe(false);
  });

  it('keeps storyboards with introduced_in equal to or below the target', () => {
    expect(compareAdcpVersions('3.0', '3.0') <= 0).toBe(true);
    expect(compareAdcpVersions('3.0', '3.1') <= 0).toBe(true);
  });

  it('getStoryboardIdsForVersion returns the same length as getStoryboardsForVersion', () => {
    expect(getStoryboardIdsForVersion('3.0').length).toBe(getStoryboardsForVersion('3.0').length);
  });

  it('does not reuse the 3.0 cache for 3.1 stable-line aliases', () => {
    const storyboards = getStoryboardsForVersion('3.1');
    expect(storyboards.length).toBeGreaterThan(0);
    expect(storyboards.every(storyboard => storyboard.adcp_version?.startsWith('3.1.'))).toBe(true);
  });
});
