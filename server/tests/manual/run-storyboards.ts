/**
 * Run all applicable storyboards against the training agent.
 *
 *   TRAINING_AGENT_PORT=4444 npx tsx server/tests/manual/run-storyboards.ts
 *   TRAINING_AGENT_PORT=4444 npx tsx server/tests/manual/run-storyboards.ts --filter signal-marketplace
 *   TRAINING_AGENT_PORT=4444 npx tsx server/tests/manual/run-storyboards.ts --filter governance --verbose
 *   TENANT_PATH=sales npx tsx server/tests/manual/run-storyboards.ts --shard-index 0 --shard-count 4
 *   TENANT_PATH=sales node scripts/run-storyboards-isolated.mjs
 *   TENANT_PATH=sales node scripts/run-storyboards-isolated.mjs --storyboards-per-process 12
 *
 * Expects a training agent already running at `http://127.0.0.1:${PORT}/api/training-agent/mcp`.
 * Start one in a separate terminal with:
 *
 *   PUBLIC_TEST_AGENT_TOKEN=test-token PORT=4444 npm run start
 */

import express from 'express';
import http from 'node:http';
import { createHash } from 'node:crypto';
import type { Socket } from 'node:net';
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import YAML from 'yaml';
import {
  listAllComplianceStoryboards,
  loadComplianceIndex,
  resolveStoryboardsForCapabilities,
  testCapabilityDiscovery,
  getComplianceCacheDir,
  withExternalSchemaRoot,
} from '@adcp/sdk/testing';
import { runCatalogReportingStoryboard as runStoryboard } from '../../src/compliance/catalog-reporting-runner.js';
import type { AgentProfile, StoryboardResult, Storyboard, StoryboardRunOptions } from '@adcp/sdk/testing';
import {
  StaticJwksResolver,
  InMemoryReplayStore,
  InMemoryRevocationStore,
} from '@adcp/sdk/signing';
import type { AdcpJsonWebKey } from '@adcp/sdk/signing';
import {
  authForStoryboard,
  gradesAnotherTenant,
  multiAgentRoutingForStoryboard,
  testKitOptionsFromKit,
  type LoadedTestKit,
} from '../../src/compliance/storyboard-runner-options.js';
import { prereleaseDiscoveryEnvelope } from '../../src/compliance/prerelease-discovery-envelope.js';
import { formatFailureDetailSnippet, formatFailedValidationSummary, formatStepFailureDetail, storyboardStepStatus, type StoryboardStepForSummary } from './storyboard-report-format.js';
import { registerStoryboardCandidateSchemaRoot } from './storyboard-candidate-schema-root.js';
import { CANDIDATE_RELEASE_MAJORS, candidateWireVersionForBundle } from '../../src/training-agent/candidate-wire-version.js';
import { storyboardAcceptancePolicyOptions } from './local-acceptance-policy-registry.js';

// Set auth env BEFORE loading the training-agent router. The router captures
// PUBLIC_TEST_AGENT_TOKEN / TRAINING_AGENT_TOKEN into its authenticator at
// module load, so this assignment must happen before the dynamic imports
// below.
const AUTH_TOKEN = process.env.PUBLIC_TEST_AGENT_TOKEN ?? 'storyboard-runner-test-token';
process.env.PUBLIC_TEST_AGENT_TOKEN = AUTH_TOKEN;
// SDK refuses the in-memory task registry outside dev/test. The runner is a
// local dev convenience; opt in explicitly so the SDK accepts the default.
if (!process.env.NODE_ENV) process.env.NODE_ENV = 'test';
// Silence pino logger noise so the progress table stays readable. Set
// LOG_STORYBOARDS=1 to get full log output for diagnosis.
if (!process.env.LOG_STORYBOARDS) process.env.LOG_LEVEL = 'silent';

const args = process.argv.slice(2);
const verbose = args.includes('--verbose');
const filter = args.includes('--filter') ? args[args.indexOf('--filter') + 1] : undefined;
const storyboardId = args.includes('--storyboard-id') ? args[args.indexOf('--storyboard-id') + 1] : undefined;
const listApplicableJson = args.includes('--list-applicable-json');
const emitResultEnvelope = args.includes('--emit-result-envelope');
const storyboardWorker = args.includes('--storyboard-worker');
if (args.includes('--storyboard-id') && !storyboardId) {
  throw new Error('--storyboard-id requires a value');
}
if (emitResultEnvelope && !storyboardId && !storyboardWorker) {
  throw new Error('--emit-result-envelope requires --storyboard-id or --storyboard-worker');
}
if (storyboardWorker && (
  !emitResultEnvelope || storyboardId || listApplicableJson || args.includes('--shard-index')
)) {
  throw new Error('--storyboard-worker requires --emit-result-envelope and takes no --storyboard-id, --list-applicable-json or shard');
}

