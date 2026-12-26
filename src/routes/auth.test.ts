import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { resetConfig, initializeConfig } from '../config/env.js';
import { isErrorEnvelope } from '../utils/response.js';
import { encodeStellarPublicKey } from '../lib/stellarAuth.js';
import { resetAuthChallengeStore } from '../redis/authChallengeStore.js';

vi.mock('../services/oidcProvider.js', () => ({
  verifyIdToken: vi.fn(),
}));

// Mock the revocation store so tests run without a live Redis instance.
vi.mock('../redis/jwtRevocationStore.js', () => ({
  revoke: vi.fn(),
  isRevoked: vi.fn(),
}));

import { verifyIdToken } from '../services/oidcProvider.js';
import { revoke as mockRevoke, isRevoked as mockIsRevoked } from '../redis/jwtRevocationStore.js';
import { authRouter } from './auth.js';
import { errorHandler } from '../middleware/errorHandler.js';
import { setAuthAttemptStore } from '../middleware/authLockout.js';
import { generateToken } from '../lib/auth.js';

function makeApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api/auth', authRouter);
  // Use the canonical error handler so error responses match the documented schema.
  app.use(errorHandler);
  return app;
}

function makeStellarKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPub = spki.subarray(spki.length - 32);
  const address = encodeStellarPublicKey(rawPub);
  return {
    address,
    signChallenge: (challenge: string) =>
      sign(null, Buffer.from(challenge, 'utf8'), privateKey).toString('base64'),
  };
}

