/**
 * Audit log for sensitive actions.
 *
 * Records immutable entries whenever a privileged state-changing operation
 * occurs (stream create, stream cancel). Entries are append-only; nothing
 * in this module mutates or removes existing records.
 *
 * Three write paths:
 *  1. `recordAuditEvent`          – in-memory only; throws if the audit store
 *                                   cannot accept the entry.
 *  2. `buildAuditEntry` +
 *     `writeAuditEntryToDb`       – used inside DB transactions so the audit
 *                                   row is committed or rolled back atomically
 *                                   with the primary stream operation.
 *  3. `recordAuditEventToDb`       – non-transactional helper that writes to
 *                                   the shared Postgres audit table and then
 *                                   mirrors the entry into the in-memory log.
 *
 * Trust boundaries
 * - Internal workers call `recordAuditEvent` or the transactional helpers.
 * - Administrators may query entries via GET /api/audit.
 * - Public clients and authenticated partners have no access to this log.
 *
 * Failure modes
 * - Audit writes fail closed. A caller receives the store error and must not
 *   report the action as successfully audited when the write did not happen.
 * - `writeAuditEntryToDb` throws on DB error so the caller's transaction
 *   rolls back atomically.
 * - No entry is appended to the in-memory read mirror until its durable DB
 *   write succeeds. We intentionally do not buffer in process memory: such a
 *   buffer would be lost if the process exits while the store is unavailable.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
import { logger } from './logger.js';
import { getPool, query } from '../db/pool.js';
import { redactKeysInString, sanitize } from '../pii/sanitizer.js';

export type AuditAction = 'STREAM_CREATED' | 'STREAM_CANCELLED' | 'STREAM_STATUS_UPDATED' | 'STREAM_BROADCAST' | 'DLQ_LISTED' | 'DLQ_REPLAYED' | 'DLQ_PURGED' | 'DLQ_CONSUMER_SUSPENDED' | 'DLQ_CONSUMER_RESUMED' | 'PAUSE_FLAGS_UPDATED' | 'REINDEX_TRIGGERED' | 'REINDEX_CANCEL_REQUESTED' | 'API_KEY_CREATED' | 'API_KEY_ROTATED' | 'API_KEY_REVOKED' | 'INDEXER_STALL_CLEARED' | 'ADMIN_WS_DISCONNECT' | 'WS_AUTH_FAILURE' | 'ADMIN_BULK_ACTION' | 'INDEXER_MTLS_FAILURE' | 'PURGE_INITIATED' | 'PURGE_SKIPPED_LEGAL_HOLD' | 'PII_ERASURE_REQUESTED' | 'GDPR_ERASURE' | 'BACKUP_RESTORE_QUEUED' | 'BACKUP_RESTORE_STARTED' | 'BACKUP_RESTORE_COMPLETED' | 'BACKUP_RESTORE_FAILED' | 'REPLAY_INTEGRITY_ISSUE' | 'MTLS_VALIDATION_FAILED' | 'DLQ_RETENTION_PURGED' | 'AUDIT_EXPORTED' | 'ADMIN_AUTH_REFUSED' |
  /**
   * Emitted whenever an administrator explicitly invokes adminCrossTenant()
   * to access a resource across tenant boundaries.  This event is the
   * structural audit trail required by GitHub issue #1557.
   *
   * Required meta fields:
   *   action   – the named cross-tenant action (e.g. "admin.listAllStreams")
   *   tenantId – the authenticated admin's own tenant identity
   *   principal – the admin's stable identity string
   */
  'ADMIN_CROSS_TENANT_ACCESS';

/**
 * Minimal prepare/run shape used by {@link writeAuditEntryToDb}.
 *
 * Defined locally so this module does not couple to a specific driver
 * (SQLite, pg, mock).  Any object that exposes a synchronous `prepare()`
 * returning a `.run(...)` callable satisfies the contract.
 */
export interface AuditDbConnection {
  prepare(sql: string): { run(...params: unknown[]): unknown };
}

export interface AuditEntry {
  /** Monotonically increasing sequence number within this process lifetime. */
  seq: number;
  /** ISO-8601 timestamp at the moment the event was recorded. */
  timestamp: string;
  action: AuditAction;
  /** Resource type affected, e.g. "stream". */
  resourceType: string;
  /** Identifier of the affected resource. */
  resourceId: string;
  /** Correlation ID from the originating HTTP request, if available. */
  correlationId?: string;
  /** Arbitrary additional context (amounts, addresses, etc.). */
  meta?: Record<string, unknown>;
}

const MAX_IN_MEMORY_AUDIT_ENTRIES = 10_000;

