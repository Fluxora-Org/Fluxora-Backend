import { getRuntimeEnv } from './config/runtime-env.js';
/**
 * Fluxora Backend — process entry point.
 *
 * Responsibilities:
 * 1. Run tiered startup dependency probes (Postgres hard-fail, Redis/Stellar-RPC
 *    retry-with-backoff) before accepting traffic.
 * 2. Start the HTTP server.
 * 3. Register graceful-shutdown handlers (SIGTERM, SIGINT).
 * 4. Register a SIGHUP handler for zero-downtime hot-reload of
 *    rate-limit and feature-flag configuration (issue #764).
 *
 * ## Startup Probe Strategy
 * Postgres is a *hard* dependency: if it is unreachable the process exits
 * immediately with a structured error log, short-circuiting the orchestrator's
 * readiness wait. Redis and Stellar RPC are *soft* dependencies: they are
 * retried with decorrelated-jitter backoff up to `STARTUP_PROBE_BUDGET_MS`
 * and the service starts in a *degraded* mode when they remain unreachable.
 *
 * The SIGHUP handler hot-swaps only the whitelisted subset of config
 * (rate limits, feature flags, tracing sample rate, log level) without
 * tearing down the HTTP server, database pool, or Redis connections.
 * Restart-only keys (DATABASE_URL, REDIS_URL, JWT_SECRET, etc.) are
 * detected and a warning is logged, but their new values are NOT applied.
 */

import { app } from './app.js';
import { gracefulShutdown } from './shutdown.js';
import { indexerService } from './indexer/service.js';
import { checkAdminStatePersistence } from './state/adminState.js';
import {
  captureStartupEnvSnapshot,
  refreshHotConfig,
  getConfig,
  logActiveStellarConfig,
  assertNetworkMatchesContracts,
  loadConfig,
} from './config/env.js';
import { validateStartupConfig } from './config/startupValidation.js';
import { runStellarContractReachabilityCheck } from './config/stellarContractsReachability.js';
import { setRuntimeRateLimitConfig } from './config/rateLimits.js';
import { prepareReloadFlags } from './config/featureFlags.js';
import { logger } from './lib/logger.js';
import { logActiveLogLevel, setLogLevel } from './config/logger.js';
import { probeStartupDependencies, createBoundedHealthCheckManager } from './config/health.js';
import {
  createPostgresChecker,
  createRedisChecker,
  createStellarRpcChecker,
  createDisabledChecker,
  type StellarRpcClient,
} from './health/checkers.js';
import { getPool } from './db/pool.js';
import { startTracing } from './tracing/index.js';
import { initLogsBridge } from './tracing/logsBridge.js';
import {
  recordConfigReloadFailure,
  recordConfigReloadSuccess,
} from './metrics.js';
import {
  markDependenciesReady,
  markPoolReady,
  markRedisReady,
  markIndexerReady,
  markReady,
} from './startup/readiness.js';

let server: ReturnType<typeof app.listen> | undefined;

