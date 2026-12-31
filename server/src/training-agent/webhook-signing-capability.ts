import { servesReleaseBefore, TRAINING_AGENT_CURRENT_ADCP_VERSION } from './types.js';

/**
 * `webhook_signing.legacy_hmac_fallback` at the served release.
 *
 * The training agent honors a 3.x buyer's webhook `authentication` block
 * (Bearer or HMAC-SHA256) and advertises the fallback to 3.x callers, and to
 * callers with no served version, exactly as before. AdCP 4.0 removes both
 * the block and the flag (#8662), so a 4.x caller is told there is nothing
 * to fall back to.
 *
 * A 4.x caller gets `false` rather than no flag: the `webhook_signing`
 * object is open, so a 4.0 receiver ignores it, while the released
 * `4.0.0-beta.0` and `4.0.0-beta.1` capabilities schemas, which runners
 * still validate 4.x responses against, require it wherever webhook
 * emission is advertised. Omit it once a released schema no longer does.
 */
export function legacyHmacFallbackForServedRelease(servedVersion: string | undefined): boolean {
  return servesReleaseBefore(servedVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION, 4, 0);
}
