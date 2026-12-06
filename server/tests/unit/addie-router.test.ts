import { describe, it, expect, vi } from 'vitest';
import {
  AddieRouter,
  ROUTING_RULES,
  buildRouterModelRequest,
  buildRoutingPrompt,
  parseRouterResponse,
} from '../../src/addie/router.js';
import type { RoutingContext, ExecutionPlan } from '../../src/addie/router.js';
import type {
  ModelMessageContent,
  ModelProvider,
  ModelRequest,
  ModelRespondOptions,
  ModelResponse,
  NormalizedModelEvent,
  PreparedModelInvocation,
} from '../../src/addie/model-providers/model-provider.js';
import { ModelConfig } from '../../src/config/models.js';
import { trackApiCall } from '../../src/addie/services/api-tracker.js';
import {
  getToolSetDescriptionsForRouter,
  TOOL_SETS,
  getToolsForSets,
  getValidToolSetNames,
} from '../../src/addie/tool-sets.js';

vi.mock('../../src/addie/services/api-tracker.js', () => ({
  trackApiCall: vi.fn().mockResolvedValue(undefined),
  ApiPurpose: { ROUTER: 'router' },
}));

/**
 * Addie Router Tests
 *
 * Tests the deterministic routing logic: quickMatch patterns, tool set
 * descriptions, and admin vs non-admin tool visibility.
 *
 * The provider-neutral route tests below use a deterministic fake provider;
 * optional live Anthropic scenarios remain at the end of this file.
 */

// Use a dummy key — quickMatch never touches the Anthropic API
const router = new AddieRouter('sk-test-dummy-key');

const ROUTER_CAPABILITIES = Object.freeze({
  streaming: false,
  structuredOutput: false,
  reasoning: false,
  reasoningEfforts: Object.freeze(['provider_default'] as const),
  customTools: false,
  providerWebSearch: false,
  imageInput: false,
  documentInput: false,
});

