import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { type IdempotencyStore, ENVELOPE_VERSION } from '../redis/idempotencyStore.js';
import { logger } from '../lib/logger.js';
import { idempotentReplayResponse, errorResponse } from '../utils/response.js';

/**
 * Canonicalize the request body by sorting keys recursively and stripping whitespace.
 * This ensures that semantically identical JSON bodies produce the same hash
 * regardless of key order or indentation.
 */
export function canonicalizeBody(body: unknown): string {
  if (body === null || typeof body !== 'object') {
    // For non-objects, use standard JSON stringify and trim whitespace
    return JSON.stringify(body)?.trim() ?? '';
  }

  if (Array.isArray(body)) {
    return `[${body.map(canonicalizeBody).join(',')}]`;
  }

  const sortedKeys = Object.keys(body as Record<string, unknown>).sort();
  const parts = sortedKeys.map((key) => {
    const value = (body as Record<string, unknown>)[key];
    return `"${key}":${canonicalizeBody(value)}`;
  });

  return `{${parts.join(',')}}`;
}

/**
 * Compute SHA-256 fingerprint of the canonicalized request body.
 */
export function hashBody(body: unknown): string {
  const canonical = canonicalizeBody(body);
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * Factory for the idempotency middleware.
 *
 * @param store The idempotency store (Redis or In-Memory)
 * @param ttlSeconds TTL for cached responses (default: 24 hours)
 */
export function createIdempotencyMiddleware(
  store: IdempotencyStore,
  ttlSeconds = 86400,
) {
  return async (req: Request, res: Response, next: NextFunction) => {
    // Only apply to POST requests with an Idempotency-Key
    const idempotencyKey = req.headers['idempotency-key'];
    if (req.method !== 'POST' || !idempotencyKey || typeof idempotencyKey !== 'string') {
      return next();
    }

    // Determine tenant from API key or JWT user address, falling back to 'anonymous'
    const tenantId = req.keyId || req.user?.address || 'anonymous';

    const incomingHash = hashBody(req.body);

    try {
      const existing = await store.get(idempotencyKey, tenantId);

      if (existing === 'in_progress') {
        logger.warn('Idempotency conflict detected — concurrent request in progress', req.correlationId as string, {
          idempotencyKeyLength: idempotencyKey.length,
          incomingHash,
        });
        return res.status(409).json(
          errorResponse('IDEMPOTENCY_CONFLICT', 'A request with this idempotency key is already in progress.', undefined, req.correlationId as string)
        );
      }

      if (existing) {
        if (existing.requestFingerprint !== incomingHash) {
          logger.warn('Idempotency conflict detected', req.correlationId as string, {
            idempotencyKeyLength: idempotencyKey.length,
            incomingHash,
            storedHash: existing.requestFingerprint,
          });

          return res.status(409).json(
            errorResponse(
              'IDEMPOTENCY_CONFLICT',
              'Request body does not match the original request for this idempotency key.',
              { storedHash: existing.requestFingerprint, incomingHash },
              req.correlationId as string,
            )
          );
        }

        logger.info('Replaying idempotent response', req.correlationId as string, { 
            idempotencyKeyLength: idempotencyKey.length,
        });
        
        res.set('Idempotency-Key', idempotencyKey);
        res.set('Idempotency-Replayed', 'true');
        
        // Return the cached response using the standardized envelope
        // We wrap existing.body in idempotentReplayResponse to add the metadata
        // Note: existing.body already contains the 'data' part if it was stored via successResponse
        const responseData = (existing.body as any)?.data ?? existing.body;
        return res.status(existing.statusCode).json(
          idempotentReplayResponse(responseData, req.correlationId as string)
        );
      }

      // First write path
      const lockAcquired = await store.start(idempotencyKey, tenantId, ttlSeconds);
      if (!lockAcquired) {
        logger.warn('Idempotency conflict detected — failed to acquire lock', req.correlationId as string, {
          idempotencyKeyLength: idempotencyKey.length,
          incomingHash,
        });
        return res.status(409).json(
          errorResponse('IDEMPOTENCY_CONFLICT', 'A request with this idempotency key is already in progress.', undefined, req.correlationId as string)
        );
      }

      let responseCached = false;
      let released = false;
      const releaseIfUncached = () => {
        if (responseCached || released) return;
        released = true;
        store.release(idempotencyKey, tenantId).catch((err) => {
          logger.error('Failed to release idempotency reservation', req.correlationId as string, {
            idempotencyKeyLength: idempotencyKey.length,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      };

      if (typeof res.on === 'function') {
        res.on('finish', releaseIfUncached);
        res.on('close', releaseIfUncached);
      }

      // Intercept res.json to cache the successful response
      const originalJson = res.json.bind(res);

      res.json = (body: any) => {
        // Only cache successful 2xx responses
        if (res.statusCode >= 200 && res.statusCode < 300) {
          responseCached = true;
          store.set(
            idempotencyKey,
            tenantId,
            { version: ENVELOPE_VERSION,
        requestFingerprint: incomingHash, statusCode: res.statusCode, body },
            ttlSeconds,
          ).catch((err) => {
            logger.error('Failed to store idempotent response', req.correlationId as string, { 
                idempotencyKeyLength: idempotencyKey.length,
                error: err instanceof Error ? err.message : String(err) 
            });
          });
        } else {
          releaseIfUncached();
        }
        
        res.set('Idempotency-Key', idempotencyKey);
        res.set('Idempotency-Replayed', 'false');
        
        return originalJson(body);
      };

      next();
    } catch (err) {
      logger.error('Idempotency middleware error', req.correlationId as string, { 
          error: err instanceof Error ? err.message : String(err) 
      });
      next();
    }
  };
}
