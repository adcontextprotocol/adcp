import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockLog } = vi.hoisted(() => ({
  mockLog: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  },
}));

mockLog.child.mockReturnValue(mockLog);

vi.mock('../../src/logger.js', () => ({
  createLogger: () => mockLog,
  logger: mockLog,
  processRole: 'worker',
  setErrorHook: vi.fn(),
  setLogHook: vi.fn(),
}));

import { CrawlerService, publisherRevalidationSweepConfig } from '../../src/crawler.js';

const DAY_MS = 24 * 60 * 60_000;

function enqueueResult(overrides: Record<string, unknown> = {}) {
  return {
    lockAcquired: true,
    enqueuedLastHour: 0,
    outstanding: 0,
    budget: 75,
    selected: 75,
    neverValidated: 40,
    oldestLastValidated: new Date('2026-04-28T10:24:54Z'),
    previousBatch: null,
    ...overrides,
  };
}

function makeContext(result = enqueueResult()) {
  const crawlRequestsDb = {
    enqueueRevalidationSweep: vi.fn().mockResolvedValue(result),
  };
  const ctx = Object.create((CrawlerService as any).prototype);
  Object.assign(ctx, {
    publisherCrawlWorkerId: 'worker-1',
    publisherRevalidationSweepRunning: false,
    crawlRequestsDb,
  });
  return { ctx, crawlRequestsDb };
}

describe('publisher re-validation sweep config', () => {
  it('defaults to a 7-day threshold at 300 domains an hour in 15-minute runs', () => {
    expect(publisherRevalidationSweepConfig({})).toEqual({
      enabled: true,
      staleAfterDays: 7,
      hourlyLimit: 300,
      intervalMinutes: 15,
      perRunLimit: 75,
    });
  });

  it('reads each knob from the environment and derives the per-run cap', () => {
    expect(publisherRevalidationSweepConfig({
      PUBLISHER_REVALIDATION_SWEEP_STALE_DAYS: '14',
      PUBLISHER_REVALIDATION_SWEEP_HOURLY_LIMIT: '100',
      PUBLISHER_REVALIDATION_SWEEP_INTERVAL_MINUTES: '20',
    })).toEqual({
      enabled: true,
      staleAfterDays: 14,
      hourlyLimit: 100,
      intervalMinutes: 20,
      perRunLimit: 34,
    });
    expect(publisherRevalidationSweepConfig({ PUBLISHER_REVALIDATION_SWEEP_ENABLED: 'false' }).enabled).toBe(false);
  });

  it('falls back to the default for an invalid value instead of failing startup', () => {
    const config = publisherRevalidationSweepConfig({
      PUBLISHER_REVALIDATION_SWEEP_HOURLY_LIMIT: 'lots',
      PUBLISHER_REVALIDATION_SWEEP_INTERVAL_MINUTES: '90',
      PUBLISHER_REVALIDATION_SWEEP_STALE_DAYS: '0',
    });
    expect(config).toMatchObject({ hourlyLimit: 300, intervalMinutes: 15, staleAfterDays: 7 });
    expect(mockLog.warn).toHaveBeenCalledWith(
      expect.objectContaining({ setting: 'PUBLISHER_REVALIDATION_SWEEP_INTERVAL_MINUTES', value: '90' }),
      'Ignoring invalid publisher re-validation sweep setting',
    );
  });
});

