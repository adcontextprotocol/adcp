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

const JUDGE_PROVIDERS = new Set(['anthropic', 'google', 'openai']);
const MALFORMED_REASON = /^[a-z_]{1,32}(?::[a-z_]{1,32})?$/;

/**
 * Per-judge malformed verdicts with their content-free causes, e.g.
 * `anthropic 2/32 (not_json 2) ALERT`. Anything that is not a known provider
 * or a short reason code is left out.
 */
export function judgeMalformedCell(judgeSummary) {
  const entries = Array.isArray(judgeSummary?.malformedByJudge) ? judgeSummary.malformedByJudge : null;
  if (entries === null) return 'n/a';
  const parts = entries.filter((entry) => JUDGE_PROVIDERS.has(entry?.judgeProvider)
    && Number.isSafeInteger(entry.malformed) && Number.isSafeInteger(entry.judgments)).map((entry) => {
    const reasons = Object.entries(entry.malformedReasons ?? {})
      .filter(([reason, count]) => MALFORMED_REASON.test(reason) && Number.isSafeInteger(count))
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([reason, count]) => `${reason} ${count}`);
    return `${entry.judgeProvider} ${entry.malformed}/${entry.judgments}${reasons.length > 0 ? ` (${reasons.join(', ')})` : ''}${entry.malformedAlert === true ? ' ALERT' : ''}`;
  });
  return parts.length > 0 ? parts.join('; ') : 'n/a';
}

/** One column of headline metrics for one artifact (or its absence). */
export function summarizeArtifact(path, artifact) {
  if (artifact === undefined) return { cell: text(path), status: 'missing artifact' };
  const plan = artifact.plan ?? {};
  const budget = artifact.budget ?? {};
  const hardStop = budget.hardStop;
  const result = artifact.result;
  // The hard stop is on the candidate's provider and judges are never that
  // provider, so its spend is the candidate's and the rest is the judges'.
  const candidateUsd = hardStop?.accountedSpendUsd;
  const totalUsd = budget.accountedSpendUsd;
  const provider = ['anthropic', 'google', 'openai'].includes(hardStop?.provider) ? `${hardStop.provider}: ` : '';
  const common = {
    cell: text(plan.cell ?? path),
    candidateCost: usd(candidateUsd),
    judgeCost: usd(typeof totalUsd === 'number' && typeof candidateUsd === 'number' ? totalUsd - candidateUsd : undefined),
    totalCost: usd(totalUsd),
    hardStop: hardStop === undefined
      ? 'n/a'
      : `${provider}${hardStop.reached ? `REACHED (${text(hardStop.reason)})` : 'not reached'}; ${usd(hardStop.accountedSpendUsd)} of ${usd(hardStop.maxUsd)}, ${hardStop.dispatchedCalls} calls, ${hardStop.rejectedCalls} refused`,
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
    judgeMalformed: judgeMalformedCell(judges),
    judgePromptVersion: typeof judges.promptConfigVersion === 'string' && /^[a-z0-9-]{1,64}$/.test(judges.promptConfigVersion) ? judges.promptConfigVersion : 'n/a',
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
  ['judgeMalformed', 'Judge malformed verdicts'],
  ['judgePromptVersion', 'Judge prompt version'],
  ['candidateLatencyP95', 'Candidate p95 latency'],
  ['judgeLatencyP95', 'Judge p95 latency'],
  ['refusals', 'Refusals'],
  ['candidateCost', 'Candidate cost'],
  ['judgeCost', 'Judge cost'],
  ['totalCost', 'Total cost'],
  ['hardStop', 'Candidate provider hard stop'],
];

const PROVIDER_CODE = /^[A-Z0-9_]{1,64}$/;
const PROVIDER_FIELD = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[0-9]{1,6}\])*(?:\.[A-Za-z_][A-Za-z0-9_]*(?:\[[0-9]{1,6}\])*)*$/;
const code = (value) => (typeof value === 'string' && PROVIDER_CODE.test(value) ? value : null);

/**
 * Provider transport failures, grouped by HTTP status and Google's validated
 * status, reason and rejected field paths. Artifact values are re-validated
 * here; anything that is not a short code or field path is left out.
 */
export function transportErrorLines(artifact) {
  const observations = artifact?.result?.observations ?? artifact?.partial?.observations ?? [];
  const counts = new Map();
  for (const observation of Array.isArray(observations) ? observations : []) {
    const diagnostic = observation?.failureDiagnostic;
    if (diagnostic?.kind !== 'provider_transport_error') continue;
    const httpStatus = Number.isInteger(diagnostic.httpStatus) && diagnostic.httpStatus >= 100 && diagnostic.httpStatus <= 599
      ? `HTTP ${diagnostic.httpStatus}`
      : 'HTTP status unavailable';
    const fields = Array.isArray(diagnostic.providerErrorFields)
      ? diagnostic.providerErrorFields.filter((field) => typeof field === 'string' && field.length <= 128 && PROVIDER_FIELD.test(field)).slice(0, 5)
      : [];
    const key = [
      httpStatus,
      code(diagnostic.providerErrorStatus) ?? 'status unavailable',
      code(diagnostic.providerErrorReason) ?? 'reason unavailable',
      ...(fields.length > 0 ? [`fields ${fields.join(', ')}`] : []),
    ].join(' / ');
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].sort(([left], [right]) => left.localeCompare(right)).map(([key, count]) => `${count} × ${key}`);
}

export function renderSummary(entries) {
  const columns = entries.map(({ path, artifact }) => summarizeArtifact(path, artifact));
  const transport = entries.flatMap(({ path, artifact }, index) => transportErrorLines(artifact)
    .map((line) => `- \`${columns[index]?.cell ?? text(path)}\`: ${line}`));
  const lines = [
    '## Addie fixed-trace A/B (addie-fixed-traces-v32)',
    '',
    `| Metric | ${columns.map((column) => `\`${column.cell}\``).join(' | ')} |`,
    `| --- | ${columns.map(() => '---').join(' | ')} |`,
    ...ROWS.map(([key, label]) => `| ${label} | ${columns.map((column) => column[key] ?? 'n/a').join(' | ')} |`),
    '',
    ...(transport.length > 0 ? ['### Provider transport errors', '', ...transport, ''] : []),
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