function optionalIntegerArg(name: string): number | undefined {
  const argIndex = args.indexOf(name);
  if (argIndex === -1) return undefined;
  const raw = args[argIndex + 1];
  const value = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} requires an integer argument`);
  }
  return value;
}

const shardIndex = optionalIntegerArg('--shard-index');
const shardCount = optionalIntegerArg('--shard-count');
if ((shardIndex === undefined) !== (shardCount === undefined)) {
  throw new Error('--shard-index and --shard-count must be supplied together');
}
if (shardCount !== undefined && shardCount < 1) {
  throw new Error('--shard-count must be at least 1');
}
if (shardIndex !== undefined && shardCount !== undefined && (shardIndex < 0 || shardIndex >= shardCount)) {
  throw new Error('--shard-index must be between 0 and --shard-count - 1');
}
const shard = shardIndex === undefined || shardCount === undefined
  ? undefined
  : { index: shardIndex, count: shardCount };
const complianceOptions = {
  ...(process.env.ADCP_COMPLIANCE_DIR && { complianceDir: process.env.ADCP_COMPLIANCE_DIR }),
  ...(process.env.ADCP_SCHEMA_ROOT && { schemaRoot: process.env.ADCP_SCHEMA_ROOT }),
};
// Resolve acceptance-policy registry pins from the policies this repo
// publishes instead of the production registry, whose latency is outside
// the runner's fixed 5s budget (see local-acceptance-policy-registry.ts).
const acceptancePolicyOptions = storyboardAcceptancePolicyOptions(resolve('.'));
const candidateVersionMode = process.env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE === '1';
const releasedComplianceVersion = complianceOptions.complianceDir
  ? loadComplianceIndex(complianceOptions).adcp_version
  : undefined;
const isCurrentSourceRun = releasedComplianceVersion === undefined
  || (
    complianceOptions.complianceDir !== undefined
    && resolve(complianceOptions.complianceDir) === resolve('dist/compliance/latest')
  );
const isThreeZeroCompatRun = releasedComplianceVersion !== undefined && /^3\.0\.\d+$/.test(releasedComplianceVersion);
if (candidateVersionMode) {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('ADCP_STORYBOARD_CANDIDATE_VERSION_MODE=1 requires NODE_ENV=test');
  }
  const packageVersion = JSON.parse(readFileSync(resolve('package.json'), 'utf8')).version as unknown;
  if (!isCurrentSourceRun || releasedComplianceVersion === undefined) {
    throw new Error(
      'ADCP_STORYBOARD_CANDIDATE_VERSION_MODE=1 requires the generated dist/compliance/latest bundle',
    );
  }
  if (typeof packageVersion !== 'string' || packageVersion !== releasedComplianceVersion) {
    throw new Error(
      'ADCP_STORYBOARD_CANDIDATE_VERSION_MODE=1 requires the compliance bundle version to match package.json',
    );
  }
  const candidateWireVersion = candidateWireVersionForBundle(releasedComplianceVersion);
  if (!candidateWireVersion) {
    throw new Error(
      `ADCP_STORYBOARD_CANDIDATE_VERSION_MODE=1 cannot serve compliance bundle ${releasedComplianceVersion}: `
      + `candidate mode accepts ${CANDIDATE_RELEASE_MAJORS.map(major => `${major}.x`).join(' and ')} releases `
      + '(server/src/training-agent/candidate-wire-version.ts)',
    );
  }
  registerStoryboardCandidateSchemaRoot(releasedComplianceVersion, complianceOptions.schemaRoot);
  // Set the trusted, process-local wire contract before importing runtime
  // modules. A source candidate (3.3, 4.0-beta.0) cannot be graded by
  // aliasing it to a released stable line.
  process.env.ADCP_TRAINING_CANDIDATE_VERSION = candidateWireVersion;
}
const { TRAINING_AGENT_CURRENT_ADCP_VERSION } = await import('../../src/training-agent/types.js');
const { TRAINING_AGENT_CANDIDATE_ADCP_VERSION } = await import('../../src/training-agent/candidate-version.js');
if (candidateVersionMode && TRAINING_AGENT_CANDIDATE_ADCP_VERSION !== process.env.ADCP_TRAINING_CANDIDATE_VERSION) {
  // Without this, the agent silently falls back to its stable line and every
  // storyboard fails later with an opaque "Compliance cache version ... is
  // not supported by this seller".
  throw new Error(
    `Training agent did not adopt candidate ${process.env.ADCP_TRAINING_CANDIDATE_VERSION}; `
    + 'check NODE_ENV=test and candidate-version.ts',
  );
}
if (candidateVersionMode) {
  console.log(`Candidate mode: serving AdCP ${TRAINING_AGENT_CANDIDATE_ADCP_VERSION} from compliance bundle ${releasedComplianceVersion}`);
}
const { createTrainingAgentRouter } = await import('../../src/training-agent/index.js');
const { stopSessionCleanup, clearSessions } = await import('../../src/training-agent/state.js');
const { clearAccountStore } = await import('../../src/training-agent/account-handlers.js');
const { clearSeededCreativeFormats, clearForcedTaskCompletions } = await import(
  '../../src/training-agent/comply-test-controller.js'
);
const { clearCatalogEventStores } = await import('../../src/training-agent/catalog-event-handlers.js');
const { getPublicJwks } = await import('../../src/training-agent/webhooks.js');
const { getCanonicalBase } = await import('../../src/training-agent/canonical-base.js');
const { TRAINING_AGENT_URL: TRAINING_AGENT_PUBLIC_URL } = await import('../../src/training-agent/config.js');
const { isInventoryTenant } = await import('../../src/training-agent/tenants/inventory.js');
// Released compliance artifacts carry a patch version, while the frozen 3.0
// wire contract negotiates the stable `3.0` selector. Keep the exact artifact
// version for schema selection and override only the request envelope. Source
// runs also pin the current wire release: capability discovery must describe
// the surface being graded instead of falling back to the agent's legacy 3.0
// unpinned default.
// A source candidate can serve a newer minor line while explicit requests
// still select the training agent's stable line. Keep the published stable
// schemas available alongside the candidate root for those requests.
const candidateOpensNewerLine = (() => {
  if (!candidateVersionMode || releasedComplianceVersion === undefined) return false;
  const candidate = /^(\d+)\.(\d+)\.\d+-(?:beta|rc)\.\d+$/.exec(releasedComplianceVersion);
  const served = /^(\d+)\.(\d+)/.exec(TRAINING_AGENT_CURRENT_ADCP_VERSION);
  if (!candidate || !served) return false;
  const [cMajor, cMinor, sMajor, sMinor] = [candidate[1], candidate[2], served[1], served[2]].map(Number);
  return cMajor > sMajor || (cMajor === sMajor && cMinor > sMinor);
})();
// The candidate root covers the actual candidate wire contract. Register a
// separate published stable root for explicit stable requests; this does not
// change the candidate's advertised versions, wire version, or schema root.
const servedLineSchemaRoot = (() => {
  if (!candidateOpensNewerLine) return undefined;
  const line = /^(\d+\.\d+)/.exec(TRAINING_AGENT_CURRENT_ADCP_VERSION)?.[1];
  if (!line) return undefined;
  const schemasDir = resolve('dist', 'schemas');
  const released = readdirSync(schemasDir)
    .filter(name => new RegExp(`^${line.replace('.', '\\.')}\\.\\d+$`).test(name))
    .filter(name => existsSync(join(schemasDir, name, 'index.json')))
    .sort((a, b) => Number(a.split('.')[2]) - Number(b.split('.')[2]));
  const newest = released.at(-1);
  if (!newest) {
    throw new Error(`No published dist/schemas/${line}.x bundle for the served wire line`);
  }
  return join(schemasDir, newest);
})();
function inServedLineScope<T>(fn: () => Promise<T>): Promise<T> {
  return servedLineSchemaRoot
    ? withExternalSchemaRoot(TRAINING_AGENT_CURRENT_ADCP_VERSION, servedLineSchemaRoot, fn)
    : fn();
}
const wireAdcpVersion = isThreeZeroCompatRun
  ? '3.0'
  : isCurrentSourceRun
    ? TRAINING_AGENT_CANDIDATE_ADCP_VERSION ?? TRAINING_AGENT_CURRENT_ADCP_VERSION
    : undefined;
// A candidate run pins a prerelease the agent advertises exactly; keep
// capability discovery pinned to it (adcp-client#3715). Stable wire pins keep
// the SDK default. The hosted grader applies the same rule.
const wireVersionEnvelope = prereleaseDiscoveryEnvelope(wireAdcpVersion);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

interface Summary {
  id: string;
  title: string;
  passed: number;
  failed: number;
  skipped: number;
  not_applicable: number;
  error?: string;
  failures: Array<{ step: string; error: string; validationId?: string }>;
  skips: Array<{ step: string; reason: string }>;
}

async function startLocalAgent(): Promise<{ url: string; baseUrl: string; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json({
    limit: '5mb',
    verify: (req, _res, buf) => {
      (req as unknown as { rawBody?: string }).rawBody = buf.toString('utf8');
    },
  }));
  // The training agent is API-key-only — no OAuth issuer. Per
  // static/compliance/source/universal/security.yaml (lines 37–47), such
  // agents MUST NOT serve RFC 9728 protected-resource metadata; doing so
  // advertises an issuer the agent cannot back with an RFC 8414 auth-server
  // metadata document and triggers the exact failure security_baseline was
  // written to catch (presenceDetected flips and the `optional` OAuth phase
  // becomes a hard fail). api_key_path carries `auth_mechanism_verified`
  // on its own.
  app.use('/api/training-agent', createTrainingAgentRouter({
    ...(isThreeZeroCompatRun && { storyboardCompat: { version: '3.0' as const } }),
    // The matrix intentionally drives every storyboard through one embedded
    // server in a few seconds. Feature work can legitimately add MCP calls;
    // production throttling is outside this exhaustive functional matrix and
    // must not turn it into an order-dependent request-count test.
    disableRateLimit: true,
    // A server boot, like http.ts: the registries build while the harness
    // starts, as they did before router construction stopped prewarming.
    prewarmTenantRegistries: true,
  }));
  return await new Promise((resolve, reject) => {
    const srv = http.createServer(app);
    // Cold schema compilation can leave the loopback connection idle longer
    // than Node's default keep-alive window. Keep the fixture-owned socket
    // available for the next MCP request; request/storyboard deadlines remain
    // unchanged, and close() below destroys every owned connection.
    srv.keepAliveTimeout = 90_000;
    srv.headersTimeout = 95_000;
    const connections = new Set<Socket>();
    srv.on('connection', socket => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('listen returned no address'));
        return;
      }
      // TENANT_PATH selects the per-specialism tenant endpoint
      // (/api/training-agent/<tenant>/mcp). Required — there's no
      // single-URL fallback after the v5 monolith was retired.
      // Common values: signals, sales, governance, creative,
      // creative-builder, brand, si.
      const tenantPath = process.env.TENANT_PATH;
      if (!tenantPath) {
        throw new Error('TENANT_PATH env required (one of: signals, sales, governance, creative, creative-builder, brand, si)');
      }
      const localAgentBaseUrl = `http://127.0.0.1:${addr.port}/api/training-agent`;
      resolve({
        baseUrl: localAgentBaseUrl,
        url: `${localAgentBaseUrl}/${tenantPath}/mcp`,
        close: async () => {
          stopSessionCleanup();
          srv.close();
          // The embedded runner owns every connection. Do not wait for the
          // SDK client's keep-alive timeout after the last storyboard; that
          // needlessly retains the full training-agent process in every CI
          // shard. Call close() first so no new connections can race in, then
          // terminate every runner-owned socket deterministically. The
          // explicit socket set also covers upgraded/long-lived connections,
          // which closeAllConnections() deliberately excludes.
          srv.closeAllConnections?.();
          for (const socket of connections) socket.destroy();
        },
      });
    });
  });
}

/**
 * Storyboards we know fail against the training agent for reasons that aren't
 * a regression — give each entry a concrete removal condition (and an active
 * tracker where one exists) so the skip list doesn't silently grow.
 */
