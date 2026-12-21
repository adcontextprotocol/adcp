/**
 * Pure helpers for the trusted storyboard candidate's wire version. Kept free
 * of module-load side effects so the storyboard runner can import them before
 * it sets `ADCP_TRAINING_CANDIDATE_VERSION` (candidate-version.ts reads that
 * variable once, at load).
 */

/** Major release lines a trusted storyboard candidate may serve: the 3.x
 * line and the 4.x line main cuts from (`4.0.0-beta.N`, `4.0.0-rc.N`, then
 * `4.0.0` and later 4.x releases). A new major is added here deliberately,
 * with tests, rather than accepted by default. */
export const CANDIDATE_RELEASE_MAJORS: readonly number[] = Object.freeze([3, 4]);

const CANDIDATE_WIRE_VERSION = /^(\d+)\.\d+(?:-(?:beta|rc)\.\d+)?$/;
const CANDIDATE_BUNDLE_VERSION = /^(\d+)\.(\d+)\.\d+((?:-(?:beta|rc)\.\d+)?)$/;

/** Whether `version` is a wire value a candidate may serve: release
 * precision (`MAJOR.MINOR`), optionally with a beta or rc checkpoint
 * (`3.3-beta.1`, `4.0-rc.2`), on a supported major. */
export function isCandidateWireVersion(version: string | undefined): version is string {
  const match = version ? CANDIDATE_WIRE_VERSION.exec(version) : null;
  return match !== null && CANDIDATE_RELEASE_MAJORS.includes(Number(match[1]));
}

/**
 * The wire value a generated bundle negotiates: the bundle's release line
 * with its prerelease checkpoint and without the patch
 * (`3.3.0-beta.1` -> `3.3-beta.1`, `4.0.0-beta.0` -> `4.0-beta.0`,
 * `4.0.0` -> `4.0`, `4.1.2` -> `4.1`). Undefined for a bundle version the
 * candidate path does not support.
 */
export function candidateWireVersionForBundle(bundleVersion: string): string | undefined {
  const match = CANDIDATE_BUNDLE_VERSION.exec(bundleVersion);
  if (!match) return undefined;
  const wire = `${match[1]}.${match[2]}${match[3]}`;
  return isCandidateWireVersion(wire) ? wire : undefined;
}