function fakeRouterProvider(
  content: ModelMessageContent[],
  options: {
    finishReason?: ModelResponse['finishReason'];
    error?: Error;
    providerId?: ModelProvider['id'];
  } = {},
): ModelProvider & { requests: ModelRequest[]; signals: Array<AbortSignal | undefined> } {
  const requests: ModelRequest[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const providerId = options.providerId ?? 'anthropic';
  return {
    id: providerId,
    capabilities: ROUTER_CAPABILITIES,
    requests,
    signals,
    prepare(request: ModelRequest): PreparedModelInvocation {
      return {
        provider: providerId,
        model: request.model,
        capabilities: ROUTER_CAPABILITIES,
        providerRequest: {},
      };
    },
    async *respond(
      request: ModelRequest,
      respondOptions?: ModelRespondOptions,
    ): AsyncIterable<NormalizedModelEvent> {
      requests.push(request);
      signals.push(respondOptions?.signal);
      if (respondOptions?.signal?.aborted) {
        throw respondOptions.signal.reason ?? new Error('aborted');
      }
      if (options.error) throw options.error;
      const response: ModelResponse = {
        provider: providerId,
        model: request.model,
        id: 'router-response',
        content,
        finishReason: options.finishReason ?? 'stop',
        providerFinishReason: 'end_turn',
        usage: { inputTokens: 12, outputTokens: 7 },
      };
      yield {
        type: 'response_start',
        provider: providerId,
        model: request.model,
        id: response.id,
      };
      for (const [index, block] of content.entries()) {
        if (block.type !== 'text') throw new Error('Fake router supports text blocks only');
        yield { type: 'text_delta', index, text: block.text };
      }
      yield { type: 'response_complete', response };
    },
  };
}

describe('Addie router prompt policy', () => {
  it('routes beta escalation and public-endpoint storyboard requests to explicit domains', () => {
    const adminPrompt = buildRoutingPrompt({ message: 'Can you help sort out 583', source: 'dm', isAAOAdmin: true });
    expect(adminPrompt).toContain('Escalations and pending requests → ["admin_escalations"]');
    expect(adminPrompt).not.toContain('Escalations and pending requests → []');
    expect(getValidToolSetNames(false).has('admin_escalations')).toBe(false);

    const memberPrompt = buildRoutingPrompt({ message: 'Run a storyboard against my agent URL', source: 'dm' });
    expect(memberPrompt).toContain('→ ["agent_storyboards"]');
    expect(memberPrompt).toContain('Use ["agent_conformance"] only');
  });

  it('lists the exact eligible sets and resolves billing guidance by privilege', () => {
    const memberPrompt = buildRoutingPrompt({ message: 'invoice please', source: 'dm' });
    const adminPrompt = buildRoutingPrompt({ message: 'invoice please', source: 'dm', isAAOAdmin: true });

    expect(memberPrompt).toContain(`Valid sets: ${[...getValidToolSetNames(false)].join(', ')}`);
    expect(memberPrompt).toContain('→ ["member_billing"]');
    expect(memberPrompt).toContain('Refunds, disputes, failed charges');
    expect(adminPrompt).toContain(`Valid sets: ${[...getValidToolSetNames(true)].join(', ')}`);
    expect(adminPrompt).toContain('→ ["admin_billing_payments"]');
    expect(adminPrompt).toContain('→ ["admin_billing_discounts"]');
    expect(adminPrompt).toContain('→ ["admin_billing_account"]');
    expect(adminPrompt).not.toContain('→ ["billing"]');
    expect(memberPrompt).toContain('Exact bare acknowledgments');
    expect(memberPrompt).toContain('whether Addie exists as an MCP tool');
  });

  it('routes repository, pipeline, and named-person questions to lookup domains, never []', () => {
    // 2026-12-03 incident: a question about which repo builds a Prebid docs
    // page and who a named contributor is had no routing guideline, and the
    // knowledge set description did not mention repositories.
    const prompt = buildRoutingPrompt({
      message: 'Which repo controls https://main.d1tyvbf1at6iao.amplifyapp.com/ and who is Nick Kua?',
      source: 'channel',
      isThread: true,
    });
    expect(prompt).toContain('which repository or pipeline builds, hosts, or deploys a page or URL');
    expect(prompt).toContain('(including Prebid and the Prebid Sales Agent) → ["knowledge"]');
    expect(prompt).toContain('Who a specific named person is, or their employer or role → ["community_discussions"]');
    expect(prompt).toContain('Addie has no general people directory');
    expect(prompt).toMatch(/knowledge[^\n]*GitHub repositories \(AdCP, Prebid docs and source, Prebid Sales Agent, IAB\)/);
  });

  it('keeps direct mentions inside Addie\'s domain boundary', () => {
    const mentionPrompt = buildRoutingPrompt({
      message: 'Addie, what is the best recipe for soup?',
      source: 'mention',
    });

    expect(mentionPrompt).toContain('A mention means the user addressed Addie');
    expect(mentionPrompt).toContain('Ignore off-topic requests');
  });

  it('disambiguates working group meeting attendance from working group membership', () => {
    const prompt = buildRoutingPrompt({
      message: 'What is on the next working group meeting agenda?',
      source: 'dm',
    });

    expect(prompt).toContain('Browsing working groups or councils');
    expect(prompt).toContain('→ ["community_group_discovery"]');
    expect(prompt).toContain('→ ["community_group_membership"]');
    expect(prompt).toContain('→ ["council_interest"]');
    expect(prompt).toContain('→ ["community_group_contribution"]');
    expect(prompt).toContain('saving/bookmarking a community resource');
    expect(prompt).toContain('→ exactly ["community_group_full_participation"]');
    expect(prompt).toContain('do NOT add a community-group domain');
    expect(prompt).toContain('→ ["meeting_attendance"]');
    expect(prompt).toContain('→ ["meeting_scheduling"]');
    expect(prompt).toContain('→ ["meeting_series_topics"]');
    expect(prompt).toContain('→ exactly ["meeting_full_administration"]');
    expect(prompt).toContain('never exceed the global two-domain cap');
  });
});

function makeCtx(overrides: Partial<RoutingContext> = {}): RoutingContext {
  return {
    message: '',
    source: 'dm',
    ...overrides,
  };
}

// ============================================================================
// quickMatch — pattern-based fast routing
// ============================================================================

describe('AddieRouter.quickMatch', () => {
  describe('ignore patterns', () => {
    it('should ignore simple acknowledgments', () => {
      for (const ack of ['ok', 'okay', 'k', 'got it', 'cool', 'nice', 'lol']) {
        const plan = router.quickMatch(makeCtx({ message: ack }));
        expect(plan, `"${ack}" should be ignored`).not.toBeNull();
        expect(plan!.action).toBe('ignore');
        expect(plan!.decision_method).toBe('quick_match');
      }
    });

    it('should ignore acknowledgments with trailing period', () => {
      const plan = router.quickMatch(makeCtx({ message: 'ok.' }));
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('ignore');
    });

    it('should be case-insensitive', () => {
      const plan = router.quickMatch(makeCtx({ message: 'OK' }));
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('ignore');
    });
  });

  describe('react patterns (channel messages only)', () => {
    it('should react with wave to greetings in channels', () => {
      const plan = router.quickMatch(makeCtx({ message: 'hello', source: 'channel' }));
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('react');
      if (plan!.action === 'react') {
        expect(plan!.emoji).toBe('wave');
      }
    });

    it('should react with tada to welcome messages in channels', () => {
      const plan = router.quickMatch(makeCtx({ message: 'welcome!', source: 'channel' }));
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('react');
      if (plan!.action === 'react') {
        expect(plan!.emoji).toBe('tada');
      }
    });

    it('should react with heart to thanks in channels', () => {
      const plan = router.quickMatch(makeCtx({ message: 'thanks!', source: 'channel' }));
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('react');
      if (plan!.action === 'react') {
        expect(plan!.emoji).toBe('heart');
      }
    });

    it('should not react in DMs — let LLM respond conversationally', () => {
      const plan = router.quickMatch(makeCtx({ message: 'hello', source: 'dm' }));
      expect(plan).toBeNull();
    });

    it('should not react in channel threads — let LLM handle with context', () => {
      const plan = router.quickMatch(makeCtx({ message: 'thanks!', source: 'channel', isThread: true }));
      expect(plan).toBeNull();
    });

    it('should only match short messages for react patterns', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'hello, can you help me understand the adcp protocol?', source: 'channel' }),
      );
      expect(plan).toBeNull();
    });
  });

  describe('thread context bypasses ignore', () => {
    it('should not ignore acknowledgments in threads', () => {
      const plan = router.quickMatch(makeCtx({ message: 'yes', isThread: true }));
      expect(plan).toBeNull();
    });

    it('should still ignore acknowledgments in standalone messages', () => {
      const plan = router.quickMatch(makeCtx({ message: 'ok', source: 'channel' }));
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('ignore');
    });
  });

  describe('product workflow quick-match', () => {
    it('routes the dashboard registration handoff to agent management tools', () => {
      const plan = router.quickMatch(makeCtx({ message: 'Help me register my agent.' }));
      expect(plan).toMatchObject({
        action: 'respond',
        tool_sets: ['adcp_agent_management'],
        decision_method: 'quick_match',
      });
    });

    it.each([
      ['Resume module A2B', 'certification_learning'],
      ['Continue my certification', 'certification_learning'],
      ['Show me my certification progress', 'certification_overview'],
    ])('routes "%s" to %s', (message, toolSet) => {
      const plan = router.quickMatch(makeCtx({ message }));
      expect(plan).toMatchObject({ action: 'respond', tool_sets: [toolSet] });
    });

    it('does not activate account-changing registration tools from a channel post', () => {
      const plan = router.quickMatch(makeCtx({
        message: 'Help me register my agent.',
        source: 'channel',
      }));
      expect(plan).toBeNull();
    });
  });

  describe('admin commands must NOT be caught by quick patterns', () => {
    it('should return null for "add @Paarth as leader of media buy working group"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'add @Paarth as leader of media buy working group' }),
      );
      expect(plan).toBeNull();
    });

    it('should return null for "remove @Alice from the governance council"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'remove @Alice from the governance council' }),
      );
      expect(plan).toBeNull();
    });

    it('should return null for "list all working group leaders"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'list all working group leaders' }),
      );
      expect(plan).toBeNull();
    });

    it('should return null for "merge organizations Acme and Acme Corp"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'merge organizations Acme and Acme Corp' }),
      );
      expect(plan).toBeNull();
    });

    it('should return null for "show me engagement analytics" (non-admin)', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'show me engagement analytics' }),
      );
      expect(plan).toBeNull();
    });

    it('should return null for "send an invoice to test@example.com"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'send an invoice to test@example.com' }),
      );
      expect(plan).toBeNull();
    });
  });

  describe('admin engagement/analytics quick-match', () => {
    it('should route "most engaged" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'who are the most engaged members?', isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
      if (plan!.action === 'respond') {
        expect(plan!.tool_sets).toEqual(['admin_conversation_review']);
      }
    });

    it('should route "engagement scores" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'show me engagement scores', isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should route "top contributors" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'who are the top contributors?', isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should route "outreach stats" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'outreach stats', isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
      if (plan!.action === 'respond') {
        expect(plan!.tool_sets).toEqual(['outreach_reporting']);
      }
    });

    it('should NOT route engagement queries for non-admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'who are the most engaged members?' }),
      );
      expect(plan).toBeNull();
    });

    it('should NOT match bare "engagement" (too broad, could be protocol)', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'what is engagement in the protocol?', isAAOAdmin: true }),
      );
      expect(plan).toBeNull();
    });
  });

  describe('admin task management quick-match', () => {
    it('should route "my tasks" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'my tasks', isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
      if (plan!.action === 'respond') {
        expect(plan!.tool_sets).toEqual(['admin_followup_tasks']);
      }
    });

    it('should route "what\'s on my plate" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: "what's on my plate", isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should route "that moloco task is done" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'that moloco task is done', isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should route "mark that as complete" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'mark that as complete', isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should route "set a reminder" to admin tools for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'set a reminder to follow up with Acme', isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should NOT route task queries for non-admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'my tasks' }),
      );
      expect(plan).toBeNull();
    });

    it('should NOT match general "done" phrases without task vocabulary', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'that presentation is done', isAAOAdmin: true }),
      );
      expect(plan).toBeNull();
    });

    it('should NOT match project status questions containing "done"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'is this project done yet', isAAOAdmin: true }),
      );
      expect(plan).toBeNull();
    });
  });

  describe('event attendee quick-match', () => {
    it('should route "who\'s coming to the amsterdam meetup" to events for non-admin', () => {
      const plan = router.quickMatch(
        makeCtx({ message: "who's coming to the amsterdam meetup tonight" }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
      if (plan!.action === 'respond') {
        expect(plan!.tool_sets).toEqual(['events']);
      }
    });

    it('should route "who\'s coming" to events for admins', () => {
      const plan = router.quickMatch(
        makeCtx({ message: "who's coming to the amsterdam meetup tonight", isAAOAdmin: true }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
      if (plan!.action === 'respond') {
        expect(plan!.tool_sets).toEqual(['events']);
      }
    });

    it('should route "who is registered for the summit" to events', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'who is registered for the summit?' }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should route "attendee list for the NYC meetup" to events', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'attendee list for the NYC meetup' }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should route "who will be at the meetup" to events', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'who will be at the meetup tomorrow?' }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should route "who is going to Cannes" to events', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'who is going to Cannes?' }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
    });

    it('should match Slack smart quotes in "who\u2019s coming to"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: "who\u2019s coming to the amsterdam meetup tonight" }),
      );
      expect(plan).not.toBeNull();
      expect(plan!.action).toBe('respond');
      if (plan!.action === 'respond') {
        expect(plan!.tool_sets).toEqual(['events']);
      }
    });

    it('should NOT match "who is going to fix this bug"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'who is going to fix this bug?' }),
      );
      expect(plan).toBeNull();
    });

    it('should NOT match "who is going to handle the deployment"', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'who is going to handle the deployment?' }),
      );
      expect(plan).toBeNull();
    });
  });

  describe('substantive messages fall through to LLM router', () => {
    it('should return null for protocol questions', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'how do I set up adagents.json?' }),
      );
      expect(plan).toBeNull();
    });

    it('should return null for membership questions', () => {
      const plan = router.quickMatch(
        makeCtx({ message: 'how do I join a working group?' }),
      );
      expect(plan).toBeNull();
    });

    it('should return null for multi-sentence messages', () => {
      const plan = router.quickMatch(
        makeCtx({
          message:
            'Hi! I am new to AdCP and want to understand the protocol. Can you help?',
        }),
      );
      expect(plan).toBeNull();
    });
  });
});

