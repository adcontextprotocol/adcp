#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const os = require('os');
const { spawnSync } = require('child_process');
const YAML = require('yaml');

const repoRoot = path.join(__dirname, '..');
const changesetsActionSha = 'ae32849d5ba541f9ae29e40e22a623bc13562f51';
const changesetsActionFixtureDir = path.join(
  repoRoot,
  'tests/fixtures/changesets-action-v2.1.2'
);
const workflowPath = path.join(repoRoot, '.github/workflows/release.yml');
const workflow = fs.readFileSync(workflowPath, 'utf8');
const releaseDocsWorkflow = fs.readFileSync(
  path.join(repoRoot, '.github/workflows/release-docs.yml'),
  'utf8'
);
const releaseDocsWorkflowConfig = YAML.parse(releaseDocsWorkflow);
const schemaPrWorkflowConfig = YAML.parse(fs.readFileSync(
  path.join(repoRoot, '.github/workflows/validate-schema-bundle.yml'),
  'utf8'
));
const trainingAgentWorkflowConfig = YAML.parse(fs.readFileSync(
  path.join(repoRoot, '.github/workflows/training-agent-storyboards.yml'),
  'utf8'
));
const workflowConfig = YAML.parse(workflow);
const eolReleaseBranches = ['2.5-maintenance', '2.6.x'];
const activeWorkflowPaths = [
  'apps-web-check.yml',
  'broken-links.yml',
  'build-check.yml',
  'changeset-check.yml',
  'check-testable-snippets.yml',
  'release.yml',
];
const forwardMergeWorkflows = ['3.0', '3.1', '3.2', '3.3'].map((line) => ({
  line,
  source: fs.readFileSync(
    path.join(repoRoot, `.github/workflows/forward-merge-${line}.yml`),
    'utf8'
  ),
}));

function extractStep(name) {
  const start = workflow.indexOf(`- name: ${name}`);
  assert.notStrictEqual(start, -1, `Could not find step: ${name}`);
  const next = workflow.indexOf('\n      - name:', start + 1);
  return next === -1 ? workflow.slice(start) : workflow.slice(start, next);
}

const releaseRelevance = extractStep('Detect release-relevant push');
const releaseTarget = extractStep('Resolve release target');
const artifactDetection = extractStep('Detect committed release artifacts');
const approvalGate = extractStep('Require human approval for committed release artifacts');
const changesetsStep = extractStep('Create Release Pull Request or Tag Release');
const uploadStep = extractStep('Upload protocol tarball to GitHub Release');
const changesetsStepConfig = workflowConfig.jobs.release.steps.find(
  step => step.name === 'Create Release Pull Request or Tag Release'
);
const verificationJob = workflowConfig.jobs['verify-release'];
const releaseJob = workflowConfig.jobs.release;
const changesetsActionContractSource = fs.readFileSync(
  path.join(changesetsActionFixtureDir, 'action.yml'),
  'utf8'
);
const changesetsActionImplementation = fs.readFileSync(
  path.join(changesetsActionFixtureDir, 'src-index.ts'),
  'utf8'
);
const changesetsActionContract = YAML.parse(changesetsActionContractSource);

assert(
  releaseRelevance.includes(
    '[.]github/workflows/(release|training-agent-storyboards|validate-schema-bundle)[.]yml$'
  ),
  'Candidate bundle validation workflow changes must trigger release PR regeneration.'
);

assert.deepStrictEqual(
  schemaPrWorkflowConfig.on.pull_request.paths,
  ['static/schemas/source/**', 'scripts/probe-generated-sdk-creative-assets.cjs', '.github/workflows/validate-schema-bundle.yml'],
  'Schema PR bundle validation must cover canonical sources and edits to its SDK semantic gate.'
);

const typescriptCandidateStep = schemaPrWorkflowConfig.jobs['typescript-sdk'].steps.find(
  step => step.name === 'Generate and build from the PR bundle'
).run;
const candidatePinIndex = typescriptCandidateStep.indexOf('> sdk/ADCP_VERSION');
const candidateSyncIndex = typescriptCandidateStep.indexOf('npm --prefix sdk run sync-version -- --force');
const candidateSchemaSyncIndex = typescriptCandidateStep.indexOf('npm --prefix sdk run sync-schemas');
assert(
  candidatePinIndex !== -1 && candidatePinIndex < candidateSyncIndex && candidateSyncIndex < candidateSchemaSyncIndex,
  'TypeScript candidate validation must sync package AdCP metadata after pinning ADCP_VERSION and before schema generation.'
);
assert(
  !typescriptCandidateStep.includes('sync-version -- --auto-update'),
  'Candidate validation must not bump the TypeScript SDK package release number.'
);
// The SDK's own sync-version generator owns candidate compatibility: since
// adcp-client 56d45712c it keeps 3.2.x GA as stable peers and adds only exact
// 3.3 preview aliases. Candidate validation must not rewrite it.
assert(
  !typescriptCandidateStep.includes('NODE_CANDIDATE_VERSION') &&
    !typescriptCandidateStep.includes('sdk/scripts/sync-version.ts'),
  'Candidate validation must use the SDK compatibility generator unmodified.'
);
const typescriptProtocolCheckout = schemaPrWorkflowConfig.jobs['typescript-sdk'].steps.find(
  step => step.uses?.startsWith('actions/checkout@') && step.with?.path === 'protocol'
);
assert.strictEqual(
  typescriptProtocolCheckout?.with?.ref,
  '${{ github.event.pull_request.head.sha }}',
  'Generated SDK probes must come from the exact protocol PR head.'
);
assert.strictEqual(typescriptProtocolCheckout.with['persist-credentials'], false);
assert.strictEqual(typescriptProtocolCheckout.with['sparse-checkout-cone-mode'], false,
  'Exact probe file patterns require non-cone sparse checkout.');
