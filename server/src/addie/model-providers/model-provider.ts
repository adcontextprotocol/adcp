/**
 * Provider-neutral model boundary for Addie.
 *
 * Keep application orchestration outside this contract: providers prepare and
 * execute model requests, but never dispatch Addie tools, choose retries, or
 * select a fallback provider. Those decisions belong to Addie's common loop.
 */

export type ModelProviderId = 'anthropic' | 'openai' | 'google';
export type ModelProviderAdapterFailureKind =
  | 'provider_transport'
  | 'adapter_response_normalization';

export interface ModelProviderAdapterFailure {
  readonly kind: ModelProviderAdapterFailureKind;
  readonly httpStatus?: number;
}

/** The only message an adapter failure is allowed to expose to evaluators. */
export const MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE = 'Model provider adapter failure';

/**
 * Structured codes a provider attached to a failed request, for evaluator
 * diagnostics only. Every value is a validated code or path; provider message
 * text, descriptions and metadata are never carried.
 */
export interface ModelProviderErrorReceipt {
  /** Provider status name, e.g. a gRPC code such as `INVALID_ARGUMENT`. */
  readonly status?: string;
  /** Machine-readable reason, e.g. Google `ErrorInfo.reason` `API_KEY_INVALID`. */
  readonly reason?: string;
  /** Request field paths the provider rejected (`BadRequest.fieldViolations[].field`). */
  readonly fields?: readonly string[];
}

const PROVIDER_ERROR_CODE = /^[A-Z0-9_]{1,64}$/;
const PROVIDER_ERROR_FIELD = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[0-9]{1,6}\])*(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[[0-9]{1,6}\])*)*$/;
export const MODEL_PROVIDER_ERROR_RECEIPT_MAX_FIELDS = 5;
const PROVIDER_ERROR_FIELD_MAX_LENGTH = 128;

/** A provider error code is kept only when it is entirely a short upper-case code. */
export function validModelProviderErrorCode(value: unknown): string | undefined {
  return typeof value === 'string' && PROVIDER_ERROR_CODE.test(value) ? value : undefined;
}

/** A field path is kept only when it is a short dotted/indexed identifier path. */
export function validModelProviderErrorField(value: unknown): string | undefined {
  return typeof value === 'string'
    && value.length <= PROVIDER_ERROR_FIELD_MAX_LENGTH
    && PROVIDER_ERROR_FIELD.test(value)
    ? value
    : undefined;
}

/**
 * Returns a frozen receipt holding only fields that pass validation, or
 * undefined when none do. Invalid values are dropped, never truncated; a field
 * list with any invalid entry is dropped as a whole, and a valid list keeps at
 * most `MODEL_PROVIDER_ERROR_RECEIPT_MAX_FIELDS` paths.
 */
export function validModelProviderErrorReceipt(value: unknown): ModelProviderErrorReceipt | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const status = validModelProviderErrorCode(record.status);
  const reason = validModelProviderErrorCode(record.reason);
  const rawFields = Array.isArray(record.fields) ? record.fields : [];
  const fields = rawFields.map(validModelProviderErrorField);
  const safeFields = fields.length > 0 && fields.every((field) => field !== undefined)
    ? [...new Set(fields as string[])].slice(0, MODEL_PROVIDER_ERROR_RECEIPT_MAX_FIELDS)
    : [];
  if (status === undefined && reason === undefined && safeFields.length === 0) return undefined;
  return Object.freeze({
    ...(status === undefined ? {} : { status }),
    ...(reason === undefined ? {} : { reason }),
    ...(safeFields.length === 0 ? {} : { fields: Object.freeze(safeFields) }),
  });
}

function validHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= 100
    && value <= 599
    ? value
    : undefined;
}

// The caught provider value must never escape the adapter. Keeping the safe
// classification in a private field also prevents it from becoming artifact
// data through Error serialization.
class ModelProviderAdapterError extends Error {
  readonly #failure: ModelProviderAdapterFailure;
  // Kept apart from `failure()`, whose shape production logs already spread.
  readonly #providerErrorReceipt: ModelProviderErrorReceipt | undefined;

