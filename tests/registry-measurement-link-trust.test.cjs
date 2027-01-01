const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

const registryDoc = fs.readFileSync(path.join(__dirname, '..', 'docs/registry/index.mdx'), 'utf8');
const measurementSection = registryDoc.slice(
  registryDoc.indexOf('#### Measurement-vendor discovery'),
  registryDoc.indexOf('#### Creative-agent discovery')
);

test('measurement catalog links have distinct documented trust semantics', () => {
  // The Meaning cells render from the schema descriptions; the trust column is the page's own.
  const row = (field) => measurementSection.split('\n').find((line) => line.startsWith(`| \`${field}\` |`));
  const trust = (field) => {
    const line = row(field);
    assert.ok(line, `${field} has a row in the measurement trust tables`);
    return line.split('|').slice(-2)[0].trim();
  };
  assert.match(row('methodology_url'), /vendor's full methodology documentation/);
  assert.match(row('standard_reference'), /published standard this metric IMPLEMENTS/);
  assert.match(row('evidence_url'), /vendor-supplied/);
  assert.match(trust('methodology_url'), /reviewed the methodology/);
  assert.match(trust('standard_reference'), /conforms to the standard or holds accreditation/);
  assert.match(trust('evidence_url'), /valid, current, or independently verified/);
  assert.match(measurementSection, /separate, explicit attestation or verification state/);
  assert.match(measurementSection, /Enrollment, catalog caching, a plausible accreditor name, and an `evidence_url` alone do not establish that state/);
});

test('measurement link guidance covers safe rendering and retrieval', () => {
  assert.match(measurementSection, /clickable links only for HTTPS destinations/);
  assert.match(measurementSection, /target="_blank"` with `rel="noopener noreferrer"/);
  assert.match(measurementSection, /rather than interpolating catalog values through `innerHTML`/);
  assert.match(measurementSection, /blocking private, loopback, link-local, and metadata-service destinations/);
  assert.match(measurementSection, /does not repeat them in a top-level `_meta` path list or per-value provenance flag/);
});
