import { responseClient } from '../addie/response-client.js';
import { selectResponseModel } from '../addie/response-provider-policy.js';
/**
 * Chat with Addie MCP Tool
 *
 * Exposes Addie's conversational AI as a single MCP tool.
 * This allows external partners to embed Addie in their applications
 * without needing to call individual knowledge tools.
 *
 * For anonymous/partner access (safe tools only):
 * - search_docs, get_doc: Public documentation
 * - search_repos: Public GitHub repos (OpenRTB, MCP, A2A specs, etc.)
 * - search_resources, get_recent_news: Curated public content
 * - Directory tools: Public member/agent/publisher info
 * - search_members: Rich card-based member search (public profiles only)
 *
 * NOT available to anonymous (require Slack membership):
 * - search_slack, get_channel_activity: Internal community discussions
 * - bookmark_resource: Writes to database
 */

import { AddieClaudeClient } from '../addie/claude-client.js';
import { AddieModelConfig } from '../config/models.js';
import {
  KNOWLEDGE_TOOLS,
  createKnowledgeToolHandlers,
  isKnowledgeReady,
} from '../addie/mcp/knowledge-search.js';
import {
  DIRECTORY_TOOLS,
  createDirectoryToolHandlers,
} from '../addie/mcp/directory-tools.js';
import {
  MEMBER_TOOLS,
  createMemberToolHandlers,
} from '../addie/mcp/member-tools.js';
import { createLogger } from '../logger.js';
import { buildAuthoritativeTemporalContext } from '../addie/temporal-context.js';
import type { AddieTool } from '../addie/types.js';
import type { MCPAuthContext } from './auth.js';

const logger = createLogger('mcp-chat');

export const MCP_CHAT_LIMITS = {
  messageLength: 4_000,
  historyItems: 20,
  historyItemLength: 4_000,
  historyTotalLength: 32_000,
} as const;

/**
 * Knowledge tools safe for anonymous users (no Slack access, no writes)
 * Directory tools are also available to anonymous users (public data)
 * but are registered separately below.
 */
export const ANONYMOUS_SAFE_KNOWLEDGE_TOOLS = new Set([
  'search_docs',
  'get_doc',
  'search_repos',
  'search_resources',
  'get_recent_news',
]);

/**
 * Conversation message for history
 */
interface ConversationMessage {
  role: 'user' | 'assistant';
  content: string;
}

/**
 * Chat tool response
 */
interface ChatResponse {
  response: string;
  tools_used: string[];
}

/**
 * Lazy-initialized Claude client for chat tool
 * Uses a separate instance from the main Addie handler to avoid state conflicts
 */
let chatClient: AddieClaudeClient | null = null;

function getChatClient(): AddieClaudeClient {
  if (!chatClient) {
    const apiKey = process.env.ADDIE_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error('Anthropic API key not configured');
    }

    chatClient = new AddieClaudeClient(apiKey, AddieModelConfig.chat);

    // Register knowledge + directory tools for MCP callers.
    // MCP keeps its existing anonymous-safe knowledge and directory surface.
    // Response provider policy does not change caller authorization.
    //
    // MCP chat_with_addie is invoked without a per-call auth context, so all
    // callers here are treated as anonymous — handlers are scoped to exclude
    // user-bookmarked URLs and strip Addie-generated notes that could carry
    // prompt-injection text from arbitrary fetched content.
    const knowledgeHandlers = createKnowledgeToolHandlers({
      anonymous: true,
      slackAccess: { kind: 'public-only' },
    });
    for (const tool of KNOWLEDGE_TOOLS) {
      if (ANONYMOUS_SAFE_KNOWLEDGE_TOOLS.has(tool.name)) {
        const handler = knowledgeHandlers.get(tool.name);
        if (handler) {
          chatClient.registerTool(tool, handler);
        }
      }
    }

    // Register directory tools (public member/agent/publisher lookup - safe for anonymous)
    const directoryHandlers = createDirectoryToolHandlers();
    for (const tool of DIRECTORY_TOOLS) {
      const handler = directoryHandlers.get(tool.name);
      if (handler) {
        chatClient.registerTool(tool, handler);
      }
    }

    // Register search_members for rich card-based member search (null-safe for anonymous)
    const anonMemberHandlers = createMemberToolHandlers(null);
    const searchMembersTool = MEMBER_TOOLS.find(t => t.name === 'search_members');
    const searchMembersHandler = anonMemberHandlers.get('search_members');
    if (searchMembersTool && searchMembersHandler) {
      chatClient.registerTool(searchMembersTool, searchMembersHandler);
    }

    logger.info({ tools: chatClient.getRegisteredTools() }, 'MCP Chat: Client initialized');
  }

  return chatClient;
}

/**
 * The chat_with_addie tool definition
 */
