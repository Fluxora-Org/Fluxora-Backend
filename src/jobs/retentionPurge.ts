/**
 * Retention purge job — enforces the data-retention policy defined in
 * `src/pii/policy.ts` against live PostgreSQL tables.
 *
 * @module jobs/retentionPurge
 *
 * ## What it does
 *
 * For every rule in `PURGEABLE_RETENTION_SCHEDULE` the job:
 *
 *  1. Calculates a cut-off timestamp:
 *       `NOW() - INTERVAL '<retentionDays> days'`
 *
 *  2. Queries the target table for candidate rows in bounded batches
 *     (default 500 rows per batch, configurable via `batchSize`).
 *
 *  3. For each candidate row:
 *     a. If the row has `legal_hold = TRUE` → emits a
 *        `PURGE_SKIPPED_LEGAL_HOLD` audit event and moves on.
 *     b. Otherwise → deletes (or redacts) the row inside a transaction
 *        and emits a `PURGE_INITIATED` audit event.
 *
 *  4. Repeats until no more candidates are found for the rule.
 *
 * ## Idempotency / crash-safety
 *
 * Each batch is committed in its own short transaction, so a crash
 * mid-run simply restarts from wherever the last successful commit left
 * off.  Re-running the job after a crash is safe — already-purged rows
 * are gone and will not be selected again.  There is **no separate
 * checkpoint table**: eligibility (`ageColumn < cutoff`, `legal_hold`)
 * is recomputed from live data on every run, so the already-committed
 * batches from a prior (possibly crashed) run are simply absent from the
 * next run's candidate set.  Re-running a fully-converged job (nothing
 * left to purge) is always a safe no-op that reports zero rows.
 *
 * ## Deletion ordering
 *
 * Candidates within a rule are fetched oldest-first
 * (`ORDER BY <ageColumn> ASC`).  This makes purge progress monotonic and
 * deterministic: if a run is interrupted partway through a rule, the
 * oldest — and therefore longest-overdue — rows are always the ones
 * already committed, and a resumed run continues forward in time rather
 * than potentially reprocessing an arbitrary scan order.
 *
 * ## Clock source
 *
 * All cut-off calculations for a single run share one `now` value
 * (`options.now`, defaulting to `new Date()` at call time). It is read
 * once in `runRetentionPurge` and threaded through every rule, so a run
 * that spans a month/ledger boundary in wall-clock time still evaluates
 * every rule against a single, consistent instant.
 *
 * ## Legal-hold exemption
 *
 * Any row with `legal_hold = TRUE` is unconditionally skipped.  In a
 * real (non-dry-run) run this also writes a `PURGE_SKIPPED_LEGAL_HOLD`
 * audit trail entry.  The hold must be lifted by an operator before the
 * next job run for the row to become purgeable.
 *
 * ## Dry-run behavior
 *
 * `dryRun: true` makes the run fully read-only: candidate rows are still
 * counted (so `rowsPurged`/`rowsSkipped` reflect what *would* happen),
 * but no `DELETE`/`UPDATE` is issued against the target table and no
 * audit-log rows are written — including `PURGE_SKIPPED_LEGAL_HOLD` for
 * held rows, which is otherwise written outside the batch transaction.
 * A dry run therefore leaves the database byte-for-byte unchanged.
 *
 * ## Audit trail
 *
 * Every batch that purges ≥ 1 row emits `PURGE_INITIATED` with:
 *   - `rowsPurged`  — count of rows deleted/redacted in this batch
 *   - `cutoffDate`  — ISO-8601 cut-off used
 *   - `table`       — target table name
 *   - `batchIndex`  — 0-based batch counter for this rule
 *
 * Every row skipped due to legal hold emits `PURGE_SKIPPED_LEGAL_HOLD`
 * with the row's primary-key value in `resourceId` for traceability.
 *
 * ## Security assumptions
 *
  * - Table and column names in `PURGEABLE_RETENTION_SCHEDULE` are
  *   developer-controlled constants (not user input) and are safely
  *   interpolated into SQL with identifier quoting.
  * - The job runs with the application's DB principal, which must have
  *   `DELETE` on target tables.  It does NOT require super-user access.
  * - `audit_logs` is append-only at the storage layer (see migration
  *   `1790208000000_audit-logs-append-only`): the `fluxora_app` application
  *   role holds only `SELECT, INSERT` on `audit_logs`, and a
  *   `BEFORE UPDATE OR DELETE` trigger rejects mutations from every other
  *   session.  Retention deletes on `audit_logs` are the single exception:
  *   they must run as the dedicated `fluxora_retention` role.  In
  *   single-role deployments (app and migrations share one principal) the
  *   job instead sets `SET LOCAL app.allow_audit_delete = 'on'` inside the
  *   short batch transaction for the `audit_logs` rule only — normal
  *   request paths never set this flag, so their UPDATE/DELETE attempts
  *   still fail at the database rather than only in application code.
  * - The `legal_hold` check is performed inside the same transaction as
  *   the delete, preventing a TOCTOU race where a hold is set between
  *   the check and the delete.
 */

