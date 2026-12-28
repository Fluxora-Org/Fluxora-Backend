import { getRuntimeEnv } from './config/runtime-env.js';
import express from 'express';
import type { Express, Request, Response, NextFunction } from 'express';
import type pg from 'pg';
import { streamsRouter, setIdempotencyStore, setIdempotencyDependencyState } from './routes/streams.js';
import { healthRouter } from './routes/health.js';
import { indexerRouter } from './routes/indexer.js';
import { auditRouter } from './routes/audit.js';
import { adminRouter } from './routes/admin.js';
import { dlqRouter } from './routes/dlq.js';
import { authRouter } from './routes/auth.js';
import { protectRouter } from './routes/protect.js';
import { webhooksRouter, setInboundWebhookDedupCache } from './routes/webhooks.js';
import { privacyRouter } from './routes/privacy.js';
import { privacyHeaders, sanitizeResponses, responseSanitizer } from './middleware/pii.js';
import type { Config } from './config/env.js';
import { loadConfig, initializeConfig } from './config/env.js';
import type { HealthCheckManager } from './config/health.js';
import { createGrpcHealthServer, startGrpcHealthServer, stopGrpcHealthServer } from './health/grpcHealth.js';
import { createRedisClient } from './redis/client.js';
import { setDedupCache } from './services/streamEventService.js';
import { RedisDedupCache, InMemoryDedupCache, HybridDedupCache } from './redis/dedup.js';
import { RedisIdempotencyStore, NoOpIdempotencyStore } from './redis/idempotencyStore.js';
import {
  createWebhookCircuitBreakerStore,
  setWebhookCircuitBreakerStore,
  InMemoryWebhookCircuitBreakerStore,
} from './redis/webhookCircuitBreakerStore.js';
import { logger } from './lib/logger.js';
import { cspNonceMiddleware, createHelmetMiddleware } from './middleware/helmet.js';
import { metricsRouter } from './routes/metrics.js';
import { correlationIdMiddleware } from './middleware/correlationId.js';
import { corsAllowlistMiddleware } from './middleware/cors.js';
import { requestLoggerMiddleware } from './middleware/requestLogger.js';
import { errorHandler } from './middleware/errorHandler.js';
import {
  bodySizeLimitMiddleware,
  jsonDepthLimitMiddleware,
  jsonDepthMiddleware,
  requestTimeoutMiddleware,
  dynamicJsonParser,
} from './middleware/requestProtection.js';
import { apiVersionMiddleware } from './middleware/apiVersion.js';
import { requireJsonContentType } from './middleware/contentType.js';
import { requireJsonAccept } from './middleware/acceptNegotiation.js';
import { methodOverrideMiddleware } from './middleware/methodOverride.js';
import { httpMetrics } from './middleware/httpMetrics.js';
import { canaryRoutingMiddleware } from './middleware/canaryRouting.js';
import { serverTimingMiddleware } from './middleware/serverTiming.js';
import { setMtlsRequired } from './indexer/mtls.js';
import {
  addShutdownHook,
  isShuttingDown,
  registerProcessShutdownHooks as registerShutdownHooksOnce,
} from './shutdown.js';
import type { ShutdownHookOptions } from './shutdown.js';
import { startRuntimeMetrics, stopRuntimeMetrics } from './metrics/runtimeMetrics.js';
import { startRedisSaturationMetrics, stopRedisSaturationMetrics } from './redis/client.js';
import { drainSseEventBus } from './streams/sseEmitter.js';
import { requestStopReplay } from './indexer/service.js';
import { initializeIndexerLeaderElection, getIndexerLeaderElection } from './indexer/leaderElection.js';
import { quitAllRedisClients } from './redis/client.js';
import { initializeAdminStateLock } from './state/adminState.js';
import { createRateLimiter } from './middleware/rateLimiter.js';
import { createDeprecationMiddleware } from './middleware/deprecation.js';
import { routeDeprecations } from './config/deprecations.js';
import { validateStartupConfig } from './config/startupValidation.js';
import { createRateLimitsRouter } from './routes/rateLimits.js';
import { getRateLimitConfig } from './config/rateLimits.js';
import { successResponse } from './utils/response.js';
import { notFound } from './errors.js';
import { docsRouter } from './routes/docs.js';
import { graphqlGatewayRouter } from './graphql/gateway.js';
import { startVacuumCollector } from './metrics/vacuumCollector.js';
import { startBusinessEventCollector } from './metrics/businessEventCollector.js';
import { getStreamHub } from './ws/hub.js';
import { getPool } from './db/pool.js';
import { gracefulDrain as drainWsConnections } from './ws/connectionLimiter.js';
import { webhookDispatcher } from './webhooks/service.js';
import { startBackgroundJobs, stopBackgroundJobs } from './jobs/queue.js';
import { csrfMiddleware } from './middleware/csrf.js';
import { responseSizeLimitMiddleware } from './middleware/responseSizeLimit.js';
import { readinessGuardMiddleware } from './middleware/readinessGuard.js';

