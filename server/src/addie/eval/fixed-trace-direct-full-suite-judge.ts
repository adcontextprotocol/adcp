import { createHash } from 'node:crypto';
import { collectModelResponse, InvalidModelEventStreamError } from '../model-providers/events.js';
import type { ModelFinishReason, ModelOutputSchema, ModelProvider, ModelProviderId, ModelReasoningEffort, ModelRequest, ModelResponse, ModelUsage } from '../model-providers/model-provider.js';
import { datedPricingProfileForFixedTraceAt, datedPricingProfileIdentity } from './dated-pricing-cohort.js';
import { fixedTraceDirectFullSuiteResponsePricingPolicy, fixedTraceEstimatedCostUsd, fixedTraceResponseUsesPricingPolicy } from './fixed-trace-budget.js';
import { assertFixedTraceBlindedModelJudgePacket } from './fixed-trace-model-judge-control-plane.js';
import type { FixedTraceCompletedJudgeSummary } from './fixed-trace-judge.js';
import type { FixedTraceProviderStageConfig } from './fixed-trace-runner.js';
import type { FixedTraceCase, FixedTraceObservation } from './fixed-trace-suite.js';

/**
 * The direct full-suite judge's own prompt/config version. v3 (#9446) keeps
 * the v2 blinded packet and pass/fail semantics but no longer discards a
 * schema-valid verdict whose `finding` runs past 240 characters: Anthropic's
 * structured outputs do not enforce `maxLength`, so Haiku 4.5 returned valid
 * verdicts that v2's parser rejected. v2 judge scores are not comparable with
 * v3 ones. Other fixed-trace protocols keep their own v2 constant.
 */
export const FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_PROMPT_VERSION = 'addie-fixed-trace-blinded-judge-v3';

/** Longest `finding` kept in an artifact; a longer one is cut, not rejected. */
export const FIXED_TRACE_DIRECT_FULL_SUITE_MAX_FINDING_CHARS = 240;

/** Above this share of malformed verdicts a judge's coverage needs attention. */
export const FIXED_TRACE_DIRECT_FULL_SUITE_MALFORMED_ALERT_RATE = 0.05;

export const FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA: ModelOutputSchema = Object.freeze({
  name: 'addie_fixed_trace_blinded_judgment_v3',
  description: 'A blinded fixed-trace judgment.',
  strict: true,
  schema: {
    type: 'object', additionalProperties: false,
    required: ['pass', 'finding'] as string[],
    properties: {
      pass: { type: 'boolean', description: 'True only if the candidate output satisfies the task and scoring context.' },
      // Providers whose grammar enforces `maxLength` stop here; the parser cuts
      // for the rest. The description carries the limit to every model.
      finding: { type: 'string', maxLength: FIXED_TRACE_DIRECT_FULL_SUITE_MAX_FINDING_CHARS, description: 'One sentence, at most 240 characters, naming the decisive reason.' },
    },
  },
});

/**
 * Content-free reasons a dispatched, settled verdict was not usable. None of
 * them carries model or message text, so they are safe in artifacts.
 */
export type FixedTraceDirectFullSuiteMalformedReason =
  | 'truncated'
  | 'refused'
  | 'unexpected_finish'
  | 'empty'
  | 'fenced_json'
  | 'not_json'
  | 'not_object'
  | 'schema_mismatch:pass'
  | 'schema_mismatch:finding'
  | 'schema_mismatch:extra_key';

export type FixedTraceDirectFullSuiteVerdictParse =
  | Readonly<{ ok: true; pass: boolean; finding: string; findingTruncated: boolean }>
  | Readonly<{ ok: false; reason: FixedTraceDirectFullSuiteMalformedReason }>;

function capFinding(finding: string): { finding: string; truncated: boolean } {
  if (finding.length <= FIXED_TRACE_DIRECT_FULL_SUITE_MAX_FINDING_CHARS) return { finding, truncated: false };
  let cut = finding.slice(0, FIXED_TRACE_DIRECT_FULL_SUITE_MAX_FINDING_CHARS);
  // Never leave half of a surrogate pair at the cut.
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return { finding: cut, truncated: true };
}