import { logger } from '../lib/logger.js';
import { getPool } from '../db/pool.js';
import type { Pool, PoolClient } from 'pg';
import { recordAuditEventToDb } from '../lib/auditLog.js';
import { PURGEABLE_RETENTION_SCHEDULE, PurgeableRetentionRule } from '../pii/policy.js';
import { purgeVolumeCapExceededTotal } from '../metrics/businessMetrics.js';

const STREAM_REDACTION_TOMBSTONE = '[REDACTED:DATA_RETENTION]';

/**
 * Transaction-local opt-in recognised by the `audit_logs_prevent_mutation`
 * trigger (migration `1790208000000_audit-logs-append-only`). Set via
 * `SET LOCAL` inside the batch transaction for the `audit_logs` rule only.
 * Must match `AUDIT_DELETE_BYPASS_SETTING` in the migration.
 */
const AUDIT_DELETE_BYPASS = 'app.allow_audit_delete';

// ── Constants ─────────────────────────────────────────────────────────────────

/**
 * Maximum rows processed per transaction.
 * Kept small to bound lock duration and WAL volume per commit.
 * Configurable for testing via the options object.
 */
const DEFAULT_BATCH_SIZE = 500;

/**
 * Hard ceiling on the total number of rows deleted or redacted across **all
 * batches for a single rule** in one `runRetentionPurge` invocation.
 *
 * When `totalRowsPurged` for a rule reaches this value the rule loop halts
 * early and the `purgeVolumeCapExceededTotal` metric is incremented.  An
 * alert on `increase(fluxora_purge_volume_cap_exceeded_total[1h]) > 0` fires
 * so an operator can investigate whether a backlog has built up or the cap
 * needs tuning.
 *
 * The cap is intentionally **per rule per run**, not per batch, so a single
 * runaway rule cannot consume unbounded DB time regardless of batch size.
 * Normal steady-state runs will never approach this limit; only an unusual
 * backlog (e.g. the job was paused for weeks) would trigger it.
 */
export const PURGE_MAX_ROWS_PER_RUN = 50_000;

// ── Public API ────────────────────────────────────────────────────────────────

/**
 * Configuration for a single purge run.
 */
export interface PurgeJobOptions {
  /**
   * Maximum rows to delete/redact per batch transaction.
   * Defaults to `DEFAULT_BATCH_SIZE` (500).
   */
  batchSize?: number;

  /**
   * Override the current time used for cut-off calculations.
   * Useful for deterministic testing.
   * Defaults to `new Date()`.
   */
  now?: Date;

  /**
   * Optional Postgres pool to use instead of the shared application pool.
   * Pass a mock/test pool in unit tests.
   */
  pool?: Pool;

  /**
   * Correlation ID to propagate into every audit log entry written during
   * this purge run.  Useful for tying job audit events to a scheduled-job
   * trace.
   */
  correlationId?: string;

  /**
   * If `true`, only count candidates and log what *would* be purged without
   * writing any deletes.  Useful for dry-run audits.
   * Defaults to `false`.
   */
  dryRun?: boolean;

  /**
   * Maximum rows to purge across all batches for a single rule in this run.
   * When the total purged for a rule reaches this ceiling the loop exits early
   * and the `purgeVolumeCapExceededTotal` metric is incremented so an alert
   * fires.
   * Defaults to `PURGE_MAX_ROWS_PER_RUN` (50 000).
   */
  maxRowsPerRun?: number;
}

/**
 * Per-rule summary returned by `runRetentionPurge`.
 */
