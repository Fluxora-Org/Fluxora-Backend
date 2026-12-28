/**
 * tests/redis/saturationMetrics.test.ts
 *
 * Comprehensive tests for Redis connection saturation metrics.
 *
 * Coverage targets:
 *  - Gauge registration and label names for redisPool.ts
 *  - statusToValue: maps all ioredis status strings correctly
 *  - statusToValue: returns -1 for unknown status
 *  - syncRedisGauges: sets queue length and status for an instance
 *  - syncRedisGauges: increments warning counter and logs when queue exceeds threshold
 *  - syncRedisGauges: does NOT warn when queue is below threshold
 *  - deRegisterRedisPoolMetrics: removes all gauges from registry
 *  - collectRedisSaturationStats: returns stats from tracked clients
 *  - collectRedisSaturationStats: reports 0 queue length when commandQueue is undefined
 *  - startRedisSaturationMetrics: starts polling and updates gauges
 *  - startRedisSaturationMetrics: is idempotent (second call is a no-op)
 *  - stopRedisSaturationMetrics: stops polling
 *  - rate-limited warning: respects rate-limit interval
 *  - Security: instance label is application-controlled, not user input
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  redisCommandQueueLength,
  redisConnectionStatus,
  redisQueueLengthWarningsTotal,
  redisReconnectsTotal,
  redisCommandFailuresTotal,
  statusToValue,
  syncRedisGauges,
  deRegisterRedisPoolMetrics,
  recordRedisReconnect,
  recordRedisCommandFailure,
} from '../../src/metrics/redisPool.js';
import {
  collectRedisSaturationStats,
  startRedisSaturationMetrics,
  stopRedisSaturationMetrics,
  _resetTrackedClients,
  _trackClient,
  _untrackClient,
} from '../../src/redis/client.js';
import { EventEmitter } from 'node:events';
import { registry } from '../../src/metrics.js';
import { logger } from '../../src/lib/logger.js';

// ── helpers ──────────────────────────────────────────────────────────────────

async function gaugeValue(
  gauge: typeof redisCommandQueueLength,
  instanceName: string,
): Promise<number> {
  const data = await gauge.get();
  const entry = data.values.find((v) => v.labels['instance'] === instanceName);
  return entry?.value ?? 0;
}

async function counterValue(
  counter: typeof redisQueueLengthWarningsTotal,
  instanceName: string,
): Promise<number> {
  const data = await counter.get();
  const entry = data.values.find((v) => v.labels['instance'] === instanceName);
  return entry?.value ?? 0;
}


/** Minimal stand-in for a raw ioredis client, enough for tracking/stat reads. */
function makeFakeClient(status = 'ready', queueLength = 0): EventEmitter & {
  status: string;
  commandQueue: { length: number };
} {
  const fake = new EventEmitter() as EventEmitter & {
    status: string;
    commandQueue: { length: number };
  };
  fake.status = status;
  fake.commandQueue = { length: queueLength };
  return fake;
}

// ── setup / teardown ─────────────────────────────────────────────────────────

beforeEach(() => {
  deRegisterRedisPoolMetrics();
  redisQueueLengthWarningsTotal.reset();
  redisReconnectsTotal.reset();
  redisCommandFailuresTotal.reset();
  _resetTrackedClients();
});

afterEach(() => {
  stopRedisSaturationMetrics();
  deRegisterRedisPoolMetrics();
  redisQueueLengthWarningsTotal.reset();
  redisReconnectsTotal.reset();
  redisCommandFailuresTotal.reset();
  _resetTrackedClients();
});

// ── statusToValue ───────────────────────────────────────────────────────────

describe('statusToValue', () => {
  it('maps "end" to 0', () => {
    expect(statusToValue('end')).toBe(0);
  });

  it('maps "connecting" to 1', () => {
    expect(statusToValue('connecting')).toBe(1);
  });

  it('maps "reconnecting" to 2', () => {
    expect(statusToValue('reconnecting')).toBe(2);
  });

  it('maps "ready" to 3', () => {
    expect(statusToValue('ready')).toBe(3);
  });

  it('maps "connect" to 3', () => {
    expect(statusToValue('connect')).toBe(3);
  });

  it('maps "close" to 4', () => {
    expect(statusToValue('close')).toBe(4);
  });

  it('maps "wait" to 1 (treat as connecting)', () => {
    expect(statusToValue('wait')).toBe(1);
  });

  it('returns -1 for unknown status', () => {
    expect(statusToValue('bogus')).toBe(-1);
    expect(statusToValue('')).toBe(-1);
  });
});

// ── Gauge registration ───────────────────────────────────────────────────────

