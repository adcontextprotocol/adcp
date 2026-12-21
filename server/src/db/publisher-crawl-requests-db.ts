import { getClient, query, withDatabaseDeadline } from './client.js';

const CRAWL_REQUEST_DB_DEADLINE_MS = 5_000;

export type PublisherCrawlRequestStatus =
  | 'queued'
  | 'running'
  | 'deferred'
  | 'retrying'
  | 'completed'
  | 'invalid'
  | 'failed';

export type PublisherCrawlRequesterType = 'user' | 'static_admin' | 'system';

/** Queue `source` of the rows the scheduled publisher re-validation sweep enqueues. */
export const REVALIDATION_SWEEP_SOURCE = 'revalidation_sweep';

export interface PublisherCrawlRequest {
  id: string;
  publisher_domain: string;
  source: string;
  requester_type: PublisherCrawlRequesterType;
  requested_by_user_id: string | null;
  status: PublisherCrawlRequestStatus;
  attempts: number;
  max_attempts: number;
  available_at: Date;
  lease_owner: string | null;
  lease_token: string | null;
  lease_expires_at: Date | null;
  heartbeat_at: Date | null;
  last_attempted_at: Date | null;
  last_error_code: string | null;
  last_error: string | null;
  created_at: Date;
  started_at: Date | null;
  completed_at: Date | null;
  updated_at: Date;
  catalog_authorizations_retired?: number | null;
  legacy_authorizations_removed?: number | null;
  /** Consecutive-missing count a sweep check reached; null when it did not count. */
  adagents_missing_strike?: number | null;
  /** The sweep check cleared the cached manifest after consecutive 404/410s. */
  cache_cleared_missing?: boolean;
  cleared_catalog_authorizations_retired?: number | null;
  cleared_legacy_authorizations_removed?: number | null;
}

/** Authorizations a completed crawl's reconcile removed, recorded on the request. */
export interface PublisherCrawlReconcileCounts {
  catalogAuthorizationsRetired: number;
  /** Null when the legacy reconcile failed or its count was unavailable. */
  legacyAuthorizationsRemoved: number | null;
}

export interface RevalidationSweepEnqueueOptions {
  /** A publisher is due once `last_validated` is older than this, or NULL. */
  staleAfterMs: number;
  /** Rows the sweep may create in any rolling hour, across all instances. */
  hourlyLimit: number;
  /** Rows one run may create; sweep rows still outstanding count against it. */
  perRunLimit: number;
  /** Spread the batch's `available_at` evenly over this window. */
  spreadMs: number;
  /** Queue history older than this is gone (retention), so backoff looks no further back. */
  historyWindowMs: number;
  maxAttempts: number;
}

/** How the most recent earlier sweep batch (one run's rows) has fared so far. */
export interface RevalidationSweepBatchOutcome {
  enqueuedAt: Date;
  selected: number;
  completed: number;
  invalid: number;
  failed: number;
  outstanding: number;
  /** Ordinary reconcile removals: agents the publisher's manifest no longer lists. */
  catalogAuthorizationsRetired: number;
  legacyAuthorizationsRemoved: number;
  /** Checks that found the publisher's adagents.json missing (404/410) and counted it. */
  missingCounted: number;
  /** Checks that reached the threshold and cleared the cached manifest. */
  cachesClearedMissing: number;
  /** Removals those clears made, counted apart from the reconcile's. */
  clearedCatalogAuthorizationsRetired: number;
  clearedLegacyAuthorizationsRemoved: number;
}

export interface RevalidationSweepEnqueueResult {
  /** False when another instance holds the sweep lock; nothing was enqueued. */
  lockAcquired: boolean;
  enqueuedLastHour: number;
  outstanding: number;
  budget: number;
  selected: number;
  neverValidated: number;
  oldestLastValidated: Date | null;
  previousBatch: RevalidationSweepBatchOutcome | null;
}

export interface ClaimedPublisherCrawlRequest extends PublisherCrawlRequest {
  status: 'running';
  lease_owner: string;
  lease_token: string;
  lease_expires_at: Date;
  was_reclaimed: boolean;
}

export interface ClaimPublisherCrawlRequestsResult {
  requests: ClaimedPublisherCrawlRequest[];
  terminalizedExpired: number;
}

