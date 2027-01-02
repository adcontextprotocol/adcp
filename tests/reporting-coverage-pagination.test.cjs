'use strict';

const assert = require('node:assert/strict');
const { before, test } = require('node:test');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');
const obligationFixture = require('../static/compliance/source/test-vectors/reporting-reconciliation/obligation.json');
const revisionFixture = require('../static/compliance/source/test-vectors/reporting-reconciliation/revision.json');
const summaryFixture = require('../static/compliance/source/test-vectors/reporting-summary/complete-summary.json');

ensureBuiltSchemas();

async function compile(uri) {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async ref => readBuiltSchema(ref) });
  addFormats(ajv);
  return ajv.compileAsync(readBuiltSchema(uri));
}

function ids(prefix, count) {
  return Array.from({ length: count }, (_, index) => `${prefix}_${String(index + 1).padStart(4, '0')}`);
}

function emptyPage() {
  return {
    media_buy_ids: [],
    fully_covered_media_buy_ids: [],
    partially_covered_media_buy_ids: [],
    unsupported_media_buy_ids: [],
    unknown_media_buy_ids: [],
    package_ids: [],
    covered_package_ids: [],
    unsupported_package_ids: [],
    unknown_package_ids: [],
    limitations: [],
  };
}

function responseBase(snapshot, pageIndex, owner = { kind: 'summary' }, selection = { all_accessible_media_buys: true }) {
  return {
    status: 'completed',
    view: 'coverage',
    account_id: 'acc_9510',
    ledger_snapshot_id: snapshot,
    ledger_as_of: '2027-01-01T12:00:00Z',
    selection,
    resolved_delivery_config_generations: [{
      delivery_config_id: 'analytics-daily',
      delivery_config_version: 1,
      feed_purpose: 'analytics',
    }],
    coverage_owner: owner,
    evaluated_at: '2027-01-01T00:00:00Z',
    walk_expires_at: '2027-01-01T12:15:00Z',
    page_index: pageIndex,
  };
}

function unavailableControl() {
  return {
    status: 'failed',
    view: 'coverage',
    failure_kind: 'lookup_unavailable',
    errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
    seller_extension: { retained: true },
  };
}

function summaryControl() {
  return {
    ...structuredClone(summaryFixture.response),
    seller_extension: { retained: true },
  };
}

function revisionControl() {
  return {
    status: 'completed',
    view: 'revision',
    account_id: revisionFixture.account_id,
    ledger_snapshot_id: 'ledger_revision_control',
    ledger_as_of: '2027-01-01T12:00:00Z',
    selection: { reporting_revision_id: revisionFixture.reporting_revision_id },
    resolved_delivery_config_generations: [{
      delivery_config_id: obligationFixture.delivery_config_id,
      delivery_config_version: obligationFixture.delivery_config_version,
      feed_purpose: obligationFixture.feed_purpose,
    }],
    revision: structuredClone(revisionFixture),
    materializations: [],
    receipts: [],
    pagination: { has_more: false, total_count: revisionFixture.row_count },
    seller_extension: { retained: true },
  };
}

function completedFullScope() {
  return {
    status: 'full',
    media_buy_count: 0,
    package_count: 0,
    limitation_count: 0,
    limitation_fragment_count: 0,
  };
}

function sorted(values) {
  return [...values].sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right)));
}

function exactUnion(denominator, classes) {
  const flattened = classes.flat();
  assert.equal(new Set(flattened).size, flattened.length);
  assert.deepEqual(sorted(flattened), sorted(denominator));
}

