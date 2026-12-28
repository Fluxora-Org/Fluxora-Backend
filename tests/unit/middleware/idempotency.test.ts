import express from 'express';
import request from 'supertest';
import { createIdempotencyMiddleware } from '../../../src/middleware/idempotency.js';
import { InMemoryIdempotencyStore } from '../../../src/redis/idempotencyStore.js';
import { ApiErrorCode } from '../../../src/middleware/errorHandler.js';
import { isErrorEnvelope } from '../../../src/utils/response.js';

describe('Idempotency Middleware', () => {
  let app: express.Express;
  let store: InMemoryIdempotencyStore;

  beforeEach(() => {
    store = new InMemoryIdempotencyStore();
    app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use((req, _res, next) => {
      const header = req.headers['x-tenant-id'];
      req.keyId = (Array.isArray(header) ? header[0] : header) || 'anonymous';
      next();
    });
    app.use(createIdempotencyMiddleware(store));

    app.post('/test', (req, res) => {
      res.status(201).json({ message: 'success', data: req.body });
    });
  });

  it('should process a fresh request and cache it', async () => {
    const body = { foo: 'bar' };
    const response = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-1')
      .send(body);

    expect(response.status).toBe(201);
    expect(response.headers['idempotency-replayed']).toBe('false');
    expect(response.body.data).toEqual(body);

    const cached = await store.get('test-key-1', 'anonymous');
    expect(cached).not.toBeNull();
    if (cached && cached !== 'in_progress') {
      expect(cached.requestFingerprint).toBeDefined();
    } else {
      expect.fail('expected cached entry');
    }
  });

  it('should return a replayed response on matching body', async () => {
    const body = { foo: 'bar' };
    await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-2')
      .send(body);

    const response = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-2')
      .send(body);

    expect(response.status).toBe(201);
    expect(response.headers['idempotency-replayed']).toBe('true');
    expect(response.body.data).toEqual(body);
    expect(response.body.meta.idempotencyReplayed).toBe(true);
  });

  it('should return 409 Conflict on mismatched body', async () => {
    await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-3')
      .send({ foo: 'bar' });

    const response = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-3')
      .send({ foo: 'baz' });

    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe(ApiErrorCode.IDEMPOTENCY_CONFLICT);
    expect(response.body.error.details.storedHash).toBeDefined();
    expect(response.body.error.details.incomingHash).toBeDefined();
    expect(isErrorEnvelope(response.body)).toBe(true);
  });

  it('should normalize body: whitespace and key ordering', async () => {
    await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-4')
      .send({ a: 1, b: 2 });

    // Same content, different order
    const response = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-4')
      .send({ b: 2, a: 1 });

    expect(response.status).toBe(201);
    expect(response.headers['idempotency-replayed']).toBe('true');
  });

  it('should handle very large bodies', async () => {
    const largeBody = { data: 'a'.repeat(100 * 1024) }; // 100KB
    const response1 = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-large')
      .send(largeBody);

    expect(response1.status).toBe(201);

    const response2 = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-large')
      .send(largeBody);

    expect(response2.status).toBe(201);
    expect(response2.headers['idempotency-replayed']).toBe('true');
  });

  it('should handle Redis eviction race (key missing on replay)', async () => {
    const body = { foo: 'bar' };
    await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-evicted')
      .send(body);

    // Manually clear the store to simulate eviction
    store.clear();

    const response = await request(app)
      .post('/test')
      .set('Idempotency-Key', 'test-key-evicted')
      .send(body);

    // Should treat as a fresh request
    expect(response.status).toBe(201);
    expect(response.headers['idempotency-replayed']).toBe('false');
  });

  it('should isolate keys by tenant (tenant A vs tenant B)', async () => { await request(app).post('/test').set('Idempotency-Key', 'tenant-isolated').set('x-tenant-id', 'tenant-a').send({ foo: 'bar' }); const res2 = await request(app).post('/test').set('Idempotency-Key', 'tenant-isolated').set('x-tenant-id', 'tenant-b').send({ foo: 'baz' }); expect(res2.status).toBe(201); expect(res2.headers['idempotency-replayed']).toBe('false'); });

  it('should reject concurrent requests with 409', async () => { app.post('/delayed', async (req, res) => { await new Promise(r => setTimeout(r, 100)); res.status(201).json({ message: 'success' }); }); const req1 = request(app).post('/delayed').set('Idempotency-Key', 'concurrent-key').send({ foo: 'bar' }); const req2 = request(app).post('/delayed').set('Idempotency-Key', 'concurrent-key').send({ foo: 'bar' }); const [res1, res2] = await Promise.all([req1, req2]); expect([res1.status, res2.status].sort()).toEqual([201, 409]); });

  it('should release reservation on non-2xx response so key can be retried immediately', async () => {
    let attempts = 0;
    app.post('/flaky', (_req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.status(500).json({ error: 'temporary failure' });
        return;
      }
      res.status(201).json({ data: { ok: true } });
    });

    const first = await request(app)
      .post('/flaky')
      .set('Idempotency-Key', 'flaky-key')
      .send({ foo: 'bar' });
    expect(first.status).toBe(500);

    const second = await request(app)
      .post('/flaky')
      .set('Idempotency-Key', 'flaky-key')
      .send({ foo: 'bar' });
    expect(second.status).toBe(201);
    expect(second.headers['idempotency-replayed']).toBe('false');
  });
});