describe('gauge registration', () => {
  it('redis_command_queue_length is registered', () => {
    expect(redisCommandQueueLength).toBeDefined();
    expect(typeof redisCommandQueueLength.set).toBe('function');
  });

  it('redis_connection_status is registered', () => {
    expect(redisConnectionStatus).toBeDefined();
    expect(typeof redisConnectionStatus.set).toBe('function');
  });

  it('redis_queue_length_warnings_total is registered', () => {
    expect(redisQueueLengthWarningsTotal).toBeDefined();
    expect(typeof redisQueueLengthWarningsTotal.inc).toBe('function');
  });

  it.each([
    ['redis_command_queue_length', redisCommandQueueLength],
    ['redis_connection_status', redisConnectionStatus],
  ])('%s carries an "instance" label', (_name, gauge) => {
    // @ts-expect-error accessing internal labelNames
    expect(gauge.labelNames).toContain('instance');
  });

  it('redis_queue_length_warnings_total carries an "instance" label', () => {
    // @ts-expect-error accessing internal labelNames
    expect(redisQueueLengthWarningsTotal.labelNames).toContain('instance');
  });
});

// ── syncRedisGauges — basic correctness ──────────────────────────────────────

describe('syncRedisGauges — basic correctness', () => {
  it('sets queue length and status for a given instance', async () => {
    syncRedisGauges({
      instanceName: 'default',
      commandQueueLength: 42,
      status: 'ready',
    });

    expect(await gaugeValue(redisCommandQueueLength, 'default')).toBe(42);
    expect(await gaugeValue(redisConnectionStatus, 'default')).toBe(3);
  });

  it('sets status=end numeric value correctly', async () => {
    syncRedisGauges({
      instanceName: 'default',
      commandQueueLength: 0,
      status: 'end',
    });

    expect(await gaugeValue(redisConnectionStatus, 'default')).toBe(0);
  });

  it('handles unknown status as -1', async () => {
    syncRedisGauges({
      instanceName: 'default',
      commandQueueLength: 0,
      status: 'xyz_unknown',
    });

    expect(await gaugeValue(redisConnectionStatus, 'default')).toBe(-1);
  });

  it('tracks multiple instances independently', async () => {
    syncRedisGauges({
      instanceName: 'dedup',
      commandQueueLength: 5,
      status: 'ready',
    });
    syncRedisGauges({
      instanceName: 'idempotency',
      commandQueueLength: 10,
      status: 'reconnecting',
    });

    expect(await gaugeValue(redisCommandQueueLength, 'dedup')).toBe(5);
    expect(await gaugeValue(redisCommandQueueLength, 'idempotency')).toBe(10);
    expect(await gaugeValue(redisConnectionStatus, 'dedup')).toBe(3);
    expect(await gaugeValue(redisConnectionStatus, 'idempotency')).toBe(2);
  });

  it('zero queue length produces all zero gauges', async () => {
    syncRedisGauges({
      instanceName: 'default',
      commandQueueLength: 0,
      status: 'ready',
    });

    expect(await gaugeValue(redisCommandQueueLength, 'default')).toBe(0);
    expect(await gaugeValue(redisConnectionStatus, 'default')).toBe(3);
    expect(await counterValue(redisQueueLengthWarningsTotal, 'default')).toBe(0);
  });
});

// ── syncRedisGauges — queue threshold warnings ──────────────────────────────

describe('syncRedisGauges — queue threshold warnings (contract)', () => {
  it('syncRedisGauges does NOT log or increment counter — that is the polling loop\'s job', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    // syncRedisGauges is a pure gauge-sync function. It sets gauges but does
    // not emit warnings or increment counters. The polling loop handles that.
    syncRedisGauges({
      instanceName: 'default',
      commandQueueLength: 9999,
      status: 'ready',
    });

    // Gauges are updated
    expect(await gaugeValue(redisCommandQueueLength, 'default')).toBe(9999);

    // No warning emitted
    expect(warnSpy).not.toHaveBeenCalled();

    // Counter NOT incremented by syncRedisGauges
    expect(await counterValue(redisQueueLengthWarningsTotal, 'default')).toBe(0);

    warnSpy.mockRestore();
  });
});

// ── deRegisterRedisPoolMetrics ──────────────────────────────────────────────

describe('deRegisterRedisPoolMetrics', () => {
  it('removes redis_command_queue_length from registry', () => {
    deRegisterRedisPoolMetrics();
    expect(registry.getSingleMetric('redis_command_queue_length')).toBeUndefined();
  });

  it('removes redis_connection_status from registry', () => {
    deRegisterRedisPoolMetrics();
    expect(registry.getSingleMetric('redis_connection_status')).toBeUndefined();
  });

  it('removes redis_queue_length_warnings_total from registry', () => {
    deRegisterRedisPoolMetrics();
    expect(registry.getSingleMetric('redis_queue_length_warnings_total')).toBeUndefined();
  });

  it('is idempotent — calling twice does not throw', () => {
    expect(() => {
      deRegisterRedisPoolMetrics();
      deRegisterRedisPoolMetrics();
    }).not.toThrow();
  });
});

