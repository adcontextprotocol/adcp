/**
 * Fields AdCP 4.0 renames: a suffix that names its type (#9122: `_at` a
 * timestamp, `_date` a calendar date; #8902: `_duration`, `_count`,
 * `_percentage`) and one name per concept (#8902).
 *
 * Handlers read and emit the 4.0 names. A response served at a 3.x release
 * carries that release's names, and a 3.x request's names are read as the
 * 4.0 ones. Each map runs from the 4.0 name to the 3.x name.
 */

import { TRAINING_AGENT_CANDIDATE_ADCP_VERSION } from './candidate-version.js';
import { servesReleaseBefore } from './types.js';
import { withContentDigest } from './creators.js';

/** list_creatives creative rows: 4.0 name → 3.x name. */
export const CREATIVE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  created_at: 'created_date',
  updated_at: 'updated_date',
});

/** list_creatives assignments.assigned_packages[] rows: 4.0 name → 3.x name. */
export const ASSIGNMENT_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  assigned_at: 'assigned_date',
});

/** update_rights, update_media_buy and control_media_buy: 4.0 name → 3.x name. */
export const UPDATE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  effective_at: 'implementation_date',
});

// ── Capabilities (#8902) ─────────────────────────────────────────

/** frequency-cap-impression-constraints.json, in capabilities and products. */
export const IMPRESSION_CONSTRAINT_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  min: 'minimum',
  max: 'maximum',
});

/** media_buy.reporting_delivery in capabilities (core/reporting-delivery-capabilities.json). */
export const REPORTING_DELIVERY_CAPABILITIES_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: { config_tasks: 'configuration_tasks' },
  nested: { offerings: { nested: { schedule: { fields: { delivery_sla_duration: 'delivery_sla' } } } } },
});

/** get_adcp_capabilities response. */
export const CAPABILITIES_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: { updated_at: 'last_updated' },
  nested: {
    adcp: { nested: { capability_changes: { fields: { updated_at: 'last_modified' } } } },
    media_buy: {
      nested: {
        audience_targeting: { fields: { min_audience_size: 'minimum_audience_size' } },
        aggregate_frequency_capping: {
          nested: { max_impressions_constraints: { fields: IMPRESSION_CONSTRAINT_FIELDS_RENAMED_IN_4_0 } },
        },
        reporting_delivery: REPORTING_DELIVERY_CAPABILITIES_FIELDS_RENAMED_IN_4_0,
      },
    },
  },
});

// ── Creative (#8902) ─────────────────────────────────────────────

const BUILD_CREATIVE_COUNTS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  item_count: 'items_total',
  leaf_count: 'leaves_total',
  condition_count: 'conditions_total',
});

/** build_creative variant response and its estimate. */
export const BUILD_CREATIVE_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: BUILD_CREATIVE_COUNTS_RENAMED_IN_4_0,
  nested: { estimate: { fields: BUILD_CREATIVE_COUNTS_RENAMED_IN_4_0 } },
});

/** An asset slot of a format (core/format.json assets[], repeatable groups included). */
const FORMAT_ASSET_FIELDS_RENAMED_IN_4_0: { nested: Record<string, RenamedFields> } = {
  nested: {
    requirements: { fields: { params_from_format_id: 'parameters_from_format_id', max_chars: 'max_length' } },
  },
};
FORMAT_ASSET_FIELDS_RENAMED_IN_4_0.nested.assets = FORMAT_ASSET_FIELDS_RENAMED_IN_4_0;
Object.freeze(FORMAT_ASSET_FIELDS_RENAMED_IN_4_0.nested);

/** A format in list_creative_formats (core/format.json). */
export const FORMAT_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: { accepts_params: 'accepts_parameters' },
  nested: {
    renders: { fields: { params_from_format_id: 'parameters_from_format_id' } },
    assets: FORMAT_ASSET_FIELDS_RENAMED_IN_4_0,
  },
});

/** A transformer's params[] entry in list_transformers (core/transformer-param.json). */
export const TRANSFORMER_PARAM_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  min: 'minimum',
  max: 'maximum',
  max_chars: 'max_length',
});

/** list_creatives query_summary. */
export const QUERY_SUMMARY_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  total_count: 'total_matching',
});

// ── Responses the SDK assembles (#8902) ──────────────────────────

