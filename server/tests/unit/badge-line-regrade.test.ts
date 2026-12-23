import { describe, expect, it } from 'vitest';
import type { ComplianceTargetSelection } from '../../src/addie/services/compliance-testing.js';
import { selectBadgeLineRegrade } from '../../src/compliance/badge-line-regrade.js';
import { hostedComplianceTarget } from '../../src/services/hosted-compliance-version.js';

function liveSelection(line: string, supportedVersions?: string[]): ComplianceTargetSelection {
  return { target: hostedComplianceTarget(line), confirmed: true, source: 'live', supportedVersions };
}

describe('selectBadgeLineRegrade', () => {
  it('grades a held older line the agent still advertises, pinned to that line', () => {
    const regrade = selectBadgeLineRegrade(liveSelection('3.1', ['3.0', '3.1']), ['3.0']);

    expect(regrade?.line).toBe('3.0');
    expect(regrade?.selection).toEqual({
      target: hostedComplianceTarget('3.0'),
      confirmed: true,
      source: 'live',
      supportedVersions: ['3.0', '3.1'],
    });
  });

  it('skips a held line the agent no longer advertises and takes the next due one', () => {
    const regrade = selectBadgeLineRegrade(liveSelection('3.2', ['3.1', '3.2']), ['3.0', '3.1']);
    expect(regrade?.line).toBe('3.1');
    expect(regrade?.selection.target).toEqual(hostedComplianceTarget('3.1'));
  });

  it('grades nothing extra when no due line is advertised', () => {
    expect(selectBadgeLineRegrade(liveSelection('3.1', ['3.1']), ['3.0'])).toBeNull();
  });

  it('leaves the preferred line to the ordinary run when it is the most stale', () => {
    expect(selectBadgeLineRegrade(liveSelection('3.1', ['3.0', '3.1']), ['3.1', '3.0'])).toBeNull();
  });

  it('grades nothing extra when no line is due', () => {
    expect(selectBadgeLineRegrade(liveSelection('3.1', ['3.0', '3.1']), [])).toBeNull();
  });

  it('needs live, confirmed discovery that lists supported versions', () => {
    const due = ['3.0'];
    const stored: ComplianceTargetSelection = { ...liveSelection('3.1', ['3.0', '3.1']), confirmed: false, source: 'stored' };
    const fallback: ComplianceTargetSelection = { ...liveSelection('3.1', ['3.0', '3.1']), confirmed: false, source: 'default' };
    const adcp30Only: ComplianceTargetSelection = { ...liveSelection('3.0'), adcp3_0Only: true };

    expect(selectBadgeLineRegrade(stored, due)).toBeNull();
    expect(selectBadgeLineRegrade(fallback, due)).toBeNull();
    expect(selectBadgeLineRegrade(adcp30Only, ['3.1'])).toBeNull();
  });

  it('ignores a line with no public badge', () => {
    expect(selectBadgeLineRegrade(liveSelection('3.1', ['2.5', '3.1']), ['2.5'])).toBeNull();
  });
});