export const CHAT_TOOL: AddieTool = {
  name: 'chat_with_addie',
  description: `Chat with Addie, the AgenticAdvertising.org community assistant. Addie is an expert on:
- AdCP (Advertising Context Protocol) - the open standard for AI-powered advertising
- MCP (Model Context Protocol) and A2A (Agent-to-Agent) protocols
- IAB Tech Lab specifications (OpenRTB, VAST, etc.)
- Ad tech industry trends and best practices
- AgenticAdvertising.org member directory, registered agents, and publishers

Addie can search documentation, code repositories, the member directory, and curated industry resources to answer questions.

Use this for conversational questions about ad tech, protocols, member organizations, and the advertising industry.
Include 'history' for multi-turn conversations.`,
  usage_hints: 'Use when the user wants to have a conversation about ad tech topics or needs help understanding protocols.',
  input_schema: {
    type: 'object',
    properties: {
      message: {
        type: 'string',
        description: 'The message to send to Addie',
        maxLength: MCP_CHAT_LIMITS.messageLength,
      },
      history: {
        type: 'array',
        description: 'Optional conversation history for context (most recent last)',
        maxItems: MCP_CHAT_LIMITS.historyItems,
        items: {
          type: 'object',
          properties: {
            role: {
              type: 'string',
              enum: ['user', 'assistant'],
              description: 'Who sent the message',
            },
            content: {
              type: 'string',
              description: 'The message content',
              maxLength: MCP_CHAT_LIMITS.historyItemLength,
            },
          },
          required: ['role', 'content'],
        },
      },
    },
    required: ['message'],
  },
};

/**
 * Handle the chat_with_addie tool call
 */
export async function handleChatTool(
  args: Record<string, unknown>,
  authContext?: MCPAuthContext,
): Promise<string> {
  const message = args.message;
  const history = args.history as ConversationMessage[] | undefined;

  if (!message || typeof message !== 'string') {
    return JSON.stringify({
      error: 'message is required and must be a string',
    });
  }

  if (message.length > MCP_CHAT_LIMITS.messageLength) {
    return JSON.stringify({
      error: `message must be at most ${MCP_CHAT_LIMITS.messageLength} characters`,
    });
  }

  if (history !== undefined) {
    if (!Array.isArray(history) || history.length > MCP_CHAT_LIMITS.historyItems) {
      return JSON.stringify({
        error: `history must contain at most ${MCP_CHAT_LIMITS.historyItems} messages`,
      });
    }

    let totalHistoryLength = 0;
    for (const entry of history) {
      if (!entry || typeof entry !== 'object' ||
          (entry.role !== 'user' && entry.role !== 'assistant') ||
          typeof entry.content !== 'string' ||
          entry.content.length > MCP_CHAT_LIMITS.historyItemLength) {
        return JSON.stringify({
          error: `history entries require a valid role and content of at most ${MCP_CHAT_LIMITS.historyItemLength} characters`,
        });
      }
      totalHistoryLength += entry.content.length;
    }

    if (totalHistoryLength > MCP_CHAT_LIMITS.historyTotalLength) {
      return JSON.stringify({
        error: `history content must total at most ${MCP_CHAT_LIMITS.historyTotalLength} characters`,
      });
    }
  }

  // Check if knowledge search is ready
  if (!isKnowledgeReady()) {
    return JSON.stringify({
      error: 'Addie is still initializing. Please try again in a moment.',
    });
  }

  try {
    const client = getChatClient();

    // Convert history to thread context format expected by AddieClaudeClient
    const threadContext = history?.map((msg) => ({
      user: msg.role === 'user' ? 'user' : 'assistant',
      text: msg.content,
    }));

    // Cost cap (#2790 / #2950): bucket by the authenticated MCP sub
    // when available. In prod, MCP auth is OAuth Bearer, so `sub` is
    // the user or M2M client id — either is a legitimate per-caller
    // bucket key. The anonymous tier (~$1/day) is the right ceiling
    // for safe-tools-only chat traffic. If auth is disabled (dev
    // mode) or the sub is missing, fall back to `uncapped: true` so
    // local testing isn't budget-limited; prod MCP requires auth by
    // default so the fallback doesn't expose a production surface.
    const sub = authContext?.sub;
    const costOption = sub && sub !== 'anonymous'
      ? { costScope: { userId: `mcp:${sub}`, tier: 'anonymous' as const } }
      : { uncapped: true as const };

    // chat_with_addie is stateless: the caller supplies history and there is
    // no durable conversation id to bucket on, so MCP never joins the response
    // canary and stays on the control model.
    const response = await responseClient(client, 'mcp', undefined, selectResponseModel(null)).processMessage(
      message,
      threadContext,
      undefined, // No request-specific tools for anonymous
      undefined, // No rules override
      {
        maxIterations: 5,
        requestContext: buildAuthoritativeTemporalContext(),
        ...costOption,
      }, // Lower iteration limit for anonymous users
    );

    const result: ChatResponse = {
      response: response.text,
      tools_used: response.tools_used,
    };

    return JSON.stringify(result);
  } catch (error) {
    logger.error({ error }, 'MCP Chat: Error processing message');
    return JSON.stringify({
      error: error instanceof Error ? error.message : 'Failed to process message',
    });
  }
}

/**
 * Create the chat tool handler map
 */
export function createChatToolHandler(): Map<
  string,
  (args: Record<string, unknown>, authContext?: MCPAuthContext) => Promise<string>
> {
  const handlers = new Map<
    string,
    (args: Record<string, unknown>, authContext?: MCPAuthContext) => Promise<string>
  >();
  handlers.set(CHAT_TOOL.name, handleChatTool);
  return handlers;
}
