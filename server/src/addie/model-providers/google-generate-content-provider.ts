import {
  BlockedReason,
  FunctionCallingConfigMode,
  GoogleGenAI,
  ThinkingLevel,
  type GenerateContentParameters,
  type GenerateContentResponse,
  type FunctionResponsePart,
  type Part,
} from '@google/genai';
import type {
  ModelFinishReason,
  ModelMessageContent,
  ModelProvider,
  ModelProviderCapabilities,
  ModelRequest,
  ModelRespondOptions,
  ModelResponse,
  NormalizedModelEvent,
  PreparedModelInvocation,
} from './model-provider.js';
import {
  createModelProviderAdapterError,
  UnexpectedModelIdentityError,
  validModelProviderErrorCode,
  validModelProviderErrorField,
  validModelProviderErrorReceipt,
  type ModelProviderErrorReceipt,
} from './model-provider.js';
import { assertPlainJson, validateModelCapabilities } from './capabilities.js';
import { validateNormalizedModelResponse } from './events.js';
import { createLogger } from '../../logger.js';

const logger = createLogger('google-generate-content-provider');
type NormalizationReason = 'identity' | 'usage' | 'candidate_count' | 'finish_reason'
  | 'content_shape' | 'content_limit' | 'thought_signature' | 'tool_call'
  | 'tool_call_signature' | 'normalized_contract';

/** App-owned structural labels only; never log a caught provider value. */
class GoogleNormalizationError extends Error {
  constructor(readonly reason: NormalizationReason, message: string) {
    super(message);
  }
}

function normalizationReason(error: unknown): NormalizationReason | 'unknown_structure' {
  try {
    return error instanceof GoogleNormalizationError ? error.reason : 'unknown_structure';
  } catch {
    // Even instanceof can invoke an untrusted exception proxy.
    return 'unknown_structure';
  }
}


/**
 * Frozen evaluator and replay pin. Google retired Gemini 3.7 Flash and serves
 * requests for it with 3.8, so production no longer requests it (#9320).
 * Fixed-trace evaluators, dated-pricing cohorts and shadow replay keep this
 * identity so their historical cohorts stay comparable.
 */
export const GOOGLE_ROUTER_MODEL = 'gemini-3.7-flash';
/** Evaluator-only 3.8 pin, reachable only through the sealed full-suite scope. */
export const GOOGLE_DIRECT_FULL_SUITE_MODEL = 'gemini-3.8-flash';
/** Production response model, requested directly rather than by redirect (#9320). */
export const GOOGLE_RESPONSE_MODEL = 'gemini-3.8-flash';
/**
 * Gemini 4 Hydrogen. The evaluator requests it in the `direct_full_suite`
 * scope; production requests it only through an adapter built for the
 * response canary (`GOOGLE_RESPONSE_CANARY_MODEL`). It is never reachable from
 * the router scope, and it must come back as exactly itself.
 */
export const GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL = 'gemini-4-hydrogen';
/**
 * The only model the production response canary may request
 * (`ADDIE_GEMINI_RESPONSE_CANARY_MODEL`). A production adapter accepts it only
 * when it was constructed for the canary, and it must come back as exactly
 * itself. Default production configuration never constructs that adapter.
 */
export const GOOGLE_RESPONSE_CANARY_MODEL = GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL;
export type GoogleResponseCanaryModel = typeof GOOGLE_RESPONSE_CANARY_MODEL;
export function isGoogleResponseCanaryModel(model: unknown): model is GoogleResponseCanaryModel {
  return model === GOOGLE_RESPONSE_CANARY_MODEL;
}
/**
 * Evaluator-only blinded judge. Reachable only through `forEvalJudge`, whose
 * scope admits this one model, structured output, and no tools, so it can
 * grade a candidate but cannot generate one. It must come back as exactly
 * itself (#9446: the retired 3.7 judge is served as 3.8 and fails identity).
 */
export const GOOGLE_EVAL_JUDGE_MODEL = 'gemini-3.8-flash';
/**
 * The single maintainer-approved CI exception to the sealed direct
 * full-suite Google dispatch (docs/runbooks/addie-gemini-direct.md). The
 * evaluator's gate binds it to two cells, one suite and a hard spend stop.
 */
export const GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID = 'brian-2026-12-09-hydrogen-ab';
const GOOGLE_ROUTER_REVIEWED_REVISIONS = new Set([
  'gemini-3.7-flash-20260801',
]);

/**
 * Which requested models an adapter instance may dispatch.
 * - `router`: the ordinary constructor; the frozen 3.7 evaluator/replay identity.
 * - `production_response`: `forProductionResponses`; exactly the production
 *   model, plus the canary model only on an adapter built for the canary.
 * - `direct_full_suite`: the pure evaluator request projection and the one
 *   approved CI exception; 3.7, 3.8 and the Hydrogen evaluation candidate.
 * - `eval_judge`: `forEvalJudge`; exactly the judge model, and only a
 *   structured-output request with no tools (see `toGoogleRequest`).
 */