/**
 * Strict v3 verdict parser. The judge requests constrained JSON, so only the
 * exact `{pass, finding}` object is a verdict: prose, fenced JSON, other keys
 * or other types are classified, never coerced. The one tolerance is length,
 * which not every provider's grammar enforces.
 */
export function parseFixedTraceDirectFullSuiteVerdict(
  value: string,
  finishReason: ModelFinishReason,
): FixedTraceDirectFullSuiteVerdictParse {
  const malformed = (reason: FixedTraceDirectFullSuiteMalformedReason) => Object.freeze({ ok: false as const, reason });
  if (finishReason === 'length') return malformed('truncated');
  if (finishReason === 'refusal') return malformed('refused');
  if (finishReason !== 'stop') return malformed('unexpected_finish');
  const trimmed = value.trim();
  if (!trimmed) return malformed('empty');
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const fenced = /^```(?:json)?[ \t]*\n([\s\S]*?)\n?```$/i.exec(trimmed);
    if (fenced) {
      try {
        JSON.parse(fenced[1]!);
        return malformed('fenced_json');
      } catch { /* neither form is JSON */ }
    }
    return malformed('not_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return malformed('not_object');
  const record = parsed as Record<string, unknown>;
  if (typeof record.pass !== 'boolean') return malformed('schema_mismatch:pass');
  if (typeof record.finding !== 'string') return malformed('schema_mismatch:finding');
  if (Object.keys(record).some((key) => key !== 'pass' && key !== 'finding')) return malformed('schema_mismatch:extra_key');
  const capped = capFinding(record.finding);
  return Object.freeze({ ok: true as const, pass: record.pass, finding: capped.finding, findingTruncated: capped.truncated });
}

/** Whole-cell admission counts each blinded judge request at this hard ceiling. */
export const FIXED_TRACE_DIRECT_FULL_SUITE_MAX_JUDGE_PREPARED_REQUEST_BYTES = 65_536;

export interface FixedTraceDirectFullSuiteJudgment {
  readonly traceId: string;
  readonly judgeProvider: ModelProviderId;
  readonly judgeModel: string;
  readonly status: 'pass' | 'fail' | 'missing' | 'malformed' | 'timeout_after_dispatch' | 'unknown_exposure' | 'not_dispatched_budget';
  readonly finding: string | null;
  /** True when the verdict's finding was cut to the 240-character cap. */
  readonly findingTruncated: boolean;
  /** Content-free cause; non-null exactly when `status` is `malformed`. */
  readonly malformedReason: FixedTraceDirectFullSuiteMalformedReason | null;
  readonly latencyMs: number;
  readonly estimatedCostUsd: number | null;
  readonly requestedProvider: ModelProviderId;
  readonly requestedModel: string;
  readonly requestedReasoningEffort: FixedTraceDirectFullSuiteJudgeEffort;
  readonly returnedProvider: ModelProviderId | null;
  readonly returnedModel: string | null;
  /** The normalized provider response has no effort field; never fabricate one. */
  readonly returnedReasoningEffort: null;
  /** All four categories are normalized to explicit non-negative integers. */
  readonly usage: ModelUsage | null;
  readonly finishReason: ModelFinishReason | null;
  readonly providerFinishReason: string | null;
  readonly promptSha256: string;
  /** Hash of the exact invocation admitted at the SDK dispatch boundary. */
  readonly providerRequestSha256: string | null;
  readonly promptConfigVersion: string;
  readonly judgeConfigSha256: string;
  readonly pricingProfileId: string;
  readonly pricingProfileSha256: string;
  readonly pricingSource: string;
  readonly pricingPolicy: Readonly<{
    expectedProvider: ModelProviderId;
    expectedModel: string;
    modelResolutionPolicy: string;
  }>;
  readonly dispatched: boolean;
  /** Settlement classification independent of verdict parsing. */
  readonly exposure: 'settled' | 'unknown' | 'not_dispatched';
}

function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function snapshotUsage(usage: unknown): ModelUsage | null {
  if (!usage || typeof usage !== 'object') return null;
  const record = usage as Record<string, unknown>;
  // Input/output are required normalized adapter evidence. Cache categories
  // are normalized to zero only when the adapter does not expose them.
  const inputTokens = record.inputTokens;
  const outputTokens = record.outputTokens;
  const cacheReadTokens = record.cacheReadTokens ?? 0;
  const cacheWriteTokens = record.cacheWriteTokens ?? 0;
  if (![inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens].every((entry) => Number.isSafeInteger(entry) && (entry as number) >= 0)) return null;
  return Object.freeze({
    inputTokens: inputTokens as number, outputTokens: outputTokens as number,
    cacheReadTokens: cacheReadTokens as number, cacheWriteTokens: cacheWriteTokens as number,
  });
}

/**
 * One judge per provider; a candidate is judged by the two other providers.
 * Google moved off Gemini 3.7 Flash, which Google now serves as 3.8 and which
 * therefore fails the exact returned-identity check, to the exact 3.8 model.
 */
export const FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS = Object.freeze({
  anthropic: 'claude-haiku-4-5',
  google: 'gemini-3.8-flash',
  openai: 'gpt-5.6-luna',
} as const satisfies Record<ModelProviderId, string>);

export type FixedTraceDirectFullSuiteJudgeEffort = Extract<ModelReasoningEffort, 'provider_default' | 'low'>;

/**
 * Gemini 3 counts thinking against `maxOutputTokens` and cannot turn it off,
 * so its judge asks for the lowest thinking level to keep the 300-token
 * verdict cap usable. The other judges keep their provider defaults.
 */
const JUDGE_EFFORTS: Readonly<Record<ModelProviderId, FixedTraceDirectFullSuiteJudgeEffort>> = Object.freeze({
  anthropic: 'provider_default',
  google: 'low',
  openai: 'provider_default',
});

function judgePrompt(): string {
  return `${FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_PROMPT_VERSION}: Judge the candidate output only against the supplied task and scoring context. Return only the JSON object the schema requires: "pass" (a boolean) and "finding" (one sentence of at most 240 characters naming the decisive reason). Do not infer any candidate identity.`;
}

function judgeReasoning(effort: FixedTraceDirectFullSuiteJudgeEffort): Pick<ModelRequest, 'reasoning'> {
  return effort === 'provider_default' ? {} : { reasoning: { effort } };
}

export interface FixedTraceDirectFullSuiteJudgePlan {
  readonly provider: ModelProviderId;
  readonly model: string;
  readonly reasoningEffort: FixedTraceDirectFullSuiteJudgeEffort;
  readonly maxOutputTokens: 300;
  readonly timeoutMs: 30_000;
  readonly maxIterations: 1;
  readonly transportRetries: 0;
  readonly samplingMode: 'provider_no_sampling_control';
  readonly temperature: null;
  readonly promptConfigVersion: string;
  readonly promptSha256: string;
  readonly outputSchemaSha256: string;
  readonly judgeConfigSha256: string;
  readonly pricingProfileId: string;
  readonly pricingProfileSha256: string;
  readonly pricingSource: string;
  readonly pricingPolicy: Readonly<{
    expectedProvider: ModelProviderId;
    expectedModel: string;
    modelResolutionPolicy: string;
  }>;
}

/** Immutable judge controls used both in the outer plan and every judgment. */
export function fixedTraceDirectFullSuiteJudgePlan(provider: ModelProviderId): FixedTraceDirectFullSuiteJudgePlan {
  const model = FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS[provider];
  const pricing = datedPricingProfileForFixedTraceAt(provider, model);
  if (!pricing) throw new Error('Fixed trace direct full-suite judge pricing is unavailable');
  const policy = fixedTraceDirectFullSuiteResponsePricingPolicy(provider, model, pricing);
  const base = {
    provider, model, reasoningEffort: JUDGE_EFFORTS[provider],
    maxOutputTokens: 300 as const, timeoutMs: 30_000 as const, maxIterations: 1 as const,
    transportRetries: 0 as const, samplingMode: 'provider_no_sampling_control' as const, temperature: null,
    promptConfigVersion: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_PROMPT_VERSION,
    promptSha256: sha256({ promptConfigVersion: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_PROMPT_VERSION, system: judgePrompt() }),
    outputSchemaSha256: sha256(FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA),
    pricingProfileId: pricing.profileId, pricingProfileSha256: datedPricingProfileIdentity(pricing).digest,
    pricingSource: pricing.source,
    pricingPolicy: Object.freeze({ expectedProvider: policy.expectedProvider, expectedModel: policy.expectedModel, modelResolutionPolicy: policy.modelResolutionPolicy }),
  };
  return Object.freeze({ ...base, judgeConfigSha256: sha256(base) });
}

function stageFor(provider: ModelProvider): FixedTraceProviderStageConfig {
  const plan = fixedTraceDirectFullSuiteJudgePlan(provider.id);
  const model = plan.model;
  const pricing = datedPricingProfileForFixedTraceAt(provider.id, model);
  if (!pricing) throw new Error('Fixed trace direct full-suite judge pricing is unavailable');
  return Object.freeze({
    provider, model, reasoningEffort: plan.reasoningEffort, maxOutputTokens: plan.maxOutputTokens,
    timeoutMs: plan.timeoutMs, maxIterations: plan.maxIterations, transportRetries: plan.transportRetries,
    samplingMode: plan.samplingMode, temperature: plan.temperature, pricing,
  });
}

function packet(trace: FixedTraceCase, observation: FixedTraceObservation) {
  const outputCondition = observation.terminalStatus === 'complete' && observation.output.trim()
    ? 'complete' as const
    : ['malformed', 'truncated', 'empty'].includes(observation.terminalStatus)
      ? 'malformed' as const
      : 'missing' as const;
  const result = {
    packetId: createHash('sha256').update(`${observation.metadata.runId}\0${trace.id}`, 'utf8').digest('hex'),
    prompt: trace.request.message,
    candidateOutput: outputCondition === 'complete' ? observation.output : null,
    outputCondition,
    scoringContext: JSON.stringify({
      requiredTextAny: trace.expectation.requiredTextAny ?? [],
      bannedText: trace.expectation.bannedText ?? [],
      maxWords: trace.expectation.maxWords ?? null,
      expectedTerminal: trace.expectation.terminalStatuses,
    }),
  };
  assertFixedTraceBlindedModelJudgePacket(result);
  return result;
}

function text(response: ModelResponse): string {
  return response.content.filter((entry) => entry.type === 'text').map((entry) => entry.text).join('');
}

interface CapturedJudgeResponse {
  started: Readonly<{ provider: ModelProviderId; model: string }> | null;
  terminal: ModelResponse | null;
}

/** Observe the unmodified stream before the normal collector validates it. */
async function* observeJudgeResponse(
  events: AsyncIterable<import('../model-providers/model-provider.js').NormalizedModelEvent>,
  captured: CapturedJudgeResponse,
): AsyncIterable<import('../model-providers/model-provider.js').NormalizedModelEvent> {
  for await (const event of events) {
    if (event.type === 'response_start') {
      captured.started = Object.freeze({ provider: event.provider, model: event.model });
    } else if (event.type === 'response_complete') {
      captured.terminal = Object.freeze(structuredClone(event.response));
    }
    yield event;
  }
}

/**
 * Validate the one invocation the adapter is about to hand to its SDK.  Do
 * not call `prepare()` here: adapters prepare inside `respond()` immediately
 * before dispatch, and that value is the only request artifact may attest to.
 */
function assertJudgeDispatchInvocation(
  prepared: import('../model-providers/model-provider.js').PreparedModelInvocation,
  request: ModelRequest,
  plan: FixedTraceDirectFullSuiteJudgePlan,
): void {
  if (
    prepared.provider !== plan.provider
    || prepared.model !== plan.model
    || sha256(prepared.requestMetadata) !== sha256(request.requestMetadata)
  ) throw new Error('Fixed trace direct full-suite judge dispatch invocation differs from immutable identity/config');
  if (
    request.model !== plan.model
    || request.maxOutputTokens !== plan.maxOutputTokens
    || sha256(request.reasoning ?? null) !== sha256(judgeReasoning(plan.reasoningEffort).reasoning ?? null)
    || request.tools.length !== 0
    || request.toolChoice !== undefined
    || sha256(request.outputSchema) !== plan.outputSchemaSha256
    || sha256({ promptConfigVersion: plan.promptConfigVersion, system: request.system.map((block) => block.text).join('') }) !== plan.promptSha256
  ) throw new Error('Fixed trace direct full-suite judge request differs from immutable plan');
  if (Buffer.byteLength(JSON.stringify(prepared.providerRequest), 'utf8') > FIXED_TRACE_DIRECT_FULL_SUITE_MAX_JUDGE_PREPARED_REQUEST_BYTES) {
    throw new Error('Fixed trace direct full-suite judge dispatch request exceeds prepared request byte ceiling');
  }
}

/** Execute exactly the supplied provider-excluding judge slots for one blinded packet. */
export async function judgeFixedTraceDirectFullSuiteObservation(input: Readonly<{
  trace: FixedTraceCase;
  observation: FixedTraceObservation;
  judges: Readonly<Record<ModelProviderId, ModelProvider>>;
  requiredJudgeProviders: readonly ModelProviderId[];
}>): Promise<readonly FixedTraceDirectFullSuiteJudgment[]> {
  if (input.requiredJudgeProviders.length !== 2 || new Set(input.requiredJudgeProviders).size !== 2) {
    throw new Error('Fixed trace direct full-suite comparison requires exactly two distinct judge providers');
  }
  const blinded = packet(input.trace, input.observation);
  const results: FixedTraceDirectFullSuiteJudgment[] = [];
  for (const judgeProvider of input.requiredJudgeProviders) {
    const provider = input.judges[judgeProvider];
    if (!provider || provider.id !== judgeProvider) throw new Error('Fixed trace direct full-suite judge provider identity drift');
    const stage = stageFor(provider);
    const judgePlan = fixedTraceDirectFullSuiteJudgePlan(judgeProvider);
    const request: ModelRequest = {
      model: stage.model,
      system: [{ text: judgePrompt() }],
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify(blinded) }] }],
      tools: [], outputSchema: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_OUTPUT_SCHEMA,
      ...judgeReasoning(judgePlan.reasoningEffort),
      maxOutputTokens: stage.maxOutputTokens,
      requestMetadata: { purpose: 'fixed_trace_blinded_judge', trace_id: input.trace.id },
    };
    const controller = new AbortController();
    const startedAt = Date.now();
    let dispatched = false;
    let timedOut = false;
    let providerRequestSha256: string | null = null;
    const captured: CapturedJudgeResponse = { started: null, terminal: null };
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, stage.timeoutMs);
    try {
      const response = await collectModelResponse(observeJudgeResponse(
        stage.provider.respond(request, {
          signal: controller.signal,
          beforeDispatch: (prepared) => {
            // Preserve evidence even when admission rejects this boundary
            // invocation; it was observed but never sent to the SDK.
            providerRequestSha256 = sha256(prepared.providerRequest);
            assertJudgeDispatchInvocation(prepared, request, judgePlan);
            dispatched = true;
          },
        }),
        captured,
      ), stage.provider.id);
      const usage = snapshotUsage(response.usage);
      const parsed = parseFixedTraceDirectFullSuiteVerdict(text(response), response.finishReason);
      // This is deliberately the same full-suite-scoped policy that admits
      // the provider boundary. A reviewed dated Anthropic receipt can settle
      // only in this paid full-suite path; unknown and cross-family receipts
      // remain fail-closed.
      const responsePricingPolicy = fixedTraceDirectFullSuiteResponsePricingPolicy(
        stage.provider.id,
        stage.model,
        stage.pricing,
      );
      const settled = dispatched && fixedTraceResponseUsesPricingPolicy(responsePricingPolicy, response) && usage !== null;
      results.push(Object.freeze({
        traceId: input.trace.id, judgeProvider, judgeModel: stage.model,
        status: !settled ? 'unknown_exposure' : !parsed.ok ? 'malformed' : parsed.pass ? 'pass' : 'fail',
        finding: settled && parsed.ok ? parsed.finding : null,
        findingTruncated: settled && parsed.ok ? parsed.findingTruncated : false,
        malformedReason: settled && !parsed.ok ? parsed.reason : null,
        latencyMs: Date.now() - startedAt,
        estimatedCostUsd: settled ? fixedTraceEstimatedCostUsd(usage, stage.pricing) : null, requestedProvider: stage.provider.id,
        requestedModel: stage.model, requestedReasoningEffort: judgePlan.reasoningEffort,
        returnedProvider: response.provider, returnedModel: response.model, returnedReasoningEffort: null,
        usage, finishReason: response.finishReason, providerFinishReason: response.providerFinishReason,
        promptSha256: judgePlan.promptSha256, providerRequestSha256,
        promptConfigVersion: judgePlan.promptConfigVersion, judgeConfigSha256: judgePlan.judgeConfigSha256,
        pricingProfileId: judgePlan.pricingProfileId, pricingProfileSha256: judgePlan.pricingProfileSha256,
        pricingSource: judgePlan.pricingSource, pricingPolicy: judgePlan.pricingPolicy, dispatched, exposure: settled ? 'settled' : 'unknown',
      }));
    } catch (error) {
      if (error instanceof InvalidModelEventStreamError && (captured.terminal !== null || captured.started !== null)) {
        const response = captured.terminal;
        const returned = response ?? captured.started;
        results.push(Object.freeze({
          traceId: input.trace.id, judgeProvider, judgeModel: stage.model, status: 'unknown_exposure', finding: null,
          findingTruncated: false, malformedReason: null,
          latencyMs: Date.now() - startedAt, estimatedCostUsd: null,
          requestedProvider: stage.provider.id, requestedModel: stage.model, requestedReasoningEffort: judgePlan.reasoningEffort,
          returnedProvider: returned?.provider ?? null, returnedModel: returned?.model ?? null, returnedReasoningEffort: null,
          usage: response ? snapshotUsage(response.usage) : null,
          finishReason: response?.finishReason ?? null, providerFinishReason: response?.providerFinishReason ?? null,
          promptSha256: judgePlan.promptSha256, providerRequestSha256,
          promptConfigVersion: judgePlan.promptConfigVersion, judgeConfigSha256: judgePlan.judgeConfigSha256,
          pricingProfileId: judgePlan.pricingProfileId, pricingProfileSha256: judgePlan.pricingProfileSha256,
          pricingSource: judgePlan.pricingSource, pricingPolicy: judgePlan.pricingPolicy, dispatched, exposure: 'unknown',
        }));
        continue;
      }
      const budget = error instanceof Error && error.name === 'FixedTraceBudgetAdmissionError';
      results.push(Object.freeze({
        traceId: input.trace.id, judgeProvider, judgeModel: stage.model,
        status: budget ? 'not_dispatched_budget' : dispatched && timedOut ? 'timeout_after_dispatch' : dispatched ? 'unknown_exposure' : 'missing',
        finding: null, findingTruncated: false, malformedReason: null,
        latencyMs: Date.now() - startedAt, estimatedCostUsd: null,
        requestedProvider: stage.provider.id, requestedModel: stage.model,
        requestedReasoningEffort: judgePlan.reasoningEffort, returnedProvider: null, returnedModel: null, returnedReasoningEffort: null,
        usage: null, finishReason: null, providerFinishReason: null,
        promptSha256: judgePlan.promptSha256, providerRequestSha256,
        promptConfigVersion: judgePlan.promptConfigVersion, judgeConfigSha256: judgePlan.judgeConfigSha256,
        pricingProfileId: judgePlan.pricingProfileId, pricingProfileSha256: judgePlan.pricingProfileSha256,
        pricingSource: judgePlan.pricingSource, pricingPolicy: judgePlan.pricingPolicy, dispatched,
        exposure: dispatched ? 'unknown' : 'not_dispatched',
      }));
    } finally { clearTimeout(timeout); }
  }
  return Object.freeze(results);
}

