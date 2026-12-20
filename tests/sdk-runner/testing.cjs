'use strict';

/** Test-only runner: production code continues using @adcp/sdk 9.6.2. */
const path = require('node:path');
const testing = require('@adcp/sdk/testing');
const version = require('../../package.json').version;

const releaseSchemaRoot = path.join(__dirname, '../../dist/schemas', version);
let releaseSchemaRootRegistered = false;

// Passing `schemaRoot` to runStoryboard makes the SDK re-verify the whole root
// on every call: it walks and parses all ~760 schema files of the release and
// drops its compiled validators. That costs about 0.5s of CPU per run, so a
// file with 30 runs spent ~15s idle, and over 30s on a loaded CI runner, which
// tripped the per-file --test-timeout. The release root never changes during
// a test process, so register it once and let every run resolve 3.1 schemas
// through the registry. A caller that passes its own schemaRoot still gets the
// SDK's per-run scoped root, which takes precedence over the registry.
function registerReleaseSchemaRoot() {
  if (releaseSchemaRootRegistered) return;
  testing.registerExternalSchemaRoot(version, releaseSchemaRoot);
  releaseSchemaRootRegistered = true;
}

module.exports = {
  ...testing,
  async runStoryboard(agentUrl, storyboard, options = {}) {
    if (options.schemaRoot === undefined) registerReleaseSchemaRoot();
    return testing.runStoryboard(agentUrl, storyboard, {
      // Untagged in-process fakes intentionally have no transport pin. The
      // declared server version still selects the real 3.1 schema and wire
      // compatibility rules; real clients receive an explicit release pin.
      ...(options._client ? { _serverAdcpVersion: version } : { adcpVersion: version }),
      ...options,
    });
  },
};