const CURRENT_SOURCE_KNOWN_FAILING_STORYBOARDS: ReadonlyMap<string, string> = new Map([
  [
    'webhook_emission',
    'The current webhook_emission run still exceeds the reference runner\'s executable webhook contract: tenant identity discovery and loopback delivery do not complete consistently. Remove when the storyboard produces a clean bounded result against every tenant.',
  ],
]);

const CURRENT_SOURCE_TENANT_KNOWN_FAILING_STORYBOARDS: ReadonlyMap<string, string> = new Map([
  [
    'sales/creative/creative_lifecycle_webhooks',
    'The sales tenant advertises a creative library but does not yet complete the controller-driven suspended transition required by the lifecycle webhook scenario. Remove when the transition and receiver-owned webhook steps pass.',
  ],
  [
    'creative/creative/creative_lifecycle_webhooks',
    'The creative tenant does not yet complete the controller-driven suspended transition required by the lifecycle webhook scenario. Remove when the transition and receiver-owned webhook steps pass.',
  ],
]);

const KNOWN_FAILING_STORYBOARDS: ReadonlyMap<string, string> = new Map([]);

/**
 * Per-step skip list. Entries are `{storyboard_id}/{step_id}` keys mapped to a
 * reason. The runner mutates the matched step result to `skipped: true` after
 * `runStoryboard` returns, so the rest of the storyboard's steps still pass.
 *
 * Use this when one step in an otherwise-green storyboard is blocked by an
 * upstream issue and skipping the whole storyboard would lose passing
 * coverage. Every entry names a concrete removal condition; link an issue
 * when an active tracker exists.
 */
const KNOWN_FAILING_STEPS: ReadonlyMap<string, string> = new Map([
  [
    'sales_broadcast_tv/expect_window_update_webhook',
    'The training seller emits no delivery window_update webhooks: on AdCP 3.2 its synchronous create_media_buy completion is silent and it does not push delivery reports on simulated delivery. Every other step of the broadcast transaction is graded. Remove when the training agent emits C3 and C7 window_update webhooks to the registered push_notification_config.',
  ],
  [
    'governance_delivery_monitor/check_governance_drift',
    'The runner injects an intent tool/payload/plan_id tuple into this authored delivery check, producing a mixed intent+execution request that the governance agent correctly rejects. Initial approval coverage remains active. Remove when the governance invariant preserves execution-shaped check_governance requests.',
  ],
  [
    'media_buy_seller/canonical_formats/reject_conflicting_dual_emission',
    'The SDK canonicalizes away a co-present deprecated format_ids route before both platform execution and canonical_format_satisfaction grading. Raw receiver behavior is covered by training-agent unit tests. Remove when the SDK preserves and equivalence-checks every selector route.',
  ],
  [
    'media_buy_seller/canonical_formats/reject_unprojectable_legacy_dual_emission',
    'The SDK drops an unprojectable deprecated format_ids route before the platform can return UNSUPPORTED_FEATURE. Raw receiver behavior is covered by training-agent unit tests. Remove when the SDK exposes unresolved legacy routes to the receiver.',
  ],
]);

const THREE_ZERO_COMPAT_KNOWN_FAILING_STEPS: ReadonlyMap<string, string> = new Map([
  [
    'pagination_integrity/first_page',
    '3.0.13 compatibility run under @adcp/sdk 8.1 beta.13: legacy pagination fixture expects a cursor on the first page for tenants whose compat handler now returns a terminal page. Current-source pagination coverage remains graded by the current matrix.',
  ],
  [
    'media_buy_seller/pending_creatives_to_start/create_buy_no_creatives',
    '3.0.13 compatibility run under @adcp/sdk 8.1 beta.13: legacy storyboard expects pending_creatives for no-creative creation; current-source lifecycle behavior is graded by the current matrix.',
  ],
  [
    'governance_delivery_monitor/check_governance_approved',
    '3.0.13 compatibility run under @adcp/sdk 8.1 beta.13: frozen governance response schema rejects the current training-agent governance envelope. Current-source governance coverage remains graded by the current matrix.',
  ],
  [
    'governance_spend_authority/check_governance_conditions',
    '3.0.13 compatibility run under @adcp/sdk 8.1 beta.13: frozen governance response schema rejects the current training-agent governance envelope. Current-source governance coverage remains graded by the current matrix.',
  ],
  [
    'governance_spend_authority/denied/check_governance_denied',
    '3.0.13 compatibility run under @adcp/sdk 8.1 beta.13: frozen governance response schema rejects the current training-agent governance envelope. Current-source governance coverage remains graded by the current matrix.',
  ],
  [
    'brand_rights/acquire_rights',
    '3.0.13 compatibility run under @adcp/sdk 8.1 beta.13: frozen brand-rights response schema rejects the current training-agent rights envelope. Current-source brand coverage remains graded by the current matrix.',
  ],
  [
    'webhook_emission/get_capabilities',
    '@adcp/sdk 15.9.5 validates get_adcp_capabilities against the release the agent echoes (3.2 for a 3.0 pin), whose schema requires an https identity.brand_json_url. This runner swaps the canonical base to its http loopback server for webhook_emission, so the URL is http only here. The current matrix quarantines webhook_emission for the same loopback limits. Remove when the runner serves the agent over https or the current quarantine is lifted.',
  ],
]);

const THREE_ZERO_SIGNED_POSITIVE_VECTOR_IDS = [
  '001-basic-post',
  '002-post-with-content-digest',
  '003-es256-post',
  '004-multiple-signature-labels',
  '005-default-port-stripped',
  '006-dot-segment-path',
  '007-query-byte-preserved',
  '008-percent-encoded-path',
  '009-percent-encoded-unreserved-decoded',
  '010-percent-encoded-slash-preserved',
  '011-ipv6-authority',
  '012-ipv6-authority-default-port-stripped',
];

const THREE_ZERO_SIGNED_NEGATIVE_VECTOR_IDS = [
  '001-no-signature-header',
  '002-wrong-tag',
  '003-expired-signature',
  '004-window-too-long',
  '005-alg-not-allowed',
  '006-missing-covered-component',
  '007-missing-content-digest',
  '008-unknown-keyid',
  '009-key-ops-missing-verify',
  '010-content-digest-mismatch',
  '011-malformed-header',
  '012-missing-expires-param',
  '013-expires-le-created',
  '014-missing-nonce-param',
  '015-signature-invalid',
  '016-replayed-nonce',
  '017-key-revoked',
  '018-digest-covered-when-forbidden',
  '019-signature-without-signature-input',
  '020-rate-abuse',
  '021-duplicate-signature-input-label',
  '022-multi-valued-content-type',
  '023-multi-valued-content-digest',
  '024-unquoted-string-param',
  '025-jwk-alg-crv-mismatch',
  '026-non-ascii-host',
  '027-webhook-registration-authentication-unsigned',
];

function skipThreeZeroSignedVectorsExcept(allowed: string[]): string[] {
  const allowedSet = new Set(allowed);
  return [...THREE_ZERO_SIGNED_POSITIVE_VECTOR_IDS, ...THREE_ZERO_SIGNED_NEGATIVE_VECTOR_IDS]
    .filter(id => !allowedSet.has(id));
}

const THREE_ZERO_STALE_STORYBOARD_DATE_RE = /\b(?:2026|2027)-(?=\d{2}-\d{2}(?:T|\b))/g;
const THREE_ZERO_STALE_DATE_WINDOW_KEYS = new Set([
  'start_time',
  'end_time',
  'start',
  'end',
  'start_date',
  'end_date',
  'valid_from',
  'valid_until',
  'expires_at',
]);

function normalizeThreeZeroStaleStoryboardDates(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      normalizeThreeZeroStaleStoryboardDates(value[i]);
    }
    return;
  }

  const obj = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(obj)) {
    if (typeof child === 'string' && THREE_ZERO_STALE_DATE_WINDOW_KEYS.has(key)) {
      obj[key] = child.replace(THREE_ZERO_STALE_STORYBOARD_DATE_RE, '2099-');
    } else {
      normalizeThreeZeroStaleStoryboardDates(child);
    }
  }
}