export type GoogleModelScope = 'router' | 'production_response' | 'direct_full_suite' | 'eval_judge';

/** Provider-returned dated revisions accepted for the frozen router model. */
export function isGoogleRouterModelRevision(model: string): boolean {
  return model === GOOGLE_ROUTER_MODEL || GOOGLE_ROUTER_REVIEWED_REVISIONS.has(model);
}

export function isGoogleGenerateContentAllowedModel(
  model: string,
  scope: GoogleModelScope = 'router',
  /** The adapter's configured production canary; only read in `production_response`. */
  productionCanaryModel?: GoogleResponseCanaryModel,
): model is typeof GOOGLE_ROUTER_MODEL | typeof GOOGLE_DIRECT_FULL_SUITE_MODEL | typeof GOOGLE_RESPONSE_MODEL | typeof GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL {
  switch (scope) {
    case 'router':
      return model === GOOGLE_ROUTER_MODEL;
    case 'production_response':
      return model === GOOGLE_RESPONSE_MODEL
        || (isGoogleResponseCanaryModel(productionCanaryModel) && model === productionCanaryModel);
    case 'direct_full_suite':
      return model === GOOGLE_ROUTER_MODEL
        || model === GOOGLE_DIRECT_FULL_SUITE_MODEL
        || model === GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL;
    case 'eval_judge':
      return model === GOOGLE_EVAL_JUDGE_MODEL;
  }
}

/**
 * Gemini 3.7 keeps its existing reviewed dated-revision exception. Gemini 3.8,
 * the production model and the evaluator pin, must come back as exactly
 * itself: no dated revision of it has been reviewed, and no cross-family
 * redirect is accepted. Hydrogen is held to the same exact-identity rule,
 * whether the full-suite evaluator or the production canary requested it.
 */
export function googleReturnedModelIdentityMatches(requestedModel: string, returnedModel: string): boolean {
  if (requestedModel === GOOGLE_ROUTER_MODEL) return isGoogleRouterModelRevision(returnedModel);
  return (
    requestedModel === GOOGLE_RESPONSE_MODEL
    || requestedModel === GOOGLE_DIRECT_FULL_SUITE_MODEL
    || requestedModel === GOOGLE_DIRECT_FULL_SUITE_HYDROGEN_MODEL
  ) && returnedModel === requestedModel;
}

export interface GoogleGenerateContentTransport {
  models: {
    generateContent(
      request: GenerateContentParameters,
      options?: { signal?: AbortSignal },
    ): Promise<GenerateContentResponse>;
    generateContentStream?(
      request: GenerateContentParameters,
      options?: { signal?: AbortSignal },
    ): Promise<AsyncIterable<GenerateContentResponse>>;
  };
}

export const GOOGLE_GENERATE_CONTENT_CAPABILITIES: ModelProviderCapabilities = Object.freeze({
  streaming: true,
  structuredOutput: true,
  reasoning: true,
  reasoningEfforts: Object.freeze(['provider_default', 'low', 'medium', 'high'] as const),
  customTools: true,
  providerWebSearch: false,
  imageInput: true,
  documentInput: true,
});

const MAX_GOOGLE_RESPONSE_PARTS = 1_000;
const MAX_GOOGLE_CONTINUATION_BYTES = 2 * 1024 * 1024;
const googleContinuationParts = new WeakMap<object, ReadonlyArray<Readonly<Part>>>();

/** Preserve original parts (including empty signed parts) across streamed chunks. */
async function collectGoogleStream(
  chunks: AsyncIterable<GenerateContentResponse>,
  options: ModelRespondOptions,
): Promise<GenerateContentResponse> {
  const result = {} as GenerateContentResponse;
  const parts: Part[] = [];
  let bytes = 0;
  // Mirrors normalizeGoogleResponse: contiguous text parts form one text
  // block, and only a function call starts the next one.
  let textBlock = -1;
  let inTextBlock = false;
  for await (const chunk of chunks) {
    if (options.signal?.aborted) throw options.signal.reason;
    for (const key of ['responseId', 'modelVersion'] as const) {
      if (chunk[key] !== undefined) {
        if (result[key] && result[key] !== chunk[key]) throw new Error('Google stream identity changed');
        result[key] = chunk[key];
      }
    }
    if (chunk.usageMetadata) result.usageMetadata = chunk.usageMetadata;
    if (chunk.promptFeedback) result.promptFeedback = chunk.promptFeedback;
    if (chunk.candidates !== undefined) {
      if (chunk.candidates.length !== 1) throw new Error('Google stream requires one candidate');
      const candidate = chunk.candidates[0];
      const previous = result.candidates?.[0];
      if (previous?.finishReason && candidate.content?.parts?.length) {
        throw new Error('Google stream continued after completion');
      }
      for (const part of candidate.content?.parts ?? []) {
        bytes += Buffer.byteLength(JSON.stringify(part), 'utf8');
        if (parts.length >= MAX_GOOGLE_RESPONSE_PARTS || bytes > MAX_GOOGLE_CONTINUATION_BYTES) {
          throw new Error('Google stream exceeds content limit');
        }
        parts.push(part);
        options.onStreamProgress?.({ type: 'content_delta' });
        if (options.onTextDelta) {
          if (part.functionCall !== undefined) {
            inTextBlock = false;
          } else if (typeof part.text === 'string' && (part.thought === undefined || part.thought === false)) {
            if (!inTextBlock) {
              textBlock++;
              inTextBlock = true;
            }
            options.onTextDelta({ block: textBlock, text: part.text });
          }
        }
      }
      result.candidates = [{
        ...previous, ...candidate,
        ...(parts.length > 0 && { content: { role: candidate.content?.role ?? previous?.content?.role, parts } }),
      }];
    }
  }
  return result;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value)) deepFreeze(nested);
  return Object.freeze(value);
}