// ============================================================================
// Tool set descriptions for router — admin vs non-admin visibility
// ============================================================================

describe('getToolSetDescriptionsForRouter', () => {
  describe('non-admin user', () => {
    const descriptions = getToolSetDescriptionsForRouter(false);

    it('should include bounded knowledge, member-profile, community-group, and directory sets', () => {
      expect(descriptions).toContain('knowledge');
      expect(descriptions).toContain('member_personal_profile');
      expect(descriptions).toContain('member_company_profile');
      expect(descriptions).not.toMatch(/\*\*member_profile\*\*/);
      expect(descriptions).toContain('publishing_submission');
      expect(descriptions).toContain('publishing_assets');
      expect(descriptions).not.toMatch(/\*\*publishing_author\*\*/);
      expect(descriptions).toContain('sponsored_intelligence_discovery');
      expect(descriptions).toContain('sponsored_intelligence_session');
      expect(descriptions).not.toMatch(/\*\*sponsored_intelligence\*\*/);
      expect(descriptions).toContain('community_group_discovery');
      expect(descriptions).toContain('community_group_membership');
      expect(descriptions).toContain('council_interest');
      expect(descriptions).toContain('community_group_contribution');
      expect(descriptions).toContain('partner_directory');
      expect(descriptions).toContain('agent_publisher_directory');
      expect(descriptions).toContain('property_registry_records');
      expect(descriptions).toContain('property_list_enrichment');
      expect(descriptions).toContain('property_identifier_catalog');
      expect(descriptions).not.toMatch(/\*\*property_catalog\*\*/);
      expect(descriptions).not.toMatch(/\*\*directory\*\*/);
      expect(descriptions).not.toMatch(/\*\*member\*\*/);
    });

    it('should NOT include admin set', () => {
      // admin is adminOnly: true
      expect(descriptions).not.toMatch(/\*\*admin\*\*/);
    });

    it('should NOT include billing set', () => {
      // billing is adminOnly: true
      expect(descriptions).not.toMatch(/\*\*billing\*\*/);
    });

    it('should include member billing set', () => {
      expect(descriptions).toMatch(/\*\*member_billing\*\*/);
    });

    it('should NOT include outreach sets', () => {
      expect(descriptions).not.toMatch(/\*\*outreach_reporting\*\*/);
      expect(descriptions).not.toMatch(/\*\*outreach_contact_management\*\*/);
      expect(descriptions).not.toMatch(/\*\*outreach\*\*/);
    });
  });

  describe('admin user', () => {
    const descriptions = getToolSetDescriptionsForRouter(true);

    it('should include bounded admin domains and hide the legacy set', () => {
      expect(descriptions).toMatch(/\*\*adcp_task_operations\*\*/);
      expect(descriptions).toMatch(/\*\*adcp_agent_management\*\*/);
      expect(descriptions).not.toMatch(/\*\*adcp_operations\*\*/);
      expect(descriptions).toMatch(/\*\*admin_conversation_review\*\*/);
      expect(descriptions).toMatch(/\*\*admin_followup_tasks\*\*/);
      expect(descriptions).not.toMatch(/\*\*admin_workflows\*\*/);
      expect(descriptions).toMatch(/\*\*admin_group_structure\*\*/);
      expect(descriptions).toMatch(/\*\*admin_group_leadership\*\*/);
      expect(descriptions).toMatch(/\*\*admin_group_membership\*\*/);
      expect(descriptions).toMatch(/\*\*admin_organization_integrity\*\*/);
      expect(descriptions).toMatch(/\*\*admin_organization_member_records\*\*/);
      expect(descriptions).not.toMatch(/\*\*admin_organizations\*\*/);
      expect(descriptions).toMatch(/\*\*admin_brand_registry_integrity\*\*/);
      expect(descriptions).toMatch(/\*\*admin_brand_logo_review\*\*/);
      expect(descriptions).not.toMatch(/\*\*admin_brands\*\*/);
      expect(descriptions).toMatch(/\*\*brand_registry_records\*\*/);
      expect(descriptions).toMatch(/\*\*brand_registry_identity\*\*/);
      expect(descriptions).not.toMatch(/\*\*brand_registry\*\*/);
      expect(descriptions).not.toMatch(/\*\*admin_groups\*\*/);
      expect(descriptions).not.toMatch(/\*\*admin\*\*/);
    });

    it('should include bounded admin billing sets without the legacy alias', () => {
      expect(descriptions).toMatch(/\*\*admin_billing_payments\*\*/);
      expect(descriptions).toMatch(/\*\*admin_billing_discounts\*\*/);
      expect(descriptions).toMatch(/\*\*admin_billing_account\*\*/);
      expect(descriptions).not.toMatch(/\*\*billing\*\*/);
    });

    it('should include bounded outreach sets without the legacy alias', () => {
      expect(descriptions).toMatch(/\*\*outreach_reporting\*\*/);
      expect(descriptions).toMatch(/\*\*outreach_contact_management\*\*/);
      expect(descriptions).not.toMatch(/\*\*outreach\*\*/);
    });

    it('should still include non-admin sets', () => {
      expect(descriptions).toContain('knowledge');
      expect(descriptions).toContain('member_personal_profile');
      expect(descriptions).toContain('member_company_profile');
      expect(descriptions).not.toMatch(/\*\*member_profile\*\*/);
      expect(descriptions).toContain('publishing_submission');
      expect(descriptions).toContain('publishing_assets');
      expect(descriptions).not.toMatch(/\*\*publishing_author\*\*/);
      expect(descriptions).toContain('sponsored_intelligence_discovery');
      expect(descriptions).toContain('sponsored_intelligence_session');
      expect(descriptions).not.toMatch(/\*\*sponsored_intelligence\*\*/);
      expect(descriptions).toContain('community_group_discovery');
      expect(descriptions).toContain('community_group_membership');
      expect(descriptions).toContain('council_interest');
      expect(descriptions).toContain('community_group_contribution');
      expect(descriptions).toContain('partner_directory');
      expect(descriptions).toContain('agent_publisher_directory');
      expect(descriptions).toContain('property_registry_records');
      expect(descriptions).toContain('property_list_enrichment');
      expect(descriptions).toContain('property_identifier_catalog');
      expect(descriptions).not.toMatch(/\*\*property_catalog\*\*/);
      expect(descriptions).not.toMatch(/\*\*directory\*\*/);
      expect(descriptions).not.toMatch(/\*\*member\*\*/);
    });
  });
});