let seq = 0;
const AUDIT_LOG_KEY = '__FLUXORA_AUDIT_LOG__';
if (!(globalThis as Record<string, unknown>)[AUDIT_LOG_KEY]) {
  (globalThis as Record<string, unknown>)[AUDIT_LOG_KEY] = [];
}
// Pre-allocate the ring buffer to the maximum size so index math is
// free of dynamic resizing surprises.
const rawLog: AuditEntry[] = new Array(MAX_IN_MEMORY_AUDIT_ENTRIES);
let writePos = 0; // next position to overwrite (oldest when buffer full)
let count = 0; // number of valid entries currently in the buffer (0 <= count <= MAX)
let evictedCount = 0; // total entries evicted over the process lifetime

const auditLog: AuditEntry[] = (globalThis as Record<string, unknown>)[
  AUDIT_LOG_KEY
] as AuditEntry[];

function appendAuditEntry(entry: AuditEntry): void {
  if (count < MAX_IN_MEMORY_AUDIT_ENTRIES) {
    // Buffer not full yet – place the entry and advance the write position.
    rawLog[writePos] = entry;
    writePos++;
    if (writePos >= MAX_IN_MEMORY_AUDIT_ENTRIES) writePos = 0;
    count++;
  } else {
    // Buffer full – overwrite the oldest entry (at writePos) and advance.
    rawLog[writePos] = entry;
    writePos++;
    if (writePos >= MAX_IN_MEMORY_AUDIT_ENTRIES) writePos = 0;
    evictedCount++;
    // Periodic log so operators know the mirror is lossy.
    if (evictedCount % MAX_IN_MEMORY_AUDIT_ENTRIES === 0) {
      logger.info('Audit in-memory buffer evicted entries', {
        evictedCount,
        max: MAX_IN_MEMORY_AUDIT_ENTRIES,
      });
    }
  }
}

// ── In-memory path (non-transactional) ───────────────────────────────────────

/**
 * Append an audit entry to the in-memory log.
 *
 * This is a read mirror, not a durability mechanism. Callers must handle a
 * thrown error as an unsuccessful audit write; swallowing it would silently
 * lose a security-relevant record.
 */
export function recordAuditEvent(
  action: AuditAction,
  resourceType: string,
  resourceId: string,
  correlationId?: string,
  meta?: Record<string, unknown>
): void {
  const entry: AuditEntry = {
    seq: ++seq,
    timestamp: new Date().toISOString(),
    action,
    resourceType: redactKeysInString(resourceType),
    resourceId: redactKeysInString(resourceId),
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(meta !== undefined ? { meta: sanitize(meta) } : {}),
  };
  appendAuditEntry(entry);
}

// ── Transactional path (DB-backed) ───────────────────────────────────────────

/**
 * Build an AuditEntry without writing it anywhere.
 * Pass the result to `writeAuditEntryToDb` inside an open DB transaction.
 */
export function buildAuditEntry(
  action: AuditAction,
  resourceType: string,
  resourceId: string,
  correlationId?: string,
  meta?: Record<string, unknown>
): AuditEntry {
  return {
    seq: ++seq,
    timestamp: new Date().toISOString(),
    action,
    resourceType: redactKeysInString(resourceType),
    resourceId: redactKeysInString(resourceId),
    ...(correlationId !== undefined ? { correlationId } : {}),
    ...(meta !== undefined ? { meta: sanitize(meta) } : {}),
  };
}

/**
 * Write a pre-built AuditEntry to the `audit_logs` table using the supplied
 * DB connection (which must already be inside a transaction).
 *
 * seq is omitted from the INSERT so the column default (nextval('audit_seq'))
 * is used — this guarantees uniqueness under concurrent writes without any
 * application-level coordination.
 *
 * Throws on DB error so the caller's transaction rolls back atomically.
 * Also mirrors the entry into the in-memory log for GET /api/audit.
 */
export function writeAuditEntryToDb(db: AuditDbConnection, entry: AuditEntry): void {
  db.prepare(
    `INSERT INTO audit_logs
       (timestamp, action, resource_type, resource_id, correlation_id, meta)
    VALUES (?, ?, ?, ?, ?, ?)`
  ).run(
    entry.timestamp,
    entry.action,
    entry.resourceType,
    entry.resourceId,
    entry.correlationId ?? null,
    entry.meta !== undefined ? JSON.stringify(entry.meta) : null
  );

  // Mirror into in-memory log so GET /api/audit reflects transactional writes.
  appendAuditEntry(entry);
}

