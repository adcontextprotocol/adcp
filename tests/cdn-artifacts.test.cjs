const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { isolateGitEnv } = require('./helpers/git-object-fixture.cjs');
// The publisher calls GNU `stat -c`; off Linux, runnerPath() supplies it.
const { runnerPath } = require('./helpers/gnu-runner-tools.cjs');

// Fixture git (and every step spawned from process.env) must not see a hook's
// GIT_DIR/GIT_INDEX_FILE or the caller's git config; the fixtures set their own identity.
isolateGitEnv({ identity: false });

const ROOT = path.resolve(__dirname, '..');
const VERSIONS = ['3.2.0-rc.0', '3.2.0-rc.1', '3.2.0-rc.2', '3.2.0-rc.3'];
const ROWS = 'test-vectors/reporting-reconciliation/rows.jsonl';
const ROWS_SHA = '735610f303d6d91aa618df3aa6d7f18bcf5dfa52bdbd9ef551293e6bd14c92d9';
const IMMUTABLE = 'public, max-age=31536000, immutable';
const REVALIDATE = 'public, no-cache, must-revalidate';
const TYPES = {
  yaml: 'application/yaml; charset=utf-8',
  yml: 'application/yaml; charset=utf-8',
  json: 'application/json; charset=utf-8',
  jsonl: 'application/x-ndjson; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  mdx: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
};
// Stable releases the checkout knows about, newest first. PUBLISHED_STABLE is
// what the bucket actually serves: 3.1.2 is released but never reached the
// CDN, mirroring the live 3.0.27/3.0.28 gap behind #8318's stale v3.0 alias.
const SOURCE_STABLE = ['3.1.2', '3.1.1', '3.1.0', '3.0.9'];
const PUBLISHED_STABLE = ['3.1.1', '3.1.0', '3.0.9'];
const PRIOR_POINTER_STABLE = '3.1.0';

function discoverySource() {
  const entry = (version, extra) => ({ version, ...extra,
    path: `/schemas/${version}/`, index: `/schemas/${version}/index.json` });
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    $id: 'https://adcontextprotocol.org/schemas/index.json',
    title: 'AdCP Schema Discovery',
    description: 'Root discovery document.',
    latest: '3.1.2',
    latest_stable: '3.1.2',
    channel: 'stable',
    aliases: { v3: '3.1.2', 'v3.1': '3.1.2', 'v3.0': '3.0.9' },
    latest_by_major: { 3: '3.1.2' },
    latest_by_minor: { '3.1': '3.1.2', '3.0': '3.0.9' },
    versions: [
      ...VERSIONS.map(version => entry(version, { stability: 'rc', prerelease: true, deprecated: false })),
      ...SOURCE_STABLE.map(version => entry(version, { stability: 'stable', prerelease: false, deprecated: false })),
    ],
  };
}