function reconstruct(pages, expected) {
  const buys = [];
  const packages = [];
  const buyClasses = {
    full: [],
    partial: [],
    unsupported: [],
    unknown: [],
    notOwed: [],
  };
  const packageClasses = {
    covered: [],
    unsupported: [],
    unknown: [],
    notOwed: [],
  };
  const fragments = [];
  const first = pages[0];

  pages.forEach((response, index) => {
    assert.equal(response.page_index, index);
    assert.equal(response.account_id, first.account_id);
    assert.equal(response.ledger_snapshot_id, first.ledger_snapshot_id);
    assert.equal(response.ledger_as_of, first.ledger_as_of);
    assert.deepEqual(response.selection, first.selection);
    assert.deepEqual(response.resolved_delivery_config_generations, first.resolved_delivery_config_generations);
    assert.deepEqual(response.coverage_owner, first.coverage_owner);
    assert.equal(response.evaluated_at, first.evaluated_at);
    assert.equal(response.walk_expires_at, first.walk_expires_at);

    const page = response.page;
    exactUnion(page.media_buy_ids, [
      page.fully_covered_media_buy_ids,
      page.partially_covered_media_buy_ids,
      page.unsupported_media_buy_ids,
      page.unknown_media_buy_ids,
      page.not_owed_media_buy_ids ?? [],
    ]);
    exactUnion(page.package_ids, [
      page.covered_package_ids,
      page.unsupported_package_ids,
      page.unknown_package_ids,
      page.not_owed_package_ids ?? [],
    ]);

    const progress = page.media_buy_ids.length + page.package_ids.length + page.limitations.length;
    const emptyInitialScope = pages.length === 1 && index === 0 && response.final;
    if (!emptyInitialScope) assert.ok(progress > 0);
    assert.equal(response.final, index === pages.length - 1);
    assert.equal(Object.hasOwn(response, 'next_coverage_cursor'), !response.final);
    assert.equal(Object.hasOwn(response, 'full_scope'), response.final);

    buys.push(...page.media_buy_ids);
    packages.push(...page.package_ids);
    buyClasses.full.push(...page.fully_covered_media_buy_ids);
    buyClasses.partial.push(...page.partially_covered_media_buy_ids);
    buyClasses.unsupported.push(...page.unsupported_media_buy_ids);
    buyClasses.unknown.push(...page.unknown_media_buy_ids);
    buyClasses.notOwed.push(...(page.not_owed_media_buy_ids ?? []));
    packageClasses.covered.push(...page.covered_package_ids);
    packageClasses.unsupported.push(...page.unsupported_package_ids);
    packageClasses.unknown.push(...page.unknown_package_ids);
    packageClasses.notOwed.push(...(page.not_owed_package_ids ?? []));
    fragments.push(...page.limitations);
  });

  assert.deepEqual(buys, sorted(buys));
  assert.deepEqual(packages, sorted(packages));
  assert.equal(new Set(buys).size, buys.length);
  assert.equal(new Set(packages).size, packages.length);
  assert.deepEqual(buys, expected.mediaBuyIds);
  assert.deepEqual(buyClasses.full, expected.fullyCoveredMediaBuyIds);
  assert.deepEqual(buyClasses.partial, expected.partiallyCoveredMediaBuyIds);
  assert.deepEqual(buyClasses.unsupported, expected.unsupportedMediaBuyIds);
  assert.deepEqual(buyClasses.unknown, expected.unknownMediaBuyIds);
  assert.deepEqual(buyClasses.notOwed, expected.notOwedMediaBuyIds);
  assert.deepEqual(packages, expected.packageIds);
  assert.deepEqual(packageClasses.covered, expected.coveredPackageIds);
  assert.deepEqual(packageClasses.unsupported, expected.unsupportedPackageIds);
  assert.deepEqual(packageClasses.unknown, expected.unknownPackageIds);
  assert.deepEqual(packageClasses.notOwed, expected.notOwedPackageIds);

  const limitations = new Map();
  for (const fragment of fragments) {
    const group = limitations.get(fragment.limitation_ordinal) ?? [];
    group.push(fragment);
    limitations.set(fragment.limitation_ordinal, group);
  }
  assert.deepEqual([...limitations.keys()], Array.from({ length: limitations.size }, (_, index) => index));
  const expectedFragmentOrder = [];
  const logicalLimitations = [];
  for (const group of limitations.values()) {
    assert.deepEqual(group.map(fragment => fragment.fragment_index), Array.from({ length: group.length }, (_, index) => index));
    assert.ok(group.every(fragment => fragment.fragment_count === group.length));
    assert.ok(group.every(fragment => fragment.reason === group[0].reason));
    assert.ok(group.every(fragment => fragment.media_buy_id === group[0].media_buy_id));
    const groupedPackages = group.flatMap(fragment => fragment.package_ids ?? []);
    assert.equal(new Set(groupedPackages).size, groupedPackages.length);
    assert.deepEqual(groupedPackages, sorted(groupedPackages));
    expectedFragmentOrder.push(...group.map(fragment => [fragment.limitation_ordinal, fragment.fragment_index]));
    logicalLimitations.push({
      reason: group[0].reason,
      mediaBuyId: group[0].media_buy_id,
      packageIds: groupedPackages,
    });
  }
  assert.deepEqual(fragments.map(fragment => [fragment.limitation_ordinal, fragment.fragment_index]), expectedFragmentOrder);
  assert.deepEqual(logicalLimitations, expected.limitations);

  const final = pages.at(-1).full_scope;
  assert.equal(final.media_buy_count, buys.length);
  assert.equal(final.package_count, packages.length);
  assert.equal(final.limitation_count, limitations.size);
  assert.equal(final.limitation_fragment_count, fragments.length);
  const owedUnknown = buyClasses.unknown.length + packageClasses.unknown.length;
  const gaps = buyClasses.partial.length + buyClasses.unsupported.length + packageClasses.unsupported.length + owedUnknown;
  const supported = buyClasses.full.length + buyClasses.partial.length + packageClasses.covered.length;
  const status = gaps === 0 ? 'full' : supported > 0 ? 'partial' : owedUnknown > 0 ? 'unknown' : 'none';
  assert.equal(status, expected.status);
  assert.equal(final.status, status);
  return { buys, packages, limitations };
}

let validateRequest;
let validateResponse;
let validateDeliveryResponse;
let validateConfigState;
let validateSyncAccountsResponse;
let validateListAccountsResponse;

before(async () => {
  [validateRequest, validateResponse, validateDeliveryResponse, validateConfigState, validateSyncAccountsResponse, validateListAccountsResponse] = await Promise.all([
    compile('/schemas/media-buy/get-reporting-status-request.json'),
    compile('/schemas/media-buy/get-reporting-status-response.json'),
    compile('/schemas/media-buy/get-media-buy-delivery-response.json'),
    compile('/schemas/core/reporting-delivery-config-state.json'),
    compile('/schemas/account/sync-accounts-response.json'),
    compile('/schemas/account/list-accounts-response.json'),
  ]);
});

