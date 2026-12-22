/**
 * OpenTelemetry SDK bootstrap for Fluxora Backend.
 *
 * Must be imported BEFORE any other application module so that
 * auto-instrumentation patches are applied before the libraries load.
 *
 * Controlled by environment variables:
 *   OTEL_SDK_DISABLED=true          — skip SDK entirely (default: false)
 *   OTEL_SERVICE_NAME               — service name (default: "fluxora-backend")
 *   OTEL_EXPORTER_OTLP_ENDPOINT     — OTLP collector URL (default: "http://localhost:4318")
 *   OTEL_EXPORTER_OTLP_HEADERS      — comma-separated "key=value" auth headers (optional)
 *
 * Security notes:
 *   - OTLP endpoint is validated as a URL before use; invalid values fall back to default.
 *   - Auth headers are consumed from env only; never logged.
 *   - SDK startup errors are caught and logged; the app continues without tracing.
 *   - OTLP exporter failures are non-fatal (OTel SDK handles retries internally).
 *   - No PII is added to spans here; instrumentation libraries emit only semantic attributes.
 */

import { NodeSDK } from '@opentelemetry/sdk-node';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { ExpressInstrumentation } from '@opentelemetry/instrumentation-express';
import { PgInstrumentation } from '@opentelemetry/instrumentation-pg';
import { IORedisInstrumentation } from '@opentelemetry/instrumentation-ioredis';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';

// ── helpers ───────────────────────────────────────────────────────────────────

export function parseOtlpHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const headers: Record<string, string> = {};
  for (const pair of raw.split(',')) {
    const eqIndex = pair.indexOf('=');
    if (eqIndex === -1) continue;
    const key = pair.slice(0, eqIndex).trim();
    if (!key) continue;
    const rawValue = pair.slice(eqIndex + 1).trim();
    try {
      headers[key] = decodeURIComponent(rawValue);
    } catch {
      headers[key] = rawValue;
    }
  }
  return headers;
}

function safeUrl(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  try {
    new URL(value);
    return value;
  } catch {
    return fallback;
  }
}

/**
 * Determine whether an incoming HTTP request URL is an internal health probe
 * or metrics scrape that should be excluded from HTTP auto-instrumentation.
 *
 * Ignored paths (query strings and trailing slashes are stripped before matching):
 * - `/health` and `/health/*` (e.g. `/health/ready`, `/health/live`)
 * - `/metrics` (e.g. Prometheus scrapes like `/metrics?format=prometheus`)
 * - `/grpc.health.v1.Health/*` (gRPC health check HTTP/2 paths)
 *
 * Intentionally NOT ignored:
 * - `/health/deployment` — operator deployment-parity checklist endpoint that
 *   runs live dependency checks and should remain traced for diagnostics.
 * - Lookalike paths such as `/healthz-not` or `/metrics-extra`.
 */
export function isProbeRequest(url: string | undefined): boolean {
  if (!url) return false;

  const queryIdx = url.indexOf('?');
  const hashIdx = url.indexOf('#');
  let end = url.length;
  if (queryIdx !== -1 && queryIdx < end) end = queryIdx;
  if (hashIdx !== -1 && hashIdx < end) end = hashIdx;

  const rawPath = url.slice(0, end);
  const pathname = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath;

  if (pathname === '/health/deployment') return false;
  if (pathname === '/health' || pathname.startsWith('/health/')) return true;
  if (pathname === '/metrics') return true;
  if (pathname.startsWith('/grpc.health.v1.Health/')) return true;

  return false;
}

import { addShutdownHook } from '../shutdown.js';
import { getTracer, initializeTracer } from './hooks.js';

// ── SDK singleton ─────────────────────────────────────────────────────────────

let sdk: NodeSDK | null = null;

/**
 * Dependency-free access to the tracing-related environment variables.
 *
 * Reads straight from `process.env` so that the preload module
 * (`src/instrumentation.ts`) never pulls in `src/config/env.ts` (which
 * validates every secret) or the logger.
 */
function getTracingEnv(): Record<string, string | undefined> {
  return process.env;
}

