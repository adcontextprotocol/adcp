const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const semver = require('semver');
const test = require('node:test');
const { sdkCheckpoints } = require('./helpers/sdk-checkpoint.cjs');

// Learner and production guidance names the stable SDK checkpoint: the
// installed SDK when it is stable, otherwise the stable SDK on npm `latest`
// (see tests/helpers/sdk-checkpoint.cjs). Learners run these commands against
// the hosted training agent today.
const CURRENT_SDK_CHECKPOINT_FILES = ['server/src/addie/mcp/certification-tools.ts'];

// The SDK page documents the SDK release that ships with the protocol release
// the docs describe. At a protocol GA the docs flip lands before that SDK is
// published, so the page names the stable release the installed prerelease
// leads to (17.0.0 while package.json runs 17.0.0-beta.N), or the installed
// SDK itself once it is stable.
const RELEASE_SDK_CHECKPOINT_VERSION = '17.3.0';
const RELEASE_SDK_CHECKPOINT_FILES = ['docs/building/by-layer/L4/choose-your-sdk.mdx'];

// GA history and minimum-version guidance retain the stable SDK that shipped
// at launch, independently of later dependency upgrades. Mixed pages can also
// recommend the current SDK without rewriting their launch checkpoint.
const GA_SDK_CHECKPOINTS = [
  {
    version: '14.0.0',
    files: [
      'docs/reference/migration/3-1-to-3-2.mdx',
      'docs/reference/release-notes.mdx',
      'docs/reference/whats-new-in-3-2.mdx',
      'docs/learning/tracks/buyer.mdx',
    ],
  },
  // The release notes list the 17.0.0 prereleases that bundled each 3.3
  // checkpoint, so only the overview is held to the bare launch SDK.
  { version: '17.0.0', files: ['docs/reference/whats-new-in-3-3.mdx'] },
];

async function loadInstalledSingleAgentClients() {
  return [
    require('@adcp/sdk').SingleAgentClient,
    (await import('@adcp/sdk')).SingleAgentClient,
  ];
}

function trainingAgentAdcpVersion(constantName) {
  const source = fs.readFileSync(path.resolve(
    __dirname,
    '..',
    'server/src/training-agent/types.ts',
  ), 'utf8');
  const match = source.match(new RegExp(`${constantName}\\s*=\\s*'([^']+)'`));
  assert.ok(match, `${constantName} must remain an explicit release pin`);
  return match[1];
}

function installedSdkAdcpVersion() {
  return require('@adcp/sdk').ADCP_VERSION;
}

function canonicalAdcpVersion(version) {
  const match = version.match(/^(\d+)\.(\d+)(?:\.(\d+))?((?:-(?:beta|rc)\.\d+)?)$/);
  assert.ok(match, `invalid AdCP release version: ${version}`);
  return `${match[1]}.${match[2]}.${match[3] ?? '0'}${match[4]}`;
}

// A stable wire pin ("3.2") tracks every patch release of its line (3.2.1);
// a prerelease pin tracks its exact candidate (3.2.0-rc.7).
function adcpReleaseLine(version) {
  const canonical = canonicalAdcpVersion(version);
  const [, major, minor, , pre] = canonical.match(/^(\d+)\.(\d+)\.(\d+)(.*)$/);
  return pre ? canonical : `${major}.${minor}`;
}

function sdkCheckpointVersions(source, expectedVersion) {
  const exactVersion = semver.parse(expectedVersion);
  assert.equal(exactVersion?.version, expectedVersion, 'current SDK checkpoint must remain an exact package version');
  const versionCore = `${exactVersion.major}.${exactVersion.minor}.${exactVersion.patch}`;
  const escapedVersionCore = versionCore.replaceAll('.', '\\.');
  const prereleaseChannel = exactVersion.prerelease.length > 0
    ? String(exactVersion.prerelease[0])
    : undefined;
  const semverBuild = String.raw`(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?`;
  const tokenStart = String.raw`(?<![0-9A-Za-z.+-])`;
  const tokenEnd = String.raw`(?![0-9A-Za-z.+-])`;
  const currentSdkVersionPattern = prereleaseChannel
    ? new RegExp(`${tokenStart}${escapedVersionCore}-${prereleaseChannel}(?:\\.[0-9A-Za-z-]+)*${semverBuild}${tokenEnd}`, 'g')
    : new RegExp(`${tokenStart}${escapedVersionCore}${semverBuild}${tokenEnd}`, 'g');
  return [...new Set(source.match(currentSdkVersionPattern) ?? [])];
}

