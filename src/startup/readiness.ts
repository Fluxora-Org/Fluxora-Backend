/**
 * Startup readiness state manager.
 *
 * Tracks the completion of startup phases and provides both query and event-driven
 * interfaces for dependency readiness. The HTTP server accepts traffic only after
 * all dependencies report ready.
 *
 * ## Phases
 *
 * Startup progresses through ordered phases:
 *
 * 1. **INITIALIZING** — Service starting, dependencies not yet probed.
 * 2. **DEPENDENCIES_READY** — Startup probes (database, Redis, Stellar RPC) complete.
 * 3. **POOL_READY** — Database connection pool fully initialized and warm.
 * 4. **REDIS_READY** — Redis clients initialized (or marked degraded).
 * 5. **INDEXER_READY** — Indexer state loaded and background jobs started.
 * 6. **READY** — All dependencies ready; service accepts traffic.
 * 7. **SHUTTING_DOWN** — Graceful shutdown initiated; no new requests accepted.
 *
 * A dependency phase can also be recorded as degraded with a reason (for
 * example a failed soft Redis probe or a failed replay-resume). Degraded state
 * is retained alongside the current phase and reported in readiness snapshots.
 * Soft degradations (Redis / Stellar RPC) do not block the service from
 * reaching READY; hard failures (database pool) prevent READY.
 *
 * ## Readiness Query
 *
 * - `isReady()` — Returns true only when the service reaches the READY phase.
 * - `getPhase()` — Returns the current startup phase (for diagnostics).
 * - `getReadinessSnapshot()` — Returns phase, ready, degraded flag and reasons.
 * - `onReadyChanged` event — Emits when the service transitions to/from ready state.
 *
 * ## Integration
 *
 * The readiness middleware (`readinessGuardMiddleware`) uses `isReady()` to reject
 * requests during startup with 503 Service Unavailable. Transition to READY is
 * driven by `markReady()` called once all dependencies finish initialization.
 *
 * ## Testing
 *
 * `_resetReadinessState()` clears all state for test isolation.
 * `_setPhase()` allows tests to simulate arbitrary phase transitions.
 */

import { EventEmitter } from 'events';
import { logger } from '../lib/logger.js';
import type { HealthChecker } from '../config/health.js';

export type StartupPhase =
  | 'INITIALIZING'
  | 'DEPENDENCIES_READY'
  | 'POOL_READY'
  | 'REDIS_READY'
  | 'INDEXER_READY'
  | 'READY'
  | 'SHUTTING_DOWN';

export interface ReadinessSnapshot {
  phase: StartupPhase;
  ready: boolean;
  degraded: boolean;
  degradedReasons: Record<string, string>;
  transitionedAtMs: number;
}

export interface DegradedDependencyCheckerOptions {
  timeoutMs?: number;
  /** False for soft dependencies (Redis / Stellar RPC) that must not block readiness. */
  blocking?: boolean;
}

interface ReadinessState extends ReadinessSnapshot {}

class ReadinessManager extends EventEmitter {
  private state: ReadinessState = {
    phase: 'INITIALIZING',
    ready: false,
    degraded: false,
    degradedReasons: {},
    transitionedAtMs: Date.now(),
  };

  /**
   * Query whether the service is ready to accept traffic.
   * Returns true only after the service transitions to the READY phase.
   */
  isReady(): boolean {
    return this.state.ready;
  }

  /**
   * Get the current startup phase (for diagnostics and logging).
   */
  getPhase(): StartupPhase {
    return this.state.phase;
  }

  /**
   * Get the elapsed time (in ms) since the last phase transition.
   */
  getPhaseElapsedMs(): number {
    return Date.now() - this.state.transitionedAtMs;
  }

  /**
   * Return an immutable snapshot of the full readiness state.
   */
  getReadinessSnapshot(): ReadinessSnapshot {
    return {
      phase: this.state.phase,
      ready: this.state.ready,
      degraded: this.state.degraded,
      degradedReasons: { ...this.state.degradedReasons },
      transitionedAtMs: this.state.transitionedAtMs,
    };
  }

  /**
   * Whether any dependency phase is currently degraded.
   */
  isDegraded(): boolean {
    return this.state.degraded;
  }

