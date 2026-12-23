/**
 * Production app factory.
 *
 * Builds the single process app with the live Postgres pool, resolved config,
 * and health-check manager so pool-dependent subsystems start exactly once.
 *
 * @module startup/productionApp
 */
import type { Config } from '../config/env.js';
import type { HealthCheckManager } from '../config/health.js';
import { getPool } from '../db/pool.js';
import { createApp, type FluxoraApp } from '../app.js';

export interface ProductionAppDeps {
  config: Config;
  healthManager: HealthCheckManager;
}

/**
 * Create the production Express app. Callers must invoke this once after
 * startup probes succeed.
 */
export function buildProductionApp(deps: ProductionAppDeps): FluxoraApp {
  return createApp({
    pool: getPool(),
    config: deps.config,
    healthManager: deps.healthManager,
  });
}