function patchStoryboardForLocalRunner(sb: Storyboard): Storyboard {
  let patched = sb;
  if (sb.id === 'creative/creative_lifecycle_webhooks') {
    patched = structuredClone(sb) as Storyboard;
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        if (step.id !== 'expect_status_changed_webhook' && step.id !== 'expect_purged_webhook') continue;
        delete (step as { triggered_by?: unknown }).triggered_by;
        const notificationType = step.id === 'expect_purged_webhook' ? 'creative.purged' : 'creative.status_changed';
        step.filter = {
          body: {
            notification_type: notificationType,
            creative_id: 'acme_lifecycle_banner_001',
            subscriber_id: 'buyer-primary',
          },
        };
      }
    }
  }

  if (sb.id === 'media_buy_seller/canonical_formats') {
    patched = structuredClone(patched) as Storyboard;
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        if (
          step.id === 'reject_conflicting_dual_emission'
          || step.id === 'reject_unprojectable_legacy_dual_emission'
        ) {
          // These locally skipped probes remain stateful in the published
          // contract; only prevent their SDK-blocked skip from cascading to
          // later independent steps in this in-process runner.
          step.stateful = false;
        }
        if (
          step.id !== 'create_media_buy_with_direct_canonical_selector'
          && step.id !== 'reject_conflicting_canonical_routes'
        ) continue;
        // adcontextprotocol/adcp-client#2392: the packaged local grader still
        // requires every product param for direct satisfaction and applies
        // option-ref precedence before grading a co-present direct route. The
        // receiver call and all other assertions still run; only the stale
        // local semantic assertion is suppressed until the SDK is directional.
        step.validations = (step.validations ?? [])
          .filter(validation => validation.check !== 'canonical_format_satisfaction');
      }
    }
  }

  if (!isThreeZeroCompatRun && (sb.id === 'creative_lifecycle' || sb.id === 'creative_template')) {
    patched = structuredClone(patched) as Storyboard;
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        if (step.task !== 'preview_creative') continue;
        const request = step.sample_request as Record<string, unknown> | undefined;
        if (!request || request.target_capability_id !== undefined) continue;
        // The public capability projection correctly marks one generic image
        // route as previewable. The packaged SDK's legacy list-formats bridge
        // internally widens every same-kind build route to preview, making its
        // own pre-dispatch inference ambiguous. Select the public route
        // explicitly until that bridge preserves operations[].
        request.target_capability_id = 'training_image_generation';
      }
    }
  }

  if (sb.id === 'creative/native_localization') {
    patched = structuredClone(patched) as Storyboard;
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        if (step.task !== 'list_creatives') continue;
        const request = step.sample_request as Record<string, unknown> | undefined;
        if (!request || !Array.isArray(request.creative_ids)) continue;
        request.filters = {
          ...(request.filters as Record<string, unknown> | undefined),
          creative_ids: request.creative_ids,
        };
        delete request.creative_ids;
      }
    }
  }

  if (
    sb.id === 'governance_spend_authority'
    || sb.id === 'governance_spend_authority/denied'
    || sb.id === 'governance_delivery_monitor'
    || sb.id === 'governance/failed_outcome_audit_persistence'
    || sb.id === 'governance/budget_periods'
    || sb.requires?.includes('multi_agent')
  ) {
    patched = structuredClone(patched) as Storyboard;
    const authenticatedCaller = `https://training-agent.adcontextprotocol.org/authenticated/${createHash('sha256')
      .update(AUTH_TOKEN)
      .digest('hex')
      .slice(0, 32)}`;
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        if (step.task !== 'check_governance') continue;
        const request = step.sample_request as Record<string, unknown> | undefined;
        if (request?.caller !== undefined) request.caller = authenticatedCaller;
      }
    }
  }

  if (!isThreeZeroCompatRun) return patched;
  patched = structuredClone(patched) as Storyboard;
  normalizeThreeZeroStaleStoryboardDates(patched);
  if (sb.id === 'idempotency') {
    return patched;
  }
  if (sb.id === 'media_buy_seller/pending_creatives_to_start') {
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        for (const validation of step.validations ?? []) {
          if (
            validation.check === 'field_value'
            && validation.path === 'status'
            && (
              validation.value === 'pending_creatives'
              || (Array.isArray(validation.allowed_values) && validation.allowed_values.includes('pending_start'))
            )
          ) {
            validation.path = 'media_buy_status';
          }
        }
      }
    }
    return patched;
  }

  if (sb.id === 'brand_rights') {
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        if (step.id === 'acquire_rights') {
          step.validations = (step.validations ?? []).filter(validation => validation.check !== 'response_schema');
        }
      }
    }
    return patched;
  }

  if (sb.id === 'signal_marketplace/governance_denied') {
    patched.context = {
      ...((patched.context ?? {}) as Record<string, unknown>),
      governance_agent_url: 'https://test-agent.adcontextprotocol.org',
    };
    patched.phases = (patched.phases ?? []).filter(phase => phase.id !== 'governance_plan_setup');
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        if (step.id !== 'activate_signal_denied') continue;
        step.title = 'activate_signal — missing governance approval';
        step.expected = [
          'Signal agent rejects with:',
          '- code: PERMISSION_DENIED',
          '- findings explaining that check_governance must run first',
        ].join('\n');
        step.sample_response = {
          status: 'failed',
          errors: [{
            code: 'PERMISSION_DENIED',
            message: 'Signal activation requires governance approval. Call check_governance first — a governance agent is registered for this account.',
            details: {
              findings: [{
                category_id: 'governance_context',
                severity: 'critical',
                explanation: 'Signal activation requires governance approval. Call check_governance first — a governance agent is registered for this account.',
              }],
            },
          }],
        };
        for (const validation of step.validations ?? []) {
          if (validation.check === 'error_code') {
            validation.value = 'PERMISSION_DENIED';
            validation.description = 'Error code is PERMISSION_DENIED';
          }
        }
      }
    }
    return patched;
  }

  if (sb.id === 'idempotency') {
    for (const phase of patched.phases ?? []) {
      for (const step of phase.steps ?? []) {
        if (step.id !== 'create_media_buy_initial' && step.id !== 'create_media_buy_replay') continue;
        const sample = step.sample_request as Record<string, unknown> | undefined;
        if (sample) {
          sample.start_time = '2099-06-01T00:00:00Z';
          sample.end_time = '2099-06-30T23:59:59Z';
        }
        const pushConfig = sample?.push_notification_config as Record<string, unknown> | undefined;
        if (!pushConfig || pushConfig.operation_id !== undefined) continue;
        pushConfig.operation_id = 'op_idempotency_replay_initial';
      }
    }
    return patched;
  }

  if (sb.id !== 'media_buy_seller/proposal_finalize') return patched;
  for (const phase of patched.phases ?? []) {
    for (const step of phase.steps ?? []) {
      if (step.id === 'get_products_finalize') {
        step.context_outputs = [
          ...(step.context_outputs ?? []),
          { path: 'proposals[0].insertion_order.io_id', key: 'io_id' },
        ];
      }
      if (step.id !== 'create_media_buy') continue;
      step.sample_request = {
        ...(step.sample_request ?? {}),
        io_acceptance: {
          io_id: '$context.io_id',
          accepted_at: '2026-03-15T14:30:00Z',
          signatory: 'ops@acmeoutdoor.example',
        },
      };
    }
  }
  return patched;
}

function matchesExplicitSelection(sb: Storyboard): boolean {
  if (storyboardId && sb.id !== storyboardId) return false;
  if (filter && !sb.id.includes(filter) && !(sb.category ?? '').includes(filter)) return false;
  return true;
}

function knownFailingReason(storyboardId: string): string | undefined {
  return KNOWN_FAILING_STORYBOARDS.get(storyboardId)
    ?? (isCurrentSourceRun
      ? CURRENT_SOURCE_TENANT_KNOWN_FAILING_STORYBOARDS.get(`${process.env.TENANT_PATH}/${storyboardId}`)
        ?? CURRENT_SOURCE_KNOWN_FAILING_STORYBOARDS.get(storyboardId)
      : undefined);
}

interface StoryboardSelection {
  applicable: Storyboard[];
  notApplicable: Storyboard[];
  quarantined: Storyboard[];
  profile: AgentProfile;
  corpusSize: number;
}

