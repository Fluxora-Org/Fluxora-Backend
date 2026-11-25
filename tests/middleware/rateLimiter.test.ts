import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';
import {
  createRateLimiter,
  extractClientIdentifier,
  isAdminKey,
  normaliseIp,
  routeKeyFromPath,
  buildStoreKey,
  AGGREGATE_ROUTE,
} from '../../src/middleware/rateLimiter.js';
import { getClientIp } from '../../src/ws/connectionLimiter.js';
import { InMemoryStore, HybridStore } from '../../src/redis/rateLimitStore.js';
import * as redisClientModule from '../../src/redis/client.js';
import type { RedisClient } from '../../src/redis/client.js';
import * as overrideService from '../../src/services/tenantRateLimitOverride.service.js';
import { requestRefusedTotal, deRegisterRequestProtectionMetrics } from '../../src/metrics/requestProtectionMetrics.js';
import { registry } from '../../src/metrics.js';

function mockRequest(props: Partial<Request> = {}): Request & { ip?: string } {
  const remoteAddress = props.ip ?? (props.socket as any)?.remoteAddress ?? '10.0.0.1';
  return {
    headers: {},
    socket: { remoteAddress } as any,
    // Use a path that does not match any ROUTE_BUDGETS so the env-driven
    // limits in this test apply directly.
    path: '/__rate-limit-test__',
    method: 'GET',
    ip: remoteAddress,
    ...props,
  } as Request & { ip?: string };
}

function mockResponse() {
  const res: Partial<Response> = {
    statusCode: 200,
    setHeader: vi.fn(),
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
  };
  return res as Response & { setHeader: ReturnType<typeof vi.fn>; status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> };
}

function mockNext(): NextFunction {
  return vi.fn();
}

/** Helper: invoke the async middleware and wait for it to settle. */
async function invoke(
  limiter: ReturnType<typeof createRateLimiter>,
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const origJson = (res as any).json as (...a: unknown[]) => unknown;
  return new Promise<void>((resolve, reject) => {
    const origNext = next as (...a: unknown[]) => void;
    const wrappedNext: NextFunction = (...args) => {
      origNext(...args);
      (res as any).json = origJson; // restore
      resolve();
    };
    // Patch res.json to resolve the promise when called (for 429 responses)
    (res as any).json = (...args: unknown[]) => {
      const result = origJson.call(res, ...args);
      (res as any).json = origJson; // restore
      resolve();
      return result;
    };
    try {
      limiter(req, res, wrappedNext);
    } catch (err) {
      (res as any).json = origJson;
      reject(err);
    }
  });
}

describe('extractClientIdentifier', () => {
  beforeEach(() => {
    deRegisterRequestProtectionMetrics();
  });

  afterEach(() => {
    deRegisterRequestProtectionMetrics();
  });

  it('returns ip when no x-api-key header', () => {
    const req = mockRequest({ headers: {} });
    const result = extractClientIdentifier(req);
    expect(result.identifierType).toBe('ip');
    expect(result.identifier).toBe('10.0.0.1');
  });

  it('returns apiKey when x-api-key header present', () => {
    const req = mockRequest({ headers: { 'x-api-key': 'test-key-123' } });
    const result = extractClientIdentifier(req);
    expect(result.identifierType).toBe('apiKey');
    expect(result.identifier).toBe('test-key-123');
  });

  it('prefers ip when x-api-key is empty string', () => {
    const req = mockRequest({ headers: { 'x-api-key': '' } });
    const result = extractClientIdentifier(req);
    expect(result.identifierType).toBe('ip');
  });
});

