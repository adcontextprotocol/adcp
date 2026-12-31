#!/usr/bin/env node

'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const AjvDraft07 = require('ajv');
const Ajv2020 = require('ajv/dist/2020');
const addFormats = require('ajv-formats');
const yaml = require('js-yaml');
const semver = require('semver');
const { addNamedScalarSchemas } = require('./helpers/named-scalar-schemas.cjs');
const { reportingSummaryCases } = require('./helpers/reporting-summary-cases.cjs');
const {
  normalizeStoryboardSampleRequests,
} = require('../scripts/lint-storyboard-sample-request-schema.cjs');
const {
  MCP_ROLE_PROFILE_TOOLS,
  mcpRoleProfileTools,
  mcpRoleProfileCompatibilityScope,
  MCP_ROLE_PROFILE_TASK_RESULT_OVERRIDES,
  buildTaskResultResolution,
  validateManifestToolRelationships,
} = require('../scripts/build-schemas.cjs');
const {
  JSON_SCHEMA_2020_12,
  MAX_SCHEMA_BYTES,
  MAX_SCHEMA_DEPTH,
  MAX_SCHEMA_OBJECTS,
  MCP_PROTOCOL_VERSION,
  assertLocalRefsResolve,
  buildRuntimeToolsList,
  collectExternalRefs,
  compactDraft07Schema,
  followComposedRoot,
  inlineMarkedModelContextDefinitions,
  measureSchema,
  projectDraft07Node,
  projectMcpDiscoveryInputSchema,
  projectSourceSchema,
  pruneUnusedRootDefinitions,
  selectRuntimeToolNames,
  stripPresentationAnnotations,
  stripModelContextAnnotations,
} = require('../scripts/mcp-schema-projection.cjs');

const REPO_ROOT = path.resolve(__dirname, '..');
const SOURCE_DIR = path.join(REPO_ROOT, 'static', 'schemas', 'source');
const STORYBOARD_DIR = path.join(REPO_ROOT, 'static', 'compliance', 'source');
const LATEST_DIR = path.join(REPO_ROOT, 'dist', 'schemas', 'latest');
const PROJECTION_DIR = path.join(LATEST_DIR, 'mcp', MCP_PROTOCOL_VERSION);
const PRODUCTION_PROFILE_DIR = path.join(PROJECTION_DIR, 'profiles', 'production');
// A named rejection (`not: { required: [...] }`) forbids a legacy key without
// exposing it, and its schema description may name the key it rejects. Drops
// every `not` keyword and description string so a legacy-graph scan sees only
// what a schema accepts, whatever the rejection's shape or serialization.
function withoutNamedRejections(node, parentKey) {
  if (Array.isArray(node)) return node.map((item) => withoutNamedRejections(item, parentKey));
  if (!node || typeof node !== 'object') return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => parentKey === 'properties' || !(key === 'not' || (key === 'description' && typeof value === 'string')))
      .map(([key, value]) => [key, withoutNamedRejections(value, key)]),
  );
}
// The generated profiles describe the active surface of the package's release
// line. Before the line's GA (x.y.0-rc.N) that is the x.y.0 surface the tool
// manifest declares via added_in; once the line has a stable release it is the
// released package version itself (3.2 GA ships as 3.2.1 because 3.2.0 is
// permanently withdrawn; see RELEASING.md).
const PACKAGE_VERSION = require('../package.json').version;
const ACTIVE_SURFACE_VERSION = semver.prerelease(PACKAGE_VERSION)
  ? `${semver.major(PACKAGE_VERSION)}.${semver.minor(PACKAGE_VERSION)}.0`
  : PACKAGE_VERSION;
