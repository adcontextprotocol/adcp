/**
 * Error, reason and outcome codes at the served release. AdCP 4.0 spells
 * every code UPPER_SNAKE_CASE (#8885); 3.x spells these lowercase. The 4.0
 * value is the 3.x value upper-cased, nothing else.
 *
 * Handlers emit and match the 3.x spelling. A response served at 4.x carries
 * each renamed code upper-cased; a 3.x caller, or one with no served version,
 * gets it unchanged. A request may use either spelling: it is read as the 3.x
 * one.
 *
 * Codes are renamed by property name and value, never by shape alone: only a
 * listed value under a listed property changes, so `language_code: "en"` or a
 * free-text `reason` stays as sent.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { servesReleaseBefore, TRAINING_AGENT_CURRENT_ADCP_VERSION } from './types.js';

/** Property name → the 3.x code values 4.0 upper-cases at that property. */
export const CODES_RENAMED_IN_4_0: Readonly<Record<string, readonly string[]>> = Object.freeze({
  close_reason: [
    'accepted_with_seller', 'budget_changed', 'not_pursued', 'other', 'purchased_elsewhere',
    'response_deadline_passed', 'selected_alternative', 'timing_changed',
  ],
  code: [
    'asset_requirement_failed', 'fields_ignored_due_to_precedence', 'flight_change_creates_pacing_risk',
    'format_option_mismatch', 'incompatible_format_kind', 'internal_error', 'invalid_request',
    'inventory_shortfall_forecast', 'macro_unsupported', 'other', 'provider_unavailable', 'rate_limited',
    'seller_not_authorized', 'timeout', 'tracker_contract_mismatch', 'unknown_package', 'unsupported_delivery_type',
    'vast_version_mismatch',
  ],
  decline_reason: [
    'contract_terms', 'frequency_cap', 'inventory', 'minimum_commitment', 'notice_period', 'other',
    'share_of_voice',
  ],
  failure_code: [
    'access_denied', 'integrity_mismatch', 'reader_incompatible', 'resource_not_found', 'transport_failed',
  ],
  later_reason: [
    'delayed_response', 'event_package', 'new_inventory', 'other', 'revised_terms',
  ],
  lineage_reason: [
    'migration', 'renewal', 'replacement', 'sunset', 'terms_change',
  ],
  mismatch_code: [
    'coverage_short', 'currency_mismatch', 'metric_missing', 'period_mismatch', 'schema_nonconformant',
    'scope_media_buy_missing',
  ],
  mismatch_reason: [
    'asset_outside_acceptance', 'document_version_mismatch',
  ],
  offer_reason: [
    'installment_cancelled', 'installment_postponed', 'preemption', 'seller_request', 'under_delivery',
  ],
  reason: [
    'account_entitlement_unavailable', 'action_required', 'agent_authorization_ambiguous', 'agent_not_authorized',
    'ambiguous_mapping', 'audience_fit', 'back_in_stock', 'brand_json_unavailable', 'budget_changed',
    'buyer_request', 'capability_disabled', 'capability_enabled', 'capability_match', 'capability_unknown',
    'capacity', 'compliance_violation', 'condition_unresolved', 'configuration_changed', 'content_available',
    'content_mismatch', 'content_unavailable', 'context_unsupported', 'creative_unsupported',
    'credential_scope_insufficient', 'declarations_intersection_changed', 'deployment_changed',
    'destination_state_changed', 'dialect_unsupported', 'encoding_unsupported', 'excluded_by_buyer',
    'format_mismatch', 'grant_absent', 'handoff_complete', 'handoff_transaction', 'host_terminated', 'ineligible',
    'inventory_fit', 'jwks_unavailable', 'key_material_mismatch', 'key_purpose_invalid',
    'kid_authorization_ambiguous', 'kid_not_authorized', 'manual_refresh', 'measurement_unsupported',
    'mode_mismatch', 'namespace_mismatch', 'not_bound', 'not_found', 'not_on_package', 'not_supported',
    'not_supported_on_buy', 'not_supported_on_product', 'offering_unsupported', 'operation_unsupported', 'other',
    'out_of_stock', 'overridden', 'policy', 'preserved_for_downstream', 'preserved_unknown', 'price',
    'promotion_end', 'promotion_start', 'proof_invalidated', 'protocol_versions_changed', 'provider_limitation',
    'publisher_request', 'relationship_changed', 'relationship_ended', 'relationship_expiring',
    'reporting_subscription_changed', 'resolver_mismatch', 'revision_mismatch', 'sandbox_only',
    'selected_alternative', 'semantic_unsupported', 'session_timeout', 'setup_expired', 'setup_expiring',
    'time_window_expired', 'time_window_started', 'timing', 'unauthorized', 'unrecognized_terms', 'user_exit',
    'wrong_status',
  ],
  reason_code: [
    'account_closed', 'account_suspended', 'advertiser_request', 'alternatives_unavailable', 'batch_aborted',
    'buyer_requested', 'commercial_adjustment', 'commercially_declined', 'compliance_hold', 'consent_expired',
    'constraint_unsatisfiable', 'content_drift', 'content_rejected', 'credit_limit_reached', 'funds_depleted',
    'hold_unavailable', 'identity_authorization_expired', 'identity_authorization_revoked', 'invalid_traffic',
    'late_attribution', 'legal_erasure', 'manual_update', 'mapping_correction', 'other', 'payment_required',
    'pii_audit_failed', 'policy_review', 'policy_revocation', 'policy_violation', 'processing_failure',
    'property_depublished', 'retention_expired', 'review_failure', 'review_passed', 'seller_approved',
    'seller_archive', 'seller_closed', 'seller_rejected', 'seller_removed', 'seller_rereview', 'setup_required',
    'source_correction', 'source_deleted', 'source_offline', 'source_private', 'source_unavailable',
    'takedown_request', 'ttl_expired', 'uninterpreted', 'unsupported_dimension',
  ],
  reasons: [
    'action_required', 'capacity', 'excluded_by_buyer', 'offering_unsupported', 'overridden',
  ],
  removal_reason: [
    'cancellation', 'depublication', 'expired', 'policy_takedown', 'withdrawn',
  ],
  unavailable_reason: [
    'access_revoked', 'deleted', 'legal_erasure', 'other', 'purged',
  ],
  unknown_reason: [
    'not_evaluated', 'permission_denied', 'platform_unavailable',
  ],
});