describe('extractClientIdentifier() IP extraction is consistent with getClientIp()', () => {
  const headerMatrix: { description: string; headers: Record<string, string>; remoteAddress: string }[] = [
    { description: 'direct IPv4', headers: {}, remoteAddress: '192.168.1.1' },
    { description: 'direct IPv6', headers: {}, remoteAddress: '::1' },
    { description: 'single proxy IPv4', headers: { 'x-forwarded-for': '10.0.0.1' }, remoteAddress: '127.0.0.1' },
    { description: 'multi-hop proxy', headers: { 'x-forwarded-for': '10.0.0.1, 10.0.0.2' }, remoteAddress: '127.0.0.1' },
    { description: 'socket only', headers: {}, remoteAddress: '203.0.113.5' },
  ];

  for (const { description, headers, remoteAddress } of headerMatrix) {
    it(`produces identical IP for: ${description}`, () => {
      const req = { headers, socket: { remoteAddress } } as unknown as Request;
      const { identifier, identifierType } = extractClientIdentifier(req);
      const directIp = getClientIp(req);
      expect(identifierType).toBe('ip');
      expect(identifier).toBe(directIp);
    });
  }

  it('apiKey path bypasses IP extraction entirely', () => {
    const req = { headers: { 'x-api-key': 'test-key-123' }, socket: { remoteAddress: '192.168.1.1' } } as unknown as Request;
    const { identifier, identifierType } = extractClientIdentifier(req);
    expect(identifierType).toBe('apiKey');
    expect(identifier).toBe('test-key-123');
  });

  it('common no-proxy case produces same result as the old inline extraction', () => {
    // Regression: the previous implementation used:
    //   (req as Request & { ip?: string }).ip ?? req.socket.remoteAddress ?? 'unknown'
    // The new implementation delegates to getClientIp() which checks the same
    // socket.remoteAddress when no proxy header matches.
    const req = { headers: {}, socket: { remoteAddress: '10.0.0.1' }, ip: undefined } as unknown as Request & { ip?: string };
    const result = extractClientIdentifier(req);
    expect(result.identifierType).toBe('ip');
    expect(result.identifier).toBe('10.0.0.1');
  });
});

describe('isAdminKey', () => {
  it('returns false when no admin key configured', () => {
    const env: Record<string, string | undefined> = {};
    expect(isAdminKey('any-key', env)).toBe(false);
  });

  it('returns true when key matches admin key', () => {
    const env: Record<string, string | undefined> = { ADMIN_API_KEY: 'admin-secret' };
    expect(isAdminKey('admin-secret', env)).toBe(true);
  });

  it('returns false when key does not match', () => {
    const env: Record<string, string | undefined> = { ADMIN_API_KEY: 'admin-secret' };
    expect(isAdminKey('wrong-key', env)).toBe(false);
  });

  it('handles comma-separated admin keys', () => {
    const env: Record<string, string | undefined> = { ADMIN_API_KEY: 'key1, key2 , key3' };
    expect(isAdminKey('key2', env)).toBe(true);
    expect(isAdminKey('key1', env)).toBe(true);
    expect(isAdminKey('key3', env)).toBe(true);
    expect(isAdminKey('key4', env)).toBe(false);
  });
});

