import { Pool, PoolClient, QueryResult } from 'pg';
import { getPool, isSharedPool, query as poolQuery } from './pool.js';

/**
 * PostgreSQL connection pool client for the indexer database.
 *
 * This client wraps the centralized shared pool infrastructure from
 * `src/db/pool.ts`, ensuring that every query benefits from:
 *  - Statement timeout enforcement (queries exceeding STATEMENT_TIMEOUT_MS are
 *    automatically cancelled by PostgreSQL with error code 57014)
 *  - Pool exhaustion detection (requests are fast-failed with PoolExhaustedError
 *    when the queue limit is reached)
 *  - Error classification (timeout → QueryTimeoutError, unique violation →
 *    DuplicateEntryError, pool exhaustion → PoolExhaustedError)
 *  - Observability (slow-query logging, Prometheus metrics for timeouts,
 *    exhaustion, and query errors)
 *
 * When constructed without an explicit pool, it lazily reuses the shared
 * `getPool()` singleton instead of opening a second pool. The module-level `db`
 * export therefore creates no pool at import time, and `close()` is a no-op
 * for the shared pool because the app shutdown hook in `src/app.ts` owns it.
 */
export class DatabaseClient {
  private _pool: Pool | undefined;
  private usesSharedPool: boolean;

  constructor(pool?: Pool) {
    this._pool = pool;
    this.usesSharedPool = pool === undefined;
  }

  /**
   * Underlying PostgreSQL pool.
   *
   * Resolves lazily to the shared `getPool()` singleton when no pool was
   * injected so constructing `DatabaseClient` or importing `db` does not open
   * connections eagerly.
   */
  get pool(): Pool {
    return this._pool ?? getPool();
  }

  set pool(value: Pool) {
    this._pool = value;
    this.usesSharedPool = false;
  }

  /**
   * Get a client from the pool.
   *
   * The returned `PoolClient` must be explicitly released after use.
   * Prefer using `query()` for one-off queries to avoid connection leaks.
   */
  async getClient(): Promise<PoolClient> {
    return this.pool.connect();
  }

  /**
   * Execute a query with timeout enforcement, error classification, and metrics.
   *
   * - Queries exceeding STATEMENT_TIMEOUT_MS are cancelled automatically and
   *   throw `QueryTimeoutError`.
   * - Pool exhaustion (waiting queue ≥ POOL_QUEUE_LIMIT) throws `PoolExhaustedError`.
   * - Unique constraint violations throw `DuplicateEntryError`.
   * - Slow queries (≥ SLOW_QUERY_THRESHOLD_MS) are logged and counted.
   * - All query failures increment `dbQueryErrorsTotal` with a bounded error_type label.
   *
   * @param text SQL query string
   * @param params Query parameters (parameterized queries prevent SQL injection)
   * @returns Query result with rows, rowCount, etc.
   * @throws {QueryTimeoutError} When the query exceeds statement_timeout (PG 57014)
   * @throws {PoolExhaustedError} When the pool queue limit is reached
   * @throws {DuplicateEntryError} On unique constraint violations (PG 23505)
   */
  async query(text: string, params?: unknown[]): Promise<QueryResult> {
    return poolQuery(this.pool, text, params);
  }

  /**
   * Close an injected pool and release all connections.
   *
   * For the shared `getPool()` singleton this is a no-op because the
   * application shutdown hook in `src/app.ts` owns its lifecycle.
   */
  async close(): Promise<void> {
    if (this.usesSharedPool || this._pool === undefined || isSharedPool(this._pool)) {
      return;
    }
    await this._pool.end();
  }
}

export const db = new DatabaseClient();