export interface AppOptions {
  /** When true, mounts a /__test/error and /__test/timeout route. */
  includeTestRoutes?: boolean;
  /** Environment variables used to seed the rate-limiter (defaults to getRuntimeEnv()). */
  env?: Record<string, string | undefined>;
  /** Socket-level request timeout in ms (defaults to 30000). */
  requestTimeoutMs?: number;
  /** Optional Config instance to expose to route handlers via `app.locals.config`. */
  config?: Config;
  /** Optional health-check manager exposed via `app.locals.healthManager`. */
  healthManager?: HealthCheckManager;
  /**
   * Optional pg.Pool used to start the Postgres VACUUM metrics collector.
   * When provided, a 60-second setInterval is registered and the handle is
   * returned in `shutdownHandles` for process startup to register for shutdown.
   * Omit in tests that do not require VACUUM metrics.
   */
  pool?: pg.Pool;
}

/**
 * Wire the idempotency backing store for POST /api/streams.
 *
 * When `REDIS_ENABLED=true` (the default): creates a `RedisIdempotencyStore`
 * backed by the configured Redis instance and calls `setIdempotencyStore()`.
 * The `onStateChange` callback flips `idempotencyDependency` to unavailable on
 * Redis errors so that subsequent `POST /api/streams` requests return 503
 * instead of silently losing cross-instance duplicate protection.
 * The Redis connection is tracked centrally and closed during process shutdown.
 *
 * When `REDIS_ENABLED=false`: installs a `NoOpIdempotencyStore` and logs a
 * warning about degraded idempotency semantics (no cross-instance dedup).
 *
 * The TTL is sourced from `config.idempotencyTtlSeconds`
 * (`IDEMPOTENCY_TTL_SECONDS` env var, default 86 400 s / 24 h).
 *
 * This function never rejects — all errors are caught and logged internally.
 */
async function wireIdempotencyStore(config: Config, shutdownHandles: AppShutdownHandles): Promise<void> {
  if (!config.redisEnabled) {
    logger.warn(
      'Redis disabled — stream idempotency running in NoOp mode; cross-instance duplicate protection is not enforced',
      undefined,
      { component: 'idempotency-store', ttlSeconds: config.idempotencyTtlSeconds },
    );
    setIdempotencyStore(new NoOpIdempotencyStore(), config.idempotencyTtlSeconds);
    return;
  }

  try {
    const redisClient = await createRedisClient({
      url: config.redisUrl,
      enabled: config.redisEnabled,
      mode: config.redisMode,
      sentinelHosts: config.redisSentinelHosts,
      sentinelName: config.redisSentinelName,
      clusterNodes: config.redisClusterNodes,
      instanceName: 'idempotency',
    });

    const store = new RedisIdempotencyStore(redisClient, {
      onStateChange: (healthy: boolean) =>
        setIdempotencyDependencyState(healthy ? 'healthy' : 'unavailable'),
    });

    setIdempotencyStore(store, config.idempotencyTtlSeconds);
    shutdownHandles.storeClosers.push({
      name: 'redis-idempotency-store',
      close: () => store.close(),
    });
    logger.info(
      'Redis idempotency store wired',
      undefined,
      { component: 'idempotency-store', ttlSeconds: config.idempotencyTtlSeconds },
    );
  } catch (err) {
    logger.warn(
      'Redis connection failed for idempotency store — POST /api/streams will return 503 until Redis is restored',
      undefined,
      {
        component: 'idempotency-store',
        error: err instanceof Error ? err.message : String(err),
      },
    );
    setIdempotencyDependencyState('unavailable');
  }
}

