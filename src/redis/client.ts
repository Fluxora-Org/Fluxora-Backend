import { getRuntimeEnv } from '../config/runtime-env.js';
/**
 * Redis client factory supporting standalone, Sentinel, and Cluster modes.
 *
 * Mode is selected via REDIS_MODE env var (default: standalone).
 * Structured log events are emitted on connect, reconnecting, and error
 * so ops tooling can alert on failover.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Reconnection behaviour
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * ioredis reconnects automatically whenever the TCP socket is lost.  The
 * reconnect schedule is driven by `defaultRetryStrategy` (below), which
 * delegates to `calculateNextRetryDelay` from `src/lib/retry.ts`.
 *
 * ### Backoff parameters (all overridable via env vars)
 *
 * | Env var                      | Default  | Meaning                                   |
 * |------------------------------|----------|-------------------------------------------|
 * | REDIS_RETRY_BASE_DELAY_MS    | 50 ms    | Delay after the first reconnect attempt   |
 * | REDIS_RETRY_MAX_DELAY_MS     | 2 000 ms | Hard ceiling on any single retry interval |
 * | REDIS_RETRY_MAX_ATTEMPTS     | 10       | Total reconnect attempts before giving up |
 *
 * Delay formula: `base × 2^attempt`, capped at `max`, with bounded legacy
 * jitter (±10 % by default).  After attempt 10 `retryStrategy` returns `null`
 * and ioredis emits an `'end'` event — callers receive `ECONNREFUSED` or a
 * "max retries exceeded" error.
 *
 * Example schedule (defaults, no jitter):
 *   attempt 1 →  50 ms
 *   attempt 2 → 100 ms
 *   attempt 3 → 200 ms
 *   attempt 4 → 400 ms
 *   attempt 5 → 800 ms
 *   attempt 6 → 1 600 ms
 *   attempt 7–10 → 2 000 ms (capped)
 *
 * ### Reconnect lifecycle events
 *
 * Every tracked instance emits structured log events and increments
 * `redis_reconnects_total{instance}` (see `src/metrics/redisPool.ts`):
 *
 *   `redis:connect`      – TCP connection established (before AUTH / SELECT)
 *   `redis:ready`        – server acknowledged; commands can be sent
 *   `redis:reconnecting` – a reconnect attempt is about to start
 *   `redis:close`        – socket closed (precedes reconnecting)
 *   `redis:end`          – ioredis gave up; no further reconnects
 *   `redis:error`        – any low-level error (logged at ERROR level)
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Command retry policy (maxRetriesPerRequest)
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * `maxRetriesPerRequest` (default 3, env `REDIS_MAX_RETRIES_PER_REQUEST`)
 * controls how many times a **single command** is re-queued when the
 * connection is temporarily lost at the moment that command is dispatched.
 *
 * Behaviour during a reconnect window:
 *   • Commands in the offline queue are held until the socket becomes `ready`
 *     again, then re-sent automatically.
 *   • If the client cannot reconnect before the command exhausts its
 *     `maxRetriesPerRequest` attempts, the command promise rejects with
 *     a `MaxRetriesPerRequestError`.
 *   • `recordRedisCommandFailure(instanceName)` is called on every rejection
 *     so `redis_command_failures_total` stays accurate.
 *
 * ### Non-retryable commands
 *
 * The following commands MUST NOT be retried automatically (i.e. callers
 * must treat any error from them as final and not issue the command again
 * without application-level coordination):
 *
 * 1. **`setNx` (SET … NX)** — the lock was potentially acquired before the
 *    connection dropped.  Retrying would double-acquire or silently fail,
 *    both of which corrupt mutual-exclusion semantics in the lock store.
 *
 * 2. **`incr`** — an increment may have been applied server-side before the
 *    error was returned to the client.  Retrying would over-count in rate
 *    limiters and auth-attempt stores.
 *
 * 3. **`delIfValue` (EVAL Lua CAS delete)** — the Lua script is atomic but
 *    the reply can be lost during reconnect.  Retrying risks deleting a key
 *    that was already re-acquired by a different owner.
 *
 * 4. **`multi().exec()` (pipeline / MULTI-EXEC)** — pipelines are not
 *    automatically replayed on reconnect.  A partial pipeline that was
 *    flushed before the socket closed cannot be reconstructed; the caller
 *    must treat pipeline failure as terminal and re-evaluate application
 *    state before retrying the logical operation.
 *
 * ioredis itself does not distinguish retryable from non-retryable at the
 * network layer — all commands are re-queued the same way.  The burden of
 * NOT issuing the above commands a second time rests entirely with the
 * caller.  Each of the four methods above carries an inline `@nonRetryable`
 * JSDoc tag as the machine-readable marker.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Connection state exposure
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * {@link getConnectionState} returns a typed snapshot of the current ioredis
 * status for every tracked instance.  Callers can use this to implement
 * health checks, circuit-breaker pre-flight guards, or canary comparisons
 * without coupling to ioredis internals.
 *
 * Prometheus gauges (`redis_connection_status{instance}`) are updated on
 * every poll cycle by {@link startRedisSaturationMetrics}.
 *
 * ─────────────────────────────────────────────────────────────────────────────
 * ## Connection saturation metrics
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * When {@link startRedisSaturationMetrics} is called (typically from app.ts),
 * a background interval reads the command-queue length and connection status
 * from every tracked ioredis instance and pushes the values into the
 * Prometheus gauges defined in {@link src/metrics/redisPool.ts}.
 *
 * A rate-limited structured warning is emitted via the logger when the queue
 * length exceeds `REDIS_QUEUE_WARNING_THRESHOLD` (default 500).
 */