assert(
  typescriptProtocolCheckout.with['sparse-checkout'].includes('scripts/probe-generated-sdk-creative-assets.cjs') &&
    typescriptProtocolCheckout.with['sparse-checkout'].includes('static/schemas/source/core/assets'),
  'The candidate SDK job must check out the probe and source asset feature declarations.'
);
const candidateProbeIndex = typescriptCandidateStep.indexOf('node protocol/scripts/probe-generated-sdk-creative-assets.cjs');
assert(
  candidateProbeIndex > typescriptCandidateStep.indexOf('npm --prefix sdk run build:lib') &&
    typescriptCandidateStep.includes('--source-root protocol/static/schemas/source --sdk-root sdk'),
  'Creative asset semantics must be probed through the built SDK against this PR source.'
);

const pythonCandidateStep = schemaPrWorkflowConfig.jobs['python-sdk'].steps.find(
  step => step.name === 'Generate and test from the PR bundle'
).run;
const pythonCandidatePinIndex = pythonCandidateStep.indexOf('> sdk/src/adcp/ADCP_VERSION');
const pythonCandidateManifestIndex = pythonCandidateStep.indexOf('SDK_VERSION="${sdk_version}"');
const pythonCandidateRegenIndex = pythonCandidateStep.indexOf('make -C sdk regenerate-schemas');
assert(
  pythonCandidatePinIndex !== -1 &&
    pythonCandidatePinIndex < pythonCandidateManifestIndex &&
    pythonCandidateManifestIndex < pythonCandidateRegenIndex,
  'Python candidate validation must align its disposable package-data allowlist after pinning ADCP_VERSION and before schema generation.'
);
assert(
  pythonCandidateStep.includes('from adcp.validation.version import resolve_bundle_key') &&
    pythonCandidateStep.includes('"sdk/pyproject.toml": [') &&
    pythonCandidateStep.includes(`f'"_schemas/{new_key}/**/*.json"'`) &&
    pythonCandidateStep.includes('"sdk/MANIFEST.in": [') &&
    pythonCandidateStep.includes('f"recursive-include src/adcp/_schemas/{new_key} *.json"') &&
    pythonCandidateStep.includes('f"recursive-include schemas/cache/{new_key} *.json"'),
  'Python candidate validation must key the wheel and both sdist schema allowlist syntaxes with the SDK bundle key.'
);
const pythonPackageBridge = pythonCandidateStep.match(
  /SDK_VERSION="\$\{sdk_version\}" BUNDLE_VERSION="\$\{bundle_version\}" python - <<'PY'\n([\s\S]*?)\nPY/
)?.[1];
assert(pythonPackageBridge, 'Python candidate package-data bridge must remain executable.');
const packageBridgeTemp = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-sdk-candidate-'));
try {
  const sdkDir = path.join(packageBridgeTemp, 'sdk');
  fs.mkdirSync(sdkDir);
  const importStub = `import sys, types
module = types.ModuleType("adcp.validation.version")
module.resolve_bundle_key = lambda value: value if "-" in value else ".".join(value.split(".")[:2])
sys.modules["adcp.validation.version"] = module
`;
  for (const manifest of [
    'prune src/adcp/_schemas\nrecursive-include schemas/cache/3.2 *.json\n',
    'recursive-include src/adcp/_schemas/3.2 *.json\nrecursive-include schemas/cache/3.2 *.json\n',
  ]) {
    fs.writeFileSync(path.join(sdkDir, 'pyproject.toml'), 'adcp = ["_schemas/3.2/**/*.json"]\n');
    fs.writeFileSync(path.join(sdkDir, 'MANIFEST.in'), manifest);
    const result = spawnSync('python3', ['-c', importStub + pythonPackageBridge], {
      cwd: packageBridgeTemp,
      env: { ...process.env, SDK_VERSION: '3.2.5', BUNDLE_VERSION: '3.3.0-beta.0' },
      encoding: 'utf8',
    });
    assert.strictEqual(result.status, 0, result.stderr);
    const updated = fs.readFileSync(path.join(sdkDir, 'MANIFEST.in'), 'utf8');
    assert(updated.includes('recursive-include schemas/cache/3.3.0-beta.0 *.json'));
    assert.strictEqual(updated.includes('recursive-include src/adcp/_schemas/3.3.0-beta.0 *.json'),
      !manifest.startsWith('prune'), 'A pruned generated copy must stay excluded from sdists.');
    assert(fs.readFileSync(path.join(sdkDir, 'pyproject.toml'), 'utf8').includes('"_schemas/3.3.0-beta.0/**/*.json"'));
  }
  for (const manifest of ['prune src/adcp/_schemas\n', 'recursive-include schemas/cache/3.2 *.json\n']) {
    fs.writeFileSync(path.join(sdkDir, 'pyproject.toml'), 'adcp = ["_schemas/3.2/**/*.json"]\n');
    fs.writeFileSync(path.join(sdkDir, 'MANIFEST.in'), manifest);
    const result = spawnSync('python3', ['-c', importStub + pythonPackageBridge], {
      cwd: packageBridgeTemp,
      env: { ...process.env, SDK_VERSION: '3.2.5', BUNDLE_VERSION: '3.3.0-beta.0' },
      encoding: 'utf8',
    });
    assert.notStrictEqual(result.status, 0, 'Missing package-data authority must fail closed.');
    assert.match(result.stderr, /does not package the pinned SDK schema/);
  }
} finally {
  fs.rmSync(packageBridgeTemp, { recursive: true, force: true });
}