// Macro occurrence contracts and representation-set resolution add shared,
// structurally enforced graphs to media-buy tasks. The 3.2 tracker contract
// adds one seller-bound destination contract to build_creative; keep that
// measured increase isolated to the creative profile with a tight
// prompt-view bound. targeting_overlay.collection_selection (the committed
// collection-selection echo contract) adds one shared inventory-selection
// graph (~0.7 KiB per targeting-bearing request schema) to media-buy tasks;
// concurrent schema slimming absorbed it, so the 400 KiB media-buy ceiling
// held at ~394 KiB. Reporting Core adds two compact operational inputs to the
// same profile. Product-scoped daypart timezone modes and exact IANA support
// add two shared definitions. Reliable Reporting adjustment receipts add one
// more shared input definition, holding the prompt view within 412 KiB.
// Bounded delivery-breakdown pagination adds one small per-dimension cursor
// input to get_media_buy_delivery (device_type, device_platform, audience,
// placement). Core consumer-status sync adds one compact mutating input; keep
// the resulting prompt view within 417 KiB. Geographic coverage offer filters
// reuse the targeting proximity value schema; the remaining shapes bring the
// measured media-buy context to 417.25 KiB. Request-only targeting and product
// purchase inputs add explicit nullable command wrappers while retaining strict
// response definitions, bringing the prompt view to ~429 KiB and bounded here
// at 440 KiB. The viewable_rate optimization goal adds viewability standard and
// vendor fields plus one conditional to the canonical goal carried by
// control_media_buy and buy_products (~1.3 KiB each), bounded at 442 KiB.
// outcome_target.cost_per adds amount/currency/strength in two schemas of its
// own (core/outcome-target-cost-per.json and
// enums/outcome-target-cost-strength.json) that keep generated SDK type names
// from colliding with BiddingPolicy's CostPer and Strength. It is embedded in
// list_products, request_proposals, and refine_proposals (~0.5 KiB each),
// measured at 452,953 bytes (442.3 KiB) and bounded at 443 KiB. The
// outcome_target vendor_metric goal branch (vendor BrandKey plus metric_id,
// ~0.3 KiB) reaches the same three tasks, bounded at 444 KiB. Experimental
// minute-resolution dayparts add the start_time/end_time pair, its one-of-two
// exclusion, and the time_granularity requirement to the shared daypart
// graph carried by every targeting-bearing task (+2,087 bytes measured,
// 443.3 → 445.4 KiB), bounded at 446 KiB. The experimental extend_hold action
// adds one action enum value and one revise-field-forbidding refinement arm to
// refine_proposals (+501 bytes measured on top of hold_policy, 445.7 → 446.2
// KiB), bounded at 447 KiB. Assignment-scoped trackers add a shared event/URL
// row and assignment arrays to create/update/sync (+766 bytes measured against
// main, 457,150 → 457,916 bytes / 447.2 KiB), bounded at 448 KiB.
// Experimental list_collections (#8183) adds one compact read to the
// media-buy role profile (3,159 bytes of model-context input), and the
// collection card event types widen the notification enums on sync_accounts
// and sync_principal (458,185 → 461,599 bytes / 450.8 KiB measured against
// main), bounded at 451 KiB. Experimental collection_lists /
// collection_lists_exclude targeting (#7834) adds ~0.5 KiB to the targeting
// input reached by create/update_media_buy (461,599 → 462,288 bytes measured
// on top of main), bounded at 452 KiB.
// The 3.3.0-beta.0 merge window then landed several small additions to the same
// create/update/get inputs (multi-qualifier totals wording, rights channel
// restrictions, hold and lineage fields): main measured 462,963 bytes at
// 2b9df1bae, past the 452 KiB bound. Media-buy lineage (#8038) adds 763 bytes
// on top of that (462,963 -> 463,726 bytes / 452.9 KiB measured against main),
// bounded at 454 KiB to leave about 1 KiB for the x-added-in sweep (#8077).
// At 3.3.0-beta.0 the package enters the 3.3 line and `list_proposals` (#8103)
// joins the media-buy catalog (466,530 bytes / 455.6 KiB measured with the
// version bumped), bounded at 462 KiB for the beta.1 window.
// Core gender adds its shared predicate and support rules; the merged inputs
// measure 468,555 bytes / 457.57 KiB, within the existing 462 KiB ceiling.
// Product service commitments (#8408) add report/poll request shapes. The
// media-buy context measures 473,582 bytes / 462.48 KiB; bound it at 463 KiB.
// 3.3.0-beta.1 window: the queued account, pricing, seller-terms and creative
// PRs each add a few hundred bytes to a few KiB (measured 465-467 KiB each on
// top of main). Bound at 476 KiB once for the window; resume per-PR bounding
// after the beta.1 cut. Naming five repeated scalar subschemas (#8525) makes
// each a shared definition, which brings the media-buy context to 496,720
// bytes / 485.08 KiB. Naming the further repeated scalar concepts brings it to
// 529,573 bytes / 517.16 KiB, and repeated enums to 533,507 bytes / 521.00 KiB.
// Naming every remaining repeat, including repeats inside one document, brings
// it to 551,679 bytes / 538.75 KiB. Pointing every site at one definition
// brings it to 561,291 bytes / 548.14 KiB; bound it at 549 KiB.
// Named rejections (DR-0036) are validation, so the model-context view omits
// them with the bounds; the budget is unchanged.
// Replacing repeated inline object copies with shared core definitions adds 31
// definitions to the media-buy inputs, each with its own title and description:
// 558,798 → 567,927 bytes (545.70 → 554.62 KiB measured); bound it at 555 KiB.
// Merged with main's single-value deprecations (#9123) and
// PROPOSAL_TERMS_CHANGED (#9171), the media-buy inputs measure 571,034 bytes
// (557.65 KiB); bound it at 558 KiB. One definition per money, range,
// distance, and postal address field brings them to 572,722 bytes
// (559.30 KiB); bound it at 560 KiB.
// One definition per collection, list, and installment ID: 573,888 bytes
// (560.44 KiB); bound it at 561 KiB.
// One definition per account and agent field: 575,653 bytes (562.16 KiB);
// bound it at 563 KiB.
// One definition per brand field: 581,252 bytes (567.63 KiB); bound it at
// 568 KiB.
// One definition per creative field: 582,597 bytes (568.94 KiB); bound it at
// 569 KiB.
// One definition per DOOH, placement, and pixel length field: 584,844 bytes
// (571.14 KiB); bound it at 572 KiB.
// One definition per signal and audience field: 587,018 bytes (573.26 KiB);
// bound it at 574 KiB.
// One definition per targeting and optimization field: 592,672 bytes (578.78
// KiB); bound it at 579 KiB.
// One definition per delivery and reporting field: 593,713 bytes (579.80
// KiB); bound it at 580 KiB.
// One definition per media buy field: 594,581 bytes (580.65 KiB); bound it
// at 581 KiB.
// One definition per pricing option field: 595,239 bytes (581.29 KiB); bound
// it at 582 KiB.
// Stating the bounds with no published text: 597,524 bytes (583.52 KiB);
// bound it at 584 KiB.
// Referencing whole documents instead of another document's internals lets
// buy_products reach the product purchase field documents without the rest of
// media-buy/product-purchase.json: 597,524 → 596,494 bytes (582.51 KiB); the
// bound stays. Merged with the 4.0 line (main's #8512 size caps): 599,368
// bytes (585.32 KiB), within #9202's 587 KiB. Merged with #9220 after main's
// 5f4f195655, with each targeting include/exclude pair sharing one document:
// 599,384 bytes (585.34 KiB); bound it at 586 KiB. Merged with #9220 after
// main's 145de80ba4 (brand_kit_override.fonts, #9621; Dutch postal systems,
// #9592): 622,350 bytes (607.76 KiB); bound it at 608 KiB. Merged with #9220
// after main's 8dbbcecadc (main's additions net of its 4.0 removals, #9463,
// which take main's context from 499,254 to 499,625 bytes;
// core/hex-color-list.json): 622,626 bytes (608.03 KiB); bound it at 609 KiB.
const MODEL_CONTEXT_BUDGET_KIB = {
  'media-buy': 609,
  // The further repeated scalar concepts of #8525 bring it to 434,267 bytes /
  // 424.09 KiB, repeated enums to 436,047 bytes / 425.83 KiB, and every remaining
  // repeat to 446,778 bytes / 436.31 KiB, and pointing every site at one
  // definition to 453,051 bytes / 442.43 KiB. One definition per brand field
  // brings it to 459,046 bytes / 448.29 KiB, and one definition per creative
  // field to 460,899 bytes / 450.10 KiB, and one definition per DOOH,
  // placement, and pixel length field to 465,311 bytes / 454.41 KiB.
  // One definition per media buy field: 466,273 bytes / 455.34 KiB.
  // One definition per content standards field: 467,742 bytes / 456.78 KiB.
  // Stating the bounds with no published text: 469,944 bytes / 458.93 KiB.
  // Giving each cross-document reference target a document of its own
  // factors those documents into $defs entries, with the same content once
  // refs are expanded: 469,944 → 472,637 bytes (458.93 → 461.56 KiB); bound
  // it at 462 KiB. Merged with the 4.0 line (main's #8512 size caps):
  // 474,301 bytes (463.18 KiB); bound it at 464 KiB. Merged with #9220 after
  // main's 37ea17da72 (#9122) and 5f4f195655, with each targeting
  // include/exclude pair sharing one document: 479,310 bytes (468.08 KiB);
  // bound it at 469 KiB. Merged with #9220 after main's 145de80ba4
  // (brand_kit_override.fonts, #9621): 502,158 bytes (490.39 KiB); bound it
  // at 491 KiB.
  creative: 491,
};
// Keep parity compilation materially tighter than the 4 MiB protocol schema
// bound while allowing example-bearing schemas to carry the complete Product
// targeting contract. The test below still compiles both dialects and executes
// every collected storyboard fixture. The viewable_rate optimization goal and
// supported_viewability_standards capability add ~1.8 KB to the
// comply_test_controller request, which already sat at 1_249_930 bytes.
// Experimental Product.execution_requirements (#7763) reaches it through the
// seeded Product and brings it to ~1_260_400 bytes. DOOH placement location and
// inventory summary fields (#7416) bring it to ~1_267_800 bytes; the headroom
// covers the additive 3.3 Product fields still in review. The 3.3 broadcast
// TV, daypart and execution-readiness additions bring it to ~1_282_300 bytes.
// rewriteEmbeddedResourceRefs (#8041) rewrites rootId#/$defs/key cross-def refs
// to embedded-resource canonical $id URIs, saving ~69 KB and bringing the
// comply_test_controller request to ~1_220_495 bytes (measured from built artifact
// with discoveryInput=true; before: 1_289_097 bytes). The response collections
// array (#8137) reaches the controller through the task-completion get_products
// response, not the seeded Product, and adds the core/collection.json closure
// once (1_247_414 bytes measured), still within the limit. Follower counts on
// collection distribution entries (#8098) add the core/audience-size.json
// closure to that collection copy (1_251_212 bytes measured), bounded at
// 1_255_000. Experimental hold_policy (#7661) reaches it through the seeded
// Product and the committed proposal (1_259_242 bytes measured), bounded at
// 1_265_000. Experimental hold ranking (#8086) adds hold_policy.rankable and
// the committed proposal's hold_rank (1_264_154 → 1_266_010 bytes measured
// against main), bounded at 1_268_000. The experimental collection card
// webhook types (#8183) reach it through the account notification-config
// enum, its enumDescriptions and examples, and the longer collection-selector
// and response-collection descriptions (1_266_010 → 1_270_050 bytes measured
// against main), bounded at 1_272_000. Explicit creative acceptance constraints
// and verifier guidance add 5,486 bytes (1_270_981 -> 1_276_467 measured),
// bounded at 1_280_000 to retain compilation of every storyboard fixture.
// The experimental proposal.created notification type in the account
// notification-config enums and the simulate_later_proposal scenario reach it
// (1_281_908 bytes measured), within the beta.0 merge-window bound below.
// Pre-beta.0 headroom: about 20 approved 3.3 PRs (consent rounds 1 and 2,
// WG Session B items) each add a few KB through the seeded Product, proposal
// and capability closures, and would otherwise conflict on this one line.
// Bounded at 1_300_000 for the 3.3.0-beta.0 merge window (measured in-flight
// peaks 1_280_490 to 1_283_645). Resume measured per-PR bounding after the cut.
// collection_lists / collection_lists_exclude (#7834) measured +1,756 bytes
// (1_280_033 → 1_281_789 against its base); fits the merge-window bound.
// Core gender's predicate, capability, and complete readback closure reaches
// the seeded Product. The merged controller input measures 1_309_147 bytes;
// bound it at 1_310_000 so every storyboard fixture still compiles.
// Product service commitments (#8408) reach the seeded Product and seller
// capabilities. After shortening repeated SLA prose, the controller measures
// 1_313_240 bytes; bound compilation at 1_315_000. Every fixture still compiles;
// the independent 4 MiB schema and 22 MiB projection budgets are unchanged.
// performance_standard.metric_id (#8394) reaches the controller through the
// seeded Product's canonical performance standards; the controller measures
// 1_315_463 bytes, bound at 1_316_000.
// Creative approval startup policy (#8479) adds the package gate, capability
// and scoped control action to the controller closure. After condensing shared
// field prose, it measures 1_318_217 bytes; bound it at 1_320_000. The 4 MiB
// schema and 22 MiB projection caps and all fixture parity checks remain.
// 3.3.0-beta.1 window: set the bound once for the decided beta.1 queue
// instead of per PR. Queued work measured on top of 1_318_217: price
// adjustments (#7955) 1_326_489, provider-initiated signals (#8044) 1_324_027,
// signal pricing groups (#8058) 1_321_133, capabilities bounds (#8505) about
// +2.2 KB, plus the account and creative PRs. Bound at 1_375_000 for the
// window; resume per-PR bounding after the beta.1 cut, and track shrinking
// the controller closure separately.
// 3.3.0-beta.4: the reset_state scenario and the set_account_timezone result
// (#8717) reach the controller on top of the beta.4 coverage fixes (#8718,
// trimmed to 1_374_852); the controller measures 1_375_833 bytes, bound at
// 1_376_000.
// Experimental match keys (#8375) reach the seeded Product through
// Product.identity.match_keys: 1_375_833 → 1_383_804 bytes. Bound at 1_384_000.
// image_carousel `card_image_sizes` (#8911) reaches the seeded Product's
// format_options: 1_384_855 bytes. Bound at 1_385_000.
// Opening the 3.3 schemas and naming the fields closure used to reject (DR-0036)
// adds 395 bytes to the comply-test-controller-request closure
// (account-identity-change 30, attestation-reference 72, audience-source 113,
// collection 40, inventory-list-application 68, placement-selection 38,
// product-allowed-action 34): 1_383_804 → 1_384_081 bytes. Bound at 1_385_000.
// The later named rejections and their descriptions measure 1_385_027 bytes;
// bound at 1_386_000.
// With both on main (#8911 and the named rejections), the controller measures
// 1_386_397 bytes; bound at 1_387_000.
// #8501 entries 11-12 restore sla-window to its 3.2.8 text and give the
// creative review SLA its own clock, durations and calendar constraints in
// place of a $ref; the controller measures 1_387_457 bytes, bound at 1_388_000.
// The no-buyer-secrets rule and the https_put transport text (#8149) reach the
// controller through reporting-write-destination.json and
// reporting-delivery-method.json; after the #8501 withdrawals the controller
// measures 1_330_813 bytes, within the bound.
// Reserved-word enum replacements (#8791) add a replacement value and its
// deprecation metadata to enums in the controller closure; merged with the
// above they stay within 1_388_000.
// Naming five repeated scalar subschemas (#8525) brings the
// controller to 1_378_383 bytes, and the further repeated
// scalar concepts to 1_401_918, repeated enums to 1_412_332, and every remaining
// repeat to 1_442_008, pointing every site at one definition to 1_452_778,
// and building the incomplete scope from the product incomplete scope to
// 1_453_708, all measured before match keys. With match keys on top, the
// controller measures 1_461_855 bytes; bound it at 1_462_000.
// Merged with main's withdrawals and the reserved-word enum replacements, the
// controller measures 1_424_038 bytes; bound it at 1_425_000.
// Naming the two legacy webhook authentication objects (#8907) puts them in
// the controller closure as shared definitions: 1_425_903 bytes, bound at
// 1_426_000. The 4.0 length annotations on the named URL and ID schemas
// (#8899, #8900) bring it to 1_426_550 bytes; bound at 1_427_000.
// Defaulting every tagged-union tag to its const brings it to 1_430_635 bytes.
// Replacing repeated inline object copies with shared definitions puts their
// titles and descriptions in the controller closure: 1_452_389 bytes measured;
// bound at 1_453_000.
// Merged with main's reporting dimension systems (#9049), single-value
// deprecations (#9123), and PROPOSAL_TERMS_CHANGED (#9171), the controller
// measures 1_456_358 bytes; bound at 1_457_000. One definition per money,
// range, distance, and postal address field: 1_458_268 bytes; bound at
// 1_459_000.
// One definition per collection, list, and installment ID: 1_459_470 bytes;
// bound at 1_460_000.
// One definition per account and agent field: 1_460_408 bytes; bound at
// 1_461_000.
// One definition per brand field: 1_461_636 bytes; bound at 1_462_000.
// One definition per creative field: 1_463_396 bytes; bound at 1_464_000.
// One definition per DOOH, placement, and pixel length field: 1_465_331
// bytes; bound at 1_466_000.
// One definition per signal and audience field: 1_473_193 bytes; bound at
// 1_474_000.
// One definition per targeting and optimization field: 1_478_286 bytes;
// bound at 1_479_000.
// One definition per delivery and reporting field: 1_480_723 bytes; bound at
// 1_481_000.
// One definition per media buy field: 1_482_889 bytes; bound at 1_483_000.
// One definition per pricing option field: 1_486_628 bytes; bound at 1_487_000.
// One definition per task and error field: 1_487_288 bytes; bound at 1_488_000.
// Giving three shared definitions their own documents: 1_488_278 bytes; bound
// at 1_489_000.
// One definition per failed task response: 1_488_814 bytes. One definition per
// submitted and working body: 1_489_519 bytes; bound at 1_490_000.
// Merged with the 4.0 line (main's #8512 size caps): 1_493_816 bytes; bound at
// 1_494_000. With #8536's reporting profile version document: 1_494_199
// bytes; bound at 1_495_000. Main's empty-first-snapshot webhook rules bring
// it to 1_495_957 bytes; bound at 1_496_000. Merged with #9202, whose
// projections no longer carry the lint annotations x-entity and x-concept,
// after main's 5f4f195655: 1_493_792 bytes; bound at 1_494_000. On #9193,
// with each targeting include/exclude pair sharing one document: 1_422_145
// bytes; bound at 1_423_000. Merged with #9220 after main's 145de80ba4
// (Dutch postal systems, #9592; the read-only macro_resolution_capabilities
// text, #9619; brand_kit_override.fonts, #9621): 1_428_827 bytes; bound at
// 1_429_000. Merged with #9220 after main's 8dbbcecadc (main's additions net
// of its 4.0 removals, #9463; #8536's 15-significant-digit rule on
// core/money.json's amount; core/hex-color-list.json): 1_434_907 bytes; bound
// at 1_435_000. Writing each shared rejection list once in its own document
// (the placement private-field and product action review exclusions reach this
// schema, each with its $id, title, and description) adds 1_380 bytes. Merged
// with #9193 after main's ccaa8aa6ef: 1_429_120 bytes before, 1_430_500
// after; the bound stays at 1_435_000.
// Merged with #9193 after main's 7e47cd7c19 (the reporting feed filter and
// webhook routing fields, #9624, and main's other additions), it measures
// 1_439_394 bytes; bound at 1_440_000.
const PARITY_COMPILE_LIMIT = 1_440_000;

function readJson(filename) {
  return JSON.parse(fs.readFileSync(filename, 'utf8'));
}

test('manifest tool relationships reject unknown, self-referential, and cyclic adapters', () => {
  const legacy = { name: 'legacy_tool', deprecated_in: '3.2.0' };
  const current = {
    name: 'current_tool',
    legacy_fallback: { tool: 'legacy_tool', mode: 'orchestrated' },
  };
  assert.doesNotThrow(() => validateManifestToolRelationships([legacy, current]));
  assert.throws(
    () => validateManifestToolRelationships([legacy, { ...current, legacy_fallback: { tool: 'missing_tool', mode: 'direct' } }]),
    /unknown tool/
  );
  assert.throws(
    () => validateManifestToolRelationships([{ ...legacy, legacy_fallback: { tool: 'legacy_tool', mode: 'direct' } }]),
    /itself/
  );
  assert.throws(
    () => validateManifestToolRelationships([
      { name: 'legacy_a', deprecated_in: '3.2.0', legacy_fallback: { tool: 'legacy_b', mode: 'direct' } },
      { name: 'legacy_b', deprecated_in: '3.2.0', legacy_fallback: { tool: 'legacy_a', mode: 'direct' } },
    ]),
    /cycle/
  );
});

test('task result overrides cannot replace a manifest tool response schema', () => {
  assert.throws(
    () => buildTaskResultResolution(SOURCE_DIR, { media_buy_delivery: { response_schema: 'wrong.json' } }),
    /also names a manifest tool/
  );
});

function createValidator(AjvClass) {
  const ajv = new AjvClass({
    addUsedSchema: false,
    allErrors: true,
    allowUnionTypes: true,
    discriminator: true,
    strict: false,
  });
  addFormats(ajv);
  return ajv;
}

test('complete reporting summary vectors agree across canonical, bundled, and MCP profiles', async t => {
  const schemaPath = 'media-buy/get-reporting-status-response.json';
  const variants = [
    [schemaPath, AjvDraft07],
    [`bundled/${schemaPath}`, AjvDraft07],
    [`mcp/${MCP_PROTOCOL_VERSION}/${schemaPath}`, Ajv2020],
    [`mcp/${MCP_PROTOCOL_VERSION}/profiles/production/${schemaPath}`, Ajv2020],
    [`mcp/${MCP_PROTOCOL_VERSION}/profiles/media-buy/${schemaPath}`, Ajv2020],
  ];
  for (const [relativePath, AjvClass] of variants) {
    await t.test(relativePath, async () => {
      const ajv = new AjvClass({
        strict: false,
        allErrors: true,
        loadSchema: async uri => {
          const prefix = 'https://adcontextprotocol.org/schemas/latest/';
          assert.ok(uri.startsWith(prefix), `Unexpected generated reference: ${uri}`);
          return readJson(path.join(LATEST_DIR, uri.slice(prefix.length)));
        },
      });
      addFormats(ajv);
      const validate = await ajv.compileAsync(readJson(path.join(LATEST_DIR, relativePath)));
      for (const { name, valid, response } of reportingSummaryCases()) {
        assert.equal(validate(response), valid, `${name}: ${JSON.stringify(validate.errors)}`);
      }
    });
  }
});