if (getRuntimeEnv().NODE_ENV !== 'test') {
  // app.ts calls initializeConfig() at module load, so getConfig() is safe here.
  const cfg = getConfig();

  // Apply and record the effective log level before anything else logs, so the
  // active threshold for this environment is always visible at startup.
  logActiveLogLevel({ logLevel: cfg.logLevel, nodeEnv: cfg.nodeEnv });

  // Log active Stellar network and configured contract addresses at startup.
  logActiveStellarConfig({
    network: cfg.stellarNetwork,
    contractAddresses: cfg.contractAddresses,
  });

  // Assert configured network matches contract addresses.
  assertNetworkMatchesContracts(cfg.stellarNetwork, cfg.contractAddresses);

  /**
   * Startup initialization sequence:
   * 1. Capture startup env snapshot for restart-only-key detection.
   * 2. Validate all configuration modules (issue #1437).
   * 3. Start the OpenTelemetry SDK and activate the logs bridge.
   * 4. Run tiered startup dependency probes.
   * 5. Validate admin state file writability (graceful degradation on failure).
   * 6. Start the HTTP server and begin accepting requests.
   * 7. Resume any incomplete indexer replays from the database checkpoint.
   */
  captureStartupEnvSnapshot();

  (async () => {
    // ── Startup configuration validation (issue #1437) ───────────────────
    // Fail immediately — before dependency probes, socket binding, or any
    // request handling — when any configuration module is invalid. Throwing
    // here lands in the .catch() below which logs startup:fatal and exits(1).
    validateStartupConfig();

    const cfg = loadConfig();

    // Apply and record the effective log level before anything else logs, so the
    // active threshold for this environment is always visible at startup.
    logActiveLogLevel({ logLevel: cfg.logLevel, nodeEnv: cfg.nodeEnv });

    // ── Stellar contract reachability (issue #1438) ───────────────────────
    // Format and network pinning are validated synchronously above; confirming
    // each configured address actually exists on the resolved network needs
    // I/O, so it runs here — against the ACTIVE configuration (the addresses
    // resolved from env for `cfg.stellarNetwork`), before the server binds.
    // Enabled by default outside NODE_ENV=test and non-fatal unless
    // STELLAR_CONTRACT_REACHABILITY_STRICT=true, in which case a bad address
    // throws ConfigError and lands in the .catch() below (exit 1).
    await runStellarContractReachabilityCheck({
      network: cfg.stellarNetwork,
      addresses: cfg.contractAddresses,
      rpcUrl: cfg.stellarRpcUrl,
      timeoutMs: cfg.stellarRpcTimeout,
    });

    // ── OpenTelemetry SDK & Logs Bridge ───────────────────────────────────
    // Must be called before the first request is served so that
    // auto-instrumentation patches are active from the start.
    // startTracing() is a no-op when OTEL_SDK_DISABLED=true or already running.
    // initLogsBridge() is a no-op when tracingOtelEnabled=false.
    startTracing();
    initLogsBridge({ enabled: cfg.tracingOtelEnabled });

    /**
     * Postgres probe: attempt a single SELECT 1 via a transient pg.Client.
     * Uses a dedicated short-lived connection so it does not touch the pool.
     */
    const postgresProbe = async (): Promise<void> => {
      const { Client } = await import('pg');
      const client = new Client({ connectionString: cfg.databaseUrl });
      try {
        await client.connect();
        await client.query('SELECT 1');
      } finally {
        client.end().catch(() => { /* intentionally silent */ });
      }
    };

    /**
     * Redis probe: send a PING using a transient ioredis client.
     */
    const redisProbe = async (): Promise<void> => {
      if (!cfg.redisEnabled) return;
      const { Redis } = await import('ioredis');
      const client = new Redis(cfg.redisUrl, {
        lazyConnect: true,
        connectTimeout: cfg.startupProbeRedisTimeoutMs,
        maxRetriesPerRequest: 0,
        enableReadyCheck: false,
      });
      try {
        await client.connect();
        const pong = await client.ping();
        if (pong.toUpperCase() !== 'PONG') {
          throw new Error(`Unexpected PING response: ${pong}`);
        }
      } finally {
        client.disconnect();
      }
    };

    /**
     * Stellar RPC probe: call getLatestLedger on the configured RPC URL.
     */
    const stellarRpcProbe = async (): Promise<void> => {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), cfg.startupProbeStellarTimeoutMs);
      try {
        const response = await fetch(cfg.stellarRpcUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'getLatestLedger',
            params: {},
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`Stellar RPC responded with HTTP ${response.status}`);
        }
        const json = (await response.json()) as { result?: { sequence?: number } };
        if (typeof json.result?.sequence !== 'number') {
          throw new TypeError('Stellar RPC returned an invalid ledger response');
        }
      } finally {
        clearTimeout(timeoutId);
      }
    };

    await probeStartupDependencies({
      probes: [
        { name: 'postgres',    tier: 'hard', probe: postgresProbe,   timeoutMs: cfg.startupProbePostgresTimeoutMs },
        { name: 'redis',       tier: 'soft', probe: redisProbe,      timeoutMs: cfg.startupProbeRedisTimeoutMs },
        { name: 'stellar_rpc', tier: 'soft', probe: stellarRpcProbe, timeoutMs: cfg.startupProbeStellarTimeoutMs },
      ],
      budgetMs: cfg.startupProbeBudgetMs,
    });

    // Mark startup dependency probes as complete.
    markDependenciesReady();

    void checkAdminStatePersistence();

    // ── Real readiness checkers (issue #2133) ─────────────────────────────
    // /health/ready must reflect the live state of each dependency, so build
    // real checkers from the pool, a Redis client and Stellar RPC with the
    // per-dependency timeouts resolved from config.
    const postgresHealthTimeoutMs =
      cfg.healthCheckPostgresTimeoutMs ?? cfg.healthCheckTimeoutMs;
    const redisHealthTimeoutMs =
      cfg.healthCheckRedisTimeoutMs ?? cfg.healthCheckTimeoutMs;
    const stellarHealthTimeoutMs =
      cfg.healthCheckStellarTimeoutMs ?? cfg.healthCheckTimeoutMs;

    let redisHealthClient: { ping(): Promise<string>; on(event: 'error', listener: () => void): unknown } | null = null;
    if (cfg.redisEnabled) {
      const { Redis } = await import('ioredis');
      const client = new Redis(cfg.redisUrl, {
        lazyConnect: true,
        connectTimeout: redisHealthTimeoutMs,
        maxRetriesPerRequest: 0,
        enableReadyCheck: false,
      });
      // Connection errors surface through the health check result, not as
      // unhandled EventEmitter errors.
      client.on('error', () => { /* reported by createRedisChecker */ });
      redisHealthClient = client;
    }

    const stellarRpcHealthClient: StellarRpcClient = {
      async getLatestLedger(): Promise<{ sequence: number }> {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), cfg.stellarRpcTimeout);
        try {
          const response = await fetch(cfg.stellarRpcUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              method: 'getLatestLedger',
              params: {},
            }),
            signal: controller.signal,
          });
          if (!response.ok) {
            throw new Error(`Stellar RPC responded with HTTP ${response.status}`);
          }
          const json = (await response.json()) as { result?: { sequence?: number } };
          if (typeof json.result?.sequence !== 'number') {
            throw new TypeError('Stellar RPC returned an invalid ledger response');
          }
          return { sequence: json.result.sequence };
        } finally {
          clearTimeout(timeoutId);
        }
      },
    };

    // Initialize health check manager with real per-dependency checkers.
    app.locals.healthManager = createBoundedHealthCheckManager({
      healthCheckTimeoutMs: cfg.healthCheckTimeoutMs,
      healthCheckPostgresTimeoutMs: cfg.healthCheckPostgresTimeoutMs,
      healthCheckRedisTimeoutMs: cfg.healthCheckRedisTimeoutMs,
      healthCheckStellarTimeoutMs: cfg.healthCheckStellarTimeoutMs,
      extraCheckers: [
        createPostgresChecker(() => getPool(), { timeoutMs: postgresHealthTimeoutMs }),
        redisHealthClient
          ? createRedisChecker(() => redisHealthClient!, { timeoutMs: redisHealthTimeoutMs })
          : createDisabledChecker('redis', { timeoutMs: redisHealthTimeoutMs }),
        createStellarRpcChecker(() => stellarRpcHealthClient, { timeoutMs: stellarHealthTimeoutMs }),
      ],
    });

    server = app.listen(cfg.port, () => {
      logger.info('server:listening', undefined, {
        port: cfg.port,
        env: cfg.nodeEnv,
      });

      // Indexer startup runs asynchronously after server is listening.
      // Mark each stage ready as it completes, then mark the service fully ready.
      indexerService.resumeIncompleteReplay()
        .then(() => {
          // Mark pool ready after the app initializes (which happens during require).
          markPoolReady();
          // Mark Redis ready after app initialization.
          markRedisReady();
          // Mark indexer ready after replay completes.
          markIndexerReady();
          // Finally, mark the entire service ready to accept traffic.
          markReady();

          logger.info('startup:complete', undefined, {
            phase: 'READY',
            message: 'All dependencies ready; accepting traffic',
          });
        })
        .catch((err) => {
          logger.error('indexer:resume_failed', undefined, {
            error: err instanceof Error ? err.message : String(err),
          });
          // Even if indexer resume fails, mark as ready so service doesn't block indefinitely.
          // The indexer health check will report degraded status.
          markPoolReady();
          markRedisReady();
          markIndexerReady();
          markReady();
        });
    });

    process.on('SIGTERM', () => void gracefulShutdown(server!, 'SIGTERM'));
    process.on('SIGINT',  () => void gracefulShutdown(server!, 'SIGINT'));
  })().catch((err) => {
    logger.error('startup:fatal', undefined, {
      error: err instanceof Error ? err.message : String(err),
    });
    process.exit(1);
  });

  /**
   * SIGHUP — hot-reload whitelisted config without restarting the process.
   *
   * What is reloaded:
   *   - Rate-limit windows and max values (setRuntimeRateLimitConfig)
   *   - Feature flag definitions (reloadFlags)
   *   - TRACING_SAMPLE_RATE, TRACING_ENABLED, LOG_LEVEL
   *
   * What is NOT reloaded (restart required):
   *   - DATABASE_URL, REDIS_URL, JWT_SECRET, INDEXER_WORKER_TOKEN
   */
  process.on('SIGHUP', () => {
    logger.info('SIGHUP received — hot-reloading config', undefined, { component: 'sighup-reload' });

    void refreshHotConfig({
      prepareRateLimits: (hot) => {
        const nextConfig = {
          ip:     { windowMs: hot.rateLimitIpWindowMs     ?? 60_000, max: hot.rateLimitIpMax     ?? 100,  enabled: true },
          apiKey: { windowMs: hot.rateLimitApikeyWindowMs ?? 60_000, max: hot.rateLimitApikeyMax ?? 500,  enabled: true },
          admin:  { windowMs: hot.rateLimitAdminWindowMs  ?? 60_000, max: hot.rateLimitAdminMax  ?? 2000, enabled: true },
        };
        return () => setRuntimeRateLimitConfig(nextConfig);
      },
      prepareFeatureFlags: () => prepareReloadFlags(),
      prepareLogLevel: (level) => () => {
        getRuntimeEnv().LOG_LEVEL = level;
        setLogLevel(level);
      },
      onSuccess: (result) => {
        recordConfigReloadSuccess({
          changed: result.changed,
          durationMs: result.durationMs,
          generation: result.generation,
        });
        logger.info('SIGHUP config reload complete', undefined, {
          component: 'sighup-reload',
          generation: result.generation,
          changed: result.changed,
          durationMs: result.durationMs,
          restartOnlyChanges: result.restartOnlyChanges,
          rateLimitIpWindowMs: result.hot.rateLimitIpWindowMs,
          rateLimitIpMax: result.hot.rateLimitIpMax,
          rateLimitApikeyWindowMs: result.hot.rateLimitApikeyWindowMs,
          rateLimitApikeyMax: result.hot.rateLimitApikeyMax,
          tracingSampleRate: result.hot.tracingSampleRate,
          tracingEnabled: result.hot.tracingEnabled,
          logLevel: result.hot.logLevel,
        });
      },
      onFailure: (err, durationMs) => {
        recordConfigReloadFailure(durationMs);
        logger.warn('SIGHUP config reload failed', undefined, {
          component: 'sighup-reload',
          error: err instanceof Error ? err.message : String(err),
          durationMs,
        });
      },
    }).catch(() => {
      // onFailure already recorded metrics + logged; swallow to keep process alive.
    });
  });
}
