import type { AddieClaudeClient, AddieResponse, ProcessMessageOptions, StreamEvent } from './claude-client.js';
import { AddieModelConfig } from '../config/models.js';
import { createLogger } from '../logger.js';
import { GoogleGenerateContentProvider } from './model-providers/google-generate-content-provider.js';
import {
  responseSelectionLogFields,
  type ResponseModelSelection,
} from './response-provider-policy.js';

export type ResponseClient = Pick<AddieClaudeClient, 'processMessageStream'>
  & Partial<Pick<AddieClaudeClient, 'processMessage'>>
  & Partial<Pick<AddieClaudeClient, 'getRegisteredTools' | 'forkForGeminiDirect'>>;
type Surface = 'web' | 'slack' | 'mcp' | 'email' | 'tavus';
const logger = createLogger('addie-response-provider');
const clients = new WeakMap<ResponseClient, AddieClaudeClient>();
// Canary forks are separate so the control path stays exactly as it was: its
// own fork, adapter and Google circuit. Keyed by the one reviewed canary model.
const canaryClients = new WeakMap<ResponseClient, Map<string, AddieClaudeClient>>();

/**
 * Content-free outcome fields for comparing response arms: counts, timings
 * and typed truncation labels only, never message text, tool input or output.
 */
function responseOutcomeLogFields(response: AddieResponse) {
  return {
    total_llm_ms: response.timing?.total_llm_ms,
    total_tool_ms: response.timing?.total_tool_execution_ms,
    iterations: response.timing?.iterations,
    tool_calls: response.tool_executions.length,
    tool_errors: response.tool_executions.filter(tool => tool.is_error).length,
    empty_response: !response.text.trim(),
    output_truncation_source: response.output_truncation?.source ?? null,
    flagged: response.flagged === true,
  };
}

function isProviderFailure(response: AddieResponse): boolean {
  return response.model_execution.source === 'local'
    && ['provider_error', 'stream_interrupted'].includes(response.model_execution.reason);
}

function fallbackResponse(response: AddieResponse, requestedModel: string): AddieResponse {
  return {
    ...response,
    model_execution: response.model_execution.source === 'provider' ? {
      ...response.model_execution,
      requested_provider: 'google', requested_model: requestedModel,
      model_resolution: 'fallback', fallback_reason: 'primary_unavailable',
    } : {
      ...response.model_execution, requested_provider: 'google', requested_model: requestedModel,
    },
  };
}

/**
 * One response policy across delivery surfaces. Callers still own authorization,
 * durable reservations/checkpoints, cost scope and delivery. A turn snapshots its
 * policy and model in `selection` (see `selectResponseModel`); neither rollback
 * nor failure restarts an action on another provider. `selection` is required:
 * callers pass the same one they use for cost admission and provenance, built
 * from the conversation's durable thread id (or null where a surface has none),
 * so a missed call site fails to compile rather than silently skipping the canary.
 */