test('page zero binds the issued tuple and excludes every flat or duplicate selector', () => {
  const request = {
    account: { account_id: 'acc_9510' },
    view: 'coverage',
    selection: { reporting_revision_id: 'rrv_9510' },
    coverage_owner: { kind: 'revision', reporting_revision_id: 'rrv_9510' },
    ledger_snapshot_id: 'ledger_page_zero',
    ledger_as_of: '2027-01-01T12:00:00Z',
    resolved_delivery_config_generations: [{
      delivery_config_id: 'analytics-daily',
      delivery_config_version: 1,
      feed_purpose: 'analytics',
    }],
    evaluated_at: '2027-01-01T00:00:00Z',
  };
  assert.equal(validateRequest(request), true, JSON.stringify(validateRequest.errors));
  for (const excluded of [
    { media_buy_ids: ['mb_1'] },
    { delivery_config_ids: ['analytics-daily'] },
    { feed_purposes: ['analytics'] },
    { period: { start: '2026-12-31T00:00:00Z', end: '2027-01-01T00:00:00Z' } },
    { health: ['healthy'] },
    { finality: ['snapshot'] },
    { reporting_revision_id: 'rrv_9510' },
    { pagination: { cursor: 'flat-cursor' } },
    { changes_after: 'flat-checkpoint' },
  ]) {
    assert.equal(validateRequest({ ...request, ...excluded }), false, JSON.stringify(excluded));
  }
  assert.equal(validateRequest({
    ...request,
    selection: { reporting_revision_id: 'rrv_9510', reporting_obligation_id: 'robl_9510' },
  }), false);
  assert.equal(validateRequest({ ...request, coverage_cursor: 'opaque-page-1' }), true, JSON.stringify(validateRequest.errors));
});

test('echoes a bounded explicit status query selection when an empty periods read owns no denominator', () => {
  const selected = ids('selected_mb', 100);
  const response = {
    status: 'completed',
    view: 'periods',
    account_id: 'acc_9510',
    ledger_snapshot_id: 'ledger_empty_periods',
    ledger_as_of: '2027-01-01T12:00:00Z',
    selection: { media_buy_ids: selected },
    resolved_delivery_config_generations: [],
    scope: {
      period_start: '2026-12-31T00:00:00Z',
      period_end: '2027-01-01T00:00:00Z',
      scope_closed: true,
      ledger_retained_from: '2026-12-31T00:00:00Z',
      coverage_complete: true,
    },
    periods: [],
    revisions: [],
    materializations: [],
    receipts: [],
    pagination: { has_more: false, total_count: 0 },
  };
  assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));
  assert.deepEqual(response.selection.media_buy_ids, selected);
  assert.equal(validateResponse({ ...response, selection: { media_buy_ids: ids('selected_mb', 101) } }), false);
  const mixedPagination = {
    ...response,
    page_index: 0,
    page: emptyPage(),
    final: false,
    next_coverage_cursor: 'coverage-cursor-on-flat-ledger',
  };
  assert.equal(validateResponse(mixedPagination), false, JSON.stringify(validateResponse.errors));
});

test('derives an obligation coverage selector without replacing the issuing periods query echo', () => {
  const wrapper = {
    status: 'completed',
    view: 'periods',
    account_id: obligationFixture.account_id,
    ledger_snapshot_id: 'ledger_obligation_owner',
    ledger_as_of: '2027-01-01T12:00:00Z',
    selection: { media_buy_ids: ['query_mb_0001'] },
    resolved_delivery_config_generations: [{
      delivery_config_id: obligationFixture.delivery_config_id,
      delivery_config_version: obligationFixture.delivery_config_version,
      feed_purpose: obligationFixture.feed_purpose,
    }],
    scope: {
      period_start: '2026-08-26T00:00:00Z',
      period_end: '2026-08-27T00:00:00Z',
      scope_closed: true,
      ledger_retained_from: '2026-08-26T00:00:00Z',
      coverage_complete: true,
    },
    periods: [structuredClone(obligationFixture)],
    revisions: [],
    materializations: [],
    receipts: [],
    pagination: { has_more: false, total_count: 1 },
  };
  assert.equal(validateResponse(wrapper), true, JSON.stringify(validateResponse.errors));

  const descriptor = wrapper.periods[0].coverage_descriptor;
  const request = {
    account: { account_id: wrapper.account_id },
    view: 'coverage',
    selection: { reporting_obligation_id: descriptor.coverage_owner.reporting_obligation_id },
    coverage_owner: structuredClone(descriptor.coverage_owner),
    ledger_snapshot_id: wrapper.ledger_snapshot_id,
    ledger_as_of: wrapper.ledger_as_of,
    resolved_delivery_config_generations: structuredClone(wrapper.resolved_delivery_config_generations),
    evaluated_at: descriptor.evaluated_at,
  };
  assert.equal(validateRequest(request), true, JSON.stringify(validateRequest.errors));
  assert.deepEqual(wrapper.selection, { media_buy_ids: ['query_mb_0001'] });
  assert.deepEqual(request.selection, { reporting_obligation_id: obligationFixture.reporting_obligation_id });
});

