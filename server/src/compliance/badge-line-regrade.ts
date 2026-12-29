import type { ComplianceTargetSelection } from '../addie/services/compliance-testing.js';
import {
  badgeEligibleVersionsForGradedTarget,
  hostedComplianceTarget,
  type HostedComplianceTarget,
} from '../services/hosted-compliance-version.js';

export interface BadgeLineRegrade {
  /** The AdCP line re-graded, which is also the badge line the run can update. */
  line: string;
  /** Target selection for the run: the held line, confirmed by live discovery. */
  selection: ComplianceTargetSelection;
}

/**
 * Pick the AdCP line a heartbeat re-grades instead of the agent's preferred
 * line, or null to grade the preferred line as usual.
 *
 * A heartbeat grades one line per run and renews only that line's badges, so
 * a badge held on another line is renewed only by a run graded on that line.
 * `dueLines` are the held lines due for a re-grade, most stale first
 * (getAgentsDueForCheck). The first one the agent's live capabilities
 * advertise as a badge line is chosen; if that is the preferred line itself,
 * the ordinary run already grades it.
 *
 * A line is re-graded only on live, confirmed discovery that lists the
 * agent's supported versions, the same evidence a run needs before it can
 * update a badge. A line the agent no longer advertises is skipped: nothing
 * renews it, the ordinary run's badge fan-out revokes it as unsupported, and
 * otherwise the stale badge sweep expires it.
 */
export function selectBadgeLineRegrade(
  selection: ComplianceTargetSelection,
  dueLines: readonly string[],
): BadgeLineRegrade | null {
  if (selection.source !== 'live' || !selection.confirmed) return null;
  const supportedVersions = selection.supportedVersions;
  if (!supportedVersions?.length) return null;

  for (const line of dueLines) {
    if (line === selection.target.requested) return null;
    let target: HostedComplianceTarget;
    try {
      target = hostedComplianceTarget(line);
    } catch {
      // A badge line whose compliance artifacts are not on this build.
      continue;
    }
    if (!badgeEligibleVersionsForGradedTarget(target, supportedVersions).includes(line)) continue;
    return {
      line,
      selection: { target, confirmed: true, source: 'live', supportedVersions },
    };
  }
  return null;
}
