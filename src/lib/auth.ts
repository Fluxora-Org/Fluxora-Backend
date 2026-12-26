// Pre-existing type error from upstream merge, unrelated to #1254; tracked under #TBD-typecheck-backlog.
/**
 * JWT primitives — NOT an authentication entry point (#1579).
 *
 * generateToken signs session tokens (POST /api/auth/session). verifyToken
 * checks signature, issuer, audience and expiry only. HTTP handlers must not
 * call verifyToken directly: use `authenticate` + `requireAuth` /
 * `requirePermission` from src/middleware/auth.ts, which add the revocation
 * check and payload validation on top of this. See docs/auth.md.
 */
import jwt, { type SignOptions, type VerifyOptions } from 'jsonwebtoken';
import { randomUUID } from 'crypto';
import { getConfig } from '../config/env.js';
import { warn } from './logger.js';

export interface UserPayload {
  address: string;
  role: string;
  permissions?: string[];
}

const JWT_ALGORITHM = 'HS256';
const JWT_ISSUER = 'fluxora';
const JWT_AUDIENCE = 'fluxora';
const CLOCK_TOLERANCE_SECONDS = 10;

/**
 * Generates a signed JWT for testing or initial administrative access.
 *
 * `expiresIn` accepts the same forms that `jsonwebtoken` supports — either
 * a numeric seconds value or a duration string like "24h" / "7d".  The cast
 * here is needed because @types/jsonwebtoken narrows the string form to a
 * branded `StringValue` literal.
 */
export function generateToken(payload: UserPayload): string {
  const { jwtSecret, jwtExpiresIn } = getConfig();
  const options: SignOptions = {
    algorithm: JWT_ALGORITHM,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    // Every issued token receives a unique jti so the revocation endpoint can
    // immediately invalidate it. randomUUID() is cryptographically random and
    // collision-free in practice (2^122 UUID space). (#2069)
    jwtid: randomUUID(),
  };
  if (jwtExpiresIn !== undefined && jwtExpiresIn !== '') {
    // `jsonwebtoken` brands the string form as `StringValue`; users pass plain
    // duration strings like "24h" / "7d" which are runtime-equivalent.
    options.expiresIn = jwtExpiresIn as NonNullable<SignOptions['expiresIn']>;
  }
  // Backfill a permissions claim for legacy callers that only set a role.
  // This keeps existing tests and callers working while encouraging
  // explicit permissions in production tokens.
  const derived = { ...payload } as UserPayload;
  if (!Array.isArray(derived.permissions)) {
    if (derived.role === 'operator') {
      derived.permissions = [
        'streams:read',
        'streams:write',
        'dlq:list',
        'dlq:read',
        'dlq:replay',
        'dlq:delete',
        'dlq:consumer:resume',
        'audit:read',
      ];
    } else {
      // viewer or unknown role -> minimal read-only permissions
      derived.permissions = ['streams:read'];
    }
  }

  return jwt.sign(derived, jwtSecret, options);
}

/**
 * Extracts `jti` and `exp` from a freshly-signed JWT without re-verifying it.
 * Used by POST /api/auth/session so route files do not import `jsonwebtoken` directly.
 */
export function decodeTokenMetadata(token: string): { jti?: string; exp?: number } {
  const decoded = jwt.decode(token) as { jti?: string; exp?: number } | null;
  return { jti: decoded?.jti, exp: decoded?.exp };
}

/**
 * Verifies a JWT and returns the decoded payload.
 */
export function verifyToken(token: string): UserPayload {
  const { jwtSecret, jwtSecretPrevious } = getConfig();
  
  const verifyOptions: VerifyOptions = {
    algorithms: [JWT_ALGORITHM],
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    clockTolerance: CLOCK_TOLERANCE_SECONDS,
  };

  try {
    return jwt.verify(token, jwtSecret, verifyOptions) as unknown as UserPayload;
  } catch (error) {
    if (jwtSecretPrevious) {
      try {
        return jwt.verify(token, jwtSecretPrevious, verifyOptions) as unknown as UserPayload;
      } catch {
        // Fall through to throw the original error
      }
    }
    warn('JWT verification failed', { error: error instanceof Error ? error.message : String(error) });
    throw error;
  }
}