export function responseClient(client: ResponseClient, surface: Surface, hooks: {
  fallbackOptions?: (options?: ProcessMessageOptions) => Promise<{
    tools: Parameters<AddieClaudeClient['processMessage']>[2]; options: ProcessMessageOptions;
  }>;
  onFailure?: (reason: string, executions: AddieResponse['tool_executions']) => void;
} | undefined, selection: ResponseModelSelection): Pick<AddieClaudeClient, 'processMessage' | 'processMessageStream'> {
  const logFields = responseSelectionLogFields(selection);
  const sonnetOptions = (options?: ProcessMessageOptions): ProcessMessageOptions => ({
    ...options, modelOverride: AddieModelConfig.chat, directToolSession: undefined,
  });
  const candidate = () => {
    if (!process.env.GEMINI_API_KEY || !client.forkForGeminiDirect) {
      throw new Error('Gemini response provider unavailable');
    }
    if (selection.canaryArm === 'canary') {
      let forks = canaryClients.get(client);
      if (!forks) canaryClients.set(client, forks = new Map());
      let fork = forks.get(selection.model);
      if (!fork) {
        fork = client.forkForGeminiDirect(GoogleGenerateContentProvider.forProductionResponses(
          process.env.GEMINI_API_KEY, undefined, { canaryModel: selection.model },
        ), { canaryModel: selection.model });
        forks.set(selection.model, fork);
      }
      return fork;
    }
    let fork = clients.get(client);
    if (!fork) {
      fork = client.forkForGeminiDirect(GoogleGenerateContentProvider.forProductionResponses(process.env.GEMINI_API_KEY));
      clients.set(client, fork);
    }
    return fork;
  };
  const directOptions = (
    tools: Parameters<AddieClaudeClient['processMessage']>[2],
    options: ProcessMessageOptions | undefined, reserve: () => void,
  ): ProcessMessageOptions => {
    // Routed surfaces retain their exact allowlist. This session does not add
    // discovery or widen a router's safe/anonymous/teaching capability boundary.
    const allowed = options?.allowedToolNames ?? [
      ...(client.getRegisteredTools?.() ?? []), ...(tools?.tools.map(tool => tool.name) ?? []),
    ];
    return {
      ...options, modelOverride: selection.model, disableServerTools: true, allowedToolNames: allowed,
      directToolSession: options?.directToolSession ?? {
        visibleToolNames: () => new Set(allowed),
        selectedToolSetNames: () => [...(options?.selectedToolSetNames ?? [])],
      },
      ...(options?.reserveSideEffect && { reserveSideEffect: async request => {
        reserve(); // Before awaiting: a failed write can have an uncertain outcome.
        await options.reserveSideEffect!(request);
      } }),
    };
  };
  const failed = (actionReserved: boolean, executions: AddieResponse['tool_executions']) => {
    const reason = actionReserved ? 'provider_error_after_action'
      : selection.automaticFallback ? 'provider_error' : 'automatic_fallback_disabled';
    hooks?.onFailure?.(reason, executions);
    logger.warn({ event: 'addie_response_provider_failure', surface, ...logFields, reason,
      action_reserved: actionReserved }, 'Addie response provider failed');
    return !actionReserved && selection.automaticFallback;
  };
  const report = (response: AddieResponse) => {
    logger.info({ event: 'addie_response_provider', surface, ...logFields,
      model_execution: response.model_execution, ...responseOutcomeLogFields(response) },
    'Addie response provider completed');
    return response;
  };
  return {
    async processMessage(message, history, tools, rules, options) {
      if (selection.provider === 'sonnet') {
        return report(await client.processMessage!(message, history, tools, rules, sonnetOptions(options)));
      }
      let actionReserved = false;
      let response: AddieResponse | undefined;
      try {
        response = await candidate().processMessage(message, history, tools, rules,
          directOptions(tools, options, () => { actionReserved = true; }));
        if (!isProviderFailure(response)) return report(response);
      } catch { /* Fail closed unless explicitly enabled before an action. */ }
      if (!failed(actionReserved, response?.tool_executions ?? [])) {
        throw new Error(actionReserved
          ? 'Gemini could not finish after an action reservation; recorded outcomes were preserved.'
          : 'Addie response provider unavailable');
      }
      const fallback = await hooks?.fallbackOptions?.(options);
      return report(fallbackResponse(await client.processMessage!(message, history, fallback?.tools ?? tools, rules,
        sonnetOptions(fallback?.options ?? options)), selection.model));
    },
    async *processMessageStream(message, history, tools, options) {
      // Sentence delivery is live voice only. Every other surface keeps
      // whole-turn buffering even if a caller passes the option by mistake.
      if (surface !== 'tavus' && options?.incrementalTextDelivery) {
        options = { ...options, incrementalTextDelivery: undefined };
      }
      const liveText = options?.incrementalTextDelivery === 'sentence';
      if (selection.provider === 'sonnet') {
        for await (const event of client.processMessageStream(message, history, tools, sonnetOptions(options))) {
          if (event.type === 'done') report(event.response);
          yield event;
        }
        return;
      }
      const buffered: StreamEvent[] = [];
      let actionReserved = false;
      let textSpoken = false;
      let response: AddieResponse | undefined;
      let failedStream = false;
      let iterator: AsyncGenerator<StreamEvent> | undefined;
      try {
        try {
          iterator = candidate().processMessageStream(message, history, tools,
            directOptions(tools, options, () => { actionReserved = true; }));
        } catch { failedStream = true; }
        while (iterator) {
          let next: IteratorResult<StreamEvent>;
          try { next = await iterator.next(); }
          catch { failedStream = true; break; }
          if (next.done) break;
          const event = next.value;
          // Live voice: a released sentence goes to speech now. Once one has
          // been spoken the turn is committed to this provider, like an
          // action reservation: a fallback would repeat or contradict it.
          if (liveText && event.type === 'text' && event.incremental) {
            textSpoken = true;
            yield event;
            continue;
          }
          buffered.push(event);
          // Yield receipts before advancing the provider: consumer checkpoint
          // failure/return must close this generator without fallback.
          if (event.type === 'tool_start' || event.type === 'tool_end') yield event;
          if (event.type === 'done') response = event.response;
          if (event.type === 'error' || event.type === 'stream_error') failedStream = true;
        }
      } finally {
        await iterator?.return(undefined);
      }
      if (!failedStream && response && !isProviderFailure(response)) {
        report(response);
        for (const event of buffered) {
          if (event.type !== 'tool_start' && event.type !== 'tool_end') yield event;
        }
        return;
      }
      const executions = buffered.flatMap(event => event.type === 'tool_end' ? [event.execution] : []);
      if (textSpoken) {
        hooks?.onFailure?.('provider_error_after_speech', executions);
        logger.warn({ event: 'addie_response_provider_failure', surface, ...logFields,
          reason: 'provider_error_after_speech', action_reserved: actionReserved }, 'Addie response provider failed');
        yield { type: 'stream_error', deltasBeforeError: 0, tool_executions: executions,
          certification_reserve_used: buffered.some(event => event.type === 'stream_error' && event.certification_reserve_used),
          reason: 'Gemini stopped after part of the answer was spoken. The spoken part was not repeated by another provider.' };
        return;
      }
      if (!failed(actionReserved, executions)) {
        yield { type: 'stream_error', deltasBeforeError: 0, tool_executions: executions,
          certification_reserve_used: buffered.some(event => event.type === 'stream_error' && event.certification_reserve_used),
          reason: actionReserved
            ? 'Gemini could not finish after an action was reserved. Its recorded outcome was preserved; the action was not automatically repeated.'
            : 'Addie response provider unavailable. Please try again later.' };
        return;
      }
      const fallback = await hooks?.fallbackOptions?.(options);
      for await (const event of client.processMessageStream(message, history, fallback?.tools ?? tools,
        sonnetOptions(fallback?.options ?? options))) {
        yield event.type === 'done' ? { ...event, response: report(fallbackResponse(event.response, selection.model)) } : event;
      }
    },
  };
}