function assertSafeCount(value: unknown, label: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new GoogleNormalizationError('usage', `Malformed Google ${label}`);
  }
}

/** Read only a conventional HTTP receipt from an untrusted SDK exception. */
function googleTransportHttpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  for (const key of ['status', 'statusCode'] as const) {
    try {
      // A data descriptor lets us reject accessors without invoking them. A
      // proxy that prevents descriptor inspection is likewise absent evidence.
      const descriptor = Object.getOwnPropertyDescriptor(error, key);
      if (!descriptor || !('value' in descriptor)) continue;
      const value = descriptor.value;
      if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) {
        return value;
      }
    } catch {
      // An SDK proxy is not receipt evidence.
      return undefined;
    }
  }
  return undefined;
}

/** Bound on the SDK error message parsed for structured codes. */
const MAX_GOOGLE_ERROR_BODY_CHARS = 16_384;
const MAX_GOOGLE_ERROR_DETAILS = 16;
const MAX_GOOGLE_FIELD_VIOLATIONS = 64;

function ownDataValue(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && 'value' in descriptor ? descriptor.value : undefined;
}

function googleDetailType(detail: unknown, suffix: string): boolean {
  const type = ownDataValue(detail, '@type');
  return typeof type === 'string' && type.length <= 128 && type.endsWith(suffix);
}

/**
 * Read only Google's structured error codes from an untrusted SDK exception.
 * `@google/genai` raises `ApiError` whose message is the JSON error body:
 * `{ error: { status, details: [ErrorInfo, BadRequest, ...] } }`. The message
 * is read as an own data property (never via a getter), size-bounded, parsed
 * into plain data, and reduced to the validated status, `ErrorInfo.reason`
 * and `BadRequest.fieldViolations[].field` paths. Message text, descriptions
 * and metadata are never kept; anything failing validation is dropped.
 */
export function googleTransportErrorReceipt(error: unknown): ModelProviderErrorReceipt | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  let message: unknown;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'message');
    if (!descriptor || !('value' in descriptor)) return undefined;
    message = descriptor.value;
  } catch {
    // An SDK proxy is not receipt evidence.
    return undefined;
  }
  if (typeof message !== 'string' || message.length === 0 || message.length > MAX_GOOGLE_ERROR_BODY_CHARS) return undefined;
  let body: unknown;
  try {
    body = JSON.parse(message);
  } catch {
    return undefined;
  }
  const payload = ownDataValue(body, 'error');
  const status = validModelProviderErrorCode(ownDataValue(payload, 'status'));
  const details = ownDataValue(payload, 'details');
  const detailList = Array.isArray(details) ? details.slice(0, MAX_GOOGLE_ERROR_DETAILS) : [];
  const errorInfo = detailList.find((detail) => googleDetailType(detail, 'google.rpc.ErrorInfo'));
  const reason = validModelProviderErrorCode(ownDataValue(errorInfo, 'reason'));
  const badRequest = detailList.find((detail) => googleDetailType(detail, 'google.rpc.BadRequest'));
  const violations = ownDataValue(badRequest, 'fieldViolations');
  const fieldValues = Array.isArray(violations) && violations.length <= MAX_GOOGLE_FIELD_VIOLATIONS
    ? violations.map((violation) => ownDataValue(violation, 'field'))
    : [];
  // A list containing any invalid path is rejected whole, not filtered.
  const fields = fieldValues.length > 0 && fieldValues.every((field) => validModelProviderErrorField(field) !== undefined)
    ? fieldValues as string[]
    : [];
  return validModelProviderErrorReceipt({ status, reason, fields });
}

function textOnly(content: ModelMessageContent[], label: string): string {
  if (content.length < 1 || content.some((block) => block.type !== 'text')) {
    throw new Error(`Google router adapter requires text-only ${label}`);
  }
  return content.map((block) => block.type === 'text' ? block.text : '').join('');
}