  /**
   * Record a dependency phase as degraded with an operator-visible reason.
   * This does not mark the phase ready and, for soft dependencies, does not
   * prevent the service from eventually reaching READY.
   */
  markDependencyDegraded(name: string, reason: string): void {
    const trimmed = reason.trim() || `${name} degraded`;
    this.state.degradedReasons = {
      ...this.state.degradedReasons,
      [name]: trimmed,
    };
    this.state.degraded = true;
    logger.warn('startup:dependency_degraded', undefined, {
      dependency: name,
      reason: trimmed,
      phase: this.state.phase,
    });
  }

  /**
   * Clear a previously recorded degradation for a dependency.
   */
  clearDependencyDegraded(name: string): void {
    if (!(name in this.state.degradedReasons)) return;
    const next = { ...this.state.degradedReasons };
    delete next[name];
    this.state.degradedReasons = next;
    this.state.degraded = Object.keys(next).length > 0;
  }

  /**
   * Mark startup dependencies as ready.
   * Transitions from INITIALIZING to DEPENDENCIES_READY.
   */
  markDependenciesReady(): void {
    this.setPhase('DEPENDENCIES_READY');
  }

  /**
   * Mark the database pool as fully initialized.
   * Transitions from DEPENDENCIES_READY to POOL_READY.
   */
  markPoolReady(): void {
    if (this.state.phase !== 'DEPENDENCIES_READY') {
      logger.warn('Unexpected phase transition to POOL_READY from non-DEPENDENCIES_READY state', undefined, {
        currentPhase: this.state.phase,
      });
    }
    this.clearDependencyDegraded('pool');
    this.setPhase('POOL_READY');
  }

  /**
   * Mark the database pool phase degraded. The pool is a hard dependency, so
   * the service must not transition to READY while this reason is present.
   */
  markPoolDegraded(reason: string): void {
    this.markDependencyDegraded('pool', reason);
  }

  /**
   * Mark Redis clients as initialized (or degraded).
   * Transitions from POOL_READY to REDIS_READY.
   */
  markRedisReady(): void {
    if (this.state.phase !== 'POOL_READY') {
      logger.warn('Unexpected phase transition to REDIS_READY from non-POOL_READY state', undefined, {
        currentPhase: this.state.phase,
      });
    }
    this.clearDependencyDegraded('redis');
    this.setPhase('REDIS_READY');
  }

  /**
   * Mark Redis degraded. Redis is a soft dependency, so the reason is retained
   * for readiness reporting but does not block the service from reaching READY.
   */
  markRedisDegraded(reason: string): void {
    this.markDependencyDegraded('redis', reason);
  }

  /**
   * Mark the indexer state as loaded and background jobs started.
   * Transitions from REDIS_READY to INDEXER_READY.
   */
  markIndexerReady(): void {
    if (this.state.phase !== 'REDIS_READY') {
      logger.warn('Unexpected phase transition to INDEXER_READY from non-REDIS_READY state', undefined, {
        currentPhase: this.state.phase,
      });
    }
    this.clearDependencyDegraded('indexer');
    this.setPhase('INDEXER_READY');
  }

  /**
   * Mark the indexer phase degraded with the underlying error. The reason is
   * surfaced by `/health/ready` instead of pretending the indexer is ready.
   */
  markIndexerDegraded(reason: string): void {
    this.markDependencyDegraded('indexer', reason);
  }

  /**
   * Mark all dependencies ready and the service ready to accept traffic.
   * Transitions from INDEXER_READY to READY.
   * Emits 'readyChanged' event.
   */
  markReady(): void {
    if (this.state.phase !== 'INDEXER_READY') {
      logger.warn('Unexpected phase transition to READY from non-INDEXER_READY state', undefined, {
        currentPhase: this.state.phase,
      });
    }
    this.setPhase('READY');
  }

  /**
   * Mark the service as shutting down.
   * Stops accepting new requests (readiness returns false).
   * Transitions to SHUTTING_DOWN.
   * Emits 'readyChanged' event.
   */
  markShuttingDown(): void {
    this.setPhase('SHUTTING_DOWN');
  }

  /**
   * Register a listener for readiness state changes.
   * Called when the service transitions to/from a ready state.
   *
   * @param listener Callback receiving { ready: boolean, phase: StartupPhase }
   */
  onReadyChanged(listener: (event: { ready: boolean; phase: StartupPhase }) => void): void {
    this.on('readyChanged', listener);
  }

  /**
   * Remove a readiness listener.
   */
  offReadyChanged(listener: (event: { ready: boolean; phase: StartupPhase }) => void): void {
    this.off('readyChanged', listener);
  }

