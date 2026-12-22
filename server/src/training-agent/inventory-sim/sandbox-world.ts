/**
 * The `sandbox_world` controller scenario, served by the inventory tenants:
 *
 *   { "scenario": "sandbox_world", "params": { "operation": "put", "season": { ...a season (SeasonSeed)... } } }
 *   { "scenario": "sandbox_world", "params": { "operation": "get" } }
 *
 * `put` stores a world, a season the caller supplies, in the caller's sandbox
 * session beside the caller's markets, and the tenant then runs the caller's
 * markets on it in place of its own season until `reset_state`. A caller with
 * no world runs the tenant's own season: `effectiveSeedIn` returns that very
 * seed object, so nothing a caller who never uploads sees can differ.
 *
 * A world is accepted on an unused sandbox only, and must fit the tenant that
 * serves it: the tenant's format declarations, channels and delivery types are
 * built once per tenant, so a world may use only what the tenant's own season
 * uses. It must also fit the build budget a host sets for a caller's season
 * (`WORLD_BUILD_BUDGET`). Parsed seasons are kept in a small process cache; a
 * stored world is trusted only after it parses again to the fingerprint stored
 * with it.
 */
import { AdcpError } from '@adcp/sdk/server';
import { loadSandbox, type LoadedSandbox } from '../account-sandbox.js';
import type { SessionState } from '../types.js';
import { ENGINE_VERSION, EngineError, type SeasonSeed } from './engine/index.js';
import { resetMarket } from './market-store.js';
import { SEASON_CHANNELS, SEASON_DELIVERY_TYPES, WORLD_BUILD_BUDGET, canonicalJson, parseSeasonSeed, seasonFingerprint } from './season-file.js';

export const SANDBOX_WORLD_SCENARIO = 'sandbox_world';

/** The most bytes of JSON a world may take. */
export const MAX_SANDBOX_WORLD_BYTES = 262_144;
/** The most problem lines a refusal lists. */
const MAX_DETAIL_LINES = 50;
/** The most parsed worlds the process keeps. */
const WORLD_CACHE_LIMIT = 4;

const WORLD_DOC_PREFIX = 'inventory_world\u001f';
const NEUTRAL_CORRUPT_MESSAGE = 'This sandbox market cannot be loaded. Start again from a new sandbox.';
const BUSY_MESSAGE = 'This sandbox market is busy. Retry shortly.';

/**
 * The principals that hold a credential of their own, the only ones whose put is accepted: a WorkOS organisation,
 * and a per-run demo token, `demo-<words>-<8 or more hex digits>-v<n>`, which each run mints for itself
 * (`demo-apostra-sim-<run id>-<hex>-v1`). The published test-kit tokens (`demo-acme-outdoor-v1`, ...) have no hex
 * segment: every runner of a kit holds the same one, so a world put under it would be every runner's. Any other
 * static key, the public token and a caller with no credential are shared too.
 */
const PER_RUN_DEMO_PRINCIPAL = /^static:demo:demo-[a-z0-9]+(?:-[a-z0-9]+)*-[0-9a-f]{8,}-v\d+$/;

/** Whether the principal holds a credential no other caller holds, so a world put under it is only its own. */
export function holdsOwnCredential(principal: string | undefined): boolean {
  return principal !== undefined && (principal.startsWith('workos:') || PER_RUN_DEMO_PRINCIPAL.test(principal));
}

type Json = Record<string, unknown>;

/** What a caller's sandbox session stores for an uploaded world. */
export interface WorldDocument extends Record<string, unknown> {
  seed_id: string;
  /** The fingerprint of the stored season (`seasonFingerprint`). */
  season_fingerprint: string;
  /** The season as it was put. */
  season: Json;
}

/** Why the caller's sandbox is not unused, or undefined when it is. Reads only. */
export type UsedSandboxReason = (sandbox: LoadedSandbox) => Promise<string | undefined>;

function callerKey(principal: string | undefined): string {
  return principal && principal.length > 0 ? principal : 'anonymous';
}

function worldKey(tenantId: string, principal: string | undefined): string {
  return `${WORLD_DOC_PREFIX}${tenantId}\u001f${callerKey(principal)}`;
}

function isPlainObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The caller's stored world on a tenant, as stored. */
export function readWorld(session: SessionState, tenantId: string, principal: string | undefined): WorldDocument | undefined {
  return session.principalConfigurations.get(worldKey(tenantId, principal)) as WorldDocument | undefined;
}

