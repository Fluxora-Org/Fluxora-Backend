import { randomBytes } from 'node:crypto';
import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { generateToken, decodeTokenMetadata } from '../lib/auth.js';
import {
  AUTH_CHALLENGE_TTL_SECONDS,
  formatAuthChallenge,
  parseNonceFromChallenge,
  verifyStellarSignature,
} from '../lib/stellarAuth.js';
import { isValidStellarAccountAddress } from '../validation/stellarAddress.js';
import { validationError, unauthorized, asyncHandler } from '../middleware/errorHandler.js';
import { successResponse } from '../utils/response.js';
import { info, warn } from '../lib/logger.js';
import { getConfig } from '../config/env.js';
import { verifyIdToken } from '../services/oidcProvider.js';
import { revoke } from '../redis/jwtRevocationStore.js';
import { getAuthChallengeStore } from '../redis/authChallengeStore.js';
import { Permission, authenticate, requirePermission } from '../middleware/auth.js';
import { authLockoutMiddleware } from '../middleware/authLockout.js';
import { generateCsrfToken, setCsrfCookie } from '../middleware/csrf.js';
import { getClientIp } from '../ws/connectionLimiter.js';
import { RevokeRequestSchema } from '../validation/schemas.js';

export const authRouter = Router();

async function recordAuthFailure(req: Request, address?: string): Promise<void> {
  const store = req.authAttemptStore;
  if (!store) return;
  const ip = getClientIp(req);
  await store.recordFailure(ip);
  if (address) {
    await store.recordFailure(address);
  }
}

/**
 * @openapi
 * /api/auth/csrf:
 *   get:
 *     summary: Issue a double-submit CSRF token
 *     description: |
 *       Generates a fresh CSRF token on every call, sets the `fluxora_csrf`
 *       cookie (`SameSite=Lax`, `Secure` in production, readable by browser JS),
 *       and returns the token in the response envelope.
 *     tags:
 *       - auth
 *     responses:
 *       200:
 *         description: CSRF token issued
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 token:
 *                   type: string
 */
authRouter.get('/csrf', (req: Request, res: Response) => {
  const token = generateCsrfToken();
  const secure = getConfig().nodeEnv === 'production';

  setCsrfCookie(res, token, { sameSite: 'lax', secure });
  res.setHeader('Cache-Control', 'no-store');
  res.json(successResponse({ token }, req.correlationId));
});

// ── Challenge endpoint ──

const ChallengeRequestSchema = z.object({
  address: z
    .string()
    .trim()
    .refine((value) => isValidStellarAccountAddress(value), {
      message: 'Valid Stellar account public key (G...) is required',
    }),
});

authRouter.post(
  '/challenge',
  authLockoutMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const result = ChallengeRequestSchema.safeParse(req.body);
    const requestId = req.correlationId;

    if (!result.success) {
      info('Auth challenge request validation failed', {
        requestId,
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
          message: issue.message,
        })),
      });
      throw validationError('Invalid challenge request');
    }

    const { address } = result.data;
    const now = Date.now();
    const expiresAtMs = now + AUTH_CHALLENGE_TTL_SECONDS * 1000;
    const issuedAt = new Date(now).toISOString();
    const expiresAt = new Date(expiresAtMs).toISOString();
    const nonce = randomBytes(32).toString('hex');
    const domain = req.get('host') || 'fluxora';

    const challenge = formatAuthChallenge({
      address,
      nonce,
      issuedAt,
      expiresAt,
      domain,
    });

    const challengeStore = await getAuthChallengeStore();
    await challengeStore.save(
      nonce,
      { address, challenge, expiresAt: expiresAtMs },
      AUTH_CHALLENGE_TTL_SECONDS,
    );

    info('Auth challenge issued', { address, requestId, expiresAt });

    res.setHeader('Cache-Control', 'no-store');
    res.json(
      successResponse(
        {
          challenge,
          address,
          nonce,
          issuedAt,
          expiresAt,
          domain,
        },
        requestId,
      ),
    );
  }),
);

// ── Session endpoint ──

// Schema for session creation supporting OIDC token exchange and signed Stellar challenge
const SessionRequestSchema = z
  .object({
    address: z.string().optional(),
    challenge: z.string().optional(),
    signature: z.string().optional(),
    role: z.enum(['operator', 'viewer']).optional(),
    idToken: z.string().optional(),
  })
  .refine(
    (data) => {
      // If idToken is not provided, address is required.
      if (!data.idToken && (!data.address || data.address.trim() === '')) {
        return false;
      }
      return true;
    },
    {
      message: 'Stellar address is required when idToken is not provided',
      path: ['address'],
    },
  );

