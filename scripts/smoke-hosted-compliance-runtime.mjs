import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appRoot = process.env.HOSTED_COMPLIANCE_SMOKE_APP_ROOT || '/app';
const manifestPath = path.join(
  appRoot,
  'static',
  'compliance',
  'published-versions.json',
);
const servicePath = pathToFileURL(
  path.join(appRoot, 'dist/services/hosted-compliance-version.js'),
).href;

assert.ok(fs.existsSync(manifestPath), 'The runtime image must contain the compliance publication manifest');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
assert.equal(manifest.schema_version, 1);
assert.ok(
  Array.isArray(manifest.published_versions) && manifest.published_versions.length > 0,
  'The compliance publication manifest must contain published_versions',
);

// hosted-compliance-version resolves repository-relative paths from cwd.
process.chdir(appRoot);
const {
  hostedComplianceOptions,
  hostedComplianceTarget,
  isRetiredSupersededPrerelease,
  resolveHostedComplianceVersion,
  SupersededComplianceTargetError,
} = await import(servicePath);

const { loadComplianceIndex, listAllComplianceStoryboards } = await import('@adcp/sdk/testing');

// scripts/prune-runtime-artifacts.cjs leaves superseded prereleases out of the
// image. Each must be refused by name, pointing at its GA line and the CDN.
const retired = [];
for (const version of manifest.published_versions) {
  if (isRetiredSupersededPrerelease(version)) {
    const ga = version.replace(/-(?:beta|rc)\.\d+$/, '');
    assert.ok(manifest.published_versions.includes(ga), `${version} left the image before its GA ${ga} was published`);
    assert.throws(() => hostedComplianceTarget(version), (error) => {
      assert.ok(error instanceof SupersededComplianceTargetError, `${version} must be refused as superseded`);
      for (const text of [
        version,
        'superseded prerelease',
        `"${ga.split('.').slice(0, 2).join('.')}"`,
        `https://adcontextprotocol.org/schemas/${version}/`,
        `https://adcontextprotocol.org/compliance/${version}/`,
      ]) {
        assert.ok(error.message.includes(text), `${version} refusal must mention ${text}: ${error.message}`);
      }
      return true;
    });
    retired.push(version);
    continue;
  }
  assert.equal(resolveHostedComplianceVersion(version), version);
  const target = hostedComplianceTarget(version);
  assert.equal(target.version, version);
  const options = hostedComplianceOptions(target);
  assert.equal(options.version, version);
  assert.ok(loadComplianceIndex(options), `SDK cannot load compliance index ${version}`);
  assert.ok(listAllComplianceStoryboards(options).length > 0, `SDK cannot load hosted storyboards ${version}`);
  assert.ok(
    fs.existsSync(path.join(options.complianceDir, 'index.json')),
    `Missing hosted compliance bundle ${version}`,
  );
  assert.ok(
    fs.existsSync(path.join(options.schemaRoot, 'index.json')),
    `Missing hosted schema bundle ${version}`,
  );
}

console.log(
  `Hosted compliance runtime smoke passed: ${manifest.published_versions.length - retired.length} published versions graded; `
    + `${retired.length} superseded prereleases refused (${retired.join(', ') || 'none'}).`,
);