function sdkCheckpointPrereleases(source, stableTarget) {
  const pattern = new RegExp(
    String.raw`(?<![0-9A-Za-z.+-])${stableTarget.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9A-Za-z.-]+`,
    'g',
  );
  return source.match(pattern) ?? [];
}

test('SDK checkpoint matching compares complete SemVer tokens', () => {
  assert.deepEqual(
    sdkCheckpointVersions('114.0.0-rc.33 14.0.0-rc.33+build.1 14.0.0-rc.33', '14.0.0-rc.33'),
    ['14.0.0-rc.33+build.1', '14.0.0-rc.33'],
  );
  assert.deepEqual(
    sdkCheckpointVersions('114.0.0 14.0.0-rc.33 14.0.0+build.1 14.0.0', '14.0.0'),
    ['14.0.0+build.1', '14.0.0'],
  );
});

test('current exact SDK checkpoint references match package.json', () => {
  const { installed, stable, prerelease } = sdkCheckpoints();

  for (const relativePath of CURRENT_SDK_CHECKPOINT_FILES) {
    const source = fs.readFileSync(path.resolve(__dirname, '..', relativePath), 'utf8');
    const versions = sdkCheckpointVersions(source, stable);
    assert.deepEqual(versions, [stable], `${relativePath} must use the stable SDK checkpoint ${stable}`);
    assert.deepEqual(
      sdkCheckpointPrereleases(source, stable),
      [],
      `${relativePath} must not pin a ${stable} prerelease`,
    );
    if (prerelease) {
      assert.deepEqual(
        sdkCheckpointVersions(source, installed),
        [],
        `${relativePath} must not tell learners to install the prerelease ${installed}`,
      );
    }
  }
});

test('the SDK page names the SDK release paired with the documented protocol release', () => {
  const { installed, stable } = sdkCheckpoints();
  const release = semver.parse(RELEASE_SDK_CHECKPOINT_VERSION);
  assert.equal(release?.version, RELEASE_SDK_CHECKPOINT_VERSION, 'the paired SDK release must be an exact version');
  assert.equal(release.prerelease.length, 0, 'the paired SDK release must be stable');
  const installedVersion = semver.parse(installed);
  // A prerelease of a later SDK major previews the next protocol major (SDK
  // 18 betas for AdCP 4.0 betas) while the docs still describe the released
  // line, so the page keeps naming that line's SDK until the docs flip.
  const previewsLaterMajor = installedVersion.prerelease.length > 0 && installedVersion.major > release.major;
  assert.ok(
    previewsLaterMajor
      || `${installedVersion.major}.${installedVersion.minor}.${installedVersion.patch}` === RELEASE_SDK_CHECKPOINT_VERSION,
    `package.json installs @adcp/sdk ${installed}, which is neither ${RELEASE_SDK_CHECKPOINT_VERSION}, one of its prereleases, nor a later major's prerelease`,
  );

  for (const relativePath of RELEASE_SDK_CHECKPOINT_FILES) {
    const source = fs.readFileSync(path.resolve(__dirname, '..', relativePath), 'utf8');
    assert.deepEqual(
      sdkCheckpointVersions(source, RELEASE_SDK_CHECKPOINT_VERSION),
      [RELEASE_SDK_CHECKPOINT_VERSION],
      `${relativePath} must name the paired SDK release ${RELEASE_SDK_CHECKPOINT_VERSION}`,
    );
    assert.deepEqual(
      sdkCheckpointPrereleases(source, RELEASE_SDK_CHECKPOINT_VERSION),
      [],
      `${relativePath} must not pin a ${RELEASE_SDK_CHECKPOINT_VERSION} prerelease`,
    );
    if (previewsLaterMajor) {
      assert.deepEqual(
        sdkCheckpointVersions(source, installed),
        [],
        `${relativePath} must not send readers to the prerelease ${installed}`,
      );
    }
    if (stable !== RELEASE_SDK_CHECKPOINT_VERSION) {
      assert.deepEqual(
        sdkCheckpointVersions(source, stable),
        [],
        `${relativePath} must not send readers to the previous line's SDK ${stable}`,
      );
    }
  }
});