export function writeWorld(session: SessionState, tenantId: string, principal: string | undefined, doc: WorldDocument): void {
  session.principalConfigurations.set(worldKey(tenantId, principal), doc);
}

/** Remove the caller's world on a tenant. */
export async function resetWorld(tenantId: string, principal: string | undefined): Promise<void> {
  const sandbox = await loadSandbox(principal);
  sandbox.session.principalConfigurations.delete(worldKey(tenantId, principal));
}

/** What a tenant's own season uses, which a world on that tenant may use too. */
interface TenantWorldRules {
  formats: ReadonlySet<string>;
  channels: ReadonlySet<string>;
  deliveryTypes: ReadonlySet<string>;
}

const rulesByTenantSeed = new WeakMap<SeasonSeed, TenantWorldRules>();

function tenantWorldRules(tenantSeed: SeasonSeed): TenantWorldRules {
  let rules = rulesByTenantSeed.get(tenantSeed);
  if (!rules) {
    rules = {
      formats: new Set(tenantSeed.placements.flatMap(placement => placement.formats)),
      channels: new Set(tenantSeed.placements.map(placement => placement.channel)),
      deliveryTypes: new Set(tenantSeed.products.map(product => product.delivery_type)),
    };
    rulesByTenantSeed.set(tenantSeed, rules);
  }
  return rules;
}

/** Channels and delivery types the tenant does not use, read from the raw season: both are valid values the
 * loader accepts, so only the tenant can refuse them. Formats the tenant lacks are the loader's own check. */
function fitProblems(season: unknown, rules: TenantWorldRules): string[] {
  const problems: string[] = [];
  if (!isPlainObject(season)) return problems;
  const list = (items: unknown, path: string, field: string, known: readonly string[], allowed: ReadonlySet<string>, what: string, verb: string) => {
    if (!Array.isArray(items)) return;
    items.forEach((item, i) => {
      if (!isPlainObject(item)) return;
      const value = item[field];
      if (typeof value === 'string' && known.includes(value) && !allowed.has(value)) {
        problems.push(`${path}[${i}].${field}: ${value} is not a ${what} this tenant ${verb}; it ${verb} ${[...allowed].sort().join(', ')}`);
      }
    });
  };
  list(season.placements, 'placements', 'channel', SEASON_CHANNELS, rules.channels, 'channel', 'serves');
  list(season.products, 'products', 'delivery_type', SEASON_DELIVERY_TYPES, rules.deliveryTypes, 'delivery type', 'sells');
  return problems;
}

const OMITTED_LINE = /^\.\.\.and (\d+) more$/;

/** The problem lines of a loader refusal, without the `Season ... is invalid:` header or the indent, and how many
 * more problems the loader found but did not list. */
function problemLines(error: EngineError): { problems: string[]; omitted: number } {
  const [, ...lines] = error.message.split('\n');
  const problems = lines.length > 0 ? lines.map(line => line.replace(/^ {2}/, '')) : [error.message];
  const last = OMITTED_LINE.exec(problems.at(-1) ?? '');
  if (!last) return { problems, omitted: 0 };
  return { problems: problems.slice(0, -1), omitted: Number(last[1]) };
}

type Built = { seed: SeasonSeed } | { problems: string[]; omitted: number };

/** Parse a season for a tenant: the tenant's channels and delivery types, which refuse a world before any traffic is
 * built, then the loader with the tenant's formats and the build budget. */
function buildWorld(season: unknown, tenantSeed: SeasonSeed, source: string): Built {
  const rules = tenantWorldRules(tenantSeed);
  const fit = fitProblems(season, rules);
  if (fit.length > 0) return { problems: fit, omitted: 0 };
  takeBuildToken();
  try {
    return { seed: parseSeasonSeed(season, source, { ...WORLD_BUILD_BUDGET, formats: rules.formats }) };
  } catch (error) {
    if (!(error instanceof EngineError)) throw error;
    return problemLines(error);
  }
}

function refusalDetail(source: string, problems: string[], omitted: number): string {
  const shown = problems.slice(0, MAX_DETAIL_LINES);
  const more = problems.length - shown.length + omitted;
  const lines = more > 0 ? [...shown, `...and ${more} more`] : shown;
  return `Season ${source} is invalid:\n${lines.map(line => `  ${line}`).join('\n')}`;
}

