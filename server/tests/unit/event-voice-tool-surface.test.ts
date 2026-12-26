/**
 * Enumerates the event-session tool surface against every tool the voice
 * surface can register, so a newly added tool cannot silently reach a public
 * event call, and the separate per-session event cost scope.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const knowledgeHandlerOptions = vi.hoisted(() => [] as unknown[]);
vi.mock('../../src/addie/mcp/knowledge-search.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/addie/mcp/knowledge-search.js')>();
  return {
    ...actual,
    createKnowledgeToolHandlers: (options?: Parameters<typeof actual.createKnowledgeToolHandlers>[0]) => {
      knowledgeHandlerOptions.push(options);
      return actual.createKnowledgeToolHandlers(options);
    },
  };
});
import { KNOWLEDGE_TOOLS, SLACK_KNOWLEDGE_TOOL_NAMES } from '../../src/addie/mcp/knowledge-search.js';
import { SCHEMA_TOOLS } from '../../src/addie/mcp/schema-tools.js';
import { DIRECTORY_TOOLS } from '../../src/addie/mcp/directory-tools.js';
import { BRAND_TOOLS } from '../../src/addie/mcp/brand-tools.js';
import { MEMBER_TOOLS } from '../../src/addie/mcp/member-tools.js';
import { BILLING_TOOLS } from '../../src/addie/mcp/billing-tools.js';
import { ESCALATION_TOOLS } from '../../src/addie/mcp/escalation-tools.js';
import { ADCP_TOOLS } from '../../src/addie/mcp/adcp-tools.js';
import { ADMIN_TOOLS } from '../../src/addie/mcp/admin-tools.js';
import { EVENT_ADMIN_TOOLS, EVENT_READONLY_TOOLS } from '../../src/addie/mcp/event-tools.js';
import { MEETING_TOOLS } from '../../src/addie/mcp/meeting-tools.js';
import { COLLABORATION_TOOLS } from '../../src/addie/mcp/collaboration-tools.js';
import { COMMITTEE_LEADER_TOOLS } from '../../src/addie/mcp/committee-leader-tools.js';
import { MOLTBOOK_TOOLS } from '../../src/addie/mcp/moltbook-tools.js';
import { SI_HOST_TOOLS } from '../../src/addie/mcp/si-host-tools.js';
import { PROPERTY_TOOLS } from '../../src/addie/mcp/property-tools.js';
import type { AddieTool } from '../../src/addie/types.js';
import {
  buildEventVoiceToolSurface,
  eventSessionCostScope,
  EVENT_VOICE_ALLOWED_TOOL_NAMES,
} from '../../src/addie/event-voice-session.js';
import {
  checkCostCap,
  formatCapExceededMessage,
  recordCost,
  resolveEventSessionDailyBudgetUsd,
  __createInMemoryCostStore,
  __setCostTrackerStore,
} from '../../src/addie/claude-cost-tracker.js';

// Reviewed snapshot. Adding a tool to event sessions means editing this list.
const REVIEWED_EVENT_TOOLS = [
  'search_docs',
  'get_doc',
  'search_repos',
  'search_resources',
  'get_recent_news',
  'get_schema',
  'list_schemas',
];

const EVERY_VOICE_TOOL: AddieTool[] = [
  ...KNOWLEDGE_TOOLS, ...SCHEMA_TOOLS, ...DIRECTORY_TOOLS, ...BRAND_TOOLS, ...MEMBER_TOOLS,
  ...BILLING_TOOLS, ...ESCALATION_TOOLS, ...ADCP_TOOLS, ...ADMIN_TOOLS, ...EVENT_READONLY_TOOLS,
  ...EVENT_ADMIN_TOOLS, ...MEETING_TOOLS, ...COLLABORATION_TOOLS, ...COMMITTEE_LEADER_TOOLS,
  ...MOLTBOOK_TOOLS, ...SI_HOST_TOOLS, ...PROPERTY_TOOLS,
];
const PRIVILEGED_TOOLS = new Set([
  ...DIRECTORY_TOOLS, ...BRAND_TOOLS, ...MEMBER_TOOLS, ...BILLING_TOOLS, ...ESCALATION_TOOLS,
  ...ADCP_TOOLS, ...ADMIN_TOOLS, ...EVENT_READONLY_TOOLS, ...EVENT_ADMIN_TOOLS, ...MEETING_TOOLS,
  ...COLLABORATION_TOOLS, ...COMMITTEE_LEADER_TOOLS, ...MOLTBOOK_TOOLS, ...SI_HOST_TOOLS,
  ...PROPERTY_TOOLS,
].map((tool) => tool.name));

describe('event voice tool surface', () => {
  it('matches the reviewed allowlist exactly', () => {
    expect([...EVENT_VOICE_ALLOWED_TOOL_NAMES]).toEqual(REVIEWED_EVENT_TOOLS);
  });

  it('supplies exactly the allowlist, each with its own paired definition and handler', () => {
    const surface = buildEventVoiceToolSurface();
    expect(surface.allowedToolNames).toEqual(REVIEWED_EVENT_TOOLS);
    expect(surface.requestTools.tools.map((tool) => tool.name).sort()).toEqual([...REVIEWED_EVENT_TOOLS].sort());
    expect([...surface.requestTools.handlers.keys()].sort()).toEqual([...REVIEWED_EVENT_TOOLS].sort());
  });

  it('builds knowledge handlers in anonymous mode with public-only Slack access', () => {
    buildEventVoiceToolSurface();
    expect(knowledgeHandlerOptions).toContainEqual({ anonymous: true, slackAccess: { kind: 'public-only' } });
    expect(knowledgeHandlerOptions.every((options) => (options as { anonymous?: boolean })?.anonymous === true)).toBe(true);
  });

  it('allows only existing, public, non-mutating knowledge tools', () => {
    const byName = new Map(EVERY_VOICE_TOOL.map((tool) => [tool.name, tool]));
    for (const name of REVIEWED_EVENT_TOOLS) {
      const tool = byName.get(name);
      expect(tool, name).toBeDefined();
      expect(tool!.replaySafety, name).not.toBe('mutation');
      expect(SLACK_KNOWLEDGE_TOOL_NAMES.has(name), name).toBe(false);
      expect(PRIVILEGED_TOOLS.has(name), name).toBe(false);
    }
    expect(REVIEWED_EVENT_TOOLS).not.toContain('bookmark_resource');
  });
});

describe('event session cost scope', () => {
  const previousBudget = process.env.ADDIE_EVENT_SESSION_DAILY_BUDGET_USD;

  beforeEach(() => {
    __setCostTrackerStore(__createInMemoryCostStore());
    if (previousBudget === undefined) delete process.env.ADDIE_EVENT_SESSION_DAILY_BUDGET_USD;
    else process.env.ADDIE_EVENT_SESSION_DAILY_BUDGET_USD = previousBudget;
  });

  it('is per session and separate from every user scope', () => {
    expect(eventSessionCostScope('thread-a')).toEqual({ userId: 'event-session:thread-a', tier: 'event_session' });
    expect(eventSessionCostScope('thread-a').userId).not.toBe(eventSessionCostScope('thread-b').userId);
  });

  it('reads a configurable, bounded daily budget', () => {
    expect(resolveEventSessionDailyBudgetUsd(undefined)).toBe(25);
    expect(resolveEventSessionDailyBudgetUsd('')).toBe(25);
    expect(resolveEventSessionDailyBudgetUsd('abc')).toBe(25);
    expect(resolveEventSessionDailyBudgetUsd('-4')).toBe(25);
    expect(resolveEventSessionDailyBudgetUsd('60')).toBe(60);
    expect(resolveEventSessionDailyBudgetUsd('100000')).toBe(500);
  });

  it('is neither blocked by nor charged to the admin scope', async () => {
    process.env.ADDIE_EVENT_SESSION_DAILY_BUDGET_USD = '2';
    const scope = eventSessionCostScope('thread-party');

    // The admin's own heavy spend does not touch the event session.
    await recordCost('user_admin', 'claude-sonnet-4-6', { input_tokens: 10_000_000, output_tokens: 0 });
    const fresh = await checkCostCap(scope.userId, scope.tier);
    expect(fresh).toMatchObject({ ok: true, tier: 'event_session', remainingUsd: 2 });

    // Event spend ($3) exhausts only the event budget.
    await recordCost(scope.userId, 'claude-sonnet-4-6', { input_tokens: 1_000_000, output_tokens: 0 });
    const blocked = await checkCostCap(scope.userId, scope.tier);
    expect(blocked).toMatchObject({ ok: false, tier: 'event_session' });
    expect(formatCapExceededMessage(blocked)).toContain('event session');
    expect((await checkCostCap('user_admin', 'aao_team')).ok).toBe(true);
    expect((await checkCostCap(eventSessionCostScope('thread-other').userId, 'event_session')).ok).toBe(true);
  });
});
