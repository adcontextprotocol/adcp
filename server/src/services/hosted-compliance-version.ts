import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  ComplyOptions,
  ResolveOptions,
  StoryboardRunOptions,
  TestKitAuth,
  TestOptions,
} from '@adcp/sdk/testing';
import { isComplianceVersionSupported } from '@adcp/sdk/testing';
import { advertisesStableBadgeLine, SUPPORTED_BADGE_VERSIONS } from './adcp-taxonomy.js';
import { prereleaseDiscoveryEnvelope } from '../compliance/prerelease-discovery-envelope.js';

export const DEFAULT_HOSTED_COMPLIANCE_LINE = '3.0';
// Lines graded by hosted compliance, newest first. Each line is tried as its
// stable alias, then its RC and beta aliases (each followed by every bundled
// checkpoint of that channel), so an agent that advertises a stable line is
// graded on that line's GA bundle before any of its prereleases. Aliases that
// do not resolve yet (for example "3.3" before 3.3.0 is registered in
// published-versions.json) are skipped. The default line is the unpinned
// fallback.
export const HOSTED_COMPLIANCE_PREFERRED_LINES = ['3.3', '3.2', '3.1'] as const;
export const HOSTED_COMPLIANCE_TARGET_PREFERENCE: readonly string[] = Object.freeze([
  ...HOSTED_COMPLIANCE_PREFERRED_LINES.flatMap(line => [line, `${line}-rc`, `${line}-beta`]),
  DEFAULT_HOSTED_COMPLIANCE_LINE,
]);
// Soft scheduling budget for a full-suite comply() assessment. SDK 14 beta.15
// stops starting new storyboards when this expires and preserves completed
// results as a timed-out partial run (adcontextprotocol/adcp-client#2221).
// 600s gives capability-rich agents enough time to finish the hosted suite;
// per-request network ceilings are configured separately on the transport.
export const HOSTED_FULL_COMPLIANCE_TIMEOUT_MS = 600_000;

// Capacity-bound extended lane for suites that have exhausted the ordinary
// heartbeat budget and for owner-requested full refreshes. The heartbeat
// admits at most three agents per batch, so its worst-case serial execution
// remains within the two-hour scheduler deadline even with discovery overhead.
export const HOSTED_EXTENDED_COMPLIANCE_TIMEOUT_MS = 1_800_000;
// The SDK soft budget is checked between storyboards. Bound a storyboard that
// is already in flight, leaving the hourly three-agent batch below two hours.
export const HOSTED_COMPLIANCE_OVERRUN_MS = 300_000;

// Interactive full-suite runs (evaluate_agent_quality via Addie) need a higher
// ceiling: 67 storyboards × 17s worst-case step pacing = ~1139s, plus headroom
// for target discovery and network jitter.  The background callers (heartbeat,
// registry refresh) keep the shared 600s constant so heartbeat lock TTLs and
// hung-call risk stay bounded.
export const HOSTED_INTERACTIVE_COMPLIANCE_TIMEOUT_MS = HOSTED_EXTENDED_COMPLIANCE_TIMEOUT_MS;

export interface HostedComplianceTarget {
  requested: string;
  version: string;
  complianceDir: string;
  schemaRoot: string;
}

type HostedResolveOptions = ResolveOptions & { schemaRoot: string };
type HostedRunResolveOptions = HostedResolveOptions & Pick<TestOptions, 'servedReleaseSchemaRoots'>;
// The kit's auth block while it is assembled: probe_task is filled in last.
type RuntimeTestKitAuth = Partial<TestKitAuth>;
type RuntimeTestKit = Omit<NonNullable<TestOptions['test_kit']>, 'auth'> & {
  auth?: RuntimeTestKitAuth;
};
type HostedAuthProbeProfile = {
  tools?: readonly string[];
  supported_protocols?: readonly string[];
};
type HostedComplianceProfile = {
  adcp_supported_versions?: readonly string[];
};
type PublishedComplianceManifest = {
  schema_version: 1;
  published_versions: string[];
};

const DEFAULT_HOSTED_AUTH_PROBE_TASK = 'list_creatives';
const HOSTED_AUTH_PROBE_TASKS_BY_PROTOCOL: Readonly<Record<string, readonly string[]>> = {
  media_buy: ['list_creatives', 'get_media_buy_delivery'],
  'media-buy': ['list_creatives', 'get_media_buy_delivery'],
  creative: ['list_creatives'],
  signals: ['get_signals'],
  governance: ['list_content_standards', 'list_property_lists', 'list_collection_lists'],
  sponsored_intelligence: ['list_si_sessions'],
  'sponsored-intelligence': ['list_si_sessions'],
  brand: ['list_authorized_properties'],
};
const HOSTED_AUTH_PROBE_TASK_FALLBACKS = [
  'list_creatives',
  'get_media_buy_delivery',
  'get_signals',
  'list_content_standards',
  'list_property_lists',
  'list_collection_lists',
  'list_authorized_properties',
  'list_si_sessions',
] as const;
const HOSTED_STATIC_API_KEY_BY_PROTOCOL: ReadonlyArray<{
  protocols: readonly string[];
  apiKey: string;
}> = [
  {
    protocols: ['media_buy', 'media-buy', 'creative', 'governance'],
    apiKey: 'demo-acme-outdoor-v1',
  },
  {
    protocols: ['signals', 'brand', 'sponsored_intelligence', 'sponsored-intelligence'],
    apiKey: 'demo-nova-motors-v1',
  },
];