function rememberGoogleContinuation<T extends object>(content: T, parts: ReadonlyArray<Readonly<Part>>): T {
  const serialized = JSON.stringify(parts);
  if (Buffer.byteLength(serialized, 'utf8') > MAX_GOOGLE_CONTINUATION_BYTES) {
    throw new GoogleNormalizationError('content_limit', 'Google continuation state exceeds size limit');
  }
  const frozen = deepFreeze(content);
  googleContinuationParts.set(frozen, deepFreeze(structuredClone(parts)));
  return frozen;
}

function toGoogleParts(content: ModelMessageContent): Part[] {
  const continuation = googleContinuationParts.get(content);
  if (continuation) return continuation.map(part => ({ ...part }));
  switch (content.type) {
    case 'text':
      return [{ text: content.text }];
    case 'tool_call':
      throw new Error('Google tool-call continuation was not issued by this adapter');
    case 'tool_result': {
      if (!content.toolName?.trim()) {
        throw new Error('Google tool results require the tool name');
      }
      const media: FunctionResponsePart[] = [];
      const references: Array<{ $ref: string }> = [];
      const output = typeof content.content === 'string' ? content.content : content.content.map((part, index) => {
        if (part.type === 'text') return part.text;
        const displayName = `tool-result-${index}.${part.mediaType.split('/')[1]}`;
        media.push({ inlineData: { mimeType: part.mediaType, data: part.data, displayName } });
        references.push({ $ref: displayName });
        return '';
      }).filter(Boolean).join('\n');
      return [{
        functionResponse: {
          id: content.toolCallId,
          name: content.toolName,
          response: {
            ...(content.isError ? { error: output } : { output }),
            ...(media.length > 0 && { media: references }),
          },
          ...(media.length > 0 && { parts: media }),
        },
      }];
    }
    case 'provider_state':
    case 'provider_tool_call':
    case 'provider_tool_result':
      throw new Error(`Cannot send ${content.provider} continuation state to Google`);
    case 'image':
    case 'document':
      return [{ inlineData: { mimeType: content.mediaType, data: content.data } }];
    default: {
      const exhaustive: never = content;
      throw new Error(`Unsupported canonical content: ${String(exhaustive)}`);
    }
  }
}

function toGoogleContents(messages: ModelRequest['messages']): GenerateContentParameters['contents'] {
  const pendingCalls = new Map<string, string>();
  const translated = messages.map((message) => {
    for (const content of message.content) {
      if (content.type === 'tool_call') {
        if (message.role !== 'assistant' || pendingCalls.has(content.id)) {
          throw new Error('Malformed Google tool-call continuation');
        }
        pendingCalls.set(content.id, content.name);
      } else if (content.type === 'tool_result') {
        const expectedName = pendingCalls.get(content.toolCallId);
        if (
          message.role !== 'user'
          || expectedName === undefined
          || content.toolName !== expectedName
        ) throw new Error('Google tool result does not match its call');
        pendingCalls.delete(content.toolCallId);
      }
    }
    return {
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: message.content.flatMap(toGoogleParts),
    };
  });
  if (pendingCalls.size > 0) {
    throw new Error('Google tool-call continuation is missing a result');
  }
  const merged: typeof translated = [];
  for (const message of translated) {
    const previous = merged.at(-1);
    if (previous?.role === message.role) previous.parts.push(...message.parts);
    else merged.push({ role: message.role, parts: [...message.parts] });
  }
  return merged;
}

function toGoogleRequest(
  request: ModelRequest,
  scope: GoogleModelScope,
  productionCanaryModel?: GoogleResponseCanaryModel,
): GenerateContentParameters {
  validateModelCapabilities('google', GOOGLE_GENERATE_CONTENT_CAPABILITIES, request);
  if (!isGoogleGenerateContentAllowedModel(request.model, scope, productionCanaryModel)) {
    throw new Error(`Unsupported Google router model: ${request.model}`);
  }
  if (scope === 'eval_judge' && (!request.outputSchema || request.tools.length > 0 || request.toolChoice)) {
    throw new Error('Google eval judge scope admits only a structured-output request without tools');
  }
  if (request.system.some((block) => block.cacheHint !== undefined)) {
    throw new Error('Google router adapter does not support cache hints');
  }
  if ((request.providerTools?.length ?? 0) > 0) {
    throw new Error('Google adapter does not support provider tools');
  }
  if (request.tools.length > 0 && request.outputSchema) {
    throw new Error('Google adapter does not combine custom tools with structured output');
  }
  return {
    model: request.model,
    contents: request.tools.length > 0 || request.messages.some(message => message.content.some(part => part.type !== 'text'))
      ? toGoogleContents(request.messages)
      : request.messages.map((message) => ({
        role: message.role === 'assistant' ? 'model' : 'user',
        parts: [{ text: textOnly(message.content, 'messages') }],
      })),
    config: {
      // Never let Google keep Addie's conversations. Since 26 Oct 2026 new
      // paid-tier projects log generateContent/streamGenerateContent requests
      // and responses by default (up to 55 days, readable in AI Studio Logs).
      // A request-level `store: false` overrides the project setting; the SDK
      // sends it top-level on both the unary and the streaming endpoint.
      store: false,
      systemInstruction: request.system.map((block) => block.text).join('\n\n'),
      maxOutputTokens: request.maxOutputTokens,
      ...(request.reasoning?.effort && request.reasoning.effort !== 'provider_default' && {
        thinkingConfig: {
          thinkingLevel: {
            low: ThinkingLevel.LOW,
            medium: ThinkingLevel.MEDIUM,
            high: ThinkingLevel.HIGH,
          }[request.reasoning.effort as 'low' | 'medium' | 'high'],
          includeThoughts: false,
        },
      }),
      ...(request.outputSchema && {
        responseMimeType: 'application/json',
        responseJsonSchema: request.outputSchema.schema,
      }),
      ...(request.tools.length > 0 && {
        tools: [{
          functionDeclarations: request.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            parametersJsonSchema: tool.inputSchema,
          })),
        }],
        toolConfig: {
          functionCallingConfig: {
            mode: request.toolChoice?.type === 'required' || request.toolChoice?.type === 'tool'
              ? FunctionCallingConfigMode.ANY
              : FunctionCallingConfigMode.VALIDATED,
            allowedFunctionNames: request.toolChoice?.type === 'tool'
              ? [request.toolChoice.name]
              : request.tools.map((tool) => tool.name),
          },
        },
      }),
    },
  };
}