function walkYamlFiles(directory) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const filename = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walkYamlFiles(filename));
    if (entry.isFile() && /\.ya?ml$/.test(entry.name)) files.push(filename);
  }
  return files;
}

function collectStoryboardRequestFixtures() {
  const fixtures = new Map();
  for (const filename of walkYamlFiles(STORYBOARD_DIR)) {
    const storyboard = yaml.load(fs.readFileSync(filename, 'utf8'));
    for (const phase of storyboard?.phases || []) {
      for (const step of phase?.steps || []) {
        if (
          !step?.schema_ref
          || step.schema_ref.startsWith('$')
          || !step.sample_request
          || typeof step.sample_request !== 'object'
        ) {
          continue;
        }
        const relativePath = step.schema_ref.replace(/^\/schemas\//, '');
        const sourcePath = path.join(SOURCE_DIR, relativePath);
        if (!fs.existsSync(sourcePath)) continue;
        const sourceSchema = readJson(sourcePath);
        const prepared = normalizeStoryboardSampleRequests(storyboard, step, sourceSchema);
        if (!fixtures.has(relativePath)) fixtures.set(relativePath, []);
        fixtures.get(relativePath).push(...prepared);
      }
    }
  }
  return fixtures;
}

// MCP tools/list deliberately presents a structural discovery schema without
// root allOf/if/not constraints. The canonical task invocation still enforces
// the exact-revision selector exclusion. Keep this one conformance negative
// explicit: it proves that a generated MCP schema stays discoverable without
// weakening the authoritative wire schema at call time.
function isExactRevisionRootConstraintDeferral(relativePath, fixture) {
  return relativePath === 'media-buy/get-media-buy-delivery-request.json'
    && typeof fixture?.reporting_revision_id === 'string'
    && fixture.include_package_daily_breakdown === false;
}

test('schema bounds include the complete JSON document', () => {
  const schema = {
    type: 'object',
    examples: [{ payload: { nested: ['value'] } }],
  };

  assert.deepEqual(measureSchema(schema), {
    bytes: Buffer.byteLength(JSON.stringify(schema)),
    depth: 6,
    objectCount: 3,
  });
});

test('structural presentation mode removes only schema annotations', () => {
  const source = {
    title: 'Request title',
    description: 'Request description',
    enumDescriptions: { value: 'Display label' },
    type: 'object',
    properties: {
      payload: {
        description: 'Field description',
        const: { description: 'validated payload data' },
        default: { description: 'default payload data' },
      },
    },
    examples: [{ description: 'example payload data' }],
  };

  assert.deepEqual(stripPresentationAnnotations(source), {
    type: 'object',
    properties: {
      payload: {
        const: { description: 'validated payload data' },
        default: { description: 'default payload data' },
      },
    },
  });
});

test('model-context presentation keeps request shape and omits validation-only detail', () => {
  const projected = stripModelContextAnnotations({
    title: 'Prompt fixture',
    type: 'object',
    properties: {
      destination: {
        type: 'string',
        format: 'uri',
        pattern: '^https://',
        minLength: 1,
        description: 'A destination URI.',
        'x-adcp-validation': { verifier: 'uri' },
      },
      mode: { type: 'string', enum: ['direct', 'proposal'] },
      mixed_mode: { type: 'string', enum: ['direct', 1] },
      exactMode: { type: 'string', const: 'direct' },
      strict: {
        type: 'object',
        properties: { value: { type: 'string' } },
        additionalProperties: false,
      },
      extensions: {
        type: 'object',
        additionalProperties: true,
      },
      ext: {
        type: 'object',
        additionalProperties: true,
      },
    },
    required: ['destination'],
    oneOf: [
      { required: ['mode'] },
      { not: { required: ['mode'] } },
    ],
  });

  assert.equal(projected.title, undefined);
  assert.equal(projected.properties.destination.description, undefined);
  assert.equal(projected.properties.destination.format, undefined);
  assert.equal(projected.properties.destination.pattern, undefined);
  assert.equal(projected.properties.destination.minLength, undefined);
  assert.equal(projected.properties.destination['x-adcp-validation'], undefined);
  assert.deepEqual(projected.required, ['destination']);
  assert.deepEqual(projected.properties.mode.enum, ['direct', 'proposal']);
  assert.equal(projected.properties.mode.type, undefined);
  assert.equal(projected.properties.mixed_mode.type, 'string');
  assert.equal(projected.properties.exactMode.const, 'direct');
  assert.equal(projected.properties.exactMode.type, undefined);
  assert.equal(projected.properties.strict.additionalProperties, undefined);
  assert.equal(projected.properties.extensions.additionalProperties, undefined);
  assert.equal(projected.properties.ext, undefined);
  assert.equal(projected.oneOf[1].not.required[0], 'mode');
  // A named rejection beside declared properties is validation-only.
  const named = stripModelContextAnnotations({
    type: 'object',
    properties: { a: { type: 'string' } },
    not: { anyOf: [{ required: ['b'] }, { required: ['c'] }] },
  });
  assert.equal(named.not, undefined);

  const negotiated = stripModelContextAnnotations({
    type: 'object',
    properties: {
      ext: {
        type: 'object',
        additionalProperties: true,
        'x-adcp-model-context': 'include',
      },
    },
  });
  assert.deepEqual(negotiated.properties.ext, {
    type: 'object',
  });
});

test('model-context omits default object openness while retaining typed maps and payload values', () => {
  const source = {
    type: 'object',
    properties: {
      label: { type: 'string' },
      open: { type: 'object', additionalProperties: true },
      counts: { type: 'object', additionalProperties: { type: 'integer' } },
      exact: { const: { additionalProperties: true } },
    },
    additionalProperties: true,
  };
  const projected = stripModelContextAnnotations(source);
  assert.equal(source.additionalProperties, true, 'the source validation contract is unchanged');
  assert.equal(projected.additionalProperties, undefined);
  assert.equal(projected.properties.open.additionalProperties, undefined);
  assert.deepEqual(projected.properties.counts.additionalProperties, { type: 'integer' });
  assert.deepEqual(projected.properties.exact.const, { additionalProperties: true });

  const ajv = new AjvDraft07({ strict: false });
  const original = ajv.compile(source);
  const prompt = ajv.compile(projected);
  for (const value of [
    {},
    { open: { arbitrary: ['value'] }, counts: { impressions: 10 }, extra: 'allowed' },
    { counts: { impressions: 'ten' } },
    { exact: { additionalProperties: true } },
    { exact: { additionalProperties: false } },
    { label: 5 },
  ]) {
    assert.equal(prompt(value), original(value), JSON.stringify(value));
  }
});

test('model-context pruning removes only unreachable root definitions', () => {
  const source = {
    type: 'object',
    properties: {
      kept: { $ref: '#/$defs/Kept/$defs/Local' },
    },
    $defs: {
      Kept: {
        $defs: {
          Local: { $ref: '#/$defs/Nested' },
        },
      },
      Nested: { type: 'string' },
      Removed: { type: 'integer' },
    },
  };
  assert.deepEqual(pruneUnusedRootDefinitions(source), {
    type: 'object',
    properties: {
      kept: { $ref: '#/$defs/Kept/$defs/Local' },
    },
    $defs: {
      Kept: {
        $defs: {
          Local: { $ref: '#/$defs/Nested' },
        },
      },
      Nested: { type: 'string' },
    },
  });
  assert.deepEqual(source.$defs.Removed, { type: 'integer' });
});

test('model-context presentation inlines only definitions marked as codegen indirection', () => {
  const source = {
    type: 'object',
    properties: {
      named: {
        $ref: '#/$defs/Named',
        description: 'Field-specific guidance.',
      },
      retained: { $ref: '#/$defs/Retained' },
      nested: { $ref: '#/$defs/External/$defs/NestedNamed' },
    },
    $defs: {
      Named: {
        title: 'Stable SDK Type',
        type: 'string',
        minLength: 1,
        'x-adcp-model-context-inline': true,
      },
      Retained: { type: 'object', properties: { value: { type: 'string' } } },
      External: {
        type: 'object',
        $defs: {
          NestedNamed: {
            type: 'string',
            maxLength: 8,
            'x-adcp-model-context-inline': true,
          },
        },
      },
    },
  };

  assert.deepEqual(inlineMarkedModelContextDefinitions(source), {
    type: 'object',
    properties: {
      named: {
        title: 'Stable SDK Type',
        type: 'string',
        minLength: 1,
        description: 'Field-specific guidance.',
      },
      retained: { $ref: '#/$defs/Retained' },
      nested: { type: 'string', maxLength: 8 },
    },
    $defs: {
      Retained: { type: 'object', properties: { value: { type: 'string' } } },
      External: { type: 'object' },
    },
  });
  assert.ok(source.$defs.Named['x-adcp-model-context-inline']);
});

test('draft-07 projection converts dialect-specific keywords without tightening', () => {
  const source = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    definitions: {
      Name: { type: 'string' },
    },
    properties: {
      name: { $ref: '#/definitions/Name' },
      nestedName: { $ref: '#/properties/nested/definitions/Name' },
      nested: {
        type: 'object',
        definitions: { Name: { type: 'string' } },
      },
      tuple: {
        type: 'array',
        items: [{ type: 'string' }, { type: 'integer' }],
        additionalItems: false,
      },
    },
    dependencies: {
      name: ['tuple'],
      tuple: { required: ['name'] },
    },
    additionalProperties: true,
  };

  const projected = projectDraft07Node(source);

  assert.equal(projected.$schema, JSON_SCHEMA_2020_12);
  assert.deepEqual(projected.$defs.Name, { type: 'string' });
  assert.equal(projected.properties.name.$ref, '#/$defs/Name');
  assert.equal(projected.properties.nestedName.$ref, '#/properties/nested/$defs/Name');
  assert.deepEqual(projected.properties.nested.$defs.Name, { type: 'string' });
  assert.deepEqual(projected.properties.tuple.prefixItems, [
    { type: 'string' },
    { type: 'integer' },
  ]);
  assert.equal(projected.properties.tuple.items, false);
  assert.deepEqual(projected.dependentRequired, { name: ['tuple'] });
  assert.deepEqual(projected.dependentSchemas, { tuple: { required: ['name'] } });
  assert.equal(projected.additionalProperties, true);
  assert.equal(projected.unevaluatedProperties, undefined);
  assert.equal(projected.definitions, undefined);
  assert.equal(projected.dependencies, undefined);
  assert.equal(projected.additionalItems, undefined);
});

test('draft-07 and 2020-12 validators preserve high-risk conversion boundaries', () => {
  const source = {
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    definitions: {
      Name: { type: 'string', minLength: 1 },
    },
    properties: {
      name: { $ref: '#/definitions/Name' },
      tuple: {
        type: 'array',
        items: [{ type: 'string' }, { type: 'integer' }],
        additionalItems: false,
      },
    },
    dependencies: {
      name: ['tuple'],
      tuple: { required: ['name'] },
    },
    additionalProperties: false,
  };
  const projected = projectDraft07Node(source);
  const validateSource = createValidator(AjvDraft07).compile(source);
  const validateProjected = createValidator(Ajv2020).compile(projected);
  const corpus = [
    {},
    { name: 'Ada', tuple: ['primary', 1] },
    { name: 'Ada' },
    { tuple: ['primary', 1] },
    { name: 'Ada', tuple: ['primary', 1, 'extra'] },
    { name: 'Ada', tuple: ['primary', 1], unexpected: true },
  ];

  const sourceOutcomes = corpus.map(instance => validateSource(instance));
  assert.ok(sourceOutcomes.includes(true), 'parity corpus must exercise an accepted instance');
  assert.ok(sourceOutcomes.includes(false), 'parity corpus must exercise rejected instances');
  for (const [index, instance] of corpus.entries()) {
    assert.equal(
      validateProjected(instance),
      sourceOutcomes[index],
      `high-risk conversion changed outcome for ${JSON.stringify(instance)}`
    );
  }
});