const RENAMED = new Map<string, ReadonlySet<string>>(
  Object.entries(CODES_RENAMED_IN_4_0).map(([key, values]) => [key, new Set(values)]),
);
const RENAMED_UPPER: ReadonlySet<string> = new Set(
  Object.values(CODES_RENAMED_IN_4_0).flat().map(value => value.toUpperCase()),
);
const CODE_PROPERTY = /^(code|codes|reason|reasons|error)$|_(code|codes|reason|reasons)$/;

/**
 * Properties a request never carries a renamed code in. `code` is the error
 * code in an echoed or forced error (`INVALID_REQUEST`), which must not be
 * read as the lowercase Trusted Match code of the same letters.
 */
const NOT_READ_FROM_REQUESTS = new Set(['code']);

/** Whether a response served at `servedAdcpVersion` spells codes UPPER_SNAKE_CASE. */
export function servesUpperSnakeCodes(servedAdcpVersion: string | undefined): boolean {
  return !servesReleaseBefore(servedAdcpVersion ?? TRAINING_AGENT_CURRENT_ADCP_VERSION, 4, 0);
}

/**
 * Bags the agent passes through as the caller or a vendor wrote them: the
 * echoed `context` and `ext` extensions are never respelled.
 */
const OPAQUE = new Set(['context', 'ext']);

/** Keys that would reach an object's prototype if assigned; never respelled. */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

type Respell = (key: string, value: string) => string;

/** `value` with every listed code respelled, copying only what changes. */
function respellCodes<T>(value: T, respell: Respell): T {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      let out: unknown[] | undefined;
      node.forEach((item, index) => {
        const next = walk(item);
        if (next !== item) (out ??= [...node])[index] = next;
      });
      return out ?? node;
    }
    if (node === null || typeof node !== 'object') return node;
    // Rebuild a changed object from its entries (Object.fromEntries defines own
    // properties), so no property is ever assigned by a key the payload chose.
    let changed = false;
    const entries = Object.entries(node as Record<string, unknown>).map(([key, item]): [string, unknown] => {
      if (OPAQUE.has(key) || PROTOTYPE_KEYS.has(key)) return [key, item];
      let next: unknown;
      if (typeof item === 'string') next = respell(key, item);
      else if (Array.isArray(item) && item.some(entry => typeof entry === 'string')) {
        const spelled = item.map(entry => (typeof entry === 'string' ? respell(key, entry) : walk(entry)));
        next = spelled.every((entry, index) => entry === item[index]) ? item : spelled;
      } else next = walk(item);
      if (next !== item) changed = true;
      return [key, next];
    });
    return changed ? Object.fromEntries(entries) : node;
  };
  return walk(value) as T;
}

const toServed: Respell = (key, value) => (RENAMED.get(key)?.has(value) ? value.toUpperCase() : value);
// A request may carry a code under a property of its own, such as a
// controller's `params.reason`, so any renamed code under any code property
// is read the 3.x way.
const fromRequest: Respell = (key, value) =>
  (CODE_PROPERTY.test(key) && !NOT_READ_FROM_REQUESTS.has(key) && RENAMED_UPPER.has(value) ? value.toLowerCase() : value);

/** A response with its codes spelled for the served release. */
export function codesForServedRelease<T>(result: T, servedAdcpVersion: string | undefined): T {
  return servesUpperSnakeCodes(servedAdcpVersion) ? respellCodes(result, toServed) : result;
}

/**
 * `value` with its codes in the source schemas' (4.0) spelling, whatever
 * release it is served at: for checking an in-process value against them.
 */
export function codesInSourceSpelling<T>(value: T): T {
  return respellCodes(value, toServed);
}

/** Request arguments with any 4.0 code spelling read as the 3.x one. */
export function codesAsReceived<T>(args: T): T {
  return respellCodes(args, fromRequest);
}

const servedReleaseScope = new AsyncLocalStorage<string | undefined>();

/**
 * Run a request's handling with its served release in scope, so work it
 * triggers outside the response (account and creative webhooks) spells codes
 * the way the response does.
 */
export function runWithServedCodeRelease<T>(servedAdcpVersion: string | undefined, fn: () => T): T {
  return servedReleaseScope.run(servedAdcpVersion, fn);
}

/** The served release of the request in scope, if any. */
export function servedCodeReleaseInScope(): string | undefined {
  return servedReleaseScope.getStore();
}