interface CachedWorld {
  /** The canonical JSON of the season the seed was parsed from. */
  season: string;
  seed: SeasonSeed;
}

/** Parsed worlds, least recently used first. The key is the tenant and the stored fingerprint. */
const worldCache = new Map<string, CachedWorld>();

function cacheKey(tenantId: string, fingerprint: string): string {
  return `${tenantId}\u001f${fingerprint}`;
}

function cacheGet(key: string, season: string): SeasonSeed | undefined {
  const cached = worldCache.get(key);
  if (!cached || cached.season !== season) return undefined;
  worldCache.delete(key);
  worldCache.set(key, cached);
  return cached.seed;
}

function cachePut(key: string, season: string, seed: SeasonSeed): void {
  worldCache.delete(key);
  worldCache.set(key, { season, seed });
  while (worldCache.size > WORLD_CACHE_LIMIT) worldCache.delete(worldCache.keys().next().value as string);
}

/** Tests only: forget every parsed world. */
export function clearWorldCacheForTesting(): void {
  worldCache.clear();
}

function busy(): AdcpError {
  return new AdcpError('CONFLICT', { recovery: 'transient', message: BUSY_MESSAGE });
}

function corruptWorld(): AdcpError {
  return new AdcpError('INVALID_STATE', { recovery: 'correctable', message: NEUTRAL_CORRUPT_MESSAGE });
}

/**
 * The season the caller's markets on a tenant run on, from the caller's
 * session: the tenant's own seed object when the caller has no world, else the
 * stored world's seed. A stored world is served from the process cache only
 * when its season is the very one the cache parsed; otherwise it is parsed
 * again, and it must come to the fingerprint stored with it. Anything else
 * throws INVALID_STATE: a world that no longer parses is never swapped for the
 * tenant's season.
 */
export function effectiveSeedIn(session: SessionState, tenantId: string, principal: string | undefined, tenantSeed: SeasonSeed): SeasonSeed {
  const doc = readWorld(session, tenantId, principal) as Partial<WorldDocument> | undefined;
  if (doc === undefined) return tenantSeed;
  if (!isPlainObject(doc) || typeof doc.season_fingerprint !== 'string' || !isPlainObject(doc.season)) throw corruptWorld();
  const canonical = canonicalJson(doc.season);
  const key = cacheKey(tenantId, doc.season_fingerprint);
  const cached = cacheGet(key, canonical);
  if (cached) return cached;
  const built = buildWorld(doc.season, tenantSeed, 'stored world');
  if ('problems' in built || seasonFingerprint(built.seed) !== doc.season_fingerprint || built.seed.seed_id !== doc.seed_id) throw corruptWorld();
  cachePut(key, canonical, built.seed);
  return built.seed;
}

/** `effectiveSeedIn`, loading the caller's session. */
export async function effectiveSeed(tenantId: string, principal: string | undefined, tenantSeed: SeasonSeed): Promise<SeasonSeed> {
  const sandbox = await loadSandbox(principal);
  return effectiveSeedIn(sandbox.session, tenantId, principal, tenantSeed);
}

/** The builds the process allows in a burst, and the builds a second it allows after that. */
export const WORLD_BUILD_BURST = 3;
export const WORLD_BUILD_REFILL_PER_SECOND = 1;

let limiterClock: () => number = () => Date.now();
let buildTokens = WORLD_BUILD_BURST;
let buildTokensAt = limiterClock();

/** Tests only: the clock the build limiter reads, and a full bucket. Omit the clock to restore `Date.now`. */
export function setWorldBuildClockForTesting(clock?: () => number): void {
  limiterClock = clock ?? (() => Date.now());
  buildTokens = WORLD_BUILD_BURST;
  buildTokensAt = limiterClock();
}

/**
 * Spend one of the process's world builds, or refuse with a transient CONFLICT. Every build of a stored or uploaded
 * world takes one, however it is reached: a build is CPU and memory the whole process pays for, and a caller can make
 * the cache miss by cycling through worlds. Serving a cached world costs nothing and never comes here.
 */
function takeBuildToken(): void {
  const now = limiterClock();
  buildTokens = Math.min(WORLD_BUILD_BURST, buildTokens + Math.max(0, now - buildTokensAt) / 1000 * WORLD_BUILD_REFILL_PER_SECOND);
  buildTokensAt = now;
  if (buildTokens < 1) throw busy();
  buildTokens -= 1;
}