test('MCP discovery inputs inline version fields and drop only root constraints', () => {
  const versionRef = '#/$defs/external:core~1version-envelope.json';
  const source = {
    type: 'object',
    properties: {
      packages: {
        type: 'array',
        description: 'Provide packages or proposal_id, not both.',
        items: {
          oneOf: [{ type: 'string' }, { type: 'number' }],
        },
      },
      proposal_id: {
        type: 'string',
        description: 'Provide proposal_id or packages, not both.',
      },
    },
    allOf: [
      { $ref: versionRef },
      {
        type: 'object',
        properties: { account: { type: 'string' } },
        required: ['account'],
      },
      { not: { required: ['packages', 'proposal_id'] } },
      { if: { required: ['proposal_id'] }, then: { required: ['total_budget'] } },
    ],
    anyOf: [{ required: ['packages'] }, { required: ['proposal_id'] }],
    discriminator: { propertyName: 'mode' },
    not: { required: ['legacy_field'] },
    $defs: {
      'external:core/version-envelope.json': {
        type: 'object',
        properties: {
          adcp_version: { type: 'string', description: 'Optional release pin.' },
          adcp_major_version: { type: 'integer', description: 'Optional legacy major pin.' },
        },
      },
    },
  };

  const projected = projectMcpDiscoveryInputSchema(source);
  assert.equal(projected.type, 'object');
  assert.deepEqual(
    Object.keys(projected.properties).slice(0, 2),
    ['adcp_version', 'adcp_major_version']
  );
  assert.ok(!projected.required?.includes('adcp_version'));
  assert.ok(!projected.required?.includes('adcp_major_version'));
  assert.equal(projected.properties.account.type, 'string');
  assert.ok(projected.required.includes('account'));
  for (const keyword of ['allOf', 'anyOf', 'oneOf', 'not', 'if', 'then', 'else']) {
    assert.equal(projected[keyword], undefined, `root ${keyword} must be omitted`);
  }
  assert.equal(projected.discriminator, undefined);
  assert.deepEqual(projected.properties.packages.items.oneOf, [
    { type: 'string' },
    { type: 'number' },
  ]);
});

test('MCP discovery recurses through allOf and remains permissive across union branches', () => {
  const canonical = {
    type: 'object',
    allOf: [{
      allOf: [{
        properties: { nested_value: { type: 'string' } },
        required: ['nested_value'],
      }],
    }],
    anyOf: [{
      properties: { choice_a: { type: 'string' } },
      required: ['choice_a'],
    }, {
      properties: { choice_b: { type: 'number' } },
      required: ['choice_b'],
    }],
  };
  const projected = projectMcpDiscoveryInputSchema(canonical);
  const canonicalValidMixedBranch = {
    nested_value: 'present',
    choice_a: 7,
    choice_b: 1,
  };

  assert.equal(projected.properties.nested_value.type, 'string');
  assert.ok(projected.required.includes('nested_value'));
  assert.deepEqual(projected.properties.choice_a.anyOf, [{ type: 'string' }, {}]);
  assert.deepEqual(projected.properties.choice_b.anyOf, [{}, { type: 'number' }]);
  assert.equal(createValidator(AjvDraft07).compile(canonical)(canonicalValidMixedBranch), true);
  assert.equal(createValidator(Ajv2020).compile(projected)(canonicalValidMixedBranch), true);
});

test('MCP discovery defers omitted root constraints to canonical call validation', () => {
  const profileDir = path.join(PROJECTION_DIR, 'profiles', 'media-buy');
  const manifest = readJson(path.join(profileDir, 'manifest.json'));
  const projected = readJson(path.join(
    profileDir,
    manifest.tools.request_proposals.inputSchema
  ));
  const sourcePath = path.join(SOURCE_DIR, 'media-buy', 'request-proposals-request.json');
  const canonical = compactDraft07Schema(readJson(sourcePath), sourcePath, SOURCE_DIR);
  const discoveryValidCanonicalInvalid = {
    idempotency_key: 'discovery-root-deferral-0001',
    brief: 'Reach relevant buyers',
  };

  const validateDiscovery = createValidator(Ajv2020).compile(projected);
  const validateCanonical = createValidator(AjvDraft07).compile(canonical);
  assert.equal(validateDiscovery(discoveryValidCanonicalInvalid), true);
  assert.equal(validateCanonical(discoveryValidCanonicalInvalid), false);
});

test('MCP discovery reads a root-only composed request as the document it composes', () => {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-mcp-composed-root-'));
  try {
    const write = (relativePath, schema) => {
      const file = path.join(sourceDir, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(schema));
      return file;
    };
    write('core/task-id.json', {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: '/schemas/core/task-id.json',
      type: 'string',
      minLength: 1,
    });
    const task = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: '/schemas/core/task-request.json',
      title: 'Task Request',
      description: 'The composed document.',
      type: 'object',
      definitions: { Depth: { type: 'integer', minimum: 1 } },
      properties: {
        task_id: { $ref: 'task-id.json' },
        depth: { $ref: '#/definitions/Depth' },
      },
      required: ['task_id'],
      anyOf: [{ required: ['depth'] }, { not: { required: ['depth'] } }],
      additionalProperties: false,
      examples: [{ data: { task_id: 'composed' } }],
    };
    write('core/task-request.json', task);
    const annotations = {
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: '/schemas/protocol/get-task-request.json',
      title: 'Get Task Request',
      description: 'The tool document.',
      'x-tool-summary': 'Get a task.',
    };
    const examples = [{ data: { task_id: 'tool' } }];
    const fullCopy = write('protocol/full-copy.json', {
      ...annotations,
      ...Object.fromEntries(Object.entries(task).filter(([key]) => !['$schema', '$id', 'title', 'description', 'examples'].includes(key))),
      properties: { task_id: { $ref: '/schemas/core/task-id.json' }, depth: task.properties.depth },
      examples,
    });
    const composedByAllOf = write('protocol/by-all-of.json', {
      ...annotations,
      allOf: [{ $ref: '/schemas/core/task-request.json' }],
      examples,
    });
    const composedByRef = write('protocol/by-ref.json', {
      ...annotations,
      $ref: '/schemas/core/task-request.json',
      examples,
    });
    const project = (file, annotationMode, discoveryInput) => projectSourceSchema(
      readJson(file),
      file,
      sourceDir,
      '3.3.0',
      'protocol/get-task-request.json',
      annotationMode,
      undefined,
      discoveryInput,
    );

    for (const annotationMode of ['full', 'structural', 'model-context']) {
      const expected = project(fullCopy, annotationMode, true);
      assert.equal(expected.type, 'object', annotationMode);
      for (const composed of [composedByAllOf, composedByRef]) {
        assert.deepEqual(project(composed, annotationMode, true), expected, `${annotationMode} ${composed}`);
      }
    }
    // An output projection keeps the composition it already preserves.
    assert.deepEqual(project(composedByAllOf, 'full', false).allOf.length, 1);
  } finally {
    fs.rmSync(sourceDir, { recursive: true, force: true });
  }
});

test('projection rewrites only definitions keyword segments in local refs', () => {
  const projected = projectDraft07Node({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    definitions: {
      RootName: { type: 'string' },
    },
    properties: {
      definitions: {
        type: 'object',
        properties: {
          LiteralName: { type: 'string' },
        },
      },
      literalName: {
        $ref: '#/properties/definitions/properties/LiteralName',
      },
      rootName: {
        $ref: '#/definitions/RootName',
      },
      nested: {
        type: 'object',
        definitions: {
          NestedName: { type: 'string' },
        },
        properties: {
          name: { $ref: '#/properties/nested/definitions/NestedName' },
        },
      },
    },
  });

  assert.equal(
    projected.properties.literalName.$ref,
    '#/properties/definitions/properties/LiteralName'
  );
  assert.equal(projected.properties.rootName.$ref, '#/$defs/RootName');
  assert.equal(
    projected.properties.nested.properties.name.$ref,
    '#/properties/nested/$defs/NestedName'
  );
  assert.ok(assertLocalRefsResolve(projected) >= 3);
});

test('source guard rejects dialect drift without scanning annotation payloads', () => {
  const rootFile = path.join(SOURCE_DIR, 'synthetic-source.json');
  assert.throws(
    () => compactDraft07Schema({
      $schema: JSON_SCHEMA_2020_12,
      type: 'object',
    }, rootFile, SOURCE_DIR),
    /must declare exact source dialect/
  );
  assert.throws(
    () => compactDraft07Schema({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      unevaluatedProperties: false,
    }, rootFile, SOURCE_DIR),
    /post-draft-07 keyword "unevaluatedProperties"/
  );
  assert.doesNotThrow(() => compactDraft07Schema({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    examples: [{
      $schema: JSON_SCHEMA_2020_12,
      unevaluatedProperties: false,
    }],
  }, rootFile, SOURCE_DIR));
});

test('projection refuses draft-07 $ref validation siblings', () => {
  assert.throws(
    () => projectDraft07Node({ $ref: '#/definitions/Name', minLength: 1 }),
    /Cannot preserve draft-07 \$ref semantics/
  );
  assert.doesNotThrow(() => projectDraft07Node({
    $ref: '#/definitions/Name',
    description: 'Annotation siblings do not change validation outcomes.',
  }));
});

test('projection never rewrites or scans example payloads that resemble schemas', () => {
  const payload = {
    $schema: '/schemas/brand.json',
    $ref: 'https://payload.example/not-a-schema-ref.json',
    dependencies: { editorial: ['review'] },
    items: [{ type: 'not-a-schema-keyword-here' }],
  };
  const projected = projectDraft07Node({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'object',
    examples: [payload],
    default: payload,
  });

  assert.deepEqual(projected.examples, [payload]);
  assert.deepEqual(projected.default, payload);
  assert.deepEqual(collectExternalRefs(projected), []);
});

test('compact bundling reuses external schemas and keeps local refs resolvable', () => {
  const rootPath = path.join(SOURCE_DIR, 'signals', 'get-signals-request.json');
  const compact = compactDraft07Schema(readJson(rootPath), rootPath, SOURCE_DIR);
  const accountRefs = Object.keys(compact.definitions || {})
    .filter(key => key === 'external:core/account-ref.json');

  assert.equal(accountRefs.length, 1);
  assert.deepEqual(collectExternalRefs(compact), []);
  assert.ok(assertLocalRefsResolve(projectDraft07Node(compact)) > 0);
});

test('MCP compound schemas preserve canonical embedded identities offline', () => {
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-mcp-identities-'));
  try {
    const childPath = path.join(sourceDir, 'core', 'child.json');
    const rootPath = path.join(sourceDir, 'media-buy', 'identity-response.json');
    fs.mkdirSync(path.dirname(childPath), { recursive: true });
    fs.mkdirSync(path.dirname(rootPath), { recursive: true });
    fs.writeFileSync(childPath, JSON.stringify({
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: '/schemas/core/child.json',
      type: 'object',
      definitions: {
        Name: { type: 'string', minLength: 1 },
      },
      properties: {
        name: { $ref: '#/definitions/Name' },
      },
      required: ['name'],
    }));
    fs.writeFileSync(rootPath, JSON.stringify({
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: '/schemas/media-buy/identity-response.json',
      type: 'object',
      properties: {
        child: { $ref: '/schemas/core/child.json' },
      },
      required: ['child'],
    }));

    for (const annotationMode of ['full', 'structural']) {
      const projection = projectSourceSchema(
        readJson(rootPath),
        rootPath,
        sourceDir,
        '3.2.1',
        'media-buy/identity-response.json',
        annotationMode,
      );
      const child = projection.$defs['external:core/child.json'];
      assert.equal(
        child.$id,
        'https://adcontextprotocol.org/schemas/3.2.1/core/child.json',
        annotationMode,
      );
      assert.deepEqual(collectExternalRefs(projection), [], annotationMode);
      assert.ok(assertLocalRefsResolve(projection) >= 2, annotationMode);

      const validate = createValidator(Ajv2020).compile(projection);
      assert.equal(validate({ child: { name: 'preserved' } }), true, annotationMode);
      assert.equal(validate({ child: { name: '' } }), false, annotationMode);
    }
  } finally {
    fs.rmSync(sourceDir, { recursive: true, force: true });
  }
});

