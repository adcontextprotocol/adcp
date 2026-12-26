'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ensureBuiltSchemas } = require('../../scripts/built-schemas.cjs');

/**
 * The release this tree builds: its version, the wire value a peer
 * negotiates, and its built schemas. A source storyboard is graded against
 * the schemas it ships with, so a stub seller for it speaks this release
 * rather than the one @adcp/sdk packages.
 */
function sourceRelease() {
  const schemaRoot = ensureBuiltSchemas();
  const version = JSON.parse(fs.readFileSync(path.join(schemaRoot, 'index.json'), 'utf8')).adcp_version;
  return { schemaRoot, version, wireVersion: version.replace(/^(\d+\.\d+)\.\d+/, '$1') };
}

module.exports = { sourceRelease };
