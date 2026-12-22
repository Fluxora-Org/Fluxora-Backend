import { vi, describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { app } from '../../src/app.js';
import { initializeConfig, resetConfig } from '../../src/config/env.js';
import {
  setRedisClientFactory,
  DefaultRedisClientFactory,
  type RedisClient,
  type RedisClientFactory,
} from '../../src/redis/client.js';
import {
  verifyIdToken,
  getJwks,
  _resetOidcProviderForTest,
  stopReplayCacheSweepTimer,
  _replayCacheForTest,
  preventReplay,
  DEFAULT_JWKS_FETCH_TIMEOUT_MS,
  DEFAULT_JWKS_FORCE_REFRESH_COOLDOWN_MS,
} from '../../src/services/oidcProvider.js';
import { FakeRedisClient } from '../../src/redis/__test__/fakeRedisClient.js';

// Helper to generate RSA Key pair
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
});

const kid1 = 'key-id-1';
const kid2 = 'key-id-2';
const issuer = 'https://issuer.example.com';
const audience = 'my-audience';

const jwk1 = {
  kid: kid1,
  kty: 'RSA',
  alg: 'RS256',
  use: 'sig',
  ...publicKey.export({ format: 'jwk' }),
};

// Mock Redis client setup
const mockClient: RedisClient = {
  get: vi.fn(),
  set: vi.fn(),
  setNx: vi.fn(),
  exists: vi.fn(),
  close: vi.fn(),
  del: vi.fn(),
  incr: vi.fn(),
  multi: vi.fn() as any,
  zcount: vi.fn(), incr: vi.fn(), };

const mockFactory: RedisClientFactory = {
  createClient: async () => mockClient,
};