describe('POST /api/auth/challenge & signed POST /api/auth/session', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    setAuthAttemptStore(null as any);
    resetAuthChallengeStore();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'test',
      JWT_SECRET: 'test-secret-value-32-plus-characters',
    };
    delete process.env.AUTH_ALLOW_UNSIGNED_SESSIONS;
    delete process.env.OPERATOR_ADDRESSES;
    resetConfig();
    initializeConfig();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    setAuthAttemptStore(null as any);
    resetAuthChallengeStore();
    process.env = originalEnv;
    resetConfig();
  });

  it('issues a single-use challenge with TTL <= 5 min and exchanges a valid signature for a viewer JWT', async () => {
    const app = makeApp();
    const kp = makeStellarKeypair();
    const store = {
      isLockedOut: vi.fn().mockResolvedValue(0),
      recordFailure: vi.fn().mockResolvedValue(undefined),
      resetAttempts: vi.fn().mockResolvedValue(undefined),
    };
    setAuthAttemptStore(store as any);

    const challengeRes = await request(app)
      .post('/api/auth/challenge')
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ address: kp.address });

    expect(challengeRes.status).toBe(200);
    expect(challengeRes.headers['cache-control']).toBe('no-store');
    expect(challengeRes.body.success).toBe(true);
    const { challenge, address, nonce, issuedAt, expiresAt, domain } = challengeRes.body.data;
    expect(address).toBe(kp.address);
    expect(nonce).toMatch(/^[0-9a-f]{64}$/);
    expect(domain).toBeTruthy();
    expect(challenge).toContain(`Address: ${kp.address}`);
    expect(challenge).toContain(`Nonce: ${nonce}`);
    const ttlMs = Date.parse(expiresAt) - Date.parse(issuedAt);
    expect(ttlMs).toBeGreaterThan(0);
    expect(ttlMs).toBeLessThanOrEqual(5 * 60 * 1000);

    const signature = kp.signChallenge(challenge);
    const sessionRes = await request(app)
      .post('/api/auth/session')
      .set('X-Forwarded-For', '203.0.113.50')
      .send({ address: kp.address, challenge, signature });

    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.success).toBe(true);
    expect(sessionRes.body.data.token).toBeDefined();
    expect(sessionRes.body.data.jti).toBeDefined();
    expect(sessionRes.body.data.user).toEqual({ address: kp.address, role: 'viewer' });
    expect(store.resetAttempts).toHaveBeenCalledWith('203.0.113.50');
    expect(store.resetAttempts).toHaveBeenCalledWith(kp.address);
  });

  it('ignores role: operator on the self-service path and always issues viewer', async () => {
    const app = makeApp();
    const kp = makeStellarKeypair();

    const challengeRes = await request(app)
      .post('/api/auth/challenge')
      .send({ address: kp.address });
    const { challenge } = challengeRes.body.data;
    const signature = kp.signChallenge(challenge);

    const sessionRes = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge, signature, role: 'operator' });

    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.data.user.role).toBe('viewer');
    const decoded = jwt.decode(sessionRes.body.data.token) as { role: string; permissions: string[] };
    expect(decoded.role).toBe('viewer');
    expect(decoded.permissions).toEqual(['streams:read']);
  });

  it('grants operator role when the signed address is listed in OPERATOR_ADDRESSES', async () => {
    const kp = makeStellarKeypair();
    process.env.OPERATOR_ADDRESSES = kp.address;
    resetConfig();
    initializeConfig();

    const app = makeApp();
    const challengeRes = await request(app)
      .post('/api/auth/challenge')
      .send({ address: kp.address });
    const { challenge } = challengeRes.body.data;
    const signature = kp.signChallenge(challenge);

    const sessionRes = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge, signature });

    expect(sessionRes.status).toBe(200);
    expect(sessionRes.body.data.user.role).toBe('operator');
  });

  it('rejects a signature from the wrong key with 401 and records failure', async () => {
    const app = makeApp();
    const kp1 = makeStellarKeypair();
    const kp2 = makeStellarKeypair();
    const store = {
      isLockedOut: vi.fn().mockResolvedValue(0),
      recordFailure: vi.fn().mockResolvedValue(undefined),
      resetAttempts: vi.fn().mockResolvedValue(undefined),
    };
    setAuthAttemptStore(store as any);

    const challengeRes = await request(app)
      .post('/api/auth/challenge')
      .send({ address: kp1.address });
    const { challenge } = challengeRes.body.data;
    const wrongSignature = kp2.signChallenge(challenge);

    const res = await request(app)
      .post('/api/auth/session')
      .set('X-Forwarded-For', '203.0.113.51')
      .send({ address: kp1.address, challenge, signature: wrongSignature });

    expect(res.status).toBe(401);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(store.recordFailure).toHaveBeenCalledWith('203.0.113.51');
    expect(store.recordFailure).toHaveBeenCalledWith(kp1.address);
  });

  it('rejects a reused nonce (single-use challenge) with 401', async () => {
    const app = makeApp();
    const kp = makeStellarKeypair();

    const challengeRes = await request(app)
      .post('/api/auth/challenge')
      .send({ address: kp.address });
    const { challenge } = challengeRes.body.data;
    const signature = kp.signChallenge(challenge);

    const first = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge, signature });
    expect(first.status).toBe(200);

    const replay = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge, signature });
    expect(replay.status).toBe(401);
    expect(replay.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects an expired challenge with 401', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const app = makeApp();
    const kp = makeStellarKeypair();

    const challengeRes = await request(app)
      .post('/api/auth/challenge')
      .send({ address: kp.address });
    const { challenge } = challengeRes.body.data;
    const signature = kp.signChallenge(challenge);

    // Advance past the 5-minute TTL
    vi.advanceTimersByTime(5 * 60 * 1000 + 1000);

    const res = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge, signature });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a challenge submitted with a different address with 401', async () => {
    const app = makeApp();
    const kp1 = makeStellarKeypair();
    const kp2 = makeStellarKeypair();

    const challengeRes = await request(app)
      .post('/api/auth/challenge')
      .send({ address: kp1.address });
    const { challenge } = challengeRes.body.data;
    const signatureByKp2 = kp2.signChallenge(challenge);

    const res = await request(app)
      .post('/api/auth/session')
      .send({ address: kp2.address, challenge, signature: signatureByKp2 });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects unsigned session requests by default outside development', async () => {
    const app = makeApp();
    const kp = makeStellarKeypair();

    const res = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, role: 'operator' });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('allows unsigned sessions only when AUTH_ALLOW_UNSIGNED_SESSIONS=true and still ignores role: operator', async () => {
    process.env.AUTH_ALLOW_UNSIGNED_SESSIONS = 'true';
    resetConfig();
    initializeConfig();

    const app = makeApp();
    const kp = makeStellarKeypair();

    const res = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, role: 'operator' });

    expect(res.status).toBe(200);
    expect(res.body.data.user).toEqual({ address: kp.address, role: 'viewer' });
  });

  it('rate-limits POST /api/auth/challenge via authLockoutMiddleware', async () => {
    const app = makeApp();
    const kp = makeStellarKeypair();
    const store = {
      isLockedOut: vi.fn().mockResolvedValue(45),
      recordFailure: vi.fn().mockResolvedValue(undefined),
      resetAttempts: vi.fn().mockResolvedValue(undefined),
    };
    setAuthAttemptStore(store as any);

    const res = await request(app)
      .post('/api/auth/challenge')
      .set('X-Forwarded-For', '203.0.113.52')
      .send({ address: kp.address });

    expect(res.status).toBe(429);
    expect(res.headers['retry-after']).toBe('45');
    expect(res.body.error.code).toBe('TOO_MANY_REQUESTS');
  });

  it('rejects invalid Stellar address on POST /api/auth/challenge with 400', async () => {
    const res = await request(makeApp())
      .post('/api/auth/challenge')
      .send({ address: 'not-a-stellar-address' });

    expect(res.status).toBe(400);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /api/auth/session — OIDC path', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    setAuthAttemptStore(null as any);
    process.env = { ...originalEnv, NODE_ENV: 'development', OIDC_ISSUER_URL: 'https://idp.example.com', OIDC_AUDIENCE: 'fluxora-dashboard' };
    resetConfig();
    initializeConfig();
    vi.clearAllMocks();
  });

  afterEach(() => {
    setAuthAttemptStore(null as any);
    process.env = originalEnv;
    resetConfig();
  });

  it('issues a session token from a verified idToken', async () => {
    (verifyIdToken as any).mockResolvedValue({
      address: 'GABC...XYZ',
      role: 'operator',
      sub: 'user-123',
      claims: {},
    });

    const res = await request(makeApp())
      .post('/api/auth/session')
      .send({ idToken: 'fake-but-verified-token' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.token).toBeDefined();
    expect(res.body.data.user.address).toBe('GABC...XYZ');
    expect(res.body.data.user.role).toBe('operator');
  });

  it('rejects an OIDC address override and records the failed attempt', async () => {
    const store = {
      isLockedOut: vi.fn().mockResolvedValue(0),
      recordFailure: vi.fn().mockResolvedValue(undefined),
      resetAttempts: vi.fn().mockResolvedValue(undefined),
    };
    setAuthAttemptStore(store as any);
    (verifyIdToken as any).mockResolvedValue({
      address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      role: 'viewer',
      sub: 'user-123',
      claims: {},
    });

    const res = await request(makeApp())
      .post('/api/auth/session')
      .set('X-Forwarded-For', '203.0.113.11')
      .send({ idToken: 'verified-token', address: 'GATTACKER' });

    expect(res.status).toBe(400);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(store.recordFailure).toHaveBeenCalledWith('203.0.113.11');
    expect(store.recordFailure).toHaveBeenCalledWith('GATTACKER');
    expect(store.resetAttempts).not.toHaveBeenCalled();
  });

  it('rejects an OIDC role override even when the token verifies', async () => {
    const store = {
      isLockedOut: vi.fn().mockResolvedValue(0),
      recordFailure: vi.fn().mockResolvedValue(undefined),
      resetAttempts: vi.fn().mockResolvedValue(undefined),
    };
    setAuthAttemptStore(store as any);
    (verifyIdToken as any).mockResolvedValue({
      address: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF',
      role: 'viewer',
      sub: 'user-123',
      claims: {},
    });

    const res = await request(makeApp())
      .post('/api/auth/session')
      .set('X-Forwarded-For', '203.0.113.12')
      .send({ idToken: 'verified-token', role: 'operator' });

    expect(res.status).toBe(400);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(store.recordFailure).toHaveBeenCalledWith('203.0.113.12');
    expect(store.resetAttempts).not.toHaveBeenCalled();
  });

  it('rejects with 401 when OIDC verification fails — error matches canonical shape', async () => {
    (verifyIdToken as any).mockRejectedValue(new Error('Token verification failed'));

    const res = await request(makeApp())
      .post('/api/auth/session')
      .send({ idToken: 'bad-token' });

    expect(res.status).toBe(401);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects idToken login with a clear error when OIDC is not configured — error matches canonical shape', async () => {
    process.env = { ...originalEnv, NODE_ENV: 'development' };
    delete process.env.OIDC_ISSUER_URL;
    delete process.env.OIDC_AUDIENCE;
    resetConfig();
    initializeConfig();

    const res = await request(makeApp())
      .post('/api/auth/session')
      .send({ idToken: 'anything' });

    expect(res.status).toBe(400);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.message).toMatch(/not configured/i);
  });

  it('rejects malformed session payloads and empty address boundary values with the validation envelope', async () => {
    const res = await request(makeApp())
      .post('/api/auth/session')
      .send({ address: '', role: 'viewer' });

    expect(res.status).toBe(400);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toBe('Invalid session request');

    const invalidRole = await request(makeApp())
      .post('/api/auth/session')
      .send({ address: 'GABC...', role: 'admin' });

    expect(invalidRole.status).toBe(400);
    expect(isErrorEnvelope(invalidRole.body)).toBe(true);
    expect(invalidRole.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('records failed OIDC credentials and trips the lockout middleware before the next request', async () => {
    const store = {
      isLockedOut: vi.fn().mockResolvedValue(0),
      recordFailure: vi.fn().mockResolvedValue(undefined),
      resetAttempts: vi.fn().mockResolvedValue(undefined),
    };
    setAuthAttemptStore(store as any);
    (verifyIdToken as any).mockRejectedValue(new Error('Token verification failed'));

    const failure = await request(makeApp())
      .post('/api/auth/session')
      .set('X-Forwarded-For', '203.0.113.10')
      .send({ idToken: 'wrong-token', address: 'GABC...XYZ' });

    expect(failure.status).toBe(401);
    expect(isErrorEnvelope(failure.body)).toBe(true);
    expect(failure.body.error.code).toBe('UNAUTHORIZED');
    expect(store.recordFailure).toHaveBeenCalledWith('203.0.113.10');
    expect(store.recordFailure).toHaveBeenCalledWith('GABC...XYZ');

    store.isLockedOut.mockResolvedValue(60);
    const locked = await request(makeApp())
      .post('/api/auth/session')
      .set('X-Forwarded-For', '203.0.113.10')
      .send({ idToken: 'wrong-token', address: 'GABC...XYZ' });

    expect(locked.status).toBe(429);
    expect(isErrorEnvelope(locked.body)).toBe(true);
    expect(locked.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(locked.body.error.message).toBe('Too many failed attempts, try again later');
    expect(locked.headers['retry-after']).toBe('60');
  });
});

describe('POST /api/auth/revoke — authorization and payload validation', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    setAuthAttemptStore(null as any);
    process.env = {
      ...originalEnv,
      NODE_ENV: 'development',
      JWT_SECRET: 'test-secret-value-32-plus-characters',
      JWT_SECRET_PREVIOUS: 'previous-test-secret-value-32-plus',
    };
    resetConfig();
    initializeConfig();
  });

  afterEach(() => {
    setAuthAttemptStore(null as any);
    process.env = originalEnv;
    resetConfig();
  });

  it('returns a canonical 401 for missing authorization', async () => {
    const res = await request(makeApp())
      .post('/api/auth/revoke')
      .send({ jti: 'abc', exp: Math.floor(Date.now() / 1000) + 3600 });

    expect(res.status).toBe(401);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    expect(res.body.error.message).toBe('Authentication required to access this resource');
  });

  it('returns a canonical 403 for insufficient authorization', async () => {
    const token = generateToken({ address: 'GVIEWER', role: 'viewer', permissions: ['streams:read'] });
    const res = await request(makeApp())
      .post('/api/auth/revoke')
      .set('Authorization', `Bearer ${token}`)
      .send({ jti: 'abc', exp: Math.floor(Date.now() / 1000) + 3600 });

    expect(res.status).toBe(403);
    expect(isErrorEnvelope(res.body)).toBe(true);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(res.body.error.message).toBe('Insufficient permissions to access this resource');
  });

  it('rejects malformed payloads and boundary values with the validation envelope', async () => {
    const adminToken = generateToken({ address: 'GADMIN', role: 'admin', permissions: ['admin:pause'] });

    const missingJti = await request(makeApp())
      .post('/api/auth/revoke')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ jti: '', exp: Math.floor(Date.now() / 1000) + 3600 });

    expect(missingJti.status).toBe(400);
    expect(isErrorEnvelope(missingJti.body)).toBe(true);
    expect(missingJti.body.error.code).toBe('VALIDATION_ERROR');

    const zeroExp = await request(makeApp())
      .post('/api/auth/revoke')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ jti: 'abc', exp: 0 });

    expect(zeroExp.status).toBe(400);
    expect(isErrorEnvelope(zeroExp.body)).toBe(true);
    expect(zeroExp.body.error.code).toBe('VALIDATION_ERROR');

    const zeroTtl = await request(makeApp())
      .post('/api/auth/revoke')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ jti: 'abc', exp: Math.floor(Date.now() / 1000) + 3600, ttl: 0 });

    expect(zeroTtl.status).toBe(400);
    expect(isErrorEnvelope(zeroTtl.body)).toBe(true);
    expect(zeroTtl.body.error.code).toBe('VALIDATION_ERROR');
  });
});

