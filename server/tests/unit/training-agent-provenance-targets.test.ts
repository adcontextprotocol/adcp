import '../helpers/training-agent-clock.js';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleCreateMediaBuy, handleListCreatives, handleSyncCreatives, handleUpdateMediaBuy } from '../../src/training-agent/task-handlers.js';
import { handleComplyTestController } from '../../src/training-agent/comply-test-controller.js';
import { clearSessions, flushDirtySessions, runWithSessionContext, stopSessionCleanup } from '../../src/training-agent/state.js';
import type { ToolArgs, TrainingContext } from '../../src/training-agent/types.js';
import { clearSharedAccountResources } from '../../src/training-agent/shared-account-resources.js';

// #9873: from 4.0, a product's provenance policy applies once that product is
// the target, not at upload. Earlier releases keep the upload-time check.

const account = { brand: { domain: 'acmeoutdoor.example' }, operator: 'pinnacle-agency.example', sandbox: true };
const VERIFIER_A = 'https://verify-a.seller.example';
const VERIFIER_B = 'https://verify-b.seller.example';
const UNLISTED = 'https://unlisted-verifier.example';
const PRODUCT_A = 'provenance-target-a';
const PRODUCT_B = 'provenance-target-b';

type Result = Record<string, any>;

function product(productId: string, policy: Record<string, unknown>) {
  return {
    product_id: productId,
    name: productId,
    description: 'Sandbox display inventory for provenance targeting',
    delivery_type: 'non_guaranteed',
    channels: ['display'],
    publisher_properties: [{ publisher_domain: 'outdoormagazine.example', selection_type: 'all' }],
    format_options: [{ format_kind: 'image', format_option_id: `${productId}-image`, params: { width: 300, height: 250 } }],
    creative_policy: { co_branding: 'optional', landing_page: 'any', templates_available: false, ...policy },
    pricing_options: [{ pricing_option_id: 'cpm', pricing_model: 'cpm', fixed_price: 5, currency: 'USD' }],
  };
}

// A accepts anything and trusts only its own verifier; B requires provenance
// and trusts only its own.
const POLICY_A = { accepted_verifiers: [{ agent_url: VERIFIER_A }] };
const POLICY_B = { provenance_required: true, accepted_verifiers: [{ agent_url: VERIFIER_B }] };

function provenance(verifier?: string, extra: Record<string, unknown> = {}) {
  return {
    digital_source_type: 'digital_capture',
    ...(verifier && { embedded_provenance: [{ method: 'provenance_markers', provider: 'Example', verify_agent: { agent_url: verifier } }] }),
    ...extra,
  };
}

function creative(id: string, extra: Record<string, unknown> = {}, asset = 'clean.jpg') {
  return {
    creative_id: id,
    name: id,
    format_kind: 'image',
    assets: {
      image_main: [{ asset_type: 'image', url: `https://cdn.acme.example/${asset}`, width: 300, height: 250 }],
      landing_page_url: [{ asset_type: 'url', url_type: 'clickthrough', url: 'https://acmeoutdoor.example/spring' }],
    },
    ...extra,
  };
}

const ctx = (servedAdcpVersion?: string): TrainingContext => ({ mode: 'open', ...(servedAdcpVersion && { servedAdcpVersion }) });
let requests = 0;
const key = () => `provenance-targets-${++requests}-0123456789`;

async function call(handler: (args: ToolArgs, context: TrainingContext) => Promise<unknown>, args: Record<string, unknown>, version?: string) {
  return runWithSessionContext(async () => {
    const result = await handler(
      { account, idempotency_key: key(), ...args } as unknown as ToolArgs,
      ctx(version),
    ) as Result;
    // The MCP endpoint wrapper does this; without it the next call starts empty.
    await flushDirtySessions();
    return result;
  });
}
const sync = (args: Record<string, unknown>, version: string | undefined = '4.0') => call(handleSyncCreatives, args, version);
const update = (args: Record<string, unknown>, version = '4.0') => call(handleUpdateMediaBuy, args, version);
const createBuy = (pkg: Record<string, unknown>, version = '4.0') => call(handleCreateMediaBuy, {
  brand: account.brand,
  start_time: '2027-06-01T00:00:00Z',
  end_time: '2027-07-01T00:00:00Z',
  packages: [{ pricing_option_id: 'cpm', budget: 5000, ...pkg }],
}, version);