  constructor(
    kind: ModelProviderAdapterFailureKind,
    httpStatus?: number,
    providerErrorReceipt?: ModelProviderErrorReceipt,
  ) {
    super(MODEL_PROVIDER_ADAPTER_FAILURE_MESSAGE);
    this.name = 'ModelProviderAdapterError';
    const safeHttpStatus = validHttpStatus(httpStatus);
    this.#failure = Object.freeze({
      kind,
      ...(safeHttpStatus === undefined ? {} : { httpStatus: safeHttpStatus }),
    });
    this.#providerErrorReceipt = validModelProviderErrorReceipt(providerErrorReceipt);
  }

  failure(): ModelProviderAdapterFailure {
    return this.#failure;
  }

  providerErrorReceipt(): ModelProviderErrorReceipt | undefined {
    return this.#providerErrorReceipt;
  }
}

/**
 * Creates an adapter-owned error without preserving the caught provider value
 * or any provider-controlled diagnostic text. An optional receipt carries only
 * validated provider codes and field paths (see `ModelProviderErrorReceipt`).
 */
export function createModelProviderAdapterError(
  kind: ModelProviderAdapterFailureKind,
  httpStatus?: number,
  providerErrorReceipt?: ModelProviderErrorReceipt,
): Error {
  return new ModelProviderAdapterError(kind, httpStatus, providerErrorReceipt);
}

