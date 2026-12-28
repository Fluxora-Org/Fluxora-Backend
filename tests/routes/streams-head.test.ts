import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import request from 'supertest';
import express from 'express';

const mockGetById = vi.fn();
const mockExistsById = vi.fn();
const mockFindRecordByRawKey = vi.fn();

vi.mock('../../src/db/repositories/streamRepository.js', () => ({
  streamRepository: {
    getById:        (...a: unknown[]) => mockGetById(...a),
    existsById:     (...a: unknown[]) => mockExistsById(...a),
    findWithCursor: vi.fn(),
    upsertStream:   vi.fn(),
    updateStream:   vi.fn(),
    countByStatus:  vi.fn().mockResolvedValue({ active: 0, paused: 0, completed: 0, cancelled: 0 }),
  },
}));

vi.mock('../../src/lib/apiKey.js', () => ({
  getApiKeyFromRequest: (headers: Record<string, string | string[] | undefined>) => {
    const val = headers['x-api-key'];
    return typeof val === 'string' ? val : undefined;
  },
  findRecordByRawKey: (...a: unknown[]) => mockFindRecordByRawKey(...a),
}));

vi.mock('../../src/db/pool.js', () => ({
  getPool:            vi.fn(() => ({})),
  query:              vi.fn(),
  PoolExhaustedError: class PoolExhaustedError extends Error {
    constructor() { super('pool exhausted'); this.name = 'PoolExhaustedError'; }
  },
}));

import { streamsRouter } from '../../src/routes/streams.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { initializeConfig } from '../../src/config/env.js';

initializeConfig();

const VALID_API_KEY = 'valid-read-key';
const NO_SCOPE_API_KEY = 'write-only-key';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/streams', streamsRouter);
  app.use(errorHandler);
  return app;
}

function makeRecord(overrides: Record<string, unknown> = {}) {
  return {
    id:                'stream-abc123-0',
    sender_address:    'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
    recipient_address: 'GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR',
    amount:            '1000',
    streamed_amount:   '0',
    remaining_amount:  '1000',
    rate_per_second:   '10',
    start_time:        1700000000,
    end_time:          0,
    status:            'active',
    contract_id:       'api-created',
    transaction_hash:  'a'.repeat(64),
    event_index:       0,
    created_at:        '2024-01-01T00:00:00.000Z',
    updated_at:        '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('HEAD /api/streams/:id', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    vi.clearAllMocks();
    app = makeApp();
    mockGetById.mockResolvedValue(makeRecord());
    mockExistsById.mockResolvedValue({
      updated_at: '2024-01-01T00:00:00.000Z',
    });
    mockFindRecordByRawKey.mockImplementation(async (rawKey: string) => {
      if (rawKey === VALID_API_KEY) {
        return { id: 'key-read', active: true, scopes: ['streams:read'] };
      }
      if (rawKey === NO_SCOPE_API_KEY) {
        return { id: 'key-write', active: true, scopes: ['streams:write'] };
      }
      return null;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 401 with no body and leaks no cache validators when unauthenticated', async () => {
    const res = await request(app).head('/api/streams/stream-abc123-0');

    expect(res.status).toBe(401);
    expect(res.text ?? '').toBe('');
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['last-modified']).toBeUndefined();
    expect(mockExistsById).not.toHaveBeenCalled();
  });

  it('returns 403 with no body when the API key lacks streams:read', async () => {
    const res = await request(app)
      .head('/api/streams/stream-abc123-0')
      .set('x-api-key', NO_SCOPE_API_KEY);

    expect(res.status).toBe(403);
    expect(res.text ?? '').toBe('');
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['last-modified']).toBeUndefined();
    expect(mockExistsById).not.toHaveBeenCalled();
  });

  it('returns 200 with cache validators for an existing stream with streams:read', async () => {
    const res = await request(app)
      .head('/api/streams/stream-abc123-0')
      .set('x-api-key', VALID_API_KEY);

    expect(res.status).toBe(200);
    expect(res.headers.etag).toMatch(/^W\/"/);
    expect(res.headers['last-modified']).toBe('Mon, 01 Jan 2024 00:00:00 GMT');
    expect(res.text ?? '').toBe('');
    expect(mockExistsById).toHaveBeenCalledWith('stream-abc123-0');
    expect(mockGetById).not.toHaveBeenCalled();
  });

  it('returns 404 when the stream does not exist', async () => {
    mockExistsById.mockResolvedValue(undefined);

    const res = await request(app)
      .head('/api/streams/does-not-exist')
      .set('x-api-key', VALID_API_KEY);

    expect(res.status).toBe(404);
    expect(res.headers.etag).toBeUndefined();
    expect(res.headers['last-modified']).toBeUndefined();
  });

  it('shares stream metadata with GET during concurrent lookups', async () => {
    mockExistsById.mockResolvedValue({
      updated_at: '2024-01-01T00:00:00.000Z',
    });
    mockGetById.mockResolvedValue(makeRecord({ status: 'completed' }));

    const [headRes, getRes] = await Promise.all([
      request(app).head('/api/streams/stream-abc123-0').set('x-api-key', VALID_API_KEY),
      request(app).get('/api/streams/stream-abc123-0').set('x-api-key', VALID_API_KEY),
    ]);

    expect(headRes.status).toBe(200);
    expect(getRes.status).toBe(200);
    expect(headRes.headers.etag).toBe(getRes.headers.etag);
    expect(headRes.headers['last-modified']).toBe(getRes.headers['last-modified']);
  });

  it('returns 503 when the repository pool is exhausted', async () => {
    const { PoolExhaustedError } = await import('../../src/db/pool.js');
    mockExistsById.mockRejectedValue(new PoolExhaustedError());

    const res = await request(app)
      .head('/api/streams/stream-x')
      .set('x-api-key', VALID_API_KEY);

    expect(res.status).toBe(503);
  });
});