test('compact lifecycle routes every operational control and declares cross-item invariants', () => {
  const routedActions = readJson(path.join(SOURCE_DIR, 'core', 'canonical-media-buy-action.json'));
  const controlActions = new Set(routedActions.oneOf
    .find(branch => branch.properties.task.const === 'control_media_buy')
    .properties.action.enum);
  const controlRequest = readJson(path.join(SOURCE_DIR, 'media-buy', 'control-media-buy-request.json'));
  const packageControl = readJson(path.join(SOURCE_DIR, 'media-buy', 'package-control.json'));
  const legacyUpdate = readJson(path.join(SOURCE_DIR, 'media-buy', 'update-media-buy-request.json'));
  const fieldRoutes = {
    name: ['update_name'],
    paused: ['pause', 'resume'],
    canceled: ['cancel'],
    total_budget: ['increase_budget', 'decrease_budget'],
    budget_allocation: ['update_budget_allocation'],
    pacing: ['update_pacing'],
    bidding: ['update_bidding'],
    reporting_webhook: ['update_reporting_webhook'],
    budget: ['increase_budget', 'decrease_budget'],
    min_spend_target: ['update_spend_target'],
    impressions: ['update_impression_goal'],
    targeting_overlay: ['update_targeting'],
    catalog_ids: ['update_catalog_assignments'],
    keyword_targets_add: ['update_keywords'],
    keyword_targets_remove: ['update_keywords'],
    negative_keywords_add: ['update_keywords'],
    negative_keywords_remove: ['update_keywords'],
    optimization_goals: ['update_optimization_goals'],
  };
  for (const [field, actions] of Object.entries(fieldRoutes)) {
    assert.ok(controlRequest.properties[field] || packageControl.properties[field], `${field} is not a control field`);
    for (const action of actions) assert.ok(controlActions.has(action), `${field} lacks routed action ${action}`);
  }
  assert.deepEqual(legacyUpdate['x-superseded-by'], [
    'control_media_buy',
    'refine_proposals',
    'sync_creatives',
  ]);
  assert.equal(
    controlRequest.properties.packages['x-adcp-validation'].verifier_constraints.unique_package_ids.key,
    'package_id'
  );
  assert.equal(
    packageControl['x-adcp-validation'].verifier_constraints.keyword_identity_sets.positive_add_remove,
    'disjoint_by_normalized_keyword_and_match_type'
  );
  const commitment = readJson(path.join(SOURCE_DIR, 'media-buy', 'media-buy-commitment-response.json'));
  const bindingRule = commitment.oneOf[0].properties.purchase_bindings['x-adcp-validation']
    .verifier_constraints.complete_purchase_bijection;
  assert.equal(bindingRule.purchase_indexes, 'unique_contiguous_zero_based_range');
  assert.equal(bindingRule.product_id, 'equals_indexed_purchase.product_id');
  const productPurchase = readJson(path.join(SOURCE_DIR, 'media-buy', 'product-purchase.json'));
  assert.equal(
    productPurchase['x-adcp-validation'].verifier_constraints.pricing_identity.pricing_option_id,
    'equals_pricing.pricing_option_id_when_pricing_present'
  );
  const commercialTerms = readJson(path.join(SOURCE_DIR, 'media-buy', 'commercial-terms.json'));
  const pricingIntegrity = commercialTerms['x-adcp-validation'].verifier_constraints.pricing_integrity;
  assert.equal(pricingIntegrity.purchase_currencies, 'all_purchase.pricing.currency_equal');
  assert.equal(pricingIntegrity.total_budget_currency, 'when_total_budget_present_equals_purchase_pricing_currency');
  const asyncUnion = readJson(path.join(SOURCE_DIR, 'core', 'async-response-data.json'));
  const asyncRefs = new Set(asyncUnion.anyOf.map(branch => branch.$ref));
  for (const variant of ['submitted', 'working', 'input-required']) {
    assert.ok(asyncRefs.has(`/schemas/core/compact-task-${variant}.json`));
  }
});

test('generated MCP projection covers every tool within AdCP safety bounds', () => {
  assert.ok(
    fs.existsSync(PROJECTION_DIR),
    'MCP schema projection is missing; run npm run build:schemas before this test'
  );

  const canonicalManifest = readJson(path.join(LATEST_DIR, 'manifest.json'));
  const projectionManifest = readJson(path.join(PROJECTION_DIR, 'manifest.json'));
  const storyboardFixtures = collectStoryboardRequestFixtures();
  const validateCanonicalManifest = addNamedScalarSchemas(createValidator(AjvDraft07)).compile(
    readJson(path.join(SOURCE_DIR, 'manifest.schema.json'))
  );
  assert.equal(
    validateCanonicalManifest(canonicalManifest),
    true,
    JSON.stringify(validateCanonicalManifest.errors)
  );
  assert.equal(projectionManifest.mcp_protocol_version, MCP_PROTOCOL_VERSION);
  assert.equal(projectionManifest.schema_dialect, JSON_SCHEMA_2020_12);
  assert.equal(projectionManifest.annotation_mode, 'full');
  assert.equal(projectionManifest.canonical_wire_manifest, '../../manifest.json');
  assert.deepEqual(projectionManifest.schema_fields, ['inputSchema', 'outputSchema']);
  assert.match(projectionManifest.delivery, /downloadable schema artifacts/);
  assert.deepEqual(canonicalManifest.task_result_resolution, {
    discriminator_field: 'task_type',
    terminal_schema_pointer_template: '/tools/{task_type}/response_schema',
    terminal_schema_overrides: {
      media_buy_delivery: 'media-buy/media-buy-delivery-webhook-result.json',
    },
  });
  assert.deepEqual(projectionManifest.task_result_resolution, {
    discriminator_field: 'task_type',
    terminal_schema_pointer_template: '/tools/{task_type}/outputSchema',
    terminal_schema_overrides: {
      media_buy_delivery: 'media-buy/media-buy-delivery-webhook-result.json',
    },
  });
  assert.ok(fs.existsSync(path.join(
    PROJECTION_DIR,
    projectionManifest.task_result_resolution.terminal_schema_overrides.media_buy_delivery
  )));
  const taskTypes = readJson(path.join(SOURCE_DIR, 'enums', 'task-type.json')).enum;
  for (const taskType of taskTypes) {
    const selectedSchema = canonicalManifest.task_result_resolution.terminal_schema_overrides[taskType]
      || canonicalManifest.tools[taskType]?.response_schema;
    assert.equal(typeof selectedSchema, 'string', `${taskType} must resolve to a terminal schema`);
    assert.ok(fs.existsSync(path.join(LATEST_DIR, selectedSchema)), `${taskType} result schema must exist`);
  }
  assert.deepEqual(canonicalManifest.tools.get_products.superseded_by, [
    'list_products',
    'request_proposals',
    'refine_proposals',
    'decline_proposals',
  ]);
  assert.deepEqual(canonicalManifest.tools.list_products.legacy_fallback, {
    tool: 'get_products',
    mode: 'orchestrated',
  });
  assert.equal(canonicalManifest.tools.request_proposals.legacy_fallback.mode, 'orchestrated');
  assert.equal(canonicalManifest.tools.refine_proposals.legacy_fallback.mode, 'orchestrated');
  assert.deepEqual(canonicalManifest.tools.decline_proposals.legacy_fallback, { mode: 'none' });
  assert.deepEqual(canonicalManifest.tools.buy_products.legacy_fallback, {
    tool: 'create_media_buy',
    mode: 'orchestrated',
  });
  assert.equal(canonicalManifest.tools.accept_proposal.legacy_fallback.tool, 'create_media_buy');
  assert.equal(canonicalManifest.tools.control_media_buy.legacy_fallback.tool, 'update_media_buy');
  assert.deepEqual(canonicalManifest.tools.create_media_buy.superseded_by, [
    'buy_products',
    'accept_proposal',
  ]);
  assert.deepEqual(canonicalManifest.tools.update_media_buy.superseded_by, [
    'control_media_buy',
    'refine_proposals',
    'sync_creatives',
  ]);
  for (const toolName of [
    'request_proposals',
    'refine_proposals',
    'decline_proposals',
    'buy_products',
    'accept_proposal',
    'control_media_buy',
  ]) {
    assert.deepEqual(canonicalManifest.tools[toolName].async_response_schemas, [
      `media-buy/${toolName.replaceAll('_', '-')}-async-response-input-required.json`,
      `media-buy/${toolName.replaceAll('_', '-')}-async-response-submitted.json`,
      `media-buy/${toolName.replaceAll('_', '-')}-async-response-working.json`,
    ]);
  }
  assert.deepEqual(
    Object.keys(projectionManifest.tools).sort(),
    Object.keys(canonicalManifest.tools).sort()
  );
  const projectedTaskStatus = readJson(
    path.join(PROJECTION_DIR, projectionManifest.tools.get_task_status.outputSchema)
  );
  assert.ok(
    measureSchema(projectedTaskStatus).bytes < 100_000,
    'generic get_task_status output should not embed the global task-result union'
  );

  for (const toolName of [
    'list_products',
    'request_proposals',
    'refine_proposals',
    'decline_proposals',
    'buy_products',
    'accept_proposal',
    'control_media_buy',
  ]) {
    const tool = projectionManifest.tools[toolName];
    const input = JSON.stringify(readJson(path.join(PROJECTION_DIR, tool.inputSchema)));
    const output = JSON.stringify(readJson(path.join(PROJECTION_DIR, tool.outputSchema)));
    assert.doesNotMatch(input, /(?:Provenance|provenance\.json|AssetVariant|asset-variant\.json)/,
      `${toolName} input must not depend on the creative provenance graph`);
    assert.doesNotMatch(input, /format_ids|format-id\.json|v1_format_ref/,
      `${toolName} input must not expose legacy named-format creatives`);
    assert.doesNotMatch(output, /(?:AssetVariant|asset-variant\.json)/,
      `${toolName} output must not depend on creative asset variants`);
    if (['list_products', 'request_proposals', 'refine_proposals'].includes(toolName)) {
      assert.match(output, /Canonical Product/,
        `${toolName} output must use the canonical-only Product view`);
      // The canonical Product forbids the legacy Product's keys by name and
      // says so in descriptions; forbidding them does not expose them.
      const exposed = JSON.stringify(withoutNamedRejections(JSON.parse(output)));
      assert.doesNotMatch(exposed, /format_ids|format-id\.json|v1_format_ref|update_packages|"update_media_buy"/,
        `${toolName} output must not expose the legacy Product graph`);
    }
  }

  const productionManifest = readJson(path.join(PRODUCTION_PROFILE_DIR, 'manifest.json'));
  for (const compatibilityTool of ['get_products', 'create_media_buy', 'update_media_buy']) {
    assert.equal(
      productionManifest.tools[compatibilityTool],
      undefined,
      `${compatibilityTool} must be absent from the clean 3.2 production profile`
    );
  }
  const createMediaBuyInput = readJson(path.join(
    PROJECTION_DIR,
    projectionManifest.tools.create_media_buy.inputSchema
  ));
  assert.match(createMediaBuyInput.properties.packages.description, /Mutually exclusive.*packages or proposal_id/);
  assert.match(createMediaBuyInput.properties.proposal_id.description, /Mutually exclusive.*packages or proposal_id/);
  const verifyBrandClaimInput = readJson(path.join(
    PRODUCTION_PROFILE_DIR,
    productionManifest.tools.verify_brand_claim.inputSchema
  ));
  assert.deepEqual(
    Object.keys(verifyBrandClaimInput.properties).sort(),
    ['adcp_major_version', 'adcp_version', 'claim', 'claim_type']
  );
  assert.deepEqual(verifyBrandClaimInput.required, ['claim_type', 'claim']);
  assert.equal(verifyBrandClaimInput.properties.claim_type.anyOf.length, 4);
  assert.equal(verifyBrandClaimInput.properties.claim.anyOf.length, 4);
  const performanceFeedbackInput = readJson(path.join(
    PRODUCTION_PROFILE_DIR,
    productionManifest.tools.provide_performance_feedback.inputSchema
  ));
  for (const property of ['media_buy_id', 'measurement_period', 'performance_index']) {
    assert.ok(performanceFeedbackInput.properties[property], property);
    assert.ok(performanceFeedbackInput.required.includes(property), property);
  }

  const projectedListProductsOutput = readJson(path.join(
    PROJECTION_DIR,
    projectionManifest.tools.list_products.outputSchema
  ));
  const validateProjectedListProducts = createValidator(Ajv2020).compile(projectedListProductsOutput);
  const projectedProductBase = {
    product_id: 'canonical-product-1',
    name: 'Canonical product',
    description: 'Projection boundary fixture',
    publisher_properties: [{ publisher_domain: 'publisher.example', selection_type: 'all' }],
    delivery_type: 'guaranteed',
    pricing_options: [{
      pricing_option_id: 'cpm',
      pricing_model: 'cpm',
      fixed_price: 10,
      currency: 'USD',
    }],
    reporting_capabilities: {
      available_reporting_frequencies: ['daily'],
      expected_delay_minutes: 240,
      timezone: 'UTC',
      supports_webhooks: false,
      available_metrics: ['impressions'],
      date_range_support: 'date_range',
    },
  };
  assert.equal(validateProjectedListProducts({
    status: 'completed',
    outcome: 'listed',
    feed_version: 'feed-1',
    cache_scope: 'public',
    products: [{
      ...projectedProductBase,
      format_options: [{ format_kind: 'image', params: { width: 300, height: 250 } }],
    }],
  }), true, JSON.stringify(validateProjectedListProducts.errors));
  assert.equal(validateProjectedListProducts({
    status: 'completed',
    outcome: 'listed',
    feed_version: 'feed-1',
    cache_scope: 'public',
    products: [{
      ...projectedProductBase,
      is_custom: true,
    }],
  }), false, 'projected list_products output accepted a legacy-only product field');

  const seen = new Set();
  const paritySchemas = new Map();
  let totalBytes = 0;
  let localRefCount = 0;

  for (const [toolName, tool] of Object.entries(projectionManifest.tools)) {
    for (const field of ['inputSchema', 'outputSchema']) {
      const relativePath = tool[field];
      const projectedPath = path.join(PROJECTION_DIR, relativePath);
      const sourcePath = path.join(SOURCE_DIR, relativePath);
      assert.ok(fs.existsSync(projectedPath), `${toolName}.${field} projection is missing`);
      assert.ok(fs.existsSync(sourcePath), `${toolName}.${field} source schema is missing`);
      if (seen.has(relativePath)) continue;
      seen.add(relativePath);

      const projectedSchema = readJson(projectedPath);
      const metrics = measureSchema(projectedSchema);
      assert.equal(projectedSchema.$schema, JSON_SCHEMA_2020_12);
      assert.equal(
        projectedSchema.$id,
        `https://adcontextprotocol.org/schemas/latest/mcp/${MCP_PROTOCOL_VERSION}/${relativePath}`
      );
      assert.deepEqual(collectExternalRefs(projectedSchema), []);
      localRefCount += assertLocalRefsResolve(projectedSchema);
      assert.ok(metrics.depth <= MAX_SCHEMA_DEPTH, `${relativePath} depth ${metrics.depth}`);
      assert.ok(metrics.objectCount <= MAX_SCHEMA_OBJECTS, `${relativePath} objects ${metrics.objectCount}`);
      assert.ok(metrics.bytes <= MAX_SCHEMA_BYTES, `${relativePath} bytes ${metrics.bytes}`);
      totalBytes += metrics.bytes;

      if (field === 'inputSchema') {
        assert.equal(projectedSchema.type, 'object', `${toolName} inputSchema must have an object root`);
        for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
          assert.equal(
            projectedSchema[keyword],
            undefined,
            `${toolName} inputSchema must not expose root ${keyword}`
          );
        }
      }

      const fixtures = storyboardFixtures.get(relativePath);
      if (fixtures?.length) {
        paritySchemas.set(relativePath, {
          bytes: metrics.bytes,
          fixtures,
          sourceSchema: readJson(sourcePath),
        });
      }
    }
  }

  assert.ok(localRefCount > 1_000, `expected broad local-ref coverage, saw ${localRefCount}`);
  // Whole-projection sanity cap against runaway bundling. main sat at
  // 20_945_219 bytes under the original 20 MiB cap; experimental hold_policy
  // (#7661), bundled into every product- and proposal-bearing tool, brings it
  // to 21_021_886 bytes, so the cap moves to 22 MiB. Experimental
  // list_collections and the collection card webhooks (#8183) take it from
  // 21_151_775 to 21_294_989 bytes, still under the cap.
  // request_account change mode (#8543) puts the Account snapshot on resolved
  // requests, reached from request_account and list_accounts (23,090,968 bytes
  // measured), so the cap moves to 23 MiB. Composing the protocol envelope
  // into every task response (every response bundles the envelope) also
  // grows it; the 23 MiB cap holds both. Naming five repeated scalar subschemas
  // (#8525) brings it to 24,176,139 bytes, the further concepts to 25,034,871
  // bytes, naming every remaining repeat to 25,664,885 bytes (24.48 MiB), and
  // pointing every site at one definition to 25,961,497 bytes (24.76 MiB), so
  // the cap moves to 25 MiB. Replacing repeated inline object copies with
  // shared definitions takes it from 26,030,614 bytes (24.82 MiB) at the start
  // of this series to 26,317,378 bytes (25.10 MiB), so the cap moves to 26 MiB.
  // Pointing the remaining object copies at their definitions, through the
  // content standards fields, brings it to 27,268,533 bytes (26.01 MiB), so
  // the cap moves to 27 MiB. Merged with #9180 after main's 8dbbcecadc, whose
  // additions net of its 4.0 removals (#9463) take main's projection from
  // 24,565,955 to 24,752,397 bytes, and with core/hex-color-list.json, the
  // array-only color role list that get_brand_identity takes in 4.0, it
  // measures 28,425,379 bytes (27.11 MiB), so the cap moves to 28 MiB.
  assert.ok(totalBytes < 28 * 1024 * 1024, `projection is unexpectedly large: ${totalBytes} bytes`);

  const draft07 = createValidator(AjvDraft07);
  const draft2020 = createValidator(Ajv2020);
  let validParityCaseCount = 0;
  let invalidParityCaseCount = 0;
  for (const [relativePath, { bytes, fixtures, sourceSchema }] of paritySchemas) {
    assert.ok(
      bytes <= PARITY_COMPILE_LIMIT,
      `${relativePath} example-bearing schema exceeds parity compile limit (${bytes} > ${PARITY_COMPILE_LIMIT} bytes)`
    );
    const sourcePath = path.join(SOURCE_DIR, relativePath);
    const compactSource = compactDraft07Schema(sourceSchema, sourcePath, SOURCE_DIR);
    const projectedSchema = readJson(path.join(PROJECTION_DIR, relativePath));
    const validateSource = draft07.compile(compactSource);
    const validateProjected = draft2020.compile(projectedSchema);

    let firstValidFixture;
    for (const [index, fixture] of fixtures.entries()) {
      const sourceValid = validateSource(fixture);
      const projectedValid = validateProjected(fixture);
      if (isExactRevisionRootConstraintDeferral(relativePath, fixture)) {
        assert.equal(sourceValid, false,
          `${relativePath} exact selector fixture ${index} must fail canonical validation`);
        assert.equal(projectedValid, true,
          `${relativePath} exact selector fixture ${index} must remain discoverable until call validation`);
        invalidParityCaseCount++;
        continue;
      }
      assert.equal(
        projectedValid,
        sourceValid,
        `${relativePath} changed storyboard fixture ${index} validation outcome`
      );
      if (sourceValid) {
        firstValidFixture ||= fixture;
        validParityCaseCount++;
      } else {
        invalidParityCaseCount++;
      }
    }

    assert.ok(firstValidFixture, `${relativePath} needs at least one valid storyboard fixture`);
    // A root-only composed tool document validates as the document it composes.
    const { schema: rootSchema } = followComposedRoot(sourceSchema, sourcePath, SOURCE_DIR);
    assert.equal(rootSchema.type, 'object', `${relativePath} parity mutation assumes an object root`);
    const invalidRootMutation = [structuredClone(firstValidFixture)];
    assert.equal(validateSource(invalidRootMutation), false, `${relativePath} root mutation must be invalid`);
    assert.equal(
      validateProjected(invalidRootMutation),
      false,
      `${relativePath} projected schema accepted an invalid root mutation`
    );
    invalidParityCaseCount++;

    const requiredKey = rootSchema.required?.find(key => Object.hasOwn(firstValidFixture, key));
    if (requiredKey) {
      const missingRequired = structuredClone(firstValidFixture);
      delete missingRequired[requiredKey];
      assert.equal(
        validateSource(missingRequired),
        false,
        `${relativePath} missing-required mutation must be invalid`
      );
      assert.equal(
        validateProjected(missingRequired),
        false,
        `${relativePath} projected schema accepted missing required property ${requiredKey}`
      );
      invalidParityCaseCount++;
    }
  }

  assert.ok(paritySchemas.size >= 55, `expected fixtures from at least 55 schemas, saw ${paritySchemas.size}`);
  assert.ok(validParityCaseCount >= 650, `expected at least 650 valid parity cases, saw ${validParityCaseCount}`);
  assert.ok(
    invalidParityCaseCount >= paritySchemas.size,
    `expected an invalid mutation for every parity schema, saw ${invalidParityCaseCount}`
  );
});