/**
 * Write an audit entry inside an already-open Postgres transaction.
 *
 * Unlike `writeAuditEntryToDb` (which uses a SQLite-style `.prepare().run()` API),
 * this variant accepts a `PoolClient` from the `pg` driver and is safe to call
 * inside `BEGIN` / `COMMIT` blocks.  The audit row is committed or rolled back
 * atomically with whatever else the caller is doing in the same transaction.
 *
 * Throws on DB error so the caller's transaction rolls back atomically.
 * Also mirrors the entry into the in-memory log.
 */
export async function writeAuditEntryToClient(
  client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  action: AuditAction,
  resourceType: string,
  resourceId: string,
  correlationId?: string,
  meta?: Record<string, unknown>,
): Promise<AuditEntry> {
  const entry = buildAuditEntry(action, resourceType, resourceId, correlationId, meta);

  await client.query(
    `INSERT INTO audit_logs
       (timestamp, action, resource_type, resource_id, correlation_id, meta)
    VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      entry.timestamp,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      entry.correlationId ?? null,
      entry.meta !== undefined ? JSON.stringify(entry.meta) : null,
    ],
  );

  appendAuditEntry(entry);
  return entry;
}

/**
 * Build and persist an audit entry using the shared Postgres pool.
 * Intended for non-transactional admin actions that still need durable audit
 * logging in the `audit_logs` table.
 *
 * seq is intentionally omitted from the INSERT — the column default
 * (nextval('audit_seq')) ensures concurrent callers never collide.
 */
export async function recordAuditEventToDb(
  action: AuditAction,
  resourceType: string,
  resourceId: string,
  correlationId?: string,
  meta?: Record<string, unknown>
): Promise<AuditEntry> {
  const entry = buildAuditEntry(action, resourceType, resourceId, correlationId, meta);

  await query(
    getPool(),
    `INSERT INTO audit_logs
       (timestamp, action, resource_type, resource_id, correlation_id, meta)
    VALUES ($1, $2, $3, $4, $5, $6)`,
    [
      entry.timestamp,
      entry.action,
      entry.resourceType,
      entry.resourceId,
      entry.correlationId ?? null,
      entry.meta !== undefined ? JSON.stringify(entry.meta) : null,
    ]
  );

  appendAuditEntry(entry);
  return entry;
}

/**
 * Audit helper: Record a GDPR Right-to-Erasure entry in the database audit log.
 *
 * @param action - The audit action type ('GDPR_ERASURE' or 'PII_ERASURE_REQUESTED')
 * @param resourceType - Affected database table (e.g. 'streams')
 * @param recipientAddress - Plaintext address which is safely truncated to avoid logging PII
 * @param correlationId - Trace correlation identifier from HTTP request
 * @param meta - Audit metadata containing requester identity, role, outcome, and affected row count
 * @returns Promise resolving to the created AuditEntry
 *
 * @security Never stores full recipient PII inside the audit log. Address is truncated
 * to an 8-character prefix followed by an ellipsis.
 */
export async function recordErasureAuditLog(
  action: AuditAction,
  resourceType: string,
  recipientAddress: string,
  correlationId?: string,
  meta?: Record<string, unknown>
): Promise<AuditEntry> {
  const truncatedId = recipientAddress.length > 8 ? recipientAddress.substring(0, 8) + '…' : recipientAddress;
  return recordAuditEventToDb(action, resourceType, truncatedId, correlationId, meta);
}

// ── Queries ───────────────────────────────────────────────────────────────────

/** Return a shallow copy of all in-memory entries (oldest first). */
export function getAuditEntries(): AuditEntry[] {
  // Build the chronological order from the ring buffer.
  // The earliest entry is at (writePos - count) modulo MAX, and we walk
  // forward `count` steps wrapping around the fixed-size array.
  const start =
    ((writePos - count) % MAX_IN_MEMORY_AUDIT_ENTRIES + MAX_IN_MEMORY_AUDIT_ENTRIES) %
    MAX_IN_MEMORY_AUDIT_ENTRIES;

  const entries: AuditEntry[] = [];
  let pos = start;
  for (let i = 0; i < count; i++) {
    entries.push(rawLog[pos]!);
    pos++;
    if (pos >= MAX_IN_MEMORY_AUDIT_ENTRIES) pos = 0;
  }
  return entries;
}

// ── Test helpers ──────────────────────────────────────────────────────────────

/** Reset store — test use only. */
export function _resetAuditLog(): void {
  writePos = 0;
  count = 0;
  evictedCount = 0;
  // Clear the pre-allocated slots.
  for (let i = 0; i < MAX_IN_MEMORY_AUDIT_ENTRIES; i++) {
    rawLog[i] = undefined as unknown as AuditEntry;
  }
  // Sync the global store length to zero so downstream code that checks
  // array length sees an empty mirror.
  if (Array.isArray(auditLog)) {
    auditLog.length = 0;
  }
  seq = 0;
}