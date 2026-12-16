#!/usr/bin/env node
'use strict';

/**
 * Schema equivalence check: proves what a schema change does to the set of
 * valid payloads. See scripts/schema-equivalence/README.md.
 *
 *   node scripts/schema-equivalence/cli.cjs [--base REF] [--head REF] [options]
 *   node scripts/schema-equivalence/cli.cjs verify-build
 *   node scripts/schema-equivalence/cli.cjs oneof [--ref REF | --dir DIR] [--report-only]
 *
 * Exit status: 0 pass, 1 check failed, 2 usage or tool error.
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { loadFromRef, loadFromDir, git } = require('./lib/tree.cjs');
const { compare } = require('./lib/compare.cjs');
const yaml = require('js-yaml');
const { loadManifest, parseManifest, matchManifest, skeleton } = require('./lib/manifest.cjs');
const { collectCorpus, differential, explainChanges, sitesFromEntries, probeValues, TreeValidator } = require('./lib/corpus.cjs');
const { generateWitnesses } = require('./lib/witness.cjs');
const { formatText } = require('./lib/report.cjs');
const { checkOneOf, formatOneOf } = require('./lib/oneof.cjs');
const { checkChain, chainReport } = require('./lib/chain.cjs');

// The repository whose refs are compared; --repo changes it (tests use a scratch repository).
let REPO = path.resolve(__dirname, '..', '..');
const DELTA_DIR = '.schema-deltas';

const USAGE = `Usage: node scripts/schema-equivalence/cli.cjs [verify-build | oneof] [options]

Compare the published schema roots at two refs (or two directories).

  --base REF            base ref (default: merge base of origin/main and HEAD)
  --head REF            head ref (default: HEAD)
  --base-dir DIR        compare directories instead; DIR plays static/schemas/source
  --head-dir DIR
  --dist-dir DIR        directory mode: plays dist/schemas for pinned refs
  --manifest FILE|auto  pass only if the differences equal this delta manifest;
                        "auto" uses the ${DELTA_DIR}/*.yaml files the head adds or changes
  --write-manifest FILE write a manifest skeleton for the current differences
  --no-rules            skip the class 2 rewrite rules
  --corpus              corpus differential for the roots that differ
  --corpus-all          corpus differential for every bound instance (cross-check)
  --corpus-dir DIR      directory mode: corpus files { "schema": "rel#ptr", "instance": ... }
                        or { "probe": ... } (a document of unbound values)
  --witness             generate one witness payload per manifest entry
  --json FILE           write the JSON report (- for stdout)
  --quiet               no text report
  --repo DIR            the git repository to read refs from (default: this one)

verify-build: compare static/schemas/source with dist/schemas/latest and
dist/schemas/latest/bundled (run \`npm run build:schemas\` first).

oneof: prove or refute every oneOf the published roots reach, at one ref.
  Each oneOf is P (branches proved disjoint), W (a payload that matches two or
  more branches, confirmed by Ajv), or U (undecided). Exits 1 on any W or U.
  --ref REF             the ref to check (default: HEAD)
  --dir DIR             check a directory instead; DIR plays static/schemas/source
  --report-only         print the results and exit 0
  --json FILE           write the JSON report (- for stdout)`;

function displayPath(f) {
  const rel = path.relative(REPO, f);
  return rel.startsWith('..') ? f : rel;
}

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function rootIds(tree, out) {
  for (const [rel, doc] of tree.files) if (doc && typeof doc.$id === 'string') out.set(rel, doc.$id);
}

function changedDeltaFiles(base, head) {
  const out = git(REPO, ['diff', '--name-only', '--diff-filter=AM', `${base}`, `${head}`, '--', DELTA_DIR]).toString('utf8');
  return out.split('\n').filter(f => /\.ya?ml$/.test(f));
}

/**
 * Directory-mode corpus: { "schema": "rel#ptr", "instance": ... } files are
 * bound instances; { "probe": ... } files are documents of unbound values.
 */