function repoPath(...parts: string[]): string {
  return resolve(process.cwd(), ...parts);
}

function loadPublishedComplianceManifest(): PublishedComplianceManifest {
  const manifestPath = repoPath('static', 'compliance', 'published-versions.json');
  const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as Partial<PublishedComplianceManifest>;
  if (
    parsed.schema_version !== 1 ||
    !Array.isArray(parsed.published_versions) ||
    parsed.published_versions.length === 0 ||
    parsed.published_versions.some(version => typeof version !== 'string')
  ) {
    throw new Error(`Invalid published compliance manifest at ${manifestPath}`);
  }
  return parsed as PublishedComplianceManifest;
}

const PUBLISHED_COMPLIANCE_MANIFEST = loadPublishedComplianceManifest();
const PUBLISHED_COMPLIANCE_VERSIONS = new Set(PUBLISHED_COMPLIANCE_MANIFEST.published_versions);

function escapeRegex(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function versionSortKey(version: string): number[] {
  const match = version.match(/^([1-9][0-9]*)\.([0-9]+)\.([0-9]+)(?:-(beta|rc)\.([0-9]+))?$/);
  if (!match) return [0, 0, 0, -1, -1];

  const [, major, minor, patch, prereleaseLabel, prereleaseNumber] = match;
  const prereleaseRank = prereleaseLabel === 'beta'
    ? 0
    : prereleaseLabel === 'rc'
      ? 1
      : Number.MAX_SAFE_INTEGER;
  return [
    Number.parseInt(major, 10),
    Number.parseInt(minor, 10),
    Number.parseInt(patch, 10),
    prereleaseRank,
    prereleaseNumber === undefined ? Number.MAX_SAFE_INTEGER : Number.parseInt(prereleaseNumber, 10),
  ];
}

/**
 * Order two compliance cache versions (stable and `-beta.N`/`-rc.N` builds).
 * Exported so callers can ask whether one bundled release is newer than
 * another, for example when deciding whether a specialism was introduced
 * after the release a run is graded against.
 */
export function compareComplianceVersions(a: string, b: string): number {
  const aParts = versionSortKey(a);
  const bParts = versionSortKey(b);
  for (let i = 0; i < aParts.length; i++) {
    const diff = aParts[i] - bParts[i];
    if (diff !== 0) return diff;
  }
  return 0;
}

function publishedComplianceChannelForVersion(version: string): string | undefined {
  const prerelease = version.match(/^([1-9][0-9]*\.[0-9]+)\.0-(beta|rc)\.\d+$/);
  if (prerelease) return `${prerelease[1]}-${prerelease[2]}`;
  return complianceReleaseLine(version);
}

function latestPublishedComplianceVersion(channel: string): string {
  const latest = [...PUBLISHED_COMPLIANCE_VERSIONS]
    .filter(version => publishedComplianceChannelForVersion(version) === channel)
    .sort(compareComplianceVersions)
    .at(-1);
  if (!latest) {
    throw new Error(
      `No npm-published compliance version is registered for ${channel}. Update static/compliance/published-versions.json after publishing @adcp/sdk.`,
    );
  }
  return latest;
}

function isPublishedComplianceVersion(version: string): boolean {
  return PUBLISHED_COMPLIANCE_VERSIONS.has(version);
}

function requirePublishedComplianceVersion(version: string): string {
  if (isPublishedComplianceVersion(version)) return version;
  throw new Error(
    `AdCP compliance target "${version}" is bundled internally but is not available from a published @adcp/sdk package.`,
  );
}

/** Public origin that serves every released schema and compliance bundle from R2. */
export const ADCP_ARTIFACT_CDN_ORIGIN = 'https://adcontextprotocol.org';

/** The GA release a `-beta.N`/`-rc.N` build leads to (3.3.0 for 3.3.0-rc.2). */
function gaReleaseForPrerelease(version: string): string | undefined {
  return version.match(/^([1-9][0-9]*\.[0-9]+\.[0-9]+)-(?:beta|rc)\.[0-9]+$/)?.[1];
}

/**
 * Whether `version` is a prerelease the hosted service no longer grades: its
 * GA release is published and the runtime image does not carry its bundles.
 * scripts/prune-runtime-artifacts.cjs drops exactly these trees from the Fly
 * image; they stay published on the artifact CDN. A checkout that still holds
 * the bundles (local development, tests) keeps grading them.
 */
export function isRetiredSupersededPrerelease(version: string): boolean {
  const ga = gaReleaseForPrerelease(version);
  return ga !== undefined
    && isPublishedComplianceVersion(ga)
    && !existsSync(join(hostedComplianceDir(version), 'index.json'));
}

export function supersededPrereleaseRefusalMessage(requested: string, version: string): string {
  const ga = gaReleaseForPrerelease(version) ?? version;
  const line = complianceReleaseLine(ga) ?? ga;
  const subject = requested === version ? `"${version}"` : `"${requested}" (${version})`;
  return `AdCP compliance target ${subject} is a superseded prerelease: AdCP ${ga} has shipped, `
    + `so ${version} is no longer graded on the hosted service. Use the GA line instead `
    + `(compliance_target "${line}"). The ${version} bundles are still published at `
    + `${ADCP_ARTIFACT_CDN_ORIGIN}/schemas/${version}/ and ${ADCP_ARTIFACT_CDN_ORIGIN}/compliance/${version}/.`;
}

/**
 * A request pinned to a superseded prerelease the hosted service no longer
 * grades (isRetiredSupersededPrerelease). Its message names the version, the
 * GA line to use instead and the CDN URLs that still publish its bundles.
 */
export class SupersededComplianceTargetError extends Error {
  readonly code = 'superseded_compliance_target' as const;
  readonly releaseLine: string;
  readonly schemasUrl: string;
  readonly complianceUrl: string;

  constructor(readonly requested: string, readonly version: string) {
    super(supersededPrereleaseRefusalMessage(requested, version));
    this.name = 'SupersededComplianceTargetError';
    const ga = gaReleaseForPrerelease(version) ?? version;
    this.releaseLine = complianceReleaseLine(ga) ?? ga;
    this.schemasUrl = `${ADCP_ARTIFACT_CDN_ORIGIN}/schemas/${version}/`;
    this.complianceUrl = `${ADCP_ARTIFACT_CDN_ORIGIN}/compliance/${version}/`;
  }
}

function requireGradedComplianceVersion(requested: string, version: string): string {
  if (isRetiredSupersededPrerelease(version)) {
    throw new SupersededComplianceTargetError(requested, version);
  }
  return version;
}

function prereleaseComplianceLine(version: string): string | undefined {
  const fullSemver = version.match(/^([1-9][0-9]*)\.([0-9]+)\.[0-9]+-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*(?:\+[0-9A-Za-z.-]+)?$/);
  if (fullSemver) return `${fullSemver[1]}.${fullSemver[2]}`;

  const wirePrecision = version.match(/^([1-9][0-9]*)\.([0-9]+)-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*(?:\+[0-9A-Za-z.-]+)?$/);
  return wirePrecision ? `${wirePrecision[1]}.${wirePrecision[2]}` : undefined;
}

function complianceReleaseLine(version: string): string | undefined {
  const match = version.match(/^([1-9][0-9]*\.[0-9]+)(?:\.|$|-)/);
  return match ? match[1] : undefined;
}

function stableLineForHostedPrereleaseTarget(target: HostedComplianceTarget): string | undefined {
  if (target.requested.includes('-')) return undefined;

  const line = prereleaseComplianceLine(target.version);
  return line === target.requested ? line : undefined;
}

function complianceVersions(): string[] {
  const complianceRoot = repoPath('dist', 'compliance');
  return readdirSync(complianceRoot, { withFileTypes: true })
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .filter(name => existsSync(join(complianceRoot, name, 'index.json')));
}

/** Every compliance cache bundled on disk, published or not. Unordered. */
export function bundledComplianceVersions(): readonly string[] {
  return complianceVersions();
}

function latestStableComplianceVersionForLine(line: string): string {
  const complianceRoot = repoPath('dist', 'compliance');
  const releaseRe = new RegExp(`^${escapeRegex(line)}\\.\\d+$`);
  const publishedCeiling = latestPublishedComplianceVersion(line);
  const versions = complianceVersions()
    .filter(name => releaseRe.test(name))
    .filter(isPublishedComplianceVersion)
    .filter(name => compareComplianceVersions(name, publishedCeiling) <= 0)
    .sort(compareComplianceVersions);

  const latest = versions.at(-1);
  if (!latest) {
    throw new Error(
      `No checked-in AdCP ${line}.x compliance cache found at ${complianceRoot}. Run npm run build:compliance.`,
    );
  }
  return latest;
}

function latestPrereleaseComplianceVersionForLine(line: string, label: 'beta' | 'rc'): string {
  const complianceRoot = repoPath('dist', 'compliance');
  const prereleaseRe = new RegExp(`^${escapeRegex(line)}\\.0-${label}\\.\\d+$`);
  // The channel alias names its newest published checkpoint. Once that
  // checkpoint is superseded and no longer bundled, refuse the alias rather
  // than silently grading an older checkpoint.
  const publishedCeiling = requireGradedComplianceVersion(
    `${line}-${label}`,
    latestPublishedComplianceVersion(`${line}-${label}`),
  );
  const versions = complianceVersions()
    .filter(name => prereleaseRe.test(name))
    .filter(isPublishedComplianceVersion)
    .filter(name => compareComplianceVersions(name, publishedCeiling) <= 0)
    .sort(compareComplianceVersions);

  const latest = versions.at(-1);
  if (!latest) {
    throw new Error(
      `No checked-in AdCP ${line}-${label} compliance cache found at ${complianceRoot}. Run npm run build:compliance.`,
    );
  }
  return latest;
}

function latestBetaComplianceVersionForLine(line: string): string {
  return latestPrereleaseComplianceVersionForLine(line, 'beta');
}

function latestRcComplianceVersionForLine(line: string): string {
  return latestPrereleaseComplianceVersionForLine(line, 'rc');
}

function latestBadgeEligibleComplianceVersionForLine(line: string): string {
  if (line !== DEFAULT_HOSTED_COMPLIANCE_LINE) {
    // Only the default line gets a prerelease fallback (below). A bare line
    // alias like "3.2" with no stable build yet must throw rather than
    // silently resolve to an RC — callers (badge eligibility, explicit
    // `compliance_target: "3.2"`) treat the returned version as that line's
    // stable release, and a silent RC substitution there is indistinguishable
    // from an actual stable resolution.
    return latestStableComplianceVersionForLine(line);
  }

  try {
    return latestStableComplianceVersionForLine(line);
  } catch (stableError) {
    try {
      return latestRcComplianceVersionForLine(line);
    } catch {
      // Fall through to beta fallback below.
    }

    // The default line may temporarily fall back to a beta cache while its
    // stable compliance bundle is being staged.
    return latestBetaComplianceVersionForLine(line);
  }
}

export const DEFAULT_HOSTED_COMPLIANCE_VERSION =
  latestBadgeEligibleComplianceVersionForLine(DEFAULT_HOSTED_COMPLIANCE_LINE);

export function hostedComplianceDir(version = DEFAULT_HOSTED_COMPLIANCE_VERSION): string {
  return repoPath('dist', 'compliance', version);
}

export function hostedSchemaRoot(version = DEFAULT_HOSTED_COMPLIANCE_VERSION): string {
  return repoPath('dist', 'schemas', version);
}

function hostedSchemaRootForVersion(version: string, target: HostedComplianceTarget): string {
  return version === target.version ? target.schemaRoot : hostedSchemaRoot(version);
}

export function resolveHostedComplianceVersion(target: string = DEFAULT_HOSTED_COMPLIANCE_LINE): string {
  if (/^[1-9][0-9]*\.[0-9]+$/.test(target)) {
    return latestBadgeEligibleComplianceVersionForLine(target);
  }
  const betaMatch = target.match(/^([1-9][0-9]*\.[0-9]+)-beta$/);
  if (betaMatch) {
    return latestBetaComplianceVersionForLine(betaMatch[1]);
  }
  const rcMatch = target.match(/^([1-9][0-9]*\.[0-9]+)-rc$/);
  if (rcMatch) {
    return latestRcComplianceVersionForLine(rcMatch[1]);
  }
  const wirePrereleaseMatch = target.match(/^([1-9][0-9]*\.[0-9]+)-(beta|rc)\.([0-9]+)$/);
  if (wirePrereleaseMatch) {
    return requireGradedComplianceVersion(target, requirePublishedComplianceVersion(
      `${wirePrereleaseMatch[1]}.0-${wirePrereleaseMatch[2]}.${wirePrereleaseMatch[3]}`,
    ));
  }
  if (/^[1-9][0-9]*\.[0-9]+\.[0-9]+(?:-(?:beta|rc)\.[0-9]+)?$/.test(target)) {
    return requireGradedComplianceVersion(target, requirePublishedComplianceVersion(target));
  }
  throw new Error(
    `Unsupported AdCP compliance target "${target}". Use a line alias like 3.0, a prerelease alias like 3.3-rc, or an exact bundled version like 3.0.12.`,
  );
}

export function hostedComplianceTarget(target: string = DEFAULT_HOSTED_COMPLIANCE_LINE): HostedComplianceTarget {
  const version = resolveHostedComplianceVersion(target);
  return {
    requested: target,
    version,
    complianceDir: hostedComplianceDir(version),
    schemaRoot: hostedSchemaRoot(version),
  };
}

export function isDefaultHostedComplianceTarget(target: HostedComplianceTarget): boolean {
  return target.requested === DEFAULT_HOSTED_COMPLIANCE_LINE &&
    target.version === DEFAULT_HOSTED_COMPLIANCE_VERSION;
}

export function badgeEligibleVersionsForHostedComplianceTarget(
  target: HostedComplianceTarget,
): readonly string[] {
  if (target.requested.includes('-') || target.version.includes('-')) {
    return [];
  }

  const line = complianceReleaseLine(target.requested);
  if (!line || target.requested !== line) return [];

  return (SUPPORTED_BADGE_VERSIONS as readonly string[]).includes(line) ? [line] : [];
}

export function hostedComplianceTargetPreference(): HostedComplianceTarget[] {
  return HOSTED_COMPLIANCE_TARGET_PREFERENCE.flatMap(requested => {
    try {
      return [hostedComplianceTarget(requested)];
    } catch {
      return [];
    }
  });
}

/**
 * Stable hosted targets to pin a capability re-probe to, newest first.
 *
 * A major-only `get_adcp_capabilities` request is a 3.0-style request, and the
 * 3.0 response schema has no `adcp.supported_versions`. An agent that serves
 * both 3.0 and 3.1+ may therefore answer it without advertising its release
 * range. Pinning the request to a release-precision version makes it answer
 * with the 3.1+ shape, which does carry `supported_versions`. Lines whose
 * published artifacts are absent on this branch are skipped.
 */
export function hostedCapabilityRecoveryTargets(): HostedComplianceTarget[] {
  return HOSTED_COMPLIANCE_PREFERRED_LINES.flatMap(line => {
    try {
      return [hostedComplianceTarget(line)];
    } catch {
      return [];
    }
  });
}

/**
 * The line an agent serves when it answers `get_adcp_capabilities` as an AdCP
 * 3 agent but lists no `adcp.supported_versions`, even when asked at release
 * precision for every newer hosted line. Only the 3.0 response shape omits
 * `supported_versions`, so 3.0 is the line that agent serves. Named apart from
 * DEFAULT_HOSTED_COMPLIANCE_LINE: if the unpinned default ever moves, a
 * 3.0-only agent must still be graded on 3.0.
 */
export const ADCP_3_0_ONLY_COMPLIANCE_LINE = '3.0';

/** Hosted target for an agent that serves only AdCP 3.0 (the latest 3.0.x bundle). */
export function hostedComplianceTargetForAdcp3_0OnlyAgent(): HostedComplianceTarget {
  return hostedComplianceTarget(ADCP_3_0_ONLY_COMPLIANCE_LINE);
}

function hostedComplianceTargetForBundledVersion(version: string): HostedComplianceTarget {
  const stableLine = complianceReleaseLine(version);
  if (stableLine === DEFAULT_HOSTED_COMPLIANCE_LINE && !version.includes('-')) {
    return hostedComplianceTarget(DEFAULT_HOSTED_COMPLIANCE_LINE);
  }

  const prerelease = version.match(/^([1-9][0-9]*\.[0-9]+)\.0-(beta|rc)\.([0-9]+)$/);
  if (prerelease) {
    return hostedComplianceTarget(`${prerelease[1]}-${prerelease[2]}.${prerelease[3]}`);
  }

  return hostedComplianceTarget(version);
}

function hostedComplianceTargetCandidates(): HostedComplianceTarget[] {
  const byRequested = new Map<string, HostedComplianceTarget>();

  function add(target: HostedComplianceTarget) {
    if (!byRequested.has(target.requested)) {
      byRequested.set(target.requested, target);
    }
  }

  function addRequested(requested: string) {
    try {
      add(hostedComplianceTarget(requested));
    } catch {
      // Optional prerelease aliases may be absent on older release branches.
    }
  }

  const bundledVersions = complianceVersions()
    .filter(isPublishedComplianceVersion)
    .sort(compareComplianceVersions)
    .reverse();
  for (const line of HOSTED_COMPLIANCE_PREFERRED_LINES) {
    const escapedLine = escapeRegex(line);
    addRequested(line);
    for (const label of ['rc', 'beta'] as const) {
      addRequested(`${line}-${label}`);
      const prereleaseRe = new RegExp(`^${escapedLine}\\.0-${label}\\.\\d+$`);
      for (const version of bundledVersions.filter(v => prereleaseRe.test(v))) {
        add(hostedComplianceTargetForBundledVersion(version));
      }
    }
  }
  addRequested(DEFAULT_HOSTED_COMPLIANCE_LINE);

  for (const version of bundledVersions) {
    if (version === 'latest') continue;
    const target = hostedComplianceTargetForBundledVersion(version);
    add(target);
  }
  return [...byRequested.values()];
}

export function selectHostedComplianceTargetForSupportedVersions(
  supportedVersions: readonly string[] | undefined,
  fallback: HostedComplianceTarget = hostedComplianceTarget(),
): HostedComplianceTarget {
  if (!supportedVersions?.length) return fallback;

  for (const target of hostedComplianceTargetCandidates()) {
    if (agentAdvertisesHostedComplianceTarget(supportedVersions, target)) {
      return target;
    }
  }

  return fallback;
}

export function selectCanonicalHostedComplianceTargetForSupportedVersions(
  supportedVersions: readonly string[] | undefined,
  fallback: HostedComplianceTarget = hostedComplianceTarget(),
): HostedComplianceTarget {
  if (!supportedVersions?.length) return fallback;

  for (const line of SUPPORTED_BADGE_VERSIONS) {
    try {
      const stableTarget = hostedComplianceTarget(line);
      const hostedStableLineAlias = hostedStableLineAliasForVersion(stableTarget, stableTarget.version);
      if (isComplianceVersionSupported(stableTarget.version, supportedVersions, { hostedStableLineAlias })) {
        return stableTarget;
      }
    } catch {
      // A badge line may be configured before its compliance artifacts are
      // present on a release branch. Skip it and keep looking for a usable
      // public target.
    }
  }

  return selectHostedComplianceTargetForSupportedVersions(supportedVersions, fallback);
}

export function selectHostedComplianceTargetForProfile(
  profile: HostedComplianceProfile | undefined,
  fallback: HostedComplianceTarget = hostedComplianceTarget(),
): HostedComplianceTarget {
  return selectHostedComplianceTargetForSupportedVersions(profile?.adcp_supported_versions, fallback);
}

export function selectCanonicalHostedComplianceTargetForProfile(
  profile: HostedComplianceProfile | undefined,
  fallback: HostedComplianceTarget = hostedComplianceTarget(),
): HostedComplianceTarget {
  return selectCanonicalHostedComplianceTargetForSupportedVersions(profile?.adcp_supported_versions, fallback);
}

export function agentAdvertisesHostedComplianceTarget(
  supportedVersions: readonly string[] | undefined,
  target: HostedComplianceTarget,
): boolean {
  if (!supportedVersions?.length) return false;

  const stableLine = stableLineForHostedPrereleaseTarget(target);
  if (stableLine) {
    return isComplianceVersionSupported(stableLine, supportedVersions);
  }

  const hostedStableLineAlias = hostedStableLineAliasForVersion(target, target.version);
  return isComplianceVersionSupported(target.version, supportedVersions, { hostedStableLineAlias });
}

export function agentAdvertisesBadgeEligibleHostedComplianceTarget(
  supportedVersions: readonly string[] | undefined,
  target: HostedComplianceTarget,
): boolean {
  if (!supportedVersions?.length) return false;

  const eligibleVersions = new Set(badgeEligibleVersionsForHostedComplianceTarget(target));
  const [requestedLine] = eligibleVersions;
  if (!requestedLine) {
    return false;
  }

  return supportedVersions.some(version => advertisesStableBadgeLine(version, requestedLine));
}

/**
 * Public badge lines a run graded on `target` may update.
 *
 * An agent that lists `adcp.supported_versions` must advertise the target's
 * line, as always. An agent that lists none can update a badge only when the
 * run is a trusted 3.0-only grade (live evidence that it answered as AdCP 3
 * without supported versions at every hosted line), and then only the 3.0
 * line: that evidence says nothing about 3.1 or later. Once the agent lists
 * versions, the listed range decides, whatever earlier 3.0-only evidence said.
 */
export function badgeEligibleVersionsForGradedTarget(
  target: HostedComplianceTarget,
  supportedVersions: readonly string[] | undefined,
  evidence: { adcp3_0Only?: boolean } = {},
): readonly string[] {
  const versions = badgeEligibleVersionsForHostedComplianceTarget(target);
  if (versions.length === 0) return [];
  if (supportedVersions?.length) {
    return agentAdvertisesBadgeEligibleHostedComplianceTarget(supportedVersions, target) ? versions : [];
  }
  if (!evidence.adcp3_0Only || target.requested !== ADCP_3_0_ONLY_COMPLIANCE_LINE) return [];
  return versions.filter(version => version === ADCP_3_0_ONLY_COMPLIANCE_LINE);
}

/** Whether the hosted schema bundle for an exact version is on disk. */
export function hostedSchemaArtifactsExist(version: string): boolean {
  const schemaRoot = hostedSchemaRoot(version);
  return existsSync(join(schemaRoot, 'bundled')) || existsSync(join(schemaRoot, 'core'));
}

function assertHostedArtifacts(version: string): void {
  const complianceDir = hostedComplianceDir(version);
  const schemaRoot = hostedSchemaRoot(version);
  requireGradedComplianceVersion(version, version);

  if (!existsSync(join(complianceDir, 'index.json'))) {
    throw new Error(
      `Hosted AdCP compliance cache ${version} not found at ${complianceDir}. Run npm run build:compliance.`,
    );
  }

  if (!hostedSchemaArtifactsExist(version)) {
    throw new Error(
      `Hosted AdCP schema bundle ${version} not found at ${schemaRoot}. Run npm run build:schemas.`,
    );
  }
}

function hostedStableLineAliasForVersion(
  target: HostedComplianceTarget,
  version: string,
): string | undefined {
  if (version !== target.version) return undefined;
  return stableLineForHostedPrereleaseTarget(target);
}

/**
 * Hosted schema roots for the releases an agent graded on `version` may echo
 * in its `get_adcp_capabilities` response, keyed by exact release.
 *
 * A 3.0 pin sends only `adcp_major_version`, so a conformant agent may serve
 * and echo a newer release in the same major. @adcp/sdk (15.9.5+) validates
 * that capabilities response against the echoed release when the echo is the
 * pin's major, is listed in the response's `adcp.supported_versions`, and has
 * a schema root. Passing the hosted published bundles keeps that validation
 * on the artifacts hosted compliance grades with, not the SDK's packaged
 * copies. Only the capabilities validation uses these roots; storyboards,
 * other tasks and grading stay on `version`.
 *
 * One entry per hosted line (the preferred lines, then the default line),
 * skipping `version` itself, other majors, and releases without a hosted
 * schema bundle.
 */
export function hostedServedReleaseSchemaRoots(version: string): Record<string, string> {
  const major = versionMajor(version);
  const roots: Record<string, string> = {};
  if (!major) return roots;
  for (const line of [...HOSTED_COMPLIANCE_PREFERRED_LINES, DEFAULT_HOSTED_COMPLIANCE_LINE]) {
    let release: string;
    try {
      release = resolveHostedComplianceVersion(line);
    } catch {
      // A line may be configured before its published artifacts are present.
      continue;
    }
    if (release === version || release in roots) continue;
    if (versionMajor(release) !== major || !hostedSchemaArtifactsExist(release)) continue;
    roots[release] = hostedSchemaRoot(release);
  }
  return roots;
}

function versionMajor(version: string): string | undefined {
  return version.match(/^([1-9][0-9]*)\.[0-9]+/)?.[1];
}

/**
 * Options for reading storyboard metadata (step ids, required tools) of a run
 * already recorded against `version`. A run recorded against a superseded
 * prerelease the image no longer carries reads its GA release's bundle
 * instead: lookups that match steps by id or by an unambiguous title+task pair
 * then resolve wherever the GA kept the step, and come out undefined where it
 * did not, as they would for any bundle mismatch. Never use this to grade.
 */
export function hostedComplianceOptionsForRecordedVersion(version: string): HostedResolveOptions {
  try {
    return hostedComplianceOptions(hostedComplianceTarget(version));
  } catch (error) {
    if (!(error instanceof SupersededComplianceTargetError)) throw error;
    const ga = gaReleaseForPrerelease(error.version);
    if (!ga) throw error;
    return hostedComplianceOptions(hostedComplianceTarget(ga));
  }
}

export function hostedComplianceOptions(target: HostedComplianceTarget): HostedResolveOptions {
  assertHostedArtifacts(target.version);
  const hostedStableLineAlias = hostedStableLineAliasForVersion(target, target.version);
  return {
    version: target.version,
    complianceDir: target.complianceDir,
    schemaRoot: target.schemaRoot,
    ...(hostedStableLineAlias && { hostedStableLineAlias }),
  };
}

export function withHostedComplianceOptions<T extends Partial<HostedRunResolveOptions> | undefined>(
  options: T,
  target: HostedComplianceTarget,
): (T extends undefined ? HostedRunResolveOptions : NonNullable<T> & HostedRunResolveOptions) {
  const input = (options ?? {}) as Partial<HostedRunResolveOptions>;
  const version = resolveHostedComplianceVersion(input.version ?? target.version);
  assertHostedArtifacts(version);
  const hostedStableLineAlias = hostedStableLineAliasForVersion(target, version);

  return {
    ...input,
    version,
    complianceDir: input.complianceDir ?? (version === target.version ? target.complianceDir : hostedComplianceDir(version)),
    schemaRoot: input.schemaRoot ?? hostedSchemaRootForVersion(version, target),
    servedReleaseSchemaRoots: input.servedReleaseSchemaRoots ?? hostedServedReleaseSchemaRoots(version),
    ...(hostedStableLineAlias && { hostedStableLineAlias }),
  } as T extends undefined ? HostedRunResolveOptions : NonNullable<T> & HostedRunResolveOptions;
}

export function hostedAuthProbeTaskForProfile(
  profile: HostedAuthProbeProfile | undefined,
): string {
  const tools = new Set(profile?.tools ?? []);

  for (const protocol of profile?.supported_protocols ?? []) {
    const candidates = HOSTED_AUTH_PROBE_TASKS_BY_PROTOCOL[protocol] ?? [];
    const match = candidates.find(task => tools.has(task));
    if (match) return match;
  }

  return HOSTED_AUTH_PROBE_TASK_FALLBACKS.find(task => tools.has(task)) ?? DEFAULT_HOSTED_AUTH_PROBE_TASK;
}

export function hostedStaticApiKeyForProfile(
  profile: HostedAuthProbeProfile | undefined,
): string | undefined {
  const protocols = new Set(profile?.supported_protocols ?? []);
  for (const entry of HOSTED_STATIC_API_KEY_BY_PROTOCOL) {
    if (entry.protocols.some(protocol => protocols.has(protocol))) {
      return entry.apiKey;
    }
  }
  return undefined;
}

export function withHostedAuthTestKit<T extends Partial<TestOptions> | undefined>(
  options: T,
  defaultProbeTask = DEFAULT_HOSTED_AUTH_PROBE_TASK,
  defaultApiKey?: string,
): (T extends undefined ? TestOptions : NonNullable<T> & TestOptions) {
  const input = (options ?? {}) as Partial<TestOptions>;
  const auth = input.auth;
  const currentKit = (input.test_kit ?? {}) as RuntimeTestKit;
  const currentAuth = currentKit.auth ?? {};
  const nextAuth: RuntimeTestKitAuth = { ...currentAuth };
  let changed = false;

  if (auth?.type === 'bearer' && !nextAuth.api_key) {
    nextAuth.api_key = auth.token;
    changed = true;
  } else if (auth?.type === 'basic' && !nextAuth.basic) {
    nextAuth.basic = { username: auth.username, password: auth.password };
    changed = true;
  } else if (defaultApiKey && !nextAuth.api_key && !nextAuth.basic) {
    nextAuth.api_key = defaultApiKey;
    changed = true;
  }

  const declaresStaticAuth = Boolean(nextAuth.api_key || nextAuth.basic || nextAuth.probe_task);
  if (declaresStaticAuth && !nextAuth.probe_task) {
    nextAuth.probe_task = defaultProbeTask;
    changed = true;
  }

  if (!changed) {
    return input as T extends undefined ? TestOptions : NonNullable<T> & TestOptions;
  }

  return {
    ...input,
    test_kit: {
      ...currentKit,
      auth: nextAuth,
    },
  } as T extends undefined ? TestOptions : NonNullable<T> & TestOptions;
}

export function withHostedComplianceRunOptions<T extends Partial<ComplyOptions> | undefined>(
  options: T,
  target: HostedComplianceTarget,
  defaultAuthProbeTask?: string,
  defaultApiKey?: string,
): (T extends undefined ? ComplyOptions : NonNullable<T> & ComplyOptions) {
  const input = withHostedAuthTestKit(options, defaultAuthProbeTask, defaultApiKey) as Partial<ComplyOptions>;
  const resolved = withHostedComplianceOptions(input, target);
  const versionEnvelope = input.versionEnvelope
    ?? prereleaseDiscoveryEnvelope(input.wireAdcpVersion ?? resolved.hostedStableLineAlias ?? resolved.version);
  return {
    ...resolved,
    ...(versionEnvelope && { versionEnvelope }),
  } as T extends undefined ? ComplyOptions : NonNullable<T> & ComplyOptions;
}

export function withHostedStoryboardRunOptions<T extends Partial<StoryboardRunOptions> | undefined>(
  options: T,
  target: HostedComplianceTarget,
  defaultAuthProbeTask?: string,
  defaultApiKey?: string,
): (T extends undefined ? StoryboardRunOptions : NonNullable<T> & StoryboardRunOptions) {
  const input = withHostedAuthTestKit(options, defaultAuthProbeTask, defaultApiKey) as Partial<StoryboardRunOptions>;
  const version = resolveHostedComplianceVersion(input.adcpVersion ?? target.version);
  assertHostedArtifacts(version);
  const hostedStableLineAlias = hostedStableLineAliasForVersion(target, version);
  const versionEnvelope = input.versionEnvelope
    ?? prereleaseDiscoveryEnvelope(input.wireAdcpVersion ?? hostedStableLineAlias ?? version);

  return {
    ...input,
    adcpVersion: version,
    schemaRoot: input.schemaRoot ?? hostedSchemaRootForVersion(version, target),
    // Step re-runs validate an echoed release's capabilities the same way
    // comply() does (withHostedComplianceOptions).
    servedReleaseSchemaRoots: input.servedReleaseSchemaRoots ?? hostedServedReleaseSchemaRoots(version),
    ...(hostedStableLineAlias && { wireAdcpVersion: hostedStableLineAlias }),
    ...(versionEnvelope && { versionEnvelope }),
  } as T extends undefined ? StoryboardRunOptions : NonNullable<T> & StoryboardRunOptions;
}

export function withHostedTestOptions<T extends Partial<TestOptions> | undefined>(
  options: T,
  target: HostedComplianceTarget,
  defaultAuthProbeTask?: string,
  defaultApiKey?: string,
): (T extends undefined ? TestOptions : NonNullable<T> & TestOptions) {
  const input = withHostedAuthTestKit(options, defaultAuthProbeTask, defaultApiKey);
  const version = resolveHostedComplianceVersion(input.adcpVersion ?? target.version);
  assertHostedArtifacts(version);
  const hostedStableLineAlias = hostedStableLineAliasForVersion(target, version);
  const versionEnvelope = input.versionEnvelope
    ?? prereleaseDiscoveryEnvelope(input.wireAdcpVersion ?? hostedStableLineAlias ?? version);

  return {
    ...input,
    adcpVersion: version,
    schemaRoot: input.schemaRoot ?? hostedSchemaRootForVersion(version, target),
    ...(hostedStableLineAlias && { wireAdcpVersion: hostedStableLineAlias }),
    ...(versionEnvelope && { versionEnvelope }),
  } as T extends undefined ? TestOptions : NonNullable<T> & TestOptions;
}