const storyboardCandidateMode = trainingAgentWorkflowConfig.jobs.storyboards.steps.find(
  step => step.name === 'Run storyboards against /${{ matrix.tenant }}'
).env.ADCP_STORYBOARD_CANDIDATE_VERSION_MODE;
assert(
  storyboardCandidateMode.includes("matrix.surface == 'current'") &&
    storyboardCandidateMode.includes("github.base_ref == 'main'") &&
    storyboardCandidateMode.includes("github.ref == 'refs/heads/main'"),
  'Only current-surface main-line PRs and pushes may enable candidate-version resolution.'
);
assert(
  !storyboardCandidateMode.includes('github.head_ref'),
  'Matrix candidate-version resolution must not depend on a release-branch head ref.'
);
const salesStoryboardCandidateMode = trainingAgentWorkflowConfig.jobs.sales_storyboard_orchestrators.env
  .ADCP_STORYBOARD_CANDIDATE_VERSION_MODE;
assert(
  salesStoryboardCandidateMode.includes("github.base_ref == 'main'") &&
    salesStoryboardCandidateMode.includes("github.ref == 'refs/heads/main'"),
  'All isolated current /sales jobs must enable candidate-version resolution for main-line PRs and pushes.'
);
assert(
  !salesStoryboardCandidateMode.includes('github.head_ref'),
  'Isolated current /sales candidate-version resolution must not depend on a release-branch head ref.'
);

assert.strictEqual(
  crypto.createHash('sha256').update(changesetsActionContractSource).digest('hex'),
  'e3277ecb13148921adcfbc29971acb12b10ece79e7de24a200ba56dff1f6a1d7',
  'Vendored action.yml must match changesets/action v2.1.2 at the pinned commit.'
);

assert.strictEqual(
  crypto.createHash('sha256').update(changesetsActionImplementation).digest('hex'),
  '4264a1dfe6d6a794dcb04aef04d18700707826071ce88b504567aa25b706b8f3',
  'Vendored src/index.ts must match changesets/action v2.1.2 at the pinned commit.'
);

for (const branch of eolReleaseBranches) {
  for (const workflowName of activeWorkflowPaths) {
    const source = fs.readFileSync(
      path.join(repoRoot, '.github/workflows', workflowName),
      'utf8'
    );
    assert(
      !source.includes(branch),
      `${workflowName} must not target end-of-life v2 branch ${branch}.`
    );
  }
}

assert(
  !releaseRelevance.includes('Release ${TAG} is missing ${asset}; running repair path.'),
  'Release workflow must not silently repair existing releases from unrelated pushes.'
);

assert.strictEqual(
  releaseJob.needs,
  'verify-release',
  'The release mutation job must wait for the long-running verification job.'
);

assert.strictEqual(
  verificationJob.outputs.relevant,
  '${{ steps.release-relevance.outputs.relevant }}',
  'The verification job must expose release relevance to the mutation job.'
);

assert.strictEqual(
  workflowConfig.on.workflow_dispatch.inputs.release_commit.required,
  true,
  'Manual release recovery must require an explicit release commit.'
);

assert.deepStrictEqual(
  workflowConfig.on.workflow_dispatch.inputs.prepare_next,
  {
    description: 'Generate the next candidate from a reviewed unpublished-release supersession marker',
    required: false,
    default: false,
    type: 'boolean',
  },
  'Prerelease supersession must require an explicit manual-dispatch mode.'
);

assert(
  releaseRelevance.includes('if [ "$RELEASE_SHA" != "$TESTED_SHA" ]') &&
    releaseRelevance.includes('node scripts/check-release-supersession.cjs verify'),
  'Supersession generation must bind the reviewed marker to the exact current release-branch head.'
);

assert.strictEqual(
  workflowConfig.jobs['verify-release'].steps.find(
    (step) => step.name === 'Detect release-relevant push'
  ).env.GH_TOKEN,
  '${{ github.token }}',
  'The read-only verification job must authenticate its GitHub Release absence check.'
);

{
  // The documented supersession dispatch (used for 3.2.0-rc.5 and
  // 3.3.0-rc.1) must name exactly the inputs this workflow declares.
  const releasing = fs.readFileSync(path.join(repoRoot, 'RELEASING.md'), 'utf8');
  const sectionStart = releasing.indexOf('### Superseding an unpublishable committed prerelease');
  assert.notStrictEqual(sectionStart, -1, 'RELEASING.md must document prerelease supersession.');
  const section = releasing.slice(sectionStart);
  const dispatch = section.match(/gh workflow run release\.yml --ref main \\\n((?:\s+-f [a-z_]+=\S+(?: \\)?\n)+)/);
  assert(dispatch, 'RELEASING.md must give the exact supersession dispatch command.');
  const documentedInputs = Object.fromEntries(
    [...dispatch[1].matchAll(/-f ([a-z_]+)=(\S+)/g)].map(([, name, value]) => [name, value])
  );
  assert.deepStrictEqual(
    documentedInputs,
    { release_commit: '"$MAIN_SHA"', prepare_next: 'true' },
    'The supersession dispatch must target the exact current main SHA in prepare_next mode.'
  );
  for (const name of Object.keys(documentedInputs)) {
    assert(
      Object.hasOwn(workflowConfig.on.workflow_dispatch.inputs, name),
      `RELEASING.md dispatches release.yml with undeclared input ${name}.`
    );
  }
}

