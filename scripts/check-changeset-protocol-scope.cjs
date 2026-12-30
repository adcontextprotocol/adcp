#!/usr/bin/env node

const { execFileSync } = require('child_process');

const CHANGESET_FILE_RE = /^\.changeset\/[^/]+[.]md$/;
// Changesets v3 moves each changeset a prerelease cut consumes into
// .changeset/pre/, and the stable cut after `changeset pre exit` consumes the
// whole archive again into the GA changelog. Guard the whole subtree, so no
// file name (nested, or with a literal backslash) slips past the guard.
const CHANGESET_ARCHIVE_PATH_RE = /^\.changeset\/pre\//;
const RELEASE_AUDIT_BRANCH_PREFIX = 'release-audit/';
// Version Packages PRs. changeset-check.yml already skips them; this keeps local
// runs on the release branch from flagging the archive moves Changesets makes.
const VERSION_PACKAGES_BRANCH_PREFIX = 'changeset-release/';
const PROTOCOL_CHANGESET_RE = /^["']adcontextprotocol["']\s*:\s*(major|minor|patch)\s*$/m;
const PROTOCOL_BUMP_RANK = new Map([
  [null, 0],
  ['patch', 1],
  ['minor', 2],
  ['major', 3],
]);

const REGISTRY_RELEASE_SCOPED_PATHS = [
  /^static\/registry\//,
  /^static\/openapi\/registry[.]yaml$/,
  /^docs\/registry\//,
  /^mintlify-docs\/registry\//,
];

const NORMATIVE_PROTOCOL_DOC_PATHS = new Set([
  'docs/trusted-match/specification.mdx',
  'docs/trusted-match/router-architecture.mdx',
]);

const PROTOCOL_SCOPED_PATHS = [
  /^static\/schemas\/source\//,
  /^static\/compliance\/source\//,
  /^docs\/reference\//,
  /^mintlify-docs\/reference\//,
  /^dist\/(?:schemas|compliance)\//,
  /^dist\/protocol\/[^/]+[.]tgz(?:[.](?:sha256|sig|crt))?$/,
  /^scripts\/(?:build-schemas|build-compliance|build-protocol-tarball|sign-protocol-tarball|update-schema-versions|verify-version-sync|patch-3-0-compat-bundle)[.](?:cjs|mjs|sh)$/,
  /^scripts\/run-storyboards-(?:[^/]+[.]sh|isolated[.]mjs)$/,
  // Publication orchestration is operational; protocol generators above remain scoped.
  /^[.]github\/workflows\/training-agent-storyboards[.]yml$/,
];

const CHANGESET_POLICY_CODE_PATHS = new Set([
  '.github/workflows/changeset-check.yml',
  'scripts/check-changeset-protocol-scope.cjs',
  'tests/changeset-protocol-scope.test.cjs',
]);

const CHANGESET_STATUS_EXEMPT_MAINTENANCE_PATHS = new Set([
  ...CHANGESET_POLICY_CODE_PATHS,
  '.github/workflows/release.yml',
  '.agents/playbook.md',
  '.agents/routines/context-refresh-prompt.md',
  '.agents/routines/triage-prompt.md',
  '.agents/shortcuts/cut-beta.md',
  '.agents/shortcuts/cut-major.md',
  '.agents/shortcuts/cut-patch.md',
  '.agents/shortcuts/prep-empty.md',
  '.agents/shortcuts/prep-for-pr.md',
  'docs/reference/changelog.mdx',
  'docs/spec-guidelines.md',
  'tests/release-workflow-immutability.test.cjs',
]);

function normalizePath(filePath) {
  return String(filePath || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

// `git diff --name-status -z` output: NUL-separated status and paths, with no
// quoting, so non-ASCII, quote, tab and backslash file names arrive literally.
function parseNameStatusZ(output) {
  const fields = String(output || '').split('\0');
  const changes = [];
  for (let i = 0; i < fields.length && fields[i]; ) {
    const status = fields[i++];
    const pathCount = status.startsWith('R') || status.startsWith('C') ? 2 : 1;
    const paths = fields.slice(i, i + pathCount).filter(Boolean).map(normalizePath);
    i += pathCount;
    changes.push({ status, paths });
  }
  return changes;
}

function parseNameStatus(output) {
  if (String(output || '').includes('\0')) return parseNameStatusZ(output);
  return String(output || '')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const parts = line.split('\t');
      const status = parts[0];
      if (status.startsWith('R') || status.startsWith('C')) {
        return { status, paths: [parts[1], parts[2]].filter(Boolean).map(normalizePath) };
      }
      return { status, paths: [parts[1]].filter(Boolean).map(normalizePath) };
    });
}

function isChangesetFile(filePath) {
  return CHANGESET_FILE_RE.test(normalizePath(filePath));
}

function isChangesetArchivePath(filePath) {
  return CHANGESET_ARCHIVE_PATH_RE.test(normalizePath(filePath));
}

function changesetTargetsProtocol(content) {
  return changesetProtocolBump(content) !== null;
}

function changesetProtocolBump(content) {
  const match = String(content || '').match(PROTOCOL_CHANGESET_RE);
  return match ? match[1] : null;
}

function protocolBumpRank(bump) {
  return PROTOCOL_BUMP_RANK.get(bump ?? null) ?? 0;
}

function isProtocolScopedPath(filePath) {
  const normalized = normalizePath(filePath);
  if (isChangesetFile(normalized)) return false;
  if (REGISTRY_RELEASE_SCOPED_PATHS.some(pattern => pattern.test(normalized))) return false;
  return NORMATIVE_PROTOCOL_DOC_PATHS.has(normalized)
    || PROTOCOL_SCOPED_PATHS.some(pattern => pattern.test(normalized));
}

// The storyboard workflow's pull_request and push triggers each carry
// `branches: [main, '<newest>.x', ..., '3.0.x']`. Registering the next
// maintenance line (3.2.x at the 3.2 GA, 3.3.x at the 3.3 GA, and so on) is CI
// wiring, not a protocol change, so it needs no changeset.
const STORYBOARD_BRANCH_LIST_RE = /branches: \[main((?:, '\d+\.\d+\.x')+)\]/g;
const MAINTENANCE_LINE_RE = /'(\d+)\.(\d+)\.x'/g;

function maintenanceLines(list) {
  return [...list.matchAll(MAINTENANCE_LINE_RE)].map(match => [Number(match[1]), Number(match[2])]);
}

function isNewerLine([major, minor], [newestMajor, newestMinor]) {
  return major > newestMajor || (major === newestMajor && minor > newestMinor);
}

// True only when the head adds exactly one maintenance line, newer than every
// registered line, at the front of both trigger lists, and changes nothing else.
function isStoryboardBranchRegistrationOnly(headContent, baseContent) {
  const baseLists = [...String(baseContent).matchAll(STORYBOARD_BRANCH_LIST_RE)];
  if (baseLists.length !== 2 || baseLists[0][0] !== baseLists[1][0]) return false;
  const oldBranches = baseLists[0][0];
  if (baseContent.split(oldBranches).length !== 3) return false;

  const headLists = [...String(headContent).matchAll(STORYBOARD_BRANCH_LIST_RE)];
  if (headLists.length !== 2 || headLists[0][0] !== headLists[1][0]) return false;
  const newBranches = headLists[0][0];
  const added = /^branches: \[main, ('\d+\.\d+\.x')/.exec(newBranches)?.[1];
  if (!added || newBranches !== `branches: [main, ${added}${baseLists[0][1]}]`) return false;

  const [addedLine] = maintenanceLines(added);
  const [newestLine] = maintenanceLines(baseLists[0][1]);
  return isNewerLine(addedLine, newestLine)
    && headContent === baseContent.replaceAll(oldBranches, newBranches);
}

function isCiInstallOnlyChange(change, readFileAtHead, readFileAtBase) {
  // This workflow also controls compliance execution, so keep its default
  // protocol classification. Only the exact CI install substitution is exempt.
  if (change.status !== 'M' || change.paths?.length !== 1 ||
      change.paths[0] !== '.github/workflows/training-agent-storyboards.yml') return false;
  try {
    const head = readFileAtHead(change.paths[0]);
    const base = readFileAtBase(change.paths[0]);
    if (typeof head !== 'string' || typeof base !== 'string') return false;
    const restored = head.replace(/^([ \t]*run: )node \.github\/scripts\/npm-ci\.mjs$/gm, '$1npm ci');
    return restored !== head && restored === base;
  } catch {
    // Missing content must never exempt a potentially protocol-scoped change.
    return false;
  }
}

function isProtocolScopedChange(change, readFileAtHead, readFileAtBase) {
  return (change.paths || []).some(filePath => {
    if (!isProtocolScopedPath(filePath)) return false;
    if (normalizePath(filePath) === '.github/workflows/training-agent-storyboards.yml'
      && change.status === 'M') {
      if (isCiInstallOnlyChange(change, readFileAtHead, readFileAtBase)) return false;
      try {
        if (isStoryboardBranchRegistrationOnly(
          readFileAtHead(filePath), readFileAtBase(filePath)
        )) return false;
      } catch {
        // Unreadable content keeps the default protocol classification.
      }
    }
    return true;
  });
}

function hasProtocolScopedChanges(changes, readFileAtHead = () => '', readFileAtBase = () => '') {
  return changes.some(change => isProtocolScopedChange(change, readFileAtHead, readFileAtBase));
}

function isChangesetMaintenancePath(filePath) {
  const normalized = normalizePath(filePath);
  return isChangesetFile(normalized) || CHANGESET_POLICY_CODE_PATHS.has(normalized);
}

function isChangesetEditOnlyMaintenance(changes) {
  let editedExistingChangeset = false;

  for (const change of changes) {
    for (const filePath of change.paths || []) {
      const normalized = normalizePath(filePath);

      if (!isChangesetMaintenancePath(normalized)) return false;

      if (isChangesetFile(normalized)) {
        if (change.status === 'A') return false;
        if (change.status !== 'M' && change.status !== 'D') return false;
        if (change.status === 'M') editedExistingChangeset = true;
      }
    }
  }

  return editedExistingChangeset;
}

function isChangesetBumpDowngradeOrRemoval(baseContent, headContent) {
  return protocolBumpRank(changesetProtocolBump(headContent)) < protocolBumpRank(changesetProtocolBump(baseContent));
}

function isChangesetBumpEscalation(baseContent, headContent) {
  return protocolBumpRank(changesetProtocolBump(headContent)) > protocolBumpRank(changesetProtocolBump(baseContent));
}

function isChangesetClassificationMaintenance(changes, readFileAtHead, readFileAtBase) {
  if (!isChangesetEditOnlyMaintenance(changes)) return false;

  let hasDowngradeOrRemoval = false;

  for (const change of changes) {
    for (const filePath of change.paths || []) {
      const normalized = normalizePath(filePath);
      if (!isChangesetFile(normalized)) continue;
      if (change.status === 'D') continue;
      if (change.status !== 'M') return false;

      const headContent = readFileAtHead(normalized);
      const baseContent = readFileAtBase(normalized);

      if (isChangesetBumpEscalation(baseContent, headContent)) {
        return false;
      }

      if (isChangesetBumpDowngradeOrRemoval(baseContent, headContent)) {
        hasDowngradeOrRemoval = true;
        continue;
      }

      if (changesetTargetsProtocol(headContent)) {
        return false;
      }
    }
  }

  return hasDowngradeOrRemoval;
}

function isChangesetDeleteOnlyCleanup(changes) {
  let deletedChangeset = false;

  for (const change of changes) {
    for (const filePath of change.paths || []) {
      if (isChangesetFile(filePath)) {
        if (change.status !== 'D') return false;
        deletedChangeset = true;
        continue;
      }

      if (!CHANGESET_POLICY_CODE_PATHS.has(normalizePath(filePath))) {
        return false;
      }
    }
  }

  return deletedChangeset;
}

// Release managers correct pending and archived changesets on main before each
// cut (.agents/shortcuts/cut-beta.md, cut-minor-ga.md), which can mean rewording
// text or changing a misclassified bump. Allow that only from release-audit/
// branches whose diff edits or deletes existing changesets and nothing else.
function isReleaseAuditChangesetMaintenance(changes, headRef) {
  if (!String(headRef || '').startsWith(RELEASE_AUDIT_BRANCH_PREFIX)) return false;
  if (changes.length === 0) return false;

  return changes.every(change => (change.status === 'M' || change.status === 'D')
    && (change.paths || []).length > 0
    && change.paths.every(filePath => isChangesetFile(filePath) || isChangesetArchivePath(filePath)));
}

// Archived prerelease changesets are release history. Outside Version Packages
// and changeset-only release-audit/ PRs, any add, edit, delete or rename of one
// is a violation, whatever else the PR changes.
function findArchivedChangesetViolations(changes, headRef) {
  if (String(headRef || '').startsWith(VERSION_PACKAGES_BRANCH_PREFIX)) return [];

  return changes.flatMap(change => (change.paths || [])
    .filter(isChangesetArchivePath)
    .map(filePath => ({ kind: 'archived', filePath: normalizePath(filePath), status: change.status })));
}

function isChangesetStatusExemptMaintenance(changes) {
  let exemptChange = false;

  for (const change of changes) {
    for (const filePath of change.paths || []) {
      const normalized = normalizePath(filePath);

      if (isChangesetFile(normalized)) {
        if (change.status !== 'D') return false;
        exemptChange = true;
        continue;
      }

      if (!CHANGESET_STATUS_EXEMPT_MAINTENANCE_PATHS.has(normalized)) {
        return false;
      }

      exemptChange = true;
    }
  }

  return exemptChange;
}


function changedPathForHead(change) {
  if (!change || change.status === 'D') return null;
  return change.paths[change.paths.length - 1] || null;
}

function findChangesetProtocolScopeViolations(changes, readFileAtHead, readFileAtBase = () => '', { headRef = '' } = {}) {
  if (isReleaseAuditChangesetMaintenance(changes, headRef)) return [];

  // The archive rule alone grades archived changesets, so a pending-changeset
  // verdict reads only the rest of the diff.
  const pendingChanges = changes.filter(change => !(change.paths || []).some(isChangesetArchivePath));
  return [
    ...findArchivedChangesetViolations(changes, headRef),
    ...findPendingChangesetViolations(pendingChanges, readFileAtHead, readFileAtBase),
  ];
}

function findPendingChangesetViolations(changes, readFileAtHead, readFileAtBase) {
  const changesetFiles = [];
  const protocolScopedFiles = [];

  for (const change of changes) {
    if (isProtocolScopedChange(change, readFileAtHead, readFileAtBase)) {
      protocolScopedFiles.push(...change.paths.filter(isProtocolScopedPath));
    }

    const headPath = changedPathForHead(change);
    if (!headPath || !isChangesetFile(headPath)) continue;

    const content = readFileAtHead(headPath);
    changesetFiles.push({
      filePath: headPath,
      targetsProtocol: changesetTargetsProtocol(content),
    });
  }

  if (protocolScopedFiles.length === 0 && isChangesetClassificationMaintenance(changes, readFileAtHead, readFileAtBase)) {
    return [];
  }

  if (changesetFiles.length === 0 || protocolScopedFiles.length > 0) {
    return [];
  }

  return changesetFiles.map(changeset => ({
    filePath: changeset.filePath,
    message: changeset.targetsProtocol
      ? 'Protocol changesets are only allowed when the PR also changes protocol schemas, compliance assets, normative reference docs, release scripts, or versioned dist artifacts.'
      : 'Empty/non-package changesets are not allowed for non-protocol PRs. Remove the changeset file instead.',
  }));
}

function git(args) {
  // Large artifact retirements produce multi-megabyte name-status diffs; Node's
  // default 1 MiB maxBuffer would fail with ENOBUFS.
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function readFileAtHead(filePath) {
  return git(['show', `HEAD:${filePath}`]);
}

function readFileAtRef(ref, filePath) {
  return git(['show', `${ref}:${filePath}`]);
}

function defaultBaseRef() {
  if (process.env.CHANGESET_SCOPE_BASE) return process.env.CHANGESET_SCOPE_BASE;
  if (process.env.GITHUB_EVENT_NAME === 'pull_request' && process.env.GITHUB_BASE_REF) {
    return `origin/${process.env.GITHUB_BASE_REF}`;
  }
  return 'origin/main';
}

function defaultHeadRef() {
  // changeset-check.yml sets this, empty for a fork head, so a fork branch name
  // never earns the release-audit/ or changeset-release/ exemptions.
  if (process.env.CHANGESET_SCOPE_HEAD_REF !== undefined) return process.env.CHANGESET_SCOPE_HEAD_REF;
  if (process.env.GITHUB_EVENT_NAME === 'pull_request' && process.env.GITHUB_HEAD_REF) {
    return process.env.GITHUB_HEAD_REF;
  }
  // Local runs (prep-for-pr) should grade a release-audit branch the way CI will.
  try {
    return git(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
  } catch {
    return '';
  }
}

function formatArchivedViolationMessage(violations) {
  return [
    'Archived prerelease changeset changed:',
    ...violations.map(v => `  - ${v.filePath} (${v.status})`),
    '',
    'Files in .changeset/pre/ are release history: the stable cut after `changeset pre exit` consumes every one of them into the GA changelog.',
    'Edit or delete them only from a release-audit/<version> branch whose diff changes nothing but existing .changeset/*.md and .changeset/pre/*.md files. Never add or rename one by hand; Version Packages owns the archive.',
  ].join('\n');
}

function formatViolationMessage(violations) {
  const archived = violations.filter(v => v.kind === 'archived');
  const pending = violations.filter(v => v.kind !== 'archived');
  const sections = [];

  if (archived.length > 0) sections.push(formatArchivedViolationMessage(archived));
  if (pending.length > 0) {
    sections.push([
      'Non-protocol changeset detected:',
      ...pending.map(v => `  - ${v.filePath}`),
      '',
      'Do not add .changeset files for app, site, billing, admin, or operational-only changes.',
      pending[0]?.message,
    ]
      .filter(Boolean)
      .join('\n'));
  }

  return sections.join('\n\n');
}

function run(argv = process.argv.slice(2)) {
  const baseRef = argv[0] || defaultBaseRef();
  const diffOutput = git(['diff', '--name-status', '-z', '--find-renames', `${baseRef}...HEAD`]);
  const changes = parseNameStatus(diffOutput);
  // Read the same baseline as the three-dot diff, even if the target advances.
  const mergeBase = git(['merge-base', baseRef, 'HEAD']).trim();
  const readFileAtBase = filePath => readFileAtRef(mergeBase, filePath);

  if (argv.includes('--is-delete-only-cleanup')) {
    const isCleanup = isChangesetDeleteOnlyCleanup(changes);
    if (isCleanup) {
      console.log('Changeset delete-only cleanup detected.');
      return 0;
    }
    console.log('Not a changeset delete-only cleanup.');
    return 1;
  }

  if (argv.includes('--is-status-exempt-maintenance')) {
    const isExempt = isChangesetStatusExemptMaintenance(changes);
    if (isExempt) {
      console.log('Changeset status-exempt maintenance detected.');
      return 0;
    }
    console.log('Not changeset status-exempt maintenance.');
    return 1;
  }

  if (argv.includes('--has-protocol-scoped-changes')) {
    const hasProtocol = hasProtocolScopedChanges(changes, readFileAtHead, readFileAtBase);
    if (hasProtocol) {
      console.log('Protocol-scoped changes detected.');
      return 0;
    }
    console.log('No protocol-scoped changes detected.');
    return 1;
  }

  const violations = findChangesetProtocolScopeViolations(
    changes,
    readFileAtHead,
    readFileAtBase,
    { headRef: defaultHeadRef() }
  );

  if (violations.length > 0) {
    console.error(formatViolationMessage(violations));
    return 1;
  }

  console.log('Changeset protocol scope check passed.');
  return 0;
}

if (require.main === module) {
  process.exitCode = run();
}

module.exports = {
  changesetProtocolBump,
  changesetTargetsProtocol,
  findArchivedChangesetViolations,
  findChangesetProtocolScopeViolations,
  formatViolationMessage,
  hasProtocolScopedChanges,
  isStoryboardBranchRegistrationOnly,
  isChangesetArchivePath,
  isChangesetBumpDowngradeOrRemoval,
  isChangesetBumpEscalation,
  isChangesetClassificationMaintenance,
  isChangesetDeleteOnlyCleanup,
  isChangesetEditOnlyMaintenance,
  isChangesetStatusExemptMaintenance,
  isProtocolScopedPath,
  isReleaseAuditChangesetMaintenance,
  parseNameStatus,
  parseNameStatusZ,
  run,
};