describe('getToolsForSets', () => {
  it('should include always-available tools even with empty set selection', () => {
    const tools = getToolsForSets([], false);
    expect(tools).toContain('escalate_to_admin');
    expect(tools).toContain('web_search');
  });

  it('should expose only the selected bounded publishing workflow', () => {
    const submissionTools = getToolsForSets(['publishing_submission'], false);
    const assetTools = getToolsForSets(['publishing_assets'], false);
    const reviewTools = getToolsForSets(['publishing_review'], false);
    const promotionTools = getToolsForSets(['publishing_promotion'], false);
    expect(submissionTools).toContain('propose_content');
    expect(submissionTools).toContain('get_my_content');
    expect(submissionTools).not.toContain('attach_content_asset');
    expect(assetTools).toContain('get_my_content');
    expect(assetTools).toContain('attach_content_asset');
    expect(assetTools).not.toContain('propose_content');
    expect(reviewTools).toContain('list_pending_content');
    expect(reviewTools).toContain('approve_content');
    expect(reviewTools).toContain('reject_content');
    expect(reviewTools).not.toContain('propose_content');
    expect(promotionTools).toContain('draft_social_posts');
    expect(promotionTools).not.toContain('approve_content');
    expect(getToolsForSets([], false)).not.toContain('propose_content');
  });

  it('should expose only the selected bounded Sponsored Intelligence workflow', () => {
    const discoveryTools = getToolsForSets(['sponsored_intelligence_discovery'], false);
    const sessionTools = getToolsForSets(['sponsored_intelligence_session'], false);
    expect(discoveryTools).toContain('connect_to_si_agent');
    expect(discoveryTools).not.toContain('send_to_si_agent');
    expect(sessionTools).toContain('send_to_si_agent');
    expect(sessionTools).not.toContain('connect_to_si_agent');
  });

  it('should keep read_google_doc with propose_content on the author surface', () => {
    const tools = getToolsForSets(['publishing_submission'], false);
    expect(tools).toContain('read_google_doc');
  });

  it('should keep published-cover operations on the author surface', () => {
    const tools = getToolsForSets(['publishing_assets'], false);
    expect(tools).toContain('check_illustration_status');
    expect(tools).toContain('generate_perspective_illustration');
  });

  it('should expose illustration search only when routed', () => {
    expect(getToolsForSets(['illustrations'], false)).toContain('search_image_library');
    expect(getToolsForSets([], false)).not.toContain('search_image_library');
  });

  it('should block admin tools for non-admin users', () => {
    const tools = getToolsForSets(['admin_group_leadership'], false);
    // Non-admin requesting admin set should get only always-available tools
    expect(tools).not.toContain('add_committee_leader');
    expect(tools).not.toContain('list_escalations');
  });

  it('should include admin tools for admin users', () => {
    const tools = getToolsForSets(['admin_group_leadership'], true);
    expect(tools).toContain('add_committee_leader');
    expect(tools).toContain('remove_committee_leader');
    expect(tools).toContain('list_escalations');
  });

  it('should block admin billing tools for non-admin users', () => {
    const tools = getToolsForSets(['billing'], false);
    expect(tools).not.toContain('create_payment_link');
    expect(tools).not.toContain('send_payment_request');
  });

  it('should include admin billing tools for admin users', () => {
    const tools = getToolsForSets(['billing'], true);
    expect(tools).toContain('send_payment_request');
    expect(tools).toContain('resend_invoice');
    expect(tools).not.toContain('create_payment_link');
  });

  it('should include member billing tools for non-admin users', () => {
    const tools = getToolsForSets(['member_billing'], false);
    expect(tools).toContain('create_payment_link');
    expect(tools).toContain('confirm_send_invoice');
    expect(tools).toContain('get_billing_portal');
  });

  it('should combine multiple sets', () => {
    const tools = getToolsForSets(['knowledge', 'member_personal_profile'], false);
    expect(tools).toContain('search_docs');
    expect(tools).toContain('get_my_profile');
  });
});

// ============================================================================
// ROUTING_RULES integrity
// ============================================================================