async function selectStoryboardsForTenant(
  agentUrl: string,
  everything: Storyboard[],
): Promise<StoryboardSelection> {
  const discover = () => inServedLineScope(() => testCapabilityDiscovery(agentUrl, {
    auth: { type: 'bearer', token: AUTH_TOKEN },
    allow_http: true,
    ...(releasedComplianceVersion && { adcpVersion: releasedComplianceVersion }),
    ...(wireAdcpVersion && { wireAdcpVersion }),
    ...(wireVersionEnvelope && { versionEnvelope: wireVersionEnvelope }),
  }));
  // A Version Packages PR creates the next schema bundle before any published
  // SDK can embed it. Register that candidate root around capability discovery
  // just as runStoryboard does around execution; otherwise SDK construction
  // fails on the new exact version before the training agent is contacted.
  const discovery = complianceOptions.schemaRoot && releasedComplianceVersion
    ? await withExternalSchemaRoot(
        releasedComplianceVersion,
        complianceOptions.schemaRoot,
        discover,
      )
    : await discover();
  const profile = discovery.profile;
  if (!profile) {
    throw new Error('Capability discovery returned no agent profile; refusing to guess storyboard applicability');
  }
  if (profile.capabilities_probe_error || profile.raw_capabilities === undefined) {
    throw new Error(
      `get_adcp_capabilities did not produce a usable declaration: ${profile.capabilities_probe_error ?? 'raw response missing'}`,
    );
  }

  const resolved = resolveStoryboardsForCapabilities({
    supported_protocols: profile.supported_protocols ?? [],
    specialisms: profile.specialisms ?? [],
    major_versions: profile.adcp_major_versions,
    supported_versions: profile.adcp_supported_versions,
  }, {
    ...complianceOptions,
  });
  const inDeclaredScope = new Set(resolved.storyboards.map(sb => sb.id));
  const versionExcluded = new Set(resolved.not_applicable.map(entry => entry.storyboard_id));
  const selectedCorpus = everything.filter(matchesExplicitSelection);
  // Out of scope for this tenant, not failures: a multi-agent storyboard
  // grades only its default_agent tenant, and signed_requests is graded on
  // the /mcp-strict* routes, which the inventory tenants do not mount (they
  // advertise no request_signing).
  const tenantPath = process.env.TENANT_PATH ?? '';
  const otherTenants = new Set(resolved.storyboards
    .filter(sb => gradesAnotherTenant(sb, tenantPath) || (sb.id === 'signed_requests' && isInventoryTenant(tenantPath)))
    .map(sb => sb.id));
  const declared = resolved.storyboards.filter(sb => matchesExplicitSelection(sb) && !otherTenants.has(sb.id));
  const quarantined = declared.filter(sb => knownFailingReason(sb.id) !== undefined);
  const applicable = declared.filter(sb => knownFailingReason(sb.id) === undefined);
  const notApplicable = selectedCorpus.filter(sb => (
    !inDeclaredScope.has(sb.id) || versionExcluded.has(sb.id) || otherTenants.has(sb.id)
  ));

  return {
    applicable,
    notApplicable,
    quarantined,
    profile,
    corpusSize: selectedCorpus.length,
  };
}

/**
 * Resolve a storyboard's brand from its declared test_kit.
 *
 * Without this, `applyBrandInvariant` in the SDK's runner is a no-op: steps
 * that omit `brand`/`account` land in `open:default` while branded steps
 * (e.g. create_media_buy declaring `brand.domain`) land in
 * `open:<domain>`. The session key divergence surfaces as
 * `MEDIA_BUY_NOT_FOUND` on every subsequent read. Threading the test kit's
 * brand into options.brand forces every outgoing request onto the same
 * session key.
 */
function loadTestKit(sb: Storyboard): LoadedTestKit | undefined {
  const kitRef = sb.prerequisites?.test_kit;
  if (!kitRef) return undefined;
  const path = join(getComplianceCacheDir(complianceOptions), kitRef);
  if (!existsSync(path)) return undefined;
  return YAML.parse(readFileSync(path, 'utf-8')) as LoadedTestKit;
}

function brandFromKit(
  kit: LoadedTestKit | undefined,
  storyboardId: string,
): StoryboardRunOptions['brand'] | undefined {
  // These conformance vectors deliberately switch between two explicitly
  // authored account identities. Supplying the test-kit brand makes the SDK
  // runner's brand invariant overwrite both identities, which turns the
  // cross-scope probe into a second public-scope request and invalidates the
  // test itself.
  if (
    storyboardId === 'wholesale_feed_products_scope_isolation'
    || storyboardId === 'wholesale_feed_signals_scope_isolation'
  ) return undefined;
  const domain = kit?.brand?.house?.domain;
  return domain ? { domain } : undefined;
}

/**
 * Mutate a `StoryboardResult` in place so a failed step listed in
 * `KNOWN_FAILING_STEPS` is recorded as a compatibility skip. Passing steps are
 * never rewritten: that would hide evidence that a runner blocker has cleared
 * and prevent removal of a stale skip entry.
 */
function applyStepSkipList(storyboardId: string, result: StoryboardResult): void {
  for (const phase of result.phases ?? []) {
    for (const step of (phase.steps ?? []) as Array<Record<string, unknown>>) {
      const stepId = (step.id ?? step.step_id) as string | undefined;
      if (!stepId) continue;
      let reason = KNOWN_FAILING_STEPS.get(`${storyboardId}/${stepId}`);
      if (!reason && isThreeZeroCompatRun) {
        reason = THREE_ZERO_COMPAT_KNOWN_FAILING_STEPS.get(`${storyboardId}/${stepId}`);
      }
      if (
        !reason
        && isThreeZeroCompatRun
        && storyboardId === 'security_baseline'
        && stepId === 'assert_mechanism'
        && ['creative-builder', 'brand', 'si'].includes(process.env.TENANT_PATH ?? '')
      ) {
        reason = '3.0.x security_baseline requires an allowlisted protected read probe; this tenant has no 3.0-compatible allowlisted read task. Current 3.1 source handles this without failing the tenant.';
      }
      if (!reason) continue;
      const validations = Array.isArray(step.validations) ? step.validations : [];
      const hadFailure = step.passed === false
        || step.error !== undefined
        || validations.some(validation => (
          isRecord(validation) && validation.passed === false
        ));
      if (!hadFailure) continue;
      step.passed = true;
      step.skipped = true;
      step.skip_reason = 'known_failing';
      step.skip = { reason: 'known_failing', detail: reason };
      step.validations = [];
      delete step.error;
    }
  }
}

function stepStatus(s: StoryboardStepForSummary & { skip_reason?: string; skip?: { detail?: string } }): 'passed' | 'failed' | 'skipped' | 'not_applicable' {
  if (verbose && s.skipped) {
    // eslint-disable-next-line no-console
    console.log(`    [skip] ${(s as { id?: string }).id ?? '?'} — ${s.skip_reason ?? '(no reason)'} :: ${s.skip?.detail ?? '(no detail)'}`);
  }
  return storyboardStepStatus(s);
}

function summarize(sb: Storyboard, result: StoryboardResult | { error: string }): Summary {
  const base: Summary = { id: sb.id, title: sb.title, passed: 0, failed: 0, skipped: 0, not_applicable: 0, failures: [], skips: [] };
  if ('error' in result) {
    base.error = result.error;
    return base;
  }
  for (const phase of result.phases ?? []) {
    for (const step of phase.steps ?? []) {
      const advisories = (step.validations ?? []).filter(validation => !validation.passed && validation.severity === 'advisory');
      if (advisories.length) {
        const stepId = step.id ?? (step as { step_id?: string }).step_id ?? '(unknown step)';
        console.warn(`  [advisory] ${sb.id}/${stepId}: ${formatFailedValidationSummary(advisories, { includeActual: true })}`);
      }
      const status = stepStatus(step as Parameters<typeof stepStatus>[0]);
      base[status] += 1;
      if (status === 'failed') {
        // Webhook-assertion pseudo-steps (expect_webhook*) return their id on
        // `step_id`; every other step result uses `id`. Carry both so the
        // failure summary never collapses to "(unknown step)".
        //
        // Surface both the validator's `description` (the narrative) AND its
        // `error` / `actual` fields per failure — the former alone collapsed
        // distinct codes into the same summary line (e.g. "Expected one of
        // [false], got undefined" vs "Expected one of [false], got true"
        // both rendered identically). Then prepend the step-level `error` so
        // probe-class failures that surface as "Probe validations failed"
        // still show which specific checks tripped (#2841).
        const s = step as {
          id?: string;
          step_id?: string;
          error?: string;
          validations?: Array<{ id?: string; passed: boolean; description?: string; error?: string; actual?: unknown }>;
        };
        const validationId = s.validations?.find(v => !v.passed && typeof v.id === 'string' && v.id)?.id;
        base.failures.push({
          step: s.id ?? s.step_id ?? '(unknown step)',
          error: formatStepFailureDetail(s.error, s.validations, { includeActual: true }),
          ...(validationId ? { validationId } : {}),
        });
      } else if (status === 'skipped') {
        const s = step as { id?: string; step_id?: string; error?: string; skip_reason?: string };
        base.skips.push({
          step: s.id ?? s.step_id ?? '(unknown step)',
          reason: s.skip_reason ?? s.error ?? 'runner did not provide a skip reason',
        });
      }
    }
  }
  return base;
}

