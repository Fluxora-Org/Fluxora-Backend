import Redis, { Cluster, type RedisOptions, type ClusterOptions } from 'ioredis';
import type { Logger } from 'pino';
import { logger as defaultLogger } from '../lib/logger.js';
import { getRuntimeEnv } from '../config/runtime-env.js';

export type RedisMode = 'standalone' | 'sentinel' | 'cluster';

export interface RedisConfig {
  url?: string;
  enabled?: boolean;
  mode?: RedisMode;
  sentinelHosts?: string[];
  sentinelName?: string;
  clusterNodes?: string[];
  /**
   * Stable, code-level label for this connection (e.g. "idempotency").
   *
   * Used as the `instance` label on the saturation gauges so that every
   * tracked client gets its own series. When omitted the label falls back to
   * `"default"` and a numeric suffix is appended on collision so that two
   * clients created without a name still both show up in the metrics.
   */
  instanceName?: string;
}

export interface IRedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, options?: SetOptions): Promise<'OK' | null>;
  del(...keys: string[]): Promise<number>;
  exists(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  ttl(key: string): Promise<number>;
  incr(key: string): Promise<number>;
  setNx(key: string, value: string): Promise<boolean>;
  setNxWithTtl(key: string, value: string, ttlSeconds: number): Promise<boolean>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
  pipeline(): IRedisPipeline;
  quit(): Promise<void>;
  disconnect(): Promise<void>;
  close(): Promise<void>;
  ping(): Promise<string>;
  status(): string;
  isConnected(): boolean;
  getInstance(): Redis | Cluster;
  on(event: string, listener: (...args: unknown[]) => void): void;
  off(event: string, listener: (...args: unknown[]) => void): void;
}

export interface IRedisPipeline {
  set(key: string, value: string, options?: SetOptions): IRedisPipeline;
  incr(key: string): IRedisPipeline;
  del(...keys: string[]): IRedisPipeline;
  expire(key: string, seconds: number): IRedisPipeline;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export interface SetOptions {
  EX?: number;
  NX?: boolean;
  XX?: boolean;
}

const REDIS_RETRY_BASE_DELAY_MS = 50;
const REDIS_RETRY_MAX_DELAY_MS = 2000;
const REDIS_MAX_RETRY_ATTEMPTS = 10;
const REDIS_CONNECT_TIMEOUT_MS = 10000;
const REDIS_COMMAND_TIMEOUT_MS = 5000;

/**
 * Commands that must never be automatically retried.
 *
 * Retrying a mutation after an ambiguous failure (the server may have applied
 * it before the socket dropped) turns an at-most-once guarantee into a
 * duplicate write: a second `SET NX` looks like a fresh lock, a second `INCR`
 * burns another sequence value, a second `DEL` hides whether the key was ours.
 * Read-only and explicitly idempotent commands are safe to retry and are not
 * listed here.
 */
const NON_RETRYABLE_COMMANDS = new Set([
  'setnx',
  'setnxxx',
  'incr',
  'incrby',
  'incrbyfloat',
  'decr',
  'decrby',
  'hincrby',
  'hincrbyfloat',
  'rpushx',
  'lpushx',
]);

/**
 * Redis event names that the client wrappers forward to callers.
 * `ready` / `connect` / `close` / `reconnecting` describe the socket lifecycle;
 * `end` is terminal; `error` carries the failure reason.
 */
const FORWARDED_EVENTS = ['ready', 'connect', 'close', 'reconnecting', 'end', 'error'] as const;

export class RedisClientError extends Error {
  readonly retryable: boolean;
  readonly command?: string;

