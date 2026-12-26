import rateLimit from 'express-rate-limit';
import type { IncrementResponse, Options, Store } from 'express-rate-limit';
import type { Request, Response } from 'express';
import { createLogger } from '../logger.js';
import { CachedPostgresStore, PostgresStore, type WeightedIncrementStore } from './pg-rate-limit-store.js';

const logger = createLogger('rate-limit');

/**
 * Parse a `Retry-After` header value into delta-seconds. Handles both
 * the number form (express-rate-limit with `standardHeaders: true`
 * emits seconds as a number) and the string form. Returns `undefined`
 * for anything that doesn't look like a positive integer — including
 * zero, which we treat as "no meaningful wait" rather than exposing
 * a degenerate countdown value.
 *
 * Callers surface the value in the 429 body as a proxy-stripped
 * fallback for the header (#2804).
 */
export function parseRetryAfterSeconds(raw: number | string | string[] | undefined): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  }
  if (typeof raw === 'string') {
    const parsed = parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

/**
 * Generate a rate limit key from request, preferring user ID over IP.
 * Uses proper IPv6 subnet masking when falling back to IP addresses.
 */
function generateKey(req: Request): string {
  const userId = (req as any).user?.id;
  if (userId) {
    return userId;
  }

  const ip = req.ip || 'unknown';

  // For IPv6 addresses, mask to /64 subnet to prevent bypass attacks
  // IPv6 users can easily rotate through addresses in their allocation
  if (ip.includes(':')) {
    // Extract first 4 segments (64 bits) of IPv6 address
    const segments = ip.split(':').slice(0, 4);
    return segments.join(':') + '::/64';
  }

  return ip;
}

export const nativeAuthStartRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('native-auth-start:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (_req: Request, res: Response) => {
    res.status(429).json({ error: 'slow_down' });
  },
});

export const nativeAuthTokenRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('native-auth-token:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (_req: Request, res: Response) => {
    res.status(429).json({ error: 'slow_down' });
  },
});

/** Bound anonymous whole-file schema validation before reading multipart input. */
export const jsonUploadValidationRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('json-upload-validation:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (_req: Request, res: Response) => {
    res.status(429).json({ error: 'Too many file validations. Try again in a minute.' });
  },
});

/** Bound anonymous endpoints that fan out into outbound agent probes. */
export const agentCardValidationRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('agent-card-validation:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (_req: Request, res: Response) => {
    res.status(429).json({
      success: false,
      error: 'Agent-card validation rate limit exceeded. Try again later.',
      retryAfter: 60,
    });
  },
});

/**
 * Skip rate limiting for AAO platform admins. Falls back to the ADMIN_EMAILS
 * env var for emergency access, matching requireAdmin semantics.
 */
async function skipForAdmins(req: Request): Promise<boolean> {
  const user = (req as any).user as { id?: string; authWorkosUserId?: string; email?: string; isAdmin?: boolean } | undefined;
  if (!user) return false;

  if ((req as Request & { isStaticAdminApiKey?: boolean }).isStaticAdminApiKey) return true;
  if (process.env.NODE_ENV !== 'production' && user.id?.startsWith('user_dev_') && user.isAdmin === true) return true;

  if (!user.id) return false;

  try {
    const { isAuthenticatedUserAAOAdmin } = await import('../addie/admin-status-lookup.js');
    return await isAuthenticatedUserAAOAdmin({ ...user, id: user.id });
  } catch (err) {
    logger.warn({ err, userId: user.id }, 'admin check failed in rate limiter; applying limit');
    return false;
  }
}

/**
 * Rate limiter for invitation endpoints
 * Limits: 10 invitations per 15 minutes per user
 */
export const invitationRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 requests per window
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('invite:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for invitations');

    res.status(429).json({
      error: 'Too many requests',
      message: 'You have exceeded the invitation limit. Please try again later.',
      retryAfter: Math.ceil(15 * 60), // seconds until reset
    });
  },
});

/**
 * Rate limiter for organization creation
 * Limits: 15 failed attempts per hour per user
 * Successful requests (2xx) don't count against the limit so that
 * legitimate registrations aren't penalized by earlier validation errors.
 */
export const orgCreationRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 15,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('org:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for organization creation');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Too many registration attempts. Please wait an hour and try again, or email hello@agenticadvertising.org for help.',
      retryAfter: Math.ceil(60 * 60),
    });
  },
});

