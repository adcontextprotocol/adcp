import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  FIXED_TRACE_CI_GOOGLE_EXCEPTION,
  FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV,
} from '../../../src/addie/eval/fixed-trace-direct-full-suite-ci-exception.js';
// @ts-expect-error -- plain ESM script without type declarations
import { renderSummary } from '../../../../scripts/addie-eval-hydrogen-ab-summary.mjs';

const root = process.cwd();
const WORKFLOW_PATH = '.github/workflows/addie-eval-hydrogen-ab.yml';
const source = readFileSync(resolve(root, WORKFLOW_PATH), 'utf8');
const workflow = parse(source) as {
  on: Record<string, { inputs: Record<string, { type: string; options: string[] }> }>;
  permissions: Record<string, string>;
  concurrency: { group: string; 'cancel-in-progress': boolean };
  jobs: Record<string, { if: string; environment?: string; steps: Array<{ name?: string; uses?: string; run?: string; env?: Record<string, string> }> }>;
};
const steps = workflow.jobs.eval!.steps;
const evalStep = steps.find((step) => step.name?.startsWith('Run the A/B'))!;

describe('Hydrogen A/B workflow', () => {
  it('is the exact workflow the gate admits, dispatched by hand from main only', () => {
    expect(FIXED_TRACE_CI_GOOGLE_EXCEPTION.workflowRef).toBe(`adcontextprotocol/adcp/${WORKFLOW_PATH}@refs/heads/main`);
    expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch']);
    expect(workflow.on.workflow_dispatch!.inputs.cell).toMatchObject({
      type: 'choice', options: ['both', ...FIXED_TRACE_CI_GOOGLE_EXCEPTION.cells],
    });
    expect(workflow.jobs.eval!.if).toContain("github.ref == 'refs/heads/main'");
    // Every dispatch waits for a required reviewer on this environment.
    expect(workflow.jobs.eval!.environment).toBe('addie-paid-eval');
    expect(workflow.permissions).toEqual({ contents: 'read' });
    expect(workflow.concurrency).toEqual({ group: 'addie-eval-hydrogen-ab', 'cancel-in-progress': false });
  });

  it('sets the approval itself and exposes provider secrets only to the eval step', () => {
    expect(evalStep.env![FIXED_TRACE_CI_GOOGLE_EXCEPTION_ENV]).toBe(FIXED_TRACE_CI_GOOGLE_EXCEPTION.id);
    expect(evalStep.env).toMatchObject({
      GEMINI_API_KEY: '${{ secrets.GEMINI_API_KEY }}',
      ANTHROPIC_API_KEY: '${{ secrets.ANTHROPIC_API_KEY }}',
      OPENAI_API_KEY: '${{ secrets.OPENAI_API_KEY }}',
    });
    for (const step of steps.filter((candidate) => candidate !== evalStep)) {
      for (const value of Object.values(step.env ?? {})) {
        // The preflight sees only whether each secret is non-empty.
        if (value.includes('secrets.')) expect(value).toMatch(/^\$\{\{ secrets\.[A-Z_]+ != '' \}\}$/);
      }
      expect(JSON.stringify(step.run ?? '')).not.toContain('secrets.');
    }
    expect(evalStep.run).toContain('--execute');
    expect(evalStep.run).toContain('--hard-stop-usd=25 --soft-max-usd=31');
  });

  it('pins every action to a full commit SHA', () => {
    const uses = steps.flatMap((step) => (step.uses ? [step.uses] : []));
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  });
});

describe('Hydrogen A/B step summary', () => {
  it('renders headline metrics from aggregates only', () => {
    const complete = {
      plan: { cell: 'generation:google:gemini-4-hydrogen:low' },
      budget: { accountedSpendUsd: 7.5, hardStop: { accountedSpendUsd: 6, maxUsd: 25, reached: false, reason: null, dispatchedCalls: 61, rejectedCalls: 0 } },
      result: {
        summary: { complete: true, observed: 32, expected: 32, terminalStatusCounts: { not_dispatched_budget: 0 }, deterministicPassRate: 0.9, answerPassRate: 0.8, toolSelectionPassRate: 0.95, latencyP95Ms: 12_345 },
        judgeSummary: { consensusPassRate: 0.75, disagreementRate: 0.125, judgmentCoverageRate: 1, latencyP95Ms: 2_100 },
        refusals: { refusals: 1, unexpectedRefusals: 1, flaggedRefusals: 1 },
        observations: [{ output: 'model output must not be printed' }],
      },
    };
    const failed = {
      plan: { cell: 'generation:google:gemini-3.8-flash:low' },
      budget: { accountedSpendUsd: 0.2, hardStop: { accountedSpendUsd: 25, maxUsd: 25, reached: true, reason: 'next_call_reservation_exceeds_stop', dispatchedCalls: 3, rejectedCalls: 27 } },
      failure: 'Fixed trace something | broke\nhere',
      partial: { observations: [{}, {}], judgments: [{}] },
    };
    const markdown = renderSummary([
      { path: 'a.json', artifact: complete },
      { path: 'b.json', artifact: failed },
      { path: 'missing.json', artifact: undefined },
    ]);
    expect(markdown).toContain('| Judge agreement | 87.5% | n/a | n/a |');
    expect(markdown).toContain('| Answer pass rate | 80.0% |');
    expect(markdown).toContain('| Candidate p95 latency | 12345 ms |');
    expect(markdown).toContain('| Gemini cost | $6.0000 |');
    expect(markdown).toContain('| Judge cost (Anthropic + OpenAI) | $1.5000 |');
    expect(markdown).toContain('| Refusals | 1 (1 unexpected, 1 flagged) |');
    expect(markdown).toContain('REACHED (next_call_reservation_exceeds_stop)');
    expect(markdown).toContain('FAILED: Fixed trace something   broke here');
    expect(markdown).toContain('2 observations, 1 judgments (partial)');
    expect(markdown).toContain('missing artifact');
    expect(markdown).not.toContain('model output must not be printed');
  });
});