  constructor(message: string, retryable: boolean, command?: string) {
    super(message);
    this.name = 'RedisClientError';
    this.retryable = retryable;
    this.command = command;
  }
}

function computeRetryDelay(attempt: number): number {
  const backoff = Math.min(
    REDIS_RETRY_BASE_DELAY_MS * Math.pow(2, attempt),
    REDIS_RETRY_MAX_DELAY_MS,
  );
  // Full jitter keeps a fleet of reconnecting clients from stampeding.
  return Math.floor(Math.random() * backoff);
}

function isRetryableError(err: unknown, command?: string): boolean {
  if (command && NON_RETRYABLE_COMMANDS.has(command.toLowerCase())) {
    return false;
  }
  if (err instanceof RedisClientError) {
    return err.retryable;
  }
  const message = err instanceof Error ? err.message : String(err);
  const nonRetryableSignals = [
    'WRONGTYPE',
    'NOAUTH',
    'NOPERM',
    'ERR invalid',
    'ERR syntax',
    'READONLY',
    'MISCONF',
  ];
  return !nonRetryableSignals.some((signal) => message.includes(signal));
}

async function withRetry<T>(
  operation: () => Promise<T>,
  command: string,
  log: Logger,
): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await operation();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (attempt >= REDIS_MAX_RETRY_ATTEMPTS || !isRetryableError(err, command)) {
        log.error(
          { command, attempt, error: message, retryable: isRetryableError(err, command) },
          'Redis command failed without retry',
        );
        throw err instanceof RedisClientError
          ? err
          : new RedisClientError(message, false, command);
      }
      const delay = computeRetryDelay(attempt);
      log.warn(
        { command, attempt, delayMs: delay, error: message },
        'Redis command failed, retrying',
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
      attempt += 1;
    }
  }
}

/**
 * Per-instance saturation gauges.
 *
 * Problem (#2110): both `connections` and `commands` instruments were
 * registered once, at module load, with the label `{ instance: 'default' }`,
 * and the tracked-client map was keyed by that same constant. Every
 * `createRedisClient()` call therefore overwrote the previous entry, so the
 * gauges reported the socket of whichever client happened to be wired last
 * (in `app.ts` that is the indexer leader-election client) rather than the
 * state of each connection. Saturation alerts then fired against the wrong
 * client, or not at all.
 *
 * Fix: the map is keyed by a *unique* label per client. Callers that know who
 * they are pass `instanceName` (a constant per code path); anonymous clients
 * get `default`, `default-2`, `default-3` ... so no client is ever dropped.
 * The gauge callback iterates the map, so every tracked client contributes
 * its own series.
 */
interface TrackedClient {
  label: string;
  client: Redis | Cluster;
}

const _trackedClients = new Map<string, TrackedClient>();
let _anonymousCounter = 0;