/**
 * True when the request body matches the public REST bootstrap shape on
 * `POST /api/me/member-profile`: `organization_name` + `corporate_domain`
 * present, `display_name` + `slug` absent. The bootstrap rate limiter keys
 * off this so the legacy dashboard profile-edit body (which carries
 * `display_name` + `slug` and full profile fields) bypasses the limiter
 * and keeps its prior unmetered behavior.
 *
 * Exported so the rule can be unit-tested directly — bypassing the test
 * suite's standard `vi.mock` of the limiter — and so any new caller that
 * needs the same dispatch decision uses the same predicate.
 */
export function isMemberProfileBootstrapBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  return (
    typeof b.organization_name === 'string'
    && typeof b.corporate_domain === 'string'
    && typeof b.display_name !== 'string'
    && typeof b.slug !== 'string'
  );
}

/**
 * Rate limiter for the public REST bootstrap path on `POST /api/me/member-profile`.
 * Same envelope as `orgCreationRateLimiter` — 15 failed attempts per hour per
 * user, successful calls don't count — but `skip`s requests whose body does
 * not match the bootstrap shape so the legacy dashboard profile-create path
 * (`display_name` + `slug`) keeps its prior unmetered behavior.
 */
export const memberProfileBootstrapRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 15,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('mp-bootstrap:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  skip: (req) => !isMemberProfileBootstrapBody((req as any).body),
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for member-profile bootstrap');
    res.status(429).json({
      error: 'Too many requests',
      message: 'Too many member-profile bootstrap attempts. Please wait an hour and try again.',
      retryAfter: Math.ceil(60 * 60),
    });
  },
});

/**
 * Rate limiter for brand creation (community submissions)
 * Limits: 60 submissions per hour per user/IP
 */
export const brandCreationRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('brand:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for brand creation');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Brand submission rate limit exceeded. Please try again later.',
      retryAfter: Math.ceil(60 * 60),
    });
  },
});

/**
 * Rate limiter for on-demand brand.json refreshes. Each call makes AAO fetch
 * the brand's origin, so it is bounded per caller as well as per domain.
 * Limits: 30 refreshes per hour per user/IP
 */
export const brandRefreshRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('brand-refresh:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for brand refresh');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Brand refresh rate limit exceeded. Please try again later.',
      retryAfter: Math.ceil(60 * 60),
    });
  },
});

/**
 * Rate limiter for notification endpoints (polled from nav bell)
 * Limits: 120 requests per minute per user (allows 30s polling across multiple tabs)
 *
 * Uses CachedPostgresStore: increments are served from memory (no DB hit per
 * request) and flushed to Postgres every 15s so counters stay synced across
 * pods. This replaced a direct PostgresStore that was saturating the
 * connection pool on every poll request.
 */
export const notificationRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('notif:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for notifications');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Notification request limit exceeded. Please try again later.',
      retryAfter: 60,
    });
  },
});

/**
 * Rate limiter for storyboard evaluation endpoints.
 * Limits: 10 evaluations per hour per user (each eval makes real HTTP calls to external agents).
 * AAO platform admins bypass this limit so they can debug and curate without hitting it.
 */
export const STORYBOARD_EVAL_RATE_LIMIT_PREFIX = 'storyboard:';

export const storyboardEvalRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  skipFailedRequests: true,
  skip: skipForAdmins,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore(STORYBOARD_EVAL_RATE_LIMIT_PREFIX),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for storyboard evaluation');

    const retryAfter = parseRetryAfterSeconds(res.getHeader('Retry-After'));
    res.status(429).json({
      error: 'Too many requests',
      message: 'Storyboard evaluation limit exceeded (10 per hour). Please try again later.',
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  },
});

/**
 * Rate limiter for the dashboard's lightweight capability discovery probe.
 * This endpoint makes one external agent call, so it remains bounded without
 * consuming the much smaller full storyboard-evaluation budget. The key is
 * the authenticated user: the requested organization is not trusted until the
 * route's ownership check runs after this middleware.
 */
export const CAPABILITY_PROBE_LIMIT_PER_HOUR = 60;
export const CAPABILITY_PROBE_RATE_LIMIT_PREFIX = 'capability-probe:';

export function createCapabilityProbeRateLimiter(options: {
  max?: number;
  store?: Store;
} = {}) {
  const max = options.max ?? CAPABILITY_PROBE_LIMIT_PER_HOUR;
  return rateLimit({
    windowMs: 60 * 60 * 1000,
    max,
    skip: skipForAdmins,
    standardHeaders: true,
    legacyHeaders: false,
    store: options.store ?? new CachedPostgresStore(CAPABILITY_PROBE_RATE_LIMIT_PREFIX),
    keyGenerator: generateKey,
    validate: { keyGeneratorIpFallback: false },
    handler: (req: Request, res: Response) => {
      logger.warn({
        userId: (req as any).user?.id,
        ip: req.ip,
        path: req.path,
      }, 'Rate limit exceeded for capability probe');

      const retryAfter = parseRetryAfterSeconds(res.getHeader('Retry-After'));
      res.status(429).json({
        error: 'Too many requests',
        message: `Capability probe limit exceeded (${max} per hour). Please try again later.`,
        ...(retryAfter !== undefined ? { retryAfter, retry_after: retryAfter } : {}),
      });
    },
  });
}