async function wireStreamEventDedupCache(config: Config, shutdownHandles: AppShutdownHandles): Promise<void> {
  if (!config.redisEnabled) {
    logger.info('Redis disabled — stream event dedup will use in-memory cache');
    setDedupCache(new InMemoryDedupCache(config.dedupWindowSeconds));
    return;
  }

  try {
    const redisClient = await createRedisClient({
      url: config.redisUrl,
      enabled: config.redisEnabled,
      mode: config.redisMode,
      sentinelHosts: config.redisSentinelHosts,
      sentinelName: config.redisSentinelName,
      clusterNodes: config.redisClusterNodes,
      instanceName: 'stream-event-dedup',
    });

    const primary = new RedisDedupCache(redisClient, config.dedupWindowSeconds);
    const fallback = new InMemoryDedupCache(config.dedupWindowSeconds);
    const hybrid = new HybridDedupCache(primary, fallback, true);

    setDedupCache(hybrid);
    shutdownHandles.storeClosers.push({
      name: 'redis-stream-event-dedup',
      close: () => hybrid.close(),
    });
    logger.info('Redis stream event dedup cache wired', undefined, {
      component: 'stream-event-dedup',
    });
  } catch (err) {
    logger.warn(
      'Redis connection failed for stream event dedup — falling back to in-memory cache',
      undefined,
      {
        component: 'stream-event-dedup',
        error: err instanceof Error ? err.message : String(err),
      },
    );
    setDedupCache(new InMemoryDedupCache(config.dedupWindowSeconds));
  }
}

async function wireInboundWebhookDedupCache(config: Config, shutdownHandles: AppShutdownHandles): Promise<void> {
  if (!config.redisEnabled) {
    logger.info('Redis disabled — inbound webhook dedup will use in-memory cache');
    setInboundWebhookDedupCache(new InMemoryDedupCache(config.dedupWindowSeconds));
    return;
  }

  try {
    const redisClient = await createRedisClient({
      url: config.redisUrl,
      enabled: config.redisEnabled,
      mode: config.redisMode,
      sentinelHosts: config.redisSentinelHosts,
      sentinelName: config.redisSentinelName,
      clusterNodes: config.redisClusterNodes,
      instanceName: 'inbound-webhook-dedup',
    });

    const primary = new RedisDedupCache(redisClient, config.dedupWindowSeconds);
    const fallback = new InMemoryDedupCache(config.dedupWindowSeconds);
    const hybrid = new HybridDedupCache(primary, fallback, true);

    setInboundWebhookDedupCache(hybrid);
    shutdownHandles.storeClosers.push({
      name: 'redis-inbound-webhook-dedup',
      close: () => hybrid.close(),
    });
    logger.info('Redis inbound webhook dedup cache wired', undefined, {
      component: 'inbound-webhook-dedup',
    });
  } catch (err) {
    logger.warn(
      'Redis connection failed for inbound webhook dedup — falling back to in-memory cache',
      undefined,
      {
        component: 'inbound-webhook-dedup',
        error: err instanceof Error ? err.message : String(err),
      },
    );
    setInboundWebhookDedupCache(new InMemoryDedupCache(config.dedupWindowSeconds));
  }
}