interface StoryboardRunContext {
  agentUrl: string;
  localAgentBaseUrl: string;
  jwksResolver: StaticJwksResolver;
}

/**
 * Runs one storyboard against the embedded agent: the per-storyboard reset,
 * test kit, auth, routing and environment, then its summary rows (several
 * for signed_requests, one per strict route variant). The monolithic loop,
 * the single-storyboard child and the worker all run storyboards through it.
 */
async function runStoryboardEntry(
  sb: Storyboard,
  { agentUrl, localAgentBaseUrl, jwksResolver }: StoryboardRunContext,
): Promise<Summary[]> {
  const results: Summary[] = [];
  const storyboard = patchStoryboardForLocalRunner(sb);
  // Isolate storyboards from each other: a previous storyboard may have
  // seeded governance plans, media buys, creatives, etc. into a session
  // keyed by the same brand domain. Without this reset the next
  // storyboard inherits that state and e.g. a $10K governance plan
  // from `media_buy_seller/governance_denied` silently intercepts a
  // $50K buy in `sales_guaranteed`.
  await clearSessions();
  // clearSessions() only resets the framework's per-session map. The training
  // agent also keeps several module-level pools that are not session-scoped
  // (account catalogue, comply-controller seed/forced-completion pools,
  // catalog/event-source stores). Without these resets, e.g. a creative
  // format seeded by sales_catalog_driven leaks into creative_template's
  // discover_formats step and shadows the static catalogue, missing
  // `formats[0].assets`.
  clearAccountStore();
  clearSeededCreativeFormats();
  clearForcedTaskCompletions();
  clearCatalogEventStores();
  const kit = loadTestKit(storyboard);
  const brand = brandFromKit(kit, storyboard.id);
  const testKit = testKitOptionsFromKit(kit);
  const auth = authForStoryboard(storyboard.id, kit, AUTH_TOKEN);
  const previousTrainingAgentUrl = process.env.TRAINING_AGENT_URL;
  // `requires: [multi_agent]` storyboards route each agent key to its
  // sibling tenant in this same embedded process; the storyboard's
  // default_agent stays on the tenant under test. Like webhook_emission,
  // they run with the embedded agent's canonical base pinned to its actual
  // local origin, so the governance issuer and the governed tenant's
  // audience are this deployment's values. Everything else keeps the
  // single-tenant positional URL and default canonical base.
  const routesMultiAgent = storyboard.requires?.includes('multi_agent') === true;
  const swapsCanonicalBase = storyboard.id === 'webhook_emission' || routesMultiAgent;
  if (swapsCanonicalBase) {
    process.env.TRAINING_AGENT_URL = localAgentBaseUrl;
  }
  // Multi-agent runs never fetch brand.json, but the http loopback would
  // make the advertised identity.brand_json_url schema-invalid (3.2+ needs
  // https), and SDK 16.5+ fails discovery for capability-gated storyboards on
  // invalid capabilities. Advertise the public https identity, as runs
  // without the swap already do. webhook_emission keeps the loopback identity
  // because it resolves the agent's webhook keys through it.
  const previousIdentityUrl = process.env.TRAINING_AGENT_IDENTITY_URL;
  if (routesMultiAgent) {
    process.env.TRAINING_AGENT_IDENTITY_URL = TRAINING_AGENT_PUBLIC_URL;
  }

  if (storyboard.id === 'signed_requests') {
    // Run the signed_requests storyboard once per strict route variant.
    // Each route advertises a different covers_content_digest profile so
    // the grader runs vectors that were previously skipped as
    // capability-incompatible against the matching route.
    //
    // `/mcp-strict` (either): baseline run — skip 007/018 which target
    //   specific digest profiles, skip 025 (SDK-internal JWK test).
    // `/mcp-strict-required` (required, 3.2 signing profile): current
    //   runs only; the verifier rejects Base64URL sf-binary at step 1.
    // `/mcp-strict-required-legacy` (required, 3.0/3.1 signing profile):
    //   frozen 3.0 runs; 007 fires here.
    // `/mcp-strict-forbidden` (forbidden): 018 fires here; skip 007/025.
    const strictVariants: Array<{ routeSuffix: string; skipVectors: string[] }> = isThreeZeroCompatRun
      ? [
          {
            routeSuffix: '/mcp-strict',
            skipVectors: ['007-missing-content-digest', '018-digest-covered-when-forbidden', '025-jwk-alg-crv-mismatch'],
          },
          {
            // The frozen 3.0.x vectors are Base64URL-signed, which the
            // 3.2-pinned `/mcp-strict-required` verifier MUST reject; the
            // legacy route applies the same required-digest policy under
            // the 3.0/3.1 signing profile.
            routeSuffix: '/mcp-strict-required-legacy',
            // The frozen 3.0.x vector set predates per-route digest-profile
            // fixtures. Keep required-profile coverage by running only the
            // digest-bearing positive and digest-policy negatives here.
            skipVectors: skipThreeZeroSignedVectorsExcept([
              '002-post-with-content-digest',
              '007-missing-content-digest',
              '010-content-digest-mismatch',
            ]),
          },
          {
            routeSuffix: '/mcp-strict-forbidden',
            skipVectors: [
              '002-post-with-content-digest',
              '007-missing-content-digest',
              '010-content-digest-mismatch',
              '025-jwk-alg-crv-mismatch',
            ],
          },
        ]
      : [{
          // AdCP 3.2 permits only required content-digest coverage. The
          // frozen 3.0 matrix above retains the legacy either/forbidden
          // verifier-profile coverage.
          routeSuffix: '/mcp-strict-required',
          // The current black-box vector bundle remains 3.1-compatible;
          // omit only vectors whose bodies intentionally lack the
          // content-digest coverage that every 3.2 signature requires.
          skipVectors: [
            '001-basic-post',
            '003-es256-post',
            '004-multiple-signature-labels',
            '008-unknown-keyid',
            '009-key-ops-missing-verify',
            '015-signature-invalid',
            '016-replayed-nonce',
            '017-key-revoked',
            '018-digest-covered-when-forbidden',
            '025-jwk-alg-crv-mismatch',
          ],
        }];
    for (const variant of strictVariants) {
      const variantLabel = `${storyboard.id}${variant.routeSuffix.replace('/mcp', '')}`;
      try {
        const targetUrl = agentUrl.replace(/\/mcp$/, variant.routeSuffix);
        const result = await inServedLineScope(() => runStoryboard(targetUrl, storyboard, {
          ...(releasedComplianceVersion && { adcpVersion: releasedComplianceVersion }),
          ...(wireAdcpVersion && { wireAdcpVersion }),
          ...(wireVersionEnvelope && { versionEnvelope: wireVersionEnvelope }),
          ...(complianceOptions?.schemaRoot && { schemaRoot: complianceOptions.schemaRoot }),
          auth,
          allow_http: true,
          contracts: ['webhook_receiver_runner'],
          webhook_receiver: { mode: 'loopback_mock' },
          webhook_signing: {
            jwks: jwksResolver,
            replayStore: new InMemoryReplayStore(),
            revocationStore: new InMemoryRevocationStore(),
          },
          request_signing: {
            transport: 'mcp',
            // Vector 020 (rate-abuse) sends cap+1 requests per run and is
            // opt-in anyway. Vector 025 grades SDK internals (inline
            // malformed JWK), not our agent — skipped on all three routes.
            // Vectors 007/018 are digest-profile-specific and run only on
            // the route whose advertised profile matches (see comments above).
            skipVectors: variant.skipVectors,
            skipRateAbuse: true,
          },
          ...acceptancePolicyOptions,
          ...(brand && { brand }),
          ...(testKit && { test_kit: testKit }),
        }));
        for (const gap of result.coverage_gaps ?? []) {
          // Keep unexercised native support visible without changing floor counts.
          console.log(`    [coverage gap] ${storyboard.id}: ${gap.reason}: ${gap.detail}`);
        }
        applyStepSkipList(storyboard.id, result);
        const summary = { ...summarize(storyboard, result), id: variantLabel };
        results.push(summary);
        const pill = summary.failed === 0
          ? `✓ ${summary.passed}P / ${summary.skipped}S / ${summary.not_applicable}N/A`
          : `✗ ${summary.passed}P / ${summary.failed}F / ${summary.skipped}S / ${summary.not_applicable}N/A`;
        // eslint-disable-next-line no-console
        console.log(`  ${variantLabel.padEnd(40)} ${pill}`);
      } catch (err) {
        const summary = { ...summarize(storyboard, { error: err instanceof Error ? err.message : String(err) }), id: variantLabel };
        results.push(summary);
        // eslint-disable-next-line no-console
        console.log(`  ${variantLabel.padEnd(40)} ⚠ ${summary.error}`);
      }
    }
  } else {
    try {
      // The default `/mcp` route is the public bearer-authenticated sandbox
      // with no request-signing advertisement or enforcement. Every storyboard
      // other than `signed_requests` stays on `/mcp` so bearer-authed unsigned
      // calls keep working.
      const routing = multiAgentRoutingForStoryboard({
        storyboard,
        tenantPath: process.env.TENANT_PATH ?? '',
        tenantAgentUrl: agentUrl,
        trainingAgentBaseUrl: localAgentBaseUrl,
        serviceIdentityBase: getCanonicalBase(),
        auth,
      });
      if (routing.kind === 'routed' && verbose) {
        // eslint-disable-next-line no-console
        console.log(`    [multi-agent] ${storyboard.id} routes ${Object.entries(routing.agents)
          .map(([key, entry]) => `${key}=${entry.url}`).join(', ')} (default_agent=${routing.default_agent}; context ${JSON.stringify(routing.context)})`);
      }
      const result = await inServedLineScope(() => runStoryboard(routing.kind === 'routed' ? '' : agentUrl, storyboard, {
        ...(releasedComplianceVersion && { adcpVersion: releasedComplianceVersion }),
        ...(wireAdcpVersion && { wireAdcpVersion }),
        ...(wireVersionEnvelope && { versionEnvelope: wireVersionEnvelope }),
        ...(complianceOptions?.schemaRoot && { schemaRoot: complianceOptions.schemaRoot }),
        auth,
        allow_http: true,
        contracts: ['webhook_receiver_runner'],
        webhook_receiver: { mode: 'loopback_mock' },
        webhook_signing: {
          jwks: jwksResolver,
          replayStore: new InMemoryReplayStore(),
          revocationStore: new InMemoryRevocationStore(),
        },
        ...acceptancePolicyOptions,
        ...(brand && { brand }),
        ...(testKit && { test_kit: testKit }),
        ...(routing.kind === 'routed' && {
          agents: routing.agents,
          default_agent: routing.default_agent,
          context: routing.context,
        }),
      }));
      for (const gap of result.coverage_gaps ?? []) {
        // Keep unexercised native support visible even when prepared-state
        // reuse produces no authored step rows. Do not change floor counts.
        console.log(`    [coverage gap] ${storyboard.id}: ${gap.reason}: ${gap.detail}`);
      }
      applyStepSkipList(storyboard.id, result);
      const summary = summarize(storyboard, result);
      results.push(summary);
      const pill = summary.failed === 0
        ? `✓ ${summary.passed}P / ${summary.skipped}S / ${summary.not_applicable}N/A`
        : `✗ ${summary.passed}P / ${summary.failed}F / ${summary.skipped}S / ${summary.not_applicable}N/A`;
      // eslint-disable-next-line no-console
      console.log(`  ${storyboard.id.padEnd(40)} ${pill}`);
    } catch (err) {
      const summary = summarize(storyboard, { error: err instanceof Error ? err.message : String(err) });
      results.push(summary);
      // eslint-disable-next-line no-console
      console.log(`  ${storyboard.id.padEnd(40)} ⚠ ${summary.error}`);
    }
  }
  if (swapsCanonicalBase) {
    if (previousTrainingAgentUrl === undefined) {
      delete process.env.TRAINING_AGENT_URL;
    } else {
      process.env.TRAINING_AGENT_URL = previousTrainingAgentUrl;
    }
  }
  if (routesMultiAgent) {
    if (previousIdentityUrl === undefined) {
      delete process.env.TRAINING_AGENT_IDENTITY_URL;
    } else {
      process.env.TRAINING_AGENT_IDENTITY_URL = previousIdentityUrl;
    }
  }
  return results;
}