export const capabilityProbeRateLimiter = createCapabilityProbeRateLimiter();

/**
 * Rate limiter for step-by-step storyboard execution.
 * More generous than full evaluation (60/hour vs 10/hour) since each step is one MCP call.
 */
export const storyboardStepRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 60,
  skipFailedRequests: true,
  skip: skipForAdmins,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('storyboard-step:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for storyboard step execution');

    const retryAfter = parseRetryAfterSeconds(res.getHeader('Retry-After'));
    res.status(429).json({
      error: 'Too many requests',
      message: 'Step execution limit exceeded (60 per hour). Please try again later.',
      ...(retryAfter !== undefined ? { retryAfter } : {}),
    });
  },
});

/**
 * Rate limiter for per-agent dashboard reads (compliance state + history).
 * The Agents dashboard fans out these two reads per saved agent on load,
 * so a member with 10+ agents hits the bulk-resolve cap immediately —
 * those requests aren't bulk, they're idempotent per-item reads.
 * Separate limiter with a ceiling high enough for normal dashboard use
 * (60-agent load × 2 endpoints = 120 req) while still bounding a script
 * that tries to enumerate compliance state for every registered agent.
 * (The sibling auth-status endpoint runs under complianceWriteMiddleware
 * and isn't gated by this limiter.)
 */
export function createAgentReadRateLimiter(options: {
  windowMs?: number;
  max?: number;
  store?: Store;
} = {}) {
  return rateLimit({
    windowMs: options.windowMs ?? 60 * 1000, // 1 minute
    max: options.max ?? 240, // 4/sec sustained; a 60-agent × 2-endpoint burst (120 req) fits with headroom
    standardHeaders: true,
    legacyHeaders: false,
    store: options.store ?? new CachedPostgresStore('agent-read:'),
    keyGenerator: generateKey,
    validate: { keyGeneratorIpFallback: false },
    handler: (req: Request, res: Response) => {
      logger.warn({
        userId: (req as any).user?.id,
        ip: req.ip,
        path: req.path,
      }, 'Rate limit exceeded for agent dashboard reads');

      // standardHeaders emits `Retry-After` / `RateLimit-Reset` with the
      // real remaining window — that's the authoritative signal. We also
      // surface the same value in the JSON body as a proxy-stripped
      // fallback (#2804): some reverse proxies drop non-standard
      // headers, and the dashboard needs SOMETHING to key its countdown
      // off. `retryAfter` is seconds-to-retry, matching the header's
      // delta-seconds format.
      //
      // The HTTP spec (RFC 9110 §10.2.3) also allows an HTTP-date here,
      // but express-rate-limit only emits delta-seconds — so a parseInt
      // is sufficient. If that ever changes (e.g., we swap limiter
      // libraries), the fallback below would need a second parse path.
      const retryAfter = parseRetryAfterSeconds(res.getHeader('Retry-After'));
      res.status(429).json({
        error: 'Too many requests',
        message: 'Agent dashboard read rate limit exceeded. Please try again in a moment.',
        ...(retryAfter !== undefined ? { retryAfter, retry_after: retryAfter } : {}),
      });
    },
  });
}

export const agentReadRateLimiter = createAgentReadRateLimiter();

/**
 * Rate limiter for bulk resolve endpoints
 * Limits: 20 requests per minute per user/IP. Individual endpoints may add a
 * stricter work-weighted limiter when one request can fan out to many targets.
 */
export const bulkResolveRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('resolve:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for bulk resolve');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Bulk resolve rate limit exceeded. Please try again later.',
      retryAfter: 60,
    });
  },
});

/**
 * Adapts an express-rate-limit store so one request can consume multiple hits.
 * express-rate-limit hands the store nothing but a key, so the weight rides in
 * front of the first colon and is stripped here; the underlying store only ever
 * sees the stable caller key, so all request sizes share one counter.
 */
class WeightedStore implements Store {
  readonly localKeys?: boolean;
  readonly prefix?: string;

  constructor(private readonly inner: WeightedIncrementStore) {
    this.localKeys = inner.localKeys;
    this.prefix = inner.prefix;
  }

  init(options: Options): void | Promise<void> {
    return this.inner.init?.(options);
  }