test('GA and minimum-version docs retain the stable SDK launch checkpoint', () => {
  for (const { version: stableTarget, files } of GA_SDK_CHECKPOINTS) {
    for (const relativePath of files) {
      const source = fs.readFileSync(path.resolve(__dirname, '..', relativePath), 'utf8');
      assert.deepEqual(
        sdkCheckpointVersions(source, stableTarget),
        [stableTarget],
        `${relativePath} must retain the stable launch SDK ${stableTarget}`,
      );
      assert.deepEqual(
        sdkCheckpointPrereleases(source, stableTarget),
        [],
        `${relativePath} must not pin a ${stableTarget} prerelease`,
      );
    }
  }
});

// An SDK prerelease pins a protocol prerelease (SDK 17 beta: 3.3.0-beta.0) and
// retains stable bundles. The training agent keeps serving the newest stable
// release the SDK bundles until the protocol line itself goes stable.
function newestStableBundledAdcpVersion(sdk) {
  const stable = sdk.listBundledAdcpVersions()
    .filter(version => /^\d+\.\d+\.\d+$/.test(version));
  assert.ok(stable.length > 0, 'installed SDK must bundle a stable AdCP release');
  return stable.sort(semver.compare).at(-1);
}

test('training-agent current AdCP version exactly matches the installed SDK schema release', async () => {
  const currentVersion = trainingAgentAdcpVersion('TRAINING_AGENT_CURRENT_ADCP_VERSION');
  for (const sdk of [require('@adcp/sdk'), await import('@adcp/sdk')]) {
    const primaryVersion = installedSdkAdcpVersion();
    const sdkVersion = semver.prerelease(canonicalAdcpVersion(primaryVersion)) === null
      ? primaryVersion
      : newestStableBundledAdcpVersion(sdk);
    const resolvedVersion = sdk.resolveAdcpVersion(currentVersion);
    assert.equal(
      adcpReleaseLine(resolvedVersion),
      adcpReleaseLine(sdkVersion),
      `training-agent current ${currentVersion} must track the installed SDK's newest stable schema ${sdkVersion}`,
    );
    assert.ok(
      sdk.listBundledAdcpVersions().includes(resolvedVersion),
      `${currentVersion} must resolve to an installed SDK schema bundle`,
    );
  }
});

test('installed SDK exposes legacy 3.0 schemas without cache staging', async () => {
  for (const sdk of [require('@adcp/sdk'), await import('@adcp/sdk')]) {
    assert.equal(sdk.resolveAdcpVersion('3.0'), '3.0');
    assert.ok(sdk.listBundledAdcpVersions().includes('3.0'));
  }
});

test('installed SDK accepts protocol macro-bearing URL strings', async () => {
  const macroUrl = 'https://daast.acme.example/tag.xml?cb=${CACHEBUSTER}&gdpr=[GDPR]';
  for (const schemas of [require('@adcp/sdk/schemas'), await import('@adcp/sdk/schemas')]) {
    const macroSchemas = Object.entries(schemas)
      .filter(([name]) => /^MacroBearingURL\d*Schema$/.test(name));
    assert.ok(macroSchemas.length > 0, 'expected public macro-bearing URL schemas');
    for (const [name, schema] of macroSchemas) {
      const parsed = schema.safeParse(macroUrl);
      assert.equal(parsed.success, true, `${name} rejected ${macroUrl}`);
    }
  }
});

test('training agent registers its retained beta.6 release bundle', async () => {
  const retainedVersion = trainingAgentAdcpVersion('SELLER_GOVERNANCE_DISCOVERY_ADCP_VERSION');
  const schemaRoot = path.resolve(__dirname, '..', 'dist/schemas/3.2.0-beta.6');
  const cjsTesting = require('@adcp/sdk/testing');
  const esmTesting = await import('@adcp/sdk/testing');
  cjsTesting.registerExternalSchemaRoot(retainedVersion, schemaRoot);
  esmTesting.registerExternalSchemaRoot(retainedVersion, schemaRoot);

  assert.doesNotThrow(() => require('@adcp/sdk').resolveAdcpVersion(retainedVersion));
  const esmSdk = await import('@adcp/sdk');
  assert.doesNotThrow(() => esmSdk.resolveAdcpVersion(retainedVersion));
});