function unselectedState(id: string, selection: StoryboardSelection): string {
  return selection.notApplicable.some(sb => sb.id === id)
    ? 'outside the tenant\'s declared capability scope'
    : selection.quarantined.some(sb => sb.id === id)
      ? 'on the known-failing quarantine list'
      : 'missing or filtered out';
}

/**
 * The run header: agent, filter, declared scope, selection, shard and the
 * known-failing lists. `stepsFor` narrows the known-failing steps to one
 * storyboard, as a single-storyboard run prints them.
 */
function printRunHeader(
  agentUrl: string,
  selection: StoryboardSelection,
  { stepsFor, shardLine }: { stepsFor?: string; shardLine?: string } = {},
): void {
  // eslint-disable-next-line no-console
  console.log(`\nTraining agent running at ${agentUrl}`);
  // eslint-disable-next-line no-console
  console.log(`Filter: ${filter ?? '(all storyboards)'}\n`);
  // eslint-disable-next-line no-console
  console.log(
    `Declared scope: ${(selection.profile.supported_protocols ?? []).join(', ') || '(universal only)'}`
    + ` | specialisms: ${(selection.profile.specialisms ?? []).join(', ') || '(none)'}`,
  );
  // eslint-disable-next-line no-console
  console.log(
    `Selection: ${selection.applicable.length} applicable | ${selection.notApplicable.length} not applicable`
    + ` | ${selection.quarantined.length} quarantined (${selection.corpusSize} corpus)\n`,
  );
  if (shardLine) {
    // eslint-disable-next-line no-console
    console.log(shardLine);
  }
  const skippedKnownFailing = selection.quarantined;
  if (skippedKnownFailing.length > 0) {
    // eslint-disable-next-line no-console
    console.log('Skipping storyboards on the known-failing list:');
    for (const sb of skippedKnownFailing) {
      // eslint-disable-next-line no-console
      console.log(`  - ${sb.id}: ${knownFailingReason(sb.id)}`);
    }
    // eslint-disable-next-line no-console
    console.log('');
  }
  const relevantKnownFailingSteps = stepsFor
    ? [...KNOWN_FAILING_STEPS].filter(([key]) => key.startsWith(`${stepsFor}/`))
    : [...KNOWN_FAILING_STEPS];
  if (relevantKnownFailingSteps.length > 0) {
    // eslint-disable-next-line no-console
    console.log('Skipping individual steps on the known-failing list:');
    for (const [key, reason] of relevantKnownFailingSteps) {
      // eslint-disable-next-line no-console
      console.log(`  - ${key}: ${reason}`);
    }
    // eslint-disable-next-line no-console
    console.log('');
  }
}

interface RunReport {
  failing: Summary[];
  totals: { passed: number; failed: number; skipped: number; not_applicable: number };
}

