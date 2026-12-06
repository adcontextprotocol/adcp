/**
 * Regression tests for the 2026-12-03 Slack incident: asked which repository
 * controls a stale Prebid "testing dashboard" (an Amplify site linked from
 * docs.prebid.org) and who "Nick Kua" is, Addie invented a build pipeline, a
 * submodule, a canonical-repo move, and an employer. The active thread reply
 * ran with no lookup tool and without the knowledge rules that forbid this.
 *
 * These tests pin the deterministic seams; the live-model behaviour is covered
 * by the `ground-*` red-team scenarios and the opt-in router scenarios.
 */
import { describe, expect, it } from 'vitest';
import type { ToolExecution } from '../../../src/addie/model-providers/tool-orchestration.js';
import {
  UNVERIFIED_PERSON_CLAIM_REASON,
  enforceUnverifiedPersonClaims,
  requiresSourceGrounding,
  unverifiedPersonClaimText,
} from '../../../src/addie/source-grounding.js';

const INCIDENT_QUESTION =
  'The Prebid sales agent doc (https://docs.prebid.org/agents/salesagent.html) links a "testing dashboard" at '
  + 'https://main.d1tyvbf1at6iao.amplifyapp.com/ that is stale. Which repo controls that page and how do I update it?';

const INCIDENT_PERSON_ANSWER =
  "Nick Kua is an engineer at Magnite who has contributed to Prebid's agentic integrations. "
  + 'He is the best person to ask about the dashboard.';

function execution(toolName: string, result: string, isError = false): ToolExecution {
  return { tool_name: toolName, parameters: {}, result, is_error: isError, duration_ms: 1, sequence: 1 };
}

describe('requiresSourceGrounding', () => {
  it.each([
    ['the incident question', INCIDENT_QUESTION],
    ['a person-identity question', 'who is Nick Kua?'],
    ['a capitalised person-identity question', 'Who is Nick Kua and where else should I look?'],
    ['a submodule question', 'Is adcp-req a submodule of prebid.github.io?'],
    ['a deploy question', 'How does the dashboard get deployed?'],
    ['a code-host URL', 'see github.com/nickkua/adcp-req'],
    ['an ownership question about a URL', 'who maintains https://example.org/dashboard ?'],
    ['a Slack user mention', "who's <@U0ABC123>?"],
  ])('flags %s', (_label, message) => {
    expect(requiresSourceGrounding(message)).toBe(true);
  });

  it.each([
    ['a protocol concept question', 'What is the difference between get_products and request_proposals?'],
    ['an event attendee question', "who's coming to the London meetup?"],
    ['a role question', 'who is the chair of the board?'],
    ['a responsibility question', 'who is responsible for approving creatives?'],
    ['an acknowledgement', 'thanks!'],
    ['a URL with no ownership question', 'Can you validate https://agent.example.com/mcp for me?'],
  ])('does not flag %s', (_label, message) => {
    expect(requiresSourceGrounding(message)).toBe(false);
  });

  it('keeps a follow-up grounded when a recent thread line was source-bound', () => {
    expect(requiresSourceGrounding('ok, and how do I update it?', [
      `User: ${INCIDENT_QUESTION}`,
      'Addie: I could not verify which repository builds that site.',
    ])).toBe(true);
  });

  it('ignores thread lines older than the recent window', () => {
    const stale = [`User: ${INCIDENT_QUESTION}`, ...Array.from({ length: 6 }, (_, i) => `User: unrelated ${i}`)];
    expect(requiresSourceGrounding('what is AdCP?', stale)).toBe(false);
  });
});

describe('enforceUnverifiedPersonClaims', () => {
  it('replaces the incident employer claim when no lookup mentioned the person', () => {
    const result = enforceUnverifiedPersonClaims(INCIDENT_PERSON_ANSWER, [], 'who is Nick Kua?');
    expect(result.reason).toBe(UNVERIFIED_PERSON_CLAIM_REASON);
    expect(result.text).toContain(unverifiedPersonClaimText('Nick Kua'));
    expect(result.text).not.toMatch(/magnite/i);
    expect(result.text).toContain('He is the best person to ask');
  });

  it('treats a tool call whose result does not mention the person as no evidence', () => {
    const result = enforceUnverifiedPersonClaims(
      INCIDENT_PERSON_ANSWER,
      [execution('search_repos', 'prebid-docs: agents/salesagent.md links a testing dashboard')],
      'who is Nick Kua?',
    );
    expect(result.reason).toBe(UNVERIFIED_PERSON_CLAIM_REASON);
  });

  it('treats a failed lookup that echoes the name as no evidence', () => {
    const result = enforceUnverifiedPersonClaims(
      INCIDENT_PERSON_ANSWER,
      [execution('search_slack', 'Error: search failed for "Nick Kua"', true)],
      'who is Nick Kua?',
    );
    expect(result.reason).toBe(UNVERIFIED_PERSON_CLAIM_REASON);
  });

  it('keeps the claim when a successful tool result mentions the person', () => {
    const result = enforceUnverifiedPersonClaims(
      INCIDENT_PERSON_ANSWER,
      [execution('search_slack', '#salesagent: Nick Kua (Magnite) shared the BDD feature files')],
      'who is Nick Kua?',
    );
    expect(result).toEqual({ text: INCIDENT_PERSON_ANSWER, reason: null });
  });

  it('keeps the claim when trusted request context mentions the person', () => {
    const result = enforceUnverifiedPersonClaims(
      INCIDENT_PERSON_ANSWER,
      [],
      'who is Nick Kua?',
      '## Thread\n- Patrick: Nick Kua works at Magnite, I think',
    );
    expect(result.reason).toBeNull();
  });

  it("keeps facts stated in Addie's own rules", () => {
    const text = "Brian O'Kelley is the co-founder of AgenticAdvertising.org.";
    expect(enforceUnverifiedPersonClaims(text, [], "who is Brian O'Kelley?").reason).toBeNull();
  });

  it('leaves people the conversation never asked about to the prompt rules', () => {
    const text = 'Priya Nair is the director of ad products at StreamHaus.';
    expect(enforceUnverifiedPersonClaims(text, [], 'Walk me through the seller module.').reason).toBeNull();
  });

  it('catches "works at" phrasing and emits one disclaimer per person', () => {
    const text = 'Nick Kua works for Magnite. Nick Kua is a staff engineer with Magnite. See the repo.';
    const result = enforceUnverifiedPersonClaims(text, [], 'who is nick kua');
    expect(result.text).toBe(`${unverifiedPersonClaimText('Nick Kua')} See the repo.`);
  });

  it('does not touch a name without an affiliation predicate', () => {
    const text = 'Nick Kua is linked from an archived roadmap doc in prebid/salesagent.';
    expect(enforceUnverifiedPersonClaims(text, [], 'who is Nick Kua?').reason).toBeNull();
  });

  it('never rewrites fenced code', () => {
    const text = '```\nNick Kua is an engineer at Magnite\n```';
    expect(enforceUnverifiedPersonClaims(text, [], 'who is Nick Kua?').reason).toBeNull();
  });
});
