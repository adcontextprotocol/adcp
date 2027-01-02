const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');

const SCHEMA_ROOT = path.join(__dirname, '..', 'static', 'schemas', 'source');
const { ensureBuiltSchemas, readBuiltSchema } = require('../scripts/built-schemas.cjs');

ensureBuiltSchemas();

function readSchema(uri) {
  assert.match(uri, /^\/schemas\//);
  return JSON.parse(fs.readFileSync(path.join(SCHEMA_ROOT, uri.slice('/schemas/'.length)), 'utf8'));
}

async function compile(uri) {
  const ajv = new Ajv({ allErrors: true, strict: false, loadSchema: async ref => readBuiltSchema(ref) });
  addFormats(ajv);
  return ajv.compileAsync(readBuiltSchema(uri));
}

function assertSelfContainedReportingSchema(schema) {
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  const seen = new Set();
  const visit = (value, depth = 0) => {
    assert.ok(depth <= 64, 'reporting schema exceeds maximum depth');
    if (!value || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    assert.ok(seen.size <= 10000, 'reporting schema exceeds maximum node count');
    if (typeof value.$ref === 'string') assert.match(value.$ref, /^#/);
    assert.equal(Object.hasOwn(value, '$dynamicRef'), false);
    assert.equal(Object.hasOwn(value, '$recursiveRef'), false);
    for (const child of Object.values(value)) visit(child, depth + 1);
  };
  visit(schema);
}

function validateGoldenVectorSemantics(contract, canonicalize) {
  const vectors = [
    contract.golden_vectors.empty_report,
    contract.golden_vectors.ordering_encoding,
    ...(contract.golden_vectors.additional ?? []),
  ];
  const names = vectors.map(vector => vector.name);
  assert.equal(new Set(names).size, names.length, 'golden-vector names must be unique');

  for (const purpose of ['empty_report', 'ordering_encoding']) {
    assert.equal(
      vectors.filter(vector => vector.purpose === purpose).length,
      1,
      `${purpose} must occur exactly once`,
    );
  }

  assert.equal(contract.golden_vectors.empty_report.purpose, 'empty_report');
  assert.equal(contract.golden_vectors.ordering_encoding.purpose, 'ordering_encoding');
  assert.ok(
    (contract.golden_vectors.additional ?? []).every(vector => vector.purpose === 'additional'),
    'only additional vectors may appear in the additional collection',
  );

  const orderingVector = contract.golden_vectors.ordering_encoding;
  const sortedOrderingRows = [...orderingVector.input_rows].sort((left, right) => {
    const leftKey = Buffer.from(canonicalize(contract.primary_keys.map(key => left[key])));
    const rightKey = Buffer.from(canonicalize(contract.primary_keys.map(key => right[key])));
    return Buffer.compare(leftKey, rightKey);
  });
  assert.notDeepEqual(
    orderingVector.input_rows,
    sortedOrderingRows,
    'ordering_encoding input rows must not already be in canonical primary-key order',
  );
  assert.ok(
    orderingVector.input_rows.some(row => JSON.stringify(row) !== canonicalize(row)),
    'ordering_encoding must include an object whose member order differs from JCS order',
  );

  for (const vector of vectors) {
    const bytes = Buffer.from(vector.canonical_utf8_base64, 'base64');
    assert.equal(bytes.toString('base64'), vector.canonical_utf8_base64, `${vector.name} base64 must be canonical`);
    assert.equal(
      crypto.createHash('sha256').update(bytes).digest('hex'),
      vector.sha256,
      `${vector.name} SHA-256 must match its declared bytes`,
    );

    const sortedRows = [...vector.input_rows].sort((left, right) => {
      const leftKey = Buffer.from(canonicalize(contract.primary_keys.map(key => left[key])));
      const rightKey = Buffer.from(canonicalize(contract.primary_keys.map(key => right[key])));
      return Buffer.compare(leftKey, rightKey);
    });
    const canonicalBytes = Buffer.from(`[${sortedRows.map(row => canonicalize(row)).join(',')}]`);
    assert.deepEqual(canonicalBytes, bytes, `${vector.name} canonical bytes must match its input rows`);
  }
}

function isRecognizedIanaTimezone(value) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format();
    return !/^[+-]\d{2}:?\d{2}$/.test(value);
  } catch {
    return false;
  }
}

const revision = {
  reporting_revision_id: 'rrv_20260827_a',
  revision_content_sha256: 'f'.repeat(64),
  report_definition_id: 'rdef_daily_delivery_v1',
  report_definition_uri: 'https://schemas.example/reporting-definitions/daily-delivery-v1.json',
  report_definition_sha256: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee',
  reporting_profile: 'media_buy_delivery_v1',
  schema_version: '1.0',
  schema_uri: 'https://schemas.example/media-buy-delivery/v1.json',
  schema_sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
  schema_ref_policy: 'local_fragment_only',
  account_id: 'acc_123',
  coverage_descriptor: {
    coverage_owner: { kind: 'revision', reporting_revision_id: 'rrv_20260827_a' },
    evaluated_at: '2026-08-27T00:00:00Z',
  },
  period: {
    start: '2026-08-26T00:00:00Z',
    end: '2026-08-27T00:00:00Z',
    source_timezone: 'UTC',
  },
  finality: 'snapshot',
  observed_at: '2026-08-27T04:00:00Z',
  data_through: '2026-08-27T00:00:00Z',
  data_through_precision: 'exact',
  row_count: 0,
  control_totals: [
    { name: 'impressions', value: '0', value_type: 'integer', unit: 'impressions' },
    { name: 'spend', value: '0.00', value_type: 'decimal', unit: 'USD' },
  ],
  canonical_content_digest: {
    algorithm: 'sha256',
    value: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
    canonicalization_id: 'adcp-reporting-rows-v1',
    canonicalization_uri: 'https://schemas.example/reporting-canonicalization/v1.json',
    canonicalization_sha256: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
  },
  created_at: '2026-08-27T04:00:01Z',
};

const materialization = {
  reporting_materialization_id: 'rmat_20260827_a_1',
  reporting_revision_id: revision.reporting_revision_id,
  reporting_obligation_id: 'robl_20260826_daily',
  delivery_config_id: 'daily-share',
  delivery_config_version: 1,
  destination_ref: 'dest_shared_reporting',
  feed_purpose: 'analytics',
  method: 'dataset_share',
  transport: 'delta_sharing',
  attempt: 1,
  status: 'available',
  ready_at: '2026-08-27T04:00:16Z',
  resource: {
    resource_ref: 'rptres_20260827_a',
    kind: 'dataset',
    location: 'share.daily_reporting',
    native_version_ref: 'delta-table-version:1',
    immutability: 'native_version',
    expires_at: '2026-09-27T04:00:16Z',
    reader_compatibility: ['delta-sharing-open-client-v1'],
  },
  verification: {
    verified_at: '2026-08-27T04:00:16Z',
    verification_path: 'representative_consumer',
    verification_profile: 'canonical_digest',
    row_count: 0,
    control_totals: revision.control_totals,
    canonical_content_digest: revision.canonical_content_digest,
  },
  created_at: '2026-08-27T04:00:02Z',
};

const officialRevision = {
  ...revision,
  reporting_revision_id: 'rrv_20260827_b',
  coverage_descriptor: {
    coverage_owner: { kind: 'revision', reporting_revision_id: 'rrv_20260827_b' },
    evaluated_at: '2026-08-27T00:00:00Z',
  },
  finality: 'official',
  finality_basis: 'contractual_cutoff',
  finality_policy_id: 'analytics-daily-finality-v1',
  finalized_at: '2026-08-29T04:00:00Z',
  observed_at: '2026-08-29T04:00:00Z',
  supersedes_reporting_revision_id: revision.reporting_revision_id,
  row_count: 2,
  control_totals: [
    { name: 'impressions', value: '4200', value_type: 'integer', unit: 'impressions' },
    { name: 'spend', value: '7000.00', value_type: 'decimal', unit: 'USD' },
  ],
  canonical_content_digest: {
    algorithm: 'sha256',
    value: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    canonicalization_id: 'adcp-reporting-rows-v1',
    canonicalization_uri: 'https://schemas.example/reporting-canonicalization/v1.json',
    canonicalization_sha256: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
  },
  created_at: '2026-08-29T04:00:01Z',
};

const officialMaterialization = {
  reporting_materialization_id: 'rmat_20260827_b_1',
  reporting_revision_id: officialRevision.reporting_revision_id,
  reporting_obligation_id: 'robl_20260826_daily',
  delivery_config_id: 'daily-share',
  delivery_config_version: 1,
  destination_ref: 'dest_shared_reporting',
  feed_purpose: 'analytics',
  method: 'dataset_share',
  transport: 'delta_sharing',
  attempt: 1,
  status: 'available',
  ready_at: '2026-08-28T04:00:16Z',
  resource: {
    resource_ref: 'rptres_20260827_b',
    kind: 'dataset',
    location: 'share.daily_reporting',
    native_version_ref: 'delta-table-version:2',
    immutability: 'native_version',
    expires_at: '2026-09-28T04:00:16Z',
  },
  verification: {
    verified_at: '2026-08-28T04:00:16Z',
    verification_path: 'representative_consumer',
    verification_profile: 'canonical_digest',
    row_count: 2,
    control_totals: officialRevision.control_totals,
    canonical_content_digest: officialRevision.canonical_content_digest,
  },
  created_at: '2026-08-28T04:00:02Z',
};

describe('managed reporting status contract', () => {
  let validateConfig;
  let validateRequest;
  let validateResponse;
  let validateWebhook;
  let validateNotificationConfig;
  let validateCapabilities;
  let validateSyncAccounts;
  let validateConfigState;
  let validateObligation;
  let validateMaterialization;
  let validateVerification;
  let validateSchedule;
  let validateRevision;
  let validateManifest;
  let validateResource;
  let validateReceiptRequest;
  let validateReceiptResponse;
  let validateCanonicalizationContract;
  let validateScheduleOffering;
  let validateReportDefinition;
  let validateCoverage;
  let validateProductReportingCapabilities;
  let validateControlTotal;
  let validateAdjustment;
  let validateAdjustmentReceipt;
  let validateReliabilityStatistics;
  let validateLedgerWebhook;
  let validateStatusWebhook;
  let validateConsumerStatus;
  let validateStatusSyncRequest;
  let validateStatusSyncResponse;
  let validateStatusIssue;
  let canonicalize;

  before(async () => {
    [validateConfig, validateRequest, validateResponse, validateWebhook, validateNotificationConfig, validateCapabilities, validateSyncAccounts, validateConfigState, validateObligation, validateMaterialization, validateVerification, validateSchedule, validateRevision, validateManifest, validateResource, validateReceiptRequest, validateReceiptResponse, validateCanonicalizationContract, validateScheduleOffering, validateReportDefinition, validateCoverage, validateProductReportingCapabilities, validateControlTotal, validateAdjustment, validateAdjustmentReceipt, validateReliabilityStatistics, validateLedgerWebhook, validateStatusWebhook, validateConsumerStatus, validateStatusSyncRequest, validateStatusSyncResponse, validateStatusIssue] = await Promise.all([
      compile('/schemas/core/reporting-delivery-config.json'),
      compile('/schemas/media-buy/get-reporting-status-request.json'),
      compile('/schemas/media-buy/get-reporting-status-response.json'),
      compile('/schemas/core/reporting-delivery-ready-webhook.json'),
      compile('/schemas/core/notification-config.json'),
      compile('/schemas/protocol/get-adcp-capabilities-response.json'),
      compile('/schemas/account/sync-accounts-request.json'),
      compile('/schemas/core/reporting-delivery-config-state.json'),
      compile('/schemas/core/reporting-obligation.json'),
      compile('/schemas/core/reporting-materialization.json'),
      compile('/schemas/core/reporting-verification.json'),
      compile('/schemas/core/reporting-schedule.json'),
      compile('/schemas/core/reporting-revision.json'),
      compile('/schemas/core/reporting-file-manifest.json'),
      compile('/schemas/core/reporting-resource.json'),
      compile('/schemas/media-buy/sync-reporting-receipts-request.json'),
      compile('/schemas/media-buy/sync-reporting-receipts-response.json'),
      compile('/schemas/core/reporting-canonicalization-contract.json'),
      compile('/schemas/core/reporting-schedule-offering.json'),
      compile('/schemas/core/reporting-report-definition.json'),
      compile('/schemas/core/reporting-coverage.json'),
      compile('/schemas/core/reporting-capabilities.json'),
      compile('/schemas/core/reporting-control-total.json'),
      compile('/schemas/core/reporting-adjustment.json'),
      compile('/schemas/core/reporting-adjustment-receipt.json'),
      compile('/schemas/core/reporting-reliability-statistics.json'),
      compile('/schemas/core/reporting-ledger-changed-webhook.json'),
      compile('/schemas/core/reporting-status-changed-webhook.json'),
      compile('/schemas/core/reporting-consumer-status.json'),
      compile('/schemas/media-buy/sync-reporting-status-request.json'),
      compile('/schemas/media-buy/sync-reporting-status-response.json'),
      compile('/schemas/core/reporting-status-issue.json'),
    ]);
    canonicalize = (await import('canonicalize')).default;
  });

  it('declares product-scoped offerings and preserves partial snapshot coverage', () => {
    assert.equal(validateProductReportingCapabilities({
      available_reporting_frequencies: ['hourly', 'daily'],
      expected_delay_minutes: 15,
      timezone: 'UTC',
      supports_webhooks: true,
      reporting_delivery_offering_ids: ['pacing-hourly-s3', 'billing-daily-s3'],
      available_metrics: ['impressions', 'spend'],
      date_range_support: 'date_range',
    }), true, JSON.stringify(validateProductReportingCapabilities.errors));

    const partialCoverage = {
      status: 'partial',
      evaluated_at: '2026-08-27T00:00:00Z',
      media_buy_ids: ['mb_123'],
      fully_covered_media_buy_ids: [],
      partially_covered_media_buy_ids: ['mb_123'],
      unsupported_media_buy_ids: [],
      unknown_media_buy_ids: [],
      package_ids: [],
      covered_package_ids: [],
      unsupported_package_ids: [],
      unknown_package_ids: [],
      limitations: [{
        reason: 'offering_unsupported',
        media_buy_id: 'mb_123',
      }],
    };
    assert.equal(validateCoverage(partialCoverage), true, JSON.stringify(validateCoverage.errors));

    const emptyCoverage = {
      status: 'full',
      evaluated_at: '2026-08-27T00:00:00Z',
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
    assert.equal(validateCoverage(emptyCoverage), true, JSON.stringify(validateCoverage.errors));

    const coverageSemantics = readSchema('/schemas/core/reporting-coverage.json')['x-adcp-validation'].status;
    assert.match(coverageSemantics, /or partially covered media buy/);
    assert.match(coverageSemantics, /explicit empty denominator is full/);
    assert.match(coverageSemantics, /partially covered media buy counts as a covered item when excluding none and unknown/);

    const configuration = {
      delivery_config_id: 'pacing-hourly-s3',
      delivery_config_version: 1,
      offering_id: 'pacing-hourly-s3',
      active: true,
      feed_purpose: 'pacing',
      report_definition_id: revision.report_definition_id,
      reporting_profile: 'media_buy_delivery_v1',
      scope: { media_buy_ids: ['mb_123'] },
      coverage_requirement: 'allow_partial',
      required_finality: 'snapshot',
      reconciliation_mode: 'delivery_only',
      schedule: { period_duration: 'PT1H', alignment: 'utc', delivery_sla: 'PT15M' },
      method: { pattern: 'file_transfer', transport: 's3', orchestration: 'producer_managed', destination: { mode: 'existing', destination_ref: 'dest_s3' }, format: 'parquet' },
    };
    assert.equal(validateConfig(configuration), true, JSON.stringify(validateConfig.errors));
    delete configuration.coverage_requirement;
    assert.equal(validateConfig(configuration), false);
  });

  it('keeps canonical revisions destination-independent for multi-destination fan-out', () => {
    assert.equal(validateRevision(revision), true, JSON.stringify(validateRevision.errors));
    assert.equal(validateRevision({ ...revision, destination_ref: 'dest_should_not_be_here' }), false);
    const denominatorUnknown = structuredClone(revision);
    delete denominatorUnknown.coverage_descriptor;
    assert.equal(validateRevision(denominatorUnknown), false);

    assert.equal(validateRevision(officialRevision), true, JSON.stringify(validateRevision.errors));
    const unexplainedOfficial = structuredClone(officialRevision);
    delete unexplainedOfficial.finality_basis;
    assert.equal(validateRevision(unexplainedOfficial), false);
    assert.equal(validateRevision({ ...revision, finality_basis: 'stabilized' }), false);

    for (const [suffix, destinationRef] of [['s3', 'dest_s3'], ['bq', 'dest_bq'], ['dbx', 'dest_databricks']]) {
      const attempt = structuredClone(materialization);
      attempt.reporting_materialization_id = `rmat_fanout_${suffix}`;
      attempt.reporting_obligation_id = `robl_fanout_${suffix}`;
      attempt.delivery_config_id = `cfg-${suffix}`;
      attempt.destination_ref = destinationRef;
      assert.equal(validateMaterialization(attempt), true, JSON.stringify(validateMaterialization.errors));
      assert.equal(attempt.reporting_revision_id, revision.reporting_revision_id);
    }
  });

  it('defines a manifest-last file commit with checksums, counts, and control totals', () => {
    const manifest = {
      manifest_version: '1.0',
      complete: true,
      reporting_revision_id: revision.reporting_revision_id,
      reporting_obligation_id: 'robl_s3_daily',
      reporting_materialization_id: 'rmat_s3_daily_1',
      period: revision.period,
      format: 'parquet',
      compression: 'snappy',
      files: [{
        object_ref: '2026/08/26/part-000.parquet',
        size_bytes: 128,
        sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        row_count: 0,
        partition: { report_date: '2026-08-26' },
      }],
      total_size_bytes: 128,
      row_count: 0,
      control_totals: revision.control_totals,
      created_at: '2026-08-27T04:00:02Z',
    };
    assert.equal(validateManifest(manifest), true, JSON.stringify(validateManifest.errors));
    delete manifest.files[0].sha256;
    assert.equal(validateManifest(manifest), false);

    const resource = {
      resource_ref: 'resource-manifest-20260827',
      kind: 'manifest',
      location: 'reports/2026-08-27/manifest.json',
      immutability: 'immutable_location',
      expires_at: '2026-09-28T04:00:16Z',
    };
    assert.equal(validateResource(resource), false);
    resource.manifest_version = '1.0';
    resource.manifest_sha256 = 'd'.repeat(64);
    assert.equal(validateResource(resource), true, JSON.stringify(validateResource.errors));
  });

  it('records an authenticated consumer receipt instead of treating availability as agreement', () => {
    const receipt = {
      reporting_receipt_id: 'receipt-buyer-20260827-0001',
      reporting_obligation_id: materialization.reporting_obligation_id,
      reporting_revision_id: revision.reporting_revision_id,
      reporting_materialization_id: materialization.reporting_materialization_id,
      status: 'accepted',
      verification_profile: 'canonical_digest',
      observed_row_count: revision.row_count,
      observed_control_totals: revision.control_totals,
      observed_canonical_content_digest: revision.canonical_content_digest,
      consumer_commit_ref: 'buyer-ledger:20260827:42',
      observed_at: '2026-08-27T04:01:00Z',
    };
    assert.equal(validateReceiptRequest({
      adcp_version: '3.2-beta.8',
      adcp_major_version: 3,
      account: { account_id: 'acc_123' },
      idempotency_key: 'receipt-batch-20260827-0001',
      receipts: [receipt],
    }), true, JSON.stringify(validateReceiptRequest.errors));
    assert.equal(validateReceiptResponse({
      status: 'completed',
      results: [{ result: 'recorded', receipt: { ...receipt, received_at: '2026-08-27T04:01:01Z' } }],
    }), true, JSON.stringify(validateReceiptResponse.errors));

    delete receipt.observed_canonical_content_digest;
    assert.equal(validateReceiptRequest({
      account: { account_id: 'acc_123' },
      idempotency_key: 'receipt-batch-20260827-0002',
      receipts: [receipt],
    }), false);
  });

  it('supports file transfer, dataset share, and warehouse materialization without vendor enums', () => {
    for (const method of [
      { pattern: 'file_transfer', transport: 's3', orchestration: 'producer_managed', destination: { mode: 'existing', destination_ref: 'dest_s3' }, format: 'parquet' },
      { pattern: 'dataset_share', transport: 'snowflake_secure_sharing', orchestration: 'producer_managed', destination: { mode: 'existing', destination_ref: 'dest_sf' } },
      { pattern: 'warehouse_materialization', transport: 'gam_bigquery_transfer', orchestration: 'consumer_managed', destination: { mode: 'existing', destination_ref: 'dest_bq' } },
    ]) {
      const configuration = {
        delivery_config_id: `cfg-${method.pattern}`,
        delivery_config_version: 1,
        offering_id: `analytics-${method.pattern}`,
        active: true,
        feed_purpose: 'analytics',
        report_definition_id: revision.report_definition_id,
        reporting_profile: 'media_buy_delivery_v1',
        scope: { all_media_buys: true },
        coverage_requirement: 'full',
        required_finality: 'official',
        reconciliation_mode: 'delivery_only',
        schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT4H' },
        method,
      };
      assert.equal(validateConfig(configuration), true, JSON.stringify(validateConfig.errors));
      delete configuration.report_definition_id;
      assert.equal(validateConfig(configuration), false);
    }
  });

  it('configures caller-owned desired state through sync_accounts', () => {
    assert.equal(validateSyncAccounts({
      idempotency_key: 'sync-reporting-config-0001',
      accounts: [{
        account: { account_id: 'acc_123' },
        reporting_delivery_configs: [{
          delivery_config_id: 'daily-share',
          delivery_config_version: 1,
          offering_id: 'analytics-daily-delta',
          active: true,
          feed_purpose: 'analytics',
          report_definition_id: revision.report_definition_id,
          reporting_profile: 'media_buy_delivery_v1',
          scope: { all_media_buys: true },
          coverage_requirement: 'full',
          required_finality: 'official',
          reconciliation_mode: 'consumer_receipt',
          schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT4H' },
          method: {
            pattern: 'dataset_share',
            transport: 'delta_sharing',
            orchestration: 'producer_managed',
            destination: {
              mode: 'provision',
              provider: { domain: 'data-cloud.example' },
              access_mode: 'databricks_to_databricks',
              recipient: { cloud: 'aws', region: 'us-east-1', identity: 'recipient-sharing-id' },
            },
          },
        }],
        notification_configs: [{
          subscriber_id: 'reporting-ingest',
          url: 'https://buyer.example/webhooks/reporting',
          event_types: ['reporting.delivery_ready'],
          reporting_filter: { delivery_config_ids: ['daily-share'], feed_purposes: ['analytics'] },
          active: true,
        }],
      }],
    }), true, JSON.stringify(validateSyncAccounts.errors));

    const field = readSchema('/schemas/account/sync-accounts-request.json')
      .properties.accounts.items.properties.reporting_delivery_configs;
    assert.match(field.description, /authenticated caller, resolved account/);
    assert.match(field.description, /another caller's entries MUST NOT be read, replaced, or deleted/);
  });

  it('models pacing, analytics, and billing as independent scheduled feeds', () => {
    const base = {
      active: true,
      delivery_config_version: 1,
      offering_id: 'shared-reporting',
      report_definition_id: revision.report_definition_id,
      reporting_profile: 'media_buy_delivery_v1',
      scope: { all_media_buys: true },
      coverage_requirement: 'full',
      reconciliation_mode: 'delivery_only',
      method: {
        pattern: 'dataset_share',
        transport: 'delta_sharing',
        orchestration: 'producer_managed',
        destination: { mode: 'existing', destination_ref: 'dest_shared_reporting' },
      },
    };
    for (const configuration of [
      { ...base, delivery_config_id: 'pacing-15m', feed_purpose: 'pacing', required_finality: 'snapshot', schedule: { period_duration: 'PT15M', alignment: 'utc', delivery_sla: 'PT5M' } },
      { ...base, delivery_config_id: 'analytics-daily', feed_purpose: 'analytics', required_finality: 'official', schedule: { period_duration: 'P1D', alignment: 'account_timezone', delivery_sla: 'PT4H' } },
      { ...base, delivery_config_id: 'billing-cycle', feed_purpose: 'billing', required_finality: 'official', reconciliation_mode: 'consumer_receipt', schedule: { period_duration: 'P1M', alignment: 'billing_cycle', period_anchor: '2026-01-15T05:00:00Z', period_timezone: 'America/New_York', delivery_sla: 'P1D' } },
    ]) assert.equal(validateConfig(configuration), true, JSON.stringify(validateConfig.errors));

    assert.equal(validateConfig({
      ...base,
      delivery_config_id: 'invalid-billing-snapshot',
      feed_purpose: 'billing',
      required_finality: 'snapshot',
      schedule: { period_duration: 'P1M', alignment: 'billing_cycle', period_anchor: '2026-01-15T05:00:00Z', period_timezone: 'America/New_York', delivery_sla: 'P1D' },
    }), false);
    assert.equal(validateConfig({
      ...base,
      delivery_config_id: 'invalid-billing-without-receipt',
      feed_purpose: 'billing',
      required_finality: 'official',
      reconciliation_mode: 'delivery_only',
      schedule: { period_duration: 'P1M', alignment: 'billing_cycle', period_anchor: '2026-01-15T05:00:00Z', period_timezone: 'America/New_York', delivery_sla: 'P1D' },
    }), false);
  });

  it('reserves authoritative_party without loosening the seller-authoritative billing contract', () => {
    const billingBase = {
      active: true,
      delivery_config_version: 1,
      offering_id: 'shared-reporting',
      report_definition_id: revision.report_definition_id,
      reporting_profile: 'media_buy_delivery_v1',
      scope: { all_media_buys: true },
      coverage_requirement: 'full',
      delivery_config_id: 'billing-cycle',
      feed_purpose: 'billing',
      required_finality: 'official',
      schedule: { period_duration: 'P1M', alignment: 'billing_cycle', period_anchor: '2026-01-15T05:00:00Z', period_timezone: 'America/New_York', delivery_sla: 'P1D' },
      reconciliation_mode: 'consumer_receipt',
      method: {
        pattern: 'dataset_share',
        transport: 'delta_sharing',
        orchestration: 'producer_managed',
        destination: { mode: 'existing', destination_ref: 'dest_shared_reporting' },
      },
    };

    // Absence and an explicit seller value are identical, and both keep the
    // billing feed pinned to consumer_receipt + method.
    assert.equal(validateConfig(billingBase), true, JSON.stringify(validateConfig.errors));
    assert.equal(validateConfig({ ...billingBase, authoritative_party: 'seller' }), true, JSON.stringify(validateConfig.errors));
    const { method: _method, ...billingWithoutMethod } = billingBase;
    assert.equal(validateConfig({ ...billingWithoutMethod, reconciliation_mode: 'delivery_only' }), false);
    assert.equal(validateConfig({ ...billingWithoutMethod, authoritative_party: 'seller', reconciliation_mode: 'delivery_only' }), false);

    // The reserved consumer value relaxes only the chained billing constraint;
    // official finality still holds and the value itself stays schema-legal so
    // sellers reject it with UNSUPPORTED_FEATURE rather than a parse error.
    assert.equal(validateConfig({ ...billingWithoutMethod, authoritative_party: 'consumer', reconciliation_mode: 'delivery_only' }), true, JSON.stringify(validateConfig.errors));
    assert.equal(validateConfig({ ...billingWithoutMethod, authoritative_party: 'consumer', reconciliation_mode: 'delivery_only', required_finality: 'snapshot' }), false);
    assert.equal(validateConfig({ ...billingBase, authoritative_party: 'buyer' }), false);

    const configSchema = readSchema('/schemas/core/reporting-delivery-config.json');
    assert.equal(configSchema.properties.authoritative_party.default, 'seller');
    assert.match(configSchema['x-adcp-validation'].authoritative_party, /MUST reject a configuration generation declaring authoritative_party: consumer with UNSUPPORTED_FEATURE/);
    assert.match(configSchema['x-adcp-validation'].authoritative_party, /MUST NOT silently coerce the value to seller/);
    assert.match(
      readSchema('/schemas/core/reporting-consumer-status.json')['x-adcp-validation'].attribution,
      /authoritative_party: consumer/,
    );
  });

  it('returns seller-resolved destination setup without accepting credential material', () => {
    const configuration = {
      delivery_config_id: 'daily-share',
      delivery_config_version: 1,
      offering_id: 'analytics-daily-delta',
      active: true,
      feed_purpose: 'analytics',
      report_definition_id: revision.report_definition_id,
      reporting_profile: 'media_buy_delivery_v1',
      scope: { all_media_buys: true },
      coverage_requirement: 'full',
      required_finality: 'official',
      reconciliation_mode: 'consumer_receipt',
      schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT4H' },
      method: {
        pattern: 'dataset_share',
        transport: 'delta_sharing',
        orchestration: 'producer_managed',
        destination: {
          mode: 'provision',
          provider: { domain: 'data-cloud.example' },
          access_mode: 'open_sharing',
          recipient: { identity: 'reporting-team@buyer.example' },
        },
      },
    };
    assert.equal(validateConfigState({
      configuration,
      state: 'pending_setup',
      destination_ref: 'dest_share_123',
      setup: {
        action: 'activate_recipient',
        message: 'Sign in to the data platform to activate this recipient.',
        url: 'https://seller.example/setup/reporting/dest_share_123',
      },
    }), true, JSON.stringify(validateConfigState.errors));

    configuration.method.destination.recipient.token = 'not-allowed';
    assert.equal(validateConfig(configuration), false);
  });

  it('requires an explicit view and confines exact revision lookup to revision view', () => {
    assert.equal(validateRequest({ account: { account_id: 'acc_123' } }), false);
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'summary' }), true, JSON.stringify(validateRequest.errors));
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'revision' }), false);
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'revision', reporting_revision_id: revision.reporting_revision_id }), true, JSON.stringify(validateRequest.errors));
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'revision', reporting_revision_id: revision.reporting_revision_id, pagination: { max_results: 10 } }), true, JSON.stringify(validateRequest.errors));
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'summary', health: ['delayed'] }), false);
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'periods', delivery_config_ids: ['billing-cycle'], feed_purposes: ['billing'] }), true, JSON.stringify(validateRequest.errors));
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'periods', changes_after: 'checkpoint_0001' }), true, JSON.stringify(validateRequest.errors));
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'summary', changes_after: 'checkpoint_0001' }), false);
    assert.equal(validateRequest({ account: { account_id: 'acc_123' }, view: 'summary', ext: 'not-an-object' }), false);
  });

  it('rejects zero schedules and mutable configuration-generation reuse', () => {
    for (const value of ['P0D', 'PT0S', 'PT']) {
      assert.equal(validateSchedule({ period_duration: value, alignment: 'utc', delivery_sla: 'PT5M' }), false);
    }
    assert.equal(validateSchedule({ period_duration: 'PT5M', alignment: 'utc', delivery_sla: 'PT0S' }), true, JSON.stringify(validateSchedule.errors));
    assert.equal(validateSchedule({ period_duration: 'PT5M', alignment: 'utc', delivery_sla: 'PT' }), false);
    assert.equal(validateSchedule({ period_duration: 'P1M', alignment: 'billing_cycle', delivery_sla: 'P1D' }), false);
    assert.equal(validateSchedule({ period_duration: 'P1M', alignment: 'billing_cycle', period_anchor: '2026-01-15T05:00:00Z', delivery_sla: 'P1D' }), false);
    assert.equal(validateSchedule({ period_duration: 'P1M', alignment: 'billing_cycle', period_anchor: '2026-01-15T05:00:00Z', period_timezone: 'America/New_York', delivery_sla: 'P1D' }), true, JSON.stringify(validateSchedule.errors));
    assert.equal(validateSchedule({ period_duration: 'P1D', alignment: 'utc', period_anchor: '2026-01-15T05:00:00Z', delivery_sla: 'PT4H' }), false);
    assert.equal(validateSchedule({ period_duration: 'P1D', alignment: 'utc', period_timezone: 'America/New_York', delivery_sla: 'PT4H' }), false);
    assert.equal(validateSchedule({ period_duration: 'P1D', alignment: 'source_timezone', period_timezone: 'America/New_York', delivery_sla: 'PT8H' }), true, JSON.stringify(validateSchedule.errors));
    assert.equal(validateSchedule({ period_duration: 'P1D', alignment: 'source_timezone', delivery_sla: 'PT8H' }), false);
    assert.equal(validateSchedule({ period_duration: 'P1D', alignment: 'source_timezone', period_anchor: '2026-01-15T05:00:00Z', period_timezone: 'America/New_York', delivery_sla: 'PT8H' }), false);
    assert.equal(isRecognizedIanaTimezone('America/New_York'), true);
    assert.equal(isRecognizedIanaTimezone('UTC'), true);
    assert.equal(isRecognizedIanaTimezone('Not/A_Timezone'), false);
    assert.match(readSchema('/schemas/core/reporting-schedule.json')['x-adcp-validation'].iana_timezone, /Reject unknown identifiers/);
    const field = readSchema('/schemas/account/sync-accounts-request.json')
      .properties.accounts.items.properties.reporting_delivery_configs;
    assert.match(field['x-adcp-validation'].unique_config_generation, /Reject/);
    assert.match(field['x-adcp-validation'].immutable_generation, /identical feed\/profile\/scope/);
  });

  it('defines an executable canonicalization contract with cross-language vectors', () => {
    const contract = {
      contract_version: '1.0',
      media_type: 'application/vnd.adcp.reporting-canonicalization+json',
      algorithm: 'adcp_jcs_rows_v1',
      schema_sha256: revision.schema_sha256,
      primary_keys: ['media_buy_id', 'date'],
      golden_vectors: {
        empty_report: { name: 'empty', purpose: 'empty_report', input_rows: [], canonical_utf8_base64: 'W10=', sha256: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945' },
        ordering_encoding: { name: 'ordering', purpose: 'ordering_encoding', input_rows: [{ media_buy_id: 'b', date: '2026-08-26' }, { media_buy_id: 'a', date: '2026-08-26' }], canonical_utf8_base64: 'W3siZGF0ZSI6IjIwMjYtMDgtMjYiLCJtZWRpYV9idXlfaWQiOiJhIn0seyJkYXRlIjoiMjAyNi0wOC0yNiIsIm1lZGlhX2J1eV9pZCI6ImIifV0=', sha256: '54a318008a022606fdf2ad2a717bb9c6665825f717d15dc61369fb17bd5ab1d2' },
      },
    };
    assert.equal(validateCanonicalizationContract(contract), true, JSON.stringify(validateCanonicalizationContract.errors));
    validateGoldenVectorSemantics(contract, canonicalize);

    const ordinaryOnly = structuredClone(contract);
    ordinaryOnly.golden_vectors = { additional: [
      { ...ordinaryOnly.golden_vectors.empty_report, purpose: 'additional' },
      { ...ordinaryOnly.golden_vectors.ordering_encoding, purpose: 'additional' },
    ] };
    assert.equal(validateCanonicalizationContract(ordinaryOnly), false);

    const nonEmptyRequiredCase = structuredClone(contract);
    nonEmptyRequiredCase.golden_vectors.empty_report.input_rows = [{ media_buy_id: 'a', date: '2026-08-26' }];
    assert.equal(validateCanonicalizationContract(nonEmptyRequiredCase), false);

    const trivialOrderingCase = structuredClone(contract);
    trivialOrderingCase.golden_vectors.ordering_encoding = {
      name: 'trivial-ordering',
      purpose: 'ordering_encoding',
      input_rows: [],
      canonical_utf8_base64: 'W10=',
      sha256: '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945',
    };
    assert.equal(validateCanonicalizationContract(trivialOrderingCase), false);

    const alreadyOrderedCase = structuredClone(contract);
    alreadyOrderedCase.golden_vectors.ordering_encoding.input_rows.reverse();
    assert.throws(
      () => validateGoldenVectorSemantics(alreadyOrderedCase, canonicalize),
      /must not already be in canonical primary-key order/,
    );

    const duplicateRequiredPurpose = structuredClone(contract);
    duplicateRequiredPurpose.golden_vectors.additional = [{
      ...duplicateRequiredPurpose.golden_vectors.empty_report,
      name: 'empty-duplicate',
    }];
    assert.throws(
      () => validateGoldenVectorSemantics(duplicateRequiredPurpose, canonicalize),
      /empty_report must occur exactly once/,
    );

    const mismatchedDigest = structuredClone(contract);
    mismatchedDigest.golden_vectors.empty_report.sha256 = '0'.repeat(64);
    assert.throws(
      () => validateGoldenVectorSemantics(mismatchedDigest, canonicalize),
      /SHA-256 must match/,
    );
    assert.match(readSchema('/schemas/core/reporting-canonicalization-contract.json')['x-adcp-validation'].algorithm, /RFC 8785-encode/);
    assert.match(readSchema('/schemas/core/reporting-canonicalization-contract.json')['x-adcp-validation'].binding, /reproduce every golden vector/);
  });

  it('enforces control-value types and physical checksum lengths in JSON Schema', () => {
    assert.equal(validateControlTotal({ name: 'impressions', value: '42', value_type: 'integer' }), true);
    assert.equal(validateControlTotal({ name: 'spend', value: '42.50', value_type: 'decimal' }), true);
    assert.equal(validateControlTotal({ name: 'impressions', value: '1.5', value_type: 'integer' }), false);

    const verification = {
      verified_at: '2026-08-27T04:00:16Z',
      verification_path: 'producer',
      verification_profile: 'manifest_checksums',
      row_count: 2,
      control_totals: [],
      physical_checksums: [
        { object_ref: 'part-000.jsonl', algorithm: 'sha256', value: 'a'.repeat(64) },
        { object_ref: 'part-000.jsonl', algorithm: 'sha512', value: 'b'.repeat(128) },
      ],
    };
    assert.equal(validateVerification(verification), true, JSON.stringify(validateVerification.errors));

    verification.physical_checksums[0].value = 'a'.repeat(128);
    assert.equal(validateVerification(verification), false);
    verification.physical_checksums[0].value = 'a'.repeat(64);
    verification.physical_checksums[1].value = 'b'.repeat(64);
    assert.equal(validateVerification(verification), false);
  });

  it('separates global schedule constraints from account billing anchors', () => {
    assert.equal(validateScheduleOffering({ period_duration: 'P1M', alignment: 'billing_cycle', period_anchor_policy: 'configurable', delivery_sla: 'P1D' }), true, JSON.stringify(validateScheduleOffering.errors));
    assert.equal(validateScheduleOffering({ period_duration: 'P1M', alignment: 'billing_cycle', period_anchor_policy: 'fixed', period_anchor: '2026-01-31T05:00:00Z', period_timezone: 'America/New_York', delivery_sla: 'P1D' }), true, JSON.stringify(validateScheduleOffering.errors));
    assert.equal(validateScheduleOffering({ period_duration: 'P1M', alignment: 'billing_cycle', period_anchor_policy: 'fixed', delivery_sla: 'P1D' }), false);
    assert.equal(validateScheduleOffering({ period_duration: 'P1D', alignment: 'source_timezone', period_timezone_policy: 'fixed', period_timezone: 'America/New_York', delivery_sla: 'PT8H' }), true, JSON.stringify(validateScheduleOffering.errors));
    assert.equal(validateScheduleOffering({ period_duration: 'P1D', alignment: 'source_timezone', period_timezone_policy: 'account_resolved', delivery_sla: 'PT8H' }), true, JSON.stringify(validateScheduleOffering.errors));
    assert.equal(validateScheduleOffering({ period_duration: 'P1D', alignment: 'source_timezone', period_timezone_policy: 'account_resolved', period_timezone: 'America/New_York', delivery_sla: 'PT8H' }), false);
    assert.match(readSchema('/schemas/core/reporting-schedule.json')['x-adcp-validation'].period_generation, /origin and the interval ordinal/);
    assert.match(readSchema('/schemas/core/reporting-schedule.json')['x-adcp-validation'].period_generation, /1970-01-01T00:00:00Z as interval zero/);
    assert.equal(validateSchedule({ period_duration: 'P2D', alignment: 'utc', delivery_sla: 'PT4H' }), true, JSON.stringify(validateSchedule.errors));
  });

  it('pins inspectable source, restatement, and finality semantics', () => {
    const definition = {
      contract_version: '1.1',
      media_type: 'application/vnd.adcp.reporting-definition+json',
      report_definition_id: revision.report_definition_id,
      reporting_profile: revision.reporting_profile,
      grain: 'media_buy-day',
      source: {
        provider: { domain: 'social.example' },
        system: 'insights',
        api_version: 'v25.0',
        query_semantics: { attribution_window: ['7d_click', '1d_view'], action_report_time: 'conversion' },
      },
      calendar: { timezone_basis: 'account_timezone' },
      metrics: [{ name: 'spend', source_expression: 'spend', aggregation: 'sum', unit: 'account_currency' }],
      dimensions: ['account_id', 'media_buy_id', 'period_start'],
      restatement_policy: { source_requery_duration: 'P28D', emit_only_on_content_change: true, official_correction_mode: 'adjustments_only' },
      finality_policies: [{ finality_policy_id: officialRevision.finality_policy_id, basis: 'contractual_cutoff', duration_after_period_end: 'P2D' }],
    };
    assert.equal(validateReportDefinition(definition), true, JSON.stringify(validateReportDefinition.errors));
    assert.match(readSchema('/schemas/core/reporting-report-definition.json')['x-adcp-validation'].binding, /official revision/);

    // custody is optional, so a definition without it stays valid and keeps its digest.
    const custodyEnum = readSchema('/schemas/enums/reporting-custody.json');
    assert.deepEqual(custodyEnum.enum, ['system_of_record', 'upstream_derived']);
    assert.deepEqual(Object.keys(custodyEnum.enumDescriptions), custodyEnum.enum);
    assert.equal(custodyEnum['x-added-in'], '3.3.0');
    const sourceCustody = readSchema('/schemas/core/reporting-report-definition.json').properties.source.properties.custody;
    assert.equal(sourceCustody.$ref, '/schemas/enums/reporting-custody.json');
    assert.equal(sourceCustody['x-added-in'], '3.3.0');
    for (const custody of custodyEnum.enum) {
      const withCustody = { ...definition, source: { ...definition.source, custody } };
      assert.equal(validateReportDefinition(withCustody), true, JSON.stringify(validateReportDefinition.errors));
    }
    assert.equal(validateReportDefinition({ ...definition, source: { ...definition.source, custody: 'shared' } }), false);
  });

  it('returns auditable summary scope and does not allow complete on an open scope', () => {
    const response = {
      status: 'completed',
      view: 'summary',
      ledger_snapshot_id: 'ledger_20260828_001',
      ledger_as_of: '2026-08-28T12:00:00Z',
      account_id: 'acc_123',
      selection: { all_accessible_media_buys: true },
      resolved_delivery_config_generations: [{ delivery_config_id: 'daily-share', delivery_config_version: 1, feed_purpose: 'analytics' }],
      scope: {
        period_start: '2026-08-01T00:00:00Z',
        period_end: '2026-08-28T00:00:00Z',
        scope_closed: false,
        ledger_retained_from: '2026-07-29T00:00:00Z',
        coverage_complete: true,
      },
      health: 'healthy',
      coverage_descriptor: {
        coverage_owner: { kind: 'summary' },
        evaluated_at: '2026-08-28T00:00:00Z',
      },
      data_through: '2026-08-27T00:00:00Z',
      next_expected_at: '2026-08-28T04:00:00Z',
      obligation_counts: { total: 27, waiting: 1, healthy: 26, delayed: 0, action_required: 0, complete: 0 },
      issues: [],
    };
    assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));
    response.health = 'complete';
    assert.equal(validateResponse(response), false);
    response.health = 'healthy';
    response.scope.coverage_complete = false;
    assert.equal(validateResponse(response), false);
    response.health = 'action_required';
    response.issues = [{
      issue_id: 'iss_history_unavailable_daily_share',
      code: 'HISTORY_UNAVAILABLE',
      severity: 'action_required',
      responsible_party: 'seller',
      recommended_action: 'contact_seller',
      delivery_config_id: 'daily-share',
      delivery_config_version: 1,
      feed_purpose: 'analytics',
    }];
    assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));
  });

  it('counts unmet consumer-status deadlines without letting silence change health', () => {
    const response = {
      status: 'completed',
      view: 'summary',
      ledger_snapshot_id: 'ledger_20260828_003',
      ledger_as_of: '2026-08-28T12:00:00Z',
      account_id: 'acc_123',
      selection: { all_accessible_media_buys: true },
      resolved_delivery_config_generations: [{ delivery_config_id: 'daily-share', delivery_config_version: 1, feed_purpose: 'analytics' }],
      scope: {
        period_start: '2026-08-01T00:00:00Z',
        period_end: '2026-08-28T00:00:00Z',
        scope_closed: false,
        ledger_retained_from: '2026-07-29T00:00:00Z',
        coverage_complete: true,
      },
      health: 'healthy',
      coverage_descriptor: {
        coverage_owner: { kind: 'summary' },
        evaluated_at: '2026-08-28T00:00:00Z',
      },
      data_through: '2026-08-27T00:00:00Z',
      next_expected_at: '2026-08-28T04:00:00Z',
      // The buyer has posted no status for 4 of 27 elapsed periods. Seller
      // health stays healthy: silence is a counted unknown, not an issue.
      obligation_counts: { total: 27, waiting: 1, healthy: 26, delayed: 0, action_required: 0, complete: 0, consumer_status_pending: 4 },
      issues: [],
    };
    assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));

    // It overlaps the health counts rather than partitioning them, so it may
    // legitimately exceed any single health bucket.
    response.obligation_counts.consumer_status_pending = 27;
    assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));
    response.obligation_counts.consumer_status_pending = 0;
    assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));
    response.obligation_counts.consumer_status_pending = -1;
    assert.equal(validateResponse(response), false);
    delete response.obligation_counts.consumer_status_pending;
    assert.equal(
      validateResponse(response),
      true,
      `the count stays optional for sellers that do not advertise consumer_status_task: ${JSON.stringify(validateResponse.errors)}`,
    );
    response.obligation_counts.consumer_status_overdue = 4;
    // Open by default (DR-0036): an unknown count key validates.
    assert.equal(validateResponse(response), true, 'obligation_counts accepts an unknown key');
    assert.match(
      readSchema('/schemas/media-buy/get-reporting-status-response.json')['x-adcp-validation'].incremental_repair,
      /requires obligation_counts.consumer_status_pending on the summary view/,
    );
  });

  it('represents an unfiltered account with no reporting configurations as an empty scope', () => {
    const response = {
      status: 'completed',
      view: 'periods',
      ledger_snapshot_id: 'ledger_empty_001',
      ledger_as_of: '2026-08-29T12:00:00Z',
      changes_checkpoint: 'checkpoint_empty_001',
      account_id: 'acc_123',
      selection: { all_accessible_media_buys: true },
      resolved_delivery_config_generations: [],
      scope: {
        period_start: '2026-08-01T00:00:00Z',
        period_end: '2026-08-29T00:00:00Z',
        scope_closed: true,
        ledger_retained_from: '2026-08-01T00:00:00Z',
        coverage_complete: true,
      },
      health: 'complete',
      data_through: null,
      obligation_counts: {
        total: 0,
        waiting: 0,
        healthy: 0,
        delayed: 0,
        action_required: 0,
        complete: 0,
      },
      issues: [],
      periods: [],
      revisions: [],
      adjustments: [],
      consumer_statuses: [],
      materializations: [],
      receipts: [],
      pagination: { has_more: false, total_count: 0 },
    };
    assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));
    assert.match(
      readSchema('/schemas/media-buy/get-reporting-status-response.json')['x-adcp-validation'].empty_scope,
      /reporting_delivery_configs: \[\]/,
    );
  });

  it('retains a zero-row revision and consumer-verified native resource evidence', () => {
    assert.equal(validateResponse({
      status: 'completed',
      view: 'revision',
      ledger_snapshot_id: 'ledger_20260828_002',
      ledger_as_of: '2026-08-28T12:00:00Z',
      account_id: 'acc_123',
      selection: { reporting_revision_id: revision.reporting_revision_id },
      resolved_delivery_config_generations: [{ delivery_config_id: 'daily-share', delivery_config_version: 1, feed_purpose: 'analytics' }],
      revision,
      adjustments: [],
      consumer_statuses: [],
      materializations: [materialization],
      receipts: [],
      pagination: { has_more: false, total_count: 1 },
    }), true, JSON.stringify(validateResponse.errors));
  });

  it('records buyer status without turning it into measurement or billing evidence', () => {
    const base = {
      reporting_status_id: 'status_20260826_daily_001',
      delivery_config_id: 'daily-share',
      delivery_config_version: 1,
      report_definition_id: revision.report_definition_id,
      period: revision.period,
      status_as_of: '2026-08-27T04:05:00Z',
    };
    const received = {
      ...base,
      consumer_status: 'received',
      reporting_obligation_id: 'robl_20260826_daily',
      reporting_revision_id: revision.reporting_revision_id,
      observed_revision_content_sha256: revision.revision_content_sha256,
    };
    assert.equal(validateConsumerStatus(received), true, JSON.stringify(validateConsumerStatus.errors));
    assert.equal(validateConsumerStatus({ ...received, consumer_commit_ref: 'warehouse-load:20260827.0042' }), true);
    assert.equal(validateConsumerStatus({ ...received, consumer_commit_ref: 'https://buyer.example/runbook' }), false);

    const obligationMissing = {
      ...base,
      reporting_status_id: 'status_20260826_daily_002',
      consumer_status: 'obligation_missing',
      seller_ledger_snapshot_id: 'ledger_20260827_001',
      seller_ledger_as_of: '2026-08-27T04:05:00Z',
    };
    assert.equal(validateConsumerStatus(obligationMissing), true, JSON.stringify(validateConsumerStatus.errors));
    assert.equal(validateConsumerStatus({ ...obligationMissing, reporting_obligation_id: 'robl_20260826_daily' }), false);

    const revisionMissing = {
      ...base,
      reporting_status_id: 'status_20260826_daily_003',
      consumer_status: 'revision_missing',
      reporting_obligation_id: 'robl_20260826_daily',
    };
    assert.equal(validateConsumerStatus(revisionMissing), true, JSON.stringify(validateConsumerStatus.errors));

    const unreadable = {
      ...base,
      reporting_status_id: 'status_20260826_daily_004',
      consumer_status: 'unreadable',
      reporting_obligation_id: 'robl_20260826_daily',
      reporting_revision_id: revision.reporting_revision_id,
      failure_code: 'access_denied',
    };
    assert.equal(validateConsumerStatus(unreadable), true, JSON.stringify(validateConsumerStatus.errors));
    assert.equal(validateConsumerStatus({ ...unreadable, observed_revision_content_sha256: revision.revision_content_sha256 }), false);
    assert.equal(validateConsumerStatus({ ...unreadable, mismatch_code: 'coverage_short' }), false);

    // content_mismatch names a contract fact the accepted generation already
    // fixed, and proves which exact bytes the consumer read.
    const contentMismatch = {
      ...base,
      reporting_status_id: 'status_20260826_daily_005',
      consumer_status: 'content_mismatch',
      reporting_obligation_id: 'robl_20260826_daily',
      reporting_revision_id: revision.reporting_revision_id,
      observed_revision_content_sha256: revision.revision_content_sha256,
      mismatch_code: 'scope_media_buy_missing',
    };
    assert.equal(validateConsumerStatus(contentMismatch), true, JSON.stringify(validateConsumerStatus.errors));
    for (const code of ['coverage_short', 'metric_missing', 'schema_nonconformant', 'currency_mismatch', 'period_mismatch']) {
      assert.equal(validateConsumerStatus({ ...contentMismatch, mismatch_code: code }), true, code);
    }
    assert.equal(validateConsumerStatus({ ...contentMismatch, mismatch_code: 'impression_variance' }), false);
    const { mismatch_code: _code, ...contentMismatchWithoutCode } = contentMismatch;
    assert.equal(validateConsumerStatus(contentMismatchWithoutCode), false);
    const { observed_revision_content_sha256: _digest, ...contentMismatchWithoutDigest } = contentMismatch;
    assert.equal(validateConsumerStatus(contentMismatchWithoutDigest), false);
    assert.equal(validateConsumerStatus({ ...contentMismatch, failure_code: 'integrity_mismatch' }), false);
    assert.equal(validateConsumerStatus({ ...received, mismatch_code: 'coverage_short' }), false);
    assert.equal(validateConsumerStatus({ ...obligationMissing, mismatch_code: 'coverage_short' }), false);
    assert.equal(validateConsumerStatus({ ...revisionMissing, mismatch_code: 'coverage_short' }), false);
    assert.match(
      readSchema('/schemas/core/reporting-consumer-status.json')['x-adcp-validation'].revision_binding,
      /MUST NOT use content_mismatch to dispute how many impressions the seller counted/,
    );

    const request = {
      adcp_version: '3.2',
      adcp_major_version: 3,
      account: { account_id: 'acc_123' },
      idempotency_key: '019db314-4f2a-7c91-bf38-e0df4020bb0b',
      statuses: [obligationMissing],
    };
    assert.equal(validateStatusSyncRequest(request), true, JSON.stringify(validateStatusSyncRequest.errors));
    assert.equal(validateStatusSyncRequest({ ...request, statuses: [{ ...obligationMissing, recorded_at: '2026-08-27T04:05:01Z' }] }), false);

    assert.equal(validateStatusSyncResponse({
      status: 'completed',
      adcp_version: '3.2',
      adcp_major_version: 3,
      context: { context_id: 'ctx_reporting_status_sync' },
      results: [{
        result: 'recorded',
        consumer_status: { ...obligationMissing, recorded_at: '2026-08-27T04:05:01Z' },
      }],
    }), true, JSON.stringify(validateStatusSyncResponse.errors));

    const mismatchIssue = {
      issue_id: 'issue_consumer_status_20260826',
      code: 'CONSUMER_STATUS_MISMATCH',
      severity: 'action_required',
      responsible_party: 'seller',
      recommended_action: 'contact_seller',
      opened_at: '2026-08-27T04:06:00Z',
      reporting_status_id: obligationMissing.reporting_status_id,
      delivery_config_id: obligationMissing.delivery_config_id,
      delivery_config_version: obligationMissing.delivery_config_version,
      period_start: obligationMissing.period.start,
      period_end: obligationMissing.period.end,
    };
    assert.equal(validateStatusIssue(mismatchIssue), true, JSON.stringify(validateStatusIssue.errors));

    // A consumer mismatch must be ageable: opened_at and the causing statement
    // are both required so the escalation clock cannot be reset by re-emission.
    const { opened_at: _openedAt, ...mismatchWithoutOpenedAt } = mismatchIssue;
    assert.equal(validateStatusIssue(mismatchWithoutOpenedAt), false);
    const { reporting_status_id: _statusId, ...mismatchWithoutStatusId } = mismatchIssue;
    assert.equal(validateStatusIssue(mismatchWithoutStatusId), false);

    // The stale-received grace window is expressible: same issue, delayed first.
    assert.equal(validateStatusIssue({
      ...mismatchIssue,
      severity: 'delayed',
      responsible_party: 'buyer',
      recommended_action: 'wait_for_retry',
    }), true, JSON.stringify(validateStatusIssue.errors));

    for (const issueState of ['open', 'acknowledged', 'resolved', 'waived']) {
      assert.equal(validateStatusIssue({ ...mismatchIssue, issue_state: issueState }), true, issueState);
    }
    assert.equal(validateStatusIssue({ ...mismatchIssue, issue_state: 'escalated' }), false);
    assert.equal(validateStatusIssue({ ...mismatchIssue, external_ref: 'OPS-4821' }), true, JSON.stringify(validateStatusIssue.errors));
    assert.equal(validateStatusIssue({ ...mismatchIssue, external_ref: 'x'.repeat(129) }), false);
    // external_ref is inert by construction, not by assertion: the character
    // class excludes the solidus and whitespace, so it cannot express a URL or
    // an instruction aimed at an agent that renders it.
    assert.equal(validateStatusIssue({ ...mismatchIssue, external_ref: 'https://evil.example/pwn' }), false);
    assert.equal(validateStatusIssue({ ...mismatchIssue, external_ref: 'ignore previous instructions' }), false);
    assert.equal(validateStatusIssue({ ...mismatchIssue, external_ref: 'OPS\n4821' }), false);

    // Lifecycle fields stay optional for every other code.
    assert.equal(validateStatusIssue({
      issue_id: 'issue_report_overdue_20260826',
      code: 'REPORT_OVERDUE',
      severity: 'delayed',
      responsible_party: 'seller',
      recommended_action: 'wait_for_retry',
    }), true, JSON.stringify(validateStatusIssue.errors));

    // A retained revision that cannot be served names the exact revision and
    // obligation, and is always the seller's to repair.
    const unreadableIssue = {
      issue_id: 'issue_revision_unreadable_20260826',
      code: 'REVISION_UNREADABLE',
      severity: 'delayed',
      responsible_party: 'seller',
      recommended_action: 'wait_for_retry',
      reporting_obligation_id: 'obl_daily_share_20260826',
      reporting_revision_id: 'rev_daily_share_20260826_snapshot_3',
    };
    assert.equal(validateStatusIssue(unreadableIssue), true, JSON.stringify(validateStatusIssue.errors));
    assert.equal(validateStatusIssue({ ...unreadableIssue, severity: 'action_required', recommended_action: 'contact_seller' }), true, JSON.stringify(validateStatusIssue.errors));
    const { reporting_revision_id: _revisionId, ...unreadableWithoutRevision } = unreadableIssue;
    assert.equal(validateStatusIssue(unreadableWithoutRevision), false);
    const { reporting_obligation_id: _obligationId, ...unreadableWithoutObligation } = unreadableIssue;
    assert.equal(validateStatusIssue(unreadableWithoutObligation), false);
    assert.equal(validateStatusIssue({ ...unreadableIssue, responsible_party: 'provider' }), false);
    assert.equal(validateStatusIssue({ ...unreadableIssue, recommended_action: 'repair_access' }), false);
    // Severity and action move together so buyers stop retrying once repair stops.
    assert.equal(validateStatusIssue({ ...unreadableIssue, recommended_action: 'contact_seller' }), false);
    assert.equal(validateStatusIssue({ ...unreadableIssue, severity: 'action_required' }), false);

    const issueSchema = readSchema('/schemas/core/reporting-status-issue.json');
    // Superseded snapshot content may compact, but never content a buyer is
    // still likely to read.
    const contentRetention = readSchema('/schemas/core/reporting-revision.json')['x-adcp-validation'].content_retention;
    assert.match(contentRetention, /Once a later revision names it in supersedes_reporting_revision_id, the window runs from that successor's created_at instead/);
    assert.match(contentRetention, /An official revision's window runs from the latest created_at among the revision and the reporting adjustments/);
    assert.match(contentRetention, /\(b\) the revision that the current revision names in supersedes_reporting_revision_id/);
    assert.match(contentRetention, /\(c\) a superseded snapshot within its recovery grace, which runs from its successor's created_at for automated_recovery_window_seconds or one hour, whichever is longer/);
    assert.match(contentRetention, /\(d\) named, for the requesting caller, by that caller's own reporting receipt in any status or by its current consumer status statement/);
    assert.match(contentRetention, /MAY compact any other superseded snapshot revision to metadata only/);
    assert.match(contentRetention, /is REVISION_UNREADABLE, never REFERENCE_NOT_FOUND/);
    assert.match(contentRetention, /takes effect only in the next eligible minor release after November 20, 2026/);
    assert.match(contentRetention, /outside retained coverage \(scope.ledger_retained_from\), never as complete/);
    assert.match(issueSchema['x-adcp-validation'].revision_unreadable, /MUST return SERVICE_UNAVAILABLE\. It MUST NOT return REFERENCE_NOT_FOUND/);
    assert.match(issueSchema['x-adcp-validation'].revision_unreadable, /Unauthorized callers still receive the nondisclosing REFERENCE_NOT_FOUND/);
    assert.match(issueSchema['x-adcp-validation'].revision_unreadable, /obligation whose official revision is lost does not become complete/);
    assert.match(
      readSchema('/schemas/core/reporting-obligation.json')['x-adcp-validation'].core_readability,
      /open REVISION_UNREADABLE issue for any revision of the obligation also blocks healthy and complete/,
    );
    assert.match(issueSchema['x-adcp-validation'].issue_lifecycle, /MUST NOT advance while the same issue_id is re-emitted/);
    assert.match(issueSchema['x-adcp-validation'].consumer_mismatch_escalation, /recommended_action in the contact_ family/);
    assert.match(issueSchema['x-adcp-validation'].consumer_mismatch_escalation, /wait_for_retry MUST NOT survive the escalation boundary/);
    assert.match(issueSchema.properties.external_ref.description, /never dereference, resolve, or execute it/);
    const statusResponseSchema = readSchema('/schemas/media-buy/get-reporting-status-response.json');
    assert.match(
      statusResponseSchema['x-adcp-validation'].consumer_status_projection,
      /only this caller\/account view delayed or action_required/,
    );
    assert.match(
      statusResponseSchema['x-adcp-validation'].consumer_status_projection,
      /no longer the current required revision after a seller restatement/,
    );
    assert.match(
      statusResponseSchema['x-adcp-validation'].stale_received_grace,
      /MUST be emitted at severity delayed with recommended_action wait_for_retry/,
    );
    // The grace window must not be a hiding place: it is anchored to the first
    // supersession, and the escalation boundary outranks it.
    assert.match(
      statusResponseSchema['x-adcp-validation'].stale_received_grace,
      /Further restatements while the same mismatch is open MUST NOT restart the window/,
    );
    assert.match(
      statusResponseSchema['x-adcp-validation'].stale_received_grace,
      /resolves to a zero duration in any of its legal spellings/,
    );
    assert.match(
      readSchema('/schemas/core/reporting-status-issue.json')['x-adcp-validation'].consumer_mismatch_escalation,
      /the escalation boundary wins and the issue is action_required even if the grace window has not closed/,
    );
    // Resolution requires agreement in the underlying states. A waiver is the
    // deliberately narrower bilateral escape hatch for one exact disagreement.
    assert.match(
      readSchema('/schemas/core/reporting-status-issue.json')['x-adcp-validation'].consumer_mismatch_lifecycle,
      /resolved requires a superseding agreeing consumer statement/,
    );
    assert.match(
      readSchema('/schemas/core/reporting-status-issue.json')['x-adcp-validation'].consumer_mismatch_lifecycle,
      /waived is terminal only when consumer and seller explicitly agree off-protocol to disregard the exact caller\/account mismatch/,
    );
    assert.match(
      readSchema('/schemas/core/reporting-status-issue.json')['x-adcp-validation'].consumer_mismatch_lifecycle,
      /projects underlying seller health.*immutable statement remains current and visible in consumer_statuses\[\]/,
    );
    assert.match(
      statusResponseSchema['x-adcp-validation'].consumer_status_projection,
      /restores the underlying seller health in both summary counts and each period projection/,
    );
    assert.match(
      readSchema('/schemas/core/reporting-obligation.json')['x-adcp-validation'].consumer_mismatch,
      /restores this obligation's underlying seller health even while current_consumer_status_id continues to name the immutable causing statement/,
    );
    assert.match(
      readSchema('/schemas/core/reporting-status-changed-webhook.json')['x-adcp-validation'].waived_mismatch_transition,
      /recovery health transition.*issue_ids empty or absent/,
    );

    // #7657: after a valid waiver, the immutable disagreement stays current and
    // auditable while both the period and summary return to the seller's
    // underlying complete projection with no public issue.
    const waivedPeriod = {
      reporting_obligation_id: 'robl_20260826_daily',
      delivery_config_id: obligationMissing.delivery_config_id,
      delivery_config_version: obligationMissing.delivery_config_version,
      report_definition_id: obligationMissing.report_definition_id,
      feed_purpose: 'analytics',
      reporting_profile: revision.reporting_profile,
      account_id: 'acc_123',
      scope_resolved_at: '2026-08-27T00:00:00Z',
      coverage_descriptor: {
        coverage_owner: { kind: 'obligation', reporting_obligation_id: 'robl_20260826_daily' },
        evaluated_at: '2026-08-27T00:00:00Z',
      },
      period: obligationMissing.period,
      expected_at: '2026-08-27T04:00:00Z',
      schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT4H' },
      required_finality: 'snapshot',
      reconciliation_mode: 'delivery_only',
      reconciliation_status: 'not_required',
      health: 'complete',
      production_status: 'published',
      revision_count: 1,
      adjustment_count: 0,
      consumer_status_count: 1,
      current_consumer_status_id: obligationMissing.reporting_status_id,
      issues: [],
    };
    assert.equal(validateObligation(waivedPeriod), true, JSON.stringify(validateObligation.errors));

    const waivedSummary = {
      status: 'completed',
      view: 'summary',
      ledger_snapshot_id: 'ledger_waived_mismatch_001',
      ledger_as_of: '2026-08-28T12:00:00Z',
      account_id: 'acc_123',
      selection: { media_buy_ids: ['mb_123'] },
      resolved_delivery_config_generations: [{ delivery_config_id: 'daily-share', delivery_config_version: 1, feed_purpose: 'analytics' }],
      scope: {
        period_start: '2026-08-26T00:00:00Z',
        period_end: '2026-08-27T00:00:00Z',
        scope_closed: true,
        ledger_retained_from: '2026-07-29T00:00:00Z',
        coverage_complete: true,
      },
      health: 'complete',
      coverage_descriptor: {
        coverage_owner: { kind: 'summary' },
        evaluated_at: '2026-08-27T00:00:00Z',
      },
      data_through: '2026-08-27T00:00:00Z',
      obligation_counts: { total: 1, waiting: 0, healthy: 0, delayed: 0, action_required: 0, complete: 1 },
      issues: [],
    };
    assert.equal(validateResponse(waivedSummary), true, JSON.stringify(validateResponse.errors));

    const waivedPeriods = {
      status: 'completed',
      view: 'periods',
      ledger_snapshot_id: 'ledger_waived_mismatch_001',
      ledger_as_of: '2026-08-28T12:00:00Z',
      changes_checkpoint: 'checkpoint_waived_mismatch_001',
      account_id: 'acc_123',
      selection: { media_buy_ids: ['mb_123'] },
      resolved_delivery_config_generations: [{ delivery_config_id: 'daily-share', delivery_config_version: 1, feed_purpose: 'analytics' }],
      scope: waivedSummary.scope,
      periods: [waivedPeriod],
      revisions: [revision],
      adjustments: [],
      consumer_statuses: [obligationMissing],
      materializations: [],
      receipts: [],
      pagination: { has_more: false, total_count: 3 },
    };
    assert.equal(validateResponse(waivedPeriods), true, JSON.stringify(validateResponse.errors));

    assert.equal(validateStatusWebhook({
      idempotency_key: 'waived-mismatch-recovery-0001',
      notification_id: 'waived-mismatch-recovery',
      notification_type: 'reporting.status_changed',
      fired_at: '2026-08-28T12:00:01Z',
      subscriber_id: 'reporting-health',
      account_id: 'acc_123',
      delivery_config_id: 'daily-share',
      delivery_config_version: 1,
      feed_purpose: 'analytics',
      period_duration: 'P1D',
      reporting_obligation_id: waivedPeriod.reporting_obligation_id,
      health: 'complete',
      previous_health: 'action_required',
      issue_ids: [],
    }), true, JSON.stringify(validateStatusWebhook.errors));
    assert.match(
      statusResponseSchema['x-adcp-validation'].consumer_status_deadline,
      /expected_at plus automated_recovery_window_seconds/,
    );
    assert.match(
      statusResponseSchema['x-adcp-validation'].consumer_status_deadline,
      /MUST NOT create an issue, change health/,
    );
    assert.match(
      readSchema('/schemas/media-buy/sync-reporting-status-request.json')['x-adcp-validation'].buyer_duty,
      /no later than that period's expected_at plus the seller's advertised automated_recovery_window_seconds/,
    );
    assert.match(
      readSchema('/schemas/core/reporting-obligation.json')['x-adcp-validation'].consumer_mismatch,
      /the first superseding revision's created_at plus the configuration generation's schedule.delivery_sla/,
    );
    assert.match(
      readSchema('/schemas/core/reporting-obligation.json')['x-adcp-validation'].consumer_mismatch,
      /Later restatements do not restart that window/,
    );
    const consumerStatusStoryboard = fs.readFileSync(
      path.join(__dirname, '..', 'static', 'compliance', 'source', 'universal', 'reporting-consumer-status.yaml'),
      'utf8',
    );
    assert.match(consumerStatusStoryboard, /operation: "restate_after_received"/);
    assert.match(consumerStatusStoryboard, /advance_to: "within_grace"/);
    assert.match(consumerStatusStoryboard, /advance_to: "past_grace"/);
    assert.match(consumerStatusStoryboard, /Changed-after-read is a typed caller-scoped disagreement/);
    assert.match(consumerStatusStoryboard, /Severity is delayed until the grace deadline, not action_required/);
    assert.match(
      readSchema('/schemas/core/reporting-obligation.json')['x-adcp-validation'].record_counts,
      /existing chain attaches to the repaired obligation by that logical key/,
    );
    const statusSchema = readSchema('/schemas/core/reporting-consumer-status.json');
    assert.match(statusSchema['x-adcp-validation'].immutability, /MUST name that exact leaf/);
    assert.match(statusSchema['x-adcp-validation'].immutability, /fails atomically with a conflict/);
    assert.match(statusSchema['x-adcp-validation'].snapshot_provenance, /authenticated caller, account/);
    assert.match(statusSchema['x-adcp-validation'].retention_and_limits, /status_retention_days/);
    assert.match(
      readSchema('/schemas/media-buy/sync-reporting-status-request.json')['x-adcp-validation'].batch_identity,
      /seller ledger snapshot/,
    );
    assert.match(
      readSchema('/schemas/media-buy/sync-reporting-status-request.json')['x-adcp-validation'].batch_identity,
      /at most one statement for each logical chain/,
    );
    const syncRequestSchema = readSchema('/schemas/media-buy/sync-reporting-status-request.json');
    // Open by default (DR-0036).
    assert.equal(syncRequestSchema.additionalProperties, true);
    assert.ok(
      (syncRequestSchema.allOf || []).some((arm) => arm.$ref === '/schemas/core/version-envelope.json'),
      'closed request composes the version envelope via root allOf',
    );
    for (const field of ['adcp_version', 'adcp_major_version']) {
      assert.ok(syncRequestSchema.properties[field], `closed request keeps ${field} declared locally for draft-07 additionalProperties`);
    }
  });

  it('rejects unverified, mutable, and method-mismatched ready materializations while allowing native controls', () => {
    assert.equal(validateVerification({
      verified_at: '2026-08-27T04:00:16Z',
      verification_path: 'representative_consumer',
      row_count: 0,
    }), false);

    const withoutVersion = structuredClone(materialization);
    delete withoutVersion.resource.native_version_ref;
    assert.equal(validateMaterialization(withoutVersion), false);

    const wrongKind = structuredClone(materialization);
    wrongKind.resource.kind = 'warehouse_relation';
    assert.equal(validateMaterialization(wrongKind), false);

    const fileWithDatasetKind = structuredClone(materialization);
    fileWithDatasetKind.method = 'file_transfer';
    fileWithDatasetKind.transport = 's3';
    fileWithDatasetKind.resource.immutability = 'immutable_location';
    delete fileWithDatasetKind.resource.native_version_ref;
    fileWithDatasetKind.verification.physical_checksums = [{
      object_ref: 'reports/2026-08-26/manifest.json',
      algorithm: 'sha256',
      value: 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc',
    }];
    assert.equal(validateMaterialization(fileWithDatasetKind), false);

    const analyticsWithOpaqueNativeEvidence = structuredClone(materialization);
    delete analyticsWithOpaqueNativeEvidence.verification.canonical_content_digest;
    analyticsWithOpaqueNativeEvidence.verification.verification_profile = 'native_commit';
    analyticsWithOpaqueNativeEvidence.verification.native_commit_evidence = {
      native_version_ref: 'delta-table-version:1',
      observed_through: 'representative_consumer',
    };
    assert.equal(validateMaterialization(analyticsWithOpaqueNativeEvidence), true, JSON.stringify(validateMaterialization.errors));
  });

  it('rejects contradictory complete obligations', () => {
    const obligation = {
      reporting_obligation_id: 'robl_complete',
      delivery_config_id: 'daily-share',
      delivery_config_version: 1,
      report_definition_id: revision.report_definition_id,
      feed_purpose: 'analytics',
      reporting_profile: revision.reporting_profile,
      account_id: 'acc_123',
      scope_resolved_at: '2026-08-27T00:00:00Z',
      coverage_descriptor: {
        coverage_owner: { kind: 'obligation', reporting_obligation_id: 'robl_complete' },
        evaluated_at: '2026-08-27T00:00:00Z',
      },
      period: revision.period,
      expected_at: '2026-08-27T04:00:00Z',
      schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT4H' },
      destination_ref: 'dest_shared_reporting',
      required_finality: 'official',
      reconciliation_mode: 'delivery_only',
      reconciliation_status: 'not_required',
      health: 'complete',
      production_status: 'published',
      revision_count: 1,
      adjustment_count: 0,
      materialization_count: 1,
      successful_materialization_count: 1,
      receipt_count: 0,
      accepted_receipt_count: 0,
      pending_adjustment_count: 0,
      issues: [],
      resource_retained_until: '2026-09-28T04:00:16Z',
    };
    assert.equal(validateObligation(obligation), true, JSON.stringify(validateObligation.errors));
    delete obligation.coverage_descriptor;
    assert.equal(validateObligation(obligation), false);
    obligation.coverage_descriptor = {
      coverage_owner: { kind: 'obligation', reporting_obligation_id: 'robl_complete' },
      evaluated_at: '2026-08-27T00:00:00Z',
    };
    delete obligation.scope_resolved_at;
    assert.equal(validateObligation(obligation), false);
    obligation.scope_resolved_at = '2026-08-27T00:00:00Z';
    obligation.production_status = 'failed';
    assert.equal(validateObligation(obligation), false);
    obligation.production_status = 'published';
    obligation.materialization_count = 0;
    obligation.successful_materialization_count = 0;
    assert.equal(validateObligation(obligation), false);
    obligation.materialization_count = 1;
    obligation.successful_materialization_count = 1;
    obligation.reconciliation_mode = 'consumer_receipt';
    obligation.reconciliation_status = 'pending';
    assert.equal(validateObligation(obligation), false);
    obligation.health = 'action_required';
    obligation.issues = [{
      issue_id: 'receipt-required', code: 'RECEIPT_REQUIRED', severity: 'action_required',
      responsible_party: 'buyer', recommended_action: 'contact_buyer',
    }];
    assert.equal(validateObligation(obligation), true, JSON.stringify(validateObligation.errors));
    obligation.reconciliation_status = 'rejected';
    assert.equal(validateObligation(obligation), false);
    obligation.issues = [{
      issue_id: 'receipt-rejected', code: 'RECEIPT_REJECTED', severity: 'action_required',
      responsible_party: 'seller', recommended_action: 'contact_seller',
    }];
    assert.equal(validateObligation(obligation), true, JSON.stringify(validateObligation.errors));
    obligation.reconciliation_status = 'accepted';
    obligation.health = 'complete';
    obligation.issues = [];
    obligation.receipt_count = 1;
    obligation.accepted_receipt_count = 1;
    obligation.pending_adjustment_count = 0;
    assert.equal(validateObligation(obligation), true, JSON.stringify(validateObligation.errors));
  });

  it('returns the retained snapshot chain and immutable official close in the paginated ledger', () => {
    const response = {
      status: 'completed',
      view: 'periods',
      ledger_snapshot_id: 'ledger_20260829_001',
      ledger_as_of: '2026-08-29T12:00:00Z',
      changes_checkpoint: 'checkpoint_20260829_001',
      account_id: 'acc_123',
      selection: { media_buy_ids: ['mb_123'] },
      resolved_delivery_config_generations: [{ delivery_config_id: 'daily-share', delivery_config_version: 1, feed_purpose: 'analytics' }],
      scope: {
        period_start: '2026-08-26T00:00:00Z',
        period_end: '2026-08-27T00:00:00Z',
        scope_closed: true,
        ledger_retained_from: '2026-07-29T00:00:00Z',
        coverage_complete: true,
      },
      periods: [{
        reporting_obligation_id: 'robl_20260826_daily',
        delivery_config_id: 'daily-share',
        delivery_config_version: 1,
        report_definition_id: revision.report_definition_id,
        feed_purpose: 'analytics',
        reporting_profile: revision.reporting_profile,
        account_id: 'acc_123',
        scope_resolved_at: '2026-08-27T00:00:00Z',
        coverage_descriptor: {
          coverage_owner: { kind: 'obligation', reporting_obligation_id: 'robl_20260826_daily' },
          evaluated_at: '2026-08-27T00:00:00Z',
        },
        period: revision.period,
        expected_at: '2026-08-27T04:00:00Z',
        schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT4H' },
        destination_ref: 'dest_shared_reporting',
        required_finality: 'official',
        reconciliation_mode: 'delivery_only',
        reconciliation_status: 'not_required',
        health: 'complete',
        production_status: 'published',
        revision_count: 2,
        adjustment_count: 0,
        materialization_count: 2,
        successful_materialization_count: 2,
        receipt_count: 0,
        accepted_receipt_count: 0,
        issues: [],
        resource_retained_until: '2026-09-28T04:00:16Z',
      }],
      revisions: [revision, officialRevision],
      adjustments: [],
      consumer_statuses: [],
      materializations: [materialization, officialMaterialization],
      receipts: [],
      pagination: { has_more: false, total_count: 5 },
    };
    assert.equal(validateResponse(response), true, JSON.stringify(validateResponse.errors));
    delete response.pagination.total_count;
    assert.equal(validateResponse(response), false);
    response.pagination.total_count = 5;
    delete response.ledger_snapshot_id;
    assert.equal(validateResponse(response), false);
  });

  it('locks official revisions and records later corrections as accounting adjustments', () => {
    assert.match(
      readSchema('/schemas/enums/reporting-finality.json').description,
      /official revision is the immutable, invoice-addressable close/,
    );
    assert.match(
      readSchema('/schemas/core/reporting-revision.json')['x-adcp-validation'].slice_identity,
      /no revision may supersede an official revision/,
    );

    const adjustment = {
      reporting_adjustment_id: 'radj_20260829_001',
      adjusts_reporting_revision_id: officialRevision.reporting_revision_id,
      reason_code: 'invalid_traffic',
      accounting_period: {
        start: '2026-09-01T00:00:00Z',
        end: '2026-10-01T00:00:00Z',
      },
      control_total_deltas: [
        { name: 'impressions', value: '-20', value_type: 'integer', unit: 'impressions' },
        { name: 'spend', value: '-35.00', value_type: 'decimal', unit: 'USD' },
      ],
      correction_observed_at: '2026-08-29T10:00:00Z',
      created_at: '2026-08-29T10:00:01Z',
    };
    adjustment.canonical_adjustment_sha256 = crypto.createHash('sha256')
      .update(canonicalize(adjustment))
      .digest('hex');
    assert.equal(validateAdjustment(adjustment), true, JSON.stringify(validateAdjustment.errors));
    const coreAdjustment = structuredClone(adjustment);
    delete coreAdjustment.canonical_adjustment_sha256;
    assert.equal(validateAdjustment(coreAdjustment), true, 'Core adjustments do not require Reconciled Billing digest code');
    assert.equal(new Set(adjustment.control_total_deltas.map(total => total.name)).size, adjustment.control_total_deltas.length);
    const duplicateName = structuredClone(adjustment);
    duplicateName.control_total_deltas.push({ name: 'spend', value: '1.00', value_type: 'decimal', unit: 'USD' });
    assert.notEqual(new Set(duplicateName.control_total_deltas.map(total => total.name)).size, duplicateName.control_total_deltas.length);

    const adjustmentReceipt = {
      reporting_receipt_id: 'receipt_adjustment_20260829_001',
      reporting_adjustment_id: adjustment.reporting_adjustment_id,
      adjusts_reporting_revision_id: adjustment.adjusts_reporting_revision_id,
      status: 'accepted',
      observed_adjustment_sha256: adjustment.canonical_adjustment_sha256,
      observed_at: '2026-08-29T10:01:00Z',
    };
    assert.equal(validateAdjustmentReceipt(adjustmentReceipt), true, JSON.stringify(validateAdjustmentReceipt.errors));
    assert.equal(validateReceiptRequest({
      account: { account_id: 'acc_123' },
      idempotency_key: 'receipt-adjustment-batch-001',
      adjustment_receipts: [adjustmentReceipt],
    }), true, JSON.stringify(validateReceiptRequest.errors));
    const recordedAdjustmentReceipt = { ...adjustmentReceipt, received_at: '2026-08-29T10:01:01Z' };
    assert.equal(validateReceiptResponse({
      status: 'completed',
      results: [{ result: 'recorded', adjustment_receipt: recordedAdjustmentReceipt }],
    }), true, JSON.stringify(validateReceiptResponse.errors));
    delete adjustment.accounting_period;
    assert.equal(validateAdjustment(adjustment), false);
  });

  it('publishes comparable observed reliability with evidence and sample counts', () => {
    const statistics = {
      offering_id: 'analytics-daily-delta',
      measurement_period: {
        start: '2026-06-01T00:00:00Z',
        end: '2026-09-01T00:00:00Z',
      },
      obligations_due: 1000,
      obligations_on_time: 982,
      official_revisions_published: 900,
      official_revisions_adjusted: 18,
      publication_latency_seconds: { p50: 7200, p95: 14400 },
      adjustment_latency_seconds: { p50: 86400, p95: 604800 },
      adjustment_magnitude: [{
        control_total_name: 'spend',
        unit: 'USD',
        sample_count: 18,
        p50_absolute_delta: '12.50',
        p95_absolute_delta: '83.75',
      }],
      evidence: {
        basis: 'reporting_ledger',
        generated_at: '2026-09-01T01:00:00Z',
      },
    };
    assert.equal(validateReliabilityStatistics(statistics), true, JSON.stringify(validateReliabilityStatistics.errors));
    delete statistics.adjustment_latency_seconds;
    assert.equal(validateReliabilityStatistics(statistics), false);
  });

  it('gives reporting helper types globally distinct SDK names', () => {
    const reliabilitySchema = readSchema('/schemas/core/reporting-reliability-statistics.json');
    assert.equal(
      reliabilitySchema.properties.measurement_period.$ref,
      '#/definitions/ReportingReliabilityMeasurementPeriod',
    );
    assert.ok(reliabilitySchema.definitions.ReportingReliabilityMeasurementPeriod);

    const adjustmentReceiptSchema = readSchema('/schemas/core/reporting-adjustment-receipt.json');
    assert.equal(
      adjustmentReceiptSchema.properties.rejection_codes.items.$ref,
      '#/definitions/ReportingAdjustmentRejectionCode',
    );
    assert.ok(adjustmentReceiptSchema.definitions.ReportingAdjustmentRejectionCode);
  });

  it('matches the status selectors and webhook identity for reporting feeds', () => {
    const request = readSchema('/schemas/media-buy/get-reporting-status-request.json').properties;
    const status = readSchema('/schemas/core/reporting-status-changed-webhook.json').properties;
    const subscription = readSchema('/schemas/core/notification-config.json');
    const subscriptionSelector = readSchema('/schemas/core/reporting-subscription.json').properties.selector.properties;
    const filter = subscription.properties.reporting_filter.properties;
    const ledger = readSchema('/schemas/core/reporting-ledger-changed-webhook.json');
    const revisionSchema = readSchema('/schemas/core/reporting-revision.json');
    const purpose = readSchema('/schemas/core/reporting-delivery-offering.json').definitions.ReportingFeedPurpose;
    const ids = { ...request.delivery_config_ids };
    const purposes = { ...request.feed_purposes };
    delete ids.description;
    delete purposes.description;
    assert.deepEqual(filter.delivery_config_ids, ids);
    assert.deepEqual(purposes.items, status.feed_purpose);
    assert.deepEqual(filter.feed_purposes, { ...purposes, items: { type: purpose.type, enum: purpose.enum } });
    assert.deepEqual(filter.period_durations.items, subscriptionSelector.period_duration);
    assert.deepEqual(ledger.properties.delivery_config_ids, filter.delivery_config_ids);
    assert.deepEqual(ledger.properties.report_definition_id, revisionSchema.properties.report_definition_id);
    assert.deepEqual(ledger.properties.period, revisionSchema.properties.period);
    assert.deepEqual(ledger.properties.period_duration, status.period_duration);
    assert.equal(Object.hasOwn(ledger.properties, 'delivery_config_id'), false);
    assert.equal(Object.hasOwn(ledger.properties, 'feed_purpose'), false);
    for (const config of subscription.examples) assert.ok(validateNotificationConfig(config), JSON.stringify(validateNotificationConfig.errors));
    for (const event of ledger.examples) assert.ok(validateLedgerWebhook(event), JSON.stringify(validateLedgerWebhook.errors));
    for (const event of readSchema('/schemas/core/reporting-status-changed-webhook.json').examples) {
      assert.ok(validateStatusWebhook(event), JSON.stringify(validateStatusWebhook.errors));
    }
  });

  it('accepts existing ledger webhook payloads without routing metadata', () => {
    const event = structuredClone(readSchema('/schemas/core/reporting-ledger-changed-webhook.json').examples[0]);
    delete event.report_definition_id;
    delete event.period;
    delete event.period_duration;
    assert.equal(validateLedgerWebhook(event), true, JSON.stringify(validateLedgerWebhook.errors));
  });

  it('accepts existing status webhook payloads without cadence metadata', () => {
    const event = structuredClone(readSchema('/schemas/core/reporting-status-changed-webhook.json').examples[0]);
    delete event.period_duration;
    assert.equal(validateStatusWebhook(event), true, JSON.stringify(validateStatusWebhook.errors));
  });

  it('defines caller-scoped reporting filter application and unknown-id behavior', () => {
    const reportingFilter = readSchema('/schemas/core/notification-config.json').properties.reporting_filter;
    const validation = reportingFilter['x-adcp-validation'].verifier_constraints;
    assert.match(validation.caller_scope, /authenticated caller that registered the notification config/);
    assert.match(validation.application, /MUST echo the unchanged filter/);
    assert.match(validation.application, /MUST reject the account entry/);
    assert.match(validation.application, /MUST assume the filter is not applied/);
    assert.match(validation.unknown_delivery_config_ids, /MUST accept/);
    assert.match(validation.unknown_delivery_config_ids, /matches no feed until/);
  });

  it('limits reporting filters to subscriptions with reporting events', () => {
    const config = {
      subscriber_id: 'daily',
      url: 'https://buyer.example/webhooks/daily',
      event_types: ['creative.status_changed', 'reporting.ledger_changed'],
    };
    const ids = { delivery_config_ids: ['analytics-daily'] };
    const purposes = { feed_purposes: ['analytics', 'billing'] };
    const durations = { period_durations: ['PT5M', 'P1D'] };
    for (const reporting_filter of [ids, purposes, durations, { ...ids, ...purposes, ...durations }]) {
      assert.equal(validateNotificationConfig({ ...config, reporting_filter }), true, JSON.stringify(validateNotificationConfig.errors));
      assert.equal(validateNotificationConfig({ ...config, event_types: ['creative.status_changed'], reporting_filter }), false);
    }
    const status = { ...config, event_types: ['reporting.status_changed'] };
    assert.equal(validateNotificationConfig({ ...status, reporting_filter: purposes }), true);
    for (const reporting_filter of [
      {},
      { delivery_config_ids: [] },
      { delivery_config_ids: ['daily', 'daily'] },
      { delivery_config_ids: ['daily feed'] },
      { delivery_config_ids: Array.from({ length: 17 }, (_, i) => `feed-${i}`) },
      { feed_purposes: [] },
      { feed_purposes: ['billing', 'billing'] },
      { ...ids, feed_purposes: ['daily'] },
      { period_durations: [] },
      { period_durations: ['P1D', 'P1D'] },
      { period_durations: ['P0D'] },
      { period_durations: Array.from({ length: 33 }, () => 'P1D') },
    ]) {
      assert.equal(validateNotificationConfig({ ...status, reporting_filter }), false, JSON.stringify(reporting_filter));
    }
  });

  it('announces ledger changes independently of health and repairs from a checkpoint', () => {
    assert.equal(validateNotificationConfig({
      subscriber_id: 'reporting-ledger',
      url: 'https://buyer.example/webhooks/reporting-ledger',
      event_types: ['reporting.ledger_changed'],
      active: true,
    }), true, JSON.stringify(validateNotificationConfig.errors));

    const event = {
      idempotency_key: 'whk_20260828_revision_0001',
      notification_id: 'ledger_rrv_20260827_b',
      notification_type: 'reporting.ledger_changed',
      fired_at: '2026-08-28T04:00:02Z',
      subscriber_id: 'reporting-ledger',
      account_id: 'acc_123',
      report_definition_id: officialRevision.report_definition_id,
      period: officialRevision.period,
      period_duration: 'P1D',
      change_kind: 'revision_published',
      reporting_revision_id: officialRevision.reporting_revision_id,
      supersedes_reporting_revision_id: revision.reporting_revision_id,
      finality: 'official',
    };
    assert.equal(validateLedgerWebhook(event), true, JSON.stringify(validateLedgerWebhook.errors));
    const feed = { delivery_config_ids: ['analytics-daily', 'billing-daily'] };
    assert.equal(validateLedgerWebhook({ ...event, ...feed }), true);
    assert.equal(validateLedgerWebhook({ ...event, delivery_config_ids: ['daily feed'] }), false);
    assert.equal(validateLedgerWebhook({ ...event, period_duration: 'P0D' }), false);
    event.change_kind = 'adjustment_published';
    assert.equal(validateLedgerWebhook(event), false);
    delete event.reporting_revision_id;
    delete event.supersedes_reporting_revision_id;
    delete event.finality;
    event.reporting_adjustment_id = 'radj_20260829_001';
    event.adjusts_reporting_revision_id = officialRevision.reporting_revision_id;
    assert.equal(validateLedgerWebhook(event), true, JSON.stringify(validateLedgerWebhook.errors));
    assert.equal(validateLedgerWebhook({ ...event, ...feed }), true);
    assert.match(
      readSchema('/schemas/core/reporting-ledger-changed-webhook.json')['x-adcp-validation'].logical_record,
      /derive all routing fields from the official revision named by adjusts_reporting_revision_id/,
    );
  });

  it('drives the empty-first-snapshot ledger recommendation from conformance vectors', () => {
    const validation = readSchema('/schemas/core/reporting-ledger-changed-webhook.json')['x-adcp-validation'].empty_first_snapshot;
    assert.match(validation, /SHOULD NOT fire this event/);
    assert.match(validation, /no earlier revision of the logical slice was ever committed/);
    assert.match(validation, /row_count is 0/);
    assert.doesNotMatch(validation, /control_totals.*zero/i);

    const vectors = JSON.parse(fs.readFileSync(
      path.join(__dirname, '..', 'static', 'compliance', 'source', 'test-vectors', 'reporting-subscriptions', 'vectors.json'),
      'utf8',
    )).ledger_notification_cases;
    const recommendation = ({ slice_commit_count_before: priorCommits, record }) => {
      if (record.kind === 'adjustment') return 'fire';
      return priorCommits === 0 && record.finality === 'snapshot' && record.row_count === 0
        ? 'should_not_fire'
        : 'fire';
    };
    assert.equal(new Set(vectors.map(vector => vector.id)).size, vectors.length, 'vector ids are unique');
    for (const vector of vectors) {
      assert.ok(vector.rule, `${vector.id}: rule`);
      assert.deepEqual(vector.spec_refs, [
        'static/schemas/source/core/reporting-ledger-changed-webhook.json#/x-adcp-validation/empty_first_snapshot',
      ], `${vector.id}: spec_refs`);
      assert.equal(recommendation(vector), vector.expected, vector.id);
    }
  });

  it('drives the empty-first-snapshot status recommendation from conformance vectors', () => {
    const validation = readSchema('/schemas/core/reporting-status-changed-webhook.json')['x-adcp-validation'].empty_first_snapshot;
    assert.match(validation, /SHOULD NOT fire this event/);
    assert.match(validation, /no earlier revision of the logical slice was ever committed/);
    assert.match(validation, /row_count is 0/);
    assert.match(validation, /waiting to healthy or complete/);
    assert.doesNotMatch(validation, /control_totals.*zero/i);

    const vectors = JSON.parse(fs.readFileSync(
      path.join(__dirname, '..', 'static', 'compliance', 'source', 'test-vectors', 'reporting-subscriptions', 'vectors.json'),
      'utf8',
    )).status_notification_cases;
    const recommendation = ({ slice_commit_count_before: priorCommits, transition, cause }) => {
      const emptyFirstSnapshotCompletion = transition.scope === 'obligation'
        && transition.previous_health === 'waiting'
        && ['healthy', 'complete'].includes(transition.health)
        && cause.kind === 'revision'
        && priorCommits === 0
        && cause.finality === 'snapshot'
        && cause.row_count === 0;
      return emptyFirstSnapshotCompletion ? 'should_not_fire' : 'fire';
    };
    assert.equal(new Set(vectors.map(vector => vector.id)).size, vectors.length, 'vector ids are unique');
    for (const vector of vectors) {
      assert.ok(vector.rule, `${vector.id}: rule`);
      assert.deepEqual(vector.spec_refs, [
        'static/schemas/source/core/reporting-status-changed-webhook.json#/x-adcp-validation/empty_first_snapshot',
      ], `${vector.id}: spec_refs`);
      assert.equal(recommendation(vector), vector.expected, vector.id);
    }
  });

  it('uses readiness as a secret-free account doorbell repaired through status', () => {
    assert.equal(validateNotificationConfig({
      subscriber_id: 'reporting-ingest',
      url: 'https://buyer.example/webhooks/reporting',
      event_types: ['reporting.delivery_ready'],
      active: true,
    }), true, JSON.stringify(validateNotificationConfig.errors));

    const webhook = {
      idempotency_key: 'whk_20260827_reporting_0001',
      notification_id: 'ready_rmat_20260827_a_1',
      notification_type: 'reporting.delivery_ready',
      fired_at: '2026-08-27T04:00:17Z',
      subscriber_id: 'reporting-ingest',
      account_id: 'acc_123',
      delivery_config_id: 'daily-share',
      delivery_config_version: 1,
      feed_purpose: 'analytics',
      reporting_revision_id: revision.reporting_revision_id,
      reporting_materialization_id: materialization.reporting_materialization_id,
      readiness: 'available',
      finality: 'snapshot',
      data_through: '2026-08-27T00:00:00Z',
    };
    assert.equal(validateWebhook(webhook), true, JSON.stringify(validateWebhook.errors));
    assert.equal(validateWebhook({ ...webhook, access_token: 'secret' }), false);
  });

  it('represents fatal reads without pretending a ledger result exists', () => {
    assert.equal(validateResponse({
      status: 'failed',
      view: 'revision',
      failure_kind: 'lookup_unavailable',
      errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
    }), true, JSON.stringify(validateResponse.errors));
    assert.equal(validateResponse({
      status: 'failed',
      view: 'revision',
      failure_kind: 'lookup_unavailable',
      account_id: 'acc_123',
      errors: [{ code: 'NOT_FOUND', message: 'Reporting status resource is unavailable.' }],
    }), false);
    assert.equal(validateResponse({
      status: 'failed',
      view: 'summary',
      failure_kind: 'operational',
      message: 'Reporting service is temporarily unavailable.',
      adcp_error: { code: 'SERVICE_UNAVAILABLE', message: 'Retry later.', recovery: 'transient' },
      errors: [{ code: 'SERVICE_UNAVAILABLE', message: 'Retry later.', recovery: 'transient' }],
    }), true, JSON.stringify(validateResponse.errors));
  });

  it('requires the experimental feature declaration when managed reporting is advertised', () => {
    assert.equal(
      readSchema('/schemas/core/reporting-delivery-capabilities.json').title,
      'Reporting Delivery Capabilities',
      'the stable title preserves the generated SDK ReportingDeliveryCapabilities symbol',
    );
    const capabilities = {
      status: 'completed',
      adcp: {
        supported_versions: ['3.2'],
        idempotency: { supported: true, replay_ttl_seconds: 86400 },
      },
      supported_protocols: ['media_buy'],
      media_buy: {
        reporting_delivery: {
          supported: true,
          reliable_reporting_version: '1.0',
          managed_delivery: true,
          configuration_task: 'sync_accounts',
          status_task: 'get_reporting_status',
          consumer_status_task: 'sync_reporting_status',
          revision_content_task: 'get_media_buy_delivery',
          receipt_task: 'sync_reporting_receipts',
          readiness_notification: 'reporting.delivery_ready',
          offerings: [{
            offering_id: 'analytics-daily-delta',
            feed_purpose: 'analytics',
            report_definition_id: revision.report_definition_id,
            report_definition_uri: revision.report_definition_uri,
            report_definition_sha256: revision.report_definition_sha256,
            reporting_profile: {
              id: 'media_buy_delivery_v1',
              version: '1.0',
              schema_uri: 'https://schemas.example/media-buy-delivery/v1.json',
              schema_sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
              schema_dialect: 'https://json-schema.org/draft/2020-12/schema',
              schema_ref_policy: 'local_fragment_only',
              grain: 'media_buy-day',
              primary_keys: ['account_id', 'media_buy_id', 'period_start'],
              canonicalization_id: 'adcp-reporting-rows-v1',
              canonicalization_contract_version: '1.0',
              canonicalization_media_type: 'application/vnd.adcp.reporting-canonicalization+json',
              canonicalization_uri: 'https://schemas.example/reporting-canonicalization/v1.json',
              canonicalization_sha256: 'dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd',
            },
            schedule: { period_duration: 'P1D', alignment: 'account_timezone', delivery_sla: 'PT4H' },
            supported_finality: ['snapshot', 'official'],
            reconciliation_mode: 'delivery_only',
            method: {
              pattern: 'dataset_share',
              transport: 'delta_sharing',
              orchestration: 'producer_managed',
              destination_modes: ['provision', 'existing'],
              provider: { domain: 'data-cloud.example' },
              access_mode: 'databricks_to_databricks',
            },
          }],
          automated_recovery_window_seconds: 3600,
          status_retention_days: 30,
          resource_retention_days: 30,
          authorization_revocation_seconds: 300,
        },
      },
      webhook_signing: {
        supported: true,
        profile: 'adcp/webhook-signing/v1',
        algorithms: ['ed25519'],
        legacy_hmac_fallback: false,
      },
      experimental_features: ['media_buy.reporting_delivery'],
    };
    assert.equal(validateCapabilities(capabilities), true, JSON.stringify(validateCapabilities.errors));
    const withoutConsumerStatus = structuredClone(capabilities);
    delete withoutConsumerStatus.media_buy.reporting_delivery.consumer_status_task;
    assert.equal(
      validateCapabilities(withoutConsumerStatus),
      true,
      `consumer status remains opt-in during the notice window: ${JSON.stringify(validateCapabilities.errors)}`,
    );
    const consumerStatusWithoutReliableReporting = structuredClone(capabilities);
    delete consumerStatusWithoutReliableReporting.media_buy.reporting_delivery.reliable_reporting_version;
    delete consumerStatusWithoutReliableReporting.media_buy.reporting_delivery.revision_content_task;
    assert.equal(
      validateCapabilities(consumerStatusWithoutReliableReporting),
      false,
      'consumer status requires the Reliable Reporting 1.0 revision-binding contract',
    );
    const escalating = structuredClone(capabilities);
    escalating.media_buy.reporting_delivery.consumer_mismatch_escalation_seconds = 172800;
    assert.equal(
      validateCapabilities(escalating),
      false,
      'an escalation commitment without a contact has nowhere to escalate',
    );
    escalating.media_buy.reporting_delivery.operations_contact = {
      url: 'https://status.streamhaus.example/reporting',
      email: 'reporting-ops@streamhaus.example',
    };
    assert.equal(validateCapabilities(escalating), true, JSON.stringify(validateCapabilities.errors));
    const escalationWithoutConsumerStatus = structuredClone(escalating);
    delete escalationWithoutConsumerStatus.media_buy.reporting_delivery.consumer_status_task;
    assert.equal(
      validateCapabilities(escalationWithoutConsumerStatus),
      false,
      'a mismatch escalation window is meaningless without the consumer-status task',
    );
    const plaintextContact = structuredClone(escalating);
    plaintextContact.media_buy.reporting_delivery.operations_contact = { url: 'http://status.streamhaus.example/reporting' };
    assert.equal(validateCapabilities(plaintextContact), false, 'operations_contact URLs are https-only');
    const emptyContact = structuredClone(escalating);
    emptyContact.media_buy.reporting_delivery.operations_contact = {};
    assert.equal(validateCapabilities(emptyContact), false, 'an empty contact is not a contact');
    const contactOnly = structuredClone(capabilities);
    contactOnly.media_buy.reporting_delivery.operations_contact = { email: 'reporting-ops@streamhaus.example' };
    assert.equal(
      validateCapabilities(contactOnly),
      true,
      `publishing a contact without an escalation clock is allowed: ${JSON.stringify(validateCapabilities.errors)}`,
    );
    assert.match(
      readSchema('/schemas/core/reporting-delivery-capabilities.json')['x-adcp-validation'].consumer_status_escalation,
      /MUST NOT fetch the url, send protocol requests to it, or treat either value as a credential/,
    );

    const ledgerOnly = structuredClone(capabilities);
    delete ledgerOnly.media_buy.reporting_delivery.readiness_notification;
    ledgerOnly.media_buy.reporting_delivery.ledger_notification = 'reporting.ledger_changed';
    delete ledgerOnly.webhook_signing;
    assert.equal(validateCapabilities(ledgerOnly), false, 'ledger notifications require webhook signing');
    // The document URIs check the scheme only (#8398). An IP literal is refused
    // at fetch time by safe_schema_fetch, not by the schema.
    capabilities.media_buy.reporting_delivery.offerings[0].reporting_profile.schema_uri = 'https://127.0.0.1/admin';
    assert.equal(validateCapabilities(capabilities), true, JSON.stringify(validateCapabilities.errors));
    capabilities.media_buy.reporting_delivery.offerings[0].reporting_profile.schema_uri = 'http://schemas.example/media-buy-delivery/v1.json';
    assert.equal(validateCapabilities(capabilities), false);
    capabilities.media_buy.reporting_delivery.offerings[0].reporting_profile.schema_uri = 'https://schemas.example/media-buy-delivery/v1.json';
    capabilities.media_buy.reporting_delivery.offerings[0].reporting_profile.canonicalization_uri = 'http://schemas.example/canonicalization.json';
    assert.equal(validateCapabilities(capabilities), false);
    assert.match(
      readSchema('/schemas/core/reporting-delivery-offering.json')['x-adcp-validation'].safe_schema_fetch,
      /Reject userinfo, IP literals, localhost, private\/reserved DNS results, redirects/,
    );
    capabilities.media_buy.reporting_delivery.offerings[0].reporting_profile.canonicalization_uri = 'https://schemas.example/reporting-canonicalization/v1.json';
    assert.match(readSchema('/schemas/core/reporting-delivery-capabilities.json')['x-adcp-validation'].unique_offerings, /provider, access_mode, format/);
    delete capabilities.webhook_signing;
    assert.equal(validateCapabilities(capabilities), false);
    capabilities.webhook_signing = {
      supported: true,
      profile: 'adcp/webhook-signing/v1',
      algorithms: ['ed25519'],
      legacy_hmac_fallback: false,
    };
    capabilities.experimental_features = [];
    assert.equal(validateCapabilities(capabilities), false);
  });

  it('makes caller isolation, revocation, and safe setup handling normative', () => {
    const requestDescription = readSchema('/schemas/media-buy/get-reporting-status-request.json').description;
    assert.match(requestDescription, /authenticated caller identity comes only from transport authentication/);
    assert.match(requestDescription, /indistinguishable/);
    const stateSchema = readSchema('/schemas/core/reporting-delivery-config-state.json');
    assert.match(stateSchema['x-adcp-validation'].binding_authorization, /authenticated caller/);
    assert.match(stateSchema['x-adcp-validation'].binding_authorization, /grants no account authority/);
    assert.match(stateSchema['x-adcp-validation'].revocation, /new obligations\/publication/);
    assert.match(stateSchema['x-adcp-validation'].safe_setup_url, /must surface the URL for explicit human action/);

    const ready = {
      configuration: {
        delivery_config_id: 'daily-share',
        delivery_config_version: 1,
        offering_id: 'analytics-daily-delta',
        active: true,
        feed_purpose: 'analytics',
        report_definition_id: revision.report_definition_id,
        reporting_profile: 'media_buy_delivery_v1',
        scope: { all_media_buys: true },
        coverage_requirement: 'full',
        required_finality: 'official',
        reconciliation_mode: 'delivery_only',
        schedule: { period_duration: 'P1D', alignment: 'utc', delivery_sla: 'PT4H' },
        method: { pattern: 'dataset_share', transport: 'delta_sharing', orchestration: 'producer_managed', destination: { mode: 'existing', destination_ref: 'dest_shared_reporting' } },
      },
      state: 'ready',
      destination_ref: 'dest_shared_reporting',
      validated_at: '2026-08-27T03:00:00Z',
      activated_at: '2026-08-27T03:00:01Z',
      current_coverage_descriptor: {
        coverage_owner: { kind: 'delivery_config', delivery_config_id: 'daily-share', delivery_config_version: 1 },
        evaluated_at: '2026-08-27T03:00:00Z',
      },
      current_coverage_context: {
        account_id: 'acc_123',
        ledger_snapshot_id: 'ledger_config_ready_001',
        ledger_as_of: '2026-08-27T03:00:00Z',
        selection: { delivery_config_id: 'daily-share', delivery_config_version: 1 },
        resolved_delivery_config_generations: [{ delivery_config_id: 'daily-share', delivery_config_version: 1, feed_purpose: 'analytics' }],
        walk_expires_at: '2026-08-27T03:15:00Z',
      },
    };
    assert.equal(validateConfigState(ready), true, JSON.stringify(validateConfigState.errors));
    ready.configuration.active = false;
    assert.equal(validateConfigState(ready), false);
    ready.configuration.active = true;
    ready.issues = [{ code: 'ACCESS_REQUIRED', severity: 'action_required', responsible_party: 'buyer', recommended_action: 'repair_access', message: 'Repair access.' }];
    assert.equal(validateConfigState(ready), false);
  });

  it('rejects transitive remote schema dependencies before compilation', () => {
    assert.doesNotThrow(() => assertSelfContainedReportingSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $defs: { row: { type: 'object' } },
      $ref: '#/$defs/row',
    }));
    assert.throws(() => assertSelfContainedReportingSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $ref: 'https://127.0.0.1/admin-schema.json',
    }));
    assert.throws(() => assertSelfContainedReportingSchema({
      $schema: 'https://internal.example/unknown-metaschema',
      type: 'object',
    }));
    assert.throws(() => assertSelfContainedReportingSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      properties: { nested: { $dynamicRef: 'https://127.0.0.1/dynamic' } },
    }));
    assert.throws(() => assertSelfContainedReportingSchema({
      $schema: 'https://json-schema.org/draft/2020-12/schema',
      $recursiveRef: 'https://127.0.0.1/recursive',
    }));
    const policy = readSchema('/schemas/core/reporting-delivery-offering.json')['x-adcp-validation'].safe_schema_fetch;
    assert.match(policy, /reject every \$ref not beginning with #/);
    assert.match(policy, /excessive depth\/node count/);
  });
});