// Bucket contents before the routine deploy runs: older version directories
// plus the frozen pointer document those deploys never refreshed.
function publishedFixtureObjects() {
  const object = (key, value) => [`s3://test-bucket/${key}`, { key: `s3://test-bucket/${key}`,
    body: Buffer.from(JSON.stringify(value)).toString('base64'),
    contentType: 'application/json; charset=utf-8', cacheControl: REVALIDATE }];
  return Object.fromEntries([
    ...PUBLISHED_STABLE.map(version => object(`schemas/${version}/index.json`, { version })),
    object('schemas/index.json', {
      latest: PRIOR_POINTER_STABLE,
      latest_stable: PRIOR_POINTER_STABLE,
      aliases: { v3: PRIOR_POINTER_STABLE, 'v3.1': PRIOR_POINTER_STABLE, 'v3.0': '3.0.9' },
      latest_by_major: { 3: PRIOR_POINTER_STABLE },
      latest_by_minor: { '3.1': PRIOR_POINTER_STABLE, '3.0': '3.0.9' },
      versions: PUBLISHED_STABLE.map(version => ({ version })),
    }),
  ]);
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// The JSONL fix can land before or after the publication gate. Only the test
// fixture adapts; production must never regain live unscoped bulk publication.
const FENCED_PUBLICATION = fs.existsSync(path.join(ROOT, 'scripts/check-release-state.cjs'));
const REAL_GIT = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();

// Execute the real shell publisher with an isolated AWS boundary. Apply AWS's
// ordered include/exclude globs to actual nested files, recording upload bytes
// and metadata. No credentials, bucket, or network are used by these tests.
function awsStub() {
  const fs = require('node:fs');
  const path = require('node:path');
  const args = process.argv.slice(2);
  const [service, operation, source, destination] = args;
  const value = flag => args[args.indexOf(flag) + 1];
  const uploads = [];
  const record = () => fs.appendFileSync(process.env.AWS_TEST_LOG, JSON.stringify({ args, uploads }) + '\n');
  const objects = JSON.parse(fs.readFileSync(process.env.AWS_TEST_OBJECTS, 'utf8'));
  if (service === 's3api') {
    const key = `s3://${value('--bucket')}/${value('--key')}`;
    if (operation === 'head-object') {
      record();
      if (!Object.hasOwn(objects, key)) {
        console.error('An error occurred (404) when calling HeadObject');
        process.exit(1);
      }
    } else if (operation === 'put-object') {
      if (value('--if-none-match') !== '*') throw Error('Unconditional immutable write');
      if (Object.hasOwn(objects, key)) throw Error('PreconditionFailed');
      const upload = { key, body: fs.readFileSync(value('--body')).toString('base64'),
        contentType: value('--content-type'), cacheControl: value('--cache-control') };
      objects[key] = upload;
      fs.writeFileSync(process.env.AWS_TEST_OBJECTS, JSON.stringify(objects));
      uploads.push(upload);
      record();
    } else if (operation === 'list-objects-v2') {
      const bucketPrefix = `s3://${value('--bucket')}/`;
      const prefix = value('--prefix');
      const delimiter = value('--delimiter');
      const common = new Set();
      const contents = [];
      for (const stored of Object.keys(objects)) {
        if (!stored.startsWith(bucketPrefix)) continue;
        const key = stored.slice(bucketPrefix.length);
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const cut = delimiter ? rest.indexOf(delimiter) : -1;
        if (cut >= 0) common.add(prefix + rest.slice(0, cut + delimiter.length));
        else contents.push({ Key: key });
      }
      record();
      console.log(JSON.stringify({ Contents: contents,
        CommonPrefixes: [...common].sort().map(Prefix => ({ Prefix })) }));
    } else if (operation === 'delete-objects') {
      const payload = JSON.parse(fs.readFileSync(value('--delete').replace('file://', ''), 'utf8'));
      const deletes = payload.Objects.map(object => object.Key);
      fs.appendFileSync(process.env.AWS_TEST_LOG, JSON.stringify({ args, uploads, deletes }) + '\n');
      if (process.env.AWS_TEST_DELETE_ERROR) {
        console.log(JSON.stringify({ Errors: [{ Key: deletes[0], Code: 'AccessDenied' }] }));
        return;
      }
      for (const key of deletes) delete objects[`s3://${value('--bucket')}/${key}`];
      fs.writeFileSync(process.env.AWS_TEST_OBJECTS, JSON.stringify(objects));
    } else throw Error(`Unexpected s3api operation: ${operation}`);
    return;
  }
  if (service !== 's3' || !['sync', 'cp'].includes(operation)) throw Error(`Unexpected AWS command: ${args}`);
  if (operation === 'cp' && source.startsWith('s3://')) {
    if (!Object.hasOwn(objects, source)) throw Error(`Missing fixture object: ${source}`);
    fs.writeFileSync(destination, Buffer.from(objects[source].body, 'base64'));
    record();
    return;
  }
  const filters = [];
  for (let i = 4; i < args.length; i++) {
    if (args[i] === '--include' || args[i] === '--exclude') {
      const include = args[i++] === '--include';
      const regex = args[i].split('*').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*');
      filters.push({ include, regex: new RegExp(`^${regex}$`) });
    }
  }
  function upload(file, relative = '') {
    let included = true;
    for (const filter of filters) if (filter.regex.test(relative)) included = filter.include;
    if (included && !args.includes('--dryrun')) uploads.push({
      key: relative ? `${destination}/${relative}` : destination,
      body: fs.readFileSync(file).toString('base64'),
      contentType: value('--content-type'),
      cacheControl: value('--cache-control'),
    });
  }
  function visit(directory, prefix = '') {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) visit(file, relative);
      else if (entry.isFile()) upload(file, relative);
    }
  }
  if (operation === 'sync' || args.includes('--recursive')) visit(source);
  else upload(source);
  // Pruning compares the bucket with what this run has just uploaded.
  for (const stored of uploads) if (stored.key !== process.env.AWS_TEST_LOSE_UPLOAD) objects[stored.key] = stored;
  if (uploads.length) fs.writeFileSync(process.env.AWS_TEST_OBJECTS, JSON.stringify(objects));
  record();
}

// Fake only remote authority; local tracked-file and tuple comparisons use git.
// The publisher and its release fence call git for every object, so the
// pass-through is a shell exec of the real git, not a Node process per call;
// only ls-remote runs the Node stub below.
const GIT_PASSTHROUGH = ['diff', 'ls-files', 'cat-file', 'rev-parse', 'rev-list', 'merge-base', 'ls-tree', 'show'];
function gitShim(lsRemoteStub) {
  return [
    '#!/bin/sh',
    'case "$1" in',
    `  ls-remote) exec ${JSON.stringify(process.execPath)} ${JSON.stringify(lsRemoteStub)} "$@" ;;`,
    `  ${GIT_PASSTHROUGH.join('|')}) exec "$TEST_REAL_GIT" "$@" ;;`,
    '  *) echo "Unexpected git command: $*" >&2; exit 1 ;;',
    'esac',
    '',
  ].join('\n');
}

