#!/usr/bin/env node
/**
 * Render the Hydrogen A/B step summary from direct full-suite artifacts
 * (`addie-fixed-trace-direct-full-suite-v1`). It reads only aggregate fields:
 * no model output, prompt, finding or provider request is printed.
 *
 * Usage: node scripts/addie-eval-hydrogen-ab-summary.mjs <artifact.json>...
 * A missing or unreadable artifact is reported as such, not skipped.
 */
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const percent = (value) => (typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : 'n/a');
const usd = (value) => (typeof value === 'number' && Number.isFinite(value) ? `$${value.toFixed(4)}` : 'n/a');
const ms = (value) => (typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)} ms` : 'n/a');
const text = (value) => (value === null || value === undefined ? 'n/a' : String(value).replace(/[|\r\n]+/g, ' ').slice(0, 160));

/** One column of headline metrics for one artifact (or its absence). */
export function summarizeArtifact(path, artifact) {
  if (artifact === undefined) return { cell: text(path), status: 'missing artifact' };
  const plan = artifact.plan ?? {};
  const budget = artifact.budget ?? {};
  const hardStop = budget.hardStop;
  const result = artifact.result;
  const geminiUsd = hardStop?.accountedSpendUsd;
  const totalUsd = budget.accountedSpendUsd;
  const common = {
    cell: text(plan.cell ?? path),
    geminiCost: usd(geminiUsd),
    judgeCost: usd(typeof totalUsd === 'number' && typeof geminiUsd === 'number' ? totalUsd - geminiUsd : undefined),
    totalCost: usd(totalUsd),
    hardStop: hardStop === undefined
      ? 'n/a'
      : `${hardStop.reached ? `REACHED (${text(hardStop.reason)})` : 'not reached'}; ${usd(hardStop.accountedSpendUsd)} of ${usd(hardStop.maxUsd)}, ${hardStop.dispatchedCalls} calls, ${hardStop.rejectedCalls} refused`,
  };
  if (!result) {
    const partial = artifact.partial ?? {};
    return {
      ...common,
      status: `FAILED: ${text(artifact.failure)}`,
      observed: `${partial.observations?.length ?? 0} observations, ${partial.judgments?.length ?? 0} judgments (partial)`,
    };
  }
  const summary = result.summary ?? {};
  const judges = result.judgeSummary ?? {};
  const refusals = result.refusals ?? {};
  return {
    ...common,
    status: summary.complete ? 'complete' : 'incomplete',
    observed: `${summary.observed ?? 'n/a'} / ${summary.expected ?? 'n/a'} traces; ${summary.terminalStatusCounts?.not_dispatched_budget ?? 0} not dispatched (budget)`,
    deterministicPassRate: percent(summary.deterministicPassRate),
    answerPassRate: percent(summary.answerPassRate),
    toolSelectionPassRate: percent(summary.toolSelectionPassRate),
    judgeConsensusPassRate: percent(judges.consensusPassRate),
    judgeAgreement: percent(typeof judges.disagreementRate === 'number' ? 1 - judges.disagreementRate : undefined),
    judgeCoverage: percent(judges.judgmentCoverageRate),
    candidateLatencyP95: ms(summary.latencyP95Ms),
    judgeLatencyP95: ms(judges.latencyP95Ms),
    refusals: `${refusals.refusals ?? 'n/a'} (${refusals.unexpectedRefusals ?? 'n/a'} unexpected, ${refusals.flaggedRefusals ?? 'n/a'} flagged)`,
  };
}

const ROWS = [
  ['status', 'Status'],
  ['observed', 'Observed'],
  ['deterministicPassRate', 'Deterministic pass rate'],
  ['answerPassRate', 'Answer pass rate'],
  ['toolSelectionPassRate', 'Tool-selection pass rate'],
  ['judgeConsensusPassRate', 'Judge consensus pass rate'],
  ['judgeAgreement', 'Judge agreement'],
  ['judgeCoverage', 'Judge coverage'],
  ['candidateLatencyP95', 'Candidate p95 latency'],
  ['judgeLatencyP95', 'Judge p95 latency'],
  ['refusals', 'Refusals'],
  ['geminiCost', 'Gemini cost'],
  ['judgeCost', 'Judge cost (Anthropic + OpenAI)'],
  ['totalCost', 'Total cost'],
  ['hardStop', 'Gemini hard stop'],
];

export function renderSummary(entries) {
  const columns = entries.map(({ path, artifact }) => summarizeArtifact(path, artifact));
  const lines = [
    '## Addie Hydrogen A/B (addie-fixed-traces-v32)',
    '',
    `| Metric | ${columns.map((column) => `\`${column.cell}\``).join(' | ')} |`,
    `| --- | ${columns.map(() => '---').join(' | ')} |`,
    ...ROWS.map(([key, label]) => `| ${label} | ${columns.map((column) => column[key] ?? 'n/a').join(' | ')} |`),
    '',
    'Costs are the evaluator\'s dated-price estimates, not provider invoices.',
  ];
  return `${lines.join('\n')}\n`;
}

function readArtifact(path) {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return { failure: 'artifact is not valid JSON' };
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const paths = process.argv.slice(2);
  if (paths.length === 0) {
    console.error('Usage: addie-eval-hydrogen-ab-summary.mjs <artifact.json>...');
    process.exit(2);
  }
  process.stdout.write(renderSummary(paths.map((path) => ({ path, artifact: readArtifact(path) }))));
}
