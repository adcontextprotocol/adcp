/**
 * Build/deploy guard for the training agent's retained schema checkpoint.
 *
 * This script deliberately imports the emitted schema-compat module from
 * dist/ when it runs. `npm run build` therefore exercises the same
 * import.meta.url layout as production instead of re-testing TypeScript source
 * paths. The Dockerfile runs it again after the final image has been assembled
 * so a missing COPY or .dockerignore regression also fails the deploy build.
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveAdcpVersion } from '@adcp/sdk/version';
import {
  ensurePreviewSchemaBundle,
  ensureTrainingAgentSchemaBundle,
  PREVIEW_SCHEMA_BUNDLE,
  resolveRetainedSchemaRoot,
  RETAINED_SCHEMA_BUNDLE,
  RETAINED_SCHEMA_BUNDLES,
} from '../training-agent/schema-compat.js';
import { TRAINING_AGENT_HOSTED_PREVIEW } from '../training-agent/candidate-version.js';
import { CREATIVE33_SCHEMA_VERSION } from '../training-agent/creative33/catalog.js';
import { SELLER_GOVERNANCE_DISCOVERY_ADCP_VERSION } from '../training-agent/types.js';
import { coverageModelHasZone, resolveCoverageModelDir } from '../training-agent/reporting-coverage-model.js';
import { loadCanonicalDefaultSlots, resolveCanonicalFormatDir } from '../creative-agent/canonical-formats.js';

const schemaRoot = resolveRetainedSchemaRoot();
const indexPath = path.join(schemaRoot, 'index.json');
const index = JSON.parse(await readFile(indexPath, 'utf8')) as {
  adcp_version?: unknown;
};

if (index.adcp_version !== RETAINED_SCHEMA_BUNDLE) {
  throw new Error(
    `Training-agent schema index ${indexPath} declares ${String(index.adcp_version)}; ` +
      `expected ${RETAINED_SCHEMA_BUNDLE}`,
  );
}

await ensureTrainingAgentSchemaBundle();
const resolvedVersion = resolveAdcpVersion(SELLER_GOVERNANCE_DISCOVERY_ADCP_VERSION);
if (resolvedVersion !== SELLER_GOVERNANCE_DISCOVERY_ADCP_VERSION) {
  throw new Error(
    `Training-agent schema version ${SELLER_GOVERNANCE_DISCOVERY_ADCP_VERSION} ` +
      `resolved as ${resolvedVersion}`,
  );
}

console.log(
  `Training-agent runtime schema verified: ${resolvedVersion} -> ${schemaRoot}`,
);

// Every retained checkpoint (the last 3.2 RC and the last hosted preview
// included) is served from its committed bundle, registered above.
for (const [wireVersion, bundle] of Object.entries(RETAINED_SCHEMA_BUNDLES)) {
  if (bundle === RETAINED_SCHEMA_BUNDLE) continue;
  const retainedRoot = resolveRetainedSchemaRoot(undefined, undefined, bundle);
  const retainedIndex = JSON.parse(await readFile(path.join(retainedRoot, 'index.json'), 'utf8')) as { adcp_version?: unknown };
  if (retainedIndex.adcp_version !== bundle) {
    throw new Error(
      `Training-agent retained schema index ${retainedRoot} declares ${String(retainedIndex.adcp_version)}; ` +
        `expected ${bundle}`,
    );
  }
  const retainedResolved = resolveAdcpVersion(wireVersion);
  if (retainedResolved !== wireVersion && retainedResolved !== bundle) {
    throw new Error(`Training-agent retained version ${wireVersion} resolved as ${retainedResolved}`);
  }
  console.log(`Training-agent retained schema verified: ${wireVersion} -> ${retainedRoot}`);
}

// A hosted preview validates against its committed published bundle.
// Checked even when the kill switch is set, so the image can always serve it.
if (TRAINING_AGENT_HOSTED_PREVIEW) {
  const previewRoot = resolveRetainedSchemaRoot(undefined, undefined, TRAINING_AGENT_HOSTED_PREVIEW.bundle);
  const previewIndex = JSON.parse(await readFile(path.join(previewRoot, 'index.json'), 'utf8')) as { adcp_version?: unknown };
  if (previewIndex.adcp_version !== TRAINING_AGENT_HOSTED_PREVIEW.bundle) {
    throw new Error(
      `Training-agent preview schema index ${previewRoot} declares ${String(previewIndex.adcp_version)}; ` +
        `expected ${TRAINING_AGENT_HOSTED_PREVIEW.bundle}`,
    );
  }
  if (PREVIEW_SCHEMA_BUNDLE) {
    await ensurePreviewSchemaBundle();
    const previewResolved = resolveAdcpVersion(TRAINING_AGENT_HOSTED_PREVIEW.wireVersion);
    if (previewResolved !== TRAINING_AGENT_HOSTED_PREVIEW.wireVersion && previewResolved !== TRAINING_AGENT_HOSTED_PREVIEW.bundle) {
      throw new Error(
        `Training-agent preview version ${TRAINING_AGENT_HOSTED_PREVIEW.wireVersion} resolved as ${previewResolved}`,
      );
    }
  }
  console.log(`Training-agent preview schema verified: ${TRAINING_AGENT_HOSTED_PREVIEW.wireVersion} -> ${previewRoot}`);
}

// The frozen AdCP 3.3 creative sandbox (ENABLE_ADCP_3_3_CREATIVE_ROUTE)
// validates against its committed bundle. Resolve it here so pruning it from
// the image fails the build instead of the sandbox's first request.
const creative33Root = resolveRetainedSchemaRoot(undefined, undefined, CREATIVE33_SCHEMA_VERSION);
const creative33Index = JSON.parse(await readFile(path.join(creative33Root, 'index.json'), 'utf8')) as { adcp_version?: unknown };
if (creative33Index.adcp_version !== CREATIVE33_SCHEMA_VERSION) {
  throw new Error(
    `Creative 3.3 sandbox schema index ${creative33Root} declares ${String(creative33Index.adcp_version)}; ` +
      `expected ${CREATIVE33_SCHEMA_VERSION}`,
  );
}
console.log(`Creative 3.3 sandbox schema verified: ${CREATIVE33_SCHEMA_VERSION} -> ${creative33Root}`);

// Reporting-subscription coverage runs the spec's reference model at runtime.
const coverageModelDir = resolveCoverageModelDir();
if (!coverageModelHasZone('America/New_York')) {
  throw new Error(`Reporting coverage reference model at ${coverageModelDir} is missing its pinned tzdata`);
}
console.log(`Training-agent reporting coverage model verified: ${coverageModelDir}`);

// The reference creative agent derives default slots, required-slot checks and
// media size limits from static/schemas/source/formats/canonical. Resolve it
// through the emitted module so a dist/static layout drift fails the build
// instead of silently dropping those limits in production (#9242).
const canonicalFormatDir = resolveCanonicalFormatDir();
const canonicalFormatKinds = loadCanonicalDefaultSlots();
console.log(`Creative-agent canonical formats verified: ${canonicalFormatKinds.size} kinds -> ${canonicalFormatDir}`);