function gitLsRemoteStub() {
  const args = process.argv.slice(2);
  const ref = args.find(arg => arg.startsWith('refs/heads/') || arg.startsWith('refs/tags/'));
  const targets = JSON.parse(process.env.TEST_RELEASE_TARGETS);
  const version = Object.keys(targets).find(version => ref === `refs/tags/v${version}`);
  const target = ref === 'refs/heads/main' ? process.env.TESTED_SHA : targets[version];
  if (!target) throw Error(`Unexpected remote ref: ${ref}`);
  console.log(`${target}\t${ref}`);
}

function ghStub() {
  const fs = require('node:fs');
  const path = require('node:path');
  const args = process.argv.slice(2);
  if (args[0] === 'api') {
    const url = args.find(arg => arg.startsWith('/repos/'));
    let response;
    if (url.includes('/commits/')) response = [{ number: 1, merged_at: '2026-09-14', base: { ref: 'main' } }];
    else if (url.endsWith('/reviews')) response = [{ id: 1, submitted_at: '2026-09-14', state: 'APPROVED',
      commit_id: process.env.RELEASE_SHA, user: { id: 123, login: 'reviewer', type: 'User' } }];
    else if (url.includes('/collaborators/')) response = { permission: 'write', role_name: 'write',
      user: { id: 123, login: 'reviewer', type: 'User' } };
    else response = { number: 1, merged: true, merge_commit_sha: process.env.RELEASE_SHA,
      head: { sha: process.env.RELEASE_SHA }, base: { ref: 'main', repo: { full_name: 'adcontextprotocol/adcp' } },
      user: { id: 456, login: 'author', type: 'User' } };
    console.log(JSON.stringify(args.includes('--slurp') ? [response] : response));
    return;
  }
  const version = JSON.parse(process.env.TEST_VERSIONS).find(v => `v${v}` === args[2]);
  if (args[0] !== 'release' || !version) throw Error(`Unexpected gh command: ${args}`);
  const names = ['tgz', 'tgz.sha256', 'tgz.sig', 'tgz.crt'].map(suffix => `${version}.${suffix}`);
  if (args[1] === 'view') {
    console.log(JSON.stringify({ tagName: `v${version}`, isDraft: false, isPrerelease: true,
      targetCommitish: JSON.parse(process.env.TEST_RELEASE_TARGETS)[version],
      assets: names.map(name => ({ name })) }));
  } else if (args[1] === 'download') {
    const name = names.find(name => name === args[args.indexOf('--pattern') + 1]);
    if (!name) throw Error('Unexpected release asset');
    fs.copyFileSync(path.join('dist/protocol', name), path.join(args[args.indexOf('--dir') + 1], name));
  } else throw Error(`Unexpected release operation: ${args[1]}`);
  fs.appendFileSync(process.env.GH_TEST_LOG, JSON.stringify(args) + '\n');
}

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adcp-cdn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const write = (name, bytes) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), bytes);
  };
  write('scripts/verify-cdn-artifacts-cutover.mjs', fs.readFileSync(path.join(ROOT, 'scripts/verify-cdn-artifacts-cutover.mjs')));
  const executable = (name, stub) => {
    write(`bin/${name}`, `#!${process.execPath}\n(${stub.toString()})();\n`);
    fs.chmodSync(path.join(dir, 'bin', name), 0o755);
  };
  executable('aws', awsStub);
  write('objects.json', '{}');
  write('gh.jsonl', '');
  for (const version of [...VERSIONS, 'latest']) {
    const sourceVersion = version === 'latest' ? VERSIONS.at(-1) : version;
    // Reuse the immutable regression fixtures, without a second checked-in copy.
    write(`dist/compliance/${version}/${ROWS}`, fs.readFileSync(path.join(ROOT, `dist/compliance/${sourceVersion}/${ROWS}`)));
    write(`dist/compliance/${version}/index.json`, JSON.stringify({ version }));
    write(`dist/schemas/${version}/index.json`, '{}');
    for (const suffix of ['tgz', 'tgz.sha256', 'tgz.sig', 'tgz.crt']) write(`dist/protocol/${version}.${suffix}`, 'fixture');
    for (const ext of Object.keys(TYPES).filter(ext => ext !== 'jsonl')) {
      write(`dist/compliance/${version}/nested directory/file.${ext}`, 'fixture\n');
    }
  }
  write('dist/compliance/storyboard-runner-options.js', 'excluded runtime file');
  // The routine deploy republishes the root pointers from the CDN's published
  // version set, so the fixture needs a realistic discovery source and a
  // bucket that already serves an older subset of it. SOURCE_STABLE's newest
  // entry is deliberately absent from the bucket.
  write('dist/schemas/index.json', JSON.stringify(discoverySource(), null, 2));
  write('dist/schemas/latest.json', JSON.stringify({ latest: SOURCE_STABLE[0], latest_stable: SOURCE_STABLE[0],
    channel: 'stable', path: `/schemas/${SOURCE_STABLE[0]}/`, index: `/schemas/${SOURCE_STABLE[0]}/index.json` }, null, 2));
  fs.writeFileSync(path.join(dir, 'objects.json'), JSON.stringify(publishedFixtureObjects()));
  let authority;
  if (FENCED_PUBLICATION) {
    const git = args => execFileSync(REAL_GIT, args, { cwd: dir, encoding: 'utf8', env: {
      ...process.env, GIT_AUTHOR_DATE: '2026-09-14T00:00:00Z', GIT_COMMITTER_DATE: '2026-09-14T00:00:00Z',
      GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
    } }).trim();
    const commit = message => git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false', 'commit', '-qm', message]);
    git(['init', '-q']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'Prior source']);
    const targets = {};
    // Historical tag targets are real, distinct commits. Later main retains
    // their exact versioned trees while adding subsequent releases and latest.
    for (const version of VERSIONS) {
      write('package.json', JSON.stringify({ version }));
      git(['add', 'package.json', `dist/compliance/${version}`, `dist/schemas/${version}`,
        ...['tgz', 'tgz.sha256', 'tgz.sig', 'tgz.crt'].map(suffix => `dist/protocol/${version}.${suffix}`)]);
      commit(`Approved fixture release ${version}`);
      targets[version] = git(['rev-parse', 'HEAD']);
    }
    git(['add', 'dist', 'package.json']);
    commit('Later tested main with mutable artifacts');
    authority = { testedSha: git(['rev-parse', 'HEAD']), targets };
    write('authority.json', JSON.stringify(authority));
    write('bin/git-ls-remote.cjs', `(${gitLsRemoteStub.toString()})();\n`);
    write('bin/git', gitShim(path.join(dir, 'bin', 'git-ls-remote.cjs')));
    fs.chmodSync(path.join(dir, 'bin', 'git'), 0o755);
    executable('gh', ghStub);
    // Untracked files are now tested as a refusal, separately from valid writes.
  }
  return { dir, write, authority };
}