const QUERY_SUMMARY_RESPONSE: RenamedFields = Object.freeze({
  nested: { query_summary: { fields: QUERY_SUMMARY_FIELDS_RENAMED_IN_4_0 } },
});
const TASK_PROGRESS_RESPONSE: RenamedFields = Object.freeze({
  nested: { progress: { fields: { step_count: 'total_steps' } } },
});

/**
 * Tool name → renamed fields in a response the SDK builds or amends with its
 * 3.3 names (its task registry's list_tasks and task status, its seeded
 * list_creatives merge). The tenant response enhancer serves them under the
 * served release's names.
 */
export const SDK_RESPONSE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, RenamedFields>> = Object.freeze({
  list_tasks: QUERY_SUMMARY_RESPONSE,
  tasks_list: QUERY_SUMMARY_RESPONSE,
  list_creatives: QUERY_SUMMARY_RESPONSE,
  get_task_status: TASK_PROGRESS_RESPONSE,
  tasks_get: TASK_PROGRESS_RESPONSE,
  // The inventory tenants build their creative catalogue at 3.3.
  list_creative_formats: { nested: { formats: FORMAT_FIELDS_RENAMED_IN_4_0 } },
});

// ── Media buy (#8902) ────────────────────────────────────────────

/** sla-window.json, escalation-sla.json and creative-review-sla.json. */
export const SLA_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  max_response_duration: 'response_max',
  max_completion_duration: 'completion_max',
});

/** An SLA window's durations under the names its sender used. */
export type SlaWindow = Partial<Record<'max_response_duration' | 'max_completion_duration' | 'response_max' | 'completion_max', string>>;

/**
 * The duration strings of a seeded SLA window (a product's allowed action or
 * a change term's processing_sla). The agent does not author these windows:
 * it keeps the names the seed used, so a buy echoes them the way its seller
 * declared them, under either release's names.
 */
export function slaWindow(sla: Readonly<Record<string, unknown>>): SlaWindow {
  const out: SlaWindow = {};
  for (const name of [...Object.keys(SLA_FIELDS_RENAMED_IN_4_0), ...Object.values(SLA_FIELDS_RENAMED_IN_4_0)] as Array<keyof SlaWindow>) {
    if (typeof sla[name] === 'string') out[name] = sla[name] as string;
  }
  return out;
}

/** media-buy/change-term-constraints.json. */
export const CHANGE_TERM_CONSTRAINT_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  max_delta_percentage: 'max_delta_percent',
  min_notice: 'minimum_notice',
});

const FREQUENCY_CAP_CONSTRAINTS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: { max_impressions_constraints: { fields: IMPRESSION_CONSTRAINT_FIELDS_RENAMED_IN_4_0 } },
});

/** A pricing option (pricing-options/*.json, core/canonical-pricing-option.json): products, proposal terms, buy_products. */
export const PRICING_OPTION_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: { params: 'parameters' },
});

/** core/delivery-forecast.json and core/canonical-delivery-forecast.json. */
export const FORECAST_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: { expires_at: 'valid_until' },
});

/** core/measurement-terms.json, on products and packages. */
export const MEASUREMENT_TERMS_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: { billing_measurement: { fields: { max_variance_percentage: 'max_variance_percent' } } },
});

/** core/audience-evidence-requirements.json on packages. */
export const AUDIENCE_EVIDENCE_REQUIREMENTS_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: { min_confidence: 'minimum_confidence', max_age: 'maximum_age' },
});

/** A product in get_products and list_products (core/product.json, core/canonical-product.json). */
export const PRODUCT_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: {
    pricing_options: PRICING_OPTION_FIELDS_RENAMED_IN_4_0,
    measurement_terms: MEASUREMENT_TERMS_FIELDS_RENAMED_IN_4_0,
    forecast: FORECAST_FIELDS_RENAMED_IN_4_0,
    audience_evidence: { fields: { updated_at: 'last_updated' }, after: withContentDigest },
    installments: { fields: { expires_at: 'valid_until' } },
    overlay_support: { nested: { frequency_cap_support: FREQUENCY_CAP_CONSTRAINTS_RENAMED_IN_4_0 } },
    media_buy_support: { nested: { frequency_cap_constraints: FREQUENCY_CAP_CONSTRAINTS_RENAMED_IN_4_0 } },
  },
});

/** sync_audiences response. */
export const SYNC_AUDIENCES_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: { audiences: { fields: { min_size: 'minimum_size' } } },
});

// ── Signals (#8902) ──────────────────────────────────────────────