async function runScopedCapabilityCase(SingleAgentClient, supportedVersion, methodName) {
  const client = new SingleAgentClient({
    id: `scoped-${supportedVersion}`,
    name: `Scoped ${supportedVersion}`,
    agent_uri: 'https://agent.example/mcp',
    protocol: 'mcp',
  }, {
    transport: { trustedFetchFn: async () => { throw new Error('unexpected network call'); } },
    validation: { requests: 'off', responses: 'off' },
    validateFeatures: false,
  });
  client.ensureEndpointDiscovered = async () => client.normalizedAgent;
  client.getAgentInfo = async () => ({
    tools: [
      { name: 'get_adcp_capabilities', inputSchema: { type: 'object', properties: {} } },
      {
        name: 'get_products',
        inputSchema: {
          type: 'object',
          properties: { buying_mode: { type: 'string' }, filters: { type: 'object' } },
        },
      },
    ],
  });
  let outbound;
  client.executor.executeTask = async (_agent, taskName, params) => {
    if (taskName === 'get_adcp_capabilities') {
      return {
        success: true,
        status: 'completed',
        data: {
          adcp: {
            major_versions: [3],
            supported_versions: [supportedVersion],
            build_version: supportedVersion === '3.1' ? '3.1.13' : '3.0.14',
          },
          supported_protocols: ['media_buy'],
        },
        metadata: { status: 'completed', taskName },
        debug_logs: [],
      };
    }
    outbound = params;
    return {
      success: true,
      status: 'completed',
      data: { products: [] },
      metadata: { status: 'completed', taskName },
      debug_logs: [],
    };
  };
  const result = await client[methodName]({
    buying_mode: 'wholesale',
    filters: { pricing_currencies: ['USD'] },
  });
  return { client, outbound, result };
}

test('installed SDK uses request-local scoped capabilities for get_products adaptation', async () => {
  for (const SingleAgentClient of await loadInstalledSingleAgentClients()) {
    for (const methodName of ['getProducts', 'getProductsLegacy']) {
      const v31 = await runScopedCapabilityCase(SingleAgentClient, '3.1', methodName);
      assert.deepEqual(v31.outbound.filters, { pricing_currencies: ['USD'] });
      assert.equal(
        v31.result.debug_logs?.some(log => log.type === 'pre31_pricing_currencies_stripped'),
        false,
      );
      assert.equal(v31.client.cachedCapabilities, undefined, 'scoped capabilities must remain request-local');
      assert.equal(v31.client.cachedToolSchemas, undefined, 'scoped tool schemas must remain request-local');

      const v30 = await runScopedCapabilityCase(SingleAgentClient, '3.0', methodName);
      assert.deepEqual(v30.outbound.filters, {});
      assert.equal(
        v30.result.debug_logs?.some(log => log.type === 'pre31_pricing_currencies_stripped'),
        true,
      );
      assert.equal(v30.client.cachedCapabilities, undefined, 'scoped capabilities must remain request-local');
      assert.equal(v30.client.cachedToolSchemas, undefined, 'scoped tool schemas must remain request-local');
    }
  }
});

test('installed 3.1 SDK accepts the additive flat advertiser natural-key response', async () => {
  const { SyncAccountsResponseSchema } = await import('@adcp/sdk/schemas');
  const parsed = SyncAccountsResponseSchema.safeParse({
    status: 'completed',
    accounts: [{
      account_id: 'acc_nova_nl',
      brand: { domain: 'nova-athletics.example', countries: ['NL'] },
      operator: 'pinnacle-agency.example',
      operator_unit: { id: '234284238', name: 'EMEA' },
      currency: 'EUR',
      sandbox: true,
      action: 'created',
      status: 'active',
      billing: 'operator',
    }],
  });

  assert.equal(parsed.success, true, parsed.success ? undefined : parsed.error.toString());
});