let building = false;

/**
 * Run a world build as the process's only one. A request that finds one in progress is refused to retry rather
 * than queued. The build starts on a later turn of the event loop, so a request that arrives while one is waiting
 * to run is refused too.
 */
async function singleFlightBuild<T>(build: () => T): Promise<T> {
  if (building) throw busy();
  building = true;
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    return build();
  } finally {
    building = false;
  }
}

function failure(error: string, detail: string): Json {
  return { success: false, error, error_detail: detail };
}

const ALLOWED_PARAMS: Readonly<Record<'put' | 'get', readonly string[]>> = {
  put: ['operation', 'season'],
  get: ['operation'],
};

function identity(seed: SeasonSeed, uploaded: boolean): Json {
  return { seed_id: seed.seed_id, season_fingerprint: seasonFingerprint(seed), engine_version: ENGINE_VERSION, uploaded };
}

export async function handleSandboxWorld(
  params: Json,
  market: { tenantId: string; seed: SeasonSeed },
  principal: string | undefined,
  usedSandboxReason: UsedSandboxReason,
): Promise<Json> {
  const { tenantId } = market;
  const operation = params.operation;
  if (operation !== 'put' && operation !== 'get') return failure('INVALID_PARAMS', 'sandbox_world requires params.operation: put or get');
  const stray = Object.keys(params).find(key => !ALLOWED_PARAMS[operation].includes(key));
  if (stray !== undefined) {
    return failure('INVALID_PARAMS', `params.${stray} is not a param of the ${operation} operation; it takes ${ALLOWED_PARAMS[operation].join(', ')}`);
  }

  const sandbox = await loadSandbox(principal);
  if (operation === 'get') {
    const seed = effectiveSeedIn(sandbox.session, tenantId, principal, market.seed);
    const stored = readWorld(sandbox.session, tenantId, principal);
    return {
      success: true,
      sandbox_world: { ...identity(seed, stored !== undefined), ...(stored && { season: stored.season }) },
      message: stored ? `World ${seed.seed_id} is in force on ${tenantId}` : `${tenantId} runs its own season ${seed.seed_id}; no world is uploaded`,
    };
  }

  if (!holdsOwnCredential(principal)) {
    return failure('INVALID_PARAMS', 'sandbox_world put needs a credential of your own; this credential is shared');
  }
  const season = params.season;
  if (!isPlainObject(season)) return failure('INVALID_PARAMS', 'put requires params.season, a season (SeasonSeed) as a JSON object');
  const bytes = Buffer.byteLength(JSON.stringify(season), 'utf8');
  if (bytes > MAX_SANDBOX_WORLD_BYTES) {
    return failure('INVALID_PARAMS', `params.season is ${bytes} bytes; a world is limited to ${MAX_SANDBOX_WORLD_BYTES} bytes`);
  }

  const canonical = canonicalJson(season);
  const stored = readWorld(sandbox.session, tenantId, principal);
  if (stored && isPlainObject(stored.season) && canonicalJson(stored.season) === canonical) {
    return {
      success: true,
      sandbox_world: { seed_id: stored.seed_id, season_fingerprint: stored.season_fingerprint, engine_version: ENGINE_VERSION, uploaded: true },
      message: `World ${stored.seed_id} is already in force on ${tenantId}`,
    };
  }
  const reason = await usedSandboxReason(sandbox);
  if (reason) {
    return failure('INVALID_TRANSITION', `put sets the world of an unused sandbox only: ${reason}. Call reset_state on an inventory tenant, then put.`);
  }

  const built = await singleFlightBuild(() => buildWorld(season, market.seed, 'params.season'));
  if ('problems' in built) return failure('INVALID_PARAMS', refusalDetail('params.season', built.problems, built.omitted));

  const { seed } = built;
  const fingerprint = seasonFingerprint(seed);
  writeWorld(sandbox.session, tenantId, principal, { seed_id: seed.seed_id, season_fingerprint: fingerprint, season: structuredClone(season) });
  await resetMarket(tenantId, principal);
  cachePut(cacheKey(tenantId, fingerprint), canonical, seed);
  return {
    success: true,
    sandbox_world: { ...identity(seed, true) },
    message: `World ${seed.seed_id} is in force on ${tenantId} until reset_state`,
  };
}