async function wireWebhookCircuitBreakerStore(config: Config, shutdownHandles: AppShutdownHandles): Promise<void> {
  if (!config.redisEnabled) {
    logger.warn(
      'Redis disabled — webhook circuit breaker using in-process fallback; state is not shared across instances',
      undefined,
      { component: 'webhook-circuit-breaker' },
    );
    setWebhookCircuitBreakerStore(new InMemoryWebhookCircuitBreakerStore());
    return;
  }

  try {
    const redisClient = await createRedisClient({
      url: config.redisUrl,
      enabled: config.redisEnabled,
      mode: config.redisMode,
      sentinelHosts: config.redisSentinelHosts,
      sentinelName: config.redisSentinelName,
      clusterNodes: config.redisClusterNodes,
      instanceName: 'webhook-circuit-breaker',
    });

    const store = createWebhookCircuitBreakerStore(redisClient);
    setWebhookCircuitBreakerStore(store);
    shutdownHandles.storeClosers.push({
      name: 'redis-webhook-circuit-breaker',
      close: () => store.close(),
    });
    logger.info('Redis webhook circuit breaker store wired', undefined, {
      component: 'webhook-circuit-breaker',
    });
  } catch (err) {
    logger.warn(
      'Redis connection failed for webhook circuit breaker — falling back to in-process store',
      undefined,
      {
        component: 'webhook-circuit-breaker',
        error: err instanceof Error ? err.message : String(err),
      },
    );
    setWebhookCircuitBreakerStore(new InMemoryWebhookCircuitBreakerStore());
  }
}

/**
 * Initialize distributed locking for adminState pause flags.
 *
 * When `REDIS_ENABLED=true` (the default): wires a Redis-backed distributed lock
 * that coordinates pause-flag writes across multiple processes.
 * Falls back to file-based locking if Redis is unavailable.
 *
 * This function never rejects — all errors are caught and logged internally.
 */
async function wireAdminStateLock(config: Config): Promise<void> {
  if (!config.redisEnabled) {
    logger.info(
      'Redis disabled — adminState will use file-based locking for pause flags',
      undefined,
      { component: 'admin-state-lock' },
    );
    return;
  }

  try {
    const redisClient = await createRedisClient({
      url: config.redisUrl,
      enabled: config.redisEnabled,
      mode: config.redisMode,
      sentinelHosts: config.redisSentinelHosts,
      sentinelName: config.redisSentinelName,
      clusterNodes: config.redisClusterNodes,
      instanceName: 'admin-state-lock',
    });

    initializeAdminStateLock(redisClient);

    logger.info('Redis adminState lock wired', undefined, {
      component: 'admin-state-lock',
    });
  } catch (err) {
    logger.warn(
      'Redis connection failed for adminState lock — falling back to file-based locking',
      undefined,
      {
        component: 'admin-state-lock',
        error: err instanceof Error ? err.message : String(err),
      },
    );
  }
}

/**
 * Blue/green deployment slot middleware.
 *
 * Emits `X-Fluxora-Deployment-Slot` on every response so that a front-side
 * load balancer or the e2e suite can verify which slot answered a request
 * during a blue/green cutover.
 *
 * The slot is read from `DEPLOYMENT_SLOT` env var at request time (not module
 * load) so that the same binary can serve either slot depending on how it is
 * launched. Defaults to `"blue"` when the env var is absent or empty.
 *
 * Security: the header value is constrained to alphanumeric + hyphens to
 * prevent header injection. Any non-conforming value is replaced with `"blue"`.
 */
function deploymentSlotMiddleware(req: Request, res: Response, next: NextFunction): void {
  const raw = getRuntimeEnv().DEPLOYMENT_SLOT ?? 'blue';
  // Sanitise: only allow [a-z0-9-] to prevent header injection.
  const slot = /^[a-z0-9-]+$/i.test(raw) ? raw : 'blue';
  res.setHeader('X-Fluxora-Deployment-Slot', slot);
  next();
}

/**
 * Wire Redis-backed distributed leader election for indexer replay.
 *
 * When `REDIS_ENABLED=true` (the default): wires a Redis-backed lease so only
 * one replica runs indexer replay at a time in a multi-instance deployment.
 * Falls back to the always-leader `NoOpLeaderElection` (today's single-process
 * behaviour) when Redis is disabled or unreachable.
 *
 * This function never rejects — all errors are caught and logged internally.
 */
