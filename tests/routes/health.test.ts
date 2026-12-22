import { describe, it, expect } from 'vitest';
import request from 'supertest';
import express from 'express';
import { app } from '../../src/app.js';
import { healthRouter } from '../../src/routes/health.js';
import { HealthCheckManager, createBoundedHealthCheckManager } from '../../src/config/health.js';
import {
  createPostgresChecker,
  createRedisChecker,
  createStellarRpcChecker,
  createDisabledChecker,
} from '../../src/health/checkers.js';

function buildHealthApp(manager: HealthCheckManager) {
  const testApp = express();
  testApp.use(express.json());
  testApp.locals.healthManager = manager;
  testApp.use('/health', healthRouter);
  return testApp;
}

function buildWiredManager(clients: {
  postgresQuery?: () => Promise<unknown>;
  redisPing?: () => Promise<string>;
  ledgerSequence?: () => Promise<number>;
}) {
  return createBoundedHealthCheckManager({
    healthCheckTimeoutMs: 500,
    extraCheckers: [
      createPostgresChecker(() => ({ query: clients.postgresQuery ?? (async () => ({ rows: [] })) })),
      createRedisChecker(() => ({ ping: clients.redisPing ?? (async () => 'PONG') })),
      createStellarRpcChecker(() => ({
        getLatestLedger: async () => ({ sequence: await (clients.ledgerSequence ?? (async () => 100))() }),
      })),
    ],
  });
}

describe('health routes', () => {
  describe('GET /health', () => {
    it('returns status ok with service name', async () => {
      // /health uses the flat health-probe shape (not the success envelope)
      // so external monitors do not need to traverse `data.*`.
      const res = await request(app).get('/health');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('ok');
      expect(res.body.service).toBe('fluxora-backend');
      expect(res.body.timestamp).toBeTruthy();
    });

    it('returns a valid ISO timestamp', async () => {
      const res = await request(app).get('/health');
      const parsed = new Date(res.body.timestamp);
      expect(parsed.toISOString()).toBe(res.body.timestamp);
    });
  });

  describe('GET /', () => {
    it('returns API info', async () => {
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.name).toBe('Fluxora API');
      expect(res.body.data.version).toBe('0.1.0');
    });
  });

  describe('GET /health/ready — real checkers (issue #2133)', () => {
    it('default placeholder checkers report degraded, never healthy', async () => {
      const manager = createBoundedHealthCheckManager({ healthCheckTimeoutMs: 500 });
      const report = await manager.checkAll();

      expect(report.status).toBe('degraded');
      const byName = Object.fromEntries(report.dependencies.map((d) => [d.name, d.status]));
      expect(byName.postgres).toBe('degraded');
      expect(byName.redis).toBe('degraded');
      expect(byName.stellar_rpc).toBe('degraded');
    });

    it('returns 503 naming postgres when the pool query rejects', async () => {
      const manager = buildWiredManager({
        postgresQuery: async () => { throw new Error('connection refused postgresql://user:pass@db'); },
      });
      const res = await request(buildHealthApp(manager)).get('/health/ready');

      expect(res.status).toBe(503);
      expect(res.body.dependencies.postgres).toBe('unhealthy');
      expect(JSON.stringify(res.body)).not.toContain('user:pass');
    });

    it('returns 200 when all real checkers report healthy', async () => {
      const manager = buildWiredManager({});
      const res = await request(buildHealthApp(manager)).get('/health/ready');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('healthy');
      expect(res.body.dependencies).toMatchObject({
        postgres: 'healthy',
        redis: 'healthy',
        stellar_rpc: 'healthy',
      });
    });

    it('redis disabled checker reports degraded, not healthy', async () => {
      const manager = new HealthCheckManager();
      manager.registerChecker(createDisabledChecker('redis', { timeoutMs: 500 }));
      manager.registerChecker({ name: 'postgres', async check() { return { latency: 1 }; } });
      manager.registerChecker({ name: 'stellar_rpc', async check() { return { latency: 1 }; } });
      const res = await request(buildHealthApp(manager)).get('/health/ready');

      expect(res.status).toBe(503);
      expect(res.body.dependencies.redis).toBe('degraded');
    });
  });
});