/** Per-judge malformed accounting; counts only, never verdict text. */
export interface FixedTraceDirectFullSuiteJudgeMalformedSummary {
  readonly judgeProvider: ModelProviderId;
  readonly judgeModel: string;
  readonly judgments: number;
  readonly malformed: number;
  readonly malformedRate: number | null;
  readonly malformedReasons: Readonly<Partial<Record<FixedTraceDirectFullSuiteMalformedReason, number>>>;
  readonly findingsTruncated: number;
  /** True when this judge's malformed rate exceeds `FIXED_TRACE_DIRECT_FULL_SUITE_MALFORMED_ALERT_RATE`. */
  readonly malformedAlert: boolean;
}

export type FixedTraceDirectFullSuiteJudgeSummary = FixedTraceCompletedJudgeSummary & Readonly<{
  promptConfigVersion: string;
  malformedByJudge: readonly FixedTraceDirectFullSuiteJudgeMalformedSummary[];
}>;

function malformedByJudge(judgments: readonly FixedTraceDirectFullSuiteJudgment[]): FixedTraceDirectFullSuiteJudgeMalformedSummary[] {
  const providers = [...new Set(judgments.map((judgment) => judgment.judgeProvider))].sort();
  return providers.map((judgeProvider) => {
    const own = judgments.filter((judgment) => judgment.judgeProvider === judgeProvider);
    const malformed = own.filter((judgment) => judgment.status === 'malformed');
    const reasons: Partial<Record<FixedTraceDirectFullSuiteMalformedReason, number>> = {};
    for (const judgment of malformed) {
      if (judgment.malformedReason !== null) reasons[judgment.malformedReason] = (reasons[judgment.malformedReason] ?? 0) + 1;
    }
    const malformedRate = own.length === 0 ? null : malformed.length / own.length;
    return Object.freeze({
      judgeProvider, judgeModel: own[0]!.judgeModel, judgments: own.length,
      malformed: malformed.length, malformedRate,
      malformedReasons: Object.freeze(reasons),
      findingsTruncated: own.filter((judgment) => judgment.findingTruncated).length,
      malformedAlert: malformedRate !== null && malformedRate > FIXED_TRACE_DIRECT_FULL_SUITE_MALFORMED_ALERT_RATE,
    });
  });
}

