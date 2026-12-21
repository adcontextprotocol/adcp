import { describe, expect, it } from 'vitest';
import {
  agentAdvertisesBadgeEligibleHostedComplianceTarget,
  badgeEligibleVersionsForHostedComplianceTarget,
  hostedComplianceTarget,
  selectCanonicalHostedComplianceTargetForSupportedVersions,
  selectHostedComplianceTargetForSupportedVersions,
} from '../server/src/services/hosted-compliance-version.js';

function compareSemver(a: string, b: string): number {
  const [aMajor, aMinor, aPatch] = a.split('.').map(Number);
  const [bMajor, bMinor, bPatch] = b.split('.').map(Number);
  return aMajor - bMajor || aMinor - bMinor || aPatch - bPatch;
}

describe('hosted compliance target selection', () => {
  it('grades the 3.2 GA bundle when an agent advertises 3.2 alongside older lines', () => {
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1', '3.2']);

    expect(target.requested).toBe('3.2');
    expect(target.version).toMatch(/^3\.2\.[1-9]\d*$/);
    expect(target.version).toBe(hostedComplianceTarget('3.2').version);
  });

  it('grades the 3.2 GA bundle when an agent advertises patch-form 3.2.1', () => {
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.1', '3.2.1']);

    expect(target.requested).toBe('3.2');
    expect(target.version).toBe(hostedComplianceTarget('3.2').version);
  });

  it('prefers the 3.2 GA bundle over a 3.2 prerelease in preferred selection', () => {
    const target = selectHostedComplianceTargetForSupportedVersions(['3.1', '3.2']);

    expect(target.requested).toBe('3.2');
    expect(target.version).not.toContain('-');
  });

  // The "3.3" alias resolves to the newest 3.3.x patch that is both
  // registered in published-versions.json and bundled in dist/compliance, the
  // same way "3.2" tracks 3.2.x patches. 3.3.1 is the floor at GA.
  it('grades the newest 3.3 GA patch when an agent advertises 3.3 alongside older lines', () => {
    const stable33 = hostedComplianceTarget('3.3');
    expect(stable33.version).toMatch(/^3\.3\.\d+$/);
    expect(compareSemver(stable33.version, '3.3.1')).toBeGreaterThanOrEqual(0);

    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1', '3.2', '3.3']);
    expect(target.requested).toBe('3.3');
    expect(target.version).toBe(stable33.version);

    const patchForm = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.2', '3.3.0']);
    expect(patchForm.requested).toBe('3.3');
    expect(patchForm.version).toBe(stable33.version);
  });

  it('treats stable 3.3 as public badge eligible', () => {
    const stable = hostedComplianceTarget('3.3');

    expect(badgeEligibleVersionsForHostedComplianceTarget(stable)).toEqual(['3.3']);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.2', '3.3'], stable)).toBe(true);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.2'], stable)).toBe(false);
  });

  it('keeps 3.2-only agents on the newest 3.2 bundle after the 3.3 line is added', () => {
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.1', '3.2']);

    expect(target.requested).toBe('3.2');
    expect(target.version).toBe(hostedComplianceTarget('3.2').version);
  });

  it('grades a 3.3 release candidate pin on its exact prerelease bundle', () => {
    const target = selectHostedComplianceTargetForSupportedVersions(['3.0', '3.3-rc.3']);

    expect(target.requested).toBe('3.3-rc');
    expect(target.version).toBe('3.3.0-rc.3');
    // Prereleases are diagnostic only, never badge eligible.
    expect(badgeEligibleVersionsForHostedComplianceTarget(target)).toEqual([]);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.3-rc.3'], target)).toBe(false);
    // Canonical selection keeps the public 3.0 default for a prerelease-only 3.3 pin.
    expect(selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.3-rc.3']).requested).toBe('3.0');
  });

  it('keeps 3.1 agents that do not advertise 3.2 on the latest 3.1 GA bundle', () => {
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1']);

    expect(target.requested).toBe('3.1');
    expect(target.version).toMatch(/^3\.1\.\d+$/);
    expect(compareSemver(target.version, '3.1.24')).toBeGreaterThanOrEqual(0);
  });

  it('treats stable 3.2 as public badge eligible and prereleases as diagnostic only', () => {
    const stable = hostedComplianceTarget('3.2');
    const rc = hostedComplianceTarget('3.1-rc');

    expect(badgeEligibleVersionsForHostedComplianceTarget(stable)).toEqual(['3.2']);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.1', '3.2'], stable)).toBe(true);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.1'], stable)).toBe(false);
    expect(badgeEligibleVersionsForHostedComplianceTarget(rc)).toEqual([]);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.1-rc.14'], rc)).toBe(false);
    // The 3.2.0 prereleases are no longer hosted at all.
    expect(() => hostedComplianceTarget('3.2-rc')).toThrow();
  });

  it('selects the 3.1 GA target when an agent advertises both 3.0 and 3.1', () => {
    const stable31Target = hostedComplianceTarget('3.1');
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1']);

    expect(target.requested).toBe('3.1');
    expect(target.version).toBe(stable31Target.version);
  });

  it('selects the 3.1 GA target when an agent advertises patch-form 3.1.0', () => {
    const stable31Target = hostedComplianceTarget('3.1');
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0', '3.1.0']);

    expect(target.requested).toBe('3.1');
    expect(target.version).toBe(stable31Target.version);
  });

  it('keeps 3.0-only agents on the 3.0 public target', () => {
    const target = selectCanonicalHostedComplianceTargetForSupportedVersions(['3.0']);

    expect(target.requested).toBe('3.0');
    expect(target.version.startsWith('3.0.')).toBe(true);
  });

  it('treats stable 3.1 as public badge eligible', () => {
    const target = hostedComplianceTarget('3.1');

    expect(badgeEligibleVersionsForHostedComplianceTarget(target)).toEqual(['3.1']);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.0', '3.1'], target)).toBe(true);
  });

  it('treats patch-form stable 3.1.0 advertisements as public badge eligible', () => {
    const target = hostedComplianceTarget('3.1');

    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.0', '3.1.0'], target)).toBe(true);
  });

  it('does not treat prerelease 3.1 targets as public badge eligible', () => {
    const target = hostedComplianceTarget('3.1-rc');

    expect(badgeEligibleVersionsForHostedComplianceTarget(target)).toEqual([]);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.1-rc.15'], target)).toBe(false);
    expect(agentAdvertisesBadgeEligibleHostedComplianceTarget(['3.1.0-rc.15'], target)).toBe(false);
  });
});