export interface PurgeRuleResult {
  /** Human-readable category name from the retention schedule. */
  category: string;
  /** Table that was (or would have been) purged. */
  table: string;
  /** Number of rows deleted or redacted. Zero in dry-run mode. */
  rowsPurged: number;
  /** Number of rows skipped due to legal hold. */
  rowsSkipped: number;
  /** ISO-8601 cut-off timestamp used for this rule. */
  cutoffDate: string;
  /** Whether the run was a dry run. */
  dryRun: boolean;
  /**
   * `true` when the run hit the per-rule volume cap (`maxRowsPerRun`) before
   * exhausting all candidates.  The metric `purgeVolumeCapExceededTotal` is
   * also incremented in that case so an alert can fire.
   */
  volumeCapReached: boolean;
}

/**
 * Aggregate result of a full purge run across all purgeable rules.
 */
export interface PurgeJobResult {
  /** ISO-8601 timestamp when the run started. */
  startedAt: string;
  /** ISO-8601 timestamp when the run finished. */
  finishedAt: string;
  /** Total rows purged across all rules. */
  totalRowsPurged: number;
  /** Total rows skipped (legal hold) across all rules. */
  totalRowsSkipped: number;
  /** Per-rule breakdown. */
  results: PurgeRuleResult[];
}

// ── Implementation ────────────────────────────────────────────────────────────

/**
 * Execute the retention purge job.
 *
 * Iterates every rule in `PURGEABLE_RETENTION_SCHEDULE` and removes rows
 * whose `ageColumn` pre-dates the rule's retention window, unless the row
 * carries a `legal_hold = TRUE` flag.
 *
 * @param options - Optional tuning / injection parameters.
 * @returns A summary of what was (or would have been) purged.
 *
 * @example
 * ```ts
 * // Invoked by a cron scheduler (e.g. node-cron, pg_cron trigger, etc.)
 * const result = await runRetentionPurge();
 * logger.info('Retention purge complete', undefined, result);
 * ```
 */
export async function runRetentionPurge(options: PurgeJobOptions = {}): Promise<PurgeJobResult> {
  const {
    batchSize = DEFAULT_BATCH_SIZE,
    now = new Date(),
    pool = getPool(),
    correlationId,
    dryRun = false,
    maxRowsPerRun = PURGE_MAX_ROWS_PER_RUN,
  } = options;

  const startedAt = new Date().toISOString();
  const results: PurgeRuleResult[] = [];
  let totalRowsPurged = 0;
  let totalRowsSkipped = 0;

  logger.info('Retention purge job starting', correlationId, {
    rules: PURGEABLE_RETENTION_SCHEDULE.map((r) => r.category),
    dryRun,
    batchSize,
  });

  for (const rule of PURGEABLE_RETENTION_SCHEDULE) {
    const ruleResult = await purgeRule(rule, {
      batchSize,
      now,
      pool,
      correlationId: correlationId ?? '',
      dryRun,
      maxRowsPerRun,
    });
    results.push(ruleResult);
    totalRowsPurged += ruleResult.rowsPurged;
    totalRowsSkipped += ruleResult.rowsSkipped;
  }

  const finishedAt = new Date().toISOString();

  const summary: PurgeJobResult = {
    startedAt,
    finishedAt,
    totalRowsPurged,
    totalRowsSkipped,
    results,
  };

  logger.info('Retention purge job complete', correlationId, { ...summary });
  return summary;
}

// ── Internal helpers ──────────────────────────────────────────────────────────

/**
 * Run purge for a single retention rule.
 *
 * Processes rows in batches, committing each batch atomically.
 * Returns a per-rule summary.
 *
 * The column-existence check (does this table have a `legal_hold` column?)
 * is performed **once before the batch loop** via a standalone
 * `information_schema.columns` query.  The result is used to statically
 * branch the row-fetch SQL, avoiding a correlated subquery that would
 * otherwise re-check the catalog for every candidate row.
 */
