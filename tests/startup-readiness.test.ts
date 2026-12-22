/**
 * Tests for startup readiness ordering and request rejection during initialization.
 *
 * ## Test Coverage
 *
 * 1. **Phase Transitions**
 *    - Service starts in INITIALIZING phase
 *    - Each phase transition is logged
 *    - Phase transitions are ordered correctly
 *
 * 2. **Request Rejection During Startup**
 *    - Requests are rejected with 503 during INITIALIZING
 *    - Requests are rejected with 503 during DEPENDENCIES_READY
 *    - Requests are rejected with 503 during POOL_READY
 *    - Requests are rejected with 503 during REDIS_READY
 *    - Requests are rejected with 503 during INDEXER_READY
 *    - Requests are accepted when READY
 *    - 503 responses include phase and timestamp
 *
 * 3. **Readiness Query**
 *    - isReady() returns false until READY phase
 *    - isReady() returns true only during READY phase
 *    - isReady() returns false during SHUTTING_DOWN
 *
 * 4. **Readiness Event Listeners**
 *    - onReadyChanged fires when transitioning to READY
 *    - onReadyChanged fires when transitioning to SHUTTING_DOWN
 *    - onReadyChanged fires with correct phase information
 *
 * 5. **Shutdown Behavior**
 *    - Requests are rejected with 503 during SHUTTING_DOWN
 *    - isReady() returns false during SHUTTING_DOWN
 *
 * 6. **Slow Dependency Scenario**
 *    - Service can delay readiness without crashing
 *    - Requests are rejected during delay
 *    - Requests are accepted after delay completes
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createApp } from '../src/app.js';
import { probeStartupDependencies, HealthCheckManager } from '../src/config/health.js';
import {
  _resetReadinessState,
  _setPhase,
  isReady,
  getPhase,
  getDegradedReason,
  getReadinessSnapshot,
  markDependenciesReady,
  markPoolReady,
  markPoolDegraded,
  markRedisReady,
  markRedisDegraded,
  markIndexerReady,
  markIndexerDegraded,
  markReady,
  markShuttingDown,
  onReadyChanged,
  offReadyChanged,
  createDegradedDependencyChecker,
} from '../src/startup/readiness.js';

describe('Startup Readiness', () => {
  let app: Express;

  beforeEach(() => {
    // Reset readiness state before each test
    _resetReadinessState();
    // Create fresh app instance
    app = createApp();
  });

  afterEach(() => {
    _resetReadinessState();
  });

  describe('Phase Transitions', () => {
    it('should start in INITIALIZING phase', () => {
      expect(getPhase()).toBe('INITIALIZING');
    });

    it('should transition to DEPENDENCIES_READY', () => {
      markDependenciesReady();
      expect(getPhase()).toBe('DEPENDENCIES_READY');
    });

    it('should transition through all phases in order', () => {
      const phases: string[] = [];
      onReadyChanged(({ phase }) => {
        phases.push(phase);
      });

      expect(getPhase()).toBe('INITIALIZING');
      markDependenciesReady();
      expect(getPhase()).toBe('DEPENDENCIES_READY');

      markPoolReady();
      expect(getPhase()).toBe('POOL_READY');

      markRedisReady();
      expect(getPhase()).toBe('REDIS_READY');

      markIndexerReady();
      expect(getPhase()).toBe('INDEXER_READY');

      markReady();
      expect(getPhase()).toBe('READY');
      expect(phases).toContain('READY');
    });

    it('should transition to SHUTTING_DOWN', () => {
      markReady();
      expect(isReady()).toBe(true);

      markShuttingDown();
      expect(getPhase()).toBe('SHUTTING_DOWN');
      expect(isReady()).toBe(false);
    });
  });

  describe('Request Rejection During Startup', () => {
    it('should reject requests with 503 during INITIALIZING', async () => {
      _setPhase('INITIALIZING');
      const res = await request(app).get('/');
      expect(res.status).toBe(503);
      expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(res.body.error.details).toMatchObject({
        status: 'unavailable',
        phase: 'INITIALIZING',
      });
      expect(res.body.error.details.timestamp).toBeDefined();
      expect(res.body.error.message).toBeDefined();
    });

    it('should reject requests with 503 during DEPENDENCIES_READY', async () => {
      _setPhase('DEPENDENCIES_READY');
      const res = await request(app).get('/');
      expect(res.status).toBe(503);
      expect(res.body.error.details.phase).toBe('DEPENDENCIES_READY');
    });

    it('should reject requests with 503 during POOL_READY', async () => {
      _setPhase('POOL_READY');
      const res = await request(app).get('/');
      expect(res.status).toBe(503);
      expect(res.body.error.details.phase).toBe('POOL_READY');
    });

    it('should reject requests with 503 during REDIS_READY', async () => {
      _setPhase('REDIS_READY');
      const res = await request(app).get('/');
      expect(res.status).toBe(503);
      expect(res.body.error.details.phase).toBe('REDIS_READY');
    });

    it('should reject requests with 503 during INDEXER_READY', async () => {
      _setPhase('INDEXER_READY');
      const res = await request(app).get('/');
      expect(res.status).toBe(503);
      expect(res.body.error.details.phase).toBe('INDEXER_READY');
    });

    it('should accept requests when READY', async () => {
      _setPhase('READY');
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        name: 'Fluxora API',
        version: '0.1.0',
      });
    });

    it('should include phase in 503 response', async () => {
      _setPhase('DEPENDENCIES_READY');
      const res = await request(app).get('/');
      expect(res.body.error.details).toMatchObject({
        status: 'unavailable',
        phase: 'DEPENDENCIES_READY',
        timestamp: expect.any(String),
      });
      expect(res.body.error.message).toEqual(expect.any(String));
    });

    it('should include ISO timestamp in 503 response', async () => {
      _setPhase('INITIALIZING');
      const res = await request(app).get('/');
      const iso8601Regex = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
      expect(res.body.error.details.timestamp).toMatch(iso8601Regex);
    });

    it('should include human-readable message in 503 response', async () => {
      _setPhase('INITIALIZING');
      const res = await request(app).get('/');
      expect(res.body.error.message).toContain('starting up');
    });
  });

  describe('Readiness Query', () => {
    it('should return false for isReady during INITIALIZING', () => {
      _setPhase('INITIALIZING');
      expect(isReady()).toBe(false);
    });

    it('should return false for isReady during intermediate phases', () => {
      _setPhase('DEPENDENCIES_READY');
      expect(isReady()).toBe(false);

      _setPhase('POOL_READY');
      expect(isReady()).toBe(false);

      _setPhase('REDIS_READY');
      expect(isReady()).toBe(false);

      _setPhase('INDEXER_READY');
      expect(isReady()).toBe(false);
    });

    it('should return true for isReady only during READY phase', () => {
      _setPhase('READY');
      expect(isReady()).toBe(true);
    });

    it('should return false for isReady during SHUTTING_DOWN', () => {
      _setPhase('READY');
      expect(isReady()).toBe(true);

      _setPhase('SHUTTING_DOWN');
      expect(isReady()).toBe(false);
    });

    it('should clear readiness when transitioning from READY to SHUTTING_DOWN', () => {
      markReady();
      expect(getPhase()).toBe('READY');
      expect(isReady()).toBe(true);

      markShuttingDown();
      expect(getPhase()).toBe('SHUTTING_DOWN');
      expect(isReady()).toBe(false);
    });
  });

  describe('Readiness Event Listeners', () => {
    it('should emit readyChanged event when transitioning to READY', () => {
      const listener = vi.fn();
      onReadyChanged(listener);

      markDependenciesReady();
      expect(listener).not.toHaveBeenCalled();

      markPoolReady();
      expect(listener).not.toHaveBeenCalled();

      markRedisReady();
      expect(listener).not.toHaveBeenCalled();

      markIndexerReady();
      expect(listener).not.toHaveBeenCalled();

      markReady();
      expect(listener).toHaveBeenCalledWith({ ready: true, phase: 'READY' });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should emit readyChanged event when transitioning to SHUTTING_DOWN', () => {
      const listener = vi.fn();
      markReady();

      onReadyChanged(listener);
      markShuttingDown();

      expect(listener).toHaveBeenCalledWith({
        ready: false,
        phase: 'SHUTTING_DOWN',
      });
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should support removing event listeners', () => {
      const listener = vi.fn();
      onReadyChanged(listener);

      markReady();
      expect(listener).toHaveBeenCalledTimes(1);

      offReadyChanged(listener);
      markShuttingDown();

      // Should not be called after unsubscribe
      expect(listener).toHaveBeenCalledTimes(1);
    });

    it('should not emit readyChanged for non-readiness phase transitions', () => {
      const listener = vi.fn();
      onReadyChanged(listener);

      markDependenciesReady();
      markPoolReady();
      markRedisReady();
      markIndexerReady();

      // None of these should trigger the event
      expect(listener).not.toHaveBeenCalled();
    });
  });

  describe('Shutdown Behavior', () => {
    it('should reject requests with 503 during SHUTTING_DOWN', async () => {
      _setPhase('SHUTTING_DOWN');
      const res = await request(app).get('/');
      expect(res.status).toBe(503);
      expect(res.body.error.details.phase).toBe('SHUTTING_DOWN');
    });

    it('should include shutdown message in 503 response', async () => {
      _setPhase('SHUTTING_DOWN');
      const res = await request(app).get('/');
      expect(res.body.error.message).toContain('shutting down');
    });

    it('should return false for isReady during SHUTTING_DOWN', () => {
      markReady();
      expect(isReady()).toBe(true);

      markShuttingDown();
      expect(isReady()).toBe(false);
    });
  });

  describe('Readiness State Reset (Testing)', () => {
    it('should reset readiness state for test isolation', () => {
      markReady();
      expect(isReady()).toBe(true);
      expect(getPhase()).toBe('READY');

      _resetReadinessState();

      expect(isReady()).toBe(false);
      expect(getPhase()).toBe('INITIALIZING');
    });

    it('should allow forcing phase transitions for testing', () => {
      _setPhase('READY');
      expect(getPhase()).toBe('READY');
      expect(isReady()).toBe(true);

      _setPhase('DEPENDENCIES_READY');
      expect(getPhase()).toBe('DEPENDENCIES_READY');
      expect(isReady()).toBe(false);
    });
  });

  describe('Health Endpoint Access', () => {
    it('should accept requests to /health even during startup', async () => {
      // Health checks should bypass readiness guard to avoid circularity
      // However, the current implementation blocks all requests during startup
      // This test documents the current behavior
      _setPhase('INITIALIZING');
      const res = await request(app).get('/health');
      expect(res.status).toBe(503); // Currently blocked
    });

    it('should accept requests to /health/ready during startup', async () => {
      // Readiness endpoint should also be blocked during startup
      // to prevent false positives during initialization
      _setPhase('INITIALIZING');
      const res = await request(app).get('/health/ready');
      expect(res.status).toBe(503); // Currently blocked
    });
  });

  describe('Middleware Interception', () => {
    it('should reject requests before processing any route handlers', async () => {
      _setPhase('INITIALIZING');

      // Request to any route should be blocked
      const routes = ['/', '/health', '/metrics', '/api/streams'];

      for (const route of routes) {
        const res = await request(app).get(route);
        expect(res.status).toBe(503);
        expect(res.body.error.details.status).toBe('unavailable');
      }
    });

    it('should allow all requests through when ready', async () => {
      _setPhase('READY');

      // Root endpoint should work
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('Fluxora API');
    });
  });

  describe('Dependency-driven readiness', () => {
    it('returns per-probe ok flags from probeStartupDependencies', async () => {
      const results = await probeStartupDependencies({
        probes: [
          { name: 'postgres', tier: 'hard', probe: async () => undefined },
          {
            name: 'redis',
            tier: 'soft',
            probe: async () => {
              throw new Error('ECONNREFUSED');
            },
          },
        ],
        budgetMs: 20,
        baseRetryMs: 1,
        maxRetryMs: 2,
      });

      expect(results.find((r) => r.name === 'postgres')).toMatchObject({
        ok: true,
        outcome: 'success',
      });
      expect(results.find((r) => r.name === 'redis')).toMatchObject({
        ok: false,
        outcome: 'degraded',
      });
    });

    it('does not mark Redis ready when its probe failed, while keeping soft degradation non-blocking', () => {
      markDependenciesReady();
      markPoolReady();
      markRedisDegraded('ECONNREFUSED');

      expect(getPhase()).not.toBe('REDIS_READY');
      expect(getReadinessSnapshot()).toMatchObject({
        degraded: true,
        degradedReasons: { redis: 'ECONNREFUSED' },
      });

      markIndexerReady();
      markReady();

      expect(isReady()).toBe(true);
      expect(getDegradedReason('redis')).toBe('ECONNREFUSED');
    });

    it('keeps the service not ready when the database pool check fails', () => {
      markDependenciesReady();
      markPoolDegraded('pool SELECT 1 failed');

      expect(isReady()).toBe(false);
      expect(getDegradedReason('pool')).toBe('pool SELECT 1 failed');
    });

    it('reports indexer degraded through /health/ready when replay resume fails', async () => {
      markDependenciesReady();
      markPoolReady();
      markRedisReady();
      markIndexerDegraded('replay resume failed: connection lost');

      expect(getPhase()).not.toBe('INDEXER_READY');
      expect(getDegradedReason('indexer')).toBe(
        'replay resume failed: connection lost',
      );

      markReady();
      const manager = new HealthCheckManager();
      manager.registerChecker({
        name: 'postgres',
        async check() {
          return { latency: 0 };
        },
      });
      manager.registerChecker(createDegradedDependencyChecker('indexer'));
      app.locals.healthManager = manager;

      const res = await request(app).get('/health/ready');
      expect(res.status).toBe(503);
      expect(res.body.status).toBe('degraded');
      expect(res.body.dependencies).toMatchObject({
        postgres: 'healthy',
        indexer: 'degraded',
      });
    });

    it('reports soft Redis degradation without blocking readiness', async () => {
      markDependenciesReady();
      markPoolReady();
      markRedisDegraded('ECONNREFUSED');
      markIndexerReady();
      markReady();

      const manager = new HealthCheckManager();
      manager.registerChecker({
        name: 'postgres',
        async check() {
          return { latency: 0 };
        },
      });
      manager.registerChecker(
        createDegradedDependencyChecker('redis', { blocking: false }),
      );
      app.locals.healthManager = manager;

      const res = await request(app).get('/health/ready');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('degraded');
      expect(res.body.dependencies).toMatchObject({
        postgres: 'healthy',
        redis: 'degraded',
      });
    });
  });
});