function publish(dir, flags = [], extraEnv = {}) {
  const log = path.join(dir, 'aws.jsonl');
  fs.writeFileSync(log, '');
  const release = FENCED_PUBLICATION ? JSON.parse(fs.readFileSync(path.join(dir, 'authority.json'), 'utf8')) : undefined;
  const version = flags.includes('--version') ? flags[flags.indexOf('--version') + 1] : undefined;
  const authority = FENCED_PUBLICATION ? {
    TESTED_SHA: version ? release.targets[version] : release.testedSha,
    ...(version ? { RELEASE_SHA: release.targets[version] } : {}),
    TEST_RELEASE_TARGETS: JSON.stringify(release.targets),
    PUBLICATION_BRANCH: 'main', TEST_VERSIONS: JSON.stringify(VERSIONS), TEST_REAL_GIT: REAL_GIT,
    GITHUB_REPOSITORY: 'adcontextprotocol/adcp',
    GH_TEST_LOG: path.join(dir, 'gh.jsonl'), RUNNER_TEMP: dir,
  } : {};
  // Each positive publication runs at that release's current tested commit.
  // Publishing an older version from a newer package is a separate refusal.
  if (version) execFileSync(REAL_GIT, ['checkout', '--detach', release.targets[version]], { cwd: dir, stdio: 'pipe' });
  let stdout;
  try {
    stdout = execFileSync('bash', [path.join(ROOT, 'scripts/backfill-cdn-artifacts.sh'),
    '--bucket', 'test-bucket', '--endpoint', 'https://r2.invalid', ...flags], {
    cwd: dir,
    env: { PATH: `${dir}/bin:${runnerPath()}`, AWS_ACCESS_KEY_ID: 'test', AWS_SECRET_ACCESS_KEY: 'test',
      AWS_TEST_LOG: log, AWS_TEST_OBJECTS: path.join(dir, 'objects.json'), ...authority, ...extraEnv },
    encoding: 'utf8',
    });
  } finally {
    if (version) execFileSync(REAL_GIT, ['checkout', '--detach', release.testedSha], { cwd: dir, stdio: 'pipe' });
  }
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse);
  return { stdout, calls, uploads: calls.flatMap(call => call.uploads), deletes: calls.flatMap(call => call.deletes ?? []) };
}