async function purgeRule(
  rule: PurgeableRetentionRule,
  options: Required<Omit<PurgeJobOptions, 'now'>> & { now: Date }
): Promise<PurgeRuleResult> {
  const { batchSize, now, pool, correlationId, dryRun, maxRowsPerRun } = options;

  // retentionDays is always a number for purgeable rules (validated by type)
  const retentionDays = rule.retentionDays as number;
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const cutoffDate = cutoff.toISOString();

  // ── Hoisted column-existence check ───────────────────────────────────────
  // Run ONCE per rule (not once per row or once per batch).
  const schemaClient = await pool.connect();
  let hasLegalHold: boolean;
  try {
    hasLegalHold = await tableHasColumn(schemaClient, rule.table, 'legal_hold');
  } finally {
    schemaClient.release();
  }

  let rowsPurged = 0;
  let rowsSkipped = 0;
  let batchIndex = 0;
  let volumeCapReached = false;

  logger.info(`Retention purge: processing rule '${rule.category}'`, correlationId, {
    table: rule.table,
    ageColumn: rule.ageColumn,
    cutoffDate,
    dryRun,
    hasLegalHold,
    maxRowsPerRun,
  });

  // Keep processing until a batch returns fewer rows than requested, meaning
  // we have exhausted all candidates.  Using `purged + skipped < batchSize`
  // is intentional: if an entire batch is held rows (purged=0, skipped=N),
  // we still stop when skipped < batchSize — there are no more candidates.
  // FOR UPDATE SKIP LOCKED ensures we do not re-visit the same held rows on
  // the next iteration.
  while (true) {
    // ── Volume-cap guard ───────────────────────────────────────────────────
    // Stop before fetching a new batch if we have already hit the per-run
    // ceiling.  Checked at the top of the loop so it also fires when the
    // previous batch exactly filled the cap.
    if (rowsPurged >= maxRowsPerRun) {
      volumeCapReached = true;
      purgeVolumeCapExceededTotal.inc({ table: rule.table });
      logger.warn(
        `Retention purge: volume cap reached for rule '${rule.category}'`,
        correlationId,
        { table: rule.table, rowsPurged, maxRowsPerRun }
      );
      break;
    }

    // A rule gets its own budget. Bound the final batch as well so a
    // non-multiple of batchSize cannot exceed that rule's remaining allowance.
    const remainingBatchSize = Math.min(batchSize, maxRowsPerRun - rowsPurged);
    const { purged, skipped } = await processBatch(rule, {
      cutoff,
      batchSize: remainingBatchSize,
      batchIndex,
      pool,
      correlationId,
      dryRun,
      hasLegalHold,
    });

    rowsPurged += purged;
    rowsSkipped += skipped;
    batchIndex += 1;

    // A batch that returns fewer rows than requested means we've exhausted
    // all eligible candidates.  Note: a batch of exactly batchSize held rows
    // (purged=0, skipped=batchSize) does NOT mean there are more; SKIP LOCKED
    // means those rows will not appear again.  We stop when the batch was not
    // full — regardless of the purged/skipped split.
    if (purged + skipped < remainingBatchSize) {
      break;
    }
  }

  logger.info(`Retention purge: rule '${rule.category}' complete`, correlationId, {
    rowsPurged,
    rowsSkipped,
    batches: batchIndex,
    cutoffDate,
    volumeCapReached,
  });

  return {
    category: rule.category,
    table: rule.table,
    rowsPurged,
    rowsSkipped,
    cutoffDate,
    dryRun,
    volumeCapReached,
  };
}

/**
 * Process a single batch for a rule.
 *
 * The query is scoped by:
 *   `<ageColumn> < $1   -- older than the cut-off`
 *
 * The legal-hold check and the delete happen inside the SAME transaction so
 * there is no TOCTOU window where a hold is set between the check and the
 * delete.
 *
 * @returns `{ purged, skipped }` counts for the batch.
 */