test('uses one nondisclosing unavailable shape for opaque coverage handles and defers dependent checkpoints', () => {
  const unavailable = unavailableControl();
  assert.equal(validateResponse(unavailable), true, JSON.stringify(validateResponse.errors));
  for (const disclosed of [
    { account_id: 'acc_9510' },
    { ledger_snapshot_id: 'foreign-snapshot' },
    { selection: { reporting_revision_id: 'foreign-revision' } },
    { coverage_owner: { kind: 'revision', reporting_revision_id: 'foreign-revision' } },
    { next_coverage_cursor: 'foreign-cursor' },
  ]) {
    assert.equal(validateResponse({ ...unavailable, ...disclosed }), false, JSON.stringify(disclosed));
  }
  assert.equal(validateResponse({
    ...unavailable,
    errors: [{ code: 'CURSOR_EXPIRED', message: 'Reporting status resource is unavailable.' }],
  }), false);
  assert.equal(validateResponse({
    ...unavailable,
    coverage_descriptor: {
      coverage_owner: { kind: 'revision', reporting_revision_id: 'foreign-revision' },
      evaluated_at: '2030-01-01T00:00:00Z',
    },
  }), false, JSON.stringify(validateResponse.errors));
  const responseSchema = readBuiltSchema('/schemas/media-buy/get-reporting-status-response.json');
  const requestSchema = readBuiltSchema('/schemas/media-buy/get-reporting-status-request.json');
  assert.match(requestSchema['x-adcp-validation'].verifier_constraints.coverage_binding, /Page zero.*continuation.*Reauthorize every call/);
  assert.match(requestSchema['x-adcp-validation'].verifier_constraints.coverage_unavailable, /CURSOR_EXPIRED/);
  assert.match(responseSchema['x-adcp-validation'].verifier_constraints.coverage_walk, /Replays before walk_expires_at return the same logical page/);
  assert.match(responseSchema['x-adcp-validation'].verifier_constraints.coverage_completion, /Persist a dependent changes_checkpoint only after/);
});

test('preserves the open result extension envelope on unavailable, summary, and revision controls', () => {
  for (const response of [unavailableControl(), summaryControl(), revisionControl()]) {
    assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));
    assert.deepEqual(response.seller_extension, { retained: true });
  }
});

test('rejects obligation periods nested on an unavailable response', () => {
  assert.equal(validateResponse({
    ...unavailableControl(),
    periods: [structuredClone(obligationFixture)],
  }), false, JSON.stringify(validateResponse.errors));
});

test('rejects revision metadata nested on an unavailable response', () => {
  assert.equal(validateResponse({
    ...unavailableControl(),
    revision: structuredClone(revisionFixture),
  }), false, JSON.stringify(validateResponse.errors));
});

test('rejects final coverage scope on a summary response', () => {
  assert.equal(validateResponse({
    ...summaryControl(),
    final: true,
    full_scope: completedFullScope(),
  }), false, JSON.stringify(validateResponse.errors));
});

test('rejects a coverage cursor on a revision response with flat pagination', () => {
  assert.equal(validateResponse({
    ...revisionControl(),
    next_coverage_cursor: 'coverage-cursor-on-revision',
  }), false, JSON.stringify(validateResponse.errors));
});

test('rejects final coverage scope on a revision response', () => {
  assert.equal(validateResponse({
    ...revisionControl(),
    final: true,
    full_scope: completedFullScope(),
  }), false, JSON.stringify(validateResponse.errors));
});

test('keeps one logical registration capped at 1,000 and exposes ready configuration coverage before obligations exist', () => {
  const configSchema = readBuiltSchema('/schemas/core/reporting-delivery-config.json');
  assert.equal(configSchema.properties.scope.properties.media_buy_ids.maxItems, 1000);

  const ready = {
    configuration: {
      delivery_config_id: 'analytics-daily',
      delivery_config_version: 1,
      offering_id: 'analytics-daily-core',
      active: true,
      feed_purpose: 'analytics',
      report_definition_id: 'daily-delivery-v1',
      reporting_profile: 'media_buy_delivery_v1',
      scope: { all_media_buys: true },
      coverage_requirement: 'allow_partial',
      required_finality: 'snapshot',
      reconciliation_mode: 'delivery_only',
      schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT1H' },
    },
    state: 'ready',
    validated_at: '2027-01-01T00:00:00Z',
    activated_at: '2027-01-01T00:00:01Z',
    current_coverage_descriptor: {
      coverage_owner: { kind: 'delivery_config', delivery_config_id: 'analytics-daily', delivery_config_version: 1 },
      evaluated_at: '2027-01-01T00:00:00Z',
    },
    current_coverage_context: {
      account_id: 'acc_9510',
      ledger_snapshot_id: 'ledger_ready_config',
      ledger_as_of: '2027-01-01T00:00:00Z',
      selection: { delivery_config_id: 'analytics-daily', delivery_config_version: 1 },
      resolved_delivery_config_generations: [{
        delivery_config_id: 'analytics-daily',
        delivery_config_version: 1,
        feed_purpose: 'analytics',
      }],
      walk_expires_at: '2027-01-01T00:15:00Z',
    },
  };
  assert.equal(validateConfigState(ready), true, JSON.stringify(validateConfigState.errors));
  assert.equal(validateSyncAccountsResponse({
    status: 'completed',
    accounts: [{
      account: { account_id: 'acc_9510' },
      account_id: 'acc_9510',
      action: 'unchanged',
      status: 'active',
      reporting_delivery_configs: [ready],
    }],
  }), true, JSON.stringify(validateSyncAccountsResponse.errors));
  assert.equal(validateListAccountsResponse({
    status: 'completed',
    accounts: [{
      account_id: 'acc_9510',
      name: 'Pinnacle reporting',
      status: 'active',
      reporting_delivery_configs: [ready],
    }],
  }), true, JSON.stringify(validateListAccountsResponse.errors));

  const page = {
    ...responseBase(
      ready.current_coverage_context.ledger_snapshot_id,
      0,
      ready.current_coverage_descriptor.coverage_owner,
      ready.current_coverage_context.selection,
    ),
    ledger_as_of: ready.current_coverage_context.ledger_as_of,
    evaluated_at: ready.current_coverage_descriptor.evaluated_at,
    walk_expires_at: ready.current_coverage_context.walk_expires_at,
    page: emptyPage(),
    final: true,
    full_scope: {
      status: 'full',
      media_buy_count: 0,
      package_count: 0,
      limitation_count: 0,
      limitation_fragment_count: 0,
    },
  };
  assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
});

