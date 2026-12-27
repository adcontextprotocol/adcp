/**
 * Every /governance platform method must hand its handler the release the SDK
 * serves the request at (`ctx.servedAdcpVersion`). A handler without it falls
 * back to the current 3.x line, so a 4.x caller got the 3.x `pass` verdict,
 * which 4.0 removed (#8791, #9771).
 */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const received = vi.hoisted(() => new Map<string, { servedAdcpVersion?: string }>());

// Record the context each handler receives, then run the real handler.
const recording = vi.hoisted(() => (actual: Record<string, unknown>) => Object.fromEntries(
  Object.entries(actual).map(([name, value]) => [
    name,
    /^handle[A-Z]/.test(name) && typeof value === 'function'
      ? (args: unknown, ctx: { servedAdcpVersion?: string }) => {
        received.set(name, ctx);
        return (value as (args: unknown, ctx: unknown) => unknown)(args, ctx);
      }
      : value,
  ]),
));

vi.mock('../../src/training-agent/governance-handlers.js', async importActual => recording(await importActual()));
vi.mock('../../src/training-agent/property-handlers.js', async importActual => recording(await importActual()));
vi.mock('../../src/training-agent/inventory-governance-handlers.js', async importActual => recording(await importActual()));
vi.mock('../../src/training-agent/content-standards-handlers.js', async importActual => recording(await importActual()));
vi.mock('../../src/training-agent/task-handlers.js', async importActual => recording(await importActual()));

import { clearSessions, runWithSessionContext } from '../../src/training-agent/state.js';
import { TrainingGovernancePlatform } from '../../src/training-agent/v6-governance-platform.js';

type PlatformMethod = (req: unknown, ctx: unknown) => Promise<Record<string, unknown>>;

const platform = new TrainingGovernancePlatform();
const ACCOUNT = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.example', sandbox: true };
const requestCtx = (servedAdcpVersion?: string) => ({
  account: { id: 'acct', ctx_metadata: {}, authInfo: { kind: 'api_key', principal: 'static:primary' } },
  ...(servedAdcpVersion !== undefined && { servedAdcpVersion }),
});

const methods = [
  platform.campaignGovernance,
  platform.propertyLists,
  platform.collectionLists,
  platform.contentStandards,
].flatMap(group => Object.entries(group) as Array<[string, PlatformMethod]>);

afterEach(async () => {
  received.clear();
  await clearSessions();
});

describe('governance platform, served release', () => {
  it.each(methods)('%s passes the served release to its handler', async (_name, method) => {
    // The minimal request need not succeed; only the handler's context matters.
    await runWithSessionContext(() => method({ account: ACCOUNT }, requestCtx('4.0-beta.1'))).catch(() => undefined);
    expect([...received.values()].map(ctx => ctx.servedAdcpVersion)).toEqual(['4.0-beta.1']);
  });

  const contentStandards = platform.contentStandards as unknown as Record<string, PlatformMethod>;

  async function passingVerdicts(servedAdcpVersion?: string) {
    const ctx = requestCtx(servedAdcpVersion);
    const { standards_id } = await contentStandards.createContentStandardsLegacy({
      account: ACCOUNT,
      scope: { languages_any: ['en'] },
      policies: [{ policy_id: 'no_violence', enforcement: 'must', policy: 'No violent imagery' }],
      idempotency_key: randomUUID(),
    }, ctx);
    const artifact = {
      property_rid: '01916f3a-9c4e-7000-8000-000000000010',
      artifact_id: 'article_1',
      assets: [{ type: 'text', role: 'title', content: 'A calm walk in the hills' }],
    };
    const calibrated = await contentStandards.calibrateContentLegacy({ account: ACCOUNT, standards_id, artifact }, ctx);
    const validated = await contentStandards.validateContentDeliveryLegacy({
      account: ACCOUNT, standards_id, records: [{ record_id: 'record_1', artifact }],
    }, ctx);
    return [calibrated.verdict, ...(validated.results as Array<{ verdict: string }>).map(result => result.verdict)];
  }

  it.each(['4.0', '4.0-beta.1', '4.1'])('sends passed to a caller served %s', async version => {
    expect(await runWithSessionContext(() => passingVerdicts(version))).toEqual(['passed', 'passed']);
  });

  it.each(['3.0', '3.1', '3.2', '3.3', '3.3-rc.3', undefined])('keeps pass for a caller served %s', async version => {
    expect(await runWithSessionContext(() => passingVerdicts(version))).toEqual(['pass', 'pass']);
  });
});