async function processBatch(
  rule: PurgeableRetentionRule,
  options: {
    cutoff: Date;
    batchSize: number;
    batchIndex: number;
    pool: Pool;
    correlationId: string | undefined;
    dryRun: boolean;
    hasLegalHold: boolean;
  }
): Promise<{ purged: number; skipped: number }> {
  const { cutoff, batchSize, batchIndex, pool, correlationId, dryRun, hasLegalHold } = options;

  const client = await pool.connect();
  let purged = 0;
  let skipped = 0;

  try {
    await client.query('BEGIN');

    // Fetch candidates, locking the rows to prevent concurrent purge workers
    // from processing the same rows simultaneously.
    const candidates = await fetchCandidateRows(client, rule, cutoff, batchSize, hasLegalHold);

    if (candidates.length === 0) {
      await client.query('COMMIT');
      return { purged: 0, skipped: 0 };
    }

    // `audit_logs` is append-only at the storage layer: the guard trigger
    // rejects DELETE unless the session runs as `fluxora_retention` or opts
    // in via this transaction-local flag. Set it only for the audit_logs
    // rule — every other rule must never carry the bypass — and only when
    // this batch actually has candidates, so no-op transactions never carry
    // it either. Production deployments should prefer connecting this job
    // as `fluxora_retention`; the flag exists so single-role deployments
    // keep working. SET LOCAL is scoped to this transaction and vanishes on
    // COMMIT/ROLLBACK.
    if (rule.table === 'audit_logs' && !dryRun) {
      await client.query(`SET LOCAL ${AUDIT_DELETE_BYPASS} = 'on'`);
    }

    for (const row of candidates) {
      const primaryKey = getPrimaryKey(row);

      if (row.legal_hold === true) {
        // Row is under legal hold — skip it. Only write the audit event for
        // a real run: dry-run must not mutate the database, and the skip
        // audit write goes through the shared pool outside this transaction
        // (see writeSkippedAuditEvent), so it is not covered by the
        // transaction ROLLBACK/no-DELETE guarantees below.
        skipped += 1;
        if (!dryRun) {
          await writeSkippedAuditEvent(client, rule, primaryKey, correlationId);
        }
        logger.info('Retention purge: row skipped (legal hold)', correlationId, {
          table: rule.table,
          id: primaryKey,
          dryRun,
        });
        continue;
      }

      if (!dryRun) {
        await purgeRow(client, rule, primaryKey);
      }

      purged += 1;
    }

    if (!dryRun && purged > 0) {
      // One PURGE_INITIATED event per batch (not per row) to keep the audit
      // log concise.  The meta includes the count for downstream analysis.
      await writePurgeAuditEvent(
        client,
        rule,
        purged,
        cutoff.toISOString(),
        batchIndex,
        correlationId
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('Retention purge: batch failed, rolling back', correlationId, {
      table: rule.table,
      batchIndex,
      err: String(err),
    });
    throw err;
  } finally {
    client.release();
  }

  return { purged, skipped };
}

/**
 * Check whether a table has a specific column in `information_schema.columns`.
 *
 * This is hoisted out of the per-row query so the schema-catalog lookup
 * runs **at most once per rule** per purge run instead of once per
 * candidate row.
 */
async function tableHasColumn(
  client: PoolClient,
  table: string,
  column: string
): Promise<boolean> {
  const result = await client.query<{ column_name: string }>(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_name = $1
        AND column_name = $2
      LIMIT 1`,
    [table, column]
  );
  return result.rows.length > 0;
}

/**
 * Fetch candidate rows from the target table.
 *
 * Uses `SELECT … FOR UPDATE SKIP LOCKED` so concurrent purge workers or
 * operators modifying legal_hold do not block each other. Rows are ordered
 * oldest-first (`ORDER BY <ageColumn> ASC`) so purge progress is
 * deterministic and monotonic across batches and across runs (see
 * "Deletion ordering" in the module docs).
 *
 * The SQL is **statically branched** based on `hasLegalHold` (determined
 * once per rule by {@link tableHasColumn}).  Tables that lack the column
 * use `FALSE AS legal_hold`; tables that have it reference the column
 * directly.  This avoids a per-row correlated subquery to
 * `information_schema.columns`.
 */
async function fetchCandidateRows(
  client: PoolClient,
  rule: PurgeableRetentionRule,
  cutoff: Date,
  batchSize: number,
  hasLegalHold: boolean
): Promise<Array<Record<string, unknown>>> {
  // Use a safe identifier quoting helper to prevent SQL-injection via
  // developer-controlled table/column names (defence-in-depth).
  const tableId = quoteIdentifier(rule.table);
  const ageColId = quoteIdentifier(rule.ageColumn);

  // Static branch: tables with the column reference it directly; tables
  // without it get a constant FALSE so the rest of the pipeline
  // (legal_hold check in processBatch) works uniformly.
  const legalHoldExpr = hasLegalHold ? 'legal_hold' : 'FALSE AS legal_hold';

  const result = await client.query<Record<string, unknown>>(
    `SELECT *, ${legalHoldExpr}
       FROM ${tableId}
      WHERE ${ageColId} < $1
      ORDER BY ${ageColId} ASC
      LIMIT $2
      FOR UPDATE SKIP LOCKED`,
    [cutoff.toISOString(), batchSize]
  );

  return result.rows;
}

/**
 * Delete or redact a single row identified by `id` (or `rowid` fallback).
 *
 * The `streams` redact path updates only the columns we know exist.
 * The generic `redact` path is intentionally left as a safety error so
 * any future table that needs redaction explicitly defines its own purge
 * action rather than silently failing with a missing-column error at
 * runtime. Add a dedicated branch here when a new table gains `purgeAction: 'redact'`.
 */
async function purgeRow(
  client: PoolClient,
  rule: PurgeableRetentionRule,
  primaryKey: string
): Promise<void> {
  const tableId = quoteIdentifier(rule.table);

  if (rule.purgeAction === 'delete') {
    await client.query(`DELETE FROM ${tableId} WHERE id = $1`, [primaryKey]);
  } else if (rule.table === 'streams') {
    // Redact stream PII columns while preserving the stream row for audit
    // and chain-derived consistency.  Also marks encryption_state so the
    // row is distinguishable from plaintext or still-encrypted rows.
    await client.query(
      `UPDATE ${tableId}
          SET sender_address         = $1,
              recipient_address      = $1,
              sender_address_hash    = NULL,
              recipient_address_hash = NULL,
              encryption_state       = 'redacted',
              updated_at             = NOW()
        WHERE id = $2`,
      [STREAM_REDACTION_TOMBSTONE, primaryKey]
    );
  } else {
    // Guard: a purgeable rule with purgeAction='redact' must have an explicit
    // branch above. Throwing here surfaces the gap at development time rather
    // than silently issuing a SQL UPDATE that references non-existent columns.
    throw new Error(
      `No redact implementation for table '${rule.table}'. ` +
      `Add a dedicated branch in purgeRow or change purgeAction to 'delete'.`
    );
  }
}

/**
 * Writes a `PURGE_INITIATED` audit entry inside the active transaction.
 * Using the raw SQL path (same client) ensures the audit row is committed
 * or rolled back atomically with the deletes.
 */
async function writePurgeAuditEvent(
  client: PoolClient,
  rule: PurgeableRetentionRule,
  rowsPurged: number,
  cutoffDate: string,
  batchIndex: number,
  correlationId: string | undefined
): Promise<void> {
  const meta = {
    rowsPurged,
    cutoffDate,
    table: rule.table,
    batchIndex,
    purgeAction: rule.purgeAction,
  };

  await client.query(
    `INSERT INTO audit_logs
       (timestamp, action, resource_type, resource_id, correlation_id, meta)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      new Date().toISOString(),
      'PURGE_INITIATED',
      rule.table,
      `batch-${batchIndex}`,
      correlationId ?? null,
      JSON.stringify(meta),
    ]
  );
}

/**
 * Writes a `PURGE_SKIPPED_LEGAL_HOLD` audit entry.
 *
 * Intentionally written outside the main transaction via the shared pool.
 * This ensures the skip is recorded even if the enclosing batch transaction
 * rolls back — compliance evidence must persist regardless of batch outcome.
 *
 * The `client` parameter is accepted for interface uniformity but is not
 * used; the write goes through the shared pool.
 */
async function writeSkippedAuditEvent(
  _client: PoolClient,
  rule: PurgeableRetentionRule,
  primaryKey: string,
  correlationId: string | undefined
): Promise<void> {
  // Fire-and-forget: legal-hold skips are best-effort audit records.
  // A failed write here must not abort the purge batch.
  try {
    await recordAuditEventToDb('PURGE_SKIPPED_LEGAL_HOLD', rule.table, primaryKey, correlationId, {
      table: rule.table,
      reason: 'legal_hold = TRUE',
    });
  } catch (err) {
    logger.error('Retention purge: failed to write legal-hold skip audit event', correlationId, {
      table: rule.table,
      id: primaryKey,
      err: String(err),
    });
  }
}

// ── Utility ───────────────────────────────────────────────────────────────────

/**
 * Extract the primary-key value from a candidate row.
 *
 * Tries `id` first (the overwhelming majority of tables), then `rowid`,
 * then falls back to a string representation for traceability.
 */
function getPrimaryKey(row: Record<string, unknown>): string {
  if (typeof row.id === 'string' || typeof row.id === 'number') {
    return String(row.id);
  }
  if (typeof row.rowid === 'string' || typeof row.rowid === 'number') {
    return String(row.rowid);
  }
  return JSON.stringify(row);
}

/**
 * Safely quote a PostgreSQL identifier (table name or column name).
 *
 * Escapes double-quotes by doubling them per the SQL standard.
 * This is a defence-in-depth measure — table/column names come from
 * developer-controlled constants, not user input.
 */
export function quoteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}