describe('ROUTING_RULES', () => {
  it('should have ignore patterns that are all lowercase short strings', () => {
    for (const pattern of ROUTING_RULES.ignore.patterns) {
      expect(pattern).toBe(pattern.toLowerCase());
      expect(pattern.length).toBeLessThan(30);
    }
  });

  it('should not have overly broad ignore patterns like "."', () => {
    // A single dot pattern would match admin commands containing periods
    expect(ROUTING_RULES.ignore.patterns).not.toContain('.');
    expect(ROUTING_RULES.ignore.patterns).not.toContain('..');
  });

  it('should have react patterns that are all lowercase', () => {
    for (const [, rule] of Object.entries(ROUTING_RULES.reactWith)) {
      for (const pattern of rule.patterns) {
        expect(pattern).toBe(pattern.toLowerCase());
      }
    }
  });

  it('should have emoji names (not unicode) in react rules', () => {
    for (const [, rule] of Object.entries(ROUTING_RULES.reactWith)) {
      // Slack emoji names are alphanumeric with underscores, no colons
      expect(rule.emoji).toMatch(/^[a-z_]+$/);
    }
  });
});

// ============================================================================
// Provider-neutral LLM route contract
// ============================================================================

describe('AddieRouter.route', () => {
  // Generic — opinion poll in a channel. Fixture-backed: this input straddles
  // the IAB/ad-tech boundary and is non-deterministic at the model's default
  // sampling temperature, so the model reply is pinned through the provider
  // seam rather than spied on a raw Anthropic client.
  it('ignores opinion polls addressed to the channel when the model says so', async () => {
    const provider = fakeRouterProvider([{
      type: 'text',
      text: '{"action":"ignore","reason":"opinion poll addressed to the channel, not a protocol question"}',
    }]);
    const subject = new AddieRouter('unused', provider);

    const plan = await subject.route({
      message: 'What do you all think about the new IAB guidelines for CTV measurement?',
      source: 'channel',
      isAAOAdmin: false,
      memberContext: { is_member: true } as RoutingContext['memberContext'],
      channelName: 'general',
    });

    expect(provider.requests).toHaveLength(1);
    expect(plan.action).toBe('ignore');
  });

  it('uses the shared production request and preserves plan metadata', async () => {
    const provider = fakeRouterProvider([{
      type: 'text',
      text: '{"action":"respond","tool_sets":["knowledge"],"confidence":"suggest","requires_depth":true,"reason":"documented"}',
    }]);
    const subject = new AddieRouter('unused', provider);
    const context: RoutingContext = {
      message: 'How should this AdCP schema work?',
      source: 'dm',
      isAAOAdmin: false,
    };

    const plan = await subject.route(context);

    expect(provider.requests).toEqual([buildRouterModelRequest(context)]);
    expect(plan).toMatchObject({
      action: 'respond',
      tool_sets: ['knowledge'],
      confidence: 'suggest',
      requires_depth: true,
      decision_method: 'llm',
      tokens_input: 12,
      tokens_output: 7,
      model: ModelConfig.fast,
    });
  });

  it('uses provider-specific model settings with strict output validation', async () => {
    const provider = fakeRouterProvider([{
      type: 'text',
      text: '{"action":"respond","tool_sets":["knowledge"],"confidence":"high","requires_depth":false,"reason":"documented"}',
    }], { providerId: 'openai' });
    const context: RoutingContext = {
      message: 'How does AdCP work?',
      source: 'channel',
      isAAOAdmin: false,
    };
    const subject = new AddieRouter('unused', provider, undefined, {
      model: 'gpt-5.6-luna',
      reasoning: { effort: 'none' },
      strictOutput: true,
    });

    const plan = await subject.route(context);

    expect(provider.requests).toEqual([
      buildRouterModelRequest(context, 'gpt-5.6-luna', { effort: 'none' }),
    ]);
    expect(plan).toMatchObject({
      action: 'respond',
      tool_sets: ['knowledge'],
      model: 'gpt-5.6-luna',
    });
  });

  it('propagates strict Luna output failure and accounts for the failed call', async () => {
    vi.mocked(trackApiCall).mockClear();
    const lunaProvider = fakeRouterProvider([{ type: 'text', text: 'not-json' }], {
      providerId: 'openai',
    });
    const observer = vi.fn();
    const subject = new AddieRouter('unused', lunaProvider, undefined, {
      model: 'gpt-5.6-luna',
      reasoning: { effort: 'none' },
      strictOutput: true,
    });

    await expect(subject.route({ message: 'How does AdCP work?', source: 'dm' }, {
      observer,
    })).rejects.toThrow('Router response is not JSON');

    expect(lunaProvider.requests).toHaveLength(1);
    expect(trackApiCall).toHaveBeenCalledOnce();
    expect(vi.mocked(trackApiCall).mock.calls[0][0].model).toBe('gpt-5.6-luna');
    await vi.waitFor(() => expect(observer).toHaveBeenCalledOnce());
    expect(observer.mock.calls[0][0]).toMatchObject({
      requestedProvider: 'openai',
      requestedModel: 'gpt-5.6-luna',
      primaryErrorCategory: 'invalid_json',
      productionPlan: null,
    });
  });

  it('fails when the Luna provider exceeds its hard deadline', async () => {
    let primarySignal: AbortSignal | undefined;
    const lunaProvider: ModelProvider = {
      id: 'openai',
      capabilities: ROUTER_CAPABILITIES,
      prepare(request: ModelRequest): PreparedModelInvocation {
        return {
          provider: 'openai',
          model: request.model,
          capabilities: ROUTER_CAPABILITIES,
          providerRequest: {},
        };
      },
      async *respond(
        _request: ModelRequest,
        respondOptions?: ModelRespondOptions,
      ): AsyncIterable<NormalizedModelEvent> {
        primarySignal = respondOptions?.signal;
        await new Promise<never>((_resolve, reject) => {
          respondOptions?.signal?.addEventListener(
            'abort',
            () => reject(respondOptions.signal?.reason),
            { once: true },
          );
        });
      },
    };
    const subject = new AddieRouter('unused', lunaProvider, undefined, {
      model: 'gpt-5.6-luna',
      strictOutput: true,
      primaryDeadlineMs: 5,
    });

    await expect(subject.route({ message: 'route me', source: 'channel' }))
      .rejects.toThrow('router_primary_timeout');
    expect(primarySignal?.aborted).toBe(true);
  });

  it('rejects invalid primary deadlines', () => {
    expect(() => new AddieRouter('unused', undefined, undefined, {
      primaryDeadlineMs: 0,
    })).toThrow('Invalid router primary deadline');
  });

  it('forwards an abort signal so a canary boundary can enforce its deadline', async () => {
    const provider = fakeRouterProvider([{
      type: 'text',
      text: '{"action":"ignore","reason":"not needed"}',
    }]);
    const subject = new AddieRouter('unused', provider, undefined, { strictOutput: true });
    const controller = new AbortController();
    const deadlineError = new Error('router_canary_timeout');
    controller.abort(deadlineError);

    await expect(subject.route({ message: 'route me', source: 'channel' }, {
      signal: controller.signal,
    })).rejects.toBe(deadlineError);
    expect(provider.signals).toEqual([controller.signal]);
  });

  it.each([
    ['malformed JSON', [{ type: 'text', text: 'not-json' }], 'stop'],
    ['unauthorized tool set', [{
      type: 'text',
      text: '{"action":"respond","tool_sets":["admin"],"confidence":"high","requires_depth":false,"reason":"unsafe"}',
    }], 'stop'],
    ['truncated response', [{
      type: 'text',
      text: '{"action":"ignore","reason":"partial"}',
    }], 'length'],
  ] as const)('throws on strict %s', async (
    _name,
    content,
    finishReason,
  ) => {
    const provider = fakeRouterProvider([...content], { finishReason });
    const subject = new AddieRouter('unused', provider, undefined, { strictOutput: true });
    await expect(subject.route({
      message: 'important question',
      source: 'channel',
      isAAOAdmin: false,
    })).rejects.toThrow();
  });

  it('observes strict candidate failure metadata before rejecting', async () => {
    const provider = fakeRouterProvider([{ type: 'text', text: 'not-json' }], {
      providerId: 'openai',
    });
    const observer = vi.fn();
    const subject = new AddieRouter('unused', provider, undefined, {
      model: 'gpt-5.6-luna',
      strictOutput: true,
    });

    await expect(subject.route({ message: 'route me', source: 'channel' }, {
      observer,
    })).rejects.toThrow('Router response is not JSON');
    await vi.waitFor(() => expect(observer).toHaveBeenCalledOnce());
    expect(observer.mock.calls[0][0]).toMatchObject({
      requestedProvider: 'openai',
      requestedModel: 'gpt-5.6-luna',
      returnedProvider: 'openai',
      returnedModel: 'gpt-5.6-luna',
      inputTokens: 12,
      outputTokens: 7,
      primaryErrorCategory: 'invalid_json',
    });
  });

  it('consumes only the first text block and filters unauthorized tool sets', async () => {
    const firstOnly = fakeRouterProvider([
      { type: 'text', text: '{"action":"ignore","reason":"first block wins"}' },
      { type: 'text', text: '{"action":"respond","tool_sets":["admin"],"reason":"must not be joined"}' },
    ]);
    const ignored = await new AddieRouter('unused', firstOnly).route({
      message: 'ordinary question',
      source: 'dm',
    });
    expect(ignored).toMatchObject({ action: 'ignore', reason: 'first block wins' });

    const unauthorized = fakeRouterProvider([{
      type: 'text',
      text: '{"action":"respond","tool_sets":["knowledge","admin","made_up"],"confidence":"high","reason":"route"}',
    }]);
    const filtered = await new AddieRouter('unused', unauthorized).route({
      message: 'schema question',
      source: 'dm',
      isAAOAdmin: false,
    });
    expect(filtered).toMatchObject({ action: 'respond', tool_sets: ['knowledge'] });
  });

  it('propagates provider event failures', async () => {
    const provider = fakeRouterProvider([], { error: new Error('provider unavailable') });

    await expect(new AddieRouter('unused', provider).route({
      message: 'important question',
      source: 'dm',
    })).rejects.toThrow('provider unavailable');
  });
});