describe('rate limiter middleware', () => {
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    env = {
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_IP_MAX: '3',
      RATE_LIMIT_IP_WINDOW_MS: '60000',
      RATE_LIMIT_APIKEY_MAX: '5',
      RATE_LIMIT_APIKEY_WINDOW_MS: '60000',
      RATE_LIMIT_ADMIN_MAX: '10',
      RATE_LIMIT_ADMIN_WINDOW_MS: '60000',
      RATE_LIMIT_TRUST_PROXY: 'false',
    };
  });

  it('passes through when under limit', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: {}, ip: '5.5.5.5' });
    const res = mockResponse();
    const next = mockNext();

    await invoke(limiter, req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', '3');
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '2');
  });

  it('returns 429 with correct body when IP limit exceeded', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: {}, ip: '5.5.5.5' });
    const res = mockResponse();
    const next = mockNext();

    // Hit limit: 3 requests
    for (let i = 0; i < 3; i++) {
      await invoke(limiter, req, res, next);
    }

    // 4th request should be rate limited
    const fourthNext = mockNext();
    await invoke(limiter, req, res, fourthNext);

    expect(fourthNext).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'RATE_LIMIT_EXCEEDED',
          details: expect.objectContaining({
            limit: 3,
            window: 'minute',
          }),
        }),
      })
    );
  });

  it('increments requestRefusedTotal with reason=rate_limit_exceeded', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: {}, ip: '6.6.6.6' });
    const res = mockResponse();
    const next = mockNext();

    // Capture baseline before triggering the rate limit
    const before = await requestRefusedTotal.get();
    const beforeValue =
      before.values.find((m) => m.labels.reason === 'rate_limit_exceeded')?.value ?? 0;

    // Hit limit: 3 requests
    for (let i = 0; i < 3; i++) {
      await invoke(limiter, req, res, next);
    }

    // 4th request should be rate limited
    const fourthNext = mockNext();
    await invoke(limiter, req, res, fourthNext);

    const metric = await requestRefusedTotal.get();
    const rateLimitExceededValue = metric.values.find((m) => m.labels.reason === 'rate_limit_exceeded');
    expect(rateLimitExceededValue).toBeDefined();
    expect(rateLimitExceededValue!.value).toBe(beforeValue + 1);
  });

  it('applies separate counters for different IPs', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());

    const req1 = mockRequest({ headers: {}, ip: '1.1.1.1' });
    const req2 = mockRequest({ headers: {}, ip: '2.2.2.2' });
    const res1 = mockResponse();
    const res2 = mockResponse();
    const next1 = mockNext();
    const next2 = mockNext();

    // Both IPs get their own 3-request budget
    await invoke(limiter, req1, res1, next1); // count=1
    await invoke(limiter, req1, res1, next1); // count=2
    await invoke(limiter, req1, res1, next1); // count=3
    await invoke(limiter, req1, res1, next1); // blocked

    await invoke(limiter, req2, res2, next2); // starts fresh with count=1
    expect(next2).toHaveBeenCalled();
  });

  it('applies separate counters for different API keys', async () => {
    env.RATE_LIMIT_APIKEY_MAX = '2';

    const limiter = createRateLimiter(env, new InMemoryStore());

    const req1 = mockRequest({ headers: { 'x-api-key': 'partner-a' } });
    const req2 = mockRequest({ headers: { 'x-api-key': 'partner-b' } });
    const res1 = mockResponse();
    const res2 = mockResponse();
    const next1 = mockNext();
    const next2 = mockNext();

    await invoke(limiter, req1, res1, next1); // partner-a count=1
    await invoke(limiter, req1, res1, next1); // partner-a count=2
    await invoke(limiter, req1, res1, next1); // partner-a blocked

    // partner-b starts fresh
    await invoke(limiter, req2, res2, next2); // partner-b count=1
    expect(next2).toHaveBeenCalled();
  });

  it('uses higher admin limit for admin API key', async () => {
    env.ADMIN_API_KEY = 'admin-top-secret';
    env.RATE_LIMIT_APIKEY_MAX = '2';
    env.RATE_LIMIT_ADMIN_MAX = '10';

    const limiter = createRateLimiter(env, new InMemoryStore());

    const req = mockRequest({ headers: { 'x-api-key': 'admin-top-secret' }, ip: '1.1.1.1' });
    const res = mockResponse();
    const next = mockNext();

    // Admin gets 10 requests
    for (let i = 0; i < 10; i++) {
      await invoke(limiter, req, res, next);
    }

    // 11th request blocked
    const eleventhNext = mockNext();
    await invoke(limiter, req, res, eleventhNext);
    expect(eleventhNext).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it('exempts /health endpoint', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: {}, ip: '9.9.9.9', path: '/health' });
    const res = mockResponse();
    const next = mockNext();

    // Exhaust IP limit
    for (let i = 0; i < 5; i++) {
      await invoke(limiter, req, res, next);
    }

    // /health should still pass
    const healthNext = mockNext();
    await invoke(limiter, req, res, healthNext);
    expect(healthNext).toHaveBeenCalled();
  });

  it('exempts / root endpoint', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: {}, ip: '9.9.9.9', path: '/' });
    const res = mockResponse();
    const next = mockNext();

    for (let i = 0; i < 5; i++) {
      await invoke(limiter, req, res, next);
    }

    const rootNext = mockNext();
    await invoke(limiter, req, res, rootNext);
    expect(rootNext).toHaveBeenCalled();
  });

  it('sets standard rate limit headers on every response', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: {}, ip: '7.7.7.7' });
    const res = mockResponse();
    const next = mockNext();

    await invoke(limiter, req, res, next);

    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', '3');
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', expect.any(String));
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Reset', expect.any(String));
  });

  it('disabled rate limiting when RATE_LIMIT_ENABLED=false', async () => {
    env.RATE_LIMIT_ENABLED = 'false';
    const limiter = createRateLimiter(env, new InMemoryStore());

    const req = mockRequest({ headers: {}, ip: '5.5.5.5' });
    const res = mockResponse();
    const next = mockNext();

    for (let i = 0; i < 100; i++) {
      await invoke(limiter, req, res, next);
    }

    expect(next).toHaveBeenCalledTimes(100);
  });

  it('correctly reports remaining after some requests', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: {}, ip: '4.4.4.4' });
    const res = mockResponse();
    const next = mockNext();

    await invoke(limiter, req, res, next); // count=1, remaining=2
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '2');

    await invoke(limiter, req, res, next); // count=2, remaining=1
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '1');

    await invoke(limiter, req, res, next); // count=3, remaining=0
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '0');
  });

  it('handles missing remote address gracefully', () => {
    const req = mockRequest({ headers: {}, socket: {} as any, ip: undefined });
    const result = extractClientIdentifier(req);
    expect(result.identifierType).toBe('ip');
    expect(result.identifier).toBe('unknown');
  });
});

