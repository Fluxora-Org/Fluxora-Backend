/**
 * Database (PostgreSQL) environment variables.
 *
 * Every field is documented with its purpose and default; the composed schema
 * (`src/config/env.ts`) is unchanged in effect. Numeric defaults are sourced
 * from `CONNECTION_LIMIT_DEFAULTS` (see `src/config/connectionLimits.ts`) so
 * the schema and the documented connection-limit contract cannot drift.
 */
import { z } from 'zod';
import { integerEnv, optionalUrlString, urlString } from './parsers.js';
import { CONNECTION_LIMIT_DEFAULTS as LIMITS } from '../connectionLimits.js';
import { parseDatabaseSsl } from '../databaseSsl.js';

const fallbackSecondsEnv = (defaultValue: number) =>
  z.preprocess((value) => {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'string' && value.trim() === '') return undefined;
    const parsed = typeof value === 'number' ? value : Number(value);
    return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }, z.number().int().min(0).default(defaultValue));

export const databaseEnvSchema = {
  /** Primary PostgreSQL connection string. Required — no default. */
  DATABASE_URL: urlString('DATABASE_URL'),
  /**
   * Optional read-replica connection string. When set, SELECT queries on
   * streams are routed through a dedicated replica pool.
   * @default unset (all queries use the primary pool)
   */
  DATABASE_REPLICA_URL: optionalUrlString('DATABASE_REPLICA_URL'),
  /**
   * PgBouncer/PgCat pool mode. `session` preserves session-level settings;
   * `transaction` disables session-scoped statement_timeout handling.
   * @default 'session'
   */
  POOL_MODE: z.preprocess(
    (value) =>
      value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
        ? undefined
        : value,
    z.enum(['session', 'transaction']).default('session'),
  ),
  /**
   * TLS mode for PostgreSQL connections: true/1 verifies certificates,
   * no-verify encrypts without certificate checks, false/0 disables TLS.
   * @default false
   */
  DATABASE_SSL: z.preprocess(
    (value) =>
      value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
        ? 'false'
        : value,
    z.string().transform((value, ctx) => {
      try {
        return parseDatabaseSsl(value);
      } catch (error) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            error instanceof Error
              ? error.message
              : 'DATABASE_SSL must be one of: true, false, 1, 0, no-verify',
        });
        return z.NEVER;
      }
    }),
  ),
  /**
   * Max replica replication lag in seconds before reads fall back to primary.
   * 0 disables lag-based fallback. Invalid values fall back to 30.
   * @default 30
   */
  REPLICA_MAX_LAG_SECONDS: fallbackSecondsEnv(30),
  /**
   * Write-fence pin TTL in seconds. 0 disables pin enforcement.
   * Invalid values fall back to 30.
   * @default 30
   */
  RYW_PIN_TTL_SECONDS: fallbackSecondsEnv(30),
  /** Minimum primary-pool connections. @default 2 */
  DB_POOL_MIN: integerEnv('DB_POOL_MIN', 1, 100).default(LIMITS.DB_POOL_MIN),
  /** Maximum primary-pool connections. @default 10 */
  DB_POOL_MAX: integerEnv('DB_POOL_MAX', 1, 100).default(LIMITS.DB_POOL_MAX),
  /** New connection acquisition timeout in ms. @default 5000 */
  DB_CONNECTION_TIMEOUT: integerEnv('DB_CONNECTION_TIMEOUT', 1000, 60000).default(
    LIMITS.DB_CONNECTION_TIMEOUT
  ),
  /** Idle client release timeout in ms. @default 30000 */
  DB_IDLE_TIMEOUT: integerEnv('DB_IDLE_TIMEOUT', 1000, 600000).default(LIMITS.DB_IDLE_TIMEOUT),
  /** Queries slower than this are logged as slow. @default 1000 */
  SLOW_QUERY_THRESHOLD_MS: integerEnv('SLOW_QUERY_THRESHOLD_MS', 0).default(1000),
  /** statement_timeout for primary connections in ms; 0 disables. @default 5000 */
  STATEMENT_TIMEOUT_MS: integerEnv('STATEMENT_TIMEOUT_MS', 0).default(
    LIMITS.STATEMENT_TIMEOUT_MS
  ),
  /** Max requests allowed to queue on the primary pool before fast-failing with 503. @default 50 */
  POOL_QUEUE_LIMIT: integerEnv('POOL_QUEUE_LIMIT', 1).default(LIMITS.POOL_QUEUE_LIMIT),
  /** Replica statement timeout in ms. Defaults to STATEMENT_TIMEOUT_MS when absent. 0 = disabled. */
  REPLICA_STATEMENT_TIMEOUT_MS: integerEnv('REPLICA_STATEMENT_TIMEOUT_MS', 0).optional(),
  /** Max requests allowed to queue on the replica pool before fast-failing. @default 25 */
  REPLICA_QUEUE_LIMIT: integerEnv('REPLICA_QUEUE_LIMIT', 1).default(LIMITS.REPLICA_QUEUE_LIMIT),
};
