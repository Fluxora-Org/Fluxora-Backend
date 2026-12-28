/**
 * Production startup wiring for issue #2130.
 *
 * The process must build one app with the real pool, config, and health
 * manager so background jobs and collectors start. Importing the test
 * singleton must not start those jobs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';

const scheduleCalls: Array<{ name: string }> = [];
const startCalls: number[] = [];

vi.mock('pg-boss', () => ({
  PgBoss: class {
    start = vi.fn(async () => {
      startCalls.push(Date.now());
    });
    stop = vi.fn(async () => undefined);
    send = vi.fn(async () => 'id');
    schedule = vi.fn(async (name: string) => {
      scheduleCalls.push({ name });
    });
    work = vi.fn(async () => 'sub');
    offWork = vi.fn();
  },
}));

import { app } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { createBoundedHealthCheckManager } from '../../src/config/health.js';
import { setPool } from '../../src/db/pool.js';
import { setJobQueue, stopBackgroundJobs } from '../../src/jobs/queue.js';
import { buildProductionApp } from '../../src/startup/productionApp.js';

function createFakePool(): pg.Pool {
  return {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  } as unknown as pg.Pool;
}

async function flushJobs(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('production app wiring (#2130)', () => {
  beforeEach(() => {
    scheduleCalls.length = 0;
    startCalls.length = 0;
    setJobQueue(null);
  });

  afterEach(async () => {
    await stopBackgroundJobs();
    setJobQueue(null);
    setPool(null);
  });

  it('does not start background jobs on the test app singleton', () => {
    expect(app.shutdownHandles.backgroundJobsStarted).toBe(false);
  });

  it('starts background jobs once and schedules the four maintenance jobs', async () => {
    const pool = createFakePool();
    setPool(pool);

    const healthManager = createBoundedHealthCheckManager({
      healthCheckTimeoutMs: 1_000,
    });
    const productionApp = buildProductionApp({
      config: loadConfig(),
      healthManager,
    });

    expect(productionApp.locals.healthManager).toBe(healthManager);
    expect(productionApp.locals.config).toBeDefined();
    expect(productionApp.shutdownHandles.backgroundJobsStarted).toBe(true);
    expect(productionApp.shutdownHandles.vacuumInterval).toBeDefined();
    expect(productionApp.shutdownHandles.businessEventInterval).toBeDefined();

    await flushJobs();

    expect(startCalls).toHaveLength(1);
    expect(scheduleCalls.map((call) => call.name).sort()).toEqual([
      'dead-letter-purge',
      'partition-maintenance',
      'retention-purge',
      'webhook-secret-cleanup',
    ]);

    if (productionApp.shutdownHandles.vacuumInterval) {
      clearInterval(productionApp.shutdownHandles.vacuumInterval);
    }
    if (productionApp.shutdownHandles.businessEventInterval) {
      clearInterval(productionApp.shutdownHandles.businessEventInterval);
    }
  });

  it('does not start a second job queue when production wiring runs twice', async () => {
    const pool = createFakePool();
    setPool(pool);
    const healthManager = createBoundedHealthCheckManager({
      healthCheckTimeoutMs: 1_000,
    });

    const first = buildProductionApp({ config: loadConfig(), healthManager });
    await flushJobs();
    const scheduledAfterFirst = scheduleCalls.length;

    const second = buildProductionApp({ config: loadConfig(), healthManager });
    await flushJobs();

    expect(first.shutdownHandles.backgroundJobsStarted).toBe(true);
    expect(second.shutdownHandles.backgroundJobsStarted).toBe(true);
    expect(startCalls).toHaveLength(1);
    expect(scheduleCalls.length).toBe(scheduledAfterFirst);

    for (const productionApp of [first, second]) {
      if (productionApp.shutdownHandles.vacuumInterval) {
        clearInterval(productionApp.shutdownHandles.vacuumInterval);
      }
      if (productionApp.shutdownHandles.businessEventInterval) {
        clearInterval(productionApp.shutdownHandles.businessEventInterval);
      }
    }
  });
});