async function wireIndexerLeaderElection(config: Config): Promise<void> {
  if (!config.redisEnabled) {
    logger.info(
      'Redis disabled — indexer replay leader election running in always-leader (single-instance) mode',
      undefined,
      { component: 'indexer-leader-election' },
    );
    return;
  }

  try {
    const redisClient = await createRedisClient({
      url: config.redisUrl,
      enabled: config.redisEnabled,
      mode: config.redisMode,
      sentinelHosts: config.redisSentinelHosts,
      sentinelName: config.redisSentinelName,
      clusterNodes: config.redisClusterNodes,
      instanceName: 'indexer-leader-election',
    });

    initializeIndexerLeaderElection(redisClient);

    logger.info('Redis indexer leader election wired', undefined, {
      component: 'indexer-leader-election',
    });
  } catch (err) {
    logger.warn(
      'Redis connection failed for indexer leader election — falling back to always-leader mode',
      undefined,
      {
        component: 'indexer-leader-election',
        error: err instanceof Error ? err.message : String(err),
      },
    );
  }
}

export interface AppShutdownHandles {
  vacuumInterval?: NodeJS.Timeout;
  businessEventInterval?: NodeJS.Timeout;
  grpcHealthServer?: ReturnType<typeof createGrpcHealthServer>;
  backgroundJobsStarted: boolean;
  storeClosers: Array<{ name: string; close: () => Promise<void> | void }>;
}

export type FluxoraApp = Express & { shutdownHandles: AppShutdownHandles };