describe('rate limiter middleware — per-tenant override resolution', () => {
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    env = {
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_IP_MAX: '3',
      RATE_LIMIT_IP_WINDOW_MS: '60000',
      RATE_LIMIT_APIKEY_MAX: '5',
      RATE_LIMIT_APIKEY_WINDOW_MS: '60000',
    };
  });

  it('uses override limit when override exists and request is authenticated', async () => {
    vi.spyOn(overrideService, 'getOverride').mockResolvedValue({
      id: 'override-1',
      keyId: 'key-1',
      maxRequests: 5000,
      windowMs: 60000,
      expiresAt: null,
      createdBy: 'admin:test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: { 'x-api-key': 'test-key' } });
    (req as any).keyId = 'key-1';
    const res = mockResponse();
    const next = mockNext();

    await invoke(limiter, req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', '5000');
  });

  it('uses global default when no override exists', async () => {
    vi.spyOn(overrideService, 'getOverride').mockResolvedValue(null);

    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: { 'x-api-key': 'test-key' } });
    (req as any).keyId = 'key-1';
    const res = mockResponse();
    const next = mockNext();

    await invoke(limiter, req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', '5');
  });

  it('uses global default when override lookup fails', async () => {
    vi.spyOn(overrideService, 'getOverride').mockRejectedValue(new Error('DB error'));

    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: { 'x-api-key': 'test-key' } });
    (req as any).keyId = 'key-1';
    const res = mockResponse();
    const next = mockNext();

    await invoke(limiter, req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', '5');
  });

  it('does not apply override for unauthenticated requests (no keyId)', async () => {
    const getOverrideSpy = vi.spyOn(overrideService, 'getOverride');

    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: { 'x-api-key': 'test-key' } });
    const res = mockResponse();
    const next = mockNext();

    await invoke(limiter, req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', '5');
    expect(getOverrideSpy).not.toHaveBeenCalled();
  });

  it('does not apply override for admin API keys', async () => {
    env.ADMIN_API_KEY = 'admin-key';
    env.RATE_LIMIT_ADMIN_MAX = '20';
    vi.spyOn(overrideService, 'getOverride').mockResolvedValue({
      id: 'override-1',
      keyId: 'admin-key-id',
      maxRequests: 5000,
      windowMs: 60000,
      expiresAt: null,
      createdBy: 'admin:test',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    const limiter = createRateLimiter(env, new InMemoryStore());
    const req = mockRequest({ headers: { 'x-api-key': 'admin-key' } });
    (req as any).keyId = 'admin-key-id';
    const res = mockResponse();
    const next = mockNext();

    await invoke(limiter, req, res, next);

    expect(next).toHaveBeenCalled();
    expect(res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', '20');
  });
});

// ---------------------------------------------------------------------------
// Issue #1260 — canonical rate-limit keys: tenant/principal collision hardening
// ---------------------------------------------------------------------------

describe('normaliseIp — canonical principal encoding', () => {
  it('keeps IPv4 addresses as-is', () => {
    expect(normaliseIp('1.2.3.4')).toBe('1.2.3.4');
    expect(normaliseIp(' 10.0.0.1 ')).toBe('10.0.0.1');
  });

  it('collapses equivalent IPv6 encodings onto one canonical form', () => {
    const compressed = normaliseIp('2001:db8::1');
    const expanded = normaliseIp('2001:0db8:0:0:0:0:0:1');
    const full = normaliseIp('2001:0DB8:0000:0000:0000:0000:0000:0001');
    expect(expanded).toBe(compressed);
    expect(full).toBe(compressed);
    expect(compressed).toBe('2001:0db8:0000:0000:0000:0000:0000:0001');
  });

  it('folds IPv4-mapped IPv6 addresses to their IPv4 form', () => {
    expect(normaliseIp('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(normaliseIp('::FFFF:10.0.0.9')).toBe('10.0.0.9');
  });

  it('falls back to unknown for empty or unparseable input', () => {
    expect(normaliseIp('')).toBe('unknown');
    expect(normaliseIp('   ')).toBe('unknown');
    expect(normaliseIp('not-an-ip')).toBe('not-an-ip');
  });

  it('maps different addresses to different canonical forms', () => {
    expect(normaliseIp('2001:db8::1')).not.toBe(normaliseIp('2001:db8::2'));
    expect(normaliseIp('1.2.3.4')).not.toBe(normaliseIp('5.6.7.8'));
  });
});

describe('routeKeyFromPath — collision-resistant route encoding', () => {
  it('never conflates distinct routes that previously collided', () => {
    // The legacy `_`-substitution mapped both of these to `api_foo_bar`.
    expect(routeKeyFromPath('/api/foo/bar')).not.toBe(routeKeyFromPath('/api/foo_bar'));
    expect(routeKeyFromPath('/api/foo/bar')).toBe('api_2ffoo_2fbar');
    expect(routeKeyFromPath('/api/foo_bar')).toBe('api_2ffoo_5fbar');
  });

  it('maps the same path to the same key deterministically', () => {
    expect(routeKeyFromPath('/api/streams')).toBe(routeKeyFromPath('/api/streams'));
    expect(routeKeyFromPath('/api/streams')).toBe('api_2fstreams');
  });

  it('maps missing, root, and empty paths to the aggregate route', () => {
    expect(routeKeyFromPath(undefined)).toBe(AGGREGATE_ROUTE);
    expect(routeKeyFromPath('/')).toBe(AGGREGATE_ROUTE);
    expect(routeKeyFromPath('///')).toBe(AGGREGATE_ROUTE);
  });

  it('bounds overly long paths with a fixed-length hash', () => {
    const long = `/api/${'a'.repeat(500)}`;
    const key = routeKeyFromPath(long);
    expect(key.startsWith('h_')).toBe(true);
    expect(key.length).toBe(2 + 64);
    // Same path hashes identically; a different long path hashes differently.
    expect(routeKeyFromPath(long)).toBe(key);
    expect(routeKeyFromPath(`${long}x`)).not.toBe(key);
  });
});

describe('buildStoreKey — canonical key namespace', () => {
  it('separates admin principals from tenant API keys even for identical raw keys', () => {
    const raw = 'shared-secret-string';
    const adminKey = buildStoreKey('admin', raw, 'api_2fstreams');
    const apiKey = buildStoreKey('apikey', raw, 'api_2fstreams');
    expect(adminKey).not.toBe(apiKey);
    // Both are deterministic and never contain raw key material.
    expect(adminKey).toBe(buildStoreKey('admin', raw, 'api_2fstreams'));
    expect(adminKey).not.toContain(raw);
    expect(apiKey).not.toContain(raw);
  });

  it('separates different principals within the same type', () => {
    expect(buildStoreKey('apikey', 'key-a', 'api_2fstreams')).not.toBe(
      buildStoreKey('apikey', 'key-b', 'api_2fstreams'),
    );
    expect(buildStoreKey('ip', '1.2.3.4', 'api_2fstreams')).not.toBe(
      buildStoreKey('ip', '5.6.7.8', 'api_2fstreams'),
    );
  });

  it('uses the canonical IP form for ip principals', () => {
    expect(buildStoreKey('ip', '::ffff:1.2.3.4', 'api_2fstreams')).toBe(
      buildStoreKey('ip', '1.2.3.4', 'api_2fstreams'),
    );
    expect(buildStoreKey('ip', '2001:db8::1', 'api_2fstreams')).toBe(
      buildStoreKey('ip', '2001:0db8:0:0:0:0:0:1', 'api_2fstreams'),
    );
  });

  it('keeps keys bounded and versioned', () => {
    // A 500-char raw key and a 500-char path must still produce a short key:
    // the store sanitises to ≤256 chars, and the canonical builder must stay
    // well under that even for adversarial input.
    const key = buildStoreKey('apikey', 'x'.repeat(500), routeKeyFromPath(`/api/${'y'.repeat(400)}`));
    expect(key.length).toBeLessThanOrEqual(150);
    expect(key.startsWith('v1:apikey:')).toBe(true);
    expect(key).not.toContain('x'.repeat(64));
  });
});

describe('rate limiter middleware — principal isolation and expiry', () => {
  let env: Record<string, string | undefined>;

  beforeEach(() => {
    env = {
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_IP_MAX: '3',
      RATE_LIMIT_IP_WINDOW_MS: '60000',
      RATE_LIMIT_APIKEY_MAX: '5',
      RATE_LIMIT_APIKEY_WINDOW_MS: '60000',
      RATE_LIMIT_ADMIN_MAX: '10',
      RATE_LIMIT_ADMIN_WINDOW_MS: '60000',
    };
  });

  it('treats equivalent IP encodings as one principal (shared quota)', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const res = mockResponse();

    for (let i = 0; i < 3; i++) {
      await invoke(limiter, mockRequest({ headers: {}, ip: '1.2.3.4' }), mockResponse(), mockNext());
    }

    // IPv4-mapped IPv6 of the same address must consume the same quota.
    const mappedNext = mockNext();
    await invoke(limiter, mockRequest({ headers: {}, ip: '::ffff:1.2.3.4' }), res, mappedNext);
    expect(mappedNext).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it('collapses expanded and compressed IPv6 encodings onto one counter', async () => {
    const limiter = createRateLimiter(env, new InMemoryStore());
    const res = mockResponse();

    for (let i = 0; i < 3; i++) {
      await invoke(limiter, mockRequest({ headers: {}, ip: '2001:db8::1' }), mockResponse(), mockNext());
    }

    const expandedNext = mockNext();
    await invoke(
      limiter,
      mockRequest({ headers: {}, ip: '2001:0db8:0000:0000:0000:0000:0000:0001' }),
      res,
      expandedNext,
    );
    expect(expandedNext).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
  });

  it('keeps admin-key quota in its own namespace (separate from tenant keys)', async () => {
    env.ADMIN_API_KEY = 'admin-key-1';
    env.RATE_LIMIT_APIKEY_MAX = '2';
    env.RATE_LIMIT_ADMIN_MAX = '10';
    const limiter = createRateLimiter(env, new InMemoryStore());

    // Exhaust a tenant key's quota.
    const res = mockResponse();
    const next = mockNext();
    for (let i = 0; i < 2; i++) {
      await invoke(limiter, mockRequest({ headers: { 'x-api-key': 'tenant-key-a' } }), res, next);
    }
    const blockedNext = mockNext();
    await invoke(limiter, mockRequest({ headers: { 'x-api-key': 'tenant-key-a' } }), res, blockedNext);
    expect(blockedNext).not.toHaveBeenCalled();

    // The admin key (a different raw string) is still fully within its own
    // higher quota — admin traffic never touches the tenant counter.
    const adminRes = mockResponse();
    const adminNext = mockNext();
    for (let i = 0; i < 5; i++) {
      await invoke(limiter, mockRequest({ headers: { 'x-api-key': 'admin-key-1' } }), adminRes, adminNext);
    }
    expect(adminNext).toHaveBeenCalledTimes(5);
    expect(adminRes.status).not.toHaveBeenCalledWith(429);
  });

  it('resets quota after the window expires (keys are bounded by TTL)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    try {
      const limiter = createRateLimiter(env, new InMemoryStore());
      const req = mockRequest({ headers: {}, ip: '6.6.6.6' });

      for (let i = 0; i < 3; i++) {
        await invoke(limiter, req, mockResponse(), mockNext());
      }
      const blockedNext = mockNext();
      await invoke(limiter, mockRequest({ headers: {}, ip: '6.6.6.6' }), mockResponse(), blockedNext);
      expect(blockedNext).not.toHaveBeenCalled();

      // Advance past the 60s window — the counter must roll over.
      vi.setSystemTime(new Date('2026-01-01T00:01:01.000Z'));
      const freshNext = mockNext();
      await invoke(limiter, mockRequest({ headers: {}, ip: '6.6.6.6' }), mockResponse(), freshNext);
      expect(freshNext).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});

describe('getStatus', () => {
  it('returns correct status for IP identifier', async () => {
    const limiter = createRateLimiter({
      RATE_LIMIT_IP_MAX: '5',
      RATE_LIMIT_IP_WINDOW_MS: '60000',
      RATE_LIMIT_ENABLED: 'true',
    }, new InMemoryStore());

    const status = await limiter.getStatus('3.3.3.3', 'ip');
    expect(status.identifier).toBe('3.3.3.3');
    expect(status.identifierType).toBe('ip');
    expect(status.limit).toBe(5);
    expect(status.remaining).toBe(5);
    expect(status.window).toBe('minute');
    expect(status.resetsAt).toBeDefined();
  });

  it('returns masked identifier for API key', async () => {
    const limiter = createRateLimiter({
      RATE_LIMIT_APIKEY_MAX: '5',
      RATE_LIMIT_APIKEY_WINDOW_MS: '60000',
      RATE_LIMIT_ENABLED: 'true',
    }, new InMemoryStore());

    const status = await limiter.getStatus('my-very-long-api-key-12345', 'apiKey');
    expect(status.identifier).toBe('my-v...2345');
    expect(status.identifierType).toBe('apiKey');
  });
});

describe('rate limiter — atomic primary attachment before Redis is ready', () => {
  function createMockRedisClient(): RedisClient {
    const sortedSets = new Map<string, Map<string, number>>();

    return {
      multi() {
        const ops: Array<() => unknown> = [];
        const chain = {
          zadd(key: string, _nx: string, score: number, member: string) {
            ops.push(() => {
              let set = sortedSets.get(key);
              if (!set) {
                set = new Map();
                sortedSets.set(key, set);
              }
              if (!set.has(member)) set.set(member, score);
              return 1;
            });
            return chain;
          },
          zremrangebyscore(key: string, _min: string | number, max: number) {
            ops.push(() => {
              const set = sortedSets.get(key);
              if (!set) return 0;
              let removed = 0;
              for (const [m, s] of set) {
                if (s <= max) {
                  set.delete(m);
                  removed++;
                }
              }
              return removed;
            });
            return chain;
          },
          zcard(key: string) {
            ops.push(() => sortedSets.get(key)?.size ?? 0);
            return chain;
          },
          pexpire(_key: string, _ms: number) {
            ops.push(() => 1);
            return chain;
          },
          async exec() {
            return ops.map((op) => [null, op()] as [Error | null, unknown]);
          },
        };
        return chain;
      },
      async zcount(key: string, min: number | string, _max: number | string) {
        const set = sortedSets.get(key);
        if (!set) return 0;
        const minNum = typeof min === 'number' ? min : Number(min);
        let count = 0;
        for (const score of set.values()) {
          if (score >= minNum) count++;
        }
        return count;
      },
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as RedisClient;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('preserves counts across atomic primary attachment when early requests arrive before Redis is ready', async () => {
    let resolveRedis!: (client: RedisClient) => void;
    const redisPromise = new Promise<RedisClient>((resolve) => {
      resolveRedis = resolve;
    });

    vi.spyOn(redisClientModule, 'createRedisClient').mockReturnValue(redisPromise);

    const env: Record<string, string | undefined> = {
      RATE_LIMIT_ENABLED: 'true',
      RATE_LIMIT_IP_MAX: '3',
      RATE_LIMIT_IP_WINDOW_MS: '60000',
      RATE_LIMIT_TRUST_PROXY: 'false',
      REDIS_ENABLED: 'true',
      REDIS_URL: 'redis://localhost:6379',
    };

    const limiter = createRateLimiter(env);
    const initialStore = limiter.store;
    expect(initialStore).toBeInstanceOf(HybridStore);

    const req = mockRequest({ headers: {}, ip: '10.20.30.40' });

    // First 2 requests arrive BEFORE Redis is ready — counted in fallback
    const res1 = mockResponse();
    await invoke(limiter, req, res1, mockNext());
    expect(res1.setHeader).toHaveBeenCalledWith('X-RateLimit-Store', 'memory');
    expect(res1.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '2');

    const res2 = mockResponse();
    await invoke(limiter, req, res2, mockNext());
    expect(res2.setHeader).toHaveBeenCalledWith('X-RateLimit-Store', 'memory');
    expect(res2.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '1');

    // Now Redis becomes ready and attaches atomically to the same HybridStore
    const mockClient = createMockRedisClient();
    resolveRedis(mockClient);
    await redisPromise;
    await Promise.resolve(); // flush .then() microtask

    // Store reference must remain the exact same HybridStore instance (no swap)
    expect(limiter.store).toBe(initialStore);

    // 3rd request goes to Redis primary, and MUST include the 2 pre-attach counts
    const res3 = mockResponse();
    const next3 = mockNext();
    await invoke(limiter, req, res3, next3);
    expect(next3).toHaveBeenCalled();
    expect(res3.setHeader).toHaveBeenCalledWith('X-RateLimit-Store', 'redis');
    expect(res3.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '0');

    // 4th request MUST be rejected with 429 (counts were not lost across switch)
    const res4 = mockResponse();
    const next4 = mockNext();
    await invoke(limiter, req, res4, next4);
    expect(next4).not.toHaveBeenCalled();
    expect(res4.status).toHaveBeenCalledWith(429);

    // getStatus also reflects the combined count on Redis
    const status = await limiter.getStatus('10.20.30.40', 'ip', '/__rate-limit-test__');
    expect(status.store).toBe('redis');
    expect(status.remaining).toBe(0);

    await limiter.close();
    expect(mockClient.close).toHaveBeenCalledTimes(1);
  });
});