function normalizeFinishReason(reason: string): ModelFinishReason {
  if (reason === 'STOP') return 'stop';
  if (reason === 'MAX_TOKENS') return 'length';
  if (['SAFETY', 'RECITATION', 'LANGUAGE', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(reason)) {
    return 'refusal';
  }
  throw new GoogleNormalizationError('finish_reason', 'Unhandled Google finish reason');
}

function validateGoogleNormalizedResponse(response: ModelResponse): void {
  try { validateNormalizedModelResponse(response); }
  catch { throw new GoogleNormalizationError('normalized_contract', 'Malformed normalized Google response'); }
}

export function normalizeGoogleResponse(response: GenerateContentResponse): ModelResponse {
  if (typeof response.responseId !== 'string' || !response.responseId.trim() || response.responseId.length > 256) {
    throw new GoogleNormalizationError('identity', 'Malformed Google response ID');
  }
  if (typeof response.modelVersion !== 'string' || !response.modelVersion.trim() || response.modelVersion.length > 256) {
    throw new GoogleNormalizationError('identity', 'Malformed Google response model');
  }
  if (!response.usageMetadata) throw new GoogleNormalizationError('usage', 'Malformed Google response usage');
  assertSafeCount(response.usageMetadata.promptTokenCount, 'input usage');
  if (response.usageMetadata.thoughtsTokenCount !== undefined) {
    assertSafeCount(response.usageMetadata.thoughtsTokenCount, 'thought usage');
  }
  if ((response.candidates?.length ?? 0) === 0 && response.promptFeedback?.blockReason) {
    assertSafeCount(response.usageMetadata.candidatesTokenCount, 'output usage');
    if (!Object.values(BlockedReason).includes(response.promptFeedback.blockReason)) {
      throw new GoogleNormalizationError('finish_reason', 'Malformed Google prompt block reason');
    }
    const refused = deepFreeze({
      provider: 'google',
      model: response.modelVersion,
      id: response.responseId,
      content: [],
      finishReason: 'refusal',
      providerFinishReason: `PROMPT_${response.promptFeedback.blockReason}`,
      usage: {
        inputTokens: response.usageMetadata.promptTokenCount,
        outputTokens: response.usageMetadata.candidatesTokenCount + (response.usageMetadata.thoughtsTokenCount ?? 0),
        ...(response.usageMetadata.thoughtsTokenCount !== undefined && {
          // A breakdown of outputTokens, not an additional billable total.
          reasoningTokens: response.usageMetadata.thoughtsTokenCount,
        }),
      },
    } satisfies ModelResponse);
    validateGoogleNormalizedResponse(refused);
    return refused;
  }
  if (!Array.isArray(response.candidates) || response.candidates.length !== 1) {
    throw new GoogleNormalizationError('candidate_count', 'Google response requires exactly one candidate');
  }
  const candidate = response.candidates[0];
  if (typeof candidate.finishReason !== 'string') throw new GoogleNormalizationError('finish_reason', 'Malformed Google finish reason');
  const finishReason = normalizeFinishReason(candidate.finishReason);
  // MAX_TOKENS is a settled, billed receipt. Whatever the cap cut off (a
  // thought, a signature, a half-emitted call) must not turn it into an
  // unknown exposure: keep visible text and usage, discard the rest.
  const truncated = finishReason === 'length';
  const hasOmittedCandidateOutputUsage = response.usageMetadata.candidatesTokenCount === undefined;
  if (!hasOmittedCandidateOutputUsage) {
    assertSafeCount(response.usageMetadata.candidatesTokenCount, 'output usage');
  }
  const parts = candidate.content?.parts;
  if (candidate.content === undefined) {
    // Gemini can omit content after a bounded reasoning turn consumes its
    // output allowance. No other terminal state may omit its content object.
    if (!truncated) throw new GoogleNormalizationError('content_shape', 'Malformed Google response content');
  } else if (!Array.isArray(parts)) {
    // Gemini 3 returns `content: { role: 'model' }` with no parts when the
    // cap is consumed by reasoning. Only a truncated receipt may do so.
    if (!truncated || parts !== undefined) {
      throw new GoogleNormalizationError('content_shape', 'Malformed Google response content');
    }
  }
  if ((parts?.length ?? 0) > MAX_GOOGLE_RESPONSE_PARTS) {
    throw new GoogleNormalizationError('content_limit', 'Google response content part limit exceeded');
  }
  // Gemini can omit the visible-candidate count only when a bounded reasoning
  // turn consumes its output allowance before emitting a candidate payload.
  // Its validated thoughts count remains part of the actual billed output usage.
  // A truncated receipt is checked again below, once its visible output is known.
  if (hasOmittedCandidateOutputUsage && !truncated) {
    throw new GoogleNormalizationError('usage', 'Malformed Google output usage');
  }
  const outputTokens = response.usageMetadata.candidatesTokenCount ?? 0;
  const content: ModelMessageContent[] = [];
  let textParts: Part[] = [];
  const flushText = () => {
    if (textParts.length === 0) return;
    // Google's text parts are contiguous fragments, not paragraph blocks.
    // Expose their exact concatenation while keeping every original signed
    // part (including empty text) for a subsequent provider continuation.
    content.push(rememberGoogleContinuation({
      type: 'text', text: textParts.map(part => part.text).join(''),
    } as const, textParts));
    textParts = [];
  };
  // Visible output (text, or a call the cap cut off): either proves the
  // provider billed candidate tokens.
  let visibleOutput = false;
  let droppedToolCalls = 0;
  for (const part of parts ?? []) {
    const keys = Object.keys(part).filter((key) => part[key as keyof typeof part] !== undefined);
    if (keys.some((key) => !['text', 'functionCall', 'thoughtSignature', 'thought'].includes(key))) {
      throw new GoogleNormalizationError('content_shape', 'Unexpected Google response content');
    }
    if (part.thought !== undefined && part.thought !== false) {
      // Reasoning text is never reply text. A truncated receipt may still
      // carry a thought part the cap interrupted; skip it rather than fail.
      if (!truncated) throw new GoogleNormalizationError('content_shape', 'Unexpected Google thought content');
      continue;
    }
    if (part.thoughtSignature !== undefined && (typeof part.thoughtSignature !== 'string' || part.thoughtSignature.length > 16_384)) {
      throw new GoogleNormalizationError('thought_signature', 'Malformed Google thought signature');
    }
    const hasText = part.text !== undefined;
    const hasFunctionCall = part.functionCall !== undefined;
    if (truncated && !hasText && !hasFunctionCall) continue; // A signature the cap left without its payload.
    if (hasText === hasFunctionCall) throw new GoogleNormalizationError('content_shape', 'Google response part requires exactly one payload');
    if (truncated && hasFunctionCall) {
      // A call cut off by the output cap may be partial or unsigned. It must
      // never reach tool execution: drop it and keep the turn truncated.
      flushText();
      droppedToolCalls++;
      visibleOutput = true;
      continue;
    }
    if (part.functionCall !== undefined) {
      const call = part.functionCall;
      const callKeys = Object.keys(call).filter((key) => call[key as keyof typeof call] !== undefined);
      // Gemini 3 supplies IDs for function calls. Missing IDs cannot be
      // correlated safely, so this adapter fails closed instead of inventing one.
      if (
        callKeys.some((key) => !['id', 'name', 'args'].includes(key))
        || typeof call.id !== 'string'
        || !call.id.trim()
        || call.id.length > 256
        || typeof call.name !== 'string'
        || !call.name.trim()
        || call.name.length > 128
        || typeof call.args !== 'object'
        || call.args === null
        || Array.isArray(call.args)
        || call.partialArgs !== undefined
        || call.willContinue !== undefined
      ) throw new GoogleNormalizationError('tool_call', 'Malformed Google function call');
      try { assertPlainJson(call.args, 'Google function-call input'); }
      catch { throw new GoogleNormalizationError('tool_call', 'Malformed Google function-call input'); }
      flushText();
      content.push(rememberGoogleContinuation({
        type: 'tool_call',
        id: call.id,
        name: call.name,
        input: call.args,
      } as const, [part]));
    } else {
      if (typeof part.text !== 'string') throw new GoogleNormalizationError('content_shape', 'Malformed Google text content');
      if (part.text.length > 0) visibleOutput = true;
      textParts.push(part);
    }
  }
  flushText();
  if (truncated && hasOmittedCandidateOutputUsage && visibleOutput) {
    // Visible output without a candidate count would under-report billed usage.
    throw new GoogleNormalizationError('usage', 'Malformed Google output usage');
  }
  if (droppedToolCalls > 0) {
    logger.warn({ droppedToolCalls }, 'Google truncated function call discarded');
  }
  // A truncated receipt with no parts may also omit its role, exactly as it
  // may omit the whole content object.
  const roleOptional = truncated && (parts?.length ?? 0) === 0;
  if (candidate.content !== undefined && candidate.content.role !== 'model'
    && !(roleOptional && candidate.content.role === undefined)) {
    throw new GoogleNormalizationError('content_shape', 'Malformed Google response role');
  }
  // A bounded reasoning turn can consume its complete output allowance before
  // emitting visible text. It is still a settled MAX_TOKENS receipt, not an
  // unknown provider exposure; retain its normalized usage and let the
  // evaluator record the explicit truncated outcome. Empty STOP responses
  // remain invalid.
  if (finishReason !== 'refusal' && finishReason !== 'length' && content.length < 1) throw new GoogleNormalizationError('content_shape', 'Empty Google response output');

  const hasToolCalls = content.some((item) => item.type === 'tool_call');
  if (hasToolCalls) {
    const firstFunctionPart = parts?.find((part) => part.functionCall !== undefined);
    if (
      typeof firstFunctionPart?.thoughtSignature !== 'string'
      || !firstFunctionPart.thoughtSignature.trim()
    ) throw new GoogleNormalizationError('tool_call_signature', 'Google function call is missing its thought signature');
  }
  if (hasToolCalls && finishReason !== 'stop') {
    throw new GoogleNormalizationError('finish_reason', 'Google function call has incompatible finish reason');
  }

  const normalized = deepFreeze({
    provider: 'google',
    model: response.modelVersion,
    id: response.responseId,
    content,
    finishReason: hasToolCalls ? 'tool_calls' : finishReason,
    providerFinishReason: candidate.finishReason,
    usage: {
      inputTokens: response.usageMetadata.promptTokenCount,
      outputTokens: outputTokens + (response.usageMetadata.thoughtsTokenCount ?? 0),
      ...(response.usageMetadata.thoughtsTokenCount !== undefined && {
        reasoningTokens: response.usageMetadata.thoughtsTokenCount,
      }),
      ...(response.usageMetadata.cachedContentTokenCount !== undefined && {
        cacheReadTokens: response.usageMetadata.cachedContentTokenCount,
      }),
    },
  } satisfies ModelResponse);
  validateGoogleNormalizedResponse(normalized);
  return normalized;
}

/**
 * Pure evaluator request projection. This deliberately owns neither a client
 * nor a transport: callers can inspect a frozen request, but cannot use this
 * helper to inject executable Google dispatch into the paid authority.
 */
export function prepareGoogleGenerateContentEvaluationRequest(
  request: ModelRequest,
): Readonly<GenerateContentParameters> {
  return deepFreeze(structuredClone(toGoogleRequest(request, 'direct_full_suite')));
}

export class GoogleGenerateContentProvider implements ModelProvider {
  readonly id = 'google' as const;
  readonly capabilities = GOOGLE_GENERATE_CONTENT_CAPABILITIES;
  private readonly transport: GoogleGenerateContentTransport;
  private scope: GoogleModelScope = 'router';
  private productionCanaryModel: GoogleResponseCanaryModel | undefined;

  /** Production responses request exactly `GOOGLE_RESPONSE_MODEL` and accept
   * only that identity back. Default/evaluation adapters retain their frozen
   * 3.7 identity contract, and neither can reach the full-suite scope.
   * `canaryModel` also admits the one reviewed canary model, which must
   * likewise come back as exactly itself; any other value is refused. */
  static forProductionResponses(
    apiKey: string,
    transport?: GoogleGenerateContentTransport,
    options?: { canaryModel?: string },
  ): GoogleGenerateContentProvider {
    if (options?.canaryModel !== undefined && !isGoogleResponseCanaryModel(options.canaryModel)) {
      throw new Error('Unsupported Google production response canary model');
    }
    const provider = new GoogleGenerateContentProvider(apiKey, transport);
    provider.scope = 'production_response';
    provider.productionCanaryModel = options?.canaryModel;
    return provider;
  }

  /**
   * The one approved CI exception to the sealed full-suite scope. It always
   * uses the real SDK client (no injected transport) and accepts only the exact
   * approval identifier. The evaluator's exception gate restricts the cells,
   * suite and spend; the budget wrapper pins every request to one priced model.
   */
  static forCiDirectFullSuiteException(apiKey: string, exceptionId: string): GoogleGenerateContentProvider {
    if (exceptionId !== GOOGLE_CI_DIRECT_FULL_SUITE_EXCEPTION_ID) {
      throw new Error('Direct full-suite Google dispatch is sealed to the matched-v4 authority');
    }
    const provider = new GoogleGenerateContentProvider(apiKey);
    provider.scope = 'direct_full_suite';
    return provider;
  }

  /**
   * The blinded fixed-trace judge. It requests exactly `GOOGLE_EVAL_JUDGE_MODEL`
   * and only as a tool-free structured verdict, so it never reaches the sealed
   * candidate scope. The evaluator's budget wrapper prices and settles it.
   */
  static forEvalJudge(apiKey: string, transport?: GoogleGenerateContentTransport): GoogleGenerateContentProvider {
    const provider = new GoogleGenerateContentProvider(apiKey, transport);
    provider.scope = 'eval_judge';
    return provider;
  }

  constructor(
    apiKey: string,
    transport?: GoogleGenerateContentTransport,
  ) {
    // The ordinary adapter accepts the reviewed Gemini 3.7 model. Evaluator
    // Gemini 3.8 request construction is a pure helper consumed inside the
    // sealed authority; no public constructor or factory can opt an injected
    // transport into the evaluator's full-suite scope.
    if (transport) {
      this.transport = transport;
    } else {
      const client = new GoogleGenAI({
        apiKey,
        // One attempt means no SDK retry. The evaluation runner owns the
        // single-call budget and must observe every paid dispatch itself.
        httpOptions: { retryOptions: { attempts: 1 } },
      });
      this.transport = {
        models: {
          generateContent: (request, options) => client.models.generateContent({
            ...request,
            config: {
              ...request.config,
              abortSignal: options?.signal,
            },
          }),
          generateContentStream: (request, options) => client.models.generateContentStream({
            ...request,
            config: { ...request.config, abortSignal: options?.signal },
          }),
        },
      };
    }
  }

  prepare(request: ModelRequest): PreparedModelInvocation {
    const providerRequest = (
      deepFreeze(structuredClone(toGoogleRequest(request, this.scope, this.productionCanaryModel)))
    ) as unknown as Readonly<Record<string, unknown>>;
    return deepFreeze({
      provider: this.id,
      model: request.model,
      capabilities: this.capabilities,
      requestMetadata: request.requestMetadata,
      providerRequest,
    });
  }

  /** Preserve opaque Google continuation parts when an evaluator snapshots a response. */
  snapshotResponse(response: ModelResponse): ModelResponse {
    const snapshot = structuredClone(response);
    for (const [index, content] of response.content.entries()) {
      const continuation = googleContinuationParts.get(content);
      const clonedContent = snapshot.content[index];
      if (continuation && clonedContent) rememberGoogleContinuation(clonedContent, continuation);
    }
    return deepFreeze(snapshot);
  }

  async *respond(
    request: ModelRequest,
    options: ModelRespondOptions = {},
  ): AsyncIterable<NormalizedModelEvent> {
    validateModelCapabilities(this.id, this.capabilities, request, { streaming: options.stream });
    if (options.stream && !this.transport.models.generateContentStream) {
      throw new Error('Google transport does not support streaming');
    }
    const prepared = this.prepare(request);
    if (options.signal?.aborted) throw options.signal.reason;
    await options.beforeDispatch?.(prepared);
    let response: GenerateContentResponse;
    try {
      const payload = prepared.providerRequest as unknown as GenerateContentParameters;
      response = options.stream
        ? await collectGoogleStream(await this.transport.models.generateContentStream!(payload, { signal: options.signal }), options)
        : await this.transport.models.generateContent(payload, { signal: options.signal });
    } catch (error) {
      // Do not expose provider error text here. The runner receives a
      // constant-message adapter error plus only validated receipt fields:
      // the HTTP status and Google's structured status, reason and field
      // paths. A post-dispatch abort is terminal. Do not inspect a
      // provider-owned rejection in that case: even descriptor inspection can
      // invoke a hostile proxy trap before the runner can record its timeout.
      if (options.signal?.aborted) {
        throw createModelProviderAdapterError('provider_transport');
      }
      throw createModelProviderAdapterError(
        'provider_transport',
        googleTransportHttpStatus(error),
        googleTransportErrorReceipt(error),
      );
    }
    let normalized: ModelResponse;
    try {
      normalized = normalizeGoogleResponse(response);
    } catch (error) {
      logger.warn({ reason: normalizationReason(error) },
        'Google response normalization failed');
      throw createModelProviderAdapterError('adapter_response_normalization');
    }
    if (!googleReturnedModelIdentityMatches(request.model, normalized.model)) {
      throw new UnexpectedModelIdentityError('google', request.model, normalized.model);
    }
    yield { type: 'response_start', provider: this.id, model: normalized.model, id: normalized.id };
    for (const [index, item] of normalized.content.entries()) {
      if (item.type === 'text') yield { type: 'text_delta', index, text: item.text };
      else if (item.type === 'tool_call') yield { type: 'tool_call', index, call: item };
      else throw new Error('Google adapter emitted unsupported content');
    }
    yield { type: 'response_complete', response: normalized };
  }
}