authRouter.post(
  '/session',
  authLockoutMiddleware,
  asyncHandler(async (req: Request, res: Response) => {
    const result = SessionRequestSchema.safeParse(req.body);
    const requestId = req.correlationId;

    if (!result.success) {
      // #1935: pre-authentication failures must not tell a caller which field
      // was wrong. A specific validation message (plus a distinct
      // "Invalid credentials" for a bad token) lets a caller enumerate request
      // shapes. The client only ever sees one generic message; the field-level
      // detail stays in the structured log keyed by request id.
      info('Session request validation failed', {
        requestId,
        issues: result.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          code: issue.code,
          message: issue.message,
        })),
      });
      throw validationError('Invalid session request');
    }

    const { address, challenge, signature, role, idToken } = result.data;
    const config = getConfig();

    let targetAddress = address;
    let targetRole: 'operator' | 'viewer' = 'viewer';
    let authMethod: 'oidc' | 'challenge' | 'legacy-unsigned' = 'challenge';

    if (idToken) {
      authMethod = 'oidc';
      if (!config.oidcIssuerUrl) {
        throw validationError('OIDC authentication is not configured on this server');
      }

      let verified: Awaited<ReturnType<typeof verifyIdToken>>;
      try {
        verified = await verifyIdToken(idToken);
      } catch {
        await recordAuthFailure(req, targetAddress);
        throw unauthorized('Invalid credentials');
      }

      const addressMismatch = address !== undefined && address !== verified.address;
      const roleWasSupplied = req.body.role !== undefined;
      const roleMismatch = roleWasSupplied && role !== verified.role;

      if (addressMismatch || roleMismatch) {
        await recordAuthFailure(req, address);
        throw validationError('Invalid session request');
      }

      // OIDC identity and permissions must come exclusively from verified claims.
      targetAddress = verified.address;
      targetRole = verified.role as 'operator' | 'viewer';
    } else if (challenge !== undefined || signature !== undefined) {
      authMethod = 'challenge';
      if (!challenge || !signature || !targetAddress) {
        await recordAuthFailure(req, targetAddress);
        throw unauthorized('Invalid credentials');
      }

      const nonce = parseNonceFromChallenge(challenge);
      if (!nonce) {
        await recordAuthFailure(req, targetAddress);
        throw unauthorized('Invalid credentials');
      }

      const challengeStore = await getAuthChallengeStore();
      const record = await challengeStore.consume(nonce);

      if (
        !record ||
        record.address !== targetAddress ||
        record.challenge !== challenge ||
        Date.now() > record.expiresAt
      ) {
        await recordAuthFailure(req, targetAddress);
        throw unauthorized('Invalid credentials');
      }

      const signatureValid = verifyStellarSignature(targetAddress, challenge, signature);
      if (!signatureValid) {
        await recordAuthFailure(req, targetAddress);
        throw unauthorized('Invalid credentials');
      }

      // Self-service sessions ignore any client-supplied role. Operator access
      // requires OIDC or explicit inclusion in OPERATOR_ADDRESSES.
      const allowlist = config.operatorAddresses ?? [];
      targetRole = allowlist.includes(targetAddress) ? 'operator' : 'viewer';
    } else {
      // Legacy unsigned path — gated behind AUTH_ALLOW_UNSIGNED_SESSIONS.
      if (!config.authAllowUnsignedSessions) {
        await recordAuthFailure(req, targetAddress);
        throw unauthorized('Signed challenge is required to create a session');
      }

      authMethod = 'legacy-unsigned';
      warn(
        'Deprecated unsigned session request accepted (AUTH_ALLOW_UNSIGNED_SESSIONS is enabled). Migrate to POST /api/auth/challenge and signed POST /api/auth/session.',
        { address: targetAddress, requestId },
      );

      const allowlist = config.operatorAddresses ?? [];
      targetRole = targetAddress && allowlist.includes(targetAddress) ? 'operator' : 'viewer';
    }

    if (!targetAddress) {
      // #1935: same generic pre-authentication failure as above, so a missing
      // address after OIDC verification is indistinguishable from a malformed
      // request body.
      info('Session request missing address after OIDC verification', { requestId });
      throw validationError('Invalid session request');
    }

    const token = generateToken({ address: targetAddress, role: targetRole });

    info('Session created', { address: targetAddress, role: targetRole, requestId, authMethod });

    const store = req.authAttemptStore;
    if (store) {
      const ip = getClientIp(req);
      await store.resetAttempts(ip);
      await store.resetAttempts(targetAddress);
    }

    // Extract jti and exp without re-verifying — we just signed it above.
    // Returning jti and exp lets operators revoke a session without having to
    // base64-decode the token themselves. (#2069)
    const { jti, exp } = decodeTokenMetadata(token);

    res.json(
      successResponse(
        {
          token,
          jti,
          exp,
          user: { address: targetAddress, role: targetRole },
        },
        requestId,
      ),
    );
  }),
);

// ── Revocation endpoint ──

authRouter.post(
  '/revoke',
  // #1579: requirePermission only reads req.user; without `authenticate`
  // first nothing set it, so every caller (admins included) got 401.
  authenticate,
  requirePermission(Permission.ADMIN_PAUSE), // Admin-only: any admin permission suffices
  asyncHandler(async (req: Request, res: Response) => {
    const result = RevokeRequestSchema.safeParse(req.body);
    const requestId = req.correlationId;

    if (!result.success) {
      throw validationError('Invalid revocation request', result.error.format());
    }

    const { jti, exp, ttl } = result.data;

    const revocation = await revoke(jti, { exp, ttl });

    const revokedBy = (req.user as { address?: string } | undefined)?.address;

    info('JWT revoked via admin endpoint', {
      jti,
      ttlSeconds: revocation.ttlSeconds,
      revoked: revocation.revoked,
      revokedBy,
      requestId,
    });

    res.json(
      successResponse(
        {
          jti,
          revoked: revocation.revoked,
          ttl: revocation.ttlSeconds,
        },
        requestId,
      ),
    );
  }),
);
