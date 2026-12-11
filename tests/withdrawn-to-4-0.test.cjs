/**
 * Contract test for the 3.3 features withdrawn to 4.0 (adcp#8501).
 *
 * commercial-terms was held closed until 4.0 (DR-0036), so definition pins,
 * purchase rights and installment selection left 3.3. 4.0 opens the terms and
 * restores them as ordinary optional properties (DR-0040); their own tests
 * cover the schemas. This test checks that the 3.3 release story and the 4.0
 * registry still say what was withdrawn and where the designs went.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..');
const readDoc = (relative) => fs.readFileSync(path.join(ROOT, 'docs', relative), 'utf8');

test('the release story says what was withdrawn, from which beta, and why', () => {
  const migration = readDoc('reference/migration/3-2-to-3-3.mdx');
  const whatsNew = readDoc('reference/whats-new-in-3-3.mdx');
  const notes = readDoc('reference/release-notes.mdx');
  const beta = readDoc('reference/3-3-beta.mdx');

  for (const [name, page] of Object.entries({ migration, whatsNew, notes, beta })) {
    assert.match(page, /adcp#8501|issues\/8501/, `${name} cites the decision`);
    assert.match(page, /commercial[-_]terms/, `${name} names the closed schema`);
    assert.match(page, /definition pins/i, `${name} names definition pins`);
    assert.match(page, /purchase rights/i, `${name} names purchase rights`);
    assert.match(page, /installment selection/i, `${name} names installment selection`);
    assert.match(page, /4\.0/, `${name} says the features are planned for 4.0`);
  }
  assert.match(migration, /### Purchase rights \(published in beta\.1, removed after beta\.1\)/);
  assert.match(notes, /published in `3\.3\.0-beta\.0` and `3\.3\.0-beta\.1`, removed after beta\.1/);
  assert.match(notes, /Purchase rights \(#8101\), published in `3\.3\.0-beta\.1`/);
  // The 3.3 prerelease history groups the withdrawals under one section.
  assert.match(beta, /^## What left 3\.3 during the prereleases$/m);
  assert.match(beta, /^### Withdrawn after beta\.1$/m);
});

test('the 4.0 registry and migration page keep the designs', () => {
  const registry = yaml.load(fs.readFileSync(
    path.join(ROOT, 'static/compliance/source/universal/v4-compatibility.yaml'), 'utf8'));
  const migration = readDoc('reference/migration/v4-compatibility.mdx');
  const expected = {
    definition_pins_required_in_4_0: 7660,
    purchase_rights_required_in_4_0: 8090,
    installment_selection_required_in_4_0: 8230,
  };
  for (const [id, issue] of Object.entries(expected)) {
    const check = registry.checks.find((entry) => entry.id === id);
    assert.ok(check, `${id} is registered`);
    assert.equal(check.issue, issue);
    assert.equal(check.observed_by.none !== undefined, true, `${id} is not graded on 3.x`);
    assert.ok(migration.includes(`<a id="${id}"></a>`), `${id} has an anchor`);
  }
  for (const commit of ['9632c4a73', '563f199d1', '0555b8a99']) {
    assert.ok(migration.includes(commit), `${commit} is named as the place the design is preserved`);
  }
});
