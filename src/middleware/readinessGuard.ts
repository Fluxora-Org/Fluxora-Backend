/**
 * Readiness guard middleware.
 *
 * Rejects all incoming requests with 503 Service Unavailable until the service
 * completes startup and reaches the READY phase. This prevents clients from
 * hitting incomplete dependency initialization, connection pool exhaustion,
 * or other transient startup failures.
 *
 * ## Behavior
 *
 * - During startup (INITIALIZING through INDEXER_READY phases): returns 503.
 * - During READY phase: passes request through to subsequent handlers.
 * - During SHUTTING_DOWN: returns 503 (rejects new work during graceful shutdown).
 *
 * ## Response Format
 *
 * 503 responses use the canonical ErrorEnvelope. The diagnostic status,
 * current phase, and timestamp are retained in `error.details`; unlike the
 * `/health*` probe endpoints, this application-wide guard is not probe-specific.
 *
 * ## Placement
 *
 * Must be mounted at the application root (before all route handlers) so it
 * intercepts every incoming request early:
 *
 *   ```typescript
 *   app.use(readinessGuardMiddleware());
 *   app.use(otherMiddleware);
 *   app.use(routes);
 *   ```
 */

import type { Request, Response, NextFunction } from 'express';
import { isReady, getPhase } from '../startup/readiness.js';
import { errorResponse } from '../utils/response.js';

/**
 * Create a readiness guard middleware that rejects requests during startup.
 *
 * @returns Express middleware function
 */
export function readinessGuardMiddleware() {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (isReady()) {
      // Service is ready; allow the request to proceed.
      next();
      return;
    }

    // Service is not ready; reject with 503.
    const phase = getPhase();
    const message =
      phase === 'SHUTTING_DOWN'
        ? 'Service is shutting down'
        : `Service is starting up (phase: ${phase})`;

    res.status(503).json(
      errorResponse(
        'SERVICE_UNAVAILABLE',
        message,
        { status: 'unavailable', phase, timestamp: new Date().toISOString() },
        req.correlationId
      )
    );
  };
}
