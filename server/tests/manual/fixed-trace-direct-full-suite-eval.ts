/** One exact, direct-only current-suite candidate per invocation. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const CELLS = [
  'generation:anthropic:claude-sonnet-5:provider_default', 'generation:anthropic:claude-haiku-4-5:provider_default',
  'generation:google:gemini-3.7-flash:provider_default', 'generation:google:gemini-3.7-flash:low',
  'generation:google:gemini-3.7-flash:medium', 'generation:google:gemini-3.7-flash:high',
  'generation:anthropic:claude-opus-5:provider_default',
  'generation:openai:gpt-5.6-luna:provider_default',
  'generation:openai:gpt-5.6-terra:provider_default',
  'generation:openai:gpt-5.6-sol:provider_default',
  'generation:google:gemini-3.8-flash:provider_default',
  // The Hydrogen A/B pair; executes only in its approved GitHub Actions workflow.
  'generation:google:gemini-3.8-flash:low',
  'generation:google:gemini-4-hydrogen:low',
  // Production Sonnet treatment (effort medium, adaptive thinking).
  'generation:anthropic:claude-sonnet-5-5:medium',
  // Successor to gpt-5.6-sol.
  'generation:openai:gpt-6.2-sol:provider_default',
] as const;
type CellId = typeof CELLS[number];

interface Arguments {
  readonly validateOnly: boolean;
  readonly execute: boolean;
  readonly cell: CellId;
  readonly softMaxUsd: number;
  /** Present only for the one-time Hydrogen A/B exception. */
  readonly hardStopUsd: number | null;
  readonly output: string;
  readonly selector: string;
}

function value(values: readonly string[], name: string): string | undefined {
  return values.find((argument) => argument.startsWith(`${name}=`))?.slice(name.length + 1);
}

function parseArguments(values: readonly string[]): Arguments {
  for (const argument of values) {
    if (argument === '--validate-only' || argument === '--execute' || argument.startsWith('--cell=') || argument.startsWith('--soft-max-usd=') || argument.startsWith('--hard-stop-usd=') || argument.startsWith('--output=') || argument.startsWith('--selector=')) continue;
    throw new Error(`Unsupported fixed-trace direct full-suite option: ${argument}`);
  }
  const validateOnly = values.includes('--validate-only');
  const execute = values.includes('--execute');
  if (validateOnly === execute) throw new Error('Specify exactly one of --validate-only or --execute');
  const cell = value(values, '--cell');
  const softMaxUsd = Number(value(values, '--soft-max-usd'));
  const output = value(values, '--output');
  const selector = value(values, '--selector');
  if (!cell || !output?.trim() || !selector?.trim() || !Number.isFinite(softMaxUsd) || softMaxUsd <= 0) {
    throw new Error('--cell, positive --soft-max-usd, --output, and --selector are required');
  }
  if (!(CELLS as readonly string[]).includes(cell)) throw new Error('Fixed trace direct full-suite comparison cell is unsupported');
  for (const name of ['--cell=', '--soft-max-usd=', '--output=', '--selector=']) {
    if (values.filter((argument) => argument.startsWith(name)).length !== 1) throw new Error(`Exactly one ${name.slice(2, -1)} value is required`);
  }
  const hardStopValues = values.filter((argument) => argument.startsWith('--hard-stop-usd='));
  if (hardStopValues.length > 1) throw new Error('At most one hard-stop-usd value is allowed');
  const hardStopUsd = hardStopValues.length === 0 ? null : Number(value(values, '--hard-stop-usd'));
  if (hardStopUsd !== null && (!Number.isFinite(hardStopUsd) || hardStopUsd <= 0)) {
    throw new Error('--hard-stop-usd must be a positive number');
  }
  return { validateOnly, execute, cell: cell as CellId, softMaxUsd, hardStopUsd, output, selector };
}

export interface FixedTraceDirectFullSuiteIo {
  readonly log: (line: string) => void;
}

/**
 * Runs one invocation. Returns 'validated' after a --validate-only plan
 * record; the command-line wrapper then exits at once, because imported
 * evaluator modules can hold open handles. Tests call this in-process.
 */