test('reconstructs 1,001 buys and packages as 1,000 covered plus one unsupported', () => {
  const buyIds = ids('partial_mb', 1001);
  const packageIds = ids('partial_pkg', 1001);
  const expected = {
    mediaBuyIds: buyIds,
    fullyCoveredMediaBuyIds: buyIds.slice(0, 1000),
    partiallyCoveredMediaBuyIds: [],
    unsupportedMediaBuyIds: buyIds.slice(1000),
    unknownMediaBuyIds: [],
    notOwedMediaBuyIds: [],
    packageIds,
    coveredPackageIds: packageIds.slice(0, 1000),
    unsupportedPackageIds: packageIds.slice(1000),
    unknownPackageIds: [],
    notOwedPackageIds: [],
    limitations: [{
      reason: 'offering_unsupported',
      mediaBuyId: buyIds[1000],
      packageIds: [packageIds[1000]],
    }],
    status: 'partial',
  };
  const pages = [
    {
      ...responseBase('ledger_partial_1001', 0),
      page: {
        ...emptyPage(),
        media_buy_ids: buyIds.slice(0, 1000),
        fully_covered_media_buy_ids: buyIds.slice(0, 1000),
        package_ids: packageIds.slice(0, 1000),
        covered_package_ids: packageIds.slice(0, 1000),
      },
      final: false,
      next_coverage_cursor: 'partial-page-1',
    },
    {
      ...responseBase('ledger_partial_1001', 1),
      page: {
        ...emptyPage(),
        media_buy_ids: buyIds.slice(1000),
        unsupported_media_buy_ids: buyIds.slice(1000),
        package_ids: packageIds.slice(1000),
        unsupported_package_ids: packageIds.slice(1000),
        limitations: [{
          limitation_ordinal: 0,
          fragment_index: 0,
          fragment_count: 1,
          reason: 'offering_unsupported',
          media_buy_id: buyIds[1000],
          package_ids: [packageIds[1000]],
        }],
      },
      final: true,
      full_scope: {
        status: 'partial',
        media_buy_count: 1001,
        package_count: 1001,
        limitation_count: 1,
        limitation_fragment_count: 1,
      },
    },
  ];
  for (const page of pages) assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
  const reconstructed = reconstruct(pages, expected);
  assert.equal(reconstructed.buys.length, 1001);
  assert.equal(reconstructed.packages.length, 1001);
  const reordered = structuredClone(pages);
  reordered[0].page.fully_covered_media_buy_ids.reverse();
  for (const page of reordered) assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
  assert.throws(() => reconstruct(reordered, expected));
});

test('reconstructs 101 reasons as 100 plus one after both ID streams end', () => {
  const buyIds = ids('reason_mb', 101);
  const packageIds = ids('reason_pkg', 101);
  const fragments = buyIds.map((mediaBuyId, index) => ({
    limitation_ordinal: index,
    fragment_index: 0,
    fragment_count: 1,
    reason: 'offering_unsupported',
    media_buy_id: mediaBuyId,
    package_ids: [packageIds[index]],
  }));
  const expected = {
    mediaBuyIds: buyIds,
    fullyCoveredMediaBuyIds: [],
    partiallyCoveredMediaBuyIds: [],
    unsupportedMediaBuyIds: buyIds,
    unknownMediaBuyIds: [],
    notOwedMediaBuyIds: [],
    packageIds,
    coveredPackageIds: [],
    unsupportedPackageIds: packageIds,
    unknownPackageIds: [],
    notOwedPackageIds: [],
    limitations: fragments.map(fragment => ({
      reason: fragment.reason,
      mediaBuyId: fragment.media_buy_id,
      packageIds: fragment.package_ids,
    })),
    status: 'none',
  };
  const pages = [
    {
      ...responseBase('ledger_reasons_101', 0),
      page: {
        ...emptyPage(),
        media_buy_ids: buyIds,
        unsupported_media_buy_ids: buyIds,
        package_ids: packageIds,
        unsupported_package_ids: packageIds,
      },
      final: false,
      next_coverage_cursor: 'reasons-page-1',
    },
    {
      ...responseBase('ledger_reasons_101', 1),
      page: { ...emptyPage(), limitations: fragments.slice(0, 100) },
      final: false,
      next_coverage_cursor: 'reasons-page-2',
    },
    {
      ...responseBase('ledger_reasons_101', 2),
      page: { ...emptyPage(), limitations: fragments.slice(100) },
      final: true,
      full_scope: {
        status: 'none',
        media_buy_count: 101,
        package_count: 101,
        limitation_count: 101,
        limitation_fragment_count: 101,
      },
    },
  ];
  for (const page of pages) assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
  assert.equal(reconstruct(pages, expected).limitations.size, 101);
});