assert(
  artifactDetection.indexOf('node scripts/check-release-supersession.cjs verify') !== -1 &&
    artifactDetection.indexOf('node scripts/check-release-supersession.cjs verify') <
      artifactDetection.indexOf('node scripts/check-release-state.cjs current') &&
    artifactDetection.indexOf('node scripts/check-release-supersession.cjs verify') <
      artifactDetection.indexOf('node scripts/check-release-state.cjs start'),
  'A supersession dispatch must re-verify the reviewed marker before the branch fence and Changesets.'
);

assert.strictEqual(
  verificationJob.outputs.target_commit,
  '${{ steps.release-target.outputs.commit }}',
  'The verification job must expose the validated release target to the mutation job.'
);

assert(
  releaseTarget.includes('^[0-9a-f]{40}$') &&
    releaseTarget.includes('git merge-base --is-ancestor "${target_commit}" "refs/remotes/origin/${GITHUB_REF_NAME}"') &&
    releaseTarget.includes('main|3.3.x|3.2.x|3.1.x|3.0.x'),
  'Manual recovery must require a full SHA already reachable from a supported release branch.'
);

assert.strictEqual(
  releaseJob.if,
  "needs.verify-release.outputs.relevant == 'true'",
  'The release mutation job must be skipped for pushes without release-relevant changes.'
);

assert.deepStrictEqual(
  verificationJob.permissions,
  { contents: 'read', actions: 'read', 'pull-requests': 'read' },
  'The verification job must not receive release mutation or signing permissions; it reads only the release PR and its storyboard run.'
);