// ── jti claim tests (#2069) ────────────────────────────────────────────────

describe('POST /api/auth/session — jti claim', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    setAuthAttemptStore(null as any);
    resetAuthChallengeStore();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'development',
      JWT_SECRET: 'test-secret-value-32-plus-characters',
    };
    resetConfig();
    initializeConfig();
    vi.clearAllMocks();
  });

  afterEach(() => {
    setAuthAttemptStore(null as any);
    resetAuthChallengeStore();
    process.env = originalEnv;
    resetConfig();
  });

  it('issues a token that decodes with a UUID jti', async () => {
    const app = makeApp();
    const kp = makeStellarKeypair();
    const c = await request(app).post('/api/auth/challenge').send({ address: kp.address });
    const res = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge: c.body.data.challenge, signature: kp.signChallenge(c.body.data.challenge) });

    expect(res.status).toBe(200);
    const { token, jti } = res.body.data;
    expect(token).toBeDefined();
    expect(typeof jti).toBe('string');
    expect(jti).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);

    const decoded = jwt.decode(token) as { jti?: string };
    expect(decoded?.jti).toBe(jti);
  });

  it('issues different jtis for two consecutive sessions', async () => {
    const app = makeApp();
    const kp = makeStellarKeypair();

    const c1 = await request(app).post('/api/auth/challenge').send({ address: kp.address });
    const res1 = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge: c1.body.data.challenge, signature: kp.signChallenge(c1.body.data.challenge) });

    const c2 = await request(app).post('/api/auth/challenge').send({ address: kp.address });
    const res2 = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge: c2.body.data.challenge, signature: kp.signChallenge(c2.body.data.challenge) });

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.body.data.jti).toBeDefined();
    expect(res2.body.data.jti).toBeDefined();
    expect(res1.body.data.jti).not.toBe(res2.body.data.jti);
  });

  it('session response includes exp alongside jti', async () => {
    const before = Math.floor(Date.now() / 1000);
    const app = makeApp();
    const kp = makeStellarKeypair();
    const c = await request(app).post('/api/auth/challenge').send({ address: kp.address });

    const res = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge: c.body.data.challenge, signature: kp.signChallenge(c.body.data.challenge) });

    expect(res.status).toBe(200);
    const { exp } = res.body.data;
    expect(typeof exp).toBe('number');
    expect(exp).toBeGreaterThan(before);
  });
});