function loadDirCorpus(dir) {
  const bound = [];
  const probeDocs = [];
  for (const name of fs.readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const doc = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    if (typeof doc.schema === 'string') bound.push({ source: 'fixture', schema: doc.schema.includes('#') ? doc.schema : `${doc.schema}#`, label: name, instance: doc.instance });
    else if (doc.probe !== undefined) probeDocs.push({ label: name, doc: doc.probe });
    else throw new Error(`${name}: expected "schema" with "instance", or "probe"`);
  }
  return { bound, probes: probeValues(probeDocs) };
}

/**
 * Every manifest line with the difference entries it matched: from the range
 * as a whole and, for a series checked commit by commit, from each commit.
 */
function matchedLines(rangeMatch, chain) {
  const out = rangeMatch ? [...rangeMatch.matched] : [];
  if (chain) for (const s of chain.steps) if (!s.merge && s.match) out.push(...s.match.matched);
  return out;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      base: { type: 'string' },
      head: { type: 'string' },
      'base-dir': { type: 'string' },
      'head-dir': { type: 'string' },
      'dist-dir': { type: 'string' },
      manifest: { type: 'string' },
      'write-manifest': { type: 'string' },
      'no-rules': { type: 'boolean', default: false },
      corpus: { type: 'boolean', default: false },
      'corpus-all': { type: 'boolean', default: false },
      'corpus-dir': { type: 'string' },
      witness: { type: 'boolean', default: false },
      json: { type: 'string' },
      quiet: { type: 'boolean', default: false },
      repo: { type: 'string' },
      ref: { type: 'string' },
      dir: { type: 'string' },
      'report-only': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  if (values.repo) REPO = path.resolve(values.repo);
  const mode = positionals[0] || 'check';
  if (!['check', 'verify-build', 'oneof'].includes(mode)) fail(`unknown command ${mode}\n\n${USAGE}`);
  if (mode === 'oneof') return oneofMode(values);

  let base;
  let head;
  let pairs;
  let refs = null;
  if (mode === 'verify-build') {
    const built = path.join(REPO, 'dist', 'schemas', 'latest');
    if (!fs.existsSync(built)) fail('dist/schemas/latest does not exist; run `npm run build:schemas` first');
    base = loadFromDir(path.join(REPO, 'static', 'schemas', 'source'), path.join(REPO, 'dist', 'schemas'));
    head = loadFromDir(built, path.join(REPO, 'dist', 'schemas'));
    const { rootFiles } = require('./lib/compare.cjs');
    pairs = [];
    for (const rel of rootFiles(base)) {
      pairs.push({ name: rel, baseRel: rel, headRel: head.files.has(rel) ? rel : `missing/${rel}` });
      if (head.files.has(`bundled/${rel}`)) pairs.push({ name: `bundled/${rel}`, baseRel: rel, headRel: `bundled/${rel}` });
    }
  } else if (values['base-dir'] || values['head-dir']) {
    if (!values['base-dir'] || !values['head-dir']) fail('--base-dir and --head-dir go together');
    base = loadFromDir(path.resolve(values['base-dir']), values['dist-dir'] && path.resolve(values['dist-dir']));
    head = loadFromDir(path.resolve(values['head-dir']), values['dist-dir'] && path.resolve(values['dist-dir']));
  } else {
    const headRef = values.head || 'HEAD';
    const baseRef = values.base || git(REPO, ['merge-base', 'origin/main', headRef]).toString('utf8').trim();
    base = loadFromRef(REPO, baseRef);
    head = loadFromRef(REPO, headRef);
    refs = { base: base.commit, head: head.commit };
  }

  const result = compare(base, head, { rules: !values['no-rules'], pairs });
  const ids = new Map();
  rootIds(base, ids);
  rootIds(head, ids);
  for (const list of [result.entries, result.entriesWithoutRules, result.info]) {
    for (const e of list) e.root_id = ids.get(e.root) || `/schemas/${e.root}`;
  }

  const report = {
    base: { label: base.label, commit: base.commit },
    head: { label: head.label, commit: head.commit },
    compare: result,
    failures: [],
  };

  if (result.problems.length) report.failures.push(`${result.problems.length} unresolved or invalid schema locations`);

  let manifest = null;
  let chain = null;
  let chainMs = null;
  let rangeMatch = null;
  if (values.manifest) {
    let files;
    if (values.manifest === 'auto') {
      if (!refs) fail('--manifest auto needs git refs');
      files = changedDeltaFiles(refs.base, refs.head).map(f => path.join(REPO, f));
    } else files = [path.resolve(values.manifest)];
    const changes = [];
    for (const f of files) {
      // "auto" names files of the head ref: read them from its git objects,
      // so the head does not have to be checked out.
      const m = values.manifest === 'auto'
        ? parseManifest(yaml.load(git(REPO, ['show', `${refs.head}:${path.relative(REPO, f).split(path.sep).join('/')}`]).toString('utf8')), `${refs.head}:${path.relative(REPO, f)}`)
        : loadManifest(f);
      for (const c of m.changes) changes.push({ ...c, index: changes.length, file: displayPath(f) });
    }
    manifest = { changes, label: files.join(', ') };
    const match = matchManifest(result.entries, manifest);
    rangeMatch = match;
    report.manifest = { files: files.map(displayPath), ...match };
    // A range of several commits whose lines do not match the range as a
    // whole: compose them commit by commit (lib/chain.cjs).
    if (!match.ok && values.manifest === 'auto') {
      const t0 = Date.now();
      chain = checkChain({
        repo: REPO,
        base: refs.base,
        head: refs.head,
        files: files.map(f => path.relative(REPO, f).split(path.sep).join('/')),
        changes: changes.map(c => ({ ...c, file: path.relative(REPO, path.resolve(REPO, c.file)).split(path.sep).join('/') })),
        dir: DELTA_DIR,
        rules: !values['no-rules'],
      });
      if (chain) report.manifest = { files: files.map(displayPath), ...chainReport(chain, match) };
      chainMs = Date.now() - t0;
    }
    if (!report.manifest.ok) report.failures.push(chain ? 'a commit\'s differences do not equal its manifest' : 'the differences do not equal the manifest');
  } else if (result.entries.length) {
    report.failures.push(`${result.entries.length} undeclared difference entries`);
  }

  if (values['write-manifest']) fs.writeFileSync(values['write-manifest'], skeleton(result.entries));

  let corpus = null;
  let validators = null;
  const getValidators = () => validators || (validators = { base: new TreeValidator(base), head: new TreeValidator(head) });
  const timings = { compare_ms: result.timings.total_ms };
  if (chainMs !== null) timings.chain_ms = chainMs;
  if ((values.corpus && result.changedRoots.length) || values['corpus-all']) {
    const t0 = Date.now();
    if (refs) corpus = collectCorpus({ repo: REPO, commit: refs.head, baseTree: base, headTree: head });
    else {
      // Directory mode: the non-schema corpus comes from this repository's HEAD.
      corpus = collectCorpus({ repo: REPO, commit: git(REPO, ['rev-parse', 'HEAD']).toString('utf8').trim(), baseTree: base, headTree: head });
      if (values['corpus-dir']) {
        const dirCorpus = loadDirCorpus(path.resolve(values['corpus-dir']));
        corpus.bound.push(...dirCorpus.bound);
        corpus.probes.push(...dirCorpus.probes);
      }
    }
    timings.corpus_collect_ms = Date.now() - t0;
    report.corpus = await differential({
      baseTree: base,
      headTree: head,
      corpus,
      changedRoots: result.changedRoots,
      sites: sitesFromEntries(result.entries, { base, head }),
      all: values['corpus-all'],
      validators: getValidators(),
    });
    timings.corpus_ms = Date.now() - t0;
    // A verdict change in the direction a manifest line declares, in that
    // line's schema, is expected; any other change fails.
    if (manifest) explainChanges(report.corpus.changes, matchedLines(rangeMatch, chain));
    const realChanges = report.corpus.changes.filter(ch => !ch.negative && !ch.explained_by);
    if (realChanges.length) report.failures.push(`${realChanges.length} corpus instances change verdict and no manifest line explains them`);
  } else if (values.corpus) {
    report.corpus_skipped = 'no root differs, so no corpus instance can change verdict';
  }

  if (values.witness) {
    if (!manifest) fail('--witness needs --manifest');
    const t0 = Date.now();
    if (chain) {
      // A line that matches the range's differences on its own gets its
      // witness from the range, with one pair of validators for every such
      // line. The others, and any line the range search does not confirm,
      // get theirs from the commit that declares it.
      const results = new Map();
      const atRange = manifest.changes.filter(c => rangeMatch.matched.some(m => m.change.index === c.index));
      if (atRange.length) {
        const found = await generateWitnesses({ baseTree: base, headTree: head, manifest: { changes: atRange }, match: rangeMatch, corpus, validators: getValidators() });
        for (const w of found) if (w.ok) results.set(w.index, { ...w, from: w.from || 'range' });
      }
      for (const s of chain.steps) {
        if (s.merge || !s.lines.length || s.lines.every(l => results.has(l.index))) continue;
        const stepBase = loadFromRef(REPO, s.parent);
        const stepHead = loadFromRef(REPO, s.commit);
        const found = await generateWitnesses({
          baseTree: stepBase,
          headTree: stepHead,
          manifest: { changes: s.lines },
          match: s.match,
          corpus,
          // Only the roots a line reaches get compiled.
          validators: { base: new TreeValidator(stepBase, { lazy: true }), head: new TreeValidator(stepHead, { lazy: true }) },
        });
        for (const w of found) if (!results.has(w.index)) results.set(w.index, { ...w, from: w.from || s.commit });
      }
      for (const c of chain.unowned) results.set(c.index, { index: c.index, direction: c.direction, ok: false, payloads: [], reason: 'no commit of the range adds or changes its manifest file' });
      report.witnesses = [...results.values()].sort((a, b) => a.index - b.index);
    } else report.witnesses = await generateWitnesses({ baseTree: base, headTree: head, manifest, match: report.manifest, corpus, validators: getValidators() });
    timings.witness_ms = Date.now() - t0;
    const missing = report.witnesses.filter(w => !w.ok);
    if (missing.length) report.failures.push(`${missing.length} manifest entries without a verified witness`);
  }

  report.timings = timings;
  report.ok = report.failures.length === 0;
  if (values.json) {
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (values.json === '-') process.stdout.write(text);
    else fs.writeFileSync(values.json, text);
  }
  if (!values.quiet) process.stdout.write(`${formatText(report)}\n`);
  return report.ok ? 0 : 1;
}