/** The validated provider error receipt on an adapter-owned error, if any. */
export function modelProviderAdapterErrorReceipt(error: unknown): ModelProviderErrorReceipt | undefined {
  try {
    return error instanceof ModelProviderAdapterError ? error.providerErrorReceipt() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Returns only adapter-owned metadata. Provider-thrown values cannot carry
 * this marker, and hostile proxies are treated as unclassified.
 */
export function modelProviderAdapterFailure(error: unknown): ModelProviderAdapterFailure | undefined {
  try {
    return error instanceof ModelProviderAdapterError ? error.failure() : undefined;
  } catch {
    return undefined;
  }
}
export type ModelFallbackReason =
  | 'primary_unavailable'
  | 'primary_rate_limited'
  | 'primary_timeout'
  | 'primary_capability_unsupported'
  | 'primary_policy_blocked';
export type LocalModelResponseReason =
  | 'cost_cap_exceeded'
  | 'provider_error'
  | 'stream_interrupted'
  | 'no_provider_response'
  | 'canned_response';
export type ModelResolution = 'exact' | 'provider_canonicalized' | 'fallback';
export type RequestedModelSelection =
  | { requested_provider: ModelProviderId; requested_model: string }
  | { requested_provider: null; requested_model: null };

export type ModelExecution =
  | {
      source: 'provider';
      requested_provider: ModelProviderId;
      requested_model: string;
      provider: ModelProviderId;
      model: string;
      model_resolution: ModelResolution;
      fallback_reason: ModelFallbackReason | null;
    }
  | ({ source: 'local'; reason: LocalModelResponseReason } & (
      | { requested_provider: ModelProviderId; requested_model: string }
      | { requested_provider: null; requested_model: null }
    ));

export function classifyLocalModelExecution(
  selection: RequestedModelSelection,
  reason: LocalModelResponseReason,
): Extract<ModelExecution, { source: 'local' }> {
  if ((selection.requested_provider === null) !== (selection.requested_model === null)) {
    throw new Error('Requested provider and model must be supplied together');
  }
  if (selection.requested_provider === null) {
    return { source: 'local', requested_provider: null, requested_model: null, reason };
  }
  return {
    source: 'local',
    requested_provider: selection.requested_provider,
    requested_model: selection.requested_model,
    reason,
  };
}
/**
 * `provider_default` intentionally means that no effort control is sent.
 * The remaining values are the reviewed cross-provider control vocabulary;
 * individual adapters expose only the values their selected model supports.
 */
export type ModelReasoningEffort = 'provider_default' | 'none' | 'low' | 'medium' | 'high';
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }

export interface ModelProviderCapabilities {
  streaming: boolean;
  structuredOutput: boolean;
  reasoning: boolean;
  reasoningEfforts: ReadonlyArray<ModelReasoningEffort>;
  customTools: boolean;
  providerWebSearch: boolean;
  imageInput: boolean;
  documentInput: boolean;
}

export interface ModelSystemBlock {
  text: string;
  /** Portable cache hint. Providers may reject unsupported hints. */
  cacheHint?: 'ephemeral';
}

export interface ModelTextContent {
  type: 'text';
  text: string;
}

export interface ModelImageContent {
  type: 'image';
  mediaType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
  data: string;
}

export interface ModelDocumentContent {
  type: 'document';
  mediaType: 'application/pdf';
  data: string;
}

export interface ModelToolCallContent {
  type: 'tool_call';
  id: string;
  name: string;
  input: JsonObject;
}

export interface ModelToolResultContent {
  type: 'tool_result';
  toolCallId: string;
  /** Required by providers that correlate results by both call ID and name. */
  toolName?: string;
  content: string | Array<ModelTextContent | ModelImageContent | ModelDocumentContent>;
  isError?: boolean;
}

/**
 * Same-provider continuation state, such as Anthropic server-tool results or
 * thinking blocks. It is explicitly non-portable and must never be sent to a
 * different provider during fallback.
 */
export interface ModelProviderStateContent {
  type: 'provider_state';
  provider: ModelProviderId;
  kind: string;
}

export interface ModelProviderToolCallContent {
  type: 'provider_tool_call';
  provider: ModelProviderId;
  id: string;
  name: string;
  /** Bounded, non-secret shape metadata; raw provider input remains private. */
  inputKeys: string[];
}

export interface ModelProviderToolResultContent {
  type: 'provider_tool_result';
  provider: ModelProviderId;
  toolCallId: string;
  name: string;
  resultCount: number;
  isError: boolean;
  errorCode?: string;
}

export interface ModelProviderToolReceipt {
  toolCallId: string;
  toolName: string;
  parameters: JsonObject;
  resultSummary: string;
  resultDetails: string;
  isError: boolean;
}

export type ModelMessageContent =
  | ModelTextContent
  | ModelImageContent
  | ModelDocumentContent
  | ModelToolCallContent
  | ModelToolResultContent
  | ModelProviderToolCallContent
  | ModelProviderToolResultContent
  | ModelProviderStateContent;

export interface ModelMessage {
  role: 'user' | 'assistant';
  content: ModelMessageContent[];
}

export interface ModelToolDefinition {
  name: string;
  description: string;
  inputSchema: Readonly<JsonObject>;
  cacheHint?: 'ephemeral';
}

export interface ModelProviderWebSearchTool {
  type: 'web_search';
}

export type ModelProviderTool = ModelProviderWebSearchTool;

export interface ModelOutputSchema {
  name: string;
  description?: string;
  schema: Readonly<JsonObject>;
  strict?: boolean;
}

/** Canonical custom/provider-tool selection policy translated only by adapters. */
export type ModelToolChoice =
  | { type: 'auto' }
  | { type: 'required' }
  | { type: 'tool'; name: string };

export interface ModelRequest {
  model: string;
  system: ModelSystemBlock[];
  messages: ModelMessage[];
  tools: ModelToolDefinition[];
  providerTools?: ModelProviderTool[];
  toolChoice?: ModelToolChoice;
  outputSchema?: ModelOutputSchema;
  reasoning?: { effort: ModelReasoningEffort };
  maxOutputTokens: number;
  requestMetadata?: Readonly<Record<string, string | number | boolean>>;
}

export type ModelFinishReason =
  | 'stop'
  | 'tool_calls'
  | 'length'
  | 'refusal'
  | 'continue';

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
  /**
   * OpenAI Responses exposes this as `output_tokens_details.reasoning_tokens`.
   * It is a separately recorded breakdown, not an additional output total.
   */
  reasoningTokens?: number;
  cacheWriteTokens?: number;
  cacheReadTokens?: number;
}

export interface ModelResponse {
  provider: ModelProviderId;
  model: string;
  id: string;
  content: ModelMessageContent[];
  finishReason: ModelFinishReason;
  /** Bounded provider value for diagnostics; orchestration must use finishReason. */
  providerFinishReason: string;
  usage: ModelUsage;
}