describe('jti revocation — authenticate rejects a revoked session token (#2069)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    setAuthAttemptStore(null as any);
    resetAuthChallengeStore();
    process.env = {
      ...originalEnv,
      NODE_ENV: 'development',
      JWT_SECRET: 'test-secret-value-32-plus-characters',
    };
    resetConfig();
    initializeConfig();
    vi.clearAllMocks();
    (mockIsRevoked as ReturnType<typeof vi.fn>).mockResolvedValue(false);
    (mockRevoke as ReturnType<typeof vi.fn>).mockResolvedValue({ revoked: true, ttlSeconds: 3600 });
  });

  afterEach(() => {
    setAuthAttemptStore(null as any);
    resetAuthChallengeStore();
    process.env = originalEnv;
    resetConfig();
  });

  it('rejects a token with token_revoked after its jti is revoked', async () => {
    const app = express();
    app.use(express.json());
    app.use('/api/auth', authRouter);
    const { authenticate: mwAuthenticate, requireAuth: mwRequireAuth } = await import('../middleware/auth.js');
    app.get('/protected', mwAuthenticate, mwRequireAuth, (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);

    const kp = makeStellarKeypair();
    const c = await request(app).post('/api/auth/challenge').send({ address: kp.address });
    const sessionRes = await request(app)
      .post('/api/auth/session')
      .send({ address: kp.address, challenge: c.body.data.challenge, signature: kp.signChallenge(c.body.data.challenge) });

    expect(sessionRes.status).toBe(200);
    const { token, jti } = sessionRes.body.data;
    expect(jti).toBeDefined();

    (mockIsRevoked as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => id === jti);

    const protectedRes = await request(app)
      .get('/protected')
      .set('Authorization', `Bearer ${token}`);

    expect(protectedRes.status).toBe(401);
    expect(isErrorEnvelope(protectedRes.body)).toBe(true);
    expect(protectedRes.body.error.message).toBe('token_revoked');
    expect(mockIsRevoked).toHaveBeenCalledWith(jti);
  });
});