  /**
   * Set the phase and update readiness state accordingly.
   * @internal
   */
  private setPhase(phase: StartupPhase): void {
    const prevPhase = this.state.phase;
    const prevReady = this.state.ready;

    this.state.phase = phase;
    this.state.ready = phase === 'READY';
    this.state.transitionedAtMs = Date.now();

    if (prevPhase !== phase) {
      logger.info('startup:phase_transition', undefined, {
        from: prevPhase,
        to: phase,
        ready: this.state.ready,
      });
    }

    // Emit only when readiness changes (not on every phase transition)
    if (prevReady !== this.state.ready) {
      this.emit('readyChanged', { ready: this.state.ready, phase });
    }
  }

  /**
   * For testing: reset all state to initial conditions.
   * @internal
   */
  _reset(): void {
    this.state = {
      phase: 'INITIALIZING',
      ready: false,
      degraded: false,
      degradedReasons: {},
      transitionedAtMs: Date.now(),
    };
    this.removeAllListeners();
  }

  /**
   * For testing: force a phase transition without validation.
   * @internal
   */
  _setPhase(phase: StartupPhase): void {
    this.setPhase(phase);
  }
}

/**
 * Global singleton instance for startup readiness management.
 */
const readinessManager = new ReadinessManager();

export function isReady(): boolean {
  return readinessManager.isReady();
}

export function getPhase(): StartupPhase {
  return readinessManager.getPhase();
}

export function getPhaseElapsedMs(): number {
  return readinessManager.getPhaseElapsedMs();
}

export function getReadinessSnapshot(): ReadinessSnapshot {
  return readinessManager.getReadinessSnapshot();
}

export const getReadinessState = getReadinessSnapshot;

export function isDegraded(): boolean {
  return readinessManager.isDegraded();
}

export function getDegradedReasons(): Record<string, string> {
  return { ...readinessManager.getReadinessSnapshot().degradedReasons };
}

export function getDegradedReason(name: string): string | undefined {
  return readinessManager.getReadinessSnapshot().degradedReasons[name];
}

export function markDependenciesReady(): void {
  readinessManager.markDependenciesReady();
}

export function markDependencyDegraded(name: string, reason: string): void {
  readinessManager.markDependencyDegraded(name, reason);
}

export function clearDependencyDegraded(name: string): void {
  readinessManager.clearDependencyDegraded(name);
}

export function markPoolReady(): void {
  readinessManager.markPoolReady();
}

export function markPoolDegraded(reason: string): void {
  readinessManager.markPoolDegraded(reason);
}

export function markRedisReady(): void {
  readinessManager.markRedisReady();
}

export function markRedisDegraded(reason: string): void {
  readinessManager.markRedisDegraded(reason);
}

export function markIndexerReady(): void {
  readinessManager.markIndexerReady();
}

export function markIndexerDegraded(reason: string): void {
  readinessManager.markIndexerDegraded(reason);
}

/**
 * Build a health checker that reports `degraded` while the named startup phase
 * has a recorded degradation reason. Used by `/health/ready` (and gRPC health)
 * so startup failures remain visible without changing the route response shape.
 */
export function createDegradedDependencyChecker(
  name: string,
  options: DegradedDependencyCheckerOptions = {},
): HealthChecker {
  return {
    name,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    async check() {
      const reason = readinessManager.getReadinessSnapshot().degradedReasons[name];
      if (reason === undefined) {
        return { latency: 0 };
      }
      return {
        latency: 0,
        degraded: true,
        ...(options.blocking !== undefined ? { blocking: options.blocking } : {}),
      };
    },
  };
}

export function markReady(): void {
  readinessManager.markReady();
}

export function markShuttingDown(): void {
  readinessManager.markShuttingDown();
}

export function onReadyChanged(listener: (event: { ready: boolean; phase: StartupPhase }) => void): void {
  readinessManager.onReadyChanged(listener);
}

export function offReadyChanged(listener: (event: { ready: boolean; phase: StartupPhase }) => void): void {
  readinessManager.offReadyChanged(listener);
}

/**
 * For testing: reset readiness state.
 * @internal
 */
export function _resetReadinessState(): void {
  readinessManager._reset();
}

/**
 * For testing: force a phase transition.
 * @internal
 */
export function _setPhase(phase: StartupPhase): void {
  readinessManager._setPhase(phase);
}

export default readinessManager;