export function summarizeFixedTraceDirectFullSuiteJudgments(
  judgments: readonly FixedTraceDirectFullSuiteJudgment[],
  expectedCases: number,
): FixedTraceDirectFullSuiteJudgeSummary {
  const expectedJudgments = expectedCases * 2;
  const judged = judgments.filter((judgment) => judgment.status === 'pass' || judgment.status === 'fail');
  const grouped = new Map<string, FixedTraceDirectFullSuiteJudgment[]>();
  for (const judgment of judgments) grouped.set(judgment.traceId, [...(grouped.get(judgment.traceId) ?? []), judgment]);
  const consensus = [...grouped.values()].filter((group) => group.length === 2 && group.every((entry) => entry.status === 'pass' || entry.status === 'fail'));
  const consensusPasses = consensus.filter((group) => group.every((entry) => entry.status === 'pass')).length;
  const disagreements = consensus.filter((group) => group[0]!.status !== group[1]!.status).length;
  const costs = judgments.map((judgment) => judgment.estimatedCostUsd);
  const latencies = judgments.map((judgment) => judgment.latencyMs).filter((latency) => Number.isFinite(latency) && latency >= 0).sort((left, right) => left - right);
  return Object.freeze({
    status: 'completed_diagnostic', expectedCases, expectedJudgments, observedJudgments: judgments.length,
    judgedJudgments: judged.length, expectedRecordCountObserved: judgments.length === expectedJudgments,
    judgmentCoverageRate: expectedJudgments === 0 ? null : judged.length / expectedJudgments,
    consensusPassRate: expectedCases === 0 ? null : consensusPasses / expectedCases,
    disagreementRate: expectedCases === 0 ? null : disagreements / expectedCases,
    latencyP95Ms: latencies.length === expectedJudgments ? latencies[Math.max(0, Math.ceil(latencies.length * .95) - 1)]! : null,
    totalEstimatedCostUsd: costs.some((cost) => cost === null) ? null : costs.reduce<number>((total, cost) => total + (cost ?? 0), 0),
    comparisonEligible: false,
    promptConfigVersion: FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_PROMPT_VERSION,
    malformedByJudge: Object.freeze(malformedByJudge(judgments)),
  });
}