describe('CrawlerService publisher re-validation sweep', () => {
  const originalQueueFlag = process.env.PUBLISHER_CRAWL_QUEUE_ENABLED;

  beforeEach(() => {
    vi.clearAllMocks();
    mockLog.child.mockReturnValue(mockLog);
    process.env.PUBLISHER_CRAWL_QUEUE_ENABLED = 'true';
  });

  afterEach(() => {
    vi.useRealTimers();
    if (originalQueueFlag === undefined) delete process.env.PUBLISHER_CRAWL_QUEUE_ENABLED;
    else process.env.PUBLISHER_CRAWL_QUEUE_ENABLED = originalQueueFlag;
  });

  it('enqueues through the database with the configured threshold, caps and spread', async () => {
    const { ctx, crawlRequestsDb } = makeContext();

    await ctx.runPublisherRevalidationSweep(publisherRevalidationSweepConfig({}));

    expect(crawlRequestsDb.enqueueRevalidationSweep).toHaveBeenCalledWith({
      staleAfterMs: 7 * DAY_MS,
      hourlyLimit: 300,
      perRunLimit: 75,
      spreadMs: 15 * 60_000,
      historyWindowMs: 30 * DAY_MS,
      maxAttempts: 2,
    });
  });

  it('logs the run counts and how the previous batch fared, including authorizations removed', async () => {
    const { ctx } = makeContext(enqueueResult({
      previousBatch: {
        enqueuedAt: new Date('2026-12-20T14:00:00Z'),
        selected: 75,
        completed: 60,
        invalid: 12,
        failed: 1,
        outstanding: 2,
        catalogAuthorizationsRetired: 9,
        legacyAuthorizationsRemoved: 7,
      },
    }));

    await ctx.runPublisherRevalidationSweep(publisherRevalidationSweepConfig({}));

    expect(mockLog.info).toHaveBeenCalledWith(
      expect.objectContaining({
        crawl_source: 'revalidation_sweep',
        selected: 75,
        never_validated: 40,
        oldest_last_validated: '2026-04-28T10:24:54.000Z',
        previous_batch_selected: 75,
        previous_batch_validated: 60,
        previous_batch_invalid: 12,
        previous_batch_failed: 1,
        previous_batch_outstanding: 2,
        previous_batch_catalog_authorizations_retired: 9,
        previous_batch_legacy_authorizations_removed: 7,
      }),
      'Publisher re-validation sweep run',
    );
  });

  it('logs a skip when another instance holds the sweep lock', async () => {
    const { ctx } = makeContext(enqueueResult({ lockAcquired: false, selected: 0, budget: 0 }));

    const result = await ctx.runPublisherRevalidationSweep(publisherRevalidationSweepConfig({}));

    expect(result.lockAcquired).toBe(false);
    expect(mockLog.info).toHaveBeenCalledWith(
      expect.objectContaining({ crawl_worker_id: 'worker-1' }),
      'Publisher re-validation sweep skipped: another instance is running it',
    );
    expect(mockLog.info).not.toHaveBeenCalledWith(expect.anything(), 'Publisher re-validation sweep run');
  });

  it('does not overlap runs on one instance', async () => {
    let release!: () => void;
    const { ctx, crawlRequestsDb } = makeContext();
    crawlRequestsDb.enqueueRevalidationSweep.mockImplementationOnce(
      () => new Promise((resolve) => { release = () => resolve(enqueueResult()); }),
    );
    const config = publisherRevalidationSweepConfig({});

    const first = ctx.runPublisherRevalidationSweep(config);
    await expect(ctx.runPublisherRevalidationSweep(config)).resolves.toBeNull();
    release();
    await first;
    expect(crawlRequestsDb.enqueueRevalidationSweep).toHaveBeenCalledOnce();
    expect(ctx.publisherRevalidationSweepRunning).toBe(false);
  });

  it('runs a minute after start and then on every interval', async () => {
    vi.useFakeTimers();
    const { ctx, crawlRequestsDb } = makeContext();

    expect(ctx.startPeriodicPublisherRevalidationSweep(publisherRevalidationSweepConfig({}))).toBe(true);
    expect(crawlRequestsDb.enqueueRevalidationSweep).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(crawlRequestsDb.enqueueRevalidationSweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(crawlRequestsDb.enqueueRevalidationSweep).toHaveBeenCalledTimes(2);

    ctx.stopPeriodicPublisherRevalidationSweep();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(crawlRequestsDb.enqueueRevalidationSweep).toHaveBeenCalledTimes(2);
  });

  it('stays off when disabled or when the durable queue is off', () => {
    const { ctx, crawlRequestsDb } = makeContext();

    expect(ctx.startPeriodicPublisherRevalidationSweep(
      publisherRevalidationSweepConfig({ PUBLISHER_REVALIDATION_SWEEP_ENABLED: 'false' }),
    )).toBe(false);
    process.env.PUBLISHER_CRAWL_QUEUE_ENABLED = 'false';
    expect(ctx.startPeriodicPublisherRevalidationSweep(publisherRevalidationSweepConfig({}))).toBe(false);
    expect(ctx.publisherRevalidationSweepIntervalId ?? null).toBeNull();
    expect(crawlRequestsDb.enqueueRevalidationSweep).not.toHaveBeenCalled();
  });
});

describe('single-domain crawl reconcile attribution', () => {
  function makeCrawlContext() {
    const ctx = Object.create((CrawlerService as any).prototype);
    Object.assign(ctx, {
      crawling: false,
      coordinateCrawlsAcrossInstances: false,
      adAgentsManager: {
        validateDomain: vi.fn().mockResolvedValue({
          valid: true,
          errors: [],
          warnings: [],
          domain: 'publisher.example',
          url: 'https://publisher.example/.well-known/adagents.json',
          raw_data: { authorized_agents: [{ url: 'https://kept.example/mcp', authorized_for: 'display' }] },
          status_code: 200,
          discovery_method: 'direct',
          resolved_url: 'https://publisher.example/.well-known/adagents.json',
        }),
      },
      federatedIndex: {
        getAuthorizationsForDomain: vi.fn().mockResolvedValue([]),
        recordAgentFromAdagentsJson: vi.fn().mockResolvedValue(undefined),
      },
      cacheAdagentsManifest: vi.fn().mockResolvedValue({
        collectionEvents: [],
        changedFields: ['authorized_agents'],
        managerRevalidationsEnqueued: 0,
        catalogAuthorizationsRetired: 4,
      }),
      reconcileLegacyAdagentsAgents: vi.fn().mockResolvedValue(3),
      recordPropertiesForAgent: vi.fn().mockResolvedValue(undefined),
      fanOutPublisherPropertiesAuthorizations: vi.fn().mockResolvedValue(undefined),
      scanBrandForDomain: vi.fn().mockResolvedValue(undefined),
      buildInventoryProfiles: vi.fn().mockResolvedValue(new Map()),
    });
    return ctx;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockLog.child.mockReturnValue(mockLog);
  });

  it('attributes a sweep crawl to the sweep and reports what its reconcile removed', async () => {
    const ctx = makeCrawlContext();
    const reconcileCounts = { catalogAuthorizationsRetired: 0, legacyAuthorizationsRemoved: 0 };

    await expect(ctx.crawlSingleDomain('publisher.example', {
      requestId: 'request-1',
      source: 'revalidation_sweep',
      reconcileCounts,
    })).resolves.toBe('completed');

    expect(ctx.cacheAdagentsManifest).toHaveBeenCalledWith(
      'publisher.example',
      expect.anything(),
      expect.objectContaining({ eventActor: 'pipeline:revalidation_sweep', eventSource: 'revalidation_sweep' }),
    );
    expect(reconcileCounts).toEqual({ catalogAuthorizationsRetired: 4, legacyAuthorizationsRemoved: 3 });
    expect(mockLog.info).toHaveBeenCalledWith(
      expect.objectContaining({
        crawl_source: 'revalidation_sweep',
        catalog_authorizations_retired: 4,
        legacy_authorizations_removed: 3,
      }),
      'Publisher reconcile removed authorizations its manifest no longer lists',
    );
  });

  it('keeps the crawl-request attribution for other sources', async () => {
    const ctx = makeCrawlContext();

    await ctx.crawlSingleDomain('publisher.example', { requestId: 'request-2', source: 'api:crawl-request' });

    expect(ctx.cacheAdagentsManifest).toHaveBeenCalledWith(
      'publisher.example',
      expect.anything(),
      expect.objectContaining({ eventActor: 'api:crawl-request', eventSource: 'crawl_request' }),
    );
  });
});