// What a `--version VERSION` publication writes: every committed file of that
// release, at its key, with the release's content type and the immutable
// cache policy. Built from the fixture's dist files, never from observed
// uploads; the per-version publication test pins it to the publisher's writes.
const PROTOCOL_TYPES = {
  '': 'application/gzip',
  '.sha256': 'text/plain; charset=utf-8',
  '.sig': 'application/octet-stream',
  '.crt': 'application/x-pem-file',
};
function versionObjects(dir, version) {
  const object = (key, file, contentType) => [`s3://test-bucket/${key}`, { key: `s3://test-bucket/${key}`,
    body: fs.readFileSync(path.join(dir, file)).toString('base64'), contentType, cacheControl: IMMUTABLE }];
  const tree = (root) => fs.readdirSync(path.join(dir, root), { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.relative(path.join(dir, root), path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
  return Object.fromEntries([
    ...tree(`dist/schemas/${version}`).map(file => object(`schemas/${version}/${file}`, `dist/schemas/${version}/${file}`, TYPES.json)),
    ...tree(`dist/compliance/${version}`).map(file => object(`compliance/${version}/${file}`,
      `dist/compliance/${version}/${file}`, TYPES[path.extname(file).slice(1)])),
    ...Object.entries(PROTOCOL_TYPES).map(([suffix, contentType]) => object(`protocol/${version}.tgz${suffix}`,
      `dist/protocol/${version}.tgz${suffix}`, contentType)),
  ]);
}

/** The bucket as published releases left it: the fixture's objects plus each version's. */
function seedBucket(dir, versions, change = objects => objects) {
  const objects = change({ ...JSON.parse(fs.readFileSync(path.join(dir, 'objects.json'), 'utf8')),
    ...Object.assign({}, ...versions.map(version => versionObjects(dir, version))) });
  fs.writeFileSync(path.join(dir, 'objects.json'), JSON.stringify(objects));
  return objects;
}

function readObjects(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'objects.json'), 'utf8'));
}

// Invariants of every AWS call and compliance upload, whatever the publication.
function assertPublicationShape(dir, { calls, uploads }) {
  for (const call of calls) {
    assert.ok(!call.args.includes('--delete'));
    if (call.args[1] === 'sync') assert.ok(call.args.includes('--size-only'));
    if (call.args.includes('--recursive')) assert.ok(!call.args.includes('--size-only'));
    if (call.args[0] === 's3' && call.uploads.length) assert.ok(call.args.includes('--no-guess-mime-type'));
    if (call.args[1] === 'put-object') assert.equal(call.args[call.args.indexOf('--if-none-match') + 1], '*');
  }
  for (const upload of uploads.filter(upload => upload.key.includes('/compliance/'))) {
    const key = upload.key.replace('s3://test-bucket/', '');
    assert.equal(upload.contentType, TYPES[path.extname(key).slice(1)], key);
    assert.equal(upload.cacheControl, key.startsWith('compliance/latest/') ? REVALIDATE : IMMUTABLE, key);
    assert.deepEqual(Buffer.from(upload.body, 'base64'), fs.readFileSync(path.join(dir, 'dist', key)), key);
  }
  // Existing schema pointers and protocol tuple semantics must stay intact.
  for (const upload of uploads.filter(upload => !upload.key.includes('/compliance/'))) {
    const key = upload.key.replace('s3://test-bucket/', '');
    const immutable = VERSIONS.some(version => key.startsWith(`schemas/${version}/`)
      || (FENCED_PUBLICATION ? key.startsWith(`protocol/${version}.`) : key === `protocol/${version}.tgz`));
    assert.equal(upload.cacheControl, immutable ? IMMUTABLE : REVALIDATE, key);
  }
}