/** get_signals response: percent_of_media pricing (core/signal-pricing.json). */
export const GET_SIGNALS_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: { signals: { nested: { pricing_options: { fields: { percentage: 'percent' } } } } },
});

// ── Property lists and content standards (#8902) ─────────────────

/** validate_property_delivery response. */
export const PROPERTY_DELIVERY_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: { summary: { fields: { record_count: 'total_records', impression_count: 'total_impressions' } } },
});

/** validate_content_delivery response. */
export const CONTENT_DELIVERY_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: { summary: { fields: { record_count: 'total_records' } } },
});

/** property_list_changed webhook change_summary. */
export const PROPERTY_LIST_CHANGE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  property_count: 'total_properties',
});

// ── Campaign governance (#8902) ──────────────────────────────────

/** get_plan_audit_logs response. */
export const PLAN_AUDIT_LOG_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: {
    plans: {
      nested: {
        budget: { fields: { utilization_percentage: 'utilization_pct' } },
        channel_allocation: { each: { fields: { percentage: 'pct' } } },
        summary: { fields: { check_count: 'checks_performed' } },
      },
    },
  },
});

/** sync_plans request. */
export const SYNC_PLANS_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: {
    plans: {
      nested: {
        budget: {
          fields: { per_seller_max_percentage: 'per_seller_max_pct' },
          nested: { allocations: { each: { fields: { max_percentage: 'max_pct' } } } },
        },
        channels: {
          nested: { mix_targets: { each: { fields: { min_percentage: 'min_pct', max_percentage: 'max_pct' } } } },
        },
      },
    },
  },
});

// ── Reporting and principal (#8902) ──────────────────────────────

/** reporting-schedule.json and reporting-schedule-offering.json. */
export const REPORTING_SCHEDULE_FIELDS_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({
  delivery_sla_duration: 'delivery_sla',
});

/** reporting-delivery-config.json: sync_accounts reporting_delivery_configs[]. */
export const REPORTING_DELIVERY_CONFIG_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: { schedule: { fields: REPORTING_SCHEDULE_FIELDS_RENAMED_IN_4_0 } },
});

/** reporting-delivery-config-state.json: account reporting_delivery_configs[]. */
export const REPORTING_DELIVERY_CONFIG_STATE_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: { config: 'configuration' },
  nested: { config: REPORTING_DELIVERY_CONFIG_FIELDS_RENAMED_IN_4_0 },
});

/** get_reporting_status response: each owed period carries its schedule. */
export const REPORTING_STATUS_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: { periods: { nested: { schedule: { fields: REPORTING_SCHEDULE_FIELDS_RENAMED_IN_4_0 } } } },
});

const CONFIG_FIELD_RENAMED_IN_4_0: Readonly<Record<string, string>> = Object.freeze({ config: 'configuration' });

/** principal-state.json: destination and subscription readbacks. */
const PRINCIPAL_STATE_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: {
    reporting_destinations: { fields: CONFIG_FIELD_RENAMED_IN_4_0 },
    reporting_subscriptions: {
      fields: CONFIG_FIELD_RENAMED_IN_4_0,
      nested: { prior_versions: { fields: CONFIG_FIELD_RENAMED_IN_4_0 } },
    },
  },
});

/** get_principal and sync_principal responses. */
export const PRINCIPAL_RESPONSE_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  nested: {
    result: {
      fields: { config_version: 'configuration_version', config: 'configuration' },
      nested: {
        config: PRINCIPAL_STATE_FIELDS_RENAMED_IN_4_0,
        reporting_subscription_page: { nested: { prior_versions: { fields: CONFIG_FIELD_RENAMED_IN_4_0 } } },
      },
    },
  },
});

/** sync_principal request. */
export const SYNC_PRINCIPAL_REQUEST_FIELDS_RENAMED_IN_4_0: RenamedFields = Object.freeze({
  fields: { expected_config_version: 'expected_configuration_version', config: 'configuration' },
});

/**
 * Whether a response carries the 3.x names. A local storyboard candidate
 * serves the generated source bundle, so it carries the source (4.0) names
 * whatever its wire label (`3.99-beta.1` included).
 */
export function servesNamesBefore4_0(servedVersion: string | undefined): boolean {
  if (servedVersion !== undefined && servedVersion === TRAINING_AGENT_CANDIDATE_ADCP_VERSION) return false;
  return servesReleaseBefore(servedVersion, 4, 0);
}