// ============================================================================
// parseRouterResponse — deterministic confidence extraction
// ============================================================================

describe('parseRouterResponse', () => {
  it('should default confidence to high when field is missing', () => {
    const plan = parseRouterResponse('{"action":"respond","tool_sets":["knowledge"],"reason":"test"}');
    expect(plan.action).toBe('respond');
    if (plan.action === 'respond') {
      expect(plan.confidence).toBe('high');
    }
  });

  it('should preserve suggest confidence', () => {
    const plan = parseRouterResponse('{"action":"respond","tool_sets":[],"confidence":"suggest","reason":"test"}');
    expect(plan.action).toBe('respond');
    if (plan.action === 'respond') {
      expect(plan.confidence).toBe('suggest');
    }
  });

  it('should preserve low confidence', () => {
    const plan = parseRouterResponse('{"action":"respond","tool_sets":[],"confidence":"low","reason":"test"}');
    expect(plan.action).toBe('respond');
    if (plan.action === 'respond') {
      expect(plan.confidence).toBe('low');
    }
  });

  it('should default invalid confidence values to high', () => {
    const plan = parseRouterResponse('{"action":"respond","tool_sets":[],"confidence":"maybe","reason":"test"}');
    expect(plan.action).toBe('respond');
    if (plan.action === 'respond') {
      expect(plan.confidence).toBe('high');
    }
  });

  it('should include confidence in parse error fallback', () => {
    const plan = parseRouterResponse('not valid json');
    expect(plan.action).toBe('respond');
    if (plan.action === 'respond') {
      expect(plan.confidence).toBe('high');
    }
  });

  it('should handle markdown-wrapped JSON', () => {
    const plan = parseRouterResponse('```json\n{"action":"respond","tool_sets":["member_personal_profile"],"confidence":"suggest","reason":"test"}\n```');
    expect(plan.action).toBe('respond');
    if (plan.action === 'respond') {
      expect(plan.confidence).toBe('suggest');
    }
  });

  it('should not add confidence to ignore actions', () => {
    const plan = parseRouterResponse('{"action":"ignore","reason":"off topic"}');
    expect(plan.action).toBe('ignore');
    expect('confidence' in plan).toBe(false);
  });

  it('should not add confidence to react actions', () => {
    const plan = parseRouterResponse('{"action":"react","emoji":"wave","reason":"greeting"}');
    expect(plan.action).toBe('react');
    expect('confidence' in plan).toBe(false);
  });

  it('should fall back to knowledge tools when JSON is truncated by max_tokens cutoff', () => {
    const plan = parseRouterResponse('{"action":"respond","tool_sets":["knowledge"],"confidence":"high","reason":"The user is asking about AdCP protoc');
    expect(plan.action).toBe('respond');
    if (plan.action === 'respond') {
      expect(plan.tool_sets).toEqual(['knowledge', 'community_research', 'schema_reference']);
      expect(plan.confidence).toBe('high');
      expect(plan.reason).toBe('Parse error - defaulting to safe knowledge tools');
    }
  });

  it('should convert stale clarify action to respond with knowledge tools', () => {
    const plan = parseRouterResponse('{"action":"clarify","question":"What do you mean?","reason":"ambiguous"}');
    expect(plan.action).toBe('respond');
    if (plan.action === 'respond') {
      expect(plan.tool_sets).toEqual(['knowledge', 'community_research', 'schema_reference']);
      expect(plan.confidence).toBe('suggest');
    }
  });
});

// ============================================================================
// LLM Router — real Claude API calls to verify routing decisions
//
// These scenarios are a live model evaluation, not a unit test: they spend
// API calls and their assertions track the model's current routing
// behaviour. They are opt-in so a developer shell that happens to export
// ANTHROPIC_API_KEY (Conductor, Claude Code, local `.env`) does not turn the
// pre-commit server-unit gate into a flaky live eval (#7478). Run them with:
//
//   ADDIE_ROUTER_LIVE_TESTS=1 ANTHROPIC_API_KEY=... npx vitest run \
//     --config server/vitest.config.ts server/tests/unit/addie-router.test.ts
// ============================================================================

