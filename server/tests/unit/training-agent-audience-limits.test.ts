import { afterEach, describe, expect, it } from 'vitest';
import { clearAudienceStore, handleSyncAudiences } from '../../src/training-agent/audience-handlers.js';
import { clearCatalogEventStores, handleSyncEventSources } from '../../src/training-agent/catalog-event-handlers.js';
import {
  MAX_AUDIENCES_PER_SESSION,
  MAX_EVENT_SOURCES_PER_SESSION,
  MAX_SESSIONS_PER_STORE,
  sessionMap,
} from '../../src/training-agent/session-maps.js';
import type { TrainingContext } from '../../src/training-agent/types.js';

const ctx = { mode: 'open', principal: 'test' } as TrainingContext;
const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.example', sandbox: true };
type Row = { action: string; errors?: Array<{ code: string }> };

afterEach(() => {
  clearAudienceStore();
  clearCatalogEventStores();
});

describe('training agent session store limits', () => {
  it('rejects a new audience at the limit and still updates and deletes existing ones', async () => {
    const sync = async (audiences: Record<string, unknown>[]) =>
      (await handleSyncAudiences({ account, audiences }, ctx) as { audiences: Row[] }).audiences;
    await sync(Array.from({ length: MAX_AUDIENCES_PER_SESSION }, (_, i) => ({ audience_id: `a${i}` })));

    const [extra] = await sync([{ audience_id: 'extra' }]);
    expect(extra).toMatchObject({ action: 'failed', errors: [{ code: 'INVALID_STATE' }] });
    expect((await sync([{ audience_id: 'a0' }]))[0].action).toBe('updated');
    await sync([{ audience_id: 'a1', delete: true }]);
    expect((await sync([{ audience_id: 'extra' }]))[0].action).toBe('created');
  });

  it('rejects a new event source at the limit', async () => {
    const sync = async (ids: string[]) => (await handleSyncEventSources(
      { account, event_sources: ids.map((id) => ({ event_source_id: id, name: id })) },
      ctx,
    ) as { event_sources: Row[] }).event_sources;
    await sync(Array.from({ length: MAX_EVENT_SOURCES_PER_SESSION }, (_, i) => `s${i}`));

    expect((await sync(['extra']))[0]).toMatchObject({ action: 'failed', errors: [{ code: 'INVALID_STATE' }] });
    expect((await sync(['s0']))[0].action).toBe('updated');
  });

  it('evicts the least recently written session', () => {
    const store = new Map<string, Map<string, number>>();
    for (let i = 0; i < MAX_SESSIONS_PER_STORE; i++) sessionMap(store, `k${i}`);
    sessionMap(store, 'k0');
    sessionMap(store, 'new');
    expect(store.size).toBe(MAX_SESSIONS_PER_STORE);
    expect([store.has('k0'), store.has('k1'), store.has('new')]).toEqual([true, false, true]);
  });
});