function _resolveLabel(preferred?: string): string {
  const base = preferred && preferred.trim() !== '' ? preferred.trim() : 'default';
  if (!_trackedClients.has(base)) {
    return base;
  }
  // A caller asked for a label that is already taken — keep both clients visible
  // instead of silently replacing the earlier one.
  let suffix = 2;
  while (_trackedClients.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

function _trackClient(client: Redis | Cluster, preferred?: string): string {
  const label = _resolveLabel(preferred);
  if (!preferred) {
    _anonymousCounter += 1;
  }
  _trackedClients.set(label, { label, client });
  return label;
}

function _untrackClient(label: string): void {
  _trackedClients.delete(label);
}

/**
 * Collect one sample per tracked client.
 *
 * Values are read from the local ioredis state (`client.status` and the
 * command queue depth) rather than issuing `INFO` — the gauge callback runs
 * on every scrape and must never add load to Redis itself.
 */
function _collectSaturationSamples(): Array<{
  instance: string;
  connected: number;
  status: string;
  queuedCommands: number;
}> {
  const samples: Array<{
    instance: string;
    connected: number;
    status: string;
    queuedCommands: number;
  }> = [];
  for (const { label, client } of _trackedClients.values()) {
    const status = client.status;
    const connected = status === 'ready' ? 1 : 0;
    // ioredis exposes the offline queue length via the internal
    // `commandQueue`; guard the read so a client shape change degrades to 0
    // rather than throwing inside the metrics callback.
    const queueCandidate = (client as unknown as { commandQueue?: unknown }).commandQueue;
    const queuedCommands = Array.isArray(queueCandidate) ? queueCandidate.length : 0;
    samples.push({ instance: label, connected, status, queuedCommands });
  }
  return samples;
}

let _saturationInterval: NodeJS.Timeout | null = null;
let _saturationRunning = false;
let _saturationGauges: {
  connections: { set: (labels: Record<string, string>, value: number) => void };
  commands: { set: (labels: Record<string, string>, value: number) => void };
} | null = null;

/**
 * Start emitting per-client Redis saturation metrics.
 *
 * Safe to call more than once: the second call is a no-op while a collector
 * is already running, so `createApp()` in tests does not stack intervals.
 */
export function startRedisSaturationMetrics(intervalMs = 5000): void {
  if (_saturationRunning) {
    return;
  }
  _saturationRunning = true;

  try {
    // Imported lazily so that test environments without prom-client never pay
    // for the module load, and so the gauges are created after the caller's
    // registry (if any) is configured.
    const { Gauge, register } = require('../metrics/registry.js') as {
      Gauge: new (config: {
        name: string;
        help: string;
        labelNames: string[];
        registers?: unknown[];
      }) => { set: (labels: Record<string, string>, value: number) => void };
      register: unknown;
    };

    const connections = new Gauge({
      name: 'redis_client_connections',
      help: 'Connection state per tracked Redis client (1 = ready, 0 = not ready)',
      labelNames: ['instance', 'status'],
      registers: [register],
    });
    const commands = new Gauge({
      name: 'redis_client_queued_commands',
      help: 'Commands waiting in the offline queue per tracked Redis client',
      labelNames: ['instance'],
      registers: [register],
    });

    _saturationGauges = { connections, commands };

    const collect = (): void => {
      if (!_saturationGauges) return;
      for (const sample of _collectSaturationSamples()) {
        _saturationGauges.connections.set(
          { instance: sample.instance, status: sample.status },
          sample.connected,
        );
        _saturationGauges.commands.set({ instance: sample.instance }, sample.queuedCommands);
      }
    };

    collect();
    _saturationInterval = setInterval(collect, intervalMs);
    // Never hold the event loop open just for metrics.
    _saturationInterval.unref?.();
  } catch (err) {
    _saturationRunning = false;
    defaultLogger.warn(
      'Redis saturation metrics unavailable',
      undefined,
      { component: 'redis-metrics', error: err instanceof Error ? err.message : String(err) },
    );
  }
}

/**
 * Stop the saturation collector.
 *
 * Clears the interval and drops the gauge handles so a later start (a test
 * that creates and tears down an app twice) re-registers cleanly.
 */
export function stopRedisSaturationMetrics(): void {
  if (_saturationInterval) {
    clearInterval(_saturationInterval);
    _saturationInterval = null;
  }
  _saturationGauges = null;
  _saturationRunning = false;
}

export function getTrackedRedisClients(): string[] {
  return Array.from(_trackedClients.keys());
}

export function resetTrackedRedisClients(): void {
  _trackedClients.clear();
  _anonymousCounter = 0;
}

export class IORedisClient implements IRedisClient {
  private client: Redis | Cluster;
  private log: Logger;
  private instanceLabel: string;
  private trackingReleased = false;
  private listeners = new Map<string, (...args: unknown[]) => void>();

  constructor(client: Redis | Cluster, log: Logger = defaultLogger, instanceName?: string) {
    this.client = client;
    this.log = log;
    this.instanceLabel = _trackClient(client, instanceName);

    for (const event of FORWARDED_EVENTS) {
      const listener = (...args: unknown[]) => {
        if (event === 'error') {
          this.log.warn(
            { error: (args[0] as Error)?.message, instance: this.instanceLabel },
            'Redis connection error',
          );
        }
        const forwarded = this.listeners.get(event);
        if (forwarded) {
          forwarded(...args);
        }
      };
      client.on(event, listener);
    }
  }

  /** The unique metrics label this client is tracked under. */
  get label(): string {
    return this.instanceLabel;
  }

  async get(key: string): Promise<string | null> {
    return withRetry(() => this.client.get(key), 'get', this.log);
  }

  async set(key: string, value: string, options?: SetOptions): Promise<'OK' | null> {
    return withRetry(() => {
      if (options?.EX !== undefined && options.NX) {
        return this.client.set(key, value, 'EX', options.EX, 'NX');
      }
      if (options?.EX !== undefined && options.XX) {
        return this.client.set(key, value, 'EX', options.EX, 'XX');
      }
      if (options?.EX !== undefined) {
        return this.client.set(key, value, 'EX', options.EX);
      }
      if (options?.NX) {
        return this.client.set(key, value, 'NX');
      }
      if (options?.XX) {
        return this.client.set(key, value, 'XX');
      }
      return this.client.set(key, value);
    }, 'set', this.log);
  }

  async del(...keys: string[]): Promise<number> {
    return withRetry(() => this.client.del(...keys), 'del', this.log);
  }

  async exists(key: string): Promise<number> {
    return withRetry(() => this.client.exists(key), 'exists', this.log);
  }

  async expire(key: string, seconds: number): Promise<number> {
    return withRetry(() => this.client.expire(key, seconds), 'expire', this.log);
  }

  async ttl(key: string): Promise<number> {
    return withRetry(() => this.client.ttl(key), 'ttl', this.log);
  }

  async incr(key: string): Promise<number> {
    return withRetry(() => this.client.incr(key), 'incr', this.log);
  }

  async setNx(key: string, value: string): Promise<boolean> {
    return withRetry(async () => {
      const result = await this.client.set(key, value, 'NX');
      return result === 'OK';
    }, 'setnx', this.log);
  }

  async setNxWithTtl(key: string, value: string, ttlSeconds: number): Promise<boolean> {
    return withRetry(async () => {
      const result = await this.client.set(key, value, 'EX', ttlSeconds, 'NX');
      return result === 'OK';
    }, 'setnx', this.log);
  }

  async eval(script: string, keys: string[], args: string[]): Promise<unknown> {
    return withRetry(() => this.client.eval(script, keys.length, ...keys, ...args), 'eval', this.log);
  }

  pipeline(): IRedisPipeline {
    const pipeline = this.client.pipeline();
    return {
      set(key: string, value: string, options?: SetOptions) {
        if (options?.EX !== undefined && options.NX) {
          pipeline.set(key, value, 'EX', options.EX, 'NX');
        } else if (options?.EX !== undefined) {
          pipeline.set(key, value, 'EX', options.EX);
        } else {
          pipeline.set(key, value);
        }
        return this;
      },
      incr(key: string) {
        pipeline.incr(key);
        return this;
      },
      del(...keys: string[]) {
        pipeline.del(...keys);
        return this;
      },
      expire(key: string, seconds: number) {
        pipeline.expire(key, seconds);
        return this;
      },
      async exec() {
        return pipeline.exec() as Promise<Array<[Error | null, unknown]> | null>;
      },
    };
  }

  async quit(): Promise<void> {
    await this.client.quit();
    this.releaseTracking();
  }

  async disconnect(): Promise<void> {
    this.client.disconnect();
    this.releaseTracking();
  }

  async close(): Promise<void> {
    try {
      if (this.client.status === 'ready' || this.client.status === 'connecting') {
        await this.client.quit();
      } else {
        this.client.disconnect();
      }
    } catch (err) {
      this.log.warn(
        { error: err instanceof Error ? err.message : String(err), instance: this.instanceLabel },
        'Error closing Redis connection',
      );
      this.client.disconnect();
    } finally {
      this.releaseTracking();
    }
  }

  private releaseTracking(): void {
    if (this.trackingReleased) return;
    this.trackingReleased = true;
    _untrackClient(this.instanceLabel);
  }

  async ping(): Promise<string> {
    return withRetry(() => this.client.ping(), 'ping', this.log);
  }

  status(): string {
    return this.client.status;
  }

  isConnected(): boolean {
    return this.client.status === 'ready';
  }

  getInstance(): Redis | Cluster {
    return this.client;
  }

  on(event: string, listener: (...args: unknown[]) => void): void {
    this.listeners.set(event, listener);
  }

  off(event: string, listener: (...args: unknown[]) => void): void {
    if (this.listeners.get(event) === listener) {
      this.listeners.delete(event);
    }
  }
}

/**
 * In-memory no-op client used when Redis is disabled.
 *
 * Every read misses and every write is accepted without persisting anything,
 * which preserves the call sites' behaviour when an operator sets
 * `REDIS_ENABLED=false` to run without a Redis deployment.
 */
export class NoOpRedisClient implements IRedisClient {
  async get(): Promise<null> {
    return null;
  }
  async set(): Promise<'OK'> {
    return 'OK';
  }
  async del(): Promise<0> {
    return 0;
  }
  async exists(): Promise<0> {
    return 0;
  }
  async expire(): Promise<0> {
    return 0;
  }
  async ttl(): Promise<-1> {
    return -1;
  }
  async incr(): Promise<1> {
    return 1;
  }
  async setNx(): Promise<true> {
    return true;
  }
  async setNxWithTtl(): Promise<true> {
    return true;
  }
  async eval(): Promise<null> {
    return null;
  }
  pipeline(): IRedisPipeline {
    const self = this;
    return {
      set() {
        return self.pipeline();
      },
      incr() {
        return self.pipeline();
      },
      del() {
        return self.pipeline();
      },
      expire() {
        return self.pipeline();
      },
      async exec() {
        return [];
      },
    };
  }
  async quit(): Promise<void> {
    return;
  }
  async disconnect(): Promise<void> {
    return;
  }
  async close(): Promise<void> {
    return;
  }
  async ping(): Promise<'PONG'> {
    return 'PONG';
  }
  status(): string {
    return 'ready';
  }
  isConnected(): boolean {
    return true;
  }
  getInstance(): never {
    throw new Error('NoOpRedisClient has no underlying Redis instance');
  }
  on(): void {
    return;
  }
  off(): void {
    return;
  }
}

/**
 * Parse `REDIS_SENTINEL_HOSTS` (comma-separated `host:port` pairs, or bare
 * hosts on the default port) into ioredis sentinel nodes.
 */
function parseSentinelHosts(hosts: string[]): Array<{ host: string; port: number }> {
  return hosts.map((entry) => {
    const trimmed = entry.trim();
    const separator = trimmed.lastIndexOf(':');
    if (separator === -1) {
      return { host: trimmed, port: 26379 };
    }
    return {
      host: trimmed.slice(0, separator),
      port: Number(trimmed.slice(separator + 1)) || 26379,
    };
  });
}

function parseClusterNodes(nodes: string[]): Array<{ host: string; port: number }> {
  return nodes.map((entry) => {
    const trimmed = entry.trim();
    const separator = trimmed.lastIndexOf(':');
    if (separator === -1) {
      return { host: trimmed, port: 6379 };
    }
    return {
      host: trimmed.slice(0, separator),
      port: Number(trimmed.slice(separator + 1)) || 6379,
    };
  });
}

function resolveMode(config: RedisConfig): RedisMode {
  if (config.mode) return config.mode;
  if (config.sentinelHosts && config.sentinelHosts.length > 0) return 'sentinel';
  if (config.clusterNodes && config.clusterNodes.length > 0) return 'cluster';
  return 'standalone';
}

function buildCommonOptions(log: Logger, instanceName?: string): Partial<RedisOptions> {
  return {
    maxRetriesPerRequest: 3,
    connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
    commandTimeout: REDIS_COMMAND_TIMEOUT_MS,
    enableReadyCheck: true,
    enableOfflineQueue: true,
    lazyConnect: false,
    retryStrategy(times: number) {
      if (times > REDIS_MAX_RETRY_ATTEMPTS) {
        log.error(
          { attempts: times, instance: instanceName ?? 'default' },
          'Redis max reconnect attempts exceeded, giving up',
        );
        return null;
      }
      const delay = computeRetryDelay(times);
      log.debug(
        { attempt: times, delayMs: delay, instance: instanceName ?? 'default' },
        'Redis reconnecting',
      );
      return delay;
    },
  };
}

/**
 * Create a Redis client in the requested deployment mode.
 *
 * When `enabled` is false (or the env says so) a `NoOpRedisClient` is
 * returned so call sites never have to null-check the dependency.
 *
 * `instanceName` is forwarded to the wrapper so this connection is tracked
 * under its own saturation-metrics label instead of the shared `default`.
 */
export async function createRedisClient(
  config: RedisConfig,
  log: Logger = defaultLogger,
): Promise<IRedisClient> {
  const enabled = config.enabled ?? getRuntimeEnv().REDIS_ENABLED === 'true';
  if (!enabled) {
    return new NoOpRedisClient();
  }

  const mode = resolveMode(config);
  const instanceName = config.instanceName;
  const common = buildCommonOptions(log, instanceName);

  try {
    if (mode === 'sentinel') {
      const sentinels = parseSentinelHosts(config.sentinelHosts ?? []);
      const sentinelName = config.sentinelName;
      if (!sentinelName) {
        throw new RedisClientError('REDIS_SENTINEL_NAME is required in sentinel mode', false);
      }
      const options: RedisOptions = {
        ...common,
        sentinels,
        name: sentinelName,
        role: 'master',
        sentinelRetryStrategy(times: number) {
          return computeRetryDelay(times);
        },
      };
      log.info({ mode, sentinels, sentinelName, instance: instanceName ?? 'default' }, 'Redis client created (sentinel)');
      return new IORedisClient(new Redis(options), log, instanceName);
    }

    if (mode === 'cluster') {
      const nodes = parseClusterNodes(config.clusterNodes ?? []);
      const options: ClusterOptions = {
        ...(common as ClusterOptions),
        clusterRetryStrategy(times: number) {
          if (times > REDIS_MAX_RETRY_ATTEMPTS) return null;
          return computeRetryDelay(times);
        },
        enableReadyCheck: true,
        scaleReads: 'master',
      };
      log.info({ mode, nodes, instance: instanceName ?? 'default' }, 'Redis client created (cluster)');
      return new IORedisClient(new Cluster(nodes, options), log, instanceName);
    }

    const url = config.url ?? getRuntimeEnv().REDIS_URL;
    const options: RedisOptions = { ...common };
    const client = url ? new Redis(url, options) : new Redis(options);
    log.info({ mode, host: url ? 'url' : 'default', instance: instanceName ?? 'default' }, 'Redis client created (standalone)');
    return new IORedisClient(client, log, instanceName);
  } catch (err) {
    if (err instanceof RedisClientError) {
      throw err;
    }
    const message = err instanceof Error ? err.message : String(err);
    log.error({ error: message, mode, instance: instanceName ?? 'default' }, 'Failed to create Redis client');
    throw new RedisClientError(message, false);
  }
}

export async function quitAllRedisClients(): Promise<void> {
  const labels = Array.from(_trackedClients.keys());
  for (const label of labels) {
    const tracked = _trackedClients.get(label);
    if (!tracked) continue;
    try {
      if (tracked.client.status === 'ready' || tracked.client.status === 'connecting') {
        await tracked.client.quit();
      } else {
        tracked.client.disconnect();
      }
    } catch (err) {
      defaultLogger.warn(
        {
          instance: label,
          error: err instanceof Error ? err.message : String(err),
        },
        'Error quitting Redis client',
      );
      tracked.client.disconnect();
    } finally {
      _untrackClient(label);
    }
  }
}