describe('GET /api/auth/csrf', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv, NODE_ENV: 'development' };
    resetConfig();
    initializeConfig();
  });

  afterEach(() => {
    process.env = originalEnv;
    resetConfig();
  });

  it('sets the fluxora_csrf cookie, Cache-Control: no-store, and returns the token envelope', async () => {
    const res = await request(makeApp()).get('/api/auth/csrf');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.token).toMatch(/^[0-9a-f]{64}$/);
    expect(res.headers['cache-control']).toBe('no-store');

    const setCookie = res.headers['set-cookie'];
    expect(Array.isArray(setCookie)).toBe(true);
    const csrfCookie = setCookie.find((c: string) => c.startsWith('fluxora_csrf='));
    expect(csrfCookie).toBeDefined();
    expect(csrfCookie).toContain(`fluxora_csrf=${res.body.data.token}`);
    expect(csrfCookie).toContain('Path=/');
    expect(csrfCookie).toContain('SameSite=lax');
    expect(csrfCookie).not.toContain('HttpOnly');
    expect(csrfCookie).not.toContain('Secure');
  });

  it('rotates the CSRF token on every call', async () => {
    const app = makeApp();
    const res1 = await request(app).get('/api/auth/csrf');
    const res2 = await request(app).get('/api/auth/csrf');

    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(res1.body.data.token).not.toBe(res2.body.data.token);
  });

  it('sets the Secure cookie attribute in production', async () => {
    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
      JWT_SECRET: 'prod-secret-value-at-least-32-chars-long',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/fluxora',
      ADMIN_API_KEY: 'prod-admin-key-at-least-32-chars-long',
      WEBHOOK_SECRET: 'prod-webhook-secret-32-chars-long',
      PGCRYPTO_KEY: 'prod-pgcrypto-key-at-least-32-chars',
      CORS_ALLOWED_ORIGINS: 'https://app.fluxora.io',
    };
    resetConfig();
    initializeConfig();

    const res = await request(makeApp()).get('/api/auth/csrf');

    expect(res.status).toBe(200);
    const setCookie = res.headers['set-cookie'];
    const csrfCookie = setCookie.find((c: string) => c.startsWith('fluxora_csrf='));
    expect(csrfCookie).toContain('Secure');
    expect(csrfCookie).toContain('SameSite=lax');
  });
});