test('counts one 1,001-package limitation once across two ordered fragments', () => {
  const packageIds = ids('grouped_pkg', 1001);
  const owner = { kind: 'revision', reporting_revision_id: 'rrv_grouped_9510' };
  const selection = { reporting_revision_id: 'rrv_grouped_9510' };
  const expected = {
    mediaBuyIds: ['grouped_mb_0001'],
    fullyCoveredMediaBuyIds: [],
    partiallyCoveredMediaBuyIds: [],
    unsupportedMediaBuyIds: ['grouped_mb_0001'],
    unknownMediaBuyIds: [],
    notOwedMediaBuyIds: [],
    packageIds,
    coveredPackageIds: [],
    unsupportedPackageIds: packageIds,
    unknownPackageIds: [],
    notOwedPackageIds: [],
    limitations: [{
      reason: 'provider_limitation',
      mediaBuyId: 'grouped_mb_0001',
      packageIds,
    }],
    status: 'none',
  };
  const pages = [
    {
      ...responseBase('ledger_grouped_1001', 0, owner, selection),
      page: {
        ...emptyPage(),
        media_buy_ids: ['grouped_mb_0001'],
        unsupported_media_buy_ids: ['grouped_mb_0001'],
        package_ids: packageIds.slice(0, 1000),
        unsupported_package_ids: packageIds.slice(0, 1000),
      },
      final: false,
      next_coverage_cursor: 'grouped-page-1',
    },
    {
      ...responseBase('ledger_grouped_1001', 1, owner, selection),
      page: {
        ...emptyPage(),
        package_ids: packageIds.slice(1000),
        unsupported_package_ids: packageIds.slice(1000),
      },
      final: false,
      next_coverage_cursor: 'grouped-page-2',
    },
    {
      ...responseBase('ledger_grouped_1001', 2, owner, selection),
      page: {
        ...emptyPage(),
        limitations: [{
          limitation_ordinal: 0,
          fragment_index: 0,
          fragment_count: 2,
          reason: 'provider_limitation',
          media_buy_id: 'grouped_mb_0001',
          package_ids: packageIds.slice(0, 1000),
        }],
      },
      final: false,
      next_coverage_cursor: 'grouped-page-3',
    },
    {
      ...responseBase('ledger_grouped_1001', 3, owner, selection),
      page: {
        ...emptyPage(),
        limitations: [{
          limitation_ordinal: 0,
          fragment_index: 1,
          fragment_count: 2,
          reason: 'provider_limitation',
          media_buy_id: 'grouped_mb_0001',
          package_ids: packageIds.slice(1000),
        }],
      },
      final: true,
      full_scope: {
        status: 'none',
        media_buy_count: 1,
        package_count: 1001,
        limitation_count: 1,
        limitation_fragment_count: 2,
      },
    },
  ];
  for (const page of pages) assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
  const reconstructed = reconstruct(pages, expected);
  assert.equal(reconstructed.limitations.size, 1);
  const omittedFinalPackages = structuredClone(pages);
  delete omittedFinalPackages[3].page.limitations[0].package_ids;
  for (const page of omittedFinalPackages) assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
  assert.throws(() => reconstruct(omittedFinalPackages, expected));
});

test('preserves a buy-only reason as one logical limitation with no package list', () => {
  const expected = {
    mediaBuyIds: ['buy_only_mb'],
    fullyCoveredMediaBuyIds: [],
    partiallyCoveredMediaBuyIds: [],
    unsupportedMediaBuyIds: ['buy_only_mb'],
    unknownMediaBuyIds: [],
    notOwedMediaBuyIds: [],
    packageIds: [],
    coveredPackageIds: [],
    unsupportedPackageIds: [],
    unknownPackageIds: [],
    notOwedPackageIds: [],
    limitations: [{ reason: 'provider_limitation', mediaBuyId: 'buy_only_mb', packageIds: [] }],
    status: 'none',
  };
  const page = {
    ...responseBase('ledger_buy_only', 0),
    page: {
      ...emptyPage(),
      media_buy_ids: ['buy_only_mb'],
      unsupported_media_buy_ids: ['buy_only_mb'],
      limitations: [{
        limitation_ordinal: 0,
        fragment_index: 0,
        fragment_count: 1,
        reason: 'provider_limitation',
        media_buy_id: 'buy_only_mb',
      }],
    },
    final: true,
    full_scope: {
      status: 'none',
      media_buy_count: 1,
      package_count: 0,
      limitation_count: 1,
      limitation_fragment_count: 1,
    },
  };
  assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
  assert.equal(reconstruct([page], expected).limitations.size, 1);
  assert.equal(Object.hasOwn(page.page.limitations[0], 'package_ids'), false);
});

