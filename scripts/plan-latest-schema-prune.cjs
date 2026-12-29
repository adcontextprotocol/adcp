#!/usr/bin/env node
// Decide which objects under schemas/latest/ no longer exist in this build.
//
// Uploading never removes anything, so a schema deleted from main kept being
// served at /schemas/latest/ forever. backfill-cdn-artifacts.sh runs this after
// a --latest-only upload and deletes exactly the keys it names.
//
// Every key is matched against schemas/latest/**.json here, whatever the caller
// listed, so no released version can be selected.
const fs = require('node:fs');
const path = require('node:path');

const PREFIX = 'schemas/latest/';
// A build that lost part of its tree must not empty the public one. Above this
// share of the served files, delete nothing and say so.
const MAX_SHARE = 0.1;
const BATCH = 1000; // DeleteObjects limit

function localKeys(root) {
  const keys = new Set();
  (function walk(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(path.join(dir, entry.name), `${prefix}${entry.name}/`);
      else if (entry.isFile() && entry.name.endsWith('.json')) keys.add(prefix + entry.name);
    }
  })(root, PREFIX);
  return keys;
}

function planPrune({ listing, local, uploaded = true }) {
  if (listing.IsTruncated) throw new Error('Incomplete schemas/latest/ listing; refusing to delete anything.');
  const keys = (listing.Contents ?? []).map(object => object.Key);
  const foreign = keys.filter(key => !key.startsWith(PREFIX));
  if (foreign.length) throw new Error(`Listing contains keys outside ${PREFIX}: ${foreign[0]}`);
  if (!local.has(`${PREFIX}index.json`)) throw new Error('This build has no schemas/latest/index.json; refusing to delete anything.');
  const served = new Set(keys);
  if (uploaded) {
    // The upload has just finished, so a gap means the two trees are not comparable.
    const missing = [...local].filter(key => !served.has(key));
    if (missing.length) throw new Error(`${missing.length} built schema(s) are not in the bucket (first: ${missing[0]}); refusing to delete anything.`);
  }
  const json = keys.filter(key => key.endsWith('.json'));
  const stale = json.filter(key => !local.has(key)).sort();
  return { stale, served: json.length, overLimit: stale.length > json.length * MAX_SHARE };
}

function main([command, ...argv]) {
  const option = name => argv[argv.indexOf(name) + 1];
  if (command === 'plan') {
    const { stale, served, overLimit } = planPrune({
      listing: JSON.parse(fs.readFileSync(option('--listing'), 'utf8')),
      local: localKeys(option('--root')),
      uploaded: !argv.includes('--not-uploaded'),
    });
    if (overLimit) {
      console.log(`::warning::${stale.length} of ${served} files under ${PREFIX} are not in this build, above the ${MAX_SHARE * 100}% limit. Nothing was deleted. If that many schemas really were removed, raise MAX_SHARE in scripts/plan-latest-schema-prune.cjs.`);
    } else {
      console.log(`${stale.length} of ${served} files under ${PREFIX} are no longer in this build.`);
    }
    for (const key of stale) console.log(`  ${key}`);
    if (overLimit) return;
    for (let start = 0; start < stale.length; start += BATCH) {
      fs.writeFileSync(path.join(option('--out-dir'), `delete-${start / BATCH}.json`), JSON.stringify({
        Objects: stale.slice(start, start + BATCH).map(Key => ({ Key })), Quiet: true }));
    }
  } else if (command === 'check-result') {
    // With Quiet, a fully successful delete returns no body at all.
    const body = fs.readFileSync(option('--result'), 'utf8').trim();
    const errors = body ? JSON.parse(body).Errors ?? [] : [];
    if (errors.length) throw new Error(`R2 deletion errors: ${JSON.stringify(errors)}`);
  } else throw new Error(`Unknown command: ${command}`);
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exit(1); }
}

module.exports = { planPrune, MAX_SHARE };