import type { Redis, Cluster } from 'ioredis';
import { resolveConnectionLimit } from '../config/connectionLimits.js';
import { logger } from '../lib/logger.js';
import { calculateNextRetryDelay } from '../lib/retry.js';
import {
  redisQueueLengthWarningsTotal,
  syncRedisGauges,
  recordRedisReconnect,
  recordRedisCommandFailure,
} from '../metrics/redisPool.js';

function defaultRetryStrategy(times: number): number | null {
  const delay = calculateNextRetryDelay(times - 1, {
    baseDelayMs: resolveConnectionLimit('REDIS_RETRY_BASE_DELAY_MS'),
    maxDelayMs: resolveConnectionLimit('REDIS_RETRY_MAX_DELAY_MS'),
    maxAttempts: resolveConnectionLimit('REDIS_RETRY_MAX_ATTEMPTS'),
  });
  return delay === 0 ? null : delay;
}

export interface RedisConfig {
  url: string;
  enabled: boolean;
  /** Deployment mode. Defaults to 'standalone'. */
  mode?: 'standalone' | 'sentinel' | 'cluster';
  /** Comma-separated sentinel nodes: host:port,host:port */
  sentinelHosts?: string;
  /** Sentinel master name (required for sentinel mode) */
  sentinelName?: string;
  /** Comma-separated cluster nodes: host:port,host:port */
  clusterNodes?: string;
  /**
   * Stable, bounded label for this connection in the Redis saturation metrics.
   *
   * Pass a constant from code (for example `'idempotency'` or
   * `'leader-election'`) — never user input. Defaults to `'default'`; if that
   * label is already taken by a live client, a numeric suffix is appended
   * (`'default-2'`, `'default-3'`, ...) so no tracked socket is ever replaced.
   */
  instanceName?: string;
}

export interface RedisPipeline {
  zadd(key: string, nx: 'NX', score: number, member: string): this;
  zremrangebyscore(key: string, min: string | number, max: string | number): this;
  zcard(key: string): this;
  pexpire(key: string, ms: number): this;
  exec(): Promise<Array<[Error | null, unknown]>>;
}

export interface RedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: { ex?: number; pxat?: number }): Promise<void>;
  /** SET key value NX PX ms — returns true when the key was created. */
  set(key: string, value: string, options?: { ex?: number }): Promise<void>;
  /**
   * SET key value NX PX ms — returns true when the key was created.
   *
   * @nonRetryable The SET NX may have been applied server-side before the
   * connection dropped.  Retrying risks double-acquiring a lock held by this
   * client or silently succeeding when a different owner already holds it.
   * Treat any error as final; do not reissue without application-level
   * coordination.
   */
  setNx(key: string, value: string, pxMs: number): Promise<boolean>;
  del(key: string): Promise<void>;
  /**
   * Atomically read and delete a key (single-use consumption).
   *
   * @nonRetryable The key may have been deleted server-side before a
   * connection error was reported. Treat any error as final.
   */
  getDel?(key: string): Promise<string | null>;
  /**
   * Delete only when the lock value still belongs to this owner.
   *
   * @nonRetryable The Lua CAS script is atomic but the reply can be lost
   * during reconnect.  Retrying risks deleting a key that was already
   * re-acquired by a different owner.  Treat any error as final.
   */
  delIfValue?(key: string, value: string): Promise<void>;
  /**
   * Extend a key's TTL only when its current value matches the expected owner.
   * The comparison and PEXPIRE are performed atomically.
   */
  pexpireIfValue(key: string, value: string, ms: number): Promise<boolean>;
  exists(key: string): Promise<boolean>;
  /**
   * Atomically increment an integer counter; returns the new value.
   *
   * @nonRetryable The increment may have been applied server-side before the
   * client received an error.  Retrying would over-count in rate limiters and
   * auth-attempt stores.  Treat any error as final.
   */
  incr(key: string): Promise<number>;
  close(): Promise<void>;
  /**
   * Begin a MULTI/EXEC pipeline.
   *
   * @nonRetryable Pipelines are not automatically replayed on reconnect.  A
   * pipeline that was partially flushed before the socket closed cannot be
   * reconstructed; treat `.exec()` failure as terminal and re-evaluate
   * application state before retrying the logical operation.
   */
  multi(): RedisPipeline;
  zcount(key: string, min: string | number, max: string | number): Promise<number>;
}