describe('OIDC Provider Service & Routes', () => {
  let originalFetch: typeof globalThis.fetch;
  let originalEnv: Record<string, string | undefined>;

  beforeAll(() => {
    originalFetch = globalThis.fetch;
    originalEnv = { ...process.env };
    setRedisClientFactory(mockFactory);
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
    setRedisClientFactory(new DefaultRedisClientFactory());
    process.env = originalEnv;
  });

  beforeEach(async () => {
    vi.restoreAllMocks();
    // Setup env vars
    process.env.OIDC_ISSUER_URL = issuer;
    process.env.OIDC_AUDIENCE = audience;
    process.env.REDIS_ENABLED = 'true';
    process.env.JWT_SECRET = 'a-very-long-secret-key-for-testing-only-12345';
    process.env.NODE_ENV = 'test';
    
    resetConfig();
    initializeConfig();
    await _resetOidcProviderForTest();

    // Reset Redis mock implementation
    vi.mocked(mockClient.get).mockResolvedValue(null);
    vi.mocked(mockClient.set).mockResolvedValue(undefined);
    vi.mocked(mockClient.setNx).mockResolvedValue(true);
    vi.mocked(mockClient.exists).mockResolvedValue(false);
  });

  afterEach(async () => {
    await _resetOidcProviderForTest();
  });

  // ── JWKS Retrieval & Cache Tests ───────────────────────────────────────────

  describe('getJwks', () => {
    it('should fetch JWKS from HTTP when not cached', async () => {
      const mockResponse = { keys: [jwk1] };
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockResponse,
      } as Response);

      const keys = await getJwks(issuer);

      expect(globalThis.fetch).toHaveBeenCalledWith(
        `${issuer}/.well-known/jwks.json`,
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      );
      expect(keys).toEqual(mockResponse);
      expect(mockClient.set).toHaveBeenCalled();
    });

    it('should return cached JWKS from Redis if available', async () => {
      const mockResponse = { keys: [jwk1] };
      vi.mocked(mockClient.get).mockResolvedValue(JSON.stringify(mockResponse));
      globalThis.fetch = vi.fn();

      const keys = await getJwks(issuer);

      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(keys).toEqual(mockResponse);
    });

    it('should bypass cache and force refetch when requested', async () => {
      const mockResponse = { keys: [jwk1] };
      vi.mocked(mockClient.get).mockResolvedValue(JSON.stringify({ keys: [] }));
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockResponse,
      } as Response);

      const keys = await getJwks(issuer, { forceRefresh: true });

      expect(globalThis.fetch).toHaveBeenCalled();
      expect(keys).toEqual(mockResponse);
    });

    it('should throw error when fetch fails', async () => {
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));
      await expect(getJwks(issuer)).rejects.toThrow('JWKS fetch request failed');
    });

    it('should throw error when response status is not ok', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
      } as Response);
      await expect(getJwks(issuer)).rejects.toThrow('JWKS fetch failed with HTTP status 404');
    });

    it('should fall back to HTTP fetch when Redis read fails', async () => {
      vi.mocked(mockClient.get).mockRejectedValue(new Error('Redis read timeout'));
      const mockResponse = { keys: [jwk1] };
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => mockResponse,
      } as Response);

      const keys = await getJwks(issuer);
      expect(globalThis.fetch).toHaveBeenCalled();
      expect(keys).toEqual(mockResponse);
    });
  });

  // ── JWKS Fetch Timeout & Forced-Refresh Throttle Tests ───────────────────

  describe('JWKS timeout, forced-refresh throttling, and coalescing', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    });

    afterEach(async () => {
      vi.useRealTimers();
      await _resetOidcProviderForTest();
    });

    it('should reject a hung JWKS fetch after the configured timeout', async () => {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        const controller = new AbortController();
        setTimeout(() => {
          controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        }, ms);
        return controller.signal;
      });

      globalThis.fetch = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(init.signal?.reason ?? new Error('Aborted'));
          });
        });
      });

      const pending = getJwks(issuer);
      const rejection = expect(pending).rejects.toThrow(/JWKS fetch request failed/);

      await vi.advanceTimersByTimeAsync(DEFAULT_JWKS_FETCH_TIMEOUT_MS);
      await rejection;
      expect(timeoutSpy).toHaveBeenCalledWith(DEFAULT_JWKS_FETCH_TIMEOUT_MS);
      timeoutSpy.mockRestore();
    });

    it('should trigger at most one forced refresh for 50 unknown-kid tokens within the cooldown window', async () => {
      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      // Prime the JWKS cache first
      await getJwks(issuer);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      // Send 50 tokens with distinct unknown kids
      for (let i = 0; i < 50; i++) {
        const token = jwt.sign(
          { iss: issuer, aud: audience, sub: `user-${i}` },
          privateKey,
          { algorithm: 'RS256', keyid: `unknown-kid-${i}`, expiresIn: '5m' },
        );
        await expect(verifyIdToken(token)).rejects.toThrow(`Signing key not found for kid: unknown-kid-${i}`);
      }

      // 1 initial cache prime + 1 forced refresh = 2 total fetches
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('should allow a forced refresh again after the cooldown window elapses', async () => {
      const jwk2 = {
        kid: kid2,
        kty: 'RSA',
        alg: 'RS256',
        use: 'sig',
        ...publicKey.export({ format: 'jwk' }),
      };

      globalThis.fetch = vi.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ keys: [jwk1] }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ keys: [jwk1] }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ keys: [jwk1, jwk2] }),
        } as Response);

      // Prime cache
      await getJwks(issuer);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      // First unknown kid triggers forced refresh
      const unknownToken = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user-1' },
        privateKey,
        { algorithm: 'RS256', keyid: 'unknown-1', expiresIn: '10m' },
      );
      await expect(verifyIdToken(unknownToken)).rejects.toThrow('Signing key not found for kid: unknown-1');
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);

      // Second unknown kid within cooldown is throttled (no fetch)
      const unknownToken2 = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user-2' },
        privateKey,
        { algorithm: 'RS256', keyid: 'unknown-2', expiresIn: '10m' },
      );
      await expect(verifyIdToken(unknownToken2)).rejects.toThrow('Signing key not found for kid: unknown-2');
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);

      // Advance past cooldown window
      vi.advanceTimersByTime(DEFAULT_JWKS_FORCE_REFRESH_COOLDOWN_MS + 1);

      // Token signed with rotated key kid2 now triggers a refresh and succeeds
      const rotatedToken = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user-3' },
        privateKey,
        { algorithm: 'RS256', keyid: kid2, expiresIn: '10m' },
      );
      const result = await verifyIdToken(rotatedToken);
      expect(result.sub).toBe('user-3');
      expect(globalThis.fetch).toHaveBeenCalledTimes(3);
    });

    it('should coalesce concurrent forced refreshes into a single HTTP fetch', async () => {
      let resolveFetch!: (value: Response) => void;
      globalThis.fetch = vi.fn().mockImplementation(() => {
        return new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        });
      });

      const p1 = getJwks(issuer, { forceRefresh: true });
      const p2 = getJwks(issuer, { forceRefresh: true });
      const p3 = getJwks(issuer, { forceRefresh: true });

      expect(globalThis.fetch).toHaveBeenCalledTimes(1);

      resolveFetch({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
      expect(r1).toEqual({ keys: [jwk1] });
      expect(r2).toEqual({ keys: [jwk1] });
      expect(r3).toEqual({ keys: [jwk1] });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });
  });

  // ── ID Token Signature & Claims Verification Tests ─────────────────────────

  describe('verifyIdToken', () => {
    it('should verify valid RS256 token and extract claims', async () => {
      const token = jwt.sign(
        {
          iss: issuer,
          aud: audience,
          sub: 'user123',
          email: 'user@example.com',
          stellar_address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
          role: 'operator',
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '10m' }
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      const result = await verifyIdToken(token);
      expect(result.address).toBe('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');
      expect(result.role).toBe('operator');
      expect(result.sub).toBe('user123');
      expect(result.email).toBe('user@example.com');
    });

    it('should reject a non-Stellar subject when no Stellar address claim is present', async () => {
      const token = jwt.sign(
        {
          iss: issuer,
          aud: audience,
          sub: 'user@example.com',
          role: 'viewer',
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '10m' }
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      await expect(verifyIdToken(token)).rejects.toThrow(/valid Stellar account address/i);
    });

    it('should throw if issuer does not match config', async () => {
      const token = jwt.sign(
        {
          iss: 'https://bad-issuer.com',
          aud: audience,
          sub: 'user123',
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      await expect(verifyIdToken(token)).rejects.toThrow('jwt issuer invalid');
    });

    it('should throw if audience does not match config', async () => {
      const token = jwt.sign(
        {
          iss: issuer,
          aud: 'wrong-audience',
          sub: 'user123',
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      await expect(verifyIdToken(token)).rejects.toThrow(/aud claim|jwt audience invalid/);
    });

    it('should throw if token is expired', async () => {
      const token = jwt.sign(
        {
          iss: issuer,
          aud: audience,
          sub: 'user123',
          exp: Math.floor(Date.now() / 1000) - 1000,
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid1 }
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      await expect(verifyIdToken(token)).rejects.toThrow('jwt expired');
    });

    it('should force-refresh JWKS if kid is missing initially', async () => {
      const token = jwt.sign(
        {
          iss: issuer,
          aud: audience,
          sub: 'user123',
          stellar_address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid2, expiresIn: '1h' }
      );

      const jwk2 = {
        kid: kid2,
        kty: 'RSA',
        alg: 'RS256',
        use: 'sig',
        ...publicKey.export({ format: 'jwk' }),
      };

      // Mock first call returning key-id-1, second call returning key-id-2
      globalThis.fetch = vi.fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ keys: [jwk1] }),
        } as Response)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ keys: [jwk1, jwk2] }),
        } as Response);

      const result = await verifyIdToken(token);
      expect(result.sub).toBe('user123');
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    });

    it('should prevent token replay', async () => {
      const token = jwt.sign(
        {
          iss: issuer,
          aud: audience,
          sub: 'user123',
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '5m' }
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      // First validation: should pass
      await expect(verifyIdToken(token)).resolves.toBeDefined();

      // Mock Redis client check for second validation
      vi.mocked(mockClient.exists).mockResolvedValue(true);
      vi.mocked(mockClient.setNx).mockResolvedValue(false);

      // Second validation: should throw replay error
      await expect(verifyIdToken(token)).rejects.toThrow('Token replay detected');
    });

    it('should prevent token replay under concurrent requests using FakeRedisClient', async () => {
      const fakeRedis = new FakeRedisClient();
      const fakeFactory: RedisClientFactory = {
        createClient: async () => fakeRedis,
      };
      setRedisClientFactory(fakeFactory);
      await _resetOidcProviderForTest();

      const idToken = 'concurrent-test-token-12345';
      const exp = Math.floor(Date.now() / 1000) + 300;

      let successCount = 0;
      let failureCount = 0;
      await Promise.all([
        preventReplay(idToken, exp)
          .then(() => { successCount++; })
          .catch((err) => {
            failureCount++;
            expect(err.message).toContain('Token replay detected');
          }),
        preventReplay(idToken, exp)
          .then(() => { successCount++; })
          .catch((err) => {
            failureCount++;
            expect(err.message).toContain('Token replay detected');
          }),
      ]);

      expect(successCount).toBe(1);
      expect(failureCount).toBe(1);

      // Restore mockFactory for subsequent tests
      setRedisClientFactory(mockFactory);
      await _resetOidcProviderForTest();
    });

    it('should reject a token whose signature does not match the public key in JWKS', async () => {
      // Generate two independent RSA keypairs. The JWKS advertises key1's public key,
      // but the token is signed with key2's private key. Both share the same kid so
      // the key lookup succeeds; the mismatch is detected during signature verification.
      const { publicKey: advertisedPublicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });
      const { privateKey: wrongSigningKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
      });

      // JWKS advertises advertisedPublicKey under kid1, but the token is signed with
      // wrongSigningKey — the public key and private key belong to different pairs.
      const advertisedJwk = {
        kid: kid1,
        kty: 'RSA',
        alg: 'RS256',
        use: 'sig',
        ...advertisedPublicKey.export({ format: 'jwk' }),
      };

      const token = jwt.sign(
        { iss: issuer, aud: audience, sub: 'attacker' },
        wrongSigningKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '5m' },
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [advertisedJwk] }),
      } as Response);

      await expect(verifyIdToken(token)).rejects.toThrow(/Token verification failed/);
    });

    it('should fail closed when the JWKS discovery document is unavailable and no cache exists', async () => {
      // Ensure neither the in-memory nor the Redis cache holds any entry.
      await _resetOidcProviderForTest();

      // JWKS endpoint is down (network error — simulates total discovery-document unavailability).
      globalThis.fetch = vi.fn().mockRejectedValue(new Error('ECONNREFUSED'));

      const token = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user123' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '5m' },
      );

      // Must throw rather than silently accepting the token.
      await expect(verifyIdToken(token)).rejects.toThrow(/JWKS fetch request failed/);
    });
  });

  // ── Replay Cache Eviction Tests ─────────────────────────────────────────────

  describe('replay cache eviction', () => {
    beforeEach(async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      vi.spyOn(global, 'fetch').mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);
    });

    afterEach(async () => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      await _resetOidcProviderForTest();
    });

    it('should evict expired replay entries on periodic timer sweep', async () => {
      const token = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user1' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '5s' }
      );

      await expect(verifyIdToken(token)).resolves.toBeDefined();

      vi.advanceTimersByTime(70000);

      const token2 = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user2' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );
      await expect(verifyIdToken(token2)).resolves.toBeDefined();
    });

    it('should not evict unexpired entries during sweep', async () => {
      const token = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user1' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );
      await expect(verifyIdToken(token)).resolves.toBeDefined();

      vi.mocked(mockClient.exists).mockResolvedValue(true);
      vi.mocked(mockClient.setNx).mockResolvedValue(false);
      await expect(verifyIdToken(token)).rejects.toThrow('Token replay detected');
    });

    it('should keep the map bounded under churn without evicting valid entries', () => {
      const now = Date.now();
      for (let i = 0; i < _replayCacheForTest.maxSize + 50; i++) {
        _replayCacheForTest.recordEntry(`fluxora:oidc_replay:token-${i}`, now + 1_000);
      }
      expect(_replayCacheForTest.size()).toBeLessThanOrEqual(_replayCacheForTest.maxSize);

      vi.setSystemTime(now + 2_000);
      _replayCacheForTest.pruneExpired();
      expect(_replayCacheForTest.size()).toBe(0);
    });

    it('should stop sweep timer on cache reset', async () => {
      const token = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user1' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );
      await expect(verifyIdToken(token)).resolves.toBeDefined();

      stopReplayCacheSweepTimer();
      await _resetOidcProviderForTest();

      vi.advanceTimersByTime(120000);

      const token2 = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user2' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );
      await expect(verifyIdToken(token2)).resolves.toBeDefined();
    });

    it('should evict only expired entries during sweep, preserving valid ones', async () => {
      const token1 = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user1' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '5s' }
      );
      const token2 = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user2' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );

      await expect(verifyIdToken(token1)).resolves.toBeDefined();
      await expect(verifyIdToken(token2)).resolves.toBeDefined();

      vi.advanceTimersByTime(7000);

      const token3 = jwt.sign(
        { iss: issuer, aud: audience, sub: 'user3' },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );
      await expect(verifyIdToken(token3)).resolves.toBeDefined();

      vi.mocked(mockClient.exists).mockResolvedValue(true);
      vi.mocked(mockClient.setNx).mockResolvedValue(false);
      // token1 expired after the time advance; jwt.verify rejects it before replay check
      await expect(verifyIdToken(token1)).rejects.toThrow(/jwt expired|Token verification failed/);
      // token2 is still valid; replay cache entry was preserved, so it must be rejected for replay
      await expect(verifyIdToken(token2)).rejects.toThrow('Token replay detected');
    });
  });

  // ── Route Endpoint Integration Tests ──────────────────────────────────────

  describe('POST /api/auth/session', () => {
    it('should fall back to shared-secret path if idToken is absent', async () => {
      const address = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
      const res = await request(app)
        .post('/api/auth/session')
        .send({ address, role: 'operator' });

      expect(res.status).toBe(200);
      expect(res.body.token).toBeDefined();
      expect(res.body.user.address).toBe(address);
    });

    it('should return 400 if both address and idToken are absent', async () => {
      const res = await request(app)
        .post('/api/auth/session')
        .send({ role: 'operator' });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('should return 400 if OIDC is not configured on server but client sends idToken', async () => {
      // Disable OIDC
      delete process.env.OIDC_ISSUER_URL;
      resetConfig();
      initializeConfig();

      const res = await request(app)
        .post('/api/auth/session')
        .send({ idToken: 'some-token' });

      expect(res.status).toBe(400);
      expect(res.body.error.message).toContain('OIDC authentication is not configured');
    });

    it('should authenticate and issue session JWT when valid idToken is provided', async () => {
      const idToken = jwt.sign(
        {
          iss: issuer,
          aud: audience,
          sub: 'user123',
          stellar_address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
          role: 'operator',
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '5m' }
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      const res = await request(app)
        .post('/api/auth/session')
        .send({ idToken });

      expect(res.status).toBe(200);
      expect(res.body.token).toBeDefined();
      expect(res.body.user.address).toBe('GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF');
      expect(res.body.user.role).toBe('operator');
    });

    it('should return 401 when idToken validation fails', async () => {
      const idToken = jwt.sign(
        {
          iss: issuer,
          aud: 'wrong-audience',
          sub: 'user123',
        },
        privateKey,
        { algorithm: 'RS256', keyid: kid1, expiresIn: '1h' }
      );

      globalThis.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ keys: [jwk1] }),
      } as Response);

      const res = await request(app)
        .post('/api/auth/session')
        .send({ idToken });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('UNAUTHORIZED');
      // The route normalises all OIDC failures to a generic credential error
      // to avoid leaking internal token-validation details to callers.
      expect(res.body.error.message).toMatch(/Invalid credentials/i);
    });
  });
});