/**
 * Start the OpenTelemetry SDK.
 *
 * Idempotent — calling it more than once is a no-op.
 * Returns true if the SDK was started, false if disabled or already running.
 */
export function startTracing(): boolean {
  const env = getTracingEnv();
  if (env.OTEL_SDK_DISABLED === 'true') return false;
  if (sdk !== null) return false;

  try {
    const endpoint = safeUrl(
      env.OTEL_EXPORTER_OTLP_ENDPOINT,
      'http://localhost:4318',
    );

    const exporter = new OTLPTraceExporter({
      url: `${endpoint}/v1/traces`,
      headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    });

    sdk = new NodeSDK({
      resource: resourceFromAttributes({
        [ATTR_SERVICE_NAME]: env.OTEL_SERVICE_NAME ?? 'fluxora-backend',
        [ATTR_SERVICE_VERSION]: env.npm_package_version ?? '0.0.0',
      }),
      traceExporter: exporter,
      instrumentations: [
        // Propagates W3C traceparent on inbound HTTP and outbound fetch/http calls.
        new HttpInstrumentation({
          // Suppress internal health-check and metrics-scrape noise.
          ignoreIncomingRequestHook: (req) => isProbeRequest(req.url),
        }),
        // Auto-instruments Express route handlers and middleware.
        new ExpressInstrumentation(),
        // Auto-instruments pg Pool.query / Client.query.
        new PgInstrumentation({ enhancedDatabaseReporting: false }),
        // Auto-instruments ioredis commands.
        new IORedisInstrumentation(),
      ],
    });

    sdk.start();

    // Wire sampling strategy into the custom Tracer so head/tail decisions
    // are applied to spans created via traceSpan() and the hooks-based tracer.
    const sampling = getSamplingConfig();
    initializeTracer({ enabled: true, sampling });

    // Register shutdown hook to flush all pending spans and stop SDK on exit
    addShutdownHook(async () => {
      await stopTracing();
    }, { phase: 'telemetry', name: 'opentelemetry-flush', timeoutMs: 10_000 });

    return true;
  } catch (err) {
    // SDK startup must never crash the application.
    console.error(
      JSON.stringify({
        level: 'error',
        message: 'OpenTelemetry SDK failed to start',
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    sdk = null;
    return false;
  }
}

/**
 * Register the tracing flush hook with the application shutdown registry.
 *
 * Kept out of {@link startTracing} so the preload module does not
 * transitively import `src/shutdown.ts` → logger → config. Call this from
 * `src/index.ts` after the application has started.
 */
export async function registerTracingShutdownHook(): Promise<void> {
  const { addShutdownHook } = await import('../shutdown.js');
  addShutdownHook(async () => {
    await stopTracing();
  });
}

/**
 * Flush pending spans and shut down the SDK.
 * Call during graceful shutdown before process.exit().
 */
export async function stopTracing(): Promise<void> {
  try {
    const tracer = getTracer();
    await tracer.flush();
  } catch {
    // ignore tracer flush errors
  }

  if (!sdk) return;
  try {
    await sdk.shutdown();
  } catch {
    // Shutdown errors are non-fatal.
  } finally {
    sdk = null;
  }
}

/** Exposed for tests only — do not call in production code. */
export function _getSdk(): NodeSDK | null {
  return sdk;
}

// ── Sampling configuration helpers ────────────────────────────────────────────

import type { SamplingConfig } from './hooks.js';

/**
 * Parse and return the current sampling configuration from environment variables.
 *
 * Environment variables:
 * - `TRACING_SAMPLING_STRATEGY` — `'head'` (default), `'tail'`, `'always'`, `'never'`
 * - `TRACING_HEAD_SAMPLE_RATE`  — float 0–1 (defaults to `TRACING_SAMPLE_RATE`)
 * - `TRACING_TAIL_KEEP_ERRORS`  — boolean (default `true`)
 * - `TRACING_PER_ROUTE_OVERRIDES` — JSON string mapping route path → sample rate
 *                                    e.g. `{"/health":0,"/api/streams":1}`
 *
 * @returns A fully-typed {@link SamplingConfig} representing the current config.
 */
export function getSamplingConfig(): SamplingConfig {
  const env = getTracingEnv();
  const strategy = (env.TRACING_SAMPLING_STRATEGY ?? 'head') as string;

  // Shared helpers
  const parseRate = (raw: string | undefined, fallback: number): number => {
    if (!raw || raw.trim() === '') return fallback;
    const n = Number.parseFloat(raw);
    return Number.isFinite(n) && !Number.isNaN(n) && n >= 0 && n <= 1 ? n : fallback;
  };

  const parseBool = (raw: string | undefined, fallback: boolean): boolean => {
    if (!raw) return fallback;
    const v = raw.trim().toLowerCase();
    if (v === 'true' || v === '1') return true;
    if (v === 'false' || v === '0') return false;
    return fallback;
  };

  const globalRate = parseRate(env.TRACING_SAMPLE_RATE, 1);

  if (strategy === 'always') return { strategy: 'always' };
  if (strategy === 'never') return { strategy: 'never' };

  if (strategy === 'tail') {
    return {
      strategy: 'tail',
      sampleRate: parseRate(env.TRACING_HEAD_SAMPLE_RATE, globalRate),
      keepErrorSpans: parseBool(env.TRACING_TAIL_KEEP_ERRORS, true),
    };
  }

  // Default: head-based sampling
  const headRate = parseRate(env.TRACING_HEAD_SAMPLE_RATE, globalRate);

  const parseOverrides = (raw: string | undefined, name: string): Record<string, number> | undefined => {
    if (!raw || raw.trim().length === 0) return undefined;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const validated: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === 'number' && Number.isFinite(v) && !Number.isNaN(v) && v >= 0 && v <= 1) {
            validated[k] = v;
          }
        }
        if (Object.keys(validated).length > 0) {
          return validated;
        }
      }
    } catch {
      process.stderr.write(
        `[tracing] ${name} is not valid JSON — overrides disabled\n`,
      );
    }
    return undefined;
  };

  const perRouteOverrides = parseOverrides(env.TRACING_PER_ROUTE_OVERRIDES, 'TRACING_PER_ROUTE_OVERRIDES');
  const perTenantOverrides = parseOverrides(env.TRACING_PER_TENANT_OVERRIDES, 'TRACING_PER_TENANT_OVERRIDES');

  const config: SamplingConfig = {
    strategy: 'head',
    sampleRate: headRate,
    ...(perRouteOverrides !== undefined ? { perRouteOverrides } : {}),
    ...(perTenantOverrides !== undefined ? { perTenantOverrides } : {}),
  };
  return config;
}