export interface RedisClientFactory {
  createClient(config: RedisConfig): Promise<RedisClient>;
}

// ---------------------------------------------------------------------------
// Input validation
// ---------------------------------------------------------------------------

/**
 * Maximum accepted Redis key length (characters).
 *
 * Every internal key scheme is `prefix + tenant + id` and stays well under
 * 300 characters; 1024 is a generous ceiling that still bounds abuse.
 * (Redis itself allows keys up to 512 MB — far beyond any sane application
 * use — so an application-level limit is required to reject oversized input
 * before it reaches the wire.)
 */
export const REDIS_MAX_KEY_LENGTH = 1024;

/**
 * Maximum accepted Redis value length (characters).
 *
 * 1 MiB matches the default `MAX_REQUEST_SIZE` in `src/config/env-schema/http.ts`
 * and comfortably covers idempotency envelopes (full response bodies) while
 * rejecting multi-megabyte payloads that would bloat Redis memory.
 */
export const REDIS_MAX_VALUE_LENGTH = 1_048_576; // 1 MiB

/**
 * Typed error thrown when Redis input fails validation.
 *
 * Carries a machine-readable `field` so callers can tell which argument
 * (e.g. `key`, `value`, `options.ex`, `pxMs`, `config.url`) was rejected
 * and why (the rule is included in `message`).
 */
export class RedisInputError extends Error {
  /** Which argument failed validation (e.g. `key`, `options.ex`). */
  readonly field: string;

  constructor(field: string, rule: string) {
    super(`Redis input validation failed for '${field}': ${rule}`);
    this.name = 'RedisInputError';
    this.field = field;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Assert `key` is a non-empty, non-whitespace, bounded-length string. */
function assertRedisKey(key: unknown, field = 'key'): string {
  if (typeof key !== 'string') {
    throw new RedisInputError(field, `must be a string, got ${key === null ? 'null' : typeof key}`);
  }
  if (key.trim() === '') {
    throw new RedisInputError(field, 'must be a non-empty string');
  }
  if (key.length > REDIS_MAX_KEY_LENGTH) {
    throw new RedisInputError(field, `must not exceed ${REDIS_MAX_KEY_LENGTH} characters`);
  }
  return key;
}

/**
 * Assert `value` is a string within the value size bound.
 *
 * An empty string is a valid Redis value (`SET key ""`), so only type and
 * size are enforced — not emptiness.
 */
function assertRedisValue(value: unknown, field = 'value'): string {
  if (typeof value !== 'string') {
    throw new RedisInputError(
      field,
      `must be a string, got ${value === null ? 'null' : typeof value}`,
    );
  }
  if (value.length > REDIS_MAX_VALUE_LENGTH) {
    throw new RedisInputError(field, `must not exceed ${REDIS_MAX_VALUE_LENGTH} characters`);
  }
  return value;
}

/** Assert `value` is a safe positive integer (≥ 1). */
function assertPositiveInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RedisInputError(field, 'must be a positive integer');
  }
  return value;
}

/** Assert `value` is a safe non-negative integer (≥ 0). */
function assertNonNegativeInteger(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RedisInputError(field, 'must be a non-negative integer');
  }
  return value;
}

/** Assert `config.url` is a non-empty string that parses as a URL. */
function assertRedisUrl(url: unknown): string {
  if (typeof url !== 'string' || url.trim() === '') {
    throw new RedisInputError(
      'config.url',
      `must be a non-empty string, got ${url === null ? 'null' : typeof url}`,
    );
  }
  try {
    new URL(url);
  } catch {
    throw new RedisInputError('config.url', `must be a valid URL, got '${url}'`);
  }
  return url;
}

/** Assert `value` is a finite number (used for sorted-set scores). */
function assertFiniteScore(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RedisInputError(field, 'must be a finite number');
  }
  return value;
}

const SCORE_BOUND_STRING = /^(?:[+-]?inf|[+-]?\d+(?:\.\d+)?)$/;

/**
 * Assert a sorted-set score bound: a finite number, or a string of the form
 * `-inf`, `+inf`, `inf`, or a plain numeric string.
 */