test('rejects a foreign limitation reference against the independent frozen buy set', () => {
  const page = {
    ...responseBase('ledger_foreign_reference', 0),
    page: {
      ...emptyPage(),
      media_buy_ids: ['owned_mb'],
      unsupported_media_buy_ids: ['owned_mb'],
      limitations: [{
        limitation_ordinal: 0,
        fragment_index: 0,
        fragment_count: 1,
        reason: 'provider_limitation',
        media_buy_id: 'foreign_mb',
      }],
    },
    final: true,
    full_scope: {
      status: 'none',
      media_buy_count: 1,
      package_count: 0,
      limitation_count: 1,
      limitation_fragment_count: 1,
    },
  };
  const expected = {
    mediaBuyIds: ['owned_mb'],
    fullyCoveredMediaBuyIds: [],
    partiallyCoveredMediaBuyIds: [],
    unsupportedMediaBuyIds: ['owned_mb'],
    unknownMediaBuyIds: [],
    notOwedMediaBuyIds: [],
    packageIds: [],
    coveredPackageIds: [],
    unsupportedPackageIds: [],
    unknownPackageIds: [],
    notOwedPackageIds: [],
    limitations: [{ reason: 'provider_limitation', mediaBuyId: 'owned_mb', packageIds: [] }],
    status: 'none',
  };
  assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
  assert.throws(() => reconstruct([page], expected));
});

test('rejects an empty trailing final page after coverage streams are exhausted', () => {
  const expected = {
    mediaBuyIds: ['owned_mb'],
    fullyCoveredMediaBuyIds: [],
    partiallyCoveredMediaBuyIds: [],
    unsupportedMediaBuyIds: ['owned_mb'],
    unknownMediaBuyIds: [],
    notOwedMediaBuyIds: [],
    packageIds: [],
    coveredPackageIds: [],
    unsupportedPackageIds: [],
    unknownPackageIds: [],
    notOwedPackageIds: [],
    limitations: [],
    status: 'none',
  };
  const first = {
    ...responseBase('ledger_empty_trailing', 0),
    page: {
      ...emptyPage(),
      media_buy_ids: ['owned_mb'],
      unsupported_media_buy_ids: ['owned_mb'],
    },
    final: false,
    next_coverage_cursor: 'empty-trailing-page',
  };
  const trailing = {
    ...responseBase('ledger_empty_trailing', 1),
    page: emptyPage(),
    final: true,
    full_scope: {
      status: 'none',
      media_buy_count: 1,
      package_count: 0,
      limitation_count: 0,
      limitation_fragment_count: 0,
    },
  };
  assert.equal(validateResponse(first), true, JSON.stringify(validateResponse.errors));
  assert.equal(validateResponse(trailing), true, JSON.stringify(validateResponse.errors));
  assert.throws(() => reconstruct([first, trailing], expected));
});

test('keeps revision not-owed IDs in the independent frozen sets while evaluating full status', () => {
  const owner = { kind: 'revision', reporting_revision_id: 'rrv_not_owed_9510' };
  const selection = { reporting_revision_id: 'rrv_not_owed_9510' };
  const page = {
    ...responseBase('ledger_not_owed_9510', 0, owner, selection),
    page: {
      ...emptyPage(),
      media_buy_ids: ['not_owed_mb', 'owed_mb'],
      fully_covered_media_buy_ids: ['owed_mb'],
      not_owed_media_buy_ids: ['not_owed_mb'],
      package_ids: ['not_owed_pkg', 'owed_pkg'],
      covered_package_ids: ['owed_pkg'],
      not_owed_package_ids: ['not_owed_pkg'],
    },
    final: true,
    full_scope: {
      status: 'full',
      media_buy_count: 2,
      package_count: 2,
      limitation_count: 0,
      limitation_fragment_count: 0,
    },
  };
  const expected = {
    mediaBuyIds: ['not_owed_mb', 'owed_mb'],
    fullyCoveredMediaBuyIds: ['owed_mb'],
    partiallyCoveredMediaBuyIds: [],
    unsupportedMediaBuyIds: [],
    unknownMediaBuyIds: [],
    notOwedMediaBuyIds: ['not_owed_mb'],
    packageIds: ['not_owed_pkg', 'owed_pkg'],
    coveredPackageIds: ['owed_pkg'],
    unsupportedPackageIds: [],
    unknownPackageIds: [],
    notOwedPackageIds: ['not_owed_pkg'],
    limitations: [],
    status: 'full',
  };
  assert.equal(validateResponse(page), true, JSON.stringify(validateResponse.errors));
  reconstruct([page], expected);
});

test('rejects a page-local denominator and classification swap before global assembly', () => {
  const expected = {
    mediaBuyIds: ['mb_a', 'mb_b'],
    fullyCoveredMediaBuyIds: ['mb_a', 'mb_b'],
    partiallyCoveredMediaBuyIds: [],
    unsupportedMediaBuyIds: [],
    unknownMediaBuyIds: [],
    notOwedMediaBuyIds: [],
    packageIds: [],
    coveredPackageIds: [],
    unsupportedPackageIds: [],
    unknownPackageIds: [],
    notOwedPackageIds: [],
    limitations: [],
    status: 'full',
  };
  const pages = [
    {
      ...responseBase('ledger_swapped', 0),
      page: {
        ...emptyPage(),
        media_buy_ids: ['mb_a'],
        fully_covered_media_buy_ids: ['mb_b'],
      },
      final: false,
      next_coverage_cursor: 'swapped-page-1',
    },
    {
      ...responseBase('ledger_swapped', 1),
      page: {
        ...emptyPage(),
        media_buy_ids: ['mb_b'],
        fully_covered_media_buy_ids: ['mb_a'],
      },
      final: true,
      full_scope: {
        status: 'full',
        media_buy_count: 2,
        package_count: 0,
        limitation_count: 0,
        limitation_fragment_count: 0,
      },
    },
  ];
  assert.throws(() => reconstruct(pages, expected));
});