// ── Batch Span Exporter configuration ─────────────────────────────────────────

export interface OTelBatchConfig {
  maxExportBatchSize: number;
  scheduledDelayMillis: number;
  maxQueueSize: number;
}

/**
 * Parse OpenTelemetry BatchSpanProcessor configuration from environment variables.
 *
 * Environment variables:
 * - `OTEL_BSP_MAX_EXPORT_BATCH_SIZE` or `TRACING_BATCH_MAX_SIZE` (default: 512)
 * - `OTEL_BSP_SCHEDULED_DELAY_MILLIS` or `TRACING_BATCH_TIMEOUT_MS` (default: 5000)
 * - `OTEL_BSP_MAX_QUEUE_SIZE` or `TRACING_BATCH_QUEUE_SIZE` (default: 2048)
 */
export function getOTelBatchConfig(): OTelBatchConfig {
  const parseNum = (val: string | undefined, fallback: number, min = 1): number => {
    if (!val || val.trim() === '') return fallback;
    const n = parseInt(val, 10);
    return Number.isFinite(n) && n >= min ? n : fallback;
  };

  const env = getTracingEnv();
  return {
    maxExportBatchSize: parseNum(
      env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE ?? env.TRACING_BATCH_MAX_SIZE,
      512,
    ),
    scheduledDelayMillis: parseNum(
      env.OTEL_BSP_SCHEDULED_DELAY_MILLIS ?? env.TRACING_BATCH_TIMEOUT_MS,
      5000,
    ),
    maxQueueSize: parseNum(
      env.OTEL_BSP_MAX_QUEUE_SIZE ?? env.TRACING_BATCH_QUEUE_SIZE,
      2048,
    ),
  };
}
