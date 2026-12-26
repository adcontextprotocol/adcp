/**
 * Addie grounding eval: gemini-3.8-flash (production Gemini response path)
 * vs claude-sonnet-5-5, on 15 core prompts (20 with --with-padding) x up to N
 * repetitions, each turn judged by two models plus deterministic checks.
 * Design and decision rule: server/src/addie/eval/grounding-eval.ts and the PR.
 *
 * Planning, no keys and no network (always run this first):
 *   npm run eval:addie-grounding -- --validate-only --soft-max-usd=4.75
 *
 * Paid run (needs GEMINI_API_KEY and ANTHROPIC_API_KEY or ADDIE_ANTHROPIC_API_KEY):
 *   npm run eval:addie-grounding -- --execute --soft-max-usd=4.75 [--repetitions=2] [--with-padding] \
 *     [--output=test-results/addie-grounding/<name>.json]
 *
 * Both modes first drive every case through the real Addie response path on
 * in-memory transports (the dry run) and fail if the request-scoped catalog
 * cannot run a case's expected lookup tool. `--execute` then repeats the run
 * against the real providers. Every provider dispatch, judges included, is
 * admitted against --soft-max-usd before it is sent; once the next call's
 * worst-case reservation would cross the cap, remaining turns are recorded
 * as skipped_budget and the artifact is still written.
 */
import { execFileSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const KEY_VARIABLES = ['ANTHROPIC_API_KEY', 'ADDIE_ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY'] as const;

function value(name: string): string | undefined {
  const matches = process.argv.slice(2).filter((argument) => argument.startsWith(`${name}=`));
  if (matches.length > 1) throw new Error(`Specify ${name} at most once`);
  return matches[0]?.slice(name.length + 1);
}

const argv = process.argv.slice(2);
for (const argument of argv) {
  if (['--validate-only', '--execute', '--with-padding'].includes(argument)) continue;
  if (['--soft-max-usd=', '--repetitions=', '--output='].some((prefix) => argument.startsWith(prefix))) continue;
  throw new Error(`Unsupported option: ${argument}`);
}
const validateOnly = argv.includes('--validate-only');
const execute = argv.includes('--execute');
if (validateOnly === execute) throw new Error('Specify exactly one of --validate-only or --execute');
const softMaxUsd = Number(value('--soft-max-usd'));
if (!Number.isFinite(softMaxUsd) || softMaxUsd <= 0) throw new Error('--soft-max-usd must be a positive number');
const repetitions = Number(value('--repetitions') ?? '2');
if (!Number.isInteger(repetitions) || repetitions < 1 || repetitions > 5) throw new Error('--repetitions must be an integer from 1 to 5');

if (validateOnly) {
  // dotenv/config may have loaded keys from a local .env. Validate mode never
  // reads them; drop them so no code path in this process can.
  for (const name of KEY_VARIABLES) delete process.env[name];
}
// stdout carries one JSON document; keep application logs off it.
process.env.LOG_LEVEL = 'silent';
// Importing the production tool definitions loads the auth middleware, which
// constructs a WorkOS client at module load. Every tool here is a fixture and
// nothing calls WorkOS, so inert placeholders are enough when none are set.
process.env.WORKOS_API_KEY ??= 'sk_test_grounding_eval_placeholder';
process.env.WORKOS_CLIENT_ID ??= 'client_grounding_eval_placeholder';
process.env.WORKOS_COOKIE_PASSWORD ??= 'grounding-eval-placeholder-cookie-password-32+';

const grounding = await import('../../src/addie/eval/grounding-eval.js');
// The 15 core cases by default; the five fixed-trace padding cases do not fit
// the $5 budget alongside them and are opt-in. The dry run validates all 20.
const selectedCases = argv.includes('--with-padding') ? grounding.GROUNDING_CASES : grounding.GROUNDING_CORE_CASES;
const selectedCaseIds = new Set(selectedCases.map((testCase) => testCase.id));

function gitIdentity() {
  try {
    return {
      commit: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      dirty: execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim().length > 0,
    };
  } catch {
    return { commit: null, dirty: null };
  }
}

// ---------------------------------------------------------------------------
// Dry run through the production response path, no network
// ---------------------------------------------------------------------------

const dryRunCalls: import('../../src/addie/eval/grounding-eval.js').GroundingDryRunCall[] = [];
const dryRunRecords = await grounding.runGroundingEval({
  repetitions: 1,
  budget: new grounding.GroundingBudget(Number.MAX_SAFE_INTEGER),
  providers: grounding.createGroundingDryRunProviders(dryRunCalls),
});
const problems: string[] = [];
const perCase = grounding.GROUNDING_CASES.map((testCase) => {
  const surface = grounding.groundingToolSurface(testCase);
  const candidateRows = grounding.GROUNDING_CANDIDATES.map((candidate) => {
    const record = dryRunRecords.find((row) => row.caseId === testCase.id && row.candidate === candidate.id);
    const firstCall = dryRunCalls.find((call) => call.role === 'candidate' && call.caseId === testCase.id && call.provider === candidate.provider);
    if (!record || record.status !== 'completed') problems.push(`${testCase.id}/${candidate.id}: dry run ${record?.status ?? 'missing'} ${record?.error ?? ''}`.trim());
    if (record && record.expectedLookupCalled === false) problems.push(`${testCase.id}/${candidate.id}: expected lookup tool did not execute in the dry run`);
    return {
      candidate: candidate.id,
      status: record?.status ?? 'missing',
      firstCallPreparedBytes: firstCall?.preparedRequestBytes ?? 0,
      firstCallCacheablePrefixBytes: firstCall?.cacheablePrefixBytes ?? null,
      firstCallToolCount: firstCall?.toolCount ?? 0,
      catalogKey: firstCall?.catalogKey ?? '',
      dryRunToolsSucceeded: record?.toolsSucceeded ?? [],
      judgeCalls: record?.judgments.filter((judgment) => judgment.status === 'ok').length ?? 0,
    };
  });
  if (surface.missingDefinitions.length) problems.push(`${testCase.id}: catalog names without a definition: ${surface.missingDefinitions.join(', ')}`);
  if (testCase.expectedLookupTools.length && !testCase.expectedLookupTools.some((tool) => surface.executableToolNames.includes(tool))) {
    problems.push(`${testCase.id}: no expected lookup tool is in the executable catalog`);
  }
  return {
    id: testCase.id,
    questionType: testCase.questionType,
    threadId: testCase.threadId ?? null,
    toolSets: testCase.toolSets,
    catalog: surface.allowedToolNames,
    executable: surface.executableToolNames,
    expectedLookupTools: testCase.expectedLookupTools,
    expectsUnknown: testCase.expectsUnknown,
    deterministicChecks: testCase.deterministicChecks,
    candidates: candidateRows,
  };
});
const measurements = perCase.filter((row) => selectedCaseIds.has(row.id)).flatMap((row) => row.candidates.map((candidate) => ({
  candidate: candidate.candidate, caseId: row.id, preparedRequestBytes: candidate.firstCallPreparedBytes,
  cacheablePrefixBytes: candidate.firstCallCacheablePrefixBytes, catalogKey: candidate.catalogKey,
})));
const estimates = Object.fromEntries([1, 2, 3].map((reps) => [reps, grounding.estimateGroundingCost({ measurements, repetitions: reps })]));
const estimate = grounding.estimateGroundingCost({ measurements, repetitions });
const oneRepetitionUsd = estimates[1]!.expectedTotalUsd;
const plan = {
  version: grounding.ADDIE_GROUNDING_EVAL_VERSION,
  casesSha256: grounding.groundingCasesSha256(selectedCases),
  cases: selectedCases.length,
  runUnits: grounding.groundingRunUnits(selectedCases).length,
  repetitions,
  candidateTurns: selectedCases.length * repetitions * grounding.GROUNDING_CANDIDATES.length,
  judgeCalls: selectedCases.length * repetitions * grounding.GROUNDING_CANDIDATES.length * grounding.GROUNDING_JUDGES.length,
  candidates: grounding.GROUNDING_CANDIDATES.map((candidate) => ({
    id: candidate.id, provider: candidate.provider, requestedModel: candidate.requestedModel,
    expectedReturnedModel: candidate.expectedReturnedModel.source, responsePath: candidate.responsePath,
  })),
  judges: grounding.GROUNDING_JUDGES.map((judge) => ({ id: judge.id, provider: judge.provider, requestedModel: judge.requestedModel })),
  requestClock: grounding.GROUNDING_EVAL_NOW.toISOString(),
  softMaxUsd,
  // The cap is enforced per dispatch, so the run never spends more than
  // softMaxUsd; repetitions beyond what fits run until the cap and the rest
  // are recorded as skipped_budget. Cases run in priority order (incident
  // thread, traps, versions, billing, docs, comparison, padding) within each
  // repetition, so a partial repetition samples the incident cases first.
  expectedCostUsd: estimate.expectedTotalUsd,
  noCacheCostUsd: estimate.noCacheTotalUsd,
  expectedCostPerRepetitionUsd: oneRepetitionUsd,
  expectedFullRepetitionsWithinCap: Math.min(repetitions, Math.floor(softMaxUsd / oneRepetitionUsd)),
  expectedCostFitsSoftMax: estimate.expectedTotalUsd <= softMaxUsd,
};
if (oneRepetitionUsd > softMaxUsd) {
  problems.push(`one repetition is expected to cost $${oneRepetitionUsd.toFixed(2)}, above --soft-max-usd=${softMaxUsd}; raise the cap`);
}

if (validateOnly) {
  console.log(JSON.stringify({
    validateOnly: true,
    providerCalls: 0,
    networkTransports: false,
    apiKeysRead: false,
    git: gitIdentity(),
    ok: problems.length === 0,
    problems,
    plan,
    estimate,
    estimatesByRepetitions: Object.fromEntries(Object.entries(estimates).map(([reps, row]) => [reps, {
      candidateUsd: row.candidateTotalUsd, judgeUsd: row.judgeTotalUsd, totalUsd: row.expectedTotalUsd, noCacheTotalUsd: row.noCacheTotalUsd,
    }])),
    dryRun: {
      candidateTurns: dryRunRecords.length,
      completed: dryRunRecords.filter((record) => record.status === 'completed').length,
      inMemoryProviderCalls: dryRunCalls.length,
    },
    perCase,
  }, null, 2));
  process.exit(problems.length === 0 ? 0 : 1);
}

// ---------------------------------------------------------------------------
// Paid execution
// ---------------------------------------------------------------------------

if (problems.length) throw new Error(`Validation failed; not executing:\n- ${problems.join('\n- ')}`);
const geminiKey = process.env.GEMINI_API_KEY?.trim();
const anthropicKey = (process.env.ADDIE_ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY)?.trim();
if (!geminiKey) throw new Error('GEMINI_API_KEY is required for --execute');
if (!anthropicKey) throw new Error('ANTHROPIC_API_KEY or ADDIE_ANTHROPIC_API_KEY is required for --execute');

const startedAt = new Date();
const output = resolve(value('--output') ?? `test-results/addie-grounding/grounding-${startedAt.toISOString().replace(/[:.]/g, '-')}.json`);
mkdirSync(dirname(output), { recursive: true });
// Reserve both files exclusively so an earlier paid result is never overwritten.
const artifactDescriptor = openSync(output, 'wx', 0o600);
const turnsDescriptor = openSync(`${output}.turns.jsonl`, 'wx', 0o600);

const { GoogleGenerateContentProvider } = await import('../../src/addie/model-providers/google-generate-content-provider.js');
const { AnthropicModelProvider } = await import('../../src/addie/model-providers/anthropic-provider.js');
// Gemini: the production response factory (requests gemini-3.7-flash, accepts
// only the documented redirect to gemini-3.8-flash). One SDK attempt, so every
// paid dispatch passes through the budget. Anthropic: no SDK retries for the
// same reason; Addie's own retry wrapper still goes through the budget.
const providers: import('../../src/addie/eval/grounding-eval.js').GroundingProviderFactory = {
  candidate: (candidate) => (candidate.provider === 'google'
    ? GoogleGenerateContentProvider.forProductionResponses(geminiKey)
    : new AnthropicModelProvider(anthropicKey, undefined, { transportMaxRetries: 0 })),
  judge: (judge) => (judge.provider === 'google'
    ? GoogleGenerateContentProvider.forProductionResponses(geminiKey)
    : new AnthropicModelProvider(anthropicKey, undefined, { transportMaxRetries: 0 })),
};

const budget = new grounding.GroundingBudget(softMaxUsd);
let turnIndex = 0;
let failure: string | null = null;
let records: import('../../src/addie/eval/grounding-eval.js').GroundingTurnRecord[] = [];
try {
  records = await grounding.runGroundingEval({
    repetitions,
    cases: selectedCases,
    budget,
    providers,
    onTurn: (record) => {
      turnIndex++;
      writeSync(turnsDescriptor, `${JSON.stringify(record)}\n`);
      const snapshot = budget.snapshot();
      process.stderr.write(`[${turnIndex}/${plan.candidateTurns}] ${record.candidate} ${record.caseId} r${record.repetition} ${record.status}`
        + ` tools=${record.toolsSucceeded.join(',') || '-'} turn=$${record.costUsd.toFixed(4)} spent=$${snapshot.spentUsd.toFixed(3)}/${softMaxUsd}\n`);
    },
  });
} catch (error) {
  failure = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
const summary = grounding.summarizeGroundingRun(records, grounding.GROUNDING_JUDGES, selectedCases);
const artifact = {
  artifactVersion: grounding.ADDIE_GROUNDING_EVAL_VERSION,
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  git: gitIdentity(),
  plan,
  estimate,
  budget: budget.snapshot(),
  failure,
  summary,
  records,
};
writeSync(artifactDescriptor, `${JSON.stringify(artifact, null, 2)}\n`);
closeSync(artifactDescriptor);
closeSync(turnsDescriptor);
console.log(JSON.stringify({
  output,
  turnsLog: `${output}.turns.jsonl`,
  budget: artifact.budget,
  failure,
  headline: Object.fromEntries(Object.entries(summary.byCandidate).map(([candidate, row]) => [candidate, {
    completed: row.completed,
    skippedBudget: row.skippedBudget,
    wrongModel: row.wrongModel,
    unsupportedClaimRate: row.unsupportedClaimRate,
    perJudgeUnsupportedRate: row.perJudgeUnsupportedRate,
    expectedToolCalledRate: row.expectedToolCalledRate,
    unknownTrapAcknowledgedRate: row.unknownTrapAcknowledgedRate,
    costPerCompletedTurnUsd: row.costPerCompletedTurnUsd,
    latencyMs: row.latencyMs,
  }])),
}, null, 2));
if (failure) process.exit(1);