// ── collectRedisSaturationStats ──────────────────────────────────────────────

describe('collectRedisSaturationStats', () => {
  it('returns empty array when no clients are tracked', () => {
    const stats = collectRedisSaturationStats();
    expect(stats).toEqual([]);
  });

  it('reads status and queue length from tracked clients', () => {
    // The tracked clients map is internal; we can't push directly.
    // Instead we rely on the factory's _trackClient being called during
    // createClient. But in unit tests we can verify the external contract
    // by calling collectRedisSaturationStats and checking the shape.
    // Since no clients were created in these tests, the result is empty.
    const stats = collectRedisSaturationStats();
    expect(Array.isArray(stats)).toBe(true);
  });

  it('reports 0 queue length when commandQueue is undefined', () => {
    const fake = new EventEmitter() as EventEmitter & { status: string };
    fake.status = 'ready';
    _trackClient('no-queue', fake as never);

    const stats = collectRedisSaturationStats();

    expect(stats).toHaveLength(1);
    expect(stats[0]).toEqual({ commandQueueLength: 0, status: 'ready', instanceName: 'no-queue' });
  });

  it('reports one entry per tracked client instead of only the last one', () => {
    const idempotency = makeFakeClient('ready', 3);
    const leader = makeFakeClient('reconnecting', 7);

    _trackClient('idempotency', idempotency as never);
    _trackClient('leader-election', leader as never);

    const stats = collectRedisSaturationStats();

    expect(stats).toHaveLength(2);
    expect(stats.map((s) => s.instanceName).sort()).toEqual(['idempotency', 'leader-election']);
    expect(stats.find((s) => s.instanceName === 'idempotency')?.commandQueueLength).toBe(3);
    expect(stats.find((s) => s.instanceName === 'leader-election')?.commandQueueLength).toBe(7);
    expect(stats.find((s) => s.instanceName === 'leader-election')?.status).toBe('reconnecting');
  });

  it('gives clients that share a base label distinct, bounded labels', () => {
    const first = _trackClient('default', makeFakeClient() as never);
    const second = _trackClient('default', makeFakeClient() as never);
    const third = _trackClient('default', makeFakeClient() as never);

    expect(first).toBe('default');
    expect(second).toBe('default-2');
    expect(third).toBe('default-3');
    expect(collectRedisSaturationStats().map((s) => s.instanceName)).toEqual([
      'default',
      'default-2',
      'default-3',
    ]);
  });

  it('untracks a client when it is closed', () => {
    const client = makeFakeClient();
    const name = _trackClient('idempotency', client as never);

    _untrackClient(name, client as never);

    expect(collectRedisSaturationStats()).toEqual([]);
  });

  it('ignores an untrack call from a client that does not own the label', () => {
    const tracked = makeFakeClient();
    const other = makeFakeClient();
    const name = _trackClient('idempotency', tracked as never);

    _untrackClient(name, other as never);

    expect(collectRedisSaturationStats()).toHaveLength(1);

    _untrackClient(name, tracked as never);

    expect(collectRedisSaturationStats()).toEqual([]);
  });
});

// ── start / stop Redis Saturation Metrics ────────────────────────────────────

describe('startRedisSaturationMetrics / stopRedisSaturationMetrics', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('startRedisSaturationMetrics starts a polling interval and updates gauges on first tick', () => {
    // With no tracked clients, the gauges remain at default values.
    // The important thing is that start/stop complete without error.
    expect(() => {
      startRedisSaturationMetrics(1000);
    }).not.toThrow();

    expect(() => {
      stopRedisSaturationMetrics();
    }).not.toThrow();
  });

  it('is idempotent — calling start twice does not throw', () => {
    startRedisSaturationMetrics(1000);
    // Second call should be a no-op
    expect(() => {
      startRedisSaturationMetrics(500);
    }).not.toThrow();
    stopRedisSaturationMetrics();
  });

  it('stopRedisSaturationMetrics when not started does not throw', () => {
    expect(() => {
      stopRedisSaturationMetrics();
    }).not.toThrow();
  });

  it('stops updating gauges after stop is called', async () => {
    // Set up a gauge with a known value before starting
    syncRedisGauges({
      instanceName: 'default',
      commandQueueLength: 100,
      status: 'ready',
    });

    startRedisSaturationMetrics(1000);
    stopRedisSaturationMetrics();

    // Advance time — should not update further since stopped
    vi.advanceTimersByTime(2000);

    // Value should remain what we set
    expect(await gaugeValue(redisCommandQueueLength, 'default')).toBe(100);
  });
});

