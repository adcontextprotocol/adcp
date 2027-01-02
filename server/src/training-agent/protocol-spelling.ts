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

const KEBAB_PROTOCOLS: Readonly<Record<string, AdcpProtocol>> = {
  'media-buy': 'media_buy',
  'sponsored-intelligence': 'sponsored_intelligence',
};

function respell(value: unknown): unknown {
  return typeof value === 'string' && Object.hasOwn(KEBAB_PROTOCOLS, value) ? KEBAB_PROTOCOLS[value] : value;
}

/**
 * Task records the SDK's task registry builds (get_task_status, list_tasks)
 * carry the 3.x kebab-case protocol. For a 4.x caller, give `protocol`,
 * `error.details.protocol` and each `tasks[].domain` / `tasks[].protocol`
 * their 4.0 spelling. Returns whether anything changed.
 */
export function respellTaskRecordProtocols(record: Record<string, unknown>, adcpVersion: unknown): boolean {
  const major = wireMajor(adcpVersion);
  if (major === undefined || major < 4) return false;
  let changed = false;
  const fix = (holder: Record<string, unknown>, key: string) => {
    const next = respell(holder[key]);
    if (next !== holder[key]) {
      holder[key] = next;
      changed = true;
    }
  };
  fix(record, 'protocol');
  const details = (record.error as { details?: unknown } | undefined)?.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) fix(details as Record<string, unknown>, 'protocol');
  if (Array.isArray(record.tasks)) {
    for (const task of record.tasks) {
      if (task && typeof task === 'object' && !Array.isArray(task)) {
        fix(task as Record<string, unknown>, 'domain');
        fix(task as Record<string, unknown>, 'protocol');
      }
    }
  }
  return changed;
}
