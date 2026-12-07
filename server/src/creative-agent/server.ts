/**
 * MCP server for the reference creative agent, built on `@adcp/sdk`'s
 * `createAdcpServer`.
 *
 * The SDK owns everything that is not creative-specific: release
 * negotiation over `adcp_version` / `adcp_major_version` (including
 * `VERSION_UNSUPPORTED`), the response envelope (`status`, `adcp_version`,
 * `context` echo), the `adcp_error` tool-error shape, projection of each
 * response to the served release, and the `adcp` capability block
 * (`idempotency`, `supported_versions`). The pure handlers in
 * `task-handlers.ts` supply only the creative bodies.
 */

import { adcpError, createAdcpServer, InMemoryStateStore } from '@adcp/sdk/server/legacy/v5';
import type { AdcpLogger, AdcpServer } from '@adcp/sdk/server/legacy/v5';
import { createLogger } from '../logger.js';
import {
  buildCreativeCapabilityBlock,
  buildReferenceFormats,
  handleListCreativeFormats,
  handlePreviewCreative,
  type PreviewError,
} from './task-handlers.js';

/** Newest release the agent serves; handlers produce this release's shapes. */
export const CREATIVE_AGENT_ADCP_VERSION = '3.3';

/**
 * Releases the agent serves. Both have identical bodies for the three tools,
 * so the SDK's per-release projection only changes the envelope echo. 3.0 and
 * 3.1 pins get `VERSION_UNSUPPORTED`: their creative capability and
 * list-format shapes differ (#9242).
 */
export const CREATIVE_AGENT_SUPPORTED_VERSIONS = ['3.2', '3.3'] as const;

const logger = createLogger('creative-agent-mcp');

/**
 * The agent keeps no AdCP state (previews live in preview-store.ts), so the
 * SDK's state store is never written. It must still be passed explicitly:
 * the SDK refuses its implicit in-memory default outside test/development.
 */
const stateStore = new InMemoryStateStore();

/**
 * The SDK logs this at error level on every construction, i.e. every request.
 * It is expected here: the agent only previews, and every creative specialism
 * requires build_creative or sync_creatives, so it claims none.
 */
const NO_CREATIVE_SPECIALISM = 'createAdcpServer: creative handlers are wired but capabilities.specialisms';

const sdkLogger: AdcpLogger = {
  debug: (message, meta) => logger.debug(meta ?? {}, message),
  info: (message, meta) => logger.info(meta ?? {}, message),
  warn: (message, meta) => logger.warn(meta ?? {}, message),
  error: (message, meta) => message.startsWith(NO_CREATIVE_SPECIALISM)
    ? logger.debug(meta ?? {}, message)
    : logger.error(meta ?? {}, message),
};

type Args = Record<string, unknown>;

/**
 * A preview request that names no `request_type` has always been served as a
 * single preview. The wire schema requires the field, so default it before
 * the SDK validates the request. Mutates and returns the JSON-RPC body.
 */
export function withPreviewRequestDefaults<T>(body: T): T {
  const message = body as { method?: unknown; params?: { name?: unknown; arguments?: unknown } } | null;
  if (!message || typeof message !== 'object' || message.method !== 'tools/call') return body;
  const params = message.params;
  if (!params || params.name !== 'preview_creative') return body;
  const args = params.arguments;
  if (args === undefined) {
    params.arguments = { request_type: 'single' };
  } else if (args && typeof args === 'object' && !Array.isArray(args)
    && (args as Args).request_type === undefined) {
    (args as Args).request_type = 'single';
  }
  return body;
}

function toAdcpErrorResponse(error: PreviewError) {
  return adcpError(error.code, {
    recovery: error.recovery,
    message: error.message,
    ...(error.field !== undefined && { field: error.field }),
  });
}

/**
 * Build the per-request MCP server. `principalId` scopes the preview-asset
 * proxy quota; it is not an AdCP identity.
 */
export function createCreativeAgentServer(agentBaseUrl: string, principalId = 'in-process'): AdcpServer {
  const formats = buildReferenceFormats(agentBaseUrl);

  return createAdcpServer({
    name: 'AdCP Reference Creative Agent',
    version: '1.0.0',
    adcpVersion: CREATIVE_AGENT_ADCP_VERSION,
    logger: sdkLogger,
    stateStore,
    // The deprecated list_creative_formats stays discoverable for 3.x peers.
    mcpToolProfile: 'all',
    // Give generic MCP clients the request keys in tools/list.
    exposeToolSchemas: true,
    // Requests that fail the wire schema are logged, not refused: the
    // handlers' own checks keep answering them with the error codes buyers
    // already key on (no renames, #9242). Responses keep the SDK default:
    // strict outside production, so drift fails tests rather than buyers.
    validation: { requests: 'warn' },
    // structuredContent carries the payload. Repeating it in content[].text
    // doubles every response (the format catalog is large); see
    // docs/building/by-layer/L0/mcp-response-extraction.mdx.
    structuredContentTextFallback: 'never',
    capabilities: {
      major_versions: [3],
      supported_versions: [...CREATIVE_AGENT_SUPPORTED_VERSIONS],
      creative: {},
      overrides: {
        creative: buildCreativeCapabilityBlock(formats) as never,
      },
    },
    creative: {
      listCreativeFormats: async params =>
        handleListCreativeFormats(params as unknown as Args, formats) as never,
      previewCreative: async params => {
        const result = handlePreviewCreative(params as unknown as Args, formats, agentBaseUrl, principalId);
        // A single or variant request that fails returns only `errors`; that
        // matches no preview_creative response arm, so surface it as a tool
        // error. Batch failures stay per item inside `results`.
        const errors = (result as { errors?: PreviewError[] }).errors;
        if (Array.isArray(errors) && errors.length > 0 && result.response_type === undefined) {
          return toAdcpErrorResponse(errors[0]) as never;
        }
        return result as never;
      },
    },
  });
}