function assertScoreBound(value: unknown, field: string): string | number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RedisInputError(field, 'must be a finite number or an ±inf bound string');
    }
    return value;
  }
  if (typeof value === 'string') {
    if (SCORE_BOUND_STRING.test(value)) {
      return value;
    }
    throw new RedisInputError(
      field,
      `must be a finite number, numeric string, or ±inf bound, got '${value}'`,
    );
  }
  throw new RedisInputError(
    field,
    `must be a finite number or ±inf bound string, got ${value === null ? 'null' : typeof value}`,
  );
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Parse "host:port" pairs from a comma-separated string.
 *
 * @param field Argument name used in {@link RedisInputError} so callers can
 * tell whether `sentinelHosts` or `clusterNodes` was malformed.
 */
function parseHostPorts(
  raw: string,
  field: string,
): Array<{ host: string; port: number }> {
  const entries = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const lastColon = s.lastIndexOf(':');
      if (lastColon === -1) {
        throw new RedisInputError(field, `invalid host:port entry: "${s}"`);
      }
      const host = s.slice(0, lastColon);
      const port = parseInt(s.slice(lastColon + 1), 10);
      if (!host || Number.isNaN(port)) {
        throw new RedisInputError(field, `invalid host:port entry: "${s}"`);
      }
      return { host, port };
    });
  if (entries.length === 0) {
    throw new RedisInputError(field, 'must contain at least one host:port entry');
  }
  return entries;
}

/** Attach structured log listeners to any ioredis client (Redis | Cluster). */
function attachLogListeners(client: Redis | Cluster, mode: string): void {
  client.on('connect', () => logger.info('redis:connect', undefined, { mode }));
  client.on('ready', () => logger.info('redis:ready', undefined, { mode }));
  client.on('reconnecting', () => logger.warn('redis:reconnecting', undefined, { mode }));
  client.on('error', (err: Error) =>
    logger.error('redis:error', undefined, { mode, error: err.message }),
  );
  client.on('close', () => logger.warn('redis:close', undefined, { mode }));
  client.on('end', () => logger.warn('redis:end', undefined, { mode }));
}

// ---------------------------------------------------------------------------
// IORedisClient — thin wrapper that normalises the ioredis API
// ---------------------------------------------------------------------------

class IORedisClient implements RedisClient {
  constructor(
    private readonly client: Redis | Cluster,
    private readonly instanceName: string,
  ) {}

  /**
   * Run a Redis command and count rejections as command failures
   * (separate from reconnect counters).
   */
  private async withCommandMetrics<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      recordRedisCommandFailure(this.instanceName);
      throw err;
    }
  }

  async get(key: string): Promise<string | null> {
    assertRedisKey(key);
    return this.withCommandMetrics(
      () => this.client.get(key) as Promise<string | null>,
    );
  }

  async set(key: string, value: string, options?: { ex?: number; pxat?: number }): Promise<void> {
    assertRedisKey(key);
    assertRedisValue(value);
    if (options?.ex !== undefined) {
      assertPositiveInteger(options.ex, 'options.ex');
    }
    if (options?.pxat !== undefined) {
      assertNonNegativeInteger(options.pxat, 'options.pxat');
    }
    return this.withCommandMetrics(async () => {
      if (options?.pxat !== undefined) {
        await this.client.set(key, value, 'PXAT', options.pxat);
      } else if (options?.ex !== undefined) {
        await this.client.set(key, value, 'EX', options.ex);
      } else {
        await this.client.set(key, value);
      }
    });
  }

  async setNx(key: string, value: string, pxMs: number): Promise<boolean> {
    assertRedisKey(key);
    assertRedisValue(value);
    assertPositiveInteger(pxMs, 'pxMs');
    return this.withCommandMetrics(async () => {
      const result = await this.client.set(key, value, 'PX', pxMs, 'NX');
      return result === 'OK';
    });
  }

  async del(key: string): Promise<void> {
    assertRedisKey(key);
    return this.withCommandMetrics(async () => {
      await this.client.del(key);
    });
  }

  async getDel(key: string): Promise<string | null> {
    assertRedisKey(key);
    return this.withCommandMetrics(async () => {
      const result = await this.client.eval(
        "local v = redis.call('get', KEYS[1]); if v then redis.call('del', KEYS[1]) end; return v",
        1,
        key,
      );
      return typeof result === 'string' ? result : null;
    });
  }

  async incr(key: string): Promise<number> {
    assertRedisKey(key);
    return this.withCommandMetrics(() => this.client.incr(key));
  }

  async delIfValue(key: string, value: string): Promise<void> {
    assertRedisKey(key);
    assertRedisValue(value);
    return this.withCommandMetrics(async () => {
      await this.client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
        1,
        key,
        value,
      );
    });
  }

  async pexpireIfValue(key: string, value: string, ms: number): Promise<boolean> {
    assertRedisKey(key);
    assertRedisValue(value);
    assertNonNegativeInteger(ms, 'ms');
    return this.withCommandMetrics(async () => {
      const result = await this.client.eval(
        "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end",
        1,
        key,
        value,
        ms,
      );
      return Number(result) === 1;
    });
  }

  async exists(key: string): Promise<boolean> {
    assertRedisKey(key);
    return this.withCommandMetrics(async () => (await this.client.exists(key)) === 1);
  }

  async close(): Promise<void> {
    try {
      await this.client.quit();
    } finally {
      _untrackClient(this.instanceName, this.client);
    }
  }

  multi(): RedisPipeline {
    const pipeline = this.client.multi();
    const instanceName = this.instanceName;
    const wrapper: RedisPipeline = {
      zadd(key, nx, score, member) {
        assertRedisKey(key);
        assertFiniteScore(score, 'score');
        assertRedisValue(member, 'member');
        pipeline.zadd(key, 'NX', score, member);
        return wrapper;
      },
      zremrangebyscore(key, min, max) {
        assertRedisKey(key);
        assertScoreBound(min, 'min');
        assertScoreBound(max, 'max');
        pipeline.zremrangebyscore(key, min, max);
        return wrapper;
      },
      zcard(key) {
        assertRedisKey(key);
        pipeline.zcard(key);
        return wrapper;
      },
      pexpire(key, ms) {
        assertRedisKey(key);
        assertNonNegativeInteger(ms, 'ms');
        pipeline.pexpire(key, ms);
        return wrapper;
      },
      async exec() {
        try {
          return (await pipeline.exec()) as Array<[Error | null, unknown]>;
        } catch (err) {
          recordRedisCommandFailure(instanceName);
          throw err;
        }
      },
    };
    return wrapper;
  }

  async zcount(key: string, min: string | number, max: string | number): Promise<number> {
    assertRedisKey(key);
    assertScoreBound(min, 'min');
    assertScoreBound(max, 'max');
    return this.withCommandMetrics(() => this.client.zcount(key, min, max));
  }
}