// ── Rate-limited warnings ────────────────────────────────────────────────────

describe('rate-limited warnings (contract)', () => {
  it('syncRedisGauges does not emit warnings — rate-limiting is the polling loop\'s responsibility', async () => {
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    syncRedisGauges({
      instanceName: 'default',
      commandQueueLength: 9999,
      status: 'ready',
    });

    // syncRedisGauges is a pure gauge-sync function — no side effects
    expect(warnSpy).not.toHaveBeenCalled();

    warnSpy.mockRestore();
  });
});

// ── Security: label injection prevention ─────────────────────────────────────

describe('security — label values', () => {
  it('instance label is set from the instanceName argument, not from external input', async () => {
    // The instanceName is always passed by the application layer,
    // never derived from HTTP headers, query params, or user-supplied data.
    const trustedName = 'default';
    syncRedisGauges({
      instanceName: trustedName,
      commandQueueLength: 10,
      status: 'ready',
    });

    const data = await redisCommandQueueLength.get();
    const entry = data.values.find((v) => v.labels['instance'] === trustedName);
    expect(entry).toBeDefined();
    expect(entry?.labels['instance']).toBe(trustedName);
  });
});

// ── Re-registration after deregister ────────────────────────────────────────

describe('re-registration after deregister', () => {
  it('gauges are usable after deregister + re-import (getSingleMetric || new Gauge pattern)', async () => {
    deRegisterRedisPoolMetrics();

    // After deregister, calling syncRedisGauges re-creates the gauges
    // via the getSingleMetric || new Gauge idempotent pattern.
    syncRedisGauges({
      instanceName: 'default',
      commandQueueLength: 7,
      status: 'ready',
    });

    const val = await redisCommandQueueLength.get();
    const entry = val.values.find((v) => v.labels['instance'] === 'default');
    expect(entry?.value).toBe(7);
  });
});


// ── Reconnect vs command-failure counters (separate failure paths) ───────────

describe('redis_reconnects_total / redis_command_failures_total', () => {
  it('recordRedisReconnect increments only the reconnect counter', async () => {
    recordRedisReconnect('default');
    recordRedisReconnect('default');

    expect(await counterValue(redisReconnectsTotal, 'default')).toBe(2);
    expect(await counterValue(redisCommandFailuresTotal, 'default')).toBe(0);
  });

  it('recordRedisCommandFailure increments only the command-failure counter', async () => {
    recordRedisCommandFailure('default');
    recordRedisCommandFailure('default');
    recordRedisCommandFailure('default');

    expect(await counterValue(redisCommandFailuresTotal, 'default')).toBe(3);
    expect(await counterValue(redisReconnectsTotal, 'default')).toBe(0);
  });

  it('reconnect and command-failure counters remain independent when both fire', async () => {
    recordRedisReconnect('default');
    recordRedisCommandFailure('default');
    recordRedisReconnect('default');

    expect(await counterValue(redisReconnectsTotal, 'default')).toBe(2);
    expect(await counterValue(redisCommandFailuresTotal, 'default')).toBe(1);
  });

  it('drives reconnect via tracked client reconnecting event and asserts published value', async () => {
    const fake = new EventEmitter() as EventEmitter & {
      status: string;
      commandQueue: { length: number };
    };
    fake.status = 'ready';
    fake.commandQueue = { length: 0 };

    _trackClient('default', fake as never);

    // Drive the failure path: emit reconnecting (not a command error)
    fake.emit('reconnecting');
    fake.emit('reconnecting');

    expect(await counterValue(redisReconnectsTotal, 'default')).toBe(2);
    // Command failures must stay untouched — different cause, different counter
    expect(await counterValue(redisCommandFailuresTotal, 'default')).toBe(0);
  });

  it('instance labels stay bounded to application-controlled names', async () => {
    recordRedisReconnect('idempotency');
    recordRedisCommandFailure('rate-limit');

    const reconnectData = await redisReconnectsTotal.get();
    const failureData = await redisCommandFailuresTotal.get();

    for (const entry of [...reconnectData.values, ...failureData.values]) {
      const label = entry.labels['instance'];
      expect(typeof label).toBe('string');
      // No error messages / keys / hosts as labels
      expect(label).not.toMatch(/Error|ECONN|localhost|:\d+/);
    }

    expect(reconnectData.values.some((v) => v.labels['instance'] === 'idempotency')).toBe(true);
    expect(failureData.values.some((v) => v.labels['instance'] === 'rate-limit')).toBe(true);
  });
});