const controller = (args: Record<string, unknown>) => call(handleComplyTestController, args, '4.0');

async function seed(products: Array<[string, Record<string, unknown>]>) {
  for (const [productId, policy] of products) {
    const result = await controller({
      scenario: 'seed_product',
      params: { product_id: productId, fixture: product(productId, policy) },
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
  }
}

async function emptyBuy(productId: string) {
  const result = await createBuy({ product_id: productId });
  expect(result.errors, JSON.stringify(result)).toBeUndefined();
  return { media_buy_id: result.media_buy_id as string, package_id: result.packages[0].package_id as string };
}

/** One buy with a package for each product, so package ids are distinct. */
async function buyWithBoth() {
  const result = await call(handleCreateMediaBuy, {
    brand: account.brand,
    start_time: '2027-06-01T00:00:00Z',
    end_time: '2027-07-01T00:00:00Z',
    packages: [PRODUCT_A, PRODUCT_B].map(product_id => ({ product_id, pricing_option_id: 'cpm', budget: 5000 })),
  }, '4.0');
  expect(result.errors, JSON.stringify(result)).toBeUndefined();
  const packageFor = (id: string) => result.packages.find((p: Result) => p.product_id === id).package_id as string;
  return { mediaBuyId: result.media_buy_id as string, a: packageFor(PRODUCT_A), b: packageFor(PRODUCT_B) };
}

/** Whether the creative library holds the creative. */
async function stored(creativeId: string) {
  const library = await call(handleListCreatives, {}, '4.0');
  return library.creatives.some((entry: Result) => entry.creative_id === creativeId);
}

const codes = (result: Result) => (result.errors ?? []).map((error: Result) => error.code);
const firstCreative = (result: Result) => {
  expect(result.creatives, JSON.stringify(result)).toHaveLength(1);
  return result.creatives[0];
};

beforeEach(clearSessions);
afterAll(stopSessionCleanup);

describe.each([
  ['A seeded first', [[PRODUCT_A, POLICY_A], [PRODUCT_B, POLICY_B]]],
  ['B seeded first', [[PRODUCT_B, POLICY_B], [PRODUCT_A, POLICY_A]]],
] as Array<[string, Array<[string, Record<string, unknown>]>]>)('two products, %s (4.0)', (_order, products) => {
  beforeEach(() => seed(products));

  it('stores an unassigned upload, takes it on A, and on B only with provenance', async () => {
    expect(firstCreative(await sync({ creatives: [creative('cr')] })).action).toBe('created');

    const onA = await createBuy({ product_id: PRODUCT_A, creative_assignments: [{ creative_id: 'cr' }] });
    expect(onA.errors, JSON.stringify(onA)).toBeUndefined();

    const refused = await createBuy({ product_id: PRODUCT_B, creative_assignments: [{ creative_id: 'cr' }] });
    expect(codes(refused), JSON.stringify(refused)).toEqual(['PROVENANCE_REQUIRED']);
    expect(refused.errors[0].field).toBe('packages[0].creative_assignments[0]');

    // The provenance names B's verifier, which is not on A's list.
    const resync = await sync({ creatives: [creative('cr-b', { provenance: provenance(VERIFIER_B) })] });
    expect(firstCreative(resync).action).toBe('created');
    const onB = await createBuy({ product_id: PRODUCT_B, creative_assignments: [{ creative_id: 'cr-b' }] });
    expect(onB.errors, JSON.stringify(onB)).toBeUndefined();
    const notOnA = await createBuy({ product_id: PRODUCT_A, creative_assignments: [{ creative_id: 'cr-b' }] });
    expect(codes(notOnA)).toEqual(['PROVENANCE_VERIFIER_NOT_ACCEPTED']);
  });

  it('assigns A and refuses B in one assignments[] request', async () => {
    const buy = await buyWithBoth();
    // Partial success is lenient only; strict, the default, fails the whole sync.
    const result = await sync({
      validation_mode: 'lenient',
      creatives: [creative('cr')],
      assignments: [
        { creative_id: 'cr', media_buy_id: buy.mediaBuyId, package_id: buy.a },
        { creative_id: 'cr', media_buy_id: buy.mediaBuyId, package_id: buy.b },
      ],
    });
    expect(firstCreative(result).action).toBe('created');
    expect(result.assignments).toMatchObject([
      { package_id: buy.a, status: 'assigned' },
      { package_id: buy.b, status: 'error', message: expect.stringContaining('PROVENANCE_REQUIRED') },
    ]);
  });
});

describe('assignment paths (4.0)', () => {
  beforeEach(() => seed([[PRODUCT_A, POLICY_A], [PRODUCT_B, POLICY_B]]));

  it('fails the upload whose only named target refuses it, and stores nothing', async () => {
    const buy = await emptyBuy(PRODUCT_B);
    const result = await sync({ creatives: [creative('cr')], assignments: [{ creative_id: 'cr', ...buy }] });
    expect(firstCreative(result)).toMatchObject({ action: 'failed', errors: [{ code: 'PROVENANCE_REQUIRED' }] });
    expect(result.assignments[0]).toMatchObject({ status: 'error', message: expect.stringContaining('PROVENANCE_REQUIRED') });
    expect(await stored('cr')).toBe(false);
  });

  it('finds the target from a published assignments[] row, which has no media_buy_id', async () => {
    const buy = await emptyBuy(PRODUCT_B);
    const row = { creative_id: 'cr', package_id: buy.package_id };
    const refused = await sync({ creatives: [creative('cr')], assignments: [row] });
    expect(firstCreative(refused)).toMatchObject({ action: 'failed', errors: [{ code: 'PROVENANCE_REQUIRED' }] });
    const accepted = await sync({ creatives: [creative('cr', { provenance: provenance(VERIFIER_B) })], assignments: [row] });
    expect(accepted.assignments, JSON.stringify(accepted)).toMatchObject([{ status: 'assigned' }]);
  });

  it('refuses a later assignments[] row for a stored creative', async () => {
    await sync({ creatives: [creative('cr')] });
    const buy = await emptyBuy(PRODUCT_B);
    const result = await sync({ assignments: [{ creative_id: 'cr', ...buy }] });
    expect(result.assignments[0]).toMatchObject({ status: 'error', message: expect.stringContaining('PROVENANCE_REQUIRED') });
  });

  it('applies nothing when an assignment operation is refused', async () => {
    await sync({ creatives: [creative('cr')] });
    const buy = await buyWithBoth();
    const assign = (package_id: string) => ({ operation: 'assign', creative_id: 'cr', package_id });
    const result = await sync({ assignment_operations: [assign(buy.a), assign(buy.b)] });
    expect(result.errors).toMatchObject([{ code: 'PROVENANCE_REQUIRED', field: 'assignment_operations[1].creative_id' }]);
    // A replace onto A would fail with INVALID_STATE had the assign applied.
    const retry = await sync({ assignment_operations: [assign(buy.a)] });
    expect(retry.errors, JSON.stringify(retry)).toBeUndefined();
    expect(await stored('cr')).toBe(true);
  });

  it('stores nothing when an upload with assignment operations is refused', async () => {
    const buy = await emptyBuy(PRODUCT_B);
    const result = await sync({
      creatives: [creative('cr')],
      assignment_operations: [{ operation: 'assign', creative_id: 'cr', package_id: buy.package_id }],
    });
    expect(codes(result), JSON.stringify(result)).toEqual(['PROVENANCE_REQUIRED']);
    expect(await stored('cr')).toBe(false);
  });

  it('refuses an inline creative on create_media_buy', async () => {
    const refused = await createBuy({ product_id: PRODUCT_B, creatives: [creative('inline')] });
    expect(codes(refused), JSON.stringify(refused)).toEqual(['PROVENANCE_REQUIRED']);
    expect(refused.errors[0].field).toBe('packages[0].creatives[0]');
    const unlisted = await createBuy({
      product_id: PRODUCT_B,
      creatives: [creative('inline', { provenance: provenance(VERIFIER_A) })],
    });
    expect(codes(unlisted), JSON.stringify(unlisted)).toEqual(['PROVENANCE_VERIFIER_NOT_ACCEPTED']);
    expect(unlisted.errors[0].field)
      .toBe('packages[0].creatives[0].provenance.embedded_provenance[0].verify_agent.agent_url');
    const accepted = await createBuy({
      product_id: PRODUCT_B,
      creatives: [creative('inline', { provenance: provenance(VERIFIER_B) })],
    });
    expect(accepted.errors, JSON.stringify(accepted)).toBeUndefined();
  });

  it('refuses creative_assignments, inline creatives and new packages on update_media_buy', async () => {
    await sync({ creatives: [creative('cr')] });
    const buy = await emptyBuy(PRODUCT_B);
    const target = { media_buy_id: buy.media_buy_id };

    const assigned = await update({ ...target, packages: [{ package_id: buy.package_id, creative_assignments: [{ creative_id: 'cr' }] }] });
    expect(codes(assigned), JSON.stringify(assigned)).toEqual(['PROVENANCE_REQUIRED']);

    const inline = await update({ ...target, packages: [{ package_id: buy.package_id, creatives: [creative('inline')] }] });
    expect(codes(inline), JSON.stringify(inline)).toEqual(['PROVENANCE_REQUIRED']);

    const added = await update({
      ...target,
      new_packages: [{ product_id: PRODUCT_B, pricing_option_id: 'cpm', budget: 5000, creative_assignments: [{ creative_id: 'cr' }] }],
    });
    expect(codes(added), JSON.stringify(added)).toEqual(['PROVENANCE_REQUIRED']);
  });

  it('keeps the stored creative when a re-upload would break a package that carries it', async () => {
    await sync({ creatives: [creative('cr', { provenance: provenance(VERIFIER_B) })] });
    const first = await createBuy({ product_id: PRODUCT_B, creative_assignments: [{ creative_id: 'cr' }] });
    expect(first.errors, JSON.stringify(first)).toBeUndefined();

    const stripped = await sync({ creatives: [creative('cr')] });
    expect(firstCreative(stripped)).toMatchObject({ action: 'failed', errors: [{ code: 'PROVENANCE_REQUIRED' }] });
    const again = await createBuy({ product_id: PRODUCT_B, creative_assignments: [{ creative_id: 'cr' }] });
    expect(again.errors, JSON.stringify(again)).toBeUndefined();
  });

  it('checks an inline replacement against other buys that carry the creative', async () => {
    await sync({ creatives: [creative('cr', { provenance: provenance(VERIFIER_B) })] });
    await createBuy({ product_id: PRODUCT_B, creative_assignments: [{ creative_id: 'cr' }] });
    const other = await emptyBuy(PRODUCT_A);
    const result = await update({
      media_buy_id: other.media_buy_id,
      packages: [{ package_id: other.package_id, creatives: [creative('cr')] }],
    });
    expect(codes(result), JSON.stringify(result)).toEqual(['PROVENANCE_REQUIRED']);
  });

  it('records the verifier audit observation when a stored creative is assigned', async () => {
    const carveout = provenance(VERIFIER_A, { human_oversight: 'directed', disclosure: { required: false } });
    await sync({ creatives: [creative('cr', { provenance: carveout })] });
    const observed = async () => (await controller({
      scenario: 'query_provenance_audit_observations',
      params: { creative_id: 'cr' },
    })).audit_observations ?? [];
    expect(await observed()).toEqual([]);
    await createBuy({ product_id: PRODUCT_A, creative_assignments: [{ creative_id: 'cr' }] });
    expect(await observed()).not.toEqual([]);
  });
});

describe('verifiers (4.0)', () => {
  beforeEach(() => seed([[PRODUCT_A, POLICY_A], [PRODUCT_B, POLICY_B]]));

  // The sandbox verifier contradicts a non-AI claim on this asset, so the
  // outcome shows whether a verifier was consulted.
  const contradicted = (id: string, verifier: string) =>
    creative(id, { provenance: provenance(verifier) }, 'ai-generated-true.jpg');

  it('consults no verifier for an upload with no target', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const result = await sync({ creatives: [contradicted('listed', VERIFIER_A), contradicted('unlisted', UNLISTED)] });
    expect(result.creatives.map((row: Result) => row.action)).toEqual(['created', 'created']);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('never contacts an unlisted verifier URL, at upload or at assignment', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const buy = await emptyBuy(PRODUCT_A);
    const targeted = await sync({
      creatives: [contradicted('cr', UNLISTED)],
      assignments: [{ creative_id: 'cr', ...buy }],
    });
    expect(firstCreative(targeted).errors[0].code).toBe('PROVENANCE_VERIFIER_NOT_ACCEPTED');

    await sync({ creatives: [contradicted('stored', UNLISTED)] });
    const assigned = await createBuy({ product_id: PRODUCT_A, creative_assignments: [{ creative_id: 'stored' }] });
    expect(codes(assigned)).toEqual(['PROVENANCE_VERIFIER_NOT_ACCEPTED']);
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it('checks the claim with the target product verifier before assignment', async () => {
    await sync({ creatives: [contradicted('cr', VERIFIER_A)] });
    const result = await createBuy({ product_id: PRODUCT_A, creative_assignments: [{ creative_id: 'cr' }] });
    expect(result.errors).toMatchObject([{ code: 'PROVENANCE_CLAIM_CONTRADICTED', details: { agent_url: VERIFIER_A } }]);
  });
});

describe('a creative held only by the shared account library (4.0)', () => {
  const shared = { account_id: 'acc_luma_shared' };
  const inShared = (args: Record<string, unknown>) => ({ account: shared, ...args });
  const flight = { brand: account.brand, start_time: '2027-06-01T00:00:00Z', end_time: '2027-07-01T00:00:00Z' };
  const packageB = { product_id: PRODUCT_B, pricing_option_id: 'cpm', budget: 5000 };
  let buy: { media_buy_id: string; package_id: string };

  beforeEach(async () => {
    clearSharedAccountResources();
    await call(handleSyncCreatives, inShared({ creatives: [creative('shared')] }), '4.0');
    // Drop the session copy. The shared library keeps the creative.
    await clearSessions();
    const result = await controller({
      account: { ...shared, sandbox: true },
      scenario: 'seed_product',
      params: { product_id: PRODUCT_B, fixture: product(PRODUCT_B, POLICY_B) },
    });
    expect(result.success, JSON.stringify(result)).toBe(true);
    const created = await call(handleCreateMediaBuy, inShared({ ...flight, packages: [packageB] }), '4.0');
    expect(created.errors, JSON.stringify(created)).toBeUndefined();
    buy = { media_buy_id: created.media_buy_id, package_id: created.packages[0].package_id };
  });

  it('is not assignable through create_media_buy or update_media_buy', async () => {
    const creative_assignments = [{ creative_id: 'shared' }];
    const created = await call(handleCreateMediaBuy, inShared({ ...flight, packages: [{ ...packageB, creative_assignments }] }), '4.0');
    expect(created.media_buy_id, JSON.stringify(created)).toBeUndefined();
    expect(codes(created)).toEqual(['VALIDATION_ERROR']);

    const assigned = await update(inShared({
      media_buy_id: buy.media_buy_id,
      packages: [{ package_id: buy.package_id, creative_assignments }],
    }));
    expect(codes(assigned), JSON.stringify(assigned)).toEqual(['CREATIVE_NOT_FOUND']);

    const added = await update(inShared({
      media_buy_id: buy.media_buy_id,
      new_packages: [{ ...packageB, creative_assignments }],
    }));
    expect(codes(added), JSON.stringify(added)).toEqual(['CREATIVE_NOT_FOUND']);
  });

  it('is checked when sync_creatives assigns it', async () => {
    const result = await call(handleSyncCreatives, inShared({
      assignment_operations: [{ operation: 'assign', creative_id: 'shared', package_id: buy.package_id }],
    }), '4.0');
    expect(codes(result), JSON.stringify(result)).toEqual(['PROVENANCE_REQUIRED']);
  });
});

describe.each([['3.3'], ['3.2'], [undefined]])('before 4.0 (served %s)', (version) => {
  beforeEach(() => seed([[PRODUCT_A, POLICY_A], [PRODUCT_B, POLICY_B]]));

  it('still refuses an unassigned upload on any seeded product requirement', async () => {
    const result = await call(handleSyncCreatives, { creatives: [creative('cr')] }, version);
    expect(firstCreative(result)).toMatchObject({ action: 'failed', errors: [{ code: 'PROVENANCE_REQUIRED' }] });
  });

  it('still merges verifier lists at upload and checks nothing at assignment', async () => {
    const result = await call(handleSyncCreatives, {
      creatives: [creative('cr', { provenance: provenance(VERIFIER_A) })],
    }, version);
    expect(firstCreative(result).action).toBe('created');
    // VERIFIER_A is not on product B's list; 4.0 refuses this assignment.
    const buy = await call(handleCreateMediaBuy, {
      brand: account.brand,
      start_time: '2027-06-01T00:00:00Z',
      end_time: '2027-07-01T00:00:00Z',
      packages: [{ product_id: PRODUCT_B, pricing_option_id: 'cpm', budget: 5000, creative_assignments: [{ creative_id: 'cr' }] }],
    }, version);
    expect(buy.errors, JSON.stringify(buy)).toBeUndefined();
  });
});
