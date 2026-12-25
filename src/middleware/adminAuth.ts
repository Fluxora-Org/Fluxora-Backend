import { getRuntimeEnv } from '../config/runtime-env.js';
import type { Request, Response, NextFunction } from 'express';
import { authApiKeyLookupDurationSeconds } from '../metrics/businessMetrics.js';
import { verifyToken } from '../lib/auth.js';
import { warn } from '../lib/logger.js';
import { recordAuditEvent } from '../lib/auditLog.js';
import { constantTimeEquals } from '../lib/constantTime.js';
import { errorResponse } from '../utils/response.js';
import { ApiErrorCode } from '../errors.js';
import { tokenSchema } from './auth.js';
import { isRevoked } from '../redis/jwtRevocationStore.js';

/**
 * Maximum allowed length for the `Authorization` header value, in bytes.
 *
 * This limit exists to prevent denial-of-service (DoS) attacks where an
 * attacker submits an extremely large header to consume server resources
 * during string parsing and timing-safe comparison. The check MUST
 * execute BEFORE any of:
 *   - split()
 *   - substring()
 *   - replace()
 *   - regex parsing
 *   - Buffer allocation (which triggers timingSafeEqual)
 *
 * By rejecting oversized headers early, the service avoids unnecessary
 * computation on obviously malformed requests. Credential comparison uses
 * fixed-size SHA-256 digests so different secret lengths do not short-circuit.
 */
const MAX_AUTHORIZATION_HEADER_LENGTH = 8192;

/**
 * Middleware that gates admin routes behind a Bearer token.
 *
 * The token is compared against the `ADMIN_API_KEY` environment variable.
 * When the variable is unset the service refuses all admin requests —
 * fail-closed rather than fail-open.
 *
 * The check is recorded in `fluxora_auth_apikey_lookup_duration_seconds`
 * with an `outcome` label only — no token material is ever included.
 * "Unconfigured" outcomes are recorded as `failure` so a missing env-var
 * is visible in the same panel as a credential mismatch.
 */
export async function requireAdminAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const endTimer = authApiKeyLookupDurationSeconds.startTimer();

  const recordOutcome = (outcome: 'success' | 'failure') => {
    endTimer({ outcome });
  };

  const adminKey = getRuntimeEnv().ADMIN_API_KEY;

  if (!adminKey) {
    recordOutcome('failure');
    recordAuditEvent('ADMIN_AUTH_REFUSED', 'auth', 'admin', req.correlationId ?? req.id, {
      reason: 'unconfigured',
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
    });
    warn('Admin authorization refused — ADMIN_API_KEY is not configured', {
      correlationId: req.correlationId ?? req.id,
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
    });
    res.status(503).json(errorResponse(ApiErrorCode.CONFIGURATION_ERROR, 'Admin API is not configured. Set ADMIN_API_KEY to enable admin access.', undefined, req.correlationId ?? req.id));
    return;
  }

  const header = req.headers.authorization;
  if (!header) {
    recordOutcome('failure');
    recordAuditEvent('ADMIN_AUTH_REFUSED', 'auth', 'admin', req.correlationId ?? req.id, {
      reason: 'missing_header',
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
    });
    warn('Admin authorization refused — missing Authorization header', {
      correlationId: req.correlationId ?? req.id,
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
    });
    res.status(401).json(errorResponse(ApiErrorCode.UNAUTHORIZED, 'Missing Authorization header.', undefined, req.correlationId ?? req.id));
    return;
  }

  if (header.length > MAX_AUTHORIZATION_HEADER_LENGTH) {
    recordOutcome('failure');
    recordAuditEvent('ADMIN_AUTH_REFUSED', 'auth', 'admin', req.correlationId ?? req.id, {
      reason: 'oversized_header',
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
      headerLength: header.length,
    });
    warn('Admin authorization refused — Authorization header too large', {
      correlationId: req.correlationId ?? req.id,
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
      headerLength: header.length,
    });
    res.status(401).json(errorResponse(ApiErrorCode.UNAUTHORIZED, 'Authorization header too large.', undefined, req.correlationId ?? req.id));
    return;
  }

  const parts = header.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    recordOutcome('failure');
    recordAuditEvent('ADMIN_AUTH_REFUSED', 'auth', 'admin', req.correlationId ?? req.id, {
      reason: 'invalid_scheme',
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
    });
    warn('Admin authorization refused — invalid Authorization header scheme', {
      correlationId: req.correlationId ?? req.id,
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
    });
    res.status(401).json(errorResponse(ApiErrorCode.UNAUTHORIZED, 'Authorization header must use Bearer scheme.', undefined, req.correlationId ?? req.id));
    return;
  }

  const token = parts[1];
  if (!token) {
    recordOutcome('failure');
    recordAuditEvent('ADMIN_AUTH_REFUSED', 'auth', 'admin', req.correlationId ?? req.id, {
      reason: 'missing_token',
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
    });
    warn('Admin authorization refused — missing Bearer token', {
      correlationId: req.correlationId ?? req.id,
      path: req.originalUrl || req.path,
      method: req.method,
      ip: req.ip,
    });
    res.status(401).json(errorResponse(ApiErrorCode.UNAUTHORIZED, 'Bearer token is missing.', undefined, req.correlationId ?? req.id));
    return;
  }

  if (constantTimeEquals(token, adminKey)) {
    req.user = { address: '', role: 'admin' };
    recordOutcome('success');
    next();
    return;
  }

  // JWT fallback uses the same claim schema and revocation policy as authenticate().
  try {
    const payload = verifyToken(token);
    const parsed = tokenSchema.safeParse(payload);
    if (parsed.success && (parsed.data.role === 'admin' || parsed.data.role === 'data-protection-officer')) {
      if (parsed.data.jti) {
        // isRevoked() is fail-closed; unexpected lookup errors are also denied.
        let revoked = true;
        try { revoked = await isRevoked(parsed.data.jti); } catch { revoked = true; }
        if (revoked) {
          recordOutcome('failure');
          recordAuditEvent('ADMIN_AUTH_REFUSED', 'auth', 'admin', req.correlationId ?? req.id, {
            reason: 'token_revoked', path: req.originalUrl || req.path, method: req.method, ip: req.ip,
          });
          warn('Admin authorization refused — JWT is revoked or revocation status is unavailable', {
            correlationId: req.correlationId ?? req.id, path: req.originalUrl || req.path, method: req.method, ip: req.ip,
          });
          res.status(401).json(errorResponse(ApiErrorCode.UNAUTHORIZED, 'token_revoked', undefined, req.correlationId ?? req.id));
          return;
        }
      }
      req.user = parsed.data;
      recordOutcome('success');
      next();
      return;
    }
  } catch {
    // JWT verification or claim validation failed; fall through to 403.
  }

  recordOutcome('failure');
  recordAuditEvent('ADMIN_AUTH_REFUSED', 'auth', 'admin', req.correlationId ?? req.id, {
    reason: 'invalid_credentials',
    path: req.originalUrl || req.path,
    method: req.method,
    ip: req.ip,
  });
  warn('Admin authorization refused — invalid admin credentials', {
    correlationId: req.correlationId ?? req.id,
    path: req.originalUrl || req.path,
    method: req.method,
    ip: req.ip,
  });
  res.status(403).json(errorResponse(ApiErrorCode.FORBIDDEN, 'Invalid admin credentials.', undefined, req.correlationId ?? req.id));
  return;
}