test('keeps independently constructed complete revision metadata byte-identical across status and delivery snapshots', () => {
  const revisionSchema = readBuiltSchema('/schemas/core/reporting-revision.json');
  const obligationSchema = readBuiltSchema('/schemas/core/reporting-obligation.json');
  assert.match(revisionSchema['x-adcp-validation'].coverage, /coverage_owner\.reporting_revision_id MUST equal reporting_revision_id/);
  assert.match(obligationSchema['x-adcp-validation'].coverage_resolution, /coverage_owner\.reporting_obligation_id MUST equal reporting_obligation_id/);
  const statusResponse = {
    status: 'completed',
    view: 'revision',
    account_id: 'acc_9510',
    ledger_snapshot_id: 'ledger_status_s1',
    ledger_as_of: '2027-01-01T01:00:00Z',
    selection: { reporting_revision_id: 'rrv_stable_9510' },
    resolved_delivery_config_generations: [{
      delivery_config_id: 'analytics-daily',
      delivery_config_version: 1,
      feed_purpose: 'analytics',
    }],
    revision: {
      reporting_revision_id: 'rrv_stable_9510',
      revision_content_sha256: 'f'.repeat(64),
      report_definition_id: 'daily-delivery-v1',
      report_definition_uri: 'https://schemas.example/reporting/daily-delivery-v1.json',
      report_definition_sha256: 'e'.repeat(64),
      reporting_profile: 'media_buy_delivery_v1',
      schema_version: '1.0',
      schema_uri: 'https://schemas.example/reporting/media-buy-delivery-v1.json',
      schema_sha256: 'd'.repeat(64),
      schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
      schema_ref_policy: 'local_fragment_only',
      account_id: 'acc_9510',
      coverage_descriptor: {
        coverage_owner: { kind: 'revision', reporting_revision_id: 'rrv_stable_9510' },
        evaluated_at: '2027-01-01T00:00:00Z',
      },
      period: {
        start: '2026-12-31T00:00:00Z',
        end: '2027-01-01T00:00:00Z',
        source_timezone: 'UTC',
      },
      finality: 'snapshot',
      observed_at: '2027-01-01T00:05:00Z',
      data_through: '2027-01-01T00:00:00Z',
      data_through_precision: 'exact',
      row_count: 0,
      control_totals: [],
      created_at: '2027-01-01T00:05:01Z',
    },
    materializations: [],
    receipts: [],
    pagination: { has_more: false, total_count: 0 },
  };

  const deliveryResponse = {
    status: 'completed',
    account_id: 'acc_9510',
    ledger_snapshot_id: 'ledger_delivery_s2',
    ledger_as_of: '2027-01-01T02:00:00Z',
    selection: { reporting_revision_id: 'rrv_stable_9510' },
    resolved_delivery_config_generations: [{
      delivery_config_id: 'analytics-daily',
      delivery_config_version: 1,
      feed_purpose: 'analytics',
    }],
    coverage_walk_expires_at: '2027-01-01T02:15:00Z',
    reporting_period: {
      start: '2026-12-31T00:00:00Z',
      end: '2027-01-01T00:00:00Z',
    },
    reporting_revision: {
      reporting_revision_id: 'rrv_stable_9510',
      revision_content_sha256: 'f'.repeat(64),
      report_definition_id: 'daily-delivery-v1',
      report_definition_uri: 'https://schemas.example/reporting/daily-delivery-v1.json',
      report_definition_sha256: 'e'.repeat(64),
      reporting_profile: 'media_buy_delivery_v1',
      schema_version: '1.0',
      schema_uri: 'https://schemas.example/reporting/media-buy-delivery-v1.json',
      schema_sha256: 'd'.repeat(64),
      schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
      schema_ref_policy: 'local_fragment_only',
      account_id: 'acc_9510',
      coverage_descriptor: {
        coverage_owner: { kind: 'revision', reporting_revision_id: 'rrv_stable_9510' },
        evaluated_at: '2027-01-01T00:00:00Z',
      },
      period: {
        start: '2026-12-31T00:00:00Z',
        end: '2027-01-01T00:00:00Z',
        source_timezone: 'UTC',
      },
      finality: 'snapshot',
      observed_at: '2027-01-01T00:05:00Z',
      data_through: '2027-01-01T00:00:00Z',
      data_through_precision: 'exact',
      row_count: 0,
      control_totals: [],
      created_at: '2027-01-01T00:05:01Z',
    },
    reporting_revision_binding: {
      reporting_revision_id: 'rrv_stable_9510',
      row_count: 0,
      control_totals: [],
      content_sha256: 'f'.repeat(64),
    },
    reporting_rows: [],
    pagination: { has_more: false, total_count: 0 },
    media_buy_deliveries: [],
  };

  assert.equal(validateResponse(statusResponse), true, JSON.stringify(validateResponse.errors));
  assert.equal(validateDeliveryResponse(deliveryResponse), true, JSON.stringify(validateDeliveryResponse.errors));
  const statusRevisionBytes = JSON.stringify(statusResponse.revision);
  const deliveryRevisionBytes = JSON.stringify(deliveryResponse.reporting_revision);
  assert.equal(statusRevisionBytes, deliveryRevisionBytes);
  assert.notEqual(statusResponse.ledger_snapshot_id, deliveryResponse.ledger_snapshot_id);
});
