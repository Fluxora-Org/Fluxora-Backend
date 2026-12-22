import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { app } from '../../src/app.js';
import { streamRepository, StatusConflictError } from '../../src/db/repositories/streamRepository.js';
import { PoolExhaustedError } from '../../src/db/pool.js';
import { _resetForTest, _setReindexRunnerForTest } from '../../src/state/adminState.js';
import { timedReindexRunner } from '../helpers/fakeReindexRunner.js';
import { _resetAuditLog, getAuditEntries } from '../../src/lib/auditLog.js';
import { logger } from '../../src/lib/logger.js';
import { generateToken } from '../../src/lib/auth.js';

const ADMIN_KEY = 'test-admin-key-for-routes';

/**
 * `/api/admin` sits behind protectRouter's JWT `authenticate` step, which runs
 * before `requireAdminAuth`, so requests authenticate with an admin JWT.
 */
function authed(req: request.Test): request.Test {
  const token = generateToken({ address: 'addr-admin', role: 'admin' });
  return req.set('Authorization', `Bearer ${token}`);
}

describe('POST /api/admin/streams/bulk-actions', () => {
  let originalKey: string | undefined;

  beforeEach(() => {
    originalKey = process.env.ADMIN_API_KEY;
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    _resetForTest();
    _resetAuditLog();
    vi.restoreAllMocks();
    _setReindexRunnerForTest(timedReindexRunner());
  });

  afterEach(() => {
    _setReindexRunnerForTest(null);
    _resetForTest();
    if (originalKey !== undefined) {
      process.env.ADMIN_API_KEY = originalKey;
    } else {
      delete process.env.ADMIN_API_KEY;
    }
  });

  it('rejects unauthenticated requests', async () => {
    const res = await request(app).post('/api/admin/streams/bulk-actions').send({ batch: [] });
    expect(res.status).toBe(401);
  });

  it('validates request payload structure', async () => {
    const res = await authed(
      request(app).post('/api/admin/streams/bulk-actions').send({ batch: [{ action: 'pause' }] }) // missing streamId
    );
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toMatch(/validation/i);
  });

  it('validates max batch size', async () => {
    const batch = Array(501).fill({ streamId: 's', action: 'pause' });
    const res = await authed(
      request(app).post('/api/admin/streams/bulk-actions').send({ batch })
    );
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/validation/i);
  });

  it('applies batch operations and reports partial failures', async () => {
    // Mock the streamRepository.updateStream method
    const mockUpdateStream = vi.spyOn(streamRepository, 'updateStream');
    
    // Setup mock so it succeeds for 'stream-1' and fails for 'stream-2'
    mockUpdateStream.mockImplementation(async (id, input) => {
      if (id === 'stream-2') {
        throw new Error('Stream not found');
      }
      return {} as any;
    });
    // stream-3's contract is looked up so its events can be replayed.
    vi.spyOn(streamRepository, 'getById').mockImplementation(async (id) =>
      id === 'stream-3' ? ({ id, contract_id: 'CSTREAM3' } as any) : undefined,
    );

    const batch = [
      { streamId: 'stream-1', action: 'pause' },
      { streamId: 'stream-2', action: 'cancel' },
      { streamId: 'stream-3', action: 'reindex', ledger: 4 },
    ];

    const res = await authed(
      request(app).post('/api/admin/streams/bulk-actions').send({ batch })
    );

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.successCount).toBe(2);
    expect(res.body.data.failureCount).toBe(1);
    
    expect(res.body.data.results).toEqual([
      { streamId: 'stream-1', action: 'pause', status: 'success' },
      {
        streamId: 'stream-2',
        action: 'cancel',
        status: 'failed',
        error: { code: 'NOT_FOUND', message: 'Stream not found.' },
      },
      { streamId: 'stream-3', action: 'reindex', status: 'success' },
    ]);

    expect(mockUpdateStream).toHaveBeenCalledWith('stream-1', { status: 'paused' }, expect.any(String));
    expect(mockUpdateStream).toHaveBeenCalledWith('stream-2', { status: 'cancelled' }, expect.any(String));

    const auditEntries = getAuditEntries().filter((e) => e.action === 'ADMIN_BULK_ACTION');
    expect(auditEntries).toHaveLength(4); // 3 per-item + 1 batch summary
    expect(auditEntries.slice(0, 3).map((e) => ({
      resourceType: e.resourceType,
      resourceId: e.resourceId,
      meta: e.meta,
    }))).toEqual([
      {
        resourceType: 'stream',
        resourceId: 'stream-1',
        meta: { action: 'pause', streamId: 'stream-1', outcome: 'success' },
      },
      {
        resourceType: 'stream',
        resourceId: 'stream-2',
        meta: { action: 'cancel', streamId: 'stream-2', outcome: 'failed', errorCode: 'NOT_FOUND' },
      },
      {
        resourceType: 'stream',
        resourceId: 'stream-3',
        meta: { action: 'reindex', streamId: 'stream-3', outcome: 'success' },
      },
    ]);
    expect(auditEntries[3]).toMatchObject({
      resourceType: 'stream_batch',
      resourceId: 'bulk',
      meta: { batchSize: 3, successCount: 2, failureCount: 1 },
    });
  });

  it('requires a ledger for reindex items', async () => {
    const res = await authed(
      request(app)
        .post('/api/admin/streams/bulk-actions')
        .send({ batch: [{ streamId: 'stream-3', action: 'reindex' }] })
    );
    expect(res.status).toBe(400);
  });

  it('reports a reindex item as failed when its stream does not exist', async () => {
    vi.spyOn(streamRepository, 'getById').mockResolvedValue(undefined);
    const res = await authed(
      request(app)
        .post('/api/admin/streams/bulk-actions')
        .send({ batch: [{ streamId: 'ghost', action: 'reindex', ledger: 1 }] })
    );
    expect(res.status).toBe(200);
    expect(res.body.data.results).toEqual([
      {
        streamId: 'ghost',
        action: 'reindex',
        status: 'failed',
        error: { code: 'NOT_FOUND', message: 'Stream not found.' },
      },
    ]);
    expect(JSON.stringify(res.body)).not.toContain('Stream ghost not found');
  });

  it('maps known error types to safe error codes and never leaks raw exception text', async () => {
    const loggerErrorSpy = vi.spyOn(logger, 'error');
    const rawPgError = 'duplicate key value violates unique constraint "streams_pkey" on table "streams" (id=internal-999)';

    vi.spyOn(streamRepository, 'updateStream').mockImplementation(async (id) => {
      if (id === 'stream-conflict') {
        throw new StatusConflictError('Cannot transition from cancelled to paused for internal_id=42');
      }
      if (id === 'stream-pool') {
        throw new PoolExhaustedError('Pool queue limit 100 exceeded on host 10.0.0.5');
      }
      if (id === 'stream-internal') {
        throw new Error(rawPgError);
      }
      return {} as any;
    });

    const res = await authed(
      request(app)
        .post('/api/admin/streams/bulk-actions')
        .send({
          batch: [
            { streamId: 'stream-conflict', action: 'pause' },
            { streamId: 'stream-pool', action: 'cancel' },
            { streamId: 'stream-internal', action: 'pause' },
          ],
        })
    );

    expect(res.status).toBe(200);
    expect(res.body.data.successCount).toBe(0);
    expect(res.body.data.failureCount).toBe(3);
    expect(res.body.data.results).toEqual([
      {
        streamId: 'stream-conflict',
        action: 'pause',
        status: 'failed',
        error: { code: 'CONFLICT', message: 'Stream status conflict.' },
      },
      {
        streamId: 'stream-pool',
        action: 'cancel',
        status: 'failed',
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Service temporarily unavailable. Please try again later.',
        },
      },
      {
        streamId: 'stream-internal',
        action: 'pause',
        status: 'failed',
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An internal error occurred while processing this item.',
        },
      },
    ]);

    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('internal_id=42');
    expect(serialized).not.toContain('10.0.0.5');
    expect(serialized).not.toContain('streams_pkey');
    expect(serialized).not.toContain(rawPgError);

    expect(loggerErrorSpy).toHaveBeenCalledTimes(3);
    expect(loggerErrorSpy).toHaveBeenCalledWith(
      'Admin bulk action item failed',
      expect.any(String),
      expect.objectContaining({
        streamId: 'stream-internal',
        action: 'pause',
        errorCode: 'INTERNAL_ERROR',
        rawError: rawPgError,
      })
    );
  });
});