/**
 * Copies a payload member. A key that reaches the prototype (`__proto__`,
 * `constructor`, `prototype`) is not an AdCP field, so it is not copied.
 */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
  target[key] = value;
}

/** `record` with each 4.0 key in `renames` spelled the 3.x way. */
export function renameKeys<T extends Record<string, unknown>>(record: T, renames: Readonly<Record<string, string>>): T {
  if (!Object.keys(renames).some(key => Object.hasOwn(record, key))) return record;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) setOwn(out, Object.hasOwn(renames, key) ? renames[key] : key, value);
  return out as T;
}

/** A 3.x request's field name, read as its 4.0 name. */
export function fieldNameIn4_0(name: string, renames: Readonly<Record<string, string>>): string {
  for (const [current, previous] of Object.entries(renames)) if (previous === name) return current;
  return name;
}

/**
 * Where renamed fields sit in a payload. `fields` maps this object's own keys
 * (4.0 name → 3.x name), `nested` descends into a member by its 4.0 name (an
 * object, or each object of an array), and `each` descends into every value
 * of a map.
 */
export interface RenamedFields {
  readonly fields?: Readonly<Record<string, string>>;
  readonly nested?: Readonly<Record<string, RenamedFields>>;
  readonly each?: RenamedFields;
  /** Rebuilds a renamed object, such as a content digest over its own names. */
  readonly after?: (record: Record<string, unknown>) => Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invert(renames: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(renames).map(([current, previous]) => [previous, current]));
}

function renameIn(value: unknown, shape: RenamedFields, toPrevious: boolean): unknown {
  if (Array.isArray(value)) {
    const items = value.map(item => renameIn(item, shape, toPrevious));
    return items.every((item, index) => item === value[index]) ? value : items;
  }
  if (!isPlainRecord(value)) return value;
  // A 3.x payload is renamed to 4.0 names before descending, and a 4.0
  // payload descends before taking its 3.x names, so `nested` always names
  // members the 4.0 way.
  let record = toPrevious || !shape.fields ? value : keysIn4_0(value, shape.fields);
  let changed = record !== value;
  const descend = (key: string, inner: RenamedFields) => {
    if (!(key in record)) return;
    const next = renameIn(record[key], inner, toPrevious);
    if (next === record[key]) return;
    if (!changed) record = { ...record };
    changed = true;
    record[key] = next;
  };
  for (const [key, inner] of Object.entries(shape.nested ?? {})) descend(key, inner);
  if (shape.each) for (const key of Object.keys(record)) descend(key, shape.each);
  const out = toPrevious && shape.fields ? renameKeys(record, shape.fields) : record;
  return shape.after && out !== value ? shape.after(out) : out;
}

/** `value` with every field `shape` names spelled the 3.x way. */
export function namesBefore4_0<T>(value: T, shape: RenamedFields): T {
  return renameIn(value, shape, true) as T;
}

/** A 3.x payload read with the 4.0 names; a 4.0 payload is returned as is. */
export function namesIn4_0<T>(value: T, shape: RenamedFields): T {
  return renameIn(value, shape, false) as T;
}

/** `record` with each 3.x key in `renames` spelled the 4.0 way; a 4.0 key already present wins. */
export function keysIn4_0<T extends Record<string, unknown>>(record: T, renames: Readonly<Record<string, string>>): T {
  const previousNames = invert(renames);
  if (!Object.keys(previousNames).some(key => Object.hasOwn(record, key))) return record;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (!Object.hasOwn(previousNames, key)) setOwn(out, key, value);
    else if (!Object.hasOwn(record, previousNames[key])) setOwn(out, previousNames[key], value);
  }
  return out as T;
}

/** Shapes a response for the served release: 3.x names before 4.0. */
export function namesForServedRelease<T>(value: T, shape: RenamedFields, servedVersion: string | undefined): T {
  return servesNamesBefore4_0(servedVersion) ? namesBefore4_0(value, shape) : value;
}

/**
 * Shapes a payload assembled from sources that may use either release's
 * names (the SDK's 3.x capability types, the 3.x-typed product catalog,
 * seeded products) to the served release's names.
 */
export function namesAtServedRelease<T>(value: T, shape: RenamedFields, servedVersion: string | undefined): T {
  return servesNamesBefore4_0(servedVersion) ? namesBefore4_0(value, shape) : namesIn4_0(value, shape);
}
