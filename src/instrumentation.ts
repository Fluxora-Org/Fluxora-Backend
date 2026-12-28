/**
 * OpenTelemetry preload module.
 *
 * This module MUST be loaded before any application module (express, pg,
 * ioredis, ...) so that auto-instrumentation patches are applied before those
 * libraries are required and cached.
 *
 * It intentionally avoids importing `src/config/env.ts`, `src/shutdown.ts` or
 * `src/lib/logger.ts`: the full config schema validates every secret and would
 * pull in the logger chain. Only the OTEL_* / TRACING_* variables needed to
 * start the SDK are read directly from `process.env`.
 */

export interface OtelEnv {
  sdkDisabled: boolean;
  serviceName?: string;
  otlpEndpoint?: string;
  otlpHeaders?: string;
  bspMaxQueueSize?: string;
  bspMaxExportBatchSize?: string;
  bspScheduledDelayMillis?: string;
  bspExportTimeoutMillis?: string;
  tracingSampleRate?: string;
  tracingEnabled?: string;
}

function readEnv(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isTruthy(value: string | undefined): boolean {
  if (value === undefined) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

/**
 * Reads the OpenTelemetry / tracing environment variables directly from
 * `process.env`, without loading the application config schema.
 */
export function getOtelEnv(): OtelEnv {
  return {
    sdkDisabled: isTruthy(readEnv('OTEL_SDK_DISABLED')),
    serviceName: readEnv('OTEL_SERVICE_NAME'),
    otlpEndpoint: readEnv('OTEL_EXPORTER_OTLP_ENDPOINT'),
    otlpHeaders: readEnv('OTEL_EXPORTER_OTLP_HEADERS'),
    bspMaxQueueSize: readEnv('OTEL_BSP_MAX_QUEUE_SIZE'),
    bspMaxExportBatchSize: readEnv('OTEL_BSP_MAX_EXPORT_BATCH_SIZE'),
    bspScheduledDelayMillis: readEnv('OTEL_BSP_SCHEDULE_DELAY'),
    bspExportTimeoutMillis: readEnv('OTEL_BSP_EXPORT_TIMEOUT'),
    tracingSampleRate: readEnv('TRACING_SAMPLE_RATE'),
    tracingEnabled: readEnv('TRACING_ENABLED'),
  };
}

/**
 * Applies the OTEL_* environment values to `process.env` so that
 * `src/tracing/index.ts` (which reads the same variables) observes them.
 * Values already present in `process.env` are left untouched.
 */
function applyOtelEnv(env: OtelEnv): void {
  const setIfMissing = (name: string, value: string | undefined): void => {
    if (value !== undefined && readEnv(name) === undefined) {
      process.env[name] = value;
    }
  };

  setIfMissing('OTEL_SERVICE_NAME', env.serviceName);
  setIfMissing('OTEL_EXPORTER_OTLP_ENDPOINT', env.otlpEndpoint);
  setIfMissing('OTEL_EXPORTER_OTLP_HEADERS', env.otlpHeaders);
  setIfMissing('OTEL_BSP_MAX_QUEUE_SIZE', env.bspMaxQueueSize);
  setIfMissing('OTEL_BSP_MAX_EXPORT_BATCH_SIZE', env.bspMaxExportBatchSize);
  setIfMissing('OTEL_BSP_SCHEDULE_DELAY', env.bspScheduledDelayMillis);
  setIfMissing('OTEL_BSP_EXPORT_TIMEOUT', env.bspExportTimeoutMillis);
  setIfMissing('TRACING_SAMPLE_RATE', env.tracingSampleRate);
  setIfMissing('TRACING_ENABLED', env.tracingEnabled);
}

const otelEnv = getOtelEnv();

if (!otelEnv.sdkDisabled) {
  applyOtelEnv(otelEnv);

  // Imported lazily so that a disabled SDK does not pull in the tracing stack
  // at all. `startTracing()` is invoked synchronously at module load so the
  // instrumentation hooks are registered before express/pg/ioredis load.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { startTracing } = require('./tracing/index.js') as {
    startTracing: () => void;
  };
  startTracing();
}