// Each release is published on its own, into a bucket that already holds the
// releases before it, as the release workflow does one version at a time.
for (const [index, version] of VERSIONS.entries()) {
  test(`publishes ${version} with exact bytes and cache policy, and nothing mutable`, { skip: !FENCED_PUBLICATION }, t => {
    const { dir } = fixture(t);
    const before = seedBucket(dir, VERSIONS.slice(0, index));
    const result = publish(dir, ['--version', version, '--skip-latest']);
    assert.ok(result.uploads.length > 0);
    assert.ok(result.uploads.every(upload => upload.key.includes(`/${version}/`) || upload.key.includes(`/${version}.`)));
    const ghCalls = fs.readFileSync(path.join(dir, 'gh.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.ok(ghCalls.every(args => args[2] === `v${version}`), JSON.stringify(ghCalls));
    assert.equal(ghCalls.filter(args => args[1] === 'view').length, 1);
    assert.equal(ghCalls.filter(args => args[1] === 'download').length, 4);
    const compliance = result.uploads.filter(upload => upload.key.includes('/compliance/'));
    const row = compliance.filter(upload => upload.key === `s3://test-bucket/compliance/${version}/${ROWS}`);
    assert.equal(row.length, 1, version);
    assert.equal(sha256(Buffer.from(row[0].body, 'base64')), ROWS_SHA);
    assert.equal(compliance.length, 8);
    assertPublicationShape(dir, result);
    assert.ok(!result.uploads.some(upload => upload.key.includes('/latest')));
    assert.ok(!result.uploads.some(upload => upload.key === 's3://test-bucket/schemas/index.json'));
    // The bucket gains exactly this release's objects, so later tests can seed it.
    assert.deepEqual(readObjects(dir), { ...before, ...versionObjects(dir, version) });
  });
}

test('routine deployment publishes latest and the root pointers from the published releases', { skip: !FENCED_PUBLICATION }, t => {
  const { dir } = fixture(t);
  seedBucket(dir, VERSIONS);
  const result = publish(dir, ['--latest-only']);
  const { uploads } = result;
  assert.ok(uploads.length > 0);
  assert.ok(uploads.every(upload => upload.key.includes('/latest/') || upload.key.includes('/latest.')
    // Routine deployment also refreshes the root discovery pointer.
    || upload.key === 's3://test-bucket/schemas/index.json'));
  assertPublicationShape(dir, result);
  const latest = uploads.filter(upload => upload.key.includes('/compliance/latest/'));
  assert.equal(latest.length, 8);
  assert.equal(uploads.filter(upload => upload.key === `s3://test-bucket/compliance/latest/${ROWS}`).length, 1);
  // #8318: routine deployment is the only step that runs on every main
  // merge, so it must republish the root pointers or they freeze forever.
  const pointer = uploads.filter(upload => upload.key === 's3://test-bucket/schemas/index.json');
  assert.equal(pointer.length, 1);
  const published = JSON.parse(Buffer.from(pointer[0].body, 'base64').toString('utf8'));
  assert.equal(pointer[0].cacheControl, REVALIDATE);
  // Aliases advance to the newest release the bucket actually serves, and
  // never to 3.1.2, which is released in-repo but absent from the CDN.
  assert.equal(published.latest_stable, '3.1.1');
  assert.deepEqual(published.aliases, { v3: '3.1.1', 'v3.1': '3.1.1', 'v3.0': '3.0.9' });
  assert.deepEqual(published.latest_by_minor, { '3.1': '3.1.1', '3.0': '3.0.9' });
  assert.ok(!published.versions.some(entry => entry.version === '3.1.2'));
  // Prereleases the bucket already serves stay listed.
  assert.ok(VERSIONS.every(version => published.versions.some(entry => entry.version === version)));
  const latestPointer = uploads.filter(upload => upload.key === 's3://test-bucket/schemas/latest.json');
  assert.equal(latestPointer.length, 1);
  assert.deepEqual(JSON.parse(Buffer.from(latestPointer[0].body, 'base64').toString('utf8')), {
    latest: '3.1.1', latest_stable: '3.1.1', channel: 'stable',
    path: '/schemas/3.1.1/', index: '/schemas/3.1.1/index.json',
  });
});

// A retry of one release, one publication per test, from the bucket states a
// retry meets: a refused wrong target, one object missing, all present, and
// an object whose bytes differ.
for (const version of VERSIONS) {
  const flags = ['--version', version, '--skip-latest'];
  const key = `s3://test-bucket/compliance/${version}/${ROWS}`;

  test(`current tested ${version} publication with a wrong historical target stops before AWS`, { skip: !FENCED_PUBLICATION }, t => {
    const { dir, authority } = fixture(t);
    assert.equal(new Set(Object.values(authority.targets)).size, VERSIONS.length);
    assert.ok(Object.values(authority.targets).every(target => target !== authority.testedSha));
    assert.throws(() => publish(dir, flags, { RELEASE_SHA: authority.testedSha }), /merge-base|Publication version/);
    assert.equal(fs.readFileSync(path.join(dir, 'aws.jsonl'), 'utf8'), '', 'wrong historical target must stop before AWS');
  });

  test(`current tested ${version} retry creates only the missing JSONL`, { skip: !FENCED_PUBLICATION }, t => {
    const { dir } = fixture(t);
    let complete;
    seedBucket(dir, [version], objects => {
      complete = objects;
      const missing = { ...objects };
      delete missing[key];
      return missing;
    });
    const recovered = publish(dir, flags);
    assert.deepEqual(recovered.uploads, [complete[key]]);
    assert.equal(sha256(Buffer.from(recovered.uploads[0].body, 'base64')), ROWS_SHA);
    assert.deepEqual(readObjects(dir), complete);
  });

  test(`current tested ${version} retry of a complete release creates nothing`, { skip: !FENCED_PUBLICATION }, t => {
    const { dir } = fixture(t);
    const complete = seedBucket(dir, [version]);
    const repeated = publish(dir, flags);
    assert.equal(repeated.uploads.length, 0);
    assert.ok(repeated.calls.some(call => call.args[2]?.endsWith(ROWS)));
    assert.deepEqual(readObjects(dir), complete);
  });

  test(`current tested ${version} retry refuses an existing object with different bytes`, { skip: !FENCED_PUBLICATION }, t => {
    const { dir } = fixture(t);
    const divergent = seedBucket(dir, [version], objects => ({ ...objects,
      [key]: { ...objects[key], body: Buffer.from('existing divergent bytes').toString('base64') } }));
    assert.throws(() => publish(dir, flags), /Immutable object differs/);
    assert.deepEqual(readObjects(dir), divergent);
  });
}

for (const flag of ['--dry-run', '--aws-dry-run']) {
  test(`${flag} enumerates JSONL without uploading`, t => {
    const { dir } = fixture(t);
    const result = publish(dir, [flag]);
    assert.match(result.stdout, /x-ndjson/);
    assert.match(result.stdout, /jsonl/);
    assert.equal(result.uploads.length, 0);
    assert.equal(result.calls.length > 0, flag === '--aws-dry-run');
  });
}

test('all committed semver compliance extensions are supported, including every historical JSONL', () => {
  const files = execFileSync('git', ['ls-files', 'dist/compliance'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
    .trim().split('\n').filter(file => /^dist\/compliance\/\d+\.\d+\.\d+(?:-[\w.-]+)?\//.test(file));
  assert.ok(files.length > 0);
  for (const file of files) assert.ok(Object.hasOwn(TYPES, path.extname(file).slice(1)), `Unsupported compliance artifact: ${file}`);
  for (const version of VERSIONS) {
    const file = `dist/compliance/${version}/${ROWS}`;
    assert.ok(files.includes(file));
    assert.equal(sha256(fs.readFileSync(path.join(ROOT, file))), ROWS_SHA);
    const bundled = execFileSync('tar', ['-xOf', `dist/protocol/${version}.tgz`, `adcp-${version}/compliance/${ROWS}`], { cwd: ROOT });
    assert.equal(sha256(bundled), ROWS_SHA, `${version} bundle preserves the same fixture`);
  }
});

async function verify(t, dir, versions, change = () => {}) {
  const requested = [];
  // Build responses from trusted fixture paths before accepting requests.
  // A request only selects a map entry; it never becomes a filesystem path.
  const responses = new Map();
  function preload(directory, prefix = '') {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      const url = `${prefix}/${encodeURIComponent(entry.name)}`;
      if (entry.isDirectory()) preload(file, url);
      else if (entry.isFile()) responses.set(url, fs.readFileSync(file));
    }
  }
  preload(path.join(dir, 'dist'));
  const server = http.createServer((req, res) => {
    requested.push(req.url);
    let body = responses.get(req.url) ?? Buffer.from('{}');
    res.setHeader('content-type', TYPES[path.extname(req.url).slice(1)] ?? 'application/json');
    res.setHeader('cache-control', IMMUTABLE);
    const replacement = change(req, res, body);
    if (replacement !== undefined) body = replacement;
    res.end(body);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const args = [path.join(dir, 'scripts/verify-cdn-artifacts-cutover.mjs'), '--candidate', url,
    '--reference', versions ? 'http://127.0.0.1:1' : url,
    ...(versions ?? []).flatMap(version => ['--compliance-version', version])];
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: dir });
    let output = '';
    child.stdout.on('data', data => { output += data; });
    child.stderr.on('data', data => { output += data; });
    child.on('error', reject);
    child.on('close', code => resolve({ code, output }));
  });
  return { ...result, requested };
}

test('default cutover verification enumerates all nested compliance files without an extension allowlist', async t => {
  const { dir, write } = fixture(t);
  write('dist/compliance/3.2.0-rc.3/nested directory/future.csv', 'future extension');
  const result = await verify(t, dir);
  assert.equal(result.code, 0, result.output);
  for (const version of VERSIONS) assert.ok(result.requested.includes(`/compliance/${version}/${ROWS}`));
  assert.ok(result.requested.includes('/compliance/3.2.0-rc.3/nested%20directory/future.csv'));
  assert.ok(!result.requested.includes('/compliance/storyboard-runner-options.js'));
});

test('scoped verification checks all four omissions against local bytes without remote discovery', async t => {
  const { dir } = fixture(t);
  const result = await verify(t, dir, VERSIONS);
  assert.equal(result.code, 0, result.output);
  assert.equal(result.requested.length, 32);
  for (const version of VERSIONS) assert.ok(result.requested.includes(`/compliance/${version}/${ROWS}`));
});

for (const defect of ['missing', 'redirect', 'bytes', 'content-type', 'cache-control']) {
  test(`verification fails on JSONL ${defect}`, async t => {
    const { dir } = fixture(t);
    const result = await verify(t, dir, VERSIONS, (req, res, body) => {
      if (!req.url.endsWith('.jsonl')) return;
      if (defect === 'missing') { res.statusCode = 404; return 'Not Found'; }
      if (defect === 'redirect') { res.statusCode = 302; res.setHeader('location', '/compliance/latest/' + ROWS); }
      if (defect === 'bytes') return Buffer.concat([body, Buffer.from('\n')]);
      if (defect === 'content-type') res.setHeader('content-type', 'application/json');
      if (defect === 'cache-control') res.setHeader('cache-control', REVALIDATE);
    });
    assert.equal(result.code, 1, result.output);
    for (const version of VERSIONS) assert.ok(result.output.includes(`/compliance/${version}/${ROWS}`), result.output);
  });
}

test('matching remote errors cannot pass cutover verification', async t => {
  const { dir } = fixture(t);
  const result = await verify(t, dir, undefined, (req, res) => {
    if (req.url === '/protocol/latest.tgz') { res.statusCode = 404; return 'Not Found'; }
  });
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /expected successful content, got 404/);
});

test('scoped verification refuses missing local versions and path traversal', async t => {
  const { dir } = fixture(t);
  for (const version of ['3.2.0-rc.99', '../3.2.0-rc.3']) {
    const result = await verify(t, dir, [version]);
    assert.equal(result.code, 1, result.output);
    assert.equal(result.requested.length, 0);
  }
});


test('version-scoped publication refuses an untracked compliance file before AWS writes', { skip: !FENCED_PUBLICATION }, t => {
  const { dir, write } = fixture(t);
  const version = VERSIONS.at(-1);
  write(`dist/compliance/${version}/untracked.jsonl`, 'untracked');
  assert.throws(() => publish(dir, ['--version', version, '--skip-latest']), /Uncommitted publication file/);
  assert.equal(fs.readFileSync(path.join(dir, 'aws.jsonl'), 'utf8'), '');
});

// Schemas removed from main must stop being served at /schemas/latest/, and
// nothing else in the bucket may ever be deleted by a routine deploy.
const STALE = 's3://test-bucket/schemas/latest/enums/removed.json';
function pruneFixture(t, { built = 30, extra = [STALE] } = {}) {
  const context = fixture(t);
  const objectsFile = path.join(context.dir, 'objects.json');
  for (let i = 0; i < built; i++) context.write(`dist/schemas/latest/core/kept-${i}.json`, '{}');
  const objects = JSON.parse(fs.readFileSync(objectsFile, 'utf8'));
  for (const key of extra) objects[key] = { key, body: '', contentType: 'x', cacheControl: 'x' };
  fs.writeFileSync(objectsFile, JSON.stringify(objects));
  return { ...context, bucket: () => JSON.parse(fs.readFileSync(objectsFile, 'utf8')) };
}

test('routine deploy deletes only removed schemas/latest files, after every upload', t => {
  const protectedKeys = ['schemas/3.1.1/enums/removed.json', 'schemas/latest.json', 'schemas/latest-old/a.json',
    'schemas/latest/notes.txt', 'compliance/latest/removed.json', 'protocol/latest.tgz.old'].map(key => `s3://test-bucket/${key}`);
  const { dir, bucket } = pruneFixture(t, { extra: [STALE, 's3://test-bucket/schemas/latest/tmp/odd "name" é.json', ...protectedKeys] });
  const result = publish(dir, ['--latest-only']);
  assert.deepEqual(result.deletes, ['schemas/latest/enums/removed.json', 'schemas/latest/tmp/odd "name" é.json']);
  const after = bucket();
  for (const key of protectedKeys) assert.ok(Object.hasOwn(after, key), key);
  assert.ok(Object.hasOwn(after, 's3://test-bucket/schemas/latest/core/kept-0.json'));
  const lastUpload = result.calls.findLastIndex(call => call.uploads.length);
  assert.ok(result.calls.findIndex(call => call.deletes) > lastUpload);
  assert.equal(publish(dir, ['--latest-only']).deletes.length, 0, 'a second run has nothing to delete');
});

test('versioned publication and dry runs never delete', t => {
  const { dir, bucket } = pruneFixture(t);
  const version = VERSIONS.at(-1);
  if (FENCED_PUBLICATION) assert.equal(publish(dir, ['--version', version, '--skip-latest']).deletes.length, 0);
  assert.match(publish(dir, ['--latest-only', '--dry-run']).stdout, /Would delete schemas\/latest/);
  const preview = publish(dir, ['--latest-only', '--aws-dry-run']);
  assert.match(preview.stdout, /schemas\/latest\/enums\/removed\.json/);
  assert.equal(preview.deletes.length, 0);
  assert.ok(Object.hasOwn(bucket(), STALE));
});

test('an implausibly large deletion removes nothing and warns without failing the deploy', t => {
  const extra = Array.from({ length: 10 }, (_, i) => `s3://test-bucket/schemas/latest/gone-${i}.json`);
  const { dir, bucket } = pruneFixture(t, { extra });
  const result = publish(dir, ['--latest-only']);
  assert.match(result.stdout, /::warning::10 of \d+ files/);
  assert.equal(result.deletes.length, 0);
  assert.ok(extra.every(key => Object.hasOwn(bucket(), key)));
});

test('an incomplete upload or a storage error stops the prune and fails the deploy', t => {
  const { dir, bucket } = pruneFixture(t);
  assert.throws(() => publish(dir, ['--latest-only'], { AWS_TEST_LOSE_UPLOAD: 's3://test-bucket/schemas/latest/core/kept-3.json' }),
    /not in the bucket/);
  assert.ok(Object.hasOwn(bucket(), STALE));
  assert.throws(() => publish(dir, ['--latest-only'], { AWS_TEST_DELETE_ERROR: '1' }), /R2 deletion errors/);
});

test('the prune planner refuses keys outside schemas/latest and partial listings', () => {
  const { planPrune } = require('../scripts/plan-latest-schema-prune.cjs');
  const local = new Set(['schemas/latest/index.json']);
  const listing = keys => ({ Contents: keys.map(Key => ({ Key })) });
  assert.throws(() => planPrune({ listing: listing(['schemas/latest/index.json', 'schemas/4.0.0/index.json']), local }), /outside/);
  assert.throws(() => planPrune({ listing: { ...listing(['schemas/latest/index.json']), IsTruncated: true }, local }), /Incomplete/);
  assert.throws(() => planPrune({ listing: listing([]), local: new Set() }), /no schemas\/latest\/index\.json/);
});
