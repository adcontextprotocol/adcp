/**
 * AdCP 4.0 spells a protocol value in snake_case (enums/adcp-protocol.json),
 * the same name as the protocol's capability block. AdCP 3.x used kebab-case
 * on task-lifecycle surfaces (push-notification `protocol`, task records and
 * filters). The agent keeps the 4.0 name and serves the 3.x spelling to
 * callers that did not pin a 4.x release.
 */
export type AdcpProtocol =
  | 'media_buy'
  | 'signals'
  | 'governance'
  | 'creative'
  | 'brand'
  | 'sponsored_intelligence'
  | 'measurement';

function wireMajor(adcpVersion: unknown): number | undefined {
  if (typeof adcpVersion !== 'string') return undefined;
  const match = /^(\d+)(?:\.|-|$)/.exec(adcpVersion);
  return match ? Number(match[1]) : undefined;
}

/** The protocol value as the caller's release spells it. */
export function servedProtocol(protocol: AdcpProtocol, adcpVersion: unknown): string {
  const major = wireMajor(adcpVersion);
  return major !== undefined && major >= 4 ? protocol : protocol.replace(/_/g, '-');
}