/** The failures, skips (verbose) and totals blocks after the rows. */
function printRunReport(results: Summary[], selection: StoryboardSelection): RunReport {
  // eslint-disable-next-line no-console
  console.log('\n--- Failures ---');
  const failing = results.filter(r => r.failed > 0 || r.error);
  if (failing.length === 0) {
    // eslint-disable-next-line no-console
    console.log('  (none — clean run)');
  } else {
    for (const r of failing) {
      // eslint-disable-next-line no-console
      console.log(`\n  ${r.id}: ${r.title}`);
      if (r.error) console.log(`    ! ${r.error}`);
      for (const f of r.failures.slice(0, verbose ? undefined : 5)) {
        const visibleDetail = verbose
          ? f.error
          : formatFailureDetailSnippet(f.error, { validationId: f.validationId });
        // eslint-disable-next-line no-console
        console.log(`    × ${f.step}: ${visibleDetail}`);
      }
      if (!verbose && r.failures.length > 5) {
        // eslint-disable-next-line no-console
        console.log(`    … +${r.failures.length - 5} more (run with --verbose)`);
      }
    }
  }

  if (verbose) {
    const skippedResults = results.filter(result => result.skips.length > 0);
    if (skippedResults.length > 0) {
      console.log('\n--- Skips ---');
      for (const result of skippedResults) {
        for (const skip of result.skips) console.log(`  ${result.id} · ${skip.step}: ${skip.reason}`);
      }
    }
  }

  const totals = results.reduce((acc, r) => ({
    passed: acc.passed + r.passed,
    failed: acc.failed + r.failed,
    skipped: acc.skipped + r.skipped,
    not_applicable: acc.not_applicable + r.not_applicable,
  }), { passed: 0, failed: 0, skipped: 0, not_applicable: 0 });

  // eslint-disable-next-line no-console
  console.log(`\n--- Totals ---`);
  // eslint-disable-next-line no-console
  console.log(`  storyboards: ${results.length - failing.length}/${results.length} clean`);
  // eslint-disable-next-line no-console
  console.log(
    `  selection: ${selection.applicable.length} applicable | ${selection.notApplicable.length} not applicable`
    + ` | ${selection.quarantined.length} quarantined | ${selection.corpusSize} corpus`,
  );
  // eslint-disable-next-line no-console
  console.log(`  steps: ${totals.passed} passed | ${totals.failed} failed | ${totals.skipped} skipped | ${totals.not_applicable} not applicable`);
  return { failing, totals };
}

/**
 * The orchestrator's result envelope. The parent persists it before it
 * terminates our process group (or, for a worker, sends the next storyboard),
 * so correctness never depends on graceful SDK/V8 disposal.
 */
function printResultEnvelope(id: string, results: Summary[], { failing, totals }: RunReport): void {
  console.log(`ADCP_STORYBOARD_RESULT ${JSON.stringify({
    version: 1,
    storyboard_id: id,
    // Persist counts and status only. Full validation details can contain
    // synthetic request/response values and belong in the bounded CI log,
    // not the longer-lived machine-readable result artifact.
    summaries: results.map(result => ({
      id: result.id,
      passed: result.passed,
      failed: result.failed,
      skipped: result.skipped,
      not_applicable: result.not_applicable,
      has_error: result.error !== undefined,
    })),
    totals: {
      clean: results.length - failing.length,
      total: results.length,
      ...totals,
    },
  })}`);
}

const flushStdout = () => new Promise<void>(resolve => process.stdout.write('', resolve));

/**
 * --storyboard-worker: run the storyboard ids read from stdin, one per line,
 * one after another in this process (scripts/run-storyboards-isolated.mjs
 * --storyboards-per-process). Each prints exactly what a --storyboard-id run
 * of it prints, framed by BEGIN on stdout and, after its envelope, END on
 * stderr. Before each storyboard the worker clears every process-local store
 * that a fresh process starts without and that the mounted server does not
 * hold by reference; runStoryboardEntry's own reset runs as well. The
 * idempotency store and the SDK tenants' task registries are left alone: the
 * server captured those instances when it was built, and replacing them would
 * split one store between the server and the handlers.
 */
async function runWorker(
  agentUrl: string,
  selection: StoryboardSelection,
  runContext: StoryboardRunContext,
): Promise<void> {
  const { clearTaskStore } = await import('../../src/training-agent/task-handlers.js');
  const { clearAudienceStore } = await import('../../src/training-agent/audience-handlers.js');
  const { clearGovernanceTokenReplayRegistry } = await import('../../src/training-agent/governance-verify.js');
  const { clearSiSessions } = await import('../../src/training-agent/si-handlers.js');
  const { clearCollectionCardState } = await import('../../src/training-agent/collections/card-catalog.js');
  const ids = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of ids) {
    const id = line.trim();
    if (!id) continue;
    // eslint-disable-next-line no-console
    console.log(`ADCP_STORYBOARD_BEGIN ${JSON.stringify({ version: 1, storyboard_id: id })}`);
    const sb = selection.applicable.find(candidate => candidate.id === id);
    if (!sb) throw new Error(`Storyboard ${id} is ${unselectedState(id, selection)}`);
    clearTaskStore();
    clearAudienceStore();
    clearGovernanceTokenReplayRegistry();
    clearSiSessions();
    clearCollectionCardState();
    const single: StoryboardSelection = {
      ...selection,
      applicable: [sb],
      notApplicable: [],
      quarantined: [],
      corpusSize: 1,
    };
    printRunHeader(agentUrl, single, { stepsFor: id });
    const results = await runStoryboardEntry(sb, runContext);
    printResultEnvelope(id, results, printRunReport(results, single));
    await flushStdout();
    process.stderr.write(`ADCP_STORYBOARD_END ${JSON.stringify({
      version: 1,
      storyboard_id: id,
      heap_used_bytes: process.memoryUsage().heapUsed,
    })}\n`);
  }
}

async function main() {
  const everything = listAllComplianceStoryboards(complianceOptions);
  const { url: agentUrl, baseUrl: localAgentBaseUrl, close } = await startLocalAgent();
  const selection = await selectStoryboardsForTenant(agentUrl, everything);
  const { applicable } = selection;
  if (storyboardId && applicable.length !== 1) {
    await close();
    throw new Error(`Storyboard ${storyboardId} is ${unselectedState(storyboardId, selection)}`);
  }
  if (listApplicableJson) {
    // The long-lived orchestrator parses this envelope but never imports the
    // SDK itself. Flush before exiting so discovery is deterministic even if
    // the SDK has installed background handles during module initialization.
    console.log(`ADCP_STORYBOARD_LIST ${JSON.stringify({
      version: 1,
      storyboard_ids: applicable.map(sb => sb.id),
      selection: {
        corpus: selection.corpusSize,
        applicable: applicable.length,
        not_applicable: selection.notApplicable.length,
        quarantined: selection.quarantined.length,
      },
    })}`);
    await close();
    await flushStdout();
    process.exit(0);
  }

  const jwksResolver = new StaticJwksResolver(getPublicJwks().keys as AdcpJsonWebKey[]);
  const runContext: StoryboardRunContext = { agentUrl, localAgentBaseUrl, jwksResolver };
  if (storyboardWorker) {
    await runWorker(agentUrl, selection, runContext);
    // stdin closed: the orchestrator has no more storyboards for us. It kills
    // our process group after the last one anyway.
    await close();
    await flushStdout();
    process.exit(0);
  }

  // Shard only after all applicability decisions so every unsharded run and
  // every union of shards execute the same storyboard set. The compliance
  // index has stable ordering. Balanced contiguous ranges preserve the
  // runner's established execution order (including schema/cache warmups)
  // while bounding retained process memory.
  const shardStart = shard ? Math.floor(applicable.length * shard.index / shard.count) : 0;
  const shardEnd = shard ? Math.floor(applicable.length * (shard.index + 1) / shard.count) : applicable.length;
  const all = applicable.slice(shardStart, shardEnd);
  printRunHeader(agentUrl, selection, {
    stepsFor: storyboardId,
    shardLine: shard
      ? `Shard: ${shard.index + 1}/${shard.count} (${all.length} of ${applicable.length} applicable storyboards)\n`
      : undefined,
  });
  const results: Summary[] = [];
  for (const sb of all) {
    results.push(...await runStoryboardEntry(sb, runContext));
  }
  const report = printRunReport(results, selection);
  if (emitResultEnvelope && storyboardId) printResultEnvelope(storyboardId, results, report);

  await close();
  const exitCode = report.totals.failed > 0 || report.failing.some(r => r.error) ? 1 : 0;
  if (shard) {
    // Shard wrappers grade the complete totals block above, not this process
    // status. Large SDK runs can stall inside Node/V8 platform disposal after
    // process.exit() has begun, retaining the compiled schema graph until a
    // hosted runner kills the job. Ensure preceding stdout writes have reached
    // the pipe, then terminate the already-complete shard without running that
    // redundant shutdown path. Non-sharded/manual runs retain their normal
    // success/failure exit status.
    await flushStdout();
    process.kill(process.pid, 'SIGKILL');
  }
  process.exit(exitCode);
}

// Tenant registries initialize eagerly when mounted. Keep the candidate root
// registered for their construction as well as discovery and storyboard calls.
const run = complianceOptions.schemaRoot && releasedComplianceVersion
  ? () => withExternalSchemaRoot(releasedComplianceVersion, complianceOptions.schemaRoot!, main)
  : main;
run().catch(err => {
  // eslint-disable-next-line no-console
  console.error('Fatal:', err);
  process.exit(1);
});
