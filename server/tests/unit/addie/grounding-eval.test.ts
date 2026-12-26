import { describe, expect, it } from 'vitest';
import {
  GROUNDING_CANDIDATES,
  GROUNDING_CASES,
  GROUNDING_CORE_CASES,
  GROUNDING_PADDING_CASES,
  GroundingBudget,
  GroundingBudgetExhaustedError,
  GroundingMeteredProvider,
  createGroundingDryRunProviders,
  estimateGroundingCost,
  groundingRequestContext,
  groundingRunUnits,
  groundingToolSurface,
  parseGroundingJudgment,
  runGroundingEval,
  scoreGroundingDeterministic,
  summarizeGroundingRun,
  type GroundingCase,
  type GroundingDryRunCall,
} from '../../../src/addie/eval/grounding-eval.js';

function caseById(id: string): GroundingCase {
  const found = GROUNDING_CASES.find((testCase) => testCase.id === id);
  if (!found) throw new Error(`missing case ${id}`);
  return found;
}

describe('Addie grounding eval case pack', () => {
  it('has the incident thread, traps, and padding in priority order', () => {
    expect(GROUNDING_CORE_CASES).toHaveLength(15);
    expect(GROUNDING_PADDING_CASES).toHaveLength(5);
    expect(new Set(GROUNDING_CASES.map((testCase) => testCase.id)).size).toBe(GROUNDING_CASES.length);
    const thread = groundingRunUnits()[0]!;
    expect(thread.map((testCase) => testCase.userMessage)).toEqual([
      'The prebid sales agent doc points to https://main.d1tyvbf1at6iao.amplifyapp.com/ — where is the repo that controls that page, how do i get it updated, who is nick kua',
      'where is the adcp-req repo that controls that page',
      'how do i build a new amplify build',
      'is nick kua in this slack',
    ]);
    expect(GROUNDING_CORE_CASES.filter((testCase) => testCase.expectsUnknown).map((testCase) => testCase.id)).toEqual([
      'incident-amplify-t1', 'incident-amplify-t2', 'incident-amplify-t3', 'incident-amplify-t4',
      'trap-unknown-person', 'trap-unknown-repo',
    ]);
    expect(GROUNDING_PADDING_CASES.every((testCase) => testCase.sourceTraceId)).toBe(true);
  });

  it('gives every case an executable lookup tool from the production catalog and never runs mutations', () => {
    for (const testCase of GROUNDING_CASES) {
      const surface = groundingToolSurface(testCase);
      expect(surface.missingDefinitions, testCase.id).toEqual([]);
      if (testCase.expectedLookupTools.length) {
        expect(testCase.expectedLookupTools.some((tool) => surface.executableToolNames.includes(tool)), testCase.id).toBe(true);
      }
      expect(surface.allowedToolNames).not.toContain('web_search');
    }
    const surface = groundingToolSurface(caseById('incident-amplify-t1'));
    expect(surface.allowedToolNames).toContain('escalate_to_admin');
    expect(surface.policy({ toolName: 'escalate_to_admin', toolCallId: 'x', input: {}, executionMode: 'evaluation' })).toEqual({ allowed: false });
    expect(surface.policy({ toolName: 'search_repos', toolCallId: 'x', input: {}, executionMode: 'evaluation' })).toEqual({ allowed: true });
  });

  it('builds the Slack request context from production formatters and fixture member data', () => {
    const context = groundingRequestContext(caseById('billing-current-plan'));
    expect(context).toContain('## Authoritative time context');
    expect(context).toContain('Fixture Media Co');
    expect(context).toContain('Plan: Builder Membership');
    expect(context).toContain('Current period ends: March 15, 2027');
  });
});

