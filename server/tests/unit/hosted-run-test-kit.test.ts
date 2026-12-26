/**
 * #8929 (after #8882): hosted `comply()` sends the owner's grading credential
 * as `test_kit_auth`, so the SDK still loads each storyboard's declared kit and
 * replaces only its `auth`. Before, the credential went into a run-level
 * `test_kit`, the SDK never loaded the declared kit, and storyboards lost its
 * asset fixtures (#8882), brand and account fields and live-mode principal
 * (#7772). The live-mode case runs through the real SDK in
 * hosted-route-storyboard.test.ts.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';

const mocks = vi.hoisted(() => ({
  sdkComply: vi.fn(),
  discovery: vi.fn(),
}));

vi.mock('@adcp/sdk/testing', async importOriginal => ({
  ...(await importOriginal<typeof import('@adcp/sdk/testing')>()),
  comply: mocks.sdkComply,
  testCapabilityDiscovery: mocks.discovery,
}));

import { withHostedTestKitAuth } from '../../src/compliance/hosted-run-test-kit.js';
import { comply } from '../../src/addie/services/compliance-testing.js';
import { hostedComplianceTarget } from '../../src/services/hosted-compliance-version.js';

const REPO = resolve(__dirname, '../../..');
const VERSION = '3.1.33';
const SELLER_URL = 'https://seller.test-kit-auth-8929.example/mcp';
const OWNER_TOKEN = 'owner-grading-credential-8929-0123456789';
const OWNER_AUTH = { api_key: OWNER_TOKEN, probe_task: 'list_creatives' };

describe('withHostedTestKitAuth', () => {
  it('moves the run-level credential to test_kit_auth and drops the run kit', () => {
    const options = withHostedTestKitAuth({ test_kit: { auth: OWNER_AUTH }, timeout_ms: 1 }, undefined);
    expect(options).toEqual({ test_kit_auth: OWNER_AUTH, timeout_ms: 1 });
  });

  it('keeps a caller-supplied kit authoritative', () => {
    const options = { test_kit: { auth: OWNER_AUTH } };
    expect(withHostedTestKitAuth(options, options.test_kit)).toBe(options);
  });

  it('leaves a run without a credential alone, so the SDK loads declared kits as they are', () => {
    const options = { timeout_ms: 1 };
    expect(withHostedTestKitAuth(options, undefined)).toBe(options);
    const noAuth = { test_kit: {} as never };
    expect(withHostedTestKitAuth(noAuth, undefined)).toBe(noAuth);
  });

  it('keeps a test_kit_auth the caller already set and drops the run kit', () => {
    const callerOverlay = { api_key: 'caller-overlay', probe_task: 'list_creatives' };
    const options = { test_kit: { auth: OWNER_AUTH }, test_kit_auth: callerOverlay };
    expect(withHostedTestKitAuth(options, undefined)).toEqual({ test_kit_auth: callerOverlay });
  });
});

describe(`hosted comply() on ${VERSION} (#8929)`, () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  async function sdkKitOptions(options: Record<string, unknown>) {
    mocks.discovery.mockResolvedValue({
      profile: { tools: ['list_creatives', 'sync_creatives'], supported_protocols: ['media_buy'] },
      steps: [],
    });
    mocks.sdkComply.mockResolvedValue({ agent_profile: {} });
    await comply(SELLER_URL, {
      auth: { type: 'bearer', token: OWNER_TOKEN },
      ...options,
    } as never, hostedComplianceTarget(VERSION));
    expect(mocks.sdkComply).toHaveBeenCalledTimes(1);
    const sdkOptions = mocks.sdkComply.mock.calls[0][1] as Record<string, unknown>;
    return { test_kit: sdkOptions.test_kit, test_kit_auth: sdkOptions.test_kit_auth, complianceDir: sdkOptions.complianceDir };
  }

  it('hands the SDK the owner credential as test_kit_auth, with no run-level kit', async () => {
    const { test_kit, test_kit_auth, complianceDir } = await sdkKitOptions({});
    expect(test_kit).toBeUndefined();
    expect(test_kit_auth).toEqual({ api_key: OWNER_TOKEN, probe_task: expect.any(String) });
    // The SDK loads declared kits from the compliance root; without one it
    // would send no credential to a storyboard that declares a kit.
    expect(typeof complianceDir).toBe('string');
  });

  it('keeps a caller-supplied test kit authoritative', async () => {
    const callerKit = { auth: { api_key: 'caller-key-0123456789', probe_task: 'list_creatives' } };
    const { test_kit, test_kit_auth } = await sdkKitOptions({ test_kit: callerKit });
    expect(test_kit).toEqual(callerKit);
    expect(test_kit_auth).toBeUndefined();
  });
});

// The SDK reads `test_kit.assets` only to expand this directive, and hosted
// runs now take it from each storyboard's declared kit. A storyboard that used
// the directive without declaring a kit with assets would skip the step as
// `fixture_unavailable` on hosted and local runs alike (#8882).
describe('storyboards that use $build_assets_from_format', () => {
  const DIRECTIVE = '$build_assets_from_format';

  function yamlFiles(dir: string): string[] {
    return readdirSync(dir).flatMap(name => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return yamlFiles(path);
      return name.endsWith('.yaml') ? [path] : [];
    });
  }

  function bundleRoots(): string[] {
    const manifest = JSON.parse(
      readFileSync(resolve(REPO, 'static/compliance/published-versions.json'), 'utf8'),
    ) as { published_versions: string[] };
    return [
      resolve(REPO, 'static/compliance/source'),
      ...manifest.published_versions.map(version => resolve(REPO, 'dist/compliance', version)),
    ].filter(dir => existsSync(dir));
  }

  it('declare a test kit that carries asset fixtures', () => {
    const offenders: string[] = [];
    let users = 0;
    for (const root of bundleRoots()) {
      for (const file of yamlFiles(root)) {
        const text = readFileSync(file, 'utf8');
        if (!text.includes(DIRECTIVE)) continue;
        const doc = YAML.parse(text) as { phases?: unknown; prerequisites?: { test_kit?: string } } | null;
        // The schema and docs files that describe the directive are not storyboards.
        if (!doc || !Array.isArray(doc.phases)) continue;
        users += 1;
        const declared = doc.prerequisites?.test_kit?.trim();
        const kitPath = declared && join(root, declared);
        const kit = kitPath && existsSync(kitPath)
          ? YAML.parse(readFileSync(kitPath, 'utf8')) as { assets?: unknown }
          : undefined;
        if (!kit?.assets) {
          offenders.push(`${relative(REPO, file)} declares ${declared ?? 'no test kit'}, which carries no assets`);
        }
      }
    }
    expect(users).toBeGreaterThan(0);
    expect(offenders).toEqual([]);
  });
});