export class CrawlRequestRateLimitError extends Error {
  constructor(
    readonly scope: 'domain' | 'requester',
    readonly retryAfterSeconds: number,
  ) {
    super(scope === 'domain'
      ? 'Rate limit exceeded for this domain'
      : 'Hourly crawl request limit exceeded');
    this.name = 'CrawlRequestRateLimitError';
  }
}

export class CrawlQueueCapacityError extends Error {
  constructor(readonly capacity: number) {
    super('Publisher crawl queue is at capacity');
    this.name = 'CrawlQueueCapacityError';
  }
}

export interface CreatePublisherCrawlRequestInput {
  id: string;
  domain: string;
  source: string;
  requesterType: Exclude<PublisherCrawlRequesterType, 'system'>;
  requestedByUserId: string | null;
  domainWindowMs?: number;
  requesterWindowMs?: number;
  requesterLimit?: number;
  activeQueueCapacity?: number;
}

export interface PublisherCrawlQueueHealth {
  queued: number;
  running: number;
  deferred: number;
  retrying: number;
  expired_leases: number;
  oldest_due_at: Date | null;
  oldest_running_at: Date | null;
}

function retryAfterSeconds(retryAt: Date): number {
  return Math.max(1, Math.ceil((retryAt.getTime() - Date.now()) / 1_000));
}