export type NormalizedModelEvent =
  | { type: 'response_start'; provider: ModelProviderId; model: string; id?: string }
  | { type: 'text_delta'; index: number; text: string }
  | {
      type: 'tool_call_delta';
      index: number;
      id?: string;
      name?: string;
      inputJsonDelta?: string;
    }
  | { type: 'tool_call'; index: number; call: ModelToolCallContent }
  | { type: 'provider_tool_call'; index: number; call: ModelProviderToolCallContent }
  | { type: 'provider_tool_result'; index: number; result: ModelProviderToolResultContent }
  | { type: 'provider_state'; index: number; state: ModelProviderStateContent }
  | { type: 'response_complete'; response: ModelResponse };

export interface PreparedRequestDiagnosticComponents {
  systemBlocks: readonly unknown[];
  toolSchemas: ReadonlyArray<{ name: string; payload: unknown }>;
  messagePayloads: readonly unknown[];
}

export interface PreparedModelInvocation {
  provider: ModelProviderId;
  model: string;
  capabilities: ModelProviderCapabilities;
  /** Application correlation metadata; not silently forwarded to providers. */
  requestMetadata?: Readonly<Record<string, string | number | boolean>>;
  /** Exact object handed to the SDK, exposed for last-moment signed parity. */
  providerRequest: Readonly<Record<string, unknown>>;
  /**
   * Optional ordered SDK payload components for compatibility-sensitive
   * diagnostics. Adapters whose translated SDK envelope diverges from the
   * canonical request should provide these to preserve established hashes.
   */
  diagnosticComponents?: Readonly<PreparedRequestDiagnosticComponents>;
}

export interface ModelRespondOptions {
  signal?: AbortSignal;
  /** Request the provider's streaming transport while retaining normalized events. */
  stream?: boolean;
  /**
   * Observability-only progress signal emitted before terminal validation.
   * Callers must not expose buffered content or execute tools from this hook.
   */
  onStreamProgress?: (event: { type: 'content_delta' }) => void;
  /**
   * Visible reply text as the provider streams it, before terminal
   * validation. `block` identifies the reply text block the delta belongs to;
   * concatenating the deltas of each block and joining blocks with a blank
   * line reproduces the accepted turn's text. Reasoning text is never sent.
   * Only the voice surface's sentence releaser consumes this, and it re-checks
   * the accepted response before relying on anything it released.
   */
  onTextDelta?: (event: { block: number; text: string }) => void;
  /** Runs immediately before the one SDK dispatch made by this iterator. */
  beforeDispatch?: (prepared: PreparedModelInvocation) => void | Promise<void>;
}

export interface ModelProvider {
  readonly id: ModelProviderId;
  readonly capabilities: ModelProviderCapabilities;
  prepare(request: ModelRequest): PreparedModelInvocation;
  respond(request: ModelRequest, options?: ModelRespondOptions): AsyncIterable<NormalizedModelEvent>;
  /**
   * Optionally make an immutable response snapshot while retaining adapter-only
   * continuation bindings. The returned value must be structurally identical
   * to `response`; this is for opaque state such as a provider thought token,
   * never a second normalization path.
   */
  snapshotResponse?(response: ModelResponse): ModelResponse;
  deriveProviderToolReceipt?(
    call: ModelProviderToolCallContent,
    result: ModelProviderToolResultContent,
    disclosure: 'production' | 'redacted',
  ): ModelProviderToolReceipt;
}

export class UnsupportedModelCapabilityError extends Error {
  constructor(
    readonly provider: ModelProviderId,
    readonly capability: keyof ModelProviderCapabilities,
  ) {
    super(`${provider} provider does not support requested capability: ${capability}`);
    this.name = 'UnsupportedModelCapabilityError';
  }
}

export class UnexpectedModelIdentityError extends Error {
  constructor(
    readonly provider: ModelProviderId,
    readonly expectedModel: string,
    readonly actualModel: string,
  ) {
    super(`${provider} returned an unexpected model identity`);
    this.name = 'UnexpectedModelIdentityError';
  }
}