// ---------------------------------------------------------------------------
// DefaultRedisClientFactory — builds the right ioredis client for the mode
// ---------------------------------------------------------------------------

export class DefaultRedisClientFactory implements RedisClientFactory {
  async createClient(config: RedisConfig): Promise<RedisClient> {
    assertRedisUrl(config.url);
    const ioredis = await import('ioredis');
    const mode = config.mode ?? 'standalone';

    let raw: Redis | Cluster;

    if (mode === 'cluster') {
      raw = await this._createCluster(ioredis, config);
    } else if (mode === 'sentinel') {
      raw = await this._createSentinel(ioredis, config);
    } else {
      raw = await this._createStandalone(ioredis, config);
    }

    attachLogListeners(raw, mode);

    // Every call creates its own connection, so every client needs its own
    // label: callers pass a constant via `config.instanceName` and
    // `_trackClient` appends a numeric suffix if that label is already live.
    const trackedName = _trackClient(config.instanceName ?? 'default', raw);

    return new IORedisClient(raw, trackedName);
  }

  private async _createStandalone(
    ioredis: typeof import('ioredis'),
    config: RedisConfig,
  ): Promise<Redis> {
    const { URL } = await import('url');
    const url = new URL(config.url);
    const port = parseInt(url.port || '6379', 10);
    const host = url.hostname || 'localhost';
    const password = url.password || undefined;

    const client = new ioredis.Redis(port, host, {
      password,
      lazyConnect: true,
      maxRetriesPerRequest: resolveConnectionLimit('REDIS_MAX_RETRIES_PER_REQUEST'),
      retryStrategy: defaultRetryStrategy,
      enableReadyCheck: true,
      connectTimeout: resolveConnectionLimit('REDIS_CONNECT_TIMEOUT_MS'),
    });
    await client.connect();
    return client;
  }

  private async _createSentinel(
    ioredis: typeof import('ioredis'),
    config: RedisConfig,
  ): Promise<Redis> {
    if (!config.sentinelHosts) {
      throw new RedisInputError(
        'config.sentinelHosts',
        'is required when mode is sentinel',
      );
    }
    const name = config.sentinelName ?? 'mymaster';
    const sentinels = parseHostPorts(config.sentinelHosts, 'config.sentinelHosts');

    // Extract password from REDIS_URL if present
    const { URL } = await import('url');
    const password = (() => {
      try {
        return new URL(config.url).password || undefined;
      } catch {
        return undefined;
      }
    })();

    const client = new ioredis.Redis({
      sentinels,
      name,
      password,
      lazyConnect: true,
      maxRetriesPerRequest: resolveConnectionLimit('REDIS_MAX_RETRIES_PER_REQUEST'),
      retryStrategy: defaultRetryStrategy,
      enableReadyCheck: true,
      connectTimeout: resolveConnectionLimit('REDIS_CONNECT_TIMEOUT_MS'),
    });
    await client.connect();
    return client;
  }

