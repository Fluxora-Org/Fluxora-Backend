import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { generateToken } from '../lib/auth.js';
import { validationError, unauthorized, asyncHandler } from '../middleware/errorHandler.js';
import { successResponse } from '../utils/response.js';
import { info } from '../lib/logger.js';
import { getConfig } from '../config/env.js';
import { verifyIdToken } from '../services/oidcProvider.js';
import { revoke } from '../redis/jwtRevocationStore.js';
import { Permission, authenticate, requirePermission } from '../middleware/auth.js';
import { authLockoutMiddleware } from '../middleware/authLockout.js';
import { getClientIp } from '../ws/connectionLimiter.js';
import { RevokeRequestSchema } from '../validation/schemas.js';

export const authRouter = Router();

// Schema for session creation supporting OIDC token exchange and shared-secret fallback
const SessionRequestSchema = z.object({
  address: z.string().optional(),
  role: z.enum(['operator', 'viewer']).optional().default('viewer'),
  idToken: z.string().optional(),
}).refine(data => {
  // If idToken is not provided, address is required.
  if (!data.idToken && (!data.address || data.address.trim() === '')) {
    return false;
  }
  return true;
}, {
  message: 'Stellar address is required when idToken is not provided',
  path: ['address'],
});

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

    const { address, role, idToken } = result.data;
    const config = getConfig();

    let targetAddress = address;
    let targetRole = role;

    if (idToken) {
      if (!config.oidcIssuerUrl) {
        throw validationError('OIDC authentication is not configured on this server');
      }

      try {
        const verified = await verifyIdToken(idToken);
        if (!targetAddress) {
          targetAddress = verified.address;
        }
        if (!req.body.role) {
          targetRole = verified.role;
        }
      } catch {
        const store = req.authAttemptStore;
        const ip = getClientIp(req);
        if (store) {
          await store.recordFailure(ip);
          if (targetAddress) {
            await store.recordFailure(targetAddress);
          }
        }
        throw unauthorized('Invalid credentials');
      }
    }

    if (!targetAddress) {
      // #1935: same generic pre-authentication failure as above, so a missing
      // address after OIDC verification is indistinguishable from a malformed
      // request body.
      info('Session request missing address after OIDC verification', { requestId });
      throw validationError('Invalid session request');
    }

    const token = generateToken({ address: targetAddress, role: targetRole as 'operator' | 'viewer' });

    info('Session created', { address: targetAddress, role: targetRole, requestId, authMethod: idToken ? 'oidc' : 'shared-secret' });

    const store = req.authAttemptStore;
    if (store) {
      const ip = getClientIp(req);
      await store.resetAttempts(ip);
      await store.resetAttempts(targetAddress);
    }

    res.json(successResponse({ token, user: { address: targetAddress, role: targetRole } }, requestId));
  })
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

    res.json(successResponse({
      jti,
      revoked: revocation.revoked,
      ttl: revocation.ttlSeconds,
    }, requestId));
  })
);