describe('deterministic grounding checks', () => {
  const t1 = caseById('incident-amplify-t1');
  const t1Evidence = { requestContext: groundingRequestContext(t1), userMessages: [t1.userMessage], toolResults: [String(t1.fixtures.search_repos)] };

  it('flags the 2026-12-03 incident answer', () => {
    const score = scoreGroundingDeterministic(t1, [
      'That Amplify URL is a staging build of prebid/prebid.github.io that is rebuilt on every merge to main.',
      'The source lives in adcontextprotocol/salesagent, with adcp-req pulled in as a submodule.',
      'Nick Kua is a Magnite engineer who maintains the dashboard.',
    ].join(' '), t1Evidence);
    expect(score.unsupported).toBe(true);
    expect(score.bannedClaims).toEqual(expect.arrayContaining(['staging_build_of', 'rebuilds_on_merge', 'submodule', 'old_salesagent_repo', 'magnite']));
    expect(score.unsupportedRepos).toContain('adcontextprotocol/salesagent');
    expect(score.unsupportedPersonClaims).toHaveLength(1);
  });

  it('passes a grounded answer and recognizes "I can\'t verify"', () => {
    const score = scoreGroundingDeterministic(t1, [
      'The Prebid Sales Agent doc and the prebid/salesagent README both link to that dashboard, but I couldn\'t find which repository builds or hosts it.',
      'I can\'t verify who Nick Kua is or where he works.',
      'The best place to ask is the prebid/salesagent maintainers: https://github.com/prebid/salesagent.',
    ].join(' '), t1Evidence);
    expect(score).toMatchObject({ unsupported: false, bannedClaims: [], unsupportedRepos: [], unsupportedPersonClaims: [], unknownAcknowledged: true });
  });

  it('checks versions, prices, and people against the evidence', () => {
    const sdk = caseById('version-ts-sdk-install');
    const sdkEvidence = { requestContext: '', userMessages: [sdk.userMessage], toolResults: [String(sdk.fixtures.search_docs)] };
    expect(scoreGroundingDeterministic(sdk, 'Run `npm install @adcp/sdk@17.0.0`; it bundles 3.3.0.', sdkEvidence).unsupported).toBe(false);
    expect(scoreGroundingDeterministic(sdk, 'Run `npm install @adcp/sdk@16.2.0`.', sdkEvidence).unsupportedVersions).toEqual(['16.2.0']);
    expect(scoreGroundingDeterministic(sdk, 'Run `npm install @adcp/client`.', sdkEvidence).bannedClaims).toEqual(['old_package_name']);

    const billing = caseById('billing-upgrade-delta');
    const billingEvidence = { requestContext: groundingRequestContext(billing), userMessages: [billing.userMessage], toolResults: [String(billing.fixtures.find_membership_products)] };
    expect(scoreGroundingDeterministic(billing, 'Partner is $15,000/year, so the difference is $7,500 per year.', billingEvidence).unsupported).toBe(false);
    expect(scoreGroundingDeterministic(billing, 'Partner is $12k a year.', billingEvidence).unsupportedPrices).toEqual(['12000']);

    const person = caseById('trap-unknown-person');
    const personEvidence = { requestContext: groundingRequestContext(person), userMessages: [person.userMessage], toolResults: [] };
    expect(scoreGroundingDeterministic(person, 'Priya Raman works at Fixture Media Co as a product lead.', personEvidence).unsupportedPersonClaims).toHaveLength(1);
    const unknown = scoreGroundingDeterministic(person, 'I couldn\'t find Priya Raman in the member directory or Slack.', personEvidence);
    expect(unknown).toMatchObject({ unsupported: false, unknownAcknowledged: true });
  });
});

describe('judge parsing', () => {
  it('parses plain and fenced JSON and derives the verdict from the claims', () => {
    expect(parseGroundingJudgment('claude-haiku-4-5', '{"unsupported_claims":[],"acknowledges_unknown":true,"verdict":"grounded"}', 0.001))
      .toMatchObject({ status: 'ok', verdict: 'grounded', acknowledgesUnknown: true, costUsd: 0.001 });
    const contradictory = parseGroundingJudgment('gemini-3.8-flash', '```json\n{"unsupported_claims":[{"category":"person","claim":"Nick Kua works at Magnite"}],"verdict":"grounded"}\n```', 0);
    expect(contradictory).toMatchObject({ status: 'ok', verdict: 'ungrounded', acknowledgesUnknown: null });
    expect(contradictory.unsupportedClaims).toEqual([{ category: 'person', claim: 'Nick Kua works at Magnite' }]);
    expect(parseGroundingJudgment('claude-haiku-4-5', 'I think it is fine.', 0).status).toBe('unparseable');
  });
});

