import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type HostedComplianceVersionModule = typeof import('../../src/services/hosted-compliance-version.js');

// The Fly image drops superseded prerelease bundles
// (scripts/prune-runtime-artifacts.cjs). This fixture is that image: 3.3.0 has
// shipped, its betas and rc.2 are gone, rc.3 stays (a runtime anchor), and the
// 4.0 prerelease line has no GA yet.
const PUBLISHED = ['3.0.1', '3.3.0', '3.3.0-beta.1', '3.3.0-rc.2', '3.3.0-rc.3', '4.0.0-beta.1'];
const BUNDLED = ['3.0.1', '3.3.0', '3.3.0-rc.3', '4.0.0-beta.1'];

describe('hosted grading of superseded prereleases the image no longer carries', () => {
  let fixtureRoot: string;
  let hosted: HostedComplianceVersionModule;

  beforeAll(async () => {
    fixtureRoot = mkdtempSync(join(tmpdir(), 'hosted-compliance-superseded-'));
    mkdirSync(join(fixtureRoot, 'static', 'compliance'), { recursive: true });
    writeFileSync(
      join(fixtureRoot, 'static', 'compliance', 'published-versions.json'),
      JSON.stringify({ schema_version: 1, published_versions: PUBLISHED }),
    );
    for (const version of BUNDLED) {
      mkdirSync(join(fixtureRoot, 'dist', 'compliance', version), { recursive: true });
      writeFileSync(join(fixtureRoot, 'dist', 'compliance', version, 'index.json'), '{}');
      mkdirSync(join(fixtureRoot, 'dist', 'schemas', version, 'core'), { recursive: true });
      writeFileSync(join(fixtureRoot, 'dist', 'schemas', version, 'index.json'), '{}');
    }
    vi.spyOn(process, 'cwd').mockReturnValue(fixtureRoot);
    vi.resetModules();
    hosted = await import('../../src/services/hosted-compliance-version.js');
  });

  afterAll(() => {
    vi.restoreAllMocks();
    // The fixture-built module stays in the worker's module registry; drop
    // it so later files in a shared worker import the real resolver.
    vi.resetModules();
    rmSync(fixtureRoot, { recursive: true, force: true });
  });

  function refusal(requested: string): InstanceType<HostedComplianceVersionModule['SupersededComplianceTargetError']> {
    try {
      hosted.hostedComplianceTarget(requested);
    } catch (error) {
      expect(error).toBeInstanceOf(hosted.SupersededComplianceTargetError);
      return error as InstanceType<HostedComplianceVersionModule['SupersededComplianceTargetError']>;
    }
    throw new Error(`${requested} was not refused`);
  }

  it('refuses an exact pin by name, pointing at the GA line and the CDN copy', () => {
    const error = refusal('3.3.0-beta.1');
    expect(error.code).toBe('superseded_compliance_target');
    expect(error.version).toBe('3.3.0-beta.1');
    expect(error.releaseLine).toBe('3.3');
    expect(error.message).toBe(
      'AdCP compliance target "3.3.0-beta.1" is a superseded prerelease: AdCP 3.3.0 has shipped, '
        + 'so 3.3.0-beta.1 is no longer graded on the hosted service. Use the GA line instead '
        + '(compliance_target "3.3"). The 3.3.0-beta.1 bundles are still published at '
        + 'https://adcontextprotocol.org/schemas/3.3.0-beta.1/ and '
        + 'https://adcontextprotocol.org/compliance/3.3.0-beta.1/.',
    );
    expect(error.schemasUrl).toBe('https://adcontextprotocol.org/schemas/3.3.0-beta.1/');
    expect(error.complianceUrl).toBe('https://adcontextprotocol.org/compliance/3.3.0-beta.1/');
  });

  it('refuses a wire-precision pin and keeps the requested spelling', () => {
    const error = refusal('3.3-rc.2');
    expect(error.requested).toBe('3.3-rc.2');
    expect(error.version).toBe('3.3.0-rc.2');
    expect(error.message).toContain('"3.3-rc.2" (3.3.0-rc.2) is a superseded prerelease');
    expect(error.message).toContain('compliance_target "3.3"');
  });

  it('refuses a channel alias whose newest checkpoint is gone rather than grading an older one', () => {
    const error = refusal('3.3-beta');
    expect(error.version).toBe('3.3.0-beta.1');
    expect(error.message).toContain('"3.3-beta" (3.3.0-beta.1)');
  });

  it('refuses the same pin on every path that loads hosted artifacts', () => {
    expect(() => hosted.resolveHostedComplianceVersion('3.3.0-beta.1'))
      .toThrow(hosted.SupersededComplianceTargetError);
    const target = { requested: '3.3', version: '3.3.0', complianceDir: '', schemaRoot: '' };
    expect(() => hosted.withHostedTestOptions({ adcpVersion: '3.3.0-beta.1' }, target))
      .toThrow(hosted.SupersededComplianceTargetError);
    expect(() => hosted.withHostedStoryboardRunOptions({ adcpVersion: '3.3-beta.1' }, target))
      .toThrow(hosted.SupersededComplianceTargetError);
  });

  it('keeps grading the GA line, a retained prerelease and a prerelease line with no GA yet', () => {
    expect(hosted.hostedComplianceTarget('3.3').version).toBe('3.3.0');
    expect(hosted.hostedComplianceTarget('3.3-rc').version).toBe('3.3.0-rc.3');
    expect(hosted.hostedComplianceTarget('3.3.0-rc.3').version).toBe('3.3.0-rc.3');
    expect(hosted.hostedComplianceTarget('4.0-beta').version).toBe('4.0.0-beta.1');
    expect(hosted.isRetiredSupersededPrerelease('3.3.0-rc.3')).toBe(false);
    expect(hosted.isRetiredSupersededPrerelease('4.0.0-beta.1')).toBe(false);
    expect(hosted.isRetiredSupersededPrerelease('3.3.0')).toBe(false);
  });

  it('never refuses a prerelease whose GA has not been published, even if its bundle is missing', () => {
    // Not superseded: a missing 4.0 prerelease is a broken build, not a retirement.
    expect(hosted.isRetiredSupersededPrerelease('4.0.0-beta.2')).toBe(false);
  });

  it('reads a recorded run on a retired checkpoint from its GA bundle, for metadata only', () => {
    // compliance-testing, storyboard-skip-details and v4-readiness resolve a
    // stored run's adcp_version to look up step ids and required tools.
    const retired = hosted.hostedComplianceOptionsForRecordedVersion('3.3.0-beta.1');
    expect(retired.version).toBe('3.3.0');
    expect(retired.complianceDir).toBe(join(fixtureRoot, 'dist', 'compliance', '3.3.0'));
    expect(retired.schemaRoot).toBe(join(fixtureRoot, 'dist', 'schemas', '3.3.0'));
    expect(hosted.hostedComplianceOptionsForRecordedVersion('3.3.0-rc.3').version).toBe('3.3.0-rc.3');
    expect(hosted.hostedComplianceOptionsForRecordedVersion('3.0.1').version).toBe('3.0.1');
    // Anything else still fails as before; callers treat it as no metadata.
    expect(() => hosted.hostedComplianceOptionsForRecordedVersion('3.9.9')).toThrow(/not available from a published/);
  });

  it('leaves retired checkpoints out of automatic target selection', () => {
    expect(hosted.hostedComplianceTargetPreference().map(target => target.requested))
      .not.toContain('3.3-beta');
    expect(hosted.selectHostedComplianceTargetForSupportedVersions(['3.3-beta.1']).requested).toBe('3.0');
    expect(hosted.selectHostedComplianceTargetForSupportedVersions(['3.3-rc.3']).version).toBe('3.3.0-rc.3');
  });
});
