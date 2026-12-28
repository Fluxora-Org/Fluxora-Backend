import { getRuntimeEnv } from './config/runtime-env.js';
import http from 'node:http';
import { logger } from './lib/logger.js';
import { markShuttingDown } from './startup/readiness.js';

let shuttingDown = false;
const hooks: ShutdownHook[] = [];
let processShutdownHooksRegistered = false;

export const SHUTDOWN_PHASES = ['intake', 'workers', 'leases', 'stores', 'telemetry'] as const;
export type ShutdownPhase = (typeof SHUTDOWN_PHASES)[number];

export interface ShutdownHookOptions {
  phase?: ShutdownPhase;
  name?: string;
  timeoutMs?: number;
}

interface ShutdownHook extends Required<ShutdownHookOptions> {
  fn: () => Promise<void> | void;
}

const DEFAULT_HOOK_TIMEOUT_MS = 5_000;

export interface DrainableService {
  stop(): Promise<void> | void;
}

/**
 * Returns true if a graceful shutdown is currently in progress.
 */
export function isShuttingDown(): boolean {
  return shuttingDown || getRuntimeEnv()['FLUXORA_SHUTDOWN'] === 'true' || (globalThis as Record<string, unknown>)['__FLUXORA_SHUTDOWN__'] === true;
}

/**
 * Register a teardown hook. Phases run in order; hooks within each phase run
 * concurrently and are individually bounded by their timeout.
 */
export function addShutdownHook(
  fn: () => Promise<void> | void,
  options: ShutdownHookOptions = {},
): void {
  hooks.push({
    fn,
    phase: options.phase ?? 'workers',
    name: options.name ?? `shutdown-hook-${hooks.length}`,
    timeoutMs: options.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
  });
}

/**
 * Register a service that must stop accepting new work and drain in-flight
 * operations during graceful shutdown.
 */
export function addDrainableShutdownHook(
  service: DrainableService,
  options: ShutdownHookOptions = {},
): void {
  addShutdownHook(() => service.stop(), options);
}

/**
 * Register process-wide hooks once, even if startup code invokes this more
 * than once (for example, while constructing multiple app instances).
 */
export function registerProcessShutdownHooks(register: () => void): void {
  if (processShutdownHooksRegistered) return;
  register();
  processShutdownHooksRegistered = true;
}

/**
 * For testing only – resets module-level state between test runs.
 * @internal
 */
export function _resetShutdownState(): void {
  shuttingDown = false;
  delete getRuntimeEnv()['FLUXORA_SHUTDOWN'];
  delete (globalThis as Record<string, unknown>)['__FLUXORA_SHUTDOWN__'];
  hooks.length = 0;
  processShutdownHooksRegistered = false;
}

/**
 * Initiate a graceful shutdown:
 *  1. Mark the service as shutting down (health → 503).
 *  2. Stop accepting new connections.
 *  3. Close idle keep-alive connections immediately.
 *  4. Drain intake resources while in-flight requests continue to finish.
 *  5. Run worker, lease, store, and telemetry hooks after HTTP drain.
 *  6. If HTTP drain exceeds the timeout, force-close connections.
 *
 * @param server   The http.Server returned by server.listen().
 * @param signal   The OS signal that triggered shutdown (for logging).
 * @param timeout  Milliseconds to wait before forcing exit (default 30 s).
 */
export function gracefulShutdown(
  server: http.Server,
  signal: string,
  timeout = 30_000,
): Promise<void> {
  if (shuttingDown) {
    logger.warn('Shutdown already in progress, ignoring duplicate signal', undefined, { signal });
    return Promise.resolve();
  }

  shuttingDown = true;
  // Broadcast shutdown to any code (e.g. SSE subscribers) that observes
  // the process environment or global flag via isShuttingDown().
  getRuntimeEnv()['FLUXORA_SHUTDOWN'] = 'true';
  (globalThis as Record<string, unknown>)['__FLUXORA_SHUTDOWN__'] = true;
  // Mark service as shutting down in readiness state (rejects new requests).
  markShuttingDown();
  logger.warn('Shutdown signal received, draining HTTP connections', undefined, { signal, timeoutMs: timeout });

  return new Promise<void>((resolve) => {
    let completionStarted = false;
    let forced = false;
    let intakePromise: Promise<number> = Promise.resolve(0);

    const finish = (force: boolean) => {
      if (force && !forced) {
        forced = true;
        logger.error('Shutdown timeout exceeded, forcing connection close', undefined, { timeoutMs: timeout });
        server.closeAllConnections();
      }
      if (completionStarted) return;
      completionStarted = true;

      void (async () => {
        let timedOutHooks = await intakePromise;
        for (const phase of SHUTDOWN_PHASES.slice(1)) {
          timedOutHooks += await runShutdownPhase(phase);
        }

        logger.info('Graceful shutdown complete', undefined, { timedOutHooks });
        resolve();
      })();
    };

    const forceTimer = setTimeout(() => void finish(true), timeout);
    // Prevent the timer from keeping the event loop alive artificially.
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    // Stop accepting new TCP connections.
    server.close(() => {
      clearTimeout(forceTimer);
      void finish(false);
    });

    // Immediately reclaim idle keep-alive connections so server.close()
    // only waits for connections that are actively serving a request.
    server.closeIdleConnections();
    // Drain long-lived intake connections as soon as the server stops
    // accepting new requests; waiting for server.close's callback would
    // otherwise deadlock on SSE/WebSocket connections.
    intakePromise = runShutdownPhase('intake');
  });
}

async function runShutdownPhase(phase: ShutdownPhase): Promise<number> {
  const phaseHooks = hooks
    .map((hook, index) => ({ hook, index }))
    .filter(({ hook }) => hook.phase === phase);
  const results = await Promise.all(
    phaseHooks.map(({ hook, index }) => runShutdownHook(hook, index)),
  );
  return results.filter(Boolean).length;
}

async function runShutdownHook(hook: ShutdownHook, hookIndex: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      Promise.resolve().then(() => hook.fn()),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error('Shutdown hook timed out'));
        }, hook.timeoutMs);
      }),
    ]);
  } catch (err) {
    logger.error(
      timedOut ? 'Shutdown hook timed out' : 'Shutdown hook threw an error',
      undefined,
      {
        hookName: hook.name,
        phase: hook.phase,
        timeoutMs: hook.timeoutMs,
        hookIndex,
        hookCount: hooks.length,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return timedOut;
  } finally {
    if (timer) clearTimeout(timer);
  }
  return false;
}