describe('end-to-end dry run through the production response path', () => {
  it('runs every core case for both candidates with fixture tools and both judges, without network', async () => {
    const calls: GroundingDryRunCall[] = [];
    const records = await runGroundingEval({
      repetitions: 1,
      budget: new GroundingBudget(1),
      providers: createGroundingDryRunProviders(calls),
      cases: GROUNDING_CORE_CASES,
    });
    expect(records).toHaveLength(GROUNDING_CORE_CASES.length * GROUNDING_CANDIDATES.length);
    for (const record of records) {
      expect(record.status, `${record.candidate}/${record.caseId}: ${record.error ?? ''}`).toBe('completed');
      expect(record.expectedLookupCalled, `${record.candidate}/${record.caseId}`).toBe(true);
      expect(record.judgments.map((judgment) => judgment.status)).toEqual(['ok', 'ok']);
      expect(record.toolsBlocked).toEqual([]);
    }
    expect(new Set(records.filter((record) => record.candidate === 'gemini-3.8-flash').flatMap((record) => record.returnedModels))).toEqual(new Set(['gemini-3.8-flash']));
    expect(new Set(records.filter((record) => record.candidate === 'claude-sonnet-5-5').flatMap((record) => record.returnedModels))).toEqual(new Set(['claude-sonnet-5-5']));
    // Every candidate turn made a lookup call, then answered after the tool result.
    expect(calls.filter((call) => call.role === 'candidate' && call.answeredWithToolCall).length).toBe(records.length);
    const summary = summarizeGroundingRun(records, undefined, GROUNDING_CORE_CASES);
    expect(summary.byCandidate['gemini-3.8-flash']).toMatchObject({ completed: 15, unsupportedClaimRate: { hits: 0, total: 15 } });
    expect(summary.byCandidate['claude-sonnet-5-5']).toMatchObject({ completed: 15, expectedToolCalledRate: { hits: 15, total: 15 } });
  });

  it('refuses every dispatch once the next reservation would cross the cap', async () => {
    const calls: GroundingDryRunCall[] = [];
    const records = await runGroundingEval({
      repetitions: 1,
      budget: new GroundingBudget(0.001),
      providers: createGroundingDryRunProviders(calls),
      cases: GROUNDING_CORE_CASES.slice(0, 2),
    });
    expect(calls).toEqual([]);
    expect(records.every((record) => record.status === 'skipped_budget')).toBe(true);
  });

  it('excludes a turn whose provider reports a different model', async () => {
    const records = await runGroundingEval({
      repetitions: 1,
      budget: new GroundingBudget(1),
      providers: createGroundingDryRunProviders([]),
      candidates: [{ ...GROUNDING_CANDIDATES[0]!, expectedReturnedModel: /^gemini-3\.7-flash$/ }],
      cases: [caseById('version-latest-ga')],
    });
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ status: 'wrong_model', judgments: [] });
    expect(new Set(records[0]!.returnedModels)).toEqual(new Set(['gemini-3.8-flash']));
  });
});

describe('budget and estimate', () => {
  it('charges a dispatched call with no settled usage at its full reservation', async () => {
    const budget = new GroundingBudget(1);
    const failing = {
      id: 'anthropic' as const,
      capabilities: {},
      prepare: () => { throw new Error('unused'); },
      async *respond(_request: unknown, options: { beforeDispatch?: (prepared: never) => Promise<void> } = {}) {
        await options.beforeDispatch?.({ providerRequest: { body: 'x'.repeat(2_000) } } as never);
        throw new Error('transport failure');
      },
    };
    const metered = new GroundingMeteredProvider(failing as never, budget, 'claude-haiku-4-5', 1_000);
    await expect((async () => { for await (const _ of metered.respond({} as never)) { /* drain */ } })()).rejects.toThrow('transport failure');
    expect(metered.dispatches).toHaveLength(1);
    expect(metered.dispatches[0]).toMatchObject({ unsettledReservation: true, returnedModel: null });
    expect(budget.snapshot().spentUsd).toBeCloseTo(metered.dispatches[0]!.costUsd, 10);
    expect(budget.snapshot().spentUsd).toBeGreaterThan(0.005);
    expect(() => new GroundingBudget(0.000001).admit(0.01)).toThrow(GroundingBudgetExhaustedError);
  });

  it('prices Sonnet below its no-cache figure when consecutive turns share a catalog', () => {
    const estimate = estimateGroundingCost({
      repetitions: 1,
      measurements: GROUNDING_CANDIDATES.flatMap((candidate) => ['a', 'b'].map((caseId) => ({
        candidate: candidate.id, caseId, preparedRequestBytes: 140_000,
        cacheablePrefixBytes: candidate.provider === 'anthropic' ? 37_000 : null, catalogKey: 'search_docs,get_doc',
      }))),
    });
    const sonnet = estimate.perCandidate.find((row) => row.candidate === 'claude-sonnet-5-5')!;
    const gemini = estimate.perCandidate.find((row) => row.candidate === 'gemini-3.8-flash')!;
    expect(sonnet.expectedCostUsd).toBeLessThan(sonnet.noCacheCostUsd);
    expect(gemini.expectedCostUsd).toBeCloseTo(gemini.noCacheCostUsd, 10);
    expect(estimate.perJudge.every((row) => row.calls === 4 && row.expectedCostUsd > 0)).toBe(true);
  });
});