  async increment(weightedKey: string): Promise<IncrementResponse> {
    const { key, weight } = this.parseKey(weightedKey);
    // Consume the whole weight in one atomic operation. A loop of single
    // increments lets concurrent requests interleave, so each reads a total
    // lower than what they collectively spent and both are admitted.
    return this.inner.incrementBy(key, weight);
  }

  async decrement(weightedKey: string): Promise<void> {
    const { key, weight } = this.parseKey(weightedKey);
    for (let i = 0; i < weight; i++) {
      await this.inner.decrement(key);
    }
  }

  resetKey(weightedKey: string): void | Promise<void> {
    return this.inner.resetKey(this.parseKey(weightedKey).key);
  }

  resetAll(): void | Promise<void> {
    return this.inner.resetAll?.();
  }

  shutdown(): void | Promise<void> {
    return this.inner.shutdown?.();
  }

  private parseKey(weightedKey: string): { key: string; weight: number } {
    const separator = weightedKey.indexOf(':');
    const parsed = Number.parseInt(weightedKey.slice(0, separator), 10);
    return {
      key: separator >= 0 ? weightedKey.slice(separator + 1) : weightedKey,
      weight: Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 1,
    };
  }
}

/**
 * Domain-weighted limiter for brand bulk resolution: each unique domain in the
 * request body costs one hit, because each one can trigger its own chain of
 * external brand.json fetches. Backed by PostgresStore rather than the cached
 * store so the ceiling holds across the fleet instead of per pod.
 */
export function createBrandBulkDomainRateLimiter(options: {
  windowMs?: number;
  maxDomains?: number;
  maxDomainsPerRequest?: number;
  store?: WeightedIncrementStore;
} = {}) {
  const maxDomainsPerRequest = options.maxDomainsPerRequest ?? 25;
  return rateLimit({
    windowMs: options.windowMs ?? 60 * 1000,
    max: options.maxDomains ?? 100,
    standardHeaders: true,
    legacyHeaders: false,
    store: new WeightedStore(options.store ?? new PostgresStore('brand-resolve-domains:')),
    keyGenerator: (req: Request) => {
      const domains = Array.isArray(req.body?.domains) ? req.body.domains : [];
      const uniqueDomains = new Set(
        domains
          .filter((domain: unknown): domain is string => typeof domain === 'string')
          .map((domain: string) => domain.trim().toLowerCase()),
      );
      const weight = Math.max(1, Math.min(uniqueDomains.size, maxDomainsPerRequest));
      return `${weight}:${generateKey(req)}`;
    },
    validate: { keyGeneratorIpFallback: false },
    handler: (req: Request, res: Response) => {
      logger.warn({
        userId: (req as any).user?.id,
        ip: req.ip,
        path: req.path,
      }, 'Domain-weighted rate limit exceeded for brand bulk resolve');

      res.status(429).json({
        error: 'Too many requests',
        message: 'Bulk brand resolution domain limit exceeded. Please try again later.',
        retryAfter: 60,
      });
    },
  });
}

export const brandBulkDomainRateLimiter = createBrandBulkDomainRateLimiter();

export const emailPrefsRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('emailprefs:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for email preferences');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Please try again later.',
      retryAfter: 60,
    });
  },
});

/**
 * Rate limiter for the public newsletter subscribe endpoint.
 * Unauthenticated, so keyed strictly by IP (with IPv6 /64 masking).
 * Tighter than emailPrefsRateLimiter because each accepted request sends an
 * email via Resend and may provision a WorkOS user.
 */
export const newsletterSubscribeRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('newsub:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for newsletter subscribe');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Please try again in a minute.',
      retryAfter: 60,
    });
  },
});

/**
 * Rate limiter for the public newsletter confirm GET endpoint.
 * Guards the DB lookup against high-volume token guessing/scraping. Tokens
 * are 256 bits so guessing is infeasible, but we still cap DB traffic.
 */
export const newsletterConfirmRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('newsconfirm:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for newsletter confirm');

    res.redirect('/welcome-subscribed.html?error=expired');
  },
});

/**
 * Rate limiter for content submission endpoint (POST /api/content/propose).
 * Limits: 20 submissions per 10 minutes per user.
 *
 * Protects the editorial queue from accidental floods (member accidentally
 * double-clicks submit) and abuse (scripted member spamming the review
 * channel). 20 submissions in 10 minutes is well above any legitimate
 * editorial cadence — Mary-like one-off drafts aren't affected.
 *
 * Also bounds the downstream Slack notifications and auto-cover-image
 * Gemini calls fired per submission.
 */