/** The oneof command: every reachable oneOf at one ref, proved (P), witnessed (W), or undecided (U). */
async function oneofMode(values) {
  if (values.ref && values.dir) fail('--ref and --dir are exclusive');
  const tree = values.dir
    ? loadFromDir(path.resolve(values.dir), values['dist-dir'] && path.resolve(values['dist-dir']))
    : loadFromRef(REPO, values.ref || 'HEAD');
  const t0 = Date.now();
  const result = await checkOneOf(tree);
  const report = { command: 'oneof', label: tree.label, commit: tree.commit, ...result, ms: Date.now() - t0 };
  report.ok = result.counts.W === 0 && result.counts.U === 0 && result.problems.length === 0;
  if (values.json) {
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (values.json === '-') process.stdout.write(text);
    else fs.writeFileSync(values.json, text);
  }
  if (!values.quiet) process.stdout.write(`${formatOneOf(report)}\n`);
  if (result.problems.length) process.stderr.write(`${result.problems.length} unresolved or invalid schema locations\n`);
  return report.ok || values['report-only'] ? 0 : 1;
}

// Set the exit code instead of calling process.exit(), which drops whatever a
// pipe has not yet taken of a large `--json -` report.
main().then((code) => {
  process.exitCode = code;
}, (err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exitCode = 2;
});