  private async _createCluster(
    ioredis: typeof import('ioredis'),
    config: RedisConfig,
  ): Promise<Cluster> {
    if (!config.clusterNodes) {
      throw new RedisInputError(
        'config.clusterNodes',
        'is required when mode is cluster',
      );
    }
    const nodes = parseHostPorts(config.clusterNodes, 'config.clusterNodes');

    const { URL } = await import('url');
    const password = (() => {
      try {
        return new URL(config.url).password || undefined;
      } catch {
        return undefined;
      }
    })();

    const client = new ioredis.Cluster(nodes, {
      redisOptions: {
        password,
        connectTimeout: resolveConnectionLimit('REDIS_CONNECT_TIMEOUT_MS'),
        maxRetriesPerRequest: resolveConnectionLimit('REDIS_MAX_RETRIES_PER_REQUEST'),
      },
      clusterRetryStrategy: defaultRetryStrategy,
      lazyConnect: true,
    });
    await client.connect();
    return client;
  }
}

// ---------------------------------------------------------------------------
// Tracked ioredis instances for saturation metrics
// ---------------------------------------------------------------------------

/**
 * A minimal stats snapshot that {@link src/metrics/redisPool.ts} understands.
 * Separated into its own interface so the metrics module does not depend on ioredis types.
 */
export interface RedisSaturationStats {
  commandQueueLength: number;
  status: string;
  instanceName: string;
}

/**
 * Internal store of raw ioredis clients, keyed by instance name.
 * Used exclusively by the saturation-metrics polling loop.
 */
const _trackedClients = new Map<string, Redis | Cluster>();

/**
 * Register a raw ioredis client for saturation-metrics tracking and wire
 * reconnect / failure counters.
 *
 * Reconnects (`reconnecting` events) increment {@link recordRedisReconnect}.
 * Command failures are counted in {@link IORedisClient}, not here — so the two
 * failure modes stay on separate counters.
 */
export function _trackClient(instanceName: string, client: Redis | Cluster): string {
  const name = _resolveInstanceName(instanceName);
  _trackedClients.set(name, client);
  client.on('reconnecting', () => {
    recordRedisReconnect(name);
  });
  return name;
}

/**
 * Pick a free label for a new client.
 *
 * Labels must stay bounded, so collisions are resolved with a numeric suffix
 * rather than by overwriting: the first `'default'` keeps its name, the second
 * becomes `'default-2'`, and so on. Because the suffix only advances when the
 * base label is already taken, the number of distinct labels stays bounded by
 * the number of call sites times the number of live connections.
 */