export class PublisherCrawlRequestsDatabase {
  /**
   * Persist admission and enforce cross-instance limits in one transaction.
   * Advisory transaction locks serialize both requester and domain limits
   * across web instances without surviving the transaction.
   */
  async create(input: CreatePublisherCrawlRequestInput): Promise<PublisherCrawlRequest> {
    const domainWindowMs = input.domainWindowMs ?? 5 * 60_000;
    const requesterWindowMs = input.requesterWindowMs ?? 60 * 60_000;
    const requesterLimit = input.requesterLimit ?? 30;
    const activeQueueCapacity = input.activeQueueCapacity ?? 10_000;
    const client = await getClient();
    let transactionStarted = false;
    try {
      await client.query('BEGIN');
      transactionStarted = true;
      await client.query("SELECT set_config('statement_timeout', '5000ms', true)");
      await client.query("SELECT set_config('lock_timeout', '2000ms', true)");
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        'publisher-crawl-capacity',
      ]);
      const capacity = await client.query<{ active_count: string }>(
        `SELECT COUNT(*)::text AS active_count
           FROM publisher_crawl_requests
          WHERE status IN ('queued', 'running', 'deferred', 'retrying')`,
      );
      if (Number(capacity.rows[0]?.active_count ?? 0) >= activeQueueCapacity) {
        throw new CrawlQueueCapacityError(activeQueueCapacity);
      }
      const requesterKey = input.requesterType === 'user'
        ? input.requestedByUserId
        : 'static_admin';
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `publisher-crawl-requester:${requesterKey}`,
      ]);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `publisher-crawl-domain:${input.domain}`,
      ]);

      // System rows (the re-validation sweep) are background work. A sweep
      // row scheduled for later in its batch must not make a person's
      // explicit request for the same publisher wait out the domain window.
      const domainLimit = await client.query<{ retry_at: Date }>(
        `SELECT created_at + ($2::double precision * INTERVAL '1 millisecond') AS retry_at
           FROM publisher_crawl_requests
          WHERE publisher_domain = $1
            AND requester_type <> 'system'
            AND created_at > NOW() - ($2::double precision * INTERVAL '1 millisecond')
          ORDER BY created_at DESC
          LIMIT 1`,
        [input.domain, domainWindowMs],
      );
      if (domainLimit.rows[0]) {
        throw new CrawlRequestRateLimitError('domain', retryAfterSeconds(domainLimit.rows[0].retry_at));
      }

      const requesterLimitResult = await client.query<{ request_count: string; retry_at: Date | null }>(
        `SELECT COUNT(*)::text AS request_count,
                MIN(created_at) + ($3::double precision * INTERVAL '1 millisecond') AS retry_at
           FROM publisher_crawl_requests
          WHERE requester_type = $1
            AND requested_by_user_id IS NOT DISTINCT FROM $2
            AND created_at > NOW() - ($3::double precision * INTERVAL '1 millisecond')`,
        [input.requesterType, input.requestedByUserId, requesterWindowMs],
      );
      const requesterState = requesterLimitResult.rows[0];
      if (Number(requesterState?.request_count ?? 0) >= requesterLimit) {
        throw new CrawlRequestRateLimitError(
          'requester',
          requesterState?.retry_at ? retryAfterSeconds(requesterState.retry_at) : Math.ceil(requesterWindowMs / 1_000),
        );
      }

      const inserted = await client.query<PublisherCrawlRequest>(
        `INSERT INTO publisher_crawl_requests
           (id, publisher_domain, source, requester_type, requested_by_user_id)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [input.id, input.domain, input.source, input.requesterType, input.requestedByUserId],
      );
      await client.query('COMMIT');
      return inserted.rows[0];
    } catch (error) {
      if (transactionStarted) await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getById(id: string): Promise<PublisherCrawlRequest | null> {
    return withDatabaseDeadline(
      Date.now() + CRAWL_REQUEST_DB_DEADLINE_MS,
      async () => {
        const result = await query<PublisherCrawlRequest>(
          'SELECT * FROM publisher_crawl_requests WHERE id = $1',
          [id],
        );
        return result.rows[0] ?? null;
      },
    );
  }

  /** Claim due work, including expired leases, without waiting on peers. */
  async claimDue(
    workerId: string,
    limit: number,
    leaseMs: number,
  ): Promise<ClaimPublisherCrawlRequestsResult> {
    const client = await getClient();
    let transactionStarted = false;
    try {
      await client.query('BEGIN');
      transactionStarted = true;
      await client.query("SELECT set_config('statement_timeout', '5000ms', true)");
      await client.query("SELECT set_config('lock_timeout', '2000ms', true)");

      // An expired final attempt is terminal; do not leave it permanently
      // running merely because it is no longer eligible for another claim.
      const expiredFinal = await client.query(
        `UPDATE publisher_crawl_requests
            SET status = 'failed',
                completed_at = NOW(),
                updated_at = NOW(),
                lease_owner = NULL,
                lease_token = NULL,
                lease_expires_at = NULL,
                heartbeat_at = NULL,
                last_error_code = COALESCE(last_error_code, 'lease_expired'),
                last_error = COALESCE(last_error, 'Worker lease expired after the final attempt')
          WHERE status = 'running'
            AND lease_expires_at <= NOW()
            AND attempts >= max_attempts
            AND pg_try_advisory_xact_lock(
              hashtextextended('publisher-crawl-fence:' || id::text, 0)
            )`,
      );

      const result = await client.query<ClaimedPublisherCrawlRequest>(
        `WITH candidates AS MATERIALIZED (
           SELECT id, status = 'running' AS was_reclaimed
             FROM publisher_crawl_requests
            WHERE attempts < max_attempts
              AND (
                (status IN ('queued', 'deferred', 'retrying') AND available_at <= NOW())
                OR (status = 'running' AND lease_expires_at <= NOW())
              )
            ORDER BY available_at ASC, created_at ASC
            FOR UPDATE SKIP LOCKED
            LIMIT $2
         ), due AS (
           SELECT *
             FROM candidates
            WHERE pg_try_advisory_xact_lock(
              hashtextextended('publisher-crawl-fence:' || id::text, 0)
            )
         )
         UPDATE publisher_crawl_requests AS requests
            SET status = 'running',
                attempts = requests.attempts + 1,
                lease_owner = $1,
                lease_token = gen_random_uuid(),
                lease_expires_at = NOW() + ($3::double precision * INTERVAL '1 millisecond'),
                heartbeat_at = NOW(),
                last_attempted_at = NOW(),
                started_at = COALESCE(requests.started_at, NOW()),
                completed_at = NULL,
                updated_at = NOW()
           FROM due
          WHERE requests.id = due.id
         RETURNING requests.*,
                   COALESCE((SELECT due.was_reclaimed FROM due WHERE due.id = requests.id), false)
                     AS was_reclaimed`,
        [workerId, Math.max(1, Math.min(limit, 100)), leaseMs],
      );
      await client.query('COMMIT');
      return {
        requests: result.rows,
        terminalizedExpired: expiredFinal.rowCount ?? 0,
      };
    } catch (error) {
      if (transactionStarted) await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async heartbeat(id: string, leaseToken: string, leaseMs: number): Promise<boolean> {
    return withDatabaseDeadline(
      Date.now() + CRAWL_REQUEST_DB_DEADLINE_MS,
      async () => {
        const result = await query(
          `UPDATE publisher_crawl_requests
              SET heartbeat_at = NOW(),
                  lease_expires_at = NOW() + ($3::double precision * INTERVAL '1 millisecond'),
                  updated_at = NOW()
            WHERE id = $1 AND status = 'running' AND lease_token = $2
              AND lease_expires_at > NOW()`,
          [id, leaseToken, leaseMs],
        );
        return (result.rowCount ?? 0) === 1;
      },
      { readOnly: false },
    );
  }

  async markCompleted(
    id: string,
    leaseToken: string,
    status: 'completed' | 'invalid',
    reconcile?: PublisherCrawlReconcileCounts,
  ): Promise<boolean> {
    return withDatabaseDeadline(
      Date.now() + CRAWL_REQUEST_DB_DEADLINE_MS,
      async () => {
        const result = await query(
          `UPDATE publisher_crawl_requests
              SET status = $3,
                  completed_at = NOW(),
                  updated_at = NOW(),
                  lease_owner = NULL,
                  lease_token = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  last_error_code = CASE
                    WHEN $3 = 'invalid' THEN 'publisher_manifest_invalid'
                    ELSE NULL
                  END,
                  last_error = NULL,
                  catalog_authorizations_retired = $4,
                  legacy_authorizations_removed = $5
            WHERE id = $1 AND status = 'running' AND lease_token = $2`,
          [
            id,
            leaseToken,
            status,
            reconcile?.catalogAuthorizationsRetired ?? null,
            reconcile?.legacyAuthorizationsRemoved ?? null,
          ],
        );
        return (result.rowCount ?? 0) === 1;
      },
      { readOnly: false },
    );
  }

  /** Full-crawl contention is neutral: make the row due later and refund the claim attempt. */
  async markDeferred(
    id: string,
    leaseToken: string,
    delayMs: number,
    reason: string,
  ): Promise<boolean> {
    return withDatabaseDeadline(
      Date.now() + CRAWL_REQUEST_DB_DEADLINE_MS,
      async () => {
        const result = await query(
          `UPDATE publisher_crawl_requests
              SET status = 'deferred',
                  attempts = GREATEST(attempts - 1, 0),
                  available_at = NOW() + ($3::double precision * INTERVAL '1 millisecond'),
                  updated_at = NOW(),
                  lease_owner = NULL,
                  lease_token = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  last_error_code = 'crawl_deferred',
                  last_error = LEFT($4, 500)
            WHERE id = $1 AND status = 'running' AND lease_token = $2`,
          [id, leaseToken, delayMs, reason],
        );
        return (result.rowCount ?? 0) === 1;
      },
      { readOnly: false },
    );
  }

  async markFailedAttempt(
    id: string,
    leaseToken: string,
    errorCode: string,
    errorMessage: string,
    options: { terminal?: boolean } = {},
  ): Promise<PublisherCrawlRequest | null> {
    // `terminal` ends the request on this attempt whatever its budget: the
    // failure is one a retry would only repeat.
    return withDatabaseDeadline(
      Date.now() + CRAWL_REQUEST_DB_DEADLINE_MS,
      async () => {
        const result = await query<PublisherCrawlRequest>(
          `UPDATE publisher_crawl_requests
              SET status = CASE WHEN attempts >= max_attempts OR $5::boolean THEN 'failed' ELSE 'retrying' END,
                  available_at = NOW() + CASE
                    WHEN attempts <= 1 THEN INTERVAL '1 minute'
                    WHEN attempts = 2 THEN INTERVAL '5 minutes'
                    WHEN attempts = 3 THEN INTERVAL '30 minutes'
                    ELSE INTERVAL '2 hours'
                  END,
                  completed_at = CASE WHEN attempts >= max_attempts OR $5::boolean THEN NOW() ELSE NULL END,
                  updated_at = NOW(),
                  lease_owner = NULL,
                  lease_token = NULL,
                  lease_expires_at = NULL,
                  heartbeat_at = NULL,
                  last_error_code = LEFT($3, 100),
                  last_error = LEFT($4, 500)
            WHERE id = $1 AND status = 'running' AND lease_token = $2
            RETURNING *`,
          [id, leaseToken, errorCode, errorMessage, options.terminal === true],
        );
        return result.rows[0] ?? null;
      },
      { readOnly: false },
    );
  }

  async deleteTerminalBefore(retainAfter: Date, limit: number = 1_000): Promise<number> {
    return withDatabaseDeadline(
      Date.now() + CRAWL_REQUEST_DB_DEADLINE_MS,
      async () => {
        const result = await query(
          `WITH expired AS (
             SELECT id
               FROM publisher_crawl_requests
              WHERE status IN ('completed', 'invalid', 'failed')
                AND completed_at < $1
              ORDER BY completed_at ASC
              LIMIT $2
           )
           DELETE FROM publisher_crawl_requests AS requests
            USING expired
            WHERE requests.id = expired.id`,
          [retainAfter, Math.max(1, Math.min(limit, 10_000))],
        );
        return result.rowCount ?? 0;
      },
      { readOnly: false },
    );
  }

  /**
   * Enqueue the publishers whose re-validation is most overdue, as
   * `revalidation_sweep` rows the regular queue worker drains.
   *
   * One transaction, under a transaction-scoped advisory lock: a second
   * instance that ticks at the same moment gets `lockAcquired: false` and
   * enqueues nothing. The hourly budget is counted from the rows already in
   * the table, so it holds across instances and restarts whatever the tick
   * interval.
   *
   * Selection, NULL `last_validated` first and then oldest first, skips a
   * publisher that:
   *   - already has an active request of any source;
   *   - was requested (any source) more recently than the threshold, doubled
   *     for each request that ended invalid or failed in the history window,
   *     up to four times the threshold. `last_validated` does not move when a
   *     re-check fails, so without this a failing domain would head the
   *     selection every run;
   *   - failed its last fetch by any path (`last_http_status` other than 200,
   *     or a recorded `last_validation_error`) within the threshold, judged by
   *     `publishers.updated_at`, which that failure stamped. A 404 or 410
   *     does not hold a publisher back: the sweep is what counts a missing
   *     file toward clearing the cache (migration 646), and the hourly crawl
   *     re-stamps a member-registered publisher's 404 every hour, so the
   *     skip would keep it out of the sweep for good. The queue history
   *     above still spaces out the sweep's own re-checks.
   */
  async enqueueRevalidationSweep(
    options: RevalidationSweepEnqueueOptions,
  ): Promise<RevalidationSweepEnqueueResult> {
    const client = await getClient();
    let transactionStarted = false;
    try {
      await client.query('BEGIN');
      transactionStarted = true;
      await client.query("SELECT set_config('statement_timeout', '15000ms', true)");
      await client.query("SELECT set_config('lock_timeout', '2000ms', true)");
      const lock = await client.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired',
        ['publisher-revalidation-sweep'],
      );
      if (!lock.rows[0]?.acquired) {
        await client.query('ROLLBACK');
        return {
          lockAcquired: false,
          enqueuedLastHour: 0,
          outstanding: 0,
          budget: 0,
          selected: 0,
          neverValidated: 0,
          oldestLastValidated: null,
          previousBatch: null,
        };
      }

      // Every row of one run shares its transaction's created_at, so the
      // latest earlier created_at is the previous run's batch. Read before
      // this run inserts its own.
      const previous = await client.query<{
        enqueued_at: Date;
        selected: string;
        completed: string;
        invalid: string;
        failed: string;
        outstanding: string;
        catalog_authorizations_retired: string;
        legacy_authorizations_removed: string;
        missing_counted: string;
        caches_cleared_missing: string;
        cleared_catalog_authorizations_retired: string;
        cleared_legacy_authorizations_removed: string;
      }>(
        `WITH batch AS (
           SELECT MAX(created_at) AS enqueued_at
             FROM publisher_crawl_requests
            WHERE source = $1
              AND created_at > NOW() - INTERVAL '1 day'
         )
         SELECT batch.enqueued_at,
                COUNT(r.id)::text AS selected,
                COUNT(r.id) FILTER (WHERE r.status = 'completed')::text AS completed,
                COUNT(r.id) FILTER (WHERE r.status = 'invalid')::text AS invalid,
                COUNT(r.id) FILTER (WHERE r.status = 'failed')::text AS failed,
                COUNT(r.id) FILTER (
                  WHERE r.status IN ('queued', 'running', 'deferred', 'retrying')
                )::text AS outstanding,
                COALESCE(SUM(r.catalog_authorizations_retired), 0)::text AS catalog_authorizations_retired,
                COALESCE(SUM(r.legacy_authorizations_removed), 0)::text AS legacy_authorizations_removed,
                COUNT(r.id) FILTER (WHERE r.adagents_missing_strike IS NOT NULL)::text AS missing_counted,
                COUNT(r.id) FILTER (WHERE r.cache_cleared_missing)::text AS caches_cleared_missing,
                COALESCE(SUM(r.cleared_catalog_authorizations_retired), 0)::text AS cleared_catalog_authorizations_retired,
                COALESCE(SUM(r.cleared_legacy_authorizations_removed), 0)::text AS cleared_legacy_authorizations_removed
           FROM batch
           JOIN publisher_crawl_requests r
             ON r.source = $1 AND r.created_at = batch.enqueued_at
          GROUP BY batch.enqueued_at`,
        [REVALIDATION_SWEEP_SOURCE],
      );
      const previousRow = previous.rows[0];
      const previousBatch: RevalidationSweepBatchOutcome | null = previousRow
        ? {
          enqueuedAt: previousRow.enqueued_at,
          selected: Number(previousRow.selected),
          completed: Number(previousRow.completed),
          invalid: Number(previousRow.invalid),
          failed: Number(previousRow.failed),
          outstanding: Number(previousRow.outstanding),
          catalogAuthorizationsRetired: Number(previousRow.catalog_authorizations_retired),
          legacyAuthorizationsRemoved: Number(previousRow.legacy_authorizations_removed),
          missingCounted: Number(previousRow.missing_counted),
          cachesClearedMissing: Number(previousRow.caches_cleared_missing),
          clearedCatalogAuthorizationsRetired: Number(previousRow.cleared_catalog_authorizations_retired),
          clearedLegacyAuthorizationsRemoved: Number(previousRow.cleared_legacy_authorizations_removed),
        }
        : null;

      const usage = await client.query<{ enqueued_last_hour: string; outstanding: string }>(
        `SELECT COUNT(*) FILTER (WHERE created_at > NOW() - INTERVAL '1 hour')::text AS enqueued_last_hour,
                COUNT(*) FILTER (
                  WHERE status IN ('queued', 'running', 'deferred', 'retrying')
                )::text AS outstanding
           FROM publisher_crawl_requests
          WHERE source = $1
            AND (
              created_at > NOW() - INTERVAL '1 hour'
              OR status IN ('queued', 'running', 'deferred', 'retrying')
            )`,
        [REVALIDATION_SWEEP_SOURCE],
      );
      const enqueuedLastHour = Number(usage.rows[0]?.enqueued_last_hour ?? 0);
      const outstanding = Number(usage.rows[0]?.outstanding ?? 0);
      const budget = Math.max(0, Math.min(
        options.perRunLimit - outstanding,
        options.hourlyLimit - enqueuedLastHour,
      ));
      if (budget === 0) {
        await client.query('COMMIT');
        return {
          lockAcquired: true,
          enqueuedLastHour,
          outstanding,
          budget,
          selected: 0,
          neverValidated: 0,
          oldestLastValidated: null,
          previousBatch,
        };
      }

      const candidates = await client.query<{ domain: string; last_validated: Date | null }>(
        `WITH history AS (
           SELECT publisher_domain,
                  MAX(created_at) AS last_requested_at,
                  COUNT(*) FILTER (WHERE status IN ('invalid', 'failed')) AS recent_failures,
                  BOOL_OR(status IN ('queued', 'running', 'deferred', 'retrying')) AS active
             FROM publisher_crawl_requests
            WHERE created_at > NOW() - ($3::double precision * INTERVAL '1 millisecond')
               OR status IN ('queued', 'running', 'deferred', 'retrying')
            GROUP BY publisher_domain
         )
         SELECT p.domain, p.last_validated
           FROM publishers p
           LEFT JOIN history h ON h.publisher_domain = p.domain
          WHERE (p.last_validated IS NULL
                 OR p.last_validated < NOW() - ($1::double precision * INTERVAL '1 millisecond'))
            AND NOT COALESCE(h.active, FALSE)
            AND (
              h.last_requested_at IS NULL
              OR h.last_requested_at < NOW()
                - ($1::double precision * POWER(2, LEAST(h.recent_failures, 2)) * INTERVAL '1 millisecond')
            )
            AND NOT (
              (p.last_validation_error IS NOT NULL
               OR (p.last_http_status IS NOT NULL AND p.last_http_status NOT IN (200, 404, 410)))
              AND p.updated_at > NOW() - ($1::double precision * INTERVAL '1 millisecond')
            )
          ORDER BY p.last_validated ASC NULLS FIRST, p.domain ASC
          LIMIT $2`,
        [options.staleAfterMs, budget, options.historyWindowMs],
      );
      const rows = candidates.rows;
      if (rows.length > 0) {
        const stepMs = rows.length > 1 ? Math.floor(options.spreadMs / rows.length) : 0;
        await client.query(
          `INSERT INTO publisher_crawl_requests
             (id, publisher_domain, source, requester_type, requested_by_user_id,
              max_attempts, available_at)
           SELECT gen_random_uuid(), batch.domain, $2, 'system', NULL, $3,
                  NOW() + ((batch.ord - 1) * $4::double precision * INTERVAL '1 millisecond')
             FROM unnest($1::text[]) WITH ORDINALITY AS batch(domain, ord)`,
          [rows.map((row) => row.domain), REVALIDATION_SWEEP_SOURCE, options.maxAttempts, stepMs],
        );
      }
      await client.query('COMMIT');
      transactionStarted = false;
      const validated = rows
        .map((row) => row.last_validated)
        .filter((value): value is Date => value instanceof Date);
      return {
        lockAcquired: true,
        enqueuedLastHour,
        outstanding,
        budget,
        selected: rows.length,
        neverValidated: rows.length - validated.length,
        oldestLastValidated: validated.length > 0
          ? new Date(Math.min(...validated.map((value) => value.getTime())))
          : null,
        previousBatch,
      };
    } catch (error) {
      if (transactionStarted) await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async getQueueHealth(): Promise<PublisherCrawlQueueHealth> {
    return withDatabaseDeadline(Date.now() + CRAWL_REQUEST_DB_DEADLINE_MS, async () => {
      const result = await query<{
      queued: string;
      running: string;
      deferred: string;
      retrying: string;
      expired_leases: string;
      oldest_due_at: Date | null;
      oldest_running_at: Date | null;
    }>(
      `SELECT COUNT(*) FILTER (WHERE status = 'queued')::text AS queued,
              COUNT(*) FILTER (WHERE status = 'running')::text AS running,
              COUNT(*) FILTER (WHERE status = 'deferred')::text AS deferred,
              COUNT(*) FILTER (WHERE status = 'retrying')::text AS retrying,
              COUNT(*) FILTER (
                WHERE status = 'running' AND lease_expires_at <= NOW()
              )::text AS expired_leases,
              MIN(available_at) FILTER (
                WHERE status IN ('queued', 'deferred', 'retrying') AND available_at <= NOW()
              ) AS oldest_due_at,
              MIN(last_attempted_at) FILTER (WHERE status = 'running') AS oldest_running_at
         FROM publisher_crawl_requests
        WHERE status IN ('queued', 'running', 'deferred', 'retrying')`,
    );
      const row = result.rows[0];
      return {
        queued: Number(row.queued),
        running: Number(row.running),
        deferred: Number(row.deferred),
        retrying: Number(row.retrying),
        expired_leases: Number(row.expired_leases),
        oldest_due_at: row.oldest_due_at,
        oldest_running_at: row.oldest_running_at,
      };
    });
  }
}