test('rewriteEmbeddedResourceRefs unit: resolves equivalently, preserves $ids, fails closed on ambiguity', () => {
  // Verifies the ref-rewriting transform via projectSourceSchema with controlled cases:
  //   - unique $id → rewritten; old and new ref targets are identical by value
  //   - fragment subpath ref → rewritten; targets are identical
  //   - no $id → stays root-anchored
  //   - duplicate $id → stays root-anchored
  //   - fragment in $id → stays root-anchored (production guard)
  //   - def $id collides with root projection $id → projection throws (tested separately)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-rewrite-test-'));
  fs.mkdirSync(path.join(tmpDir, 'core'));
  fs.mkdirSync(path.join(tmpDir, 'media-buy'));

  // Schema with unique $id and internal definitions — tests plain ref and fragment subpath
  fs.writeFileSync(path.join(tmpDir, 'core/alpha.json'), JSON.stringify({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: '/schemas/core/alpha.json',
    type: 'object',
    definitions: { Label: { type: 'string', minLength: 1 } },
    properties: { label: { $ref: '#/definitions/Label' } },
    required: ['label'],
  }));

  // No $id — cross-def refs must remain root-anchored
  fs.writeFileSync(path.join(tmpDir, 'core/noid.json'), JSON.stringify({
    $schema: 'http://json-schema.org/draft-07/schema#',
    type: 'string',
  }));

  // Duplicate $id — ambiguous, refs must remain root-anchored
  fs.writeFileSync(path.join(tmpDir, 'core/dup-a.json'), JSON.stringify({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: '/schemas/core/shared-id.json',
    type: 'object',
  }));
  fs.writeFileSync(path.join(tmpDir, 'core/dup-b.json'), JSON.stringify({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: '/schemas/core/shared-id.json',
    type: 'object',
  }));

  // Fragment $id production guard: $id with a '#' must not be used as rewrite target
  fs.writeFileSync(path.join(tmpDir, 'core/anchored.json'), JSON.stringify({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: '/schemas/core/anchored.json#section',
    type: 'boolean',
  }));

  // Bridge schema: references alpha, noid, dup-a, anchored from within a bundled
  // sub-schema — creates the cross-def refs under test. Collision case is separate.
  fs.writeFileSync(path.join(tmpDir, 'core/beta.json'), JSON.stringify({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: '/schemas/core/beta.json',
    type: 'object',
    properties: {
      item: { $ref: '/schemas/core/alpha.json' },
      lbl: { $ref: '/schemas/core/alpha.json#/definitions/Label' },
      nitem: { $ref: '/schemas/core/noid.json' },
      ditem: { $ref: '/schemas/core/dup-a.json' },
      aitem: { $ref: '/schemas/core/anchored.json' },
    },
    required: ['item'],
  }));

  // Root: references all the above
  fs.writeFileSync(path.join(tmpDir, 'media-buy/root.json'), JSON.stringify({
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: '/schemas/media-buy/root.json',
    type: 'object',
    properties: {
      a: { $ref: '/schemas/core/alpha.json' },
      b: { $ref: '/schemas/core/beta.json' },
      db: { $ref: '/schemas/core/dup-b.json' },
    },
    required: ['a', 'b', 'db'],
  }));

  // Inline ref resolver: walks the whole schema tree (not schema-aware) to find
  // a resource by $id and then follows a JSON-pointer fragment within it.
  function resolveRef(root, ref) {
    if (ref.startsWith('#')) {
      if (ref === '#') return root;
      let node = root;
      for (const seg of ref.slice(2).split('/')) {
        const key = seg.replace(/~1/g, '/').replace(/~0/g, '~');
        if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) return undefined;
        node = node[key];
      }
      return node;
    }
    const hashIdx = ref.indexOf('#');
    const resourceUrl = hashIdx === -1 ? ref : ref.slice(0, hashIdx);
    const fragment = hashIdx === -1 ? '#' : ref.slice(hashIdx);
    let resource = null;
    function find(v) {
      if (resource || !v || typeof v !== 'object') return;
      if (v.$id === resourceUrl) { resource = v; return; }
      for (const c of Object.values(v)) find(c);
    }
    find(root);
    return resource ? resolveRef(resource, fragment) : undefined;
  }

  // Strip $ref and $id before deep-comparing resolved nodes: $refs differ only
  // in spelling (root-anchored vs embedded-resource URI) and $id is presentation
  // metadata. Constraints (type, required, properties, $defs values) must be equal.
  function extractConstraints(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    const out = {};
    for (const [k, val] of Object.entries(v)) {
      if (k === '$ref' || k === '$id') continue;
      out[k] = Array.isArray(val) ? val.map(extractConstraints) : extractConstraints(val);
    }
    return out;
  }

  function collectRefs(schema) {
    const refs = [];
    function walk(v) {
      if (!v || typeof v !== 'object') return;
      if (typeof v.$ref === 'string') refs.push(v.$ref);
      for (const c of Object.values(v)) walk(c);
    }
    walk(schema);
    return refs;
  }

  try {
    const rootPath = path.join(tmpDir, 'media-buy/root.json');
    const projNoRewrite = projectSourceSchema(
      readJson(rootPath), rootPath, tmpDir, '3.2.1', 'media-buy/root.json', 'full',
      undefined, false, false,
    );
    const projWithRewrite = projectSourceSchema(
      readJson(rootPath), rootPath, tmpDir, '3.2.1', 'media-buy/root.json', 'full',
      undefined, false, true,
    );

    assert.deepEqual(collectExternalRefs(projWithRewrite), [], 'no external refs after rewrite');
    assertLocalRefsResolve(projWithRewrite);

    // Every $id in $defs must be preserved unchanged
    const defsNoRewrite = projNoRewrite.$defs || {};
    const defsWithRewrite = projWithRewrite.$defs || {};
    for (const [key, def] of Object.entries(defsNoRewrite)) {
      assert.equal(
        defsWithRewrite[key]?.$id,
        def.$id,
        `$id must be preserved for def ${key}`,
      );
    }
    assert.equal(projWithRewrite.$id, projNoRewrite.$id, 'root $id preserved');

    const projRootId = projNoRewrite.$id;
    const rootRefPrefix = `${projRootId}#/$defs/`;
    const alphaDef = defsWithRewrite['external:core/alpha.json'];
    assert.ok(alphaDef && typeof alphaDef.$id === 'string', 'alpha def has $id');
    const alphaId = alphaDef.$id;

    // --- Old/new target-equivalence: plain ref to alpha ---
    // beta.$defs should not contain properties (beta is the bundled sub-schema in $defs);
    // access beta via projNoRewrite.$defs['external:core/beta.json'].properties.item
    const betaNoRewrite = defsNoRewrite['external:core/beta.json'];
    const betaWithRewrite = defsWithRewrite['external:core/beta.json'];
    const oldPlainRef = betaNoRewrite?.properties?.item?.$ref;
    const newPlainRef = betaWithRewrite?.properties?.item?.$ref;
    assert.ok(typeof oldPlainRef === 'string' && oldPlainRef.startsWith(rootRefPrefix),
      'old beta.item ref is root-anchored');
    assert.equal(newPlainRef, alphaId, 'new beta.item ref is alphaId (embedded-resource URI)');
    const oldPlainTarget = resolveRef(projNoRewrite, oldPlainRef);
    const newPlainTarget = resolveRef(projWithRewrite, newPlainRef);
    assert.ok(oldPlainTarget !== undefined, 'old plain ref resolves');
    assert.ok(newPlainTarget !== undefined, 'new plain ref resolves');
    assert.deepEqual(
      extractConstraints(oldPlainTarget),
      extractConstraints(newPlainTarget),
      'old and new plain refs resolve to identical constraints',
    );

    // --- Old/new target-equivalence: fragment-subpath ref to alpha#/definitions/Label ---
    const oldFragRef = betaNoRewrite?.properties?.lbl?.$ref;
    const newFragRef = betaWithRewrite?.properties?.lbl?.$ref;
    const expectedFragRef = `${alphaId}#/$defs/Label`;
    assert.ok(typeof oldFragRef === 'string' && oldFragRef.startsWith(rootRefPrefix),
      'old beta.lbl ref is root-anchored');
    assert.equal(newFragRef, expectedFragRef, 'new beta.lbl ref is alphaId#/$defs/Label');
    const oldFragTarget = resolveRef(projNoRewrite, oldFragRef);
    const newFragTarget = resolveRef(projWithRewrite, newFragRef);
    assert.ok(oldFragTarget !== undefined, 'old fragment ref resolves');
    assert.ok(newFragTarget !== undefined, 'new fragment ref resolves');
    assert.deepEqual(oldFragTarget, newFragTarget, 'old and new fragment refs resolve to identical node');

    // --- Fail-closed: no $id → ref stays root-anchored ---
    const oldNoidRef = betaNoRewrite?.properties?.nitem?.$ref;
    const newNoidRef = betaWithRewrite?.properties?.nitem?.$ref;
    assert.ok(typeof oldNoidRef === 'string' && oldNoidRef.startsWith(rootRefPrefix), 'old noid ref is root-anchored');
    assert.equal(oldNoidRef, newNoidRef, 'noid ref unchanged (no $id)');

    // --- Fail-closed: duplicate $id → ref stays root-anchored ---
    const oldDupRef = betaNoRewrite?.properties?.ditem?.$ref;
    const newDupRef = betaWithRewrite?.properties?.ditem?.$ref;
    assert.ok(typeof oldDupRef === 'string' && oldDupRef.startsWith(rootRefPrefix), 'old dup-a ref is root-anchored');
    assert.equal(oldDupRef, newDupRef, 'dup-a ref unchanged (duplicate $id)');

    // --- Fail-closed: fragment in $id → ref stays root-anchored ---
    const oldAnchoredRef = betaNoRewrite?.properties?.aitem?.$ref;
    const newAnchoredRef = betaWithRewrite?.properties?.aitem?.$ref;
    assert.ok(typeof oldAnchoredRef === 'string' && oldAnchoredRef.startsWith(rootRefPrefix),
      'old anchored ref is root-anchored');
    assert.equal(oldAnchoredRef, newAnchoredRef, 'anchored ref unchanged (fragment $id)');

    // Confirm all remaining root-anchored refs belong only to the ambiguous targets
    const remainingRootAnchoredKeys = collectRefs(projWithRewrite)
      .filter(r => r.startsWith(rootRefPrefix))
      .map(r => r.slice(rootRefPrefix.length).split('/')[0].replace(/~1/g, '/').replace(/~0/g, '~'));
    for (const key of remainingRootAnchoredKeys) {
      assert.ok(
        key === 'external:core/noid.json'
        || key.startsWith('external:core/dup-')
        || key === 'external:core/anchored.json',
        `unexpected root-anchored ref remains for ${key}`,
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('rewriteEmbeddedResourceRefs unit: root-$id collision causes projection to throw', () => {
  // A bundled def whose $id matches the root projection $id corrupts assertLocalRefsResolve's
  // resources map (both nodes compete for the same key). Cross-def fragment refs (rootId#/$defs/...)
  // then resolve from the wrong node and projectSourceSchema throws, confirming the collision
  // guard (defSchema.$id !== rootId) is never silently bypassed.
  const collTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-collision-test-'));
  try {
    fs.mkdirSync(path.join(collTmpDir, 'core'));
    // alpha.json: has internal definitions — bundling beta's fragment ref to it creates
    // rootId#/$defs/external:core~1alpha.json/$defs/Label cross-def refs in the projection.
    fs.writeFileSync(path.join(collTmpDir, 'core/alpha.json'), JSON.stringify({
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: '/schemas/core/alpha.json',
      type: 'object',
      definitions: { Label: { type: 'string' } },
    }));
    // beta.json: references alpha with a fragment path AND the collision dep. This makes
    // beta the bundled sub-schema that emits both the cross-def fragment ref (which exercises
    // the resources map) and a cross-def ref to the collision dep (which reaches the guard).
    const depDir = path.join(collTmpDir, '3.2.1', 'mcp', MCP_PROTOCOL_VERSION);
    fs.mkdirSync(depDir, { recursive: true });
    fs.writeFileSync(path.join(depDir, 'coll-root.json'), JSON.stringify({
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: `/schemas/3.2.1/mcp/${MCP_PROTOCOL_VERSION}/coll-root.json`,
      type: 'null',
    }));
    fs.writeFileSync(path.join(collTmpDir, 'core/beta.json'), JSON.stringify({
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: '/schemas/core/beta.json',
      type: 'object',
      properties: {
        lbl: { $ref: '/schemas/core/alpha.json#/definitions/Label' },
        c: { $ref: `/schemas/3.2.1/mcp/${MCP_PROTOCOL_VERSION}/coll-root.json` },
      },
    }));
    // Root: only references beta. Beta pulls in both alpha and the collision dep.
    fs.writeFileSync(path.join(collTmpDir, 'coll-root.json'), JSON.stringify({
      $schema: 'http://json-schema.org/draft-07/schema#',
      $id: '/schemas/media-buy/coll-root.json',
      type: 'object',
      properties: { b: { $ref: '/schemas/core/beta.json' } },
    }));
    const collSchemaPath = path.join(collTmpDir, 'coll-root.json');
    assert.throws(
      () => projectSourceSchema(
        readJson(collSchemaPath), collSchemaPath, collTmpDir, '3.2.1', 'coll-root.json',
        'full', undefined, false, true,
      ),
      /Unresolved local \$ref/,
      'schema where bundled def $id === root projection $id must throw',
    );
  } finally {
    fs.rmSync(collTmpDir, { recursive: true, force: true });
  }
});

for (const [relativePath, expectedDefinition] of [
  ['compliance/comply-test-controller-request.json', 'external:core/product.json'],
  ['media-buy/get-products-response.json', 'external:core/product.json'],
]) {
  test(`${relativePath} uses embedded-resource refs without long root-anchored pointers`, () => {
    // Regression for #8041: cross-definition refs within bundled sub-schemas must
    // use each embedded resource's own canonical $id URL, not the long
    // rootId#/$defs/key form. This ensures additive Product growth (new fields on
    // product.json) adds bytes only to the single shared definition and does not
    // balloon ref strings throughout the schema.
    const schemaPath = path.join(PROJECTION_DIR, relativePath);
    assert.ok(fs.existsSync(schemaPath), `${relativePath} projected schema must exist`);
    const projected = readJson(schemaPath);

    const rootId = projected.$id;
    assert.ok(typeof rootId === 'string' && rootId.startsWith('https://'), 'projected schema has absolute $id');

    // No cross-def ref should use the root schema URL as a base (long-pointer form)
    const rootRefPrefix = `${rootId}#/$defs/`;
    function walkAllRefs2(value, visit) {
      if (!value || typeof value !== 'object') return;
      if (typeof value.$ref === 'string') visit(value.$ref);
      for (const child of Object.values(value)) walkAllRefs2(child, visit);
    }
    const longRefs = [];
    walkAllRefs2(projected, ref => { if (ref.startsWith(rootRefPrefix)) longRefs.push(ref); });
    assert.deepEqual(longRefs, [], `${longRefs.length} root-anchored cross-def refs remain; expected 0`);

    const defs = projected.$defs || {};

    // The shared product/package graph retains its canonical $id.
    // compactDraft07Schema deduplicates by resolved file path, so each external
    // schema appears at most once; the meaningful invariant is that the product
    // graph is present and its $id is preserved (no stripping by the rewrite).
    assert.ok(Object.hasOwn(defs, expectedDefinition), `${expectedDefinition} is a shared def in $defs`);
    const productDef = defs[expectedDefinition];
    assert.ok(
      typeof productDef.$id === 'string' && productDef.$id.startsWith('https://'),
      `${expectedDefinition} retains its canonical $id`,
    );
    assert.ok(
      typeof productDef.properties === 'object' || typeof productDef.allOf !== 'undefined',
      `${expectedDefinition} contains its full schema (not a stub)`,
    );

    // Cross-def refs must now be embedded-resource canonical $id URLs
    const embeddedIds = new Set(
      Object.values(defs)
        .filter(d => d && typeof d.$id === 'string')
        .map(d => d.$id.split('#')[0])
    );
    const allEmbeddedRefs = [];
    walkAllRefs2(projected, ref => {
      const base = ref.split('#')[0];
      if (base.startsWith('https://') && embeddedIds.has(base)) allEmbeddedRefs.push(ref);
    });
    assert.ok(
      allEmbeddedRefs.length > 100,
      `expected >100 embedded-resource refs, saw ${allEmbeddedRefs.length}`,
    );

    // All $id values are preserved on every def (no stripping)
    for (const [key, def] of Object.entries(defs)) {
      assert.ok(
        !key.startsWith('external:') || (def && typeof def.$id === 'string'),
        `external def ${key} must retain its $id`,
      );
    }
  });
}

test('generated production profile exposes the active 3.2 surface without compliance annotations', () => {
  assert.ok(fs.existsSync(PRODUCTION_PROFILE_DIR), 'production profile is missing');
  const canonicalManifest = readJson(path.join(LATEST_DIR, 'manifest.json'));
  const profile = readJson(path.join(PRODUCTION_PROFILE_DIR, 'manifest.json'));

  assert.equal(profile.profile, 'production');
  assert.equal(profile.surface_version, ACTIVE_SURFACE_VERSION);
  assert.equal(profile.annotation_mode, 'structural');
  assert.equal(profile.complete_discovery_projection, '../../manifest.json');
  assert.equal(profile.canonical_wire_manifest, '../../../../manifest.json');
  assert.deepEqual(profile.filters, {
    exclude_protocols: ['compliance'],
    exclude_deprecated: true,
  });

  const expectedTools = Object.entries(canonicalManifest.tools)
    .filter(([, tool]) => tool.protocol !== 'compliance')
    .filter(([, tool]) => !tool.added_in || tool.added_in <= profile.surface_version)
    .filter(([, tool]) => !tool.deprecated_in || tool.deprecated_in > profile.surface_version)
    .map(([toolName]) => toolName)
    .sort();
  assert.deepEqual(Object.keys(profile.tools).sort(), expectedTools);
  assert.ok(!profile.tools.comply_test_controller);
  assert.ok(!profile.tools.get_products);
  assert.ok(!profile.tools.list_creative_formats);
  for (const [toolName, tool] of Object.entries(profile.tools)) {
    assert.equal(tool.protocol, canonicalManifest.tools[toolName].protocol);
    assert.notEqual(tool.protocol, 'compliance');
  }

  let profileBytes = 0;
  let canonicalBytes = 0;
  const seen = new Set();
  for (const tool of Object.values(profile.tools)) {
    for (const field of ['inputSchema', 'outputSchema']) {
      if (seen.has(tool[field])) continue;
      seen.add(tool[field]);
      profileBytes += fs.statSync(path.join(PRODUCTION_PROFILE_DIR, tool[field])).size;
      canonicalBytes += fs.statSync(path.join(PROJECTION_DIR, tool[field])).size;
    }
  }
  assert.ok(profileBytes < canonicalBytes * 0.65, `${profileBytes} should be materially smaller than ${canonicalBytes}`);
});

test('runtime selection fails closed on unknown, unimplemented, and production-only capability claims', () => {
  const manifest = readJson(path.join(LATEST_DIR, 'manifest.json'));
  const implementedTools = ['get_adcp_capabilities', 'list_products'];

  assert.deepEqual(selectRuntimeToolNames(manifest, { implementedTools }), implementedTools);
  assert.deepEqual(selectRuntimeToolNames(manifest, {
    implementedTools,
    capabilityProtocols: [],
    capabilityTools: [],
  }), []);
  assert.throws(
    () => selectRuntimeToolNames(manifest, {
      implementedTools,
      capabilityTools: ['request_proposals'],
    }),
    /advertises unimplemented tool request_proposals/
  );
  assert.throws(
    () => selectRuntimeToolNames(manifest, {
      implementedTools: [...implementedTools, 'not_an_adcp_tool'],
    }),
    /unknown tool not_an_adcp_tool/
  );
  assert.throws(
    () => selectRuntimeToolNames(manifest, {
      implementedTools: ['comply_test_controller'],
      capabilityTools: ['comply_test_controller'],
    }),
    /cannot select compliance tool/
  );
});

test('representative capability-selected media-buy runtime exposes only selected input schemas', () => {
  const canonicalManifest = readJson(path.join(LATEST_DIR, 'manifest.json'));
  const productionManifest = readJson(path.join(PRODUCTION_PROFILE_DIR, 'manifest.json'));
  const selectedToolNames = selectRuntimeToolNames(canonicalManifest, {
    implementedTools: MCP_ROLE_PROFILE_TOOLS['media-buy'],
    capabilityProtocols: ['media_buy'],
    capabilityTools: ['get_adcp_capabilities', 'get_task_status'],
  });

  assert.ok(selectedToolNames.includes('list_products'));
  assert.ok(selectedToolNames.includes('request_proposals'));
  assert.ok(selectedToolNames.includes('get_adcp_capabilities'));
  assert.ok(selectedToolNames.includes('get_task_status'));
  assert.ok(!selectedToolNames.includes('sync_creatives'));
  assert.ok(!selectedToolNames.includes('sync_accounts'));
  assert.ok(
    selectedToolNames.length < Object.keys(productionManifest.tools).length / 3,
    `${selectedToolNames.length} selected tools should be materially fewer than `
      + `${Object.keys(productionManifest.tools).length} production tools`
  );

  const runtimeTools = buildRuntimeToolsList(
    productionManifest,
    selectedToolNames,
    relativePath => readJson(path.join(PRODUCTION_PROFILE_DIR, relativePath))
  );
  assert.deepEqual(runtimeTools.map(tool => tool.name), selectedToolNames);
  for (const tool of runtimeTools) {
    assert.equal(tool.description, canonicalManifest.tools[tool.name].summary);
    assert.ok(tool.description.length > 0);
    assert.equal(tool.inputSchema['x-tool-summary'], undefined);
    assert.equal(tool.outputSchema, undefined);
    assert.equal(tool.inputSchema.$schema, JSON_SCHEMA_2020_12);
    assert.deepEqual(collectExternalRefs(tool.inputSchema), []);
    for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
      assert.equal(tool.inputSchema[keyword], undefined, `${tool.name} exposes root ${keyword}`);
    }
  }

  const storyboardFixtures = collectStoryboardRequestFixtures();
  const draft07 = createValidator(AjvDraft07);
  const draft2020 = createValidator(Ajv2020);
  let parityCases = 0;
  for (const toolName of selectedToolNames) {
    const sourceRelativePath = canonicalManifest.tools[toolName].request_schema;
    const fixtures = storyboardFixtures.get(sourceRelativePath) || [];
    if (fixtures.length === 0) continue;
    const sourcePath = path.join(SOURCE_DIR, sourceRelativePath);
    const sourceSchema = readJson(sourcePath);
    const compactSource = compactDraft07Schema(sourceSchema, sourcePath, SOURCE_DIR);
    const projectedSchema = runtimeTools.find(tool => tool.name === toolName).inputSchema;
    const validateSource = draft07.compile(compactSource);
    const validateProjected = draft2020.compile(projectedSchema);
    for (const [index, fixture] of fixtures.entries()) {
      if (isExactRevisionRootConstraintDeferral(sourceRelativePath, fixture)) {
        assert.equal(validateSource(fixture), false,
          `${toolName} fixture ${index} must reject mixed exact-read selectors at canonical call validation`);
        assert.equal(validateProjected(fixture), true,
          `${toolName} fixture ${index} intentionally defers its root selector constraint in MCP discovery`);
        parityCases++;
        continue;
      }
      assert.equal(
        validateProjected(fixture),
        validateSource(fixture),
        `${toolName} runtime projection changed storyboard fixture ${index}`
      );
      parityCases++;
    }
  }
  assert.ok(parityCases >= 25, `expected at least 25 selected-schema parity cases, saw ${parityCases}`);
});

test('generated role profiles are host-compatible discovery catalogs with bounded model-context views', () => {
  const canonicalManifest = readJson(path.join(LATEST_DIR, 'manifest.json'));

  for (const profileName of Object.keys(MCP_ROLE_PROFILE_TOOLS)) {
    const expectedTools = mcpRoleProfileTools(profileName, ACTIVE_SURFACE_VERSION);
    const profileDir = path.join(PROJECTION_DIR, 'profiles', profileName);
    const modelContextDir = path.join(profileDir, 'model-context');
    const profile = readJson(path.join(profileDir, 'manifest.json'));
    const modelContext = readJson(path.join(modelContextDir, 'manifest.json'));

    assert.equal(profile.profile, profileName);
    assert.equal(profile.profile_kind, 'active-role-catalog');
    assert.equal(profile.surface_version, ACTIVE_SURFACE_VERSION);
    assert.equal(profile.compatibility_scope, mcpRoleProfileCompatibilityScope(ACTIVE_SURFACE_VERSION));
    assert.equal(profile.annotation_mode, 'structural');
    assert.deepEqual(profile.schema_fields, ['inputSchema', 'outputSchema']);
    assert.deepEqual(profile.filters, {
      include_tools: expectedTools,
      exclude_deprecated: true,
    });
    assert.equal(profile.complete_discovery_projection, '../../manifest.json');
    assert.equal(profile.canonical_wire_manifest, '../../../../manifest.json');
    assert.deepEqual(Object.keys(profile.tools).sort(), [...expectedTools].sort());

    assert.equal(modelContext.profile, profileName);
    assert.equal(modelContext.view, 'client-prompt-inputs');
    assert.equal(modelContext.annotation_mode, 'model-context');
    assert.equal(modelContext.discovery_profile, '../manifest.json');
    assert.equal(
      path.resolve(modelContextDir, modelContext.discovery_profile),
      path.join(profileDir, 'manifest.json')
    );
    assert.equal(modelContext.complete_discovery_projection, '../../../manifest.json');
    assert.equal(modelContext.canonical_wire_manifest, '../../../../../manifest.json');
    assert.deepEqual(modelContext.schema_fields, ['inputSchema']);
    assert.deepEqual(Object.keys(modelContext.tools).sort(), [...expectedTools].sort());

    const expectedOverrides = Object.fromEntries(
      MCP_ROLE_PROFILE_TASK_RESULT_OVERRIDES[profileName].map(taskType => [
        taskType,
        canonicalManifest.task_result_resolution.terminal_schema_overrides[taskType],
      ])
    );
    assert.deepEqual(profile.task_result_resolution, {
      discriminator_field: 'task_type',
      terminal_schema_pointer_template: '/tools/{task_type}/outputSchema',
      terminal_schema_overrides: expectedOverrides,
    });
    for (const relativePath of Object.values(expectedOverrides)) {
      assert.ok(fs.existsSync(path.join(profileDir, relativePath)));
    }
    assert.equal(modelContext.task_result_resolution, undefined);

    let modelContextBytes = 0;
    for (const toolName of expectedTools) {
      const fullTool = profile.tools[toolName];
      const modelTool = modelContext.tools[toolName];
      assert.ok(canonicalManifest.tools[toolName].summary, `${toolName} must provide a runtime summary`);
      assert.ok(
        canonicalManifest.tools[toolName].summary.length <= 160,
        `${toolName} runtime summary must stay concise`
      );
      assert.equal(fullTool.summary, canonicalManifest.tools[toolName].summary);
      assert.equal(modelTool.summary, fullTool.summary);
      assert.equal(fullTool.protocol, canonicalManifest.tools[toolName].protocol);
      assert.equal(modelTool.protocol, fullTool.protocol);
      assert.equal(modelTool.inputSchema, fullTool.inputSchema);
      assert.equal(modelTool.outputSchema, undefined);
      assert.ok(fs.existsSync(path.join(profileDir, fullTool.inputSchema)));
      assert.ok(fs.existsSync(path.join(profileDir, fullTool.outputSchema)));
      const discoveryInput = readJson(path.join(profileDir, fullTool.inputSchema));
      for (const keyword of ['allOf', 'anyOf', 'oneOf']) {
        assert.equal(discoveryInput[keyword], undefined, `${profileName}.${toolName} exposes root ${keyword}`);
      }
      const modelInputPath = path.join(modelContextDir, modelTool.inputSchema);
      assert.ok(fs.existsSync(modelInputPath));
      modelContextBytes += Buffer.byteLength(JSON.stringify(readJson(modelInputPath)));
    }
    const modelContextBudgetKib = MODEL_CONTEXT_BUDGET_KIB[profileName];
    assert.ok(modelContextBudgetKib, `missing model-context budget for ${profileName}`);
    assert.ok(
      modelContextBytes < modelContextBudgetKib * 1024,
      `${profileName} model-context inputs exceed ${modelContextBudgetKib} KiB: ${modelContextBytes}`
    );
  }

  const mediaBuyTools = new Set(mcpRoleProfileTools('media-buy', ACTIVE_SURFACE_VERSION));
  const activeMediaBuyTools = Object.entries(canonicalManifest.tools)
    .filter(([, tool]) => tool.protocol === 'media-buy')
    // Tools added for the next minor join the role catalog when the package
    // enters that line; the build rejects inactive tools in role profiles.
    .filter(([, tool]) => !tool.added_in || semver.lte(tool.added_in, ACTIVE_SURFACE_VERSION))
    .filter(([, tool]) => !tool.deprecated_in || semver.gt(tool.deprecated_in, ACTIVE_SURFACE_VERSION))
    .map(([toolName]) => toolName)
    .filter(toolName => toolName !== 'build_creative');
  for (const toolName of activeMediaBuyTools) assert.ok(mediaBuyTools.has(toolName), toolName);
  assert.ok(mediaBuyTools.has('get_principal'));
  assert.ok(mediaBuyTools.has('sync_principal'));
  assert.ok(mediaBuyTools.has('sync_creatives'));
  assert.ok(mediaBuyTools.has('sync_governance'));
  assert.ok(mediaBuyTools.has('provide_performance_feedback'));
  assert.ok(!mediaBuyTools.has('build_creative'));
  for (const compatibilityFacade of ['get_products', 'create_media_buy', 'update_media_buy']) {
    assert.ok(!mediaBuyTools.has(compatibilityFacade));
    assert.ok(canonicalManifest.tools[compatibilityFacade].deprecated_in);
  }

  const creativeTools = new Set(MCP_ROLE_PROFILE_TOOLS.creative);
  const activeCreativeTools = Object.entries(canonicalManifest.tools)
    .filter(([, tool]) => tool.protocol === 'creative')
    .filter(([, tool]) => !tool.deprecated_in || semver.gt(tool.deprecated_in, ACTIVE_SURFACE_VERSION))
    .map(([toolName]) => toolName);
  for (const toolName of activeCreativeTools) assert.ok(creativeTools.has(toolName), toolName);
  assert.ok(creativeTools.has('build_creative'));
  assert.ok(creativeTools.has('sync_catalogs'));
  assert.ok(creativeTools.has('sync_creatives'));
  assert.ok(!creativeTools.has('list_products'));
});

test('no projection carries the annotations the schema lints read', () => {
  const found = [];
  (function visitDir(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visitDir(full);
      else if (entry.name.endsWith('.json')) {
        (function visit(node, pointer) {
          if (Array.isArray(node)) { node.forEach((child, i) => visit(child, `${pointer}/${i}`)); return; }
          if (!node || typeof node !== 'object') return;
          for (const key of ['x-concept', 'x-entity']) {
            if (key in node) found.push(`${path.relative(PROJECTION_DIR, full)}#${pointer} ${key}`);
          }
          for (const [key, child] of Object.entries(node)) {
            if (key !== 'const' && key !== 'default' && key !== 'enum' && key !== 'examples') visit(child, `${pointer}/${key}`);
          }
        })(readJson(full), '');
      }
    }
  })(PROJECTION_DIR);
  assert.deepEqual(found.slice(0, 5), [], `${found.length} projected nodes carry x-concept or x-entity`);
});