function _resolveInstanceName(base: string): string {
  if (!_trackedClients.has(base)) {
    return base;
  }
  let suffix = 2;
  while (_trackedClients.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

/**
 * Remove a raw client from saturation-metrics tracking once it is closed, so
 * `collectRedisSaturationStats()` never reports a dead socket and
 * `quitAllRedisClients()` leaves no stale series behind. A no-op when the label
 * now belongs to a different client.
 */
export function _untrackClient(instanceName: string, client: Redis | Cluster): void {
  if (_trackedClients.get(instanceName) === client) {
    _trackedClients.delete(instanceName);
  }
}

/**
 * Collect saturation stats from all tracked ioredis instances.
 * Returns an empty array when no instances are tracked.
 */
export function collectRedisSaturationStats(): RedisSaturationStats[] {
  const stats: RedisSaturationStats[] = [];
  for (const [name, client] of _trackedClients) {
    stats.push({
      commandQueueLength:
        (client as { commandQueue?: { length: number } }).commandQueue?.length ?? 0,
      status: client.status ?? 'unknown',
      instanceName: name,
    });
  }
  return stats;
}

// ---------------------------------------------------------------------------
// Connection state helper
// ---------------------------------------------------------------------------

/**
 * The set of status strings that ioredis can report for a connection.
 *
 * These values are used as the `status` field in {@link RedisConnectionState}
 * and mapped to Prometheus gauge values by `statusToValue` in
 * `src/metrics/redisPool.ts`.
 *
 * | Value          | Meaning                                               |
 * |----------------|-------------------------------------------------------|
 * | `'connecting'` | Initial TCP dial in progress                         |
 * | `'connect'`    | TCP connected, AUTH / SELECT not yet acknowledged    |
 * | `'ready'`      | Fully authenticated; commands are accepted           |
 * | `'reconnecting'`| Lost connection; reconnect back-off in progress     |
 * | `'close'`      | Socket closed (precedes `reconnecting` or `end`)     |
 * | `'end'`        | Max reconnect attempts exhausted; no further retries |
 * | `'wait'`       | `lazyConnect=true` and `.connect()` not yet called   |
 * | `'unknown'`    | Status could not be read (e.g. untracked instance)   |
 */
export type RedisConnectionState =
  | 'connecting'
  | 'connect'
  | 'ready'
  | 'reconnecting'
  | 'close'
  | 'end'
  | 'wait'
  | 'unknown';

/**
 * A typed snapshot of the current connection state for every tracked ioredis
 * instance, keyed by instance name.
 *
 * Use this to implement health checks, circuit-breaker pre-flight guards, or
 * canary comparisons without coupling directly to ioredis internals.
 *
 * @example
 * ```ts
 * const states = getConnectionState();
 * if (states['default'] !== 'ready') {
 *   throw new ServiceUnavailableError('Redis is not ready');
 * }
 * ```
 */
export function getConnectionState(): Record<string, RedisConnectionState> {
  const result: Record<string, RedisConnectionState> = {};
  for (const [name, client] of _trackedClients) {
    const raw = client.status ?? 'unknown';
    const typed: RedisConnectionState = (
      ['connecting', 'connect', 'ready', 'reconnecting', 'close', 'end', 'wait'].includes(raw)
        ? raw
        : 'unknown'
    ) as RedisConnectionState;
    result[name] = typed;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Saturation-metrics polling
// ---------------------------------------------------------------------------

/** Default polling interval (ms). Override via REDIS_SATURATION_POLL_INTERVAL_MS. */
const DEFAULT_POLL_INTERVAL_MS = 10_000;

/**
 * Environment-variable name for the queue-length warning threshold.
 * Defaults to 500 when not set.
 */
const REDIS_QUEUE_WARNING_THRESHOLD = Number(
  getRuntimeEnv()['REDIS_QUEUE_WARNING_THRESHOLD'] ?? 500,
);

/**
 * Minimum interval (ms) between successive {@link logger.warn} calls for
 * queue-length exceedance, preventing log floods. Default: 30 000 (30 s).
 */
const REDIS_QUEUE_WARNING_RATE_LIMIT_MS = Number(
  getRuntimeEnv()['REDIS_QUEUE_WARNING_RATE_LIMIT_MS'] ?? 30_000,
);

/** Timestamp (epoch ms) of the last queue-length warning, per instance. */
const _lastWarnTimestamps = new Map<string, number>();

let _metricsIntervalTimer: NodeJS.Timeout | null = null;

/** Reset the tracked-clients registry — for testing only. */
export function _resetTrackedClients(): void {
  _trackedClients.clear();
  _lastWarnTimestamps.clear();
  if (_metricsIntervalTimer) {
    clearInterval(_metricsIntervalTimer);
    _metricsIntervalTimer = null;
  }
}

/**
 * Central polling callback: iterates over all tracked clients and syncs
 * gauges, emitting rate-limited warnings on threshold exceedance.
 */
function _pollRedisSaturation(): void {
  const stats = collectRedisSaturationStats();
  const now = Date.now();

  for (const s of stats) {
    // Always update gauges (they stay current even without warnings)
    syncRedisGauges(s);

    // Rate-limited warning
    if (s.commandQueueLength > REDIS_QUEUE_WARNING_THRESHOLD) {
      const lastWarn = _lastWarnTimestamps.get(s.instanceName) ?? 0;
      if (now - lastWarn >= REDIS_QUEUE_WARNING_RATE_LIMIT_MS) {
        _lastWarnTimestamps.set(s.instanceName, now);
        redisQueueLengthWarningsTotal.inc({ instance: s.instanceName });
        logger.warn('redis:queue_length_exceeded', undefined, {
          instance: s.instanceName,
          commandQueueLength: s.commandQueueLength,
          threshold: REDIS_QUEUE_WARNING_THRESHOLD,
          status: s.status,
        });
      }
    }
  }
}

/**
 * Start the Redis saturation metrics polling loop.
 *
 * The loop reads command-queue length and connection status from each tracked
 * ioredis instance at the configured interval and pushes them into Prometheus
 * gauges. A rate-limited warning is emitted when queue length exceeds the
 * configured threshold.
 *
 * Safe to call multiple times — subsequent calls are no-ops.
 *
 * @param intervalMs  Polling interval (default: 10 000 ms / 10 s).
 */
export function startRedisSaturationMetrics(
  intervalMs = Number(getRuntimeEnv()['REDIS_SATURATION_POLL_INTERVAL_MS']) || DEFAULT_POLL_INTERVAL_MS,
): void {
  if (_metricsIntervalTimer) return;

  logger.info('redis:metrics_started', undefined, {
    intervalMs,
    queueWarningThreshold: REDIS_QUEUE_WARNING_THRESHOLD,
    warnRateLimitMs: REDIS_QUEUE_WARNING_RATE_LIMIT_MS,
  });

  // Run once immediately so there is data on the first scrape
  _pollRedisSaturation();

  _metricsIntervalTimer = setInterval(_pollRedisSaturation, intervalMs);
  _metricsIntervalTimer.unref();
}

/**
 * Stop the Redis saturation metrics polling loop.
 * Idempotent — safe to call when not running.
 */
export function stopRedisSaturationMetrics(): void {
  if (_metricsIntervalTimer) {
    clearInterval(_metricsIntervalTimer);
    _metricsIntervalTimer = null;
    logger.info('redis:metrics_stopped');
  }
}

// ---------------------------------------------------------------------------
// Module-level factory (replaceable for testing)
// ---------------------------------------------------------------------------

let factory: RedisClientFactory = new DefaultRedisClientFactory();

export function setRedisClientFactory(f: RedisClientFactory): void {
  factory = f;
}

export function getRedisClientFactory(): RedisClientFactory {
  return factory;
}

/** All clients created via {@link createRedisClient}. Used for shutdown drain. */
const _activeClients = new Set<RedisClient>();

export async function createRedisClient(config: RedisConfig): Promise<RedisClient> {
  const client = await factory.createClient(config);
  _activeClients.add(client);
  return client;
}

/**
 * Quit all Redis clients that were created via {@link createRedisClient}.
 * Called during graceful shutdown to close sockets cleanly.
 */
export async function quitAllRedisClients(): Promise<void> {
  const clients = Array.from(_activeClients);
  _activeClients.clear();
  await Promise.all(
    clients.map((c) =>
      c.close().catch((err: unknown) => {
        logger.warn('redis:quit_error', undefined, { error: (err as Error).message });
      }),
    ),
  );
}

/** Reset the active-client registry — for testing only. */
export function _resetRedisClientRegistry(): void {
  _activeClients.clear();
}

// ---------------------------------------------------------------------------
// NoOpRedisClient — used when Redis is disabled
//
// This is the single canonical no-op Redis client for "Redis unavailable"
// scenarios (development, single-process, or when REDIS_ENABLED=false).
//
// Semantics:
// - setNx() returns `true` (always succeeds) because in a single-process /
//   no-Redis environment there is no other instance to contend with, so lock
//   acquisition should succeed immediately. Callers that need single-process
//   mutual exclusion (e.g. adminState) rely on in-process guards (fast-path
//   status checks) in addition to this lock, so the "always succeeds" behaviour
//   is correct and deliberate for this mode.
// - exists() returns `false` (nothing exists in no-op storage).
// - get() returns `null` (nothing stored).
// ---------------------------------------------------------------------------

export class NoOpRedisClient implements RedisClient {
  async get(key: string): Promise<string | null> {
    assertRedisKey(key);
    return null;
  }
  async set(key: string, value: string, options?: { ex?: number; pxat?: number }): Promise<void> {
    assertRedisKey(key);
    assertRedisValue(value);
    if (options?.ex !== undefined) {
      assertPositiveInteger(options.ex, 'options.ex');
    }
    if (options?.pxat !== undefined) {
      assertNonNegativeInteger(options.pxat, 'options.pxat');
    }
    return;
  }
  /** Always returns true — simulates an uncontended single-process lock. */
  async setNx(key: string, value: string, pxMs: number): Promise<boolean> {
    assertRedisKey(key);
    assertRedisValue(value);
    assertPositiveInteger(pxMs, 'pxMs');
    return true;
  }
  async pexpireIfValue(key: string, value: string, ms: number): Promise<boolean> {
    assertRedisKey(key);
    assertRedisValue(value);
    assertNonNegativeInteger(ms, 'ms');
    return false;
  }
  async del(key: string): Promise<void> {
    assertRedisKey(key);
    return;
  }
  async getDel(key: string): Promise<string | null> {
    assertRedisKey(key);
    return null;
  }
  async exists(key: string): Promise<boolean> {
    assertRedisKey(key);
    return false;
  }
  async incr(key: string): Promise<number> {
    assertRedisKey(key);
    return 1;
  }
  async close(): Promise<void> {
    return;
  }
  multi(): RedisPipeline {
    const noop: RedisPipeline = {
      zadd(key, nx, score, member) {
        assertRedisKey(key);
        assertFiniteScore(score, 'score');
        assertRedisValue(member, 'member');
        return noop;
      },
      zremrangebyscore(key, min, max) {
        assertRedisKey(key);
        assertScoreBound(min, 'min');
        assertScoreBound(max, 'max');
        return noop;
      },
      zcard(key) {
        assertRedisKey(key);
        return noop;
      },
      pexpire(key, ms) {
        assertRedisKey(key);
        assertNonNegativeInteger(ms, 'ms');
        return noop;
      },
      async exec() { return []; },
    };
    return noop;
  }
  async zcount(key: string, min: string | number, max: string | number): Promise<number> {
    assertRedisKey(key);
    assertScoreBound(min, 'min');
    assertScoreBound(max, 'max');
    return 0;
  }
}