// Strict exact-head freshness guards every step that can lead to Changesets
// generation. The start fences use `start`, which is strict unless the run
// publishes an already-committed release (and always strict for prepare_next).
const fenceModes = (source) =>
  [...source.matchAll(/check-release-state\.cjs"? ([a-z-]+)/g)].map(match => match[1]);
const stepRun = (job, name) => {
  const found = workflowConfig.jobs[job].steps.find(step => step.name === name);
  assert(found, `Missing ${job} step: ${name}`);
  return found.run;
};
for (const [job, name] of [
  ['verify-release', 'Require current release branch'],
  ['release', 'Require current release branch'],
  ['release', 'Recheck current release branch after installation'],
]) {
  assert.deepStrictEqual(fenceModes(stepRun(job, name)), ['start'], `${job}: ${name} must use the start fence.`);
  assert.strictEqual(
    workflowConfig.jobs[job].steps.find(step => step.name === name).env.PREPARE_NEXT,
    '${{ inputs.prepare_next }}',
    `${job}: ${name} must pass prepare_next so a supersession dispatch stays strict.`
  );
}
assert.deepStrictEqual(
  fenceModes(artifactDetection),
  ['recovery', 'start', 'current'],
  'Release artifact detection must fence the publication branch with start and the Changesets branch strictly.'
);
{
  // The relaxed fence is reachable only once artifacts are detected (after
  // the generation_only tripwire); the branch that falls through to
  // Changesets keeps the strict exact-head fence.
  const run = releaseJob.steps.find(step => step.id === 'release-artifacts').run;
  const detect = run.indexOf('if grep -Eq "^dist/(schemas|compliance)/${VERSION}/|^dist/protocol/${VERSION}[.]" <<< "${changed_files}"; then');
  const trip = run.indexOf('if [ "${GENERATION_ONLY:-}" = true ]; then');
  const start = run.indexOf('node scripts/check-release-state.cjs start');
  const hasTrue = run.indexOf('echo "has_release_artifacts=true"');
  const otherwise = run.indexOf('\nelse\n', detect);
  const strict = run.indexOf('node scripts/check-release-state.cjs current');
  const hasFalse = run.indexOf('echo "has_release_artifacts=false"');
  assert(
    detect >= 0 && detect < trip && trip < start && start < hasTrue && hasTrue < otherwise &&
      otherwise < strict && strict < hasFalse,
    'Artifact detection must choose start for the publication branch and current for the generation branch.'
  );
}
assert(
  workflow.includes(`printf '#!/bin/sh\\nnode "$RUNNER_TEMP/release-hooks/check.cjs" current\\n'`),
  'The Changesets pre-push hook must keep the strict exact-head fence.'
);
assert(
  fenceModes(uploadStep).length > 0 &&
    fenceModes(uploadStep).every(mode => ['publication-current', 'published', 'committed', 'approval'].includes(mode)) &&
    !fenceModes(uploadStep).includes('current'),
  'GitHub Release staging publishes the committed release and must use publication-scoped freshness.'
);
assert.match(
  stepRun('verify-release', 'Detect stranded committed release'),
  /check-release-state\.cjs pending/,
  'Stranded-release detection keeps the strict pending fence.'
);

const verifiedMergeStep = verificationJob.steps.find(
  step => step.name === 'Detect provenance-verified release merge'
);
assert(verifiedMergeStep, 'verify-release must try to prove a verified release merge.');
assert.strictEqual(verifiedMergeStep.id, 'verified-merge');
assert.strictEqual(verifiedMergeStep['continue-on-error'], true, 'Failure to prove verification must not fail the job.');
assert.match(verifiedMergeStep.if, /github\.event_name == 'push'/);
assert(
  verificationJob.steps.indexOf(verifiedMergeStep) <
    verificationJob.steps.findIndex(step => step.name === 'Install Dependencies'),
  'Release merge verification must be decided before installing dependencies.'
);
assert(
  verifiedMergeStep.run.includes('grep -Eq "^dist/(schemas|compliance)/${VERSION}/|^dist/protocol/${VERSION}[.]" <<< "$changed_files"') &&
    verifiedMergeStep.run.includes('git show --first-parent --format= --name-only --no-renames "$GITHUB_SHA"') &&
    /if node scripts\/check-release-state\.cjs verified-merge; then\n\s*echo "verified=true" >> "\$GITHUB_OUTPUT"/.test(verifiedMergeStep.run),
  'Only a Version Packages merge proven by verified-merge may set verified=true.'
);
assert.match(
  verifiedMergeStep.if,
  /github\.ref_name == 'main'/,
  'verified-merge is main-only: maintenance PR runs use a different candidate-version mode.'
);
assert.strictEqual(
  verificationJob.steps.find(step => step.name === 'Checkout Repo').with['persist-credentials'],
  false,
  'verify-release reads the public repository anonymously and must not persist a token.'
);

// verified-merge requires every job the storyboard matrix produces. Expand
// the workflow's matrix (product, exclude, include) and compare.
{
  const { storyboardJobs } = require(path.join(repoRoot, 'scripts/check-release-state.cjs'));
  const jobs = trainingAgentWorkflowConfig.jobs;
  const matrix = jobs.storyboards.strategy.matrix;
  const keys = ['surface', 'tenant'];
  let combos = matrix.surface.flatMap(surface => matrix.tenant.map(tenant => ({ surface, tenant })));
  combos = combos.filter(combo => !matrix.exclude.some(ex => keys.every(key => ex[key] === combo[key])));
  for (const extra of matrix.include) {
    if (!combos.some(combo => keys.every(key => combo[key] === extra[key])))
      combos.push({ surface: extra.surface, tenant: extra.tenant });
  }
  const orchestrators = jobs.sales_storyboard_orchestrators.strategy.matrix.orchestrator;
  const expected = [
    ...combos.map(({ surface, tenant }) =>
      jobs.storyboards.name.replace('${{ matrix.surface }}', surface).replace('${{ matrix.tenant }}', tenant)
    ),
    ...orchestrators.map(n =>
      jobs.sales_storyboard_orchestrators.name.replace('${{ matrix.orchestrator }}', String(n))
    ),
    jobs.sales_storyboards.name,
    ...jobs.inventory_storyboard_orchestrators.strategy.matrix.tenant.flatMap(tenant =>
      jobs.inventory_storyboard_orchestrators.strategy.matrix.group.map(group =>
        jobs.inventory_storyboard_orchestrators.name.replace('${{ matrix.tenant }}', tenant).replace('${{ matrix.group }}', String(group))
      )
    ),
    ...jobs.inventory_storyboards.strategy.matrix.include.map(({ tenant }) =>
      jobs.inventory_storyboards.name.replace('${{ matrix.tenant }}', tenant)
    ),
  ];
  assert.deepStrictEqual(
    Object.keys(jobs).sort(),
    ['inventory_storyboard_orchestrators', 'inventory_storyboards', 'sales_storyboard_orchestrators', 'sales_storyboards', 'storyboards'],
    'A new storyboard job must be added to check-release-state.cjs storyboardJobs.'
  );
  assert.deepStrictEqual(
    [...storyboardJobs].sort(),
    expected.sort(),
    'check-release-state.cjs storyboardJobs must equal the full training-agent-storyboards.yml matrix.'
  );
}

for (const name of ['Verify current storyboard coverage', 'Verify 3.0 storyboard compatibility']) {
  const gate = verificationJob.steps.find(step => step.name === name);
  assert(
    gate.if.includes("steps.release-relevance.outputs.relevant == 'true' && steps.verified-merge.outputs.verified != 'true'"),
    `${name} must run unless the exact approved head is provenance-verified.`
  );
  assert(
    gate.if.includes("steps.verified-merge.outputs.generation_only != 'true'"),
    `${name} must skip a generation-only push on main (it publishes nothing; the Version Packages PR is verified).`
  );
}
{
  // generation_only is set only for a main push that commits no release
  // artifacts for the package version, i.e. never for a release merge.
  const detect = verificationJob.steps.find(step => step.id === 'verified-merge');
  assert(detect.if.includes("github.event_name == 'push'") && detect.if.includes("github.ref_name == 'main'"),
    'generation_only must be limited to main pushes.');
  const notMerge = detect.run.indexOf('if ! grep -Eq "^dist/(schemas|compliance)/${VERSION}/|^dist/protocol/${VERSION}[.]"');
  const gen = detect.run.indexOf('generation_only=true');
  const verified = detect.run.indexOf('verified=true');
  assert(notMerge >= 0 && gen > notMerge && gen < verified,
    'generation_only must be emitted only inside the not-a-release-merge branch, before verified-merge runs.');
  assert(/set -euo pipefail/.test(detect.run), 'classification must run under set -e so a read failure emits nothing.');
  assert.strictEqual(verificationJob.outputs.generation_only, '${{ steps.verified-merge.outputs.generation_only }}',
    'verify-release must export generation_only for the release job tripwire.');
  const artifacts = releaseJob.steps.find(step => step.id === 'release-artifacts');
  assert.strictEqual(artifacts.env.GENERATION_ONLY, '${{ needs.verify-release.outputs.generation_only }}');
  const trip = artifacts.run.indexOf('if [ "${GENERATION_ONLY:-}" = true ]; then');
  const has = artifacts.run.indexOf('echo "has_release_artifacts=true"');
  assert(trip >= 0 && trip < has && /exit 1/.test(artifacts.run.slice(trip, has)),
    'The release job must refuse to publish a push classified generation_only that commits release artifacts.');
}

assert.strictEqual(
  releaseJob.permissions['id-token'],
  'write',
  'The post-verification release job must retain Sigstore OIDC permission.'
);

assert(
  verificationJob.steps.some(step => step.name === 'Verify current storyboard coverage') &&
    verificationJob.steps.some(step => step.name === 'Verify 3.0 storyboard compatibility'),
  'Both storyboard gates must run in the verification job before an App token is minted.'
);

assert(
  !verificationJob.steps.some(step => step.name === 'Mint AAO Release Bot installation token') &&
    releaseJob.steps[0].name === 'Mint AAO Release Bot installation token',
  'The short-lived release App token must be minted at the start of the post-verification mutation job.'
);

const releaseCheckout = releaseJob.steps.find(step => step.name === 'Checkout Repo');
assert.strictEqual(
  releaseCheckout.with.token,
  '${{ steps.app-token.outputs.token }}',
  'The release checkout must persist the App token used by Changesets git-CLI pushes.'
);
assert.strictEqual(
  releaseCheckout.with.ref,
  '${{ github.sha }}',
  'The release job must use the current tested checkout while RELEASE_SHA preserves the validated original release target.'
);

const artifactCheckout = releaseJob.steps.find(
  step => step.name === 'Refresh credentials for artifact publication'
);
const r2Publication = releaseJob.steps.find(
  step => step.name === 'Publish release artifacts to R2'
);
assert.strictEqual(
  artifactCheckout.with.token,
  '${{ github.token }}',
  'Long immutable publication must refresh the expiring App checkout credential with the job-scoped token.'
);
assert.strictEqual(
  artifactCheckout.with.ref,
  '${{ github.sha }}',
  'The credential refresh must preserve the validated release checkout.'
);
assert.strictEqual(
  r2Publication.env.GH_TOKEN,
  '${{ github.token }}',
  'R2 publication freshness reads must use the job-scoped token rather than the one-hour App token.'
);
assert(
  releaseJob.steps.indexOf(artifactCheckout) < releaseJob.steps.indexOf(r2Publication),
  'Artifact publication credentials must refresh immediately before the R2 phase.'
);

// Transient R2 errors are retried by the CLI before the per-object resume in
// the scripts (tests/cdn-artifacts.test.cjs, recover-cdn-version-trees.test.cjs).
{
  const recoverWorkflow = YAML.parse(fs.readFileSync(
    path.join(repoRoot, '.github/workflows/recover-protocol-cdn.yml'),
    'utf8'
  ));
  const recoverSteps = recoverWorkflow.jobs.recover.steps;
  const uploadSteps = [
    ['release.yml', r2Publication],
    ['recover-protocol-cdn.yml', recoverSteps.find(step => step.name === 'Upload only missing immutable R2 objects')],
    ['recover-protocol-cdn.yml', recoverSteps.find(step => step.name === 'Upload only missing immutable schema and compliance objects')],
  ];
  for (const [file, step] of uploadSteps) {
    assert(step, `${file} must keep its R2 upload step.`);
    assert.strictEqual(step.env.AWS_MAX_ATTEMPTS, '10', `${file}: ${step.name} must raise the CLI retry budget.`);
    assert.strictEqual(step.env.AWS_RETRY_MODE, 'adaptive', `${file}: ${step.name} must use adaptive retries.`);
    assert(!('R2_OBJECT_ATTEMPTS' in step.env) && !('R2_RESUME_DELAY_SECONDS' in step.env),
      `${file}: ${step.name} keeps the scripts' default resume budget.`);
  }
  // Only the write steps get the retry budget; nothing else talks to R2.
  for (const step of [...releaseJob.steps, ...recoverSteps]) {
    if (!uploadSteps.some(([, upload]) => upload === step))
      assert(!step.env || !('AWS_MAX_ATTEMPTS' in step.env), `${step.name} must not carry the R2 retry budget.`);
  }
  // The inline protocol-tuple resume retries only exit 75 (transient) and
  // keeps the conditional write and byte comparison.
  const inline = recoverSteps.find(step => step.name === 'Upload only missing immutable R2 objects').run;
  assert(inline.includes("--if-none-match '*'") && inline.includes('cmp -s "${source}" "${existing}"'));
  assert(inline.includes('if [ "$status" -ne 75 ] || [ "$attempt" -eq 3 ]; then'));
  assert(!/(^|\n)\s*(set \+e|aws [^\n]*\|\| true)/.test(inline.replace(/\n\s*set \+e\n\s*\(set -e; upload_immutable_once "\$@"\)\n\s*status=\$\?\n\s*set -e/, '')),
    'Error suppression is allowed only around the single resumable attempt.');
}

// The release freeze status (RELEASING.md "Release freeze"). Its state machine
// is tested in tests/release-freeze.test.cjs; this pins the workflow's trust
// boundary and triggers.
{
  const freezeSource = fs.readFileSync(path.join(repoRoot, '.github/workflows/release-freeze.yml'), 'utf8');
  const freeze = YAML.parse(freezeSource);
  assert.deepStrictEqual(freeze.permissions, {}, 'The freeze workflow grants nothing at the top level.');
  const job = freeze.jobs.evaluate;
  assert.deepStrictEqual(
    job.permissions,
    { actions: 'read', contents: 'read', 'pull-requests': 'read', statuses: 'write' },
    'The freeze job reads metadata and writes commit statuses only.'
  );
  assert.deepStrictEqual(freeze.on.pull_request_target.branches, ['main', '3.2.x', '3.1.x', '3.0.x']);
  for (const type of ['opened', 'reopened', 'synchronize', 'ready_for_review', 'converted_to_draft', 'labeled', 'unlabeled', 'closed', 'edited'])
    assert(freeze.on.pull_request_target.types.includes(type), `The freeze must re-evaluate on ${type}.`);
  assert.deepStrictEqual(freeze.on.workflow_run.workflows, [workflowConfig.name, 'Recover release artifacts on CDN'],
    'The freeze must follow every Release and CDN recovery run by its exact workflow name.');
  assert.deepStrictEqual(freeze.on.workflow_run.types, ['requested', 'completed']);
  assert.deepStrictEqual(freeze.on.release.types, ['published']);
  assert(Array.isArray(freeze.on.schedule) && freeze.on.schedule.length === 1);
  assert(Object.hasOwn(freeze.on, 'workflow_dispatch'));
  assert.deepStrictEqual(freeze.concurrency, { group: 'release-freeze', 'cancel-in-progress': false },
    'Freeze runs must be serialized so an older evaluation cannot overwrite a newer one.');
  // pull_request_target: only the trusted evaluator from main is checked out;
  // the PR head is never fetched and no PR field reaches a shell.
  const checkouts = job.steps.filter(step => step.uses?.startsWith('actions/checkout@'));
  assert.strictEqual(checkouts.length, 1);
  assert.deepStrictEqual(checkouts[0].with, {
    ref: 'main',
    'fetch-depth': 1,
    'persist-credentials': false,
    'sparse-checkout': 'scripts/release-freeze.cjs',
    'sparse-checkout-cone-mode': false,
  });
  assert(!/github\.event\.pull_request|github\.head_ref|head\.sha|head\.ref/.test(freezeSource),
    'The freeze workflow must not reference pull request head data.');
  const runs = job.steps.filter(step => step.run).map(step => step.run.trim());
  assert.deepStrictEqual(runs, ['node scripts/release-freeze.cjs sweep']);
  assert.strictEqual(job.steps.find(step => step.run).env.GH_TOKEN, '${{ github.token }}');
  // Reads metadata only: no secrets, no App token, no package installation.
  assert(!/secrets\.|create-github-app-token|npm (ci|install)/.test(freezeSource));
}

assert(
  !artifactDetection.includes('[ -d "dist/schemas/${VERSION}" ]'),
  'Release artifact detection must not treat artifacts that merely exist in the tree as publishable.'
);

assert(
  artifactDetection.includes('grep -Eq "^dist/(schemas|compliance)/${VERSION}/|^dist/protocol/${VERSION}[.]" <<< "${changed_files}"'),
  'Release artifact detection must be based on artifact paths changed by the triggering commit.'
);

assert(
  approvalGate.includes("if: steps.release-artifacts.outputs.has_release_artifacts == 'true'"),
  'Human approval must be required whenever a commit contains release artifacts.'
);

assert.strictEqual(
  workflowConfig.jobs.release.steps.find(
    step => step.name === 'Require human approval for committed release artifacts'
  ).run,
  'set -euo pipefail\nnode scripts/check-release-state.cjs committed "${{ steps.release-artifacts.outputs.version }}"\nnode scripts/check-release-state.cjs approval\n',
  'Committed release publication must verify the original artifact surface before the permission and merge-provenance gate.'
);

assert(
  artifactDetection.includes('git show --first-parent --format= --name-only --no-renames "${RELEASE_SHA}"') &&
    uploadStep.includes('--target "${RELEASE_SHA}"'),
  'Recovery must detect and publish artifacts from the validated release commit.'
);

assert(
  artifactDetection.includes('[ "${GITHUB_EVENT_NAME}" = "workflow_dispatch" ]') &&
    artifactDetection.includes('does not commit artifacts for ${VERSION}'),
  'Manual recovery must fail instead of running Changesets when its target has no committed release artifacts.'
);

assert(
  artifactDetection.includes('node scripts/check-release-supersession.cjs verify') &&
    artifactDetection.includes('[ "$PREPARE_NEXT" != true ]'),
  'Only a separately verified supersession dispatch may generate past an unpublished committed prerelease.'
);

assert(
  !releaseDocsWorkflow.includes('gh pr merge --auto'),
  'Release documentation snapshots must wait for human review instead of enabling auto-merge.'
);
const releaseDocsCreatePr = releaseDocsWorkflowConfig.jobs['snapshot-docs'].steps.find(
  step => step.name === 'Create Pull Request'
);
assert(
  releaseDocsCreatePr.with['add-paths'].split(/\s+/).includes('llms-current.md'),
  'Release documentation snapshot PRs must include the generated current LLM index.'
);

assert(
  changesetsStep.includes("HUSKY: '0'"),
  'Changesets automation must not rerun local pre-commit hooks while creating its release commit.'
);

assert.deepStrictEqual(
  changesetsStepConfig,
  {
    name: 'Create Release Pull Request or Tag Release',
    if: "steps.release-artifacts.outputs.has_release_artifacts != 'true'",
    id: 'changesets',
    'timeout-minutes': 90,
    uses: `changesets/action@${changesetsActionSha}`,
    with: {
      'github-token': '${{ steps.changesets-token.outputs.token }}',
      'version-script': 'npm run version',
      'commit-message': 'Version Packages',
      'pr-title': 'Version Packages',
      'pr-draft': 'always',
      'create-github-releases': false,
      'push-with-git-cli': true,
    },
    env: {
      HUSKY: '0',
      GH_TOKEN: '${{ steps.changesets-token.outputs.token }}',
    },
  },
  'Release automation must preserve the pinned Changesets v2.1.2 input contract and git-CLI push mode.'
);

for (const inputName of Object.keys(changesetsStepConfig.with)) {
  assert(
    Object.hasOwn(changesetsActionContract.inputs, inputName),
    `Pinned Changesets action does not declare configured input: ${inputName}`
  );
}

assert(
  changesetsActionImplementation.includes('getRequiredInput("github-token")'),
  'Pinned Changesets action must read the configured GitHub App token input.'
);

assert(
  changesetsActionImplementation.includes('core.getBooleanInput("push-with-git-cli")'),
  'Pinned Changesets action must implement the configured git-CLI push mode.'
);

assert(
  !uploadStep.includes('--clobber'),
  'Release upload must not clobber immutable release assets.'
);

assert(
  uploadStep.includes('Release asset ${name} already exists on ${TAG}; leaving it untouched.'),
  'Release upload must skip existing assets rather than replacing them.'
);

assert(
  uploadStep.includes('local remote_name') &&
    uploadStep.includes('select(.name == \\"${name}\\") | .name') &&
    uploadStep.includes('if [ -n "${remote_name}" ]; then'),
  'Release upload must use asset name existence, not digest presence, before deciding whether to upload.'
);

for (const { line, source } of forwardMergeWorkflows) {
  const head = `forward-merge/${line}.x`;
  const pushIndex = source.indexOf(`git push --force origin "HEAD:refs/heads/${head}"`);
  // The conflict-recovery instructions also mention `gh pr create`; the last
  // occurrence is the executable PR-creation step after the branch push.
  const createIndex = source.lastIndexOf('gh pr create');

  assert.strictEqual(
    source.includes('peter-evans/create-pull-request'),
    false,
    `${line}.x forward merge must not pass its pushed merge commit to an action that rewrites the branch.`
  );
  assert.notStrictEqual(pushIndex, -1, `${line}.x forward merge must push the reviewed merge ref.`);
  assert.notStrictEqual(createIndex, -1, `${line}.x forward merge must create a PR for the pushed ref.`);
  assert(
    pushIndex < createIndex,
    `${line}.x forward merge must push its merge commit before creating the PR.`
  );
  assert(
    source.includes('GH_TOKEN: ${{ steps.app-token.outputs.token }}'),
    `${line}.x forward merge must create the PR with the release App token.`
  );
  assert(
    source.includes('--state open') &&
      source.includes('--base main') &&
      source.includes('--head "$PR_HEAD"'),
    `${line}.x forward merge must reuse an existing open PR for the maintenance head.`
  );
}

console.log('Release and forward-merge workflow checks passed.');

const { test } = require('node:test');
const documentationSnapshotStep = releaseDocsWorkflowConfig.jobs['snapshot-docs'].steps.find(step => step.name === 'Create docs snapshot');

function createDocsSnapshotFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-docs-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.strictEqual(result.status, 0, result.stderr);
  };
  git('init', '--quiet');
  git('config', 'user.name', 'Release fixture');
  git('config', 'user.email', 'release-fixture@example.test');
  fs.mkdirSync(path.join(root, 'docs'));
  fs.writeFileSync(path.join(root, 'docs/stable.md'), 'Tagged release content\n');
  fs.writeFileSync(path.join(root, 'docs/.hidden.md'), 'Tagged hidden page\n');
  git('add', 'docs');
  git('commit', '--quiet', '-m', 'Tagged documentation');
  git('tag', 'v9.9.9');
  fs.writeFileSync(path.join(root, 'docs/stable.md'), 'Current main content\n');
  fs.writeFileSync(path.join(root, 'docs/future-only.md'), 'Future protocol guide\n');
  return root;
}