export function createApp(options: AppOptions = {}): FluxoraApp {
  const app = express() as FluxoraApp;
  app.shutdownHandles = { backgroundJobsStarted: false, storeClosers: [] };
  const env = options.env ?? (getRuntimeEnv() as Record<string, string | undefined>);

  // Startup configuration validation (issue #1437): every config module is
  // checked here so an invalid deployment fails immediately — when production
  // startup builds the process app, or in the first test that builds an app —
  // instead of surfacing mid-request when a handler first reads the setting.
  validateStartupConfig({ env });

  const { trustProxy } = getRateLimitConfig(env);
  app.set('trust proxy', trustProxy);
  const rateLimiter = createRateLimiter(env);

  startRuntimeMetrics();
  startRedisSaturationMetrics();

  app.locals.rateLimiter = rateLimiter;

  // Inject config and healthManager into app.locals for route handlers
  if (options.config) {
    app.locals.config = options.config;
  }
  if (options.healthManager) {
    app.locals.healthManager = options.healthManager;
  }

  if (options.pool) {
    app.shutdownHandles.vacuumInterval = startVacuumCollector(options.pool);
    app.shutdownHandles.businessEventInterval = startBusinessEventCollector(options.pool);
    app.locals.vacuumInterval = app.shutdownHandles.vacuumInterval;
    app.locals.businessEventInterval = app.shutdownHandles.businessEventInterval;
    startBackgroundJobs(options.pool);
    app.shutdownHandles.backgroundJobsStarted = true;
  }

  // Wire the Redis-backed idempotency store (fire-and-forget; errors handled internally).
  const appConfig = options.config ?? loadConfig();
  void wireIdempotencyStore(appConfig, app.shutdownHandles);
  void wireStreamEventDedupCache(appConfig, app.shutdownHandles);
  void wireInboundWebhookDedupCache(appConfig, app.shutdownHandles);
  void wireWebhookCircuitBreakerStore(appConfig, app.shutdownHandles);
  void wireAdminStateLock(appConfig);
  void wireIndexerLeaderElection(appConfig);

  // Configure mTLS enforcement for indexer worker connections.
  // When INDEXER_MTLS_REQUIRED is true (default in production), non-TLS
  // connections are rejected (fail-closed).
  setMtlsRequired(appConfig.indexerMtlsRequired);

  // Optional grpc.health.v1.Health service for Kubernetes-native gRPC probes,
  // on a separate port from the HTTP server so it never competes with API
  // traffic. Requires a healthManager (same dependency-check logic as
  // /health/ready) — without one there is nothing meaningful to reuse.
  if (options.healthManager && appConfig.grpcHealthEnabled) {
    const grpcHealthServer = createGrpcHealthServer(options.healthManager);
    app.shutdownHandles.grpcHealthServer = grpcHealthServer;
    app.locals.grpcHealthServer = grpcHealthServer;
    startGrpcHealthServer(grpcHealthServer, appConfig.grpcHealthPort).catch((err) => {
      logger.warn('gRPC health server failed to start', undefined, {
        component: 'grpc-health',
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }

  // #1466: security headers must be set on *every* response, including the
  // ones produced before routing (readiness 503, request timeout 408) and
  // every error path. helmet writes its headers synchronously when the
  // middleware runs, so it has to be the first thing mounted — anything that
  // can end a request (readinessGuard, requestTimeoutMiddleware) would
  // otherwise answer with a body but without CSP, HSTS or nosniff.
  // cspNonceMiddleware must precede it so res.locals.cspNonce is populated
  // when helmet builds the Content-Security-Policy header.
  app.use(cspNonceMiddleware);
  app.use(createHelmetMiddleware());

  // Blue/green slot header — must run before any response can be sent.
  app.use(deploymentSlotMiddleware);

  // Readiness guard — reject all requests until startup is complete.
  // Must run before all other middleware so it intercepts every incoming request.
  app.use(readinessGuardMiddleware());

  app.use(requestTimeoutMiddleware(options.requestTimeoutMs ?? appConfig.requestTimeoutMs));
  // Correlation ID must run before express.json() so req.correlationId is available
  // even when JSON parsing throws and the error handler fires immediately.
  // It must also run before early-reject middlewares (body size, content type) 
  // so that rejected requests still carry a correlation ID.
  app.use(correlationIdMiddleware);
  // Canary routing runs immediately after correlation-ID assignment so that
  // every canary-tagged request carries a correlation ID end-to-end in logs.
  app.use(canaryRoutingMiddleware);
  app.use(privacyHeaders);
  app.use(sanitizeResponses);
  // #1555: cap every buffered response body (see docs/response-limits.md).
  // Registered before all routers so it wraps res.send for every route.
  app.use(responseSizeLimitMiddleware);
  app.use(bodySizeLimitMiddleware);
  // #1468: refuse deeply nested JSON while the body is still being read, i.e.
  // before express.json() materialises the whole object graph. The post-parse
  // check below stays as a second line of defence (it also covers compressed
  // bodies, which cannot be scanned on the wire).
  app.use(jsonDepthLimitMiddleware(appConfig.maxJsonDepth));
  app.use('/api', requireJsonContentType);
  app.use('/api', requireJsonAccept);
  app.use(dynamicJsonParser);
  app.use(jsonDepthMiddleware(appConfig.maxJsonDepth));
  app.use(methodOverrideMiddleware);
  app.use(apiVersionMiddleware);
  app.use(corsAllowlistMiddleware);
  app.use(requestLoggerMiddleware);
  app.use(responseSanitizer);
  app.use(serverTimingMiddleware());
  app.use(httpMetrics);
  app.use(createDeprecationMiddleware(routeDeprecations));
  app.use(rateLimiter);

  app.use((_req: Request, res: Response, next: NextFunction) => {
    if (isShuttingDown()) {
      res.setHeader('Connection', 'close');
    }
    next();
  });

  if (options.includeTestRoutes) {
    app.get('/__test/error', () => {
      throw new Error('Intentional test error');
    });
    app.get('/__test/timeout', () => {
      return;
    });
  }

  // Metrics endpoint - requires Bearer token (ADMIN_API_KEY) for Prometheus scraping
  app.use('/metrics', metricsRouter);

  // OpenAPI spec and Swagger UI — no auth required
  app.use(docsRouter);

  app.use('/health', healthRouter);
  app.use('/api/auth', authRouter);
  // Public routes are explicitly declared in `routes/protect.ts`.
  app.use('/api/streams', csrfMiddleware, streamsRouter);

  // Protected routers: wrap with `protectRouter` so `authenticate` runs
  // structurally before any handler in the group.
  app.use('/api/admin', csrfMiddleware, protectRouter(adminRouter));
  app.use('/internal/indexer', protectRouter(indexerRouter));
  app.use('/internal/webhooks', protectRouter(webhooksRouter));
  app.use('/api/audit', protectRouter(auditRouter));
  app.use('/api/privacy', csrfMiddleware, protectRouter(privacyRouter));
  app.use(
    '/api/privacy',
    protectRouter(privacyRouter, {
      // The erasure route performs its own API-key/JWT admin check and the
      // router returns 405 for unsupported methods. Let those checks run
      // before the generic optional-JWT middleware can reject an API key.
      skipAuthentication: (req) => /^\/erasure\/[^/]+\/?$/.test(req.path),
    }),
  );
  app.use('/admin/dlq', protectRouter(dlqRouter));
  app.use('/api/rate-limits', csrfMiddleware, protectRouter(createRateLimitsRouter(rateLimiter, { defaults: getRateLimitConfig(env) })));

  // Experimental GraphQL federation gateway — feature-flagged off by default.
  app.use('/api/graphql', protectRouter(graphqlGatewayRouter));

  app.get('/', (_req: Request, res: Response) => {
    res.json(
      successResponse({
        name: 'Fluxora API',
        version: '0.1.0',
        docs: 'Programmable treasury streaming on Stellar.',
      }),
    );
  });

  app.use((_req: Request, _res: Response, next: NextFunction) => {
    next(notFound('The requested resource was'));
  });

  app.use(errorHandler);

  return app;
}

export function registerProcessShutdownHooks(app: FluxoraApp): void {
  registerShutdownHooksOnce(() => {
    const handles = app.shutdownHandles;
    const sseTimeoutMs = (app.locals.config as Config | undefined)?.sseDrainTimeoutMs
      ?? loadConfig().sseDrainTimeoutMs;
    const add = (
      fn: () => Promise<void> | void,
      phase: NonNullable<ShutdownHookOptions['phase']>,
      name: string,
      timeoutMs: number,
    ): void => addShutdownHook(fn, { phase, name, timeoutMs });

    add(() => drainSseEventBus(sseTimeoutMs), 'intake', 'sse-drain', sseTimeoutMs);
    add(() => drainWsConnections(null, sseTimeoutMs), 'intake', 'websocket-drain', sseTimeoutMs);
    add(async () => {
      const hub = getStreamHub();
      if (hub) await hub.gracefulClose();
    }, 'intake', 'websocket-close', sseTimeoutMs);

    add(() => webhookDispatcher.stop(), 'workers', 'webhook-dispatcher-stop', 10_000);
    add(() => requestStopReplay(), 'workers', 'indexer-replay-stop', 10_000);
    add(() => {
      if (handles.backgroundJobsStarted) return stopBackgroundJobs();
    }, 'workers', 'background-jobs-stop', 10_000);
    add(() => {
      if (handles.grpcHealthServer) return stopGrpcHealthServer(handles.grpcHealthServer);
    }, 'workers', 'grpc-health-stop', 5_000);
    add(() => {
      if (handles.vacuumInterval) clearInterval(handles.vacuumInterval);
      if (handles.businessEventInterval) clearInterval(handles.businessEventInterval);
      stopRuntimeMetrics();
      stopRedisSaturationMetrics();
    }, 'workers', 'metrics-collectors-stop', 5_000);

    add(() => getIndexerLeaderElection().release(), 'leases', 'indexer-leader-release', 5_000);
    add(async () => {
      await Promise.all([
        ...handles.storeClosers.map(async ({ name, close }) => {
          try {
            await close();
          } catch (err) {
            logger.error('Shutdown store cleanup failed', undefined, {
              storeName: name,
              error: err instanceof Error ? err.message : String(err),
            });
            throw err;
          }
        }),
        quitAllRedisClients(),
      ]);
    }, 'stores', 'redis-backed-stores-close', 10_000);
    add(async () => {
      const pool = getPool();
      if (pool) await pool.end();
    }, 'stores', 'postgres-pool-close', 5_000);
  });
}

// Initialize the config singleton so getConfig() works in all route handlers
// and services that run after module load. No-op if already initialized.
initializeConfig();

/**
 * Test-only singleton. Route tests import `{ app }` and never run `index.ts`.
 * Production startup builds the process app with the real pool, config, and
 * health manager so background jobs, collectors, and gRPC health can start.
 * Importing this module outside tests must not construct a second app.
 */
export const app: FluxoraApp =
  getRuntimeEnv().NODE_ENV === 'test'
    ? createApp()
    : (undefined as unknown as FluxoraApp);
export default app;