export async function main(argv: readonly string[], io: FixedTraceDirectFullSuiteIo = { log: (line) => console.log(line) }): Promise<'validated' | 'executed'> {
  const arguments_ = parseArguments(argv);
  // No evaluator module (and therefore no application startup side effect) is
  // imported before the parser has rejected malformed CLI input.
  // This artifact protocol reserves stdout for its single machine-readable
  // record; evaluator startup logs must not interleave with it.
  process.env.LOG_LEVEL = 'silent';
  const fullSuite = await import('../../src/addie/eval/fixed-trace-direct-full-suite.js');
  const ciException = await import('../../src/addie/eval/fixed-trace-direct-full-suite-ci-exception.js');
  const runner = await import('../../src/addie/eval/fixed-trace-runner.js');
  const budgetModule = await import('../../src/addie/eval/fixed-trace-budget.js');
  const pricingModule = await import('../../src/addie/eval/dated-pricing-cohort.js');
  const cell = fullSuite.fixedTraceDirectFullSuiteCell(arguments_.cell);
  // --hard-stop-usd selects the one-time Hydrogen A/B exception. Its scope check
  // refuses every other cell before any plan, file, credential or provider.
  const exceptionScope = arguments_.hardStopUsd === null
    ? null
    : ciException.fixedTraceCiGoogleExceptionScope({ cellId: cell.id, hardStopUsd: arguments_.hardStopUsd });
  const sources = fullSuite.fixedTraceDirectFullSuiteSourceBundle([
    'server/src/addie/eval/fixed-trace-direct-full-suite.ts', 'server/src/addie/eval/fixed-trace-runner.ts',
    'server/src/addie/eval/fixed-trace-suite.ts', 'server/src/addie/eval/fixed-trace-tool-loop.ts',
    'server/src/addie/eval/fixed-trace-budget.ts', 'server/src/addie/eval/fixed-trace-tools.ts', 'server/src/addie/eval/fixed-trace-direct-full-suite-judge.ts',
    'server/src/addie/eval/fixed-trace-direct-full-suite-ci-exception.ts',
    'server/src/addie/eval/dated-pricing-cohort.ts',
    'server/src/addie/model-providers/openai-responses-provider.ts',
    'server/src/addie/model-providers/google-generate-content-provider.ts',
    'server/tests/manual/fixed-trace-direct-full-suite-eval.ts',
  ]);
  const promptConfigVersion = createHash('sha256').update(readFileSync('server/src/addie/prompts.ts'))
    .update(readFileSync('server/src/addie/rules/index.ts')).digest('hex');
  const plan = fullSuite.fixedTraceDirectFullSuitePlan({
    cellId: cell.id, sourceFiles: sources.files, sourceBundleSha256: sources.sha256,
    promptConfigVersion, softMaxUsd: arguments_.softMaxUsd,
    ...(exceptionScope !== null && { ciGoogleException: exceptionScope }),
  });
  if (exceptionScope === null) {
    fullSuite.assertFixedTraceDirectFullSuiteCostCeiling(cell.id, arguments_.softMaxUsd);
  } else {
    const exceptionPlan = fullSuite.fixedTraceDirectFullSuiteCiExceptionPlan(exceptionScope);
    if (arguments_.softMaxUsd < exceptionPlan.requiredSoftMaxUsd) {
      throw new RangeError(`Fixed trace Hydrogen A/B exception soft budget is below the hard stop plus the judge ceiling (${exceptionPlan.requiredSoftMaxUsd})`);
    }
  }
  if (arguments_.validateOnly) {
    io.log(JSON.stringify({ validateOnly: true, providerCalls: 0, outputWritten: false, selectorConsumed: false, plan }));
    return 'validated';
  }
  // The operator's approval is checked before any filesystem identity,
  // credential, or provider is touched.
  const grant = exceptionScope === null
    ? null
    : ciException.admitFixedTraceCiGoogleException({ environment: process.env, cellId: cell.id, hardStopUsd: exceptionScope.hardStopUsd });
  if (existsSync(arguments_.selector) || existsSync(arguments_.output) || existsSync(`${arguments_.output}.sha256`)) {
    throw new Error('Selector or output already exists; this configuration is one-shot');
  }
  if (execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()) throw new Error('Git source drift: execute only from an exact clean reviewed head');
  // Resolved through git rather than by reading .git/HEAD, which is a file
  // (not a directory) in a linked worktree.
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(fullSuite.fixedTraceDirectFullSuiteGitCommit())) throw new Error('Git source identity is unavailable');
  const budget = new budgetModule.FixedTraceBudget(
    arguments_.softMaxUsd,
    grant === null ? {} : { providerHardStop: { provider: grant.provider, maxUsd: grant.hardStopUsd } },
  );
  const judgeModule = await import('../../src/addie/eval/fixed-trace-direct-full-suite-judge.js');
  async function providerFor(id: 'anthropic' | 'google' | 'openai', directFullSuite = false) {
    if (id === 'anthropic') {
      const apiKey = fullSuite.fixedTraceDirectFullSuiteAnthropicApiKey(process.env);
      if (!apiKey) throw new Error('ADDIE_ANTHROPIC_API_KEY or ANTHROPIC_API_KEY is required for candidate or judge');
      const { AnthropicModelProvider } = await import('../../src/addie/model-providers/anthropic-provider.js');
      return new AnthropicModelProvider(apiKey, undefined, { transportMaxRetries: 0 });
    }
    if (id === 'google') {
      if (directFullSuite && grant === null) {
        throw new Error('Direct full-suite Google dispatch is sealed to the matched-v4 authority');
      }
      if (!process.env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is required for candidate or judge');
      const { GoogleGenerateContentProvider } = await import('../../src/addie/model-providers/google-generate-content-provider.js');
      // A judge is admitted only in the eval-judge scope: the judge model, a
      // structured verdict and no tools. It can never generate a candidate.
      return directFullSuite
        ? GoogleGenerateContentProvider.forCiDirectFullSuiteException(process.env.GEMINI_API_KEY, grant!.exceptionId)
        : GoogleGenerateContentProvider.forEvalJudge(process.env.GEMINI_API_KEY);
    }
    if (!process.env.OPENAI_API_KEY) throw new Error('OPENAI_API_KEY is required for candidate or judge');
    if (directFullSuite) throw new Error('Direct full-suite provider dispatch is sealed to the matched-v4 authority');
    const { OpenAIResponsesProvider } = await import('../../src/addie/model-providers/openai-responses-provider.js');
    return new OpenAIResponsesProvider(process.env.OPENAI_API_KEY);
  }
  function budgetedProvider(provider: Awaited<ReturnType<typeof providerFor>>, model: string) {
    const pricing = pricingModule.datedPricingProfileForFixedTraceAt(provider.id, model);
    if (!pricing) throw new Error('Current reviewed pricing is unavailable for selected provider identity');
    // The real provider entry point is part of the explicit paid direct
    // full-suite boundary, so it must use the same narrow dated-receipt policy
    // as the evaluator. The generic policy intentionally remains exact.
    return new budgetModule.BudgetedFixedTraceProvider(
      provider,
      budget,
      pricing,
      budgetModule.fixedTraceDirectFullSuiteResponsePricingPolicy(provider.id, model, pricing),
    );
  }
  const rawCandidate = await providerFor(cell.provider, true);
  const rawJudges = Object.fromEntries(await Promise.all(cell.judgeProviders.map(async (id) => [id, await providerFor(id)]))) as Record<'anthropic' | 'google' | 'openai', Awaited<ReturnType<typeof providerFor>>>;
  const candidateProvider = budgetedProvider(rawCandidate, cell.model);
  const judgeProviders = Object.fromEntries(cell.judgeProviders.map((id) => [id, budgetedProvider(rawJudges[id]!, judgeModule.FIXED_TRACE_DIRECT_FULL_SUITE_JUDGE_MODELS[id])]));
  const candidateConfig = fullSuite.fixedTraceDirectFullSuiteConfig({
    runId: `direct-full-suite-${cell.id}-${Date.now()}`, sourceBundleSha256: sources.sha256,
    gitCommit: fullSuite.fixedTraceDirectFullSuiteGitCommit(), provider: candidateProvider, cellId: cell.id, promptConfigVersion,
  });
  runner.preflightFixedTraceRunnerConfig(candidateConfig);
  // This is the actual all-call escrow (or, under the Hydrogen A/B exception, the
  // per-call hard-stop ledger), not merely the numeric preflight. It must
  // happen before either durable one-shot identity is consumed.
  const admission = fullSuite.admitFixedTraceDirectFullSuiteComparison({
    candidate: candidateConfig, judgeProviders, budget,
    ...(grant !== null && { ciGoogleException: grant }),
  });
  const progress: import('../../src/addie/eval/fixed-trace-direct-full-suite.js').FixedTraceDirectFullSuiteProgress = { observations: [], judgments: [] };
  let output: ReturnType<typeof fullSuite.reserveFixedTraceDirectFullSuiteOutput> | null = null;
  try {
    fullSuite.consumeFixedTraceDirectFullSuiteSelector(arguments_.selector, { cellId: cell.id, sourceBundleSha256: sources.sha256, promptConfigVersion });
    output = fullSuite.reserveFixedTraceDirectFullSuiteOutput(arguments_.output);
    const result = await fullSuite.runFixedTraceDirectFullSuiteComparisonArtifact({ candidate: candidateConfig, judgeProviders, budget, admission, progress });
    const { evaluateFixedTraceRollout } = await import('../../src/addie/eval/fixed-trace-rollout.js');
    const artifact = { artifactVersion: 'addie-fixed-trace-direct-full-suite-v1', plan, budget: budget.snapshot(), result, rollout: evaluateFixedTraceRollout(result.summary, result.judgeSummary, budget.snapshot()) };
    const artifactSha256 = output.finalize(artifact);
    io.log(JSON.stringify({
      output: arguments_.output, artifactSha256, comparisonComplete: result.summary.complete,
      ...(budget.snapshot().hardStop !== undefined && { hardStop: budget.snapshot().hardStop }),
      plan,
    }));
  } catch (error) {
    if (output === null) {
      admission.release();
      throw error;
    }
    const artifactSha256 = output.finalize({
      artifactVersion: 'addie-fixed-trace-direct-full-suite-v1', plan, budget: budget.snapshot(),
      failure: error instanceof Error ? error.message : String(error),
      // Everything observed and judged before the failure, so a partial run is
      // still evidence rather than only a message.
      partial: { observations: progress.observations, judgments: progress.judgments },
    });
    throw new Error(`Fixed trace direct full-suite comparison failed; preserved artifact ${arguments_.output} (${artifactSha256})`, { cause: error });
  }
  return 'executed';
}

// Run only when invoked as a script so tests can import main(). Compare real
// paths: Node resolves symlinks for the main module's URL but not for argv[1].
function invokedDirectly(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedDirectly() && await main(process.argv.slice(2)) === 'validated') process.exit(0);