function runDocsSnapshotFixture(root, version, event) {
  const script = documentationSnapshotStep.run
    .replaceAll('${{ steps.version.outputs.version }}', version)
    .replaceAll('${{ github.event_name }}', event)
    .replaceAll('${{ github.ref_name }}', `v${version}`);
  assert.ok(!script.includes('${{'), 'all workflow expressions must be resolved');
  return spawnSync('bash', ['-e', '-o', 'pipefail', '-c', script], {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_EVENT_NAME: event },
  });
}

test('release and manual snapshots contain only the tagged tree and preserve live docs', t => {
  const root = createDocsSnapshotFixture(t);
  const output = path.join(root, 'dist/docs/9.9.9');
  for (const event of ['release', 'workflow_dispatch']) {
    const result = runDocsSnapshotFixture(root, '9.9.9', event);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(fs.readdirSync(output).sort(), ['.hidden.md', 'stable.md']);
    assert.strictEqual(fs.readFileSync(path.join(output, 'stable.md'), 'utf8'), 'Tagged release content\n');
    assert.strictEqual(fs.readFileSync(path.join(output, '.hidden.md'), 'utf8'), 'Tagged hidden page\n');
    assert.strictEqual(fs.readFileSync(path.join(root, 'docs/stable.md'), 'utf8'), 'Current main content\n');
    assert.strictEqual(fs.readFileSync(path.join(root, 'docs/future-only.md'), 'utf8'), 'Future protocol guide\n');
    fs.writeFileSync(path.join(output, 'stale.md'), 'An obsolete candidate file\n');
  }
});

test('an invalid source tag fails without moving or overwriting live documentation', t => {
  const root = createDocsSnapshotFixture(t);
  const result = runDocsSnapshotFixture(root, '9.9.8', 'workflow_dispatch');
  assert.notStrictEqual(result.status, 0);
  assert.strictEqual(fs.readFileSync(path.join(root, 'docs/stable.md'), 'utf8'), 'Current main content\n');
  assert.strictEqual(fs.readFileSync(path.join(root, 'docs/future-only.md'), 'utf8'), 'Future protocol guide\n');
  assert.deepStrictEqual(fs.readdirSync(path.join(root, 'dist/docs/9.9.8')), []);
});