export const contentProposeRateLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('content-propose:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for content submission');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Content submission rate limit exceeded (20 per 10 minutes). Please try again later.',
      retryAfter: Math.ceil(10 * 60),
    });
  },
});

/**
 * Rate limiter for admin content write operations (delete, status change)
 * Limits: 30 writes per 15 minutes per user
 */
export const adminContentWriteRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('admin-content:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for admin content writes');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Admin content write rate limit exceeded. Please try again later.',
      retryAfter: Math.ceil(15 * 60),
    });
  },
});

/**
 * Rate limiter for the fetch-url endpoint (URL metadata auto-fill).
 * Limits: 30 fetches per 15 minutes per user.
 *
 * Uses PostgresStore (synchronous DB write per request) rather than
 * CachedPostgresStore because each call already allocates a new undici Agent
 * and makes an outbound HTTP request. The extra DB round-trip is negligible,
 * and it ensures the cap is enforced consistently across all pods without the
 * 15-second in-memory flush window that CachedPostgresStore uses.
 */
export const contentFetchUrlRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new PostgresStore('content-fetch-url:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for URL fetch');

    res.status(429).json({
      error: 'Too many requests',
      message: 'URL fetch rate limit exceeded. Please try again later.',
      retryAfter: Math.ceil(15 * 60),
    });
  },
});

/**
 * Rate limiter for perspective asset uploads.
 * Limits: 30 uploads per hour per authenticated user.
 *
 * Asset uploads buffer data in memory and persist it in Postgres, so this
 * endpoint needs a tighter write ceiling than ordinary content edits.
 */
export const contentAssetUploadRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('content-asset-upload:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for content asset uploads');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Image upload rate limit exceeded (30 per hour). Please try again later.',
      retryAfter: Math.ceil(60 * 60),
    });
  },
});

/**
 * Rate limiter for the unauthenticated /api/registry/publisher endpoint.
 * Tighter than the generic registry read limit because each request fans out
 * to up to 50 DB queries (per-agent rollup cap from PR #4106). At 20 req/min
 * the worst-case load per IP is ~1,000 DB queries/min. Brand bulk resolution
 * has its own domain-weighted limiter because its external-fetch cost differs.
 */
export const registryPublisherRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('reg-pub:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for registry publisher lookup');

    // Static retryAfter is intentional here — callers are external scripts,
    // not a UI countdown, so the full window ceiling is a sufficient hint.
    res.status(429).json({
      error: 'Too many requests',
      message: 'Registry publisher rate limit exceeded. Please try again later.',
      retryAfter: 60,
    });
  },
});

/**
 * Rate limiter for unauthenticated registry read endpoints other than
 * /api/registry/publisher: /api/registry/publishers, /api/registry/operator,
 * /api/registry/publisher/authorization, and /api/registry/lookup/*. These
 * issue a small fixed number of DB queries per call, so a more generous
 * ceiling is appropriate: 60 req/min while still bounding anonymous
 * enumeration.
 */
export const registryReadRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('reg-read:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for registry read');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Registry lookup rate limit exceeded. Please try again later.',
      retryAfter: 60,
    });
  },
});

/**
 * Rate limiter for logo uploads
 * Limits: 10 uploads per hour per user
 */
export const logoUploadRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('logo:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: (req: Request, res: Response) => {
    logger.warn({
      userId: (req as any).user?.id,
      ip: req.ip,
      path: req.path,
    }, 'Rate limit exceeded for logo uploads');

    res.status(429).json({
      error: 'Too many requests',
      message: 'Logo upload rate limit exceeded. Please try again later.',
      retryAfter: Math.ceil(60 * 60),
    });
  },
});

function brandImportLimitHandler(windowLabel: string, retryAfterSeconds: number) {
  return (req: Request, res: Response) => {
    logger.warn({ userId: (req as any).user?.id, ip: req.ip, window: windowLabel }, 'Rate limit exceeded for brand-book import');
    res.status(429).json({
      error: 'Too many requests',
      message: `Brand-book import limit reached (${windowLabel}). Please try again later.`,
      retryAfter: retryAfterSeconds,
    });
  };
}

/**
 * Brand-book import runs a model call per request and is open to anonymous
 * visitors on brandjson.org. Limits: 5 per hour and 20 per day per user/IP.
 */
export const brandImportHourlyRateLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('brand-import-hour:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: brandImportLimitHandler('5 per hour', 60 * 60),
});

export const brandImportDailyRateLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  store: new CachedPostgresStore('brand-import-day:'),
  keyGenerator: generateKey,
  validate: { keyGeneratorIpFallback: false },
  handler: brandImportLimitHandler('20 per day', 24 * 60 * 60),
});