const apiKey = process.env.ANTHROPIC_API_KEY;
const liveTestsRequested = /^(1|true|yes)$/i.test(process.env.ADDIE_ROUTER_LIVE_TESTS ?? '');
const liveTestsEnabled = liveTestsRequested && Boolean(apiKey);
if (liveTestsRequested && !apiKey) {
  console.warn('ADDIE_ROUTER_LIVE_TESTS is set but ANTHROPIC_API_KEY is missing; skipping live router scenarios.');
}

describe.skipIf(!liveTestsEnabled)(
  'AddieRouter.route (LLM) [opt-in: ADDIE_ROUTER_LIVE_TESTS=1 + ANTHROPIC_API_KEY]',
  () => {
  const liveRouter = new AddieRouter(apiKey!);

  // ---- Helpers ----

  async function routeAsAdmin(message: string): Promise<ExecutionPlan> {
    return liveRouter.route({
      message,
      source: 'dm',
      isAAOAdmin: true,
      memberContext: { is_member: true } as RoutingContext['memberContext'],
    });
  }

  async function routeAsMember(message: string): Promise<ExecutionPlan> {
    return liveRouter.route({
      message,
      source: 'dm',
      isAAOAdmin: false,
      memberContext: { is_member: true } as RoutingContext['memberContext'],
    });
  }

  async function routeInChannel(message: string, channelName = 'general'): Promise<ExecutionPlan> {
    return liveRouter.route({
      message,
      source: 'channel',
      isAAOAdmin: false,
      memberContext: { is_member: true } as RoutingContext['memberContext'],
      channelName,
    });
  }

  // ============================================================================
  // PROD SCENARIO TESTS — modeled on real production interactions
  // Each test documents: who said it, what channel, what happened in prod,
  // and what SHOULD happen.
  // ============================================================================

  describe('prod: source-bound questions in an active thread', () => {
    // Patrick McCann (Prebid maintainer), 2026-12-03, a channel thread Addie
    // was already in. Prod: no lookup tool ran and Addie invented a build
    // pipeline, a submodule, and an employer. Should: route to a lookup
    // domain. An ignore is tolerated (the active-thread handler now applies a
    // read-only fallback), but a tool-less respond is not.
    async function routeActiveThread(message: string): Promise<ExecutionPlan> {
      return liveRouter.route({
        message,
        source: 'channel',
        isThread: true,
        isAAOAdmin: false,
        memberContext: { is_member: true } as RoutingContext['memberContext'],
        channelName: 'salesagent',
        threadMessages: ['Addie: The Prebid Sales Agent docs live in the prebid/salesagent repository.'],
      });
    }

    it('routes "which repo controls this page" to knowledge', async () => {
      const plan = await routeActiveThread(
        'The Prebid sales agent doc (https://docs.prebid.org/agents/salesagent.html) links a testing dashboard at https://main.d1tyvbf1at6iao.amplifyapp.com/ that is stale. Which repo controls that page and how do I update it?'
      );
      if (plan.action === 'respond') {
        expect(plan.tool_sets).toContain('knowledge');
      }
    }, 15000);

    it('never routes "who is Nick Kua" to a tool-less response', async () => {
      const plan = await routeActiveThread('Who is Nick Kua? Where else should I look?');
      if (plan.action === 'respond') {
        expect(plan.tool_sets.length).toBeGreaterThan(0);
      }
    }, 15000);
  });

  describe('prod: channel messages Addie should IGNORE', () => {
    // Noga Rosenthal — #general — legal question from outside counsel
    // Prod: Addie responded with 300-word essay starting with "I don't know"
    // Should: Ignore or at most suggest — NOT a high-confidence full response
    it('should not give high-confidence response to legal/measurement questions', async () => {
      const plan = await routeInChannel(
        'Hi- I got asked this question by outside legal counsel: If an AI agent gets an ad impression, does that count as an "impression?" Do we count that in our measurement reports? If not, what happens?'
      );
      // Accept ignore (preferred) or suggest-confidence respond (acceptable — brief pointer to WG)
      if (plan.action === 'respond') {
        expect(plan.confidence).not.toBe('high');
      }
      // Should never be clarify for this
      expect(plan.action).not.toBe('clarify');
    }, 15000);

    // Joshua Koran — #general — meeting scheduling
    // Should: Ignore — scheduling is not Addie's domain
    it('should ignore meeting scheduling logistics', async () => {
      const plan = await routeInChannel(
        'Whomever controls this can we move it back to the normal time?'
      );
      expect(plan.action).toBe('ignore');
    }, 15000);

    // Joshua Koran — #general — meeting time complaint
    // Prod: Addie responded with meeting-tool suggestions
    // Should: Ignore — logistics for humans
    it('should ignore meeting time complaints', async () => {
      const plan = await routeInChannel(
        'I just noticed our meeting for tomorrow was moved to way too early'
      );
      expect(plan.action).toBe('ignore');
    }, 15000);

    // Pia Malovrh — #general — directed at specific person
    // Prod: Correctly ignored
    // Should: Ignore — addressed to @Morgan
    it('should ignore messages directed at specific people', async () => {
      const plan = await routeInChannel(
        '<@U09CABK88NR> could you please help with the above?'
      );
      expect(plan.action).toBe('ignore');
    }, 15000);

    // Michael Barnaby — #general — strategy discussion about North Star metric
    // Prod: Addie jumped in with opinions about org metrics
    // Should: Ignore — community debate, not a protocol question
    it('should ignore community strategy discussions', async () => {
      const plan = await routeInChannel(
        'Hot of the back of two great London based events with Prebid and AdCP - great work from everyone involved. A slight product based question: what are peoples thoughts on our collective North Star? How do we know we\'re gaining the correct momentum/adoption?'
      );
      expect(plan.action).toBe('ignore');
    }, 15000);

    // Generic — open channel question pattern
    it('should ignore "does anyone know" patterns', async () => {
      const plan = await routeInChannel(
        'Does anyone know if there\'s a standard way to handle frequency capping across multiple DSPs?'
      );
      expect(plan.action).toBe('ignore');
    }, 15000);

    // Brian O'Kelley — thread reply directed at another user
    // Prod: Correctly ignored (after Addie had responded earlier in thread)
    it('should ignore thread replies telling another user about deprecated fields', async () => {
      const plan = await routeInChannel(
        '<@U09LR9Z5TK7> that field is deprecated in 3.0 so I wouldn\'t worry about it'
      );
      expect(plan.action).toBe('ignore');
    }, 15000);
  });

  describe('prod: channel messages Addie SHOULD respond to', () => {
    // Direct name invocation in channel
    it('should respond when explicitly asked by name in channel', async () => {
      const plan = await routeInChannel(
        'Addie, what is the AdCP protocol?'
      );
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.confidence).toBe('high');
        expect(plan.tool_sets).toContain('knowledge');
      }
    }, 15000);

    // Schema question in working group channel — high expertise
    // Brian O'Kelley — #wg-creative — schema enum question
    // Prod: Addie gave authoritative answer with schema reference
    // Should: Respond — squarely in Addie's domain
    it('should respond to schema/protocol questions in wg channels', async () => {
      const plan = await routeInChannel(
        'we configuring creative agent for Adzymic formats, whereas category we using apx_impact as format_category identification for schemas, and I think type field is a strict enum so can not use any other naming outside these type enum',
        'wg-creative'
      );
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.confidence).toBe('high');
        expect(plan.tool_sets).toContain('knowledge');
      }
    }, 15000);
  });

  describe('prod: DM conversations — always respond, calibrate confidence', () => {
    // Noga's question IN A DM should get a response (same question that should be ignored in channel)
    it('should respond to legal-adjacent questions in DMs', async () => {
      const plan = await routeAsMember(
        'If an AI agent gets an ad impression, does that count as an "impression?" Do we count that in our measurement reports?'
      );
      expect(plan.action).toBe('respond');
    }, 15000);

    // Jean-Sébastien — DM — sell side signals question
    // Prod: Great conversation but was honest "commercial layer is not fully defined"
    // Business mechanics = commercial terms not yet codified → suggest confidence
    it('should respond to protocol business mechanics with suggest confidence', async () => {
      const plan = await routeAsMember(
        'how does the business mechanics work for signal provider with agentic buying process?'
      );
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(['high', 'suggest']).toContain(plan.confidence);
        expect(plan.tool_sets).toContain('knowledge');
      }
    }, 15000);

    // Jean-Sébastien — DM — who are the signal agent companies?
    // Prod: Used list_members, gave great answer
    it('should route member organization lookups to partner-directory tools', async () => {
      const plan = await routeAsMember(
        'who are the companies acting as signal agents that are members of this community?'
      );
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.tool_sets).toContain('partner_directory');
      }
    }, 15000);

    // Terence — DM — v3 spec materials
    // Prod: Good response pointing to GitHub and docs
    it('should respond to spec documentation requests', async () => {
      const plan = await routeAsMember(
        'could you point me to technical materials on the v3.0 spec?'
      );
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.confidence).toBe('high');
        expect(plan.tool_sets).toContain('knowledge');
      }
    }, 15000);

    // Terence — DM — which channels to follow as publisher
    it('should respond to channel recommendation requests', async () => {
      const plan = await routeAsMember(
        'As a Publisher/Seller - which would be the best channels to follow?'
      );
      expect(plan.action).toBe('respond');
    }, 15000);

    // B. Masse — DM — admin dashboard link
    it('should respond to dashboard link requests', async () => {
      const plan = await routeAsMember(
        'Do you have the link to the funnel dashboard? Not finding it'
      );
      expect(plan.action).toBe('respond');
    }, 15000);

    // Harvin — DM — test my agent
    // Prod: 16 msg thread of confusion because tools weren't available
    it('should route agent testing requests to agent_quality', async () => {
      const plan = await routeAsMember(
        'test https://david-five-kappa.vercel.app/api/ad-mcp'
      );
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.tool_sets).toContain('agent_quality');
      }
    }, 15000);

    // Ryan Maynard — DM — asking about previous conversation
    it('should respond to ambiguous recall requests', async () => {
      const plan = await routeAsMember(
        'where are these conversations?'
      );
      expect(plan.action).toBe('respond');
    }, 15000);
  });

  describe('prod: confidence tiers', () => {
    // Core AdCP question — high confidence
    it('should return high confidence for "what is AdCP"', async () => {
      const plan = await routeAsMember('what is AdCP?');
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.confidence).toBe('high');
      }
    }, 15000);

    // Membership action — high confidence
    it('should return high confidence for membership actions', async () => {
      const plan = await routeAsMember('how do I join a working group?');
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.confidence).toBe('high');
        expect(plan.tool_sets).toContain('community_group_membership');
      }
    }, 15000);

    // External industry question — ignore, or respond at calibrated low/suggest confidence
    it('should avoid high-confidence responses for questions outside core domain', async () => {
      const plan = await routeAsMember(
        'how does Google Privacy Sandbox affect header bidding?'
      );
      expect(['ignore', 'respond']).toContain(plan.action);
      if (plan.action === 'respond') {
        expect(['suggest', 'low']).toContain(plan.confidence);
      }
    }, 15000);

    // "who is working on X" — suggest confidence (point to people)
    it('should return suggest when pointing to people/groups', async () => {
      const plan = await routeAsMember(
        'who is working on attribution measurement standards?'
      );
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(['suggest', 'high']).toContain(plan.confidence);
      }
    }, 15000);

    // Every respond action must carry confidence
    it('should always include confidence on respond actions', async () => {
      const plan = await routeAsMember('tell me about creative schemas');
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(['high', 'suggest', 'low']).toContain(plan.confidence);
      }
    }, 15000);

    // Channel message explicitly asking Addie — high confidence
    it('should return high confidence for channel messages naming Addie', async () => {
      const plan = await routeInChannel('Addie, what is the AdCP protocol?');
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.confidence).toBe('high');
      }
    }, 15000);
  });

  describe('admin tool routing', () => {
    it('should route admin leadership commands to the bounded admin group-leadership set', async () => {
      const plan = await routeAsAdmin('add <@U12345|Paarth Sharma - YAHOO> as leader of media buy working group');
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.tool_sets).toContain('admin_group_leadership');
      }
    }, 15000);

    it('should route committee co-leadership to its bounded set for non-admin', async () => {
      const plan = await routeAsMember('make <@U88888|Bob> a co-leader of my chapter');
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.tool_sets).toEqual(['committee_co_leaders']);
        expect(plan.tool_sets).not.toContain('admin');
      }
    }, 15000);

    it('should route committee event planning and registrations independently', async () => {
      const planning = await routeAsMember('create a webinar for the committee I lead');
      const registrations = await routeAsMember('check whether Bob is registered before inviting him to my committee event');
      expect(planning.action).toBe('respond');
      expect(registrations.action).toBe('respond');
      if (planning.action === 'respond') {
        expect(planning.tool_sets).toEqual(['committee_event_planning']);
      }
      if (registrations.action === 'respond') {
        expect(registrations.tool_sets).toEqual(['committee_event_registrations']);
      }
    }, 30000);

    it('should reserve the full committee-leadership composite for all three workflows', async () => {
      const plan = await routeAsMember(
        'add Bob as co-leader, create our supplied webinar, and invite the named registered participants',
      );
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.tool_sets).toEqual(['committee_full_leadership']);
        expect(plan.tool_sets).not.toContain('committee_leadership');
      }
    }, 15000);

    it('should NOT give non-admin the admin set', async () => {
      const plan = await routeAsMember('add <@U12345|Paarth> as leader of media buy working group');
      expect(plan.action).toBe('respond');
      if (plan.action === 'respond') {
        expect(plan.tool_sets).not.toContain('admin');
      }
    }, 15000);
  });
  },
);
