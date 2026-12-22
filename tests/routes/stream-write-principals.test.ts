/**
 * Integration tests for principal-based stream writes (POST /api/streams, DELETE /api/streams/:id).
 *
 * Verifies:
 * - API-key-only create -> 201 and cancel -> 200
 * - JWT-only create -> 201
 * - API key lacking streams:write -> 403
 * - Both JWT and API key headers -> 400 AMBIGUOUS_CREDENTIALS
 * - Idempotency replay works for each principal type (`jwt:<address>` and `key:<keyId>`)
 *   without colliding across principal types.
 */

import request from 'supertest';
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { ApiKeyRecord } from '../../src/db/types.js';

const inMemoryKeys = new Map<string, ApiKeyRecord>();
const storedStreams = new Map<string, Record<string, unknown>>();
let streamCounter = 0;

vi.mock('../../src/db/repositories/apiKeyRepository.js', () => ({
  apiKeyRepository: {
    insert: vi.fn(async (record: ApiKeyRecord) => {
      inMemoryKeys.set(record.id, record);
    }),
    findActiveByPrefix: vi.fn(async (prefix: string) =>
      Array.from(inMemoryKeys.values()).filter((k) => k.prefix === prefix && k.active),
    ),
    getById: vi.fn(async (id: string) => inMemoryKeys.get(id)),
    rotate: vi.fn(),
    revoke: vi.fn(),
    listAll: vi.fn(async () => Array.from(inMemoryKeys.values())),
  },
}));

vi.mock('../../src/db/repositories/streamRepository.js', () => ({
  streamRepository: {
    getById: vi.fn(async (id: string) => storedStreams.get(id)),
    upsertStream: vi.fn(async (input: { id: string; sender_address: string; recipient_address: string }) => {
      const id = `${input.id}-${++streamCounter}`;
      const record = {
        id,
        sender_address: input.sender_address,
        recipient_address: input.recipient_address,
        amount: '1000',
        streamed_amount: '0',
        remaining_amount: '1000',
        rate_per_second: '10',
        start_time: 1000,
        end_time: 2000,
        status: 'active',
        contract_id: 'api-created',
        transaction_hash: 'a'.repeat(64),
        event_index: 0,
        created_at: '2024-01-01T00:00:00.000Z',
        updated_at: '2024-01-01T00:00:00.000Z',
      };
      storedStreams.set(id, record);
      return { created: true, stream: record };
    }),
    updateStream: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const existing = storedStreams.get(id);
      if (!existing) return undefined;
      const updated = { ...existing, ...patch };
      storedStreams.set(id, updated);
      return updated;
    }),
    findWithCursor: vi.fn(async () => ({ streams: [], hasMore: false })),
    countByStatus: vi.fn(async () => ({ active: 0, paused: 0, completed: 0, cancelled: 0 })),
  },
  StatusConflictError: class StatusConflictError extends Error {},
}));

vi.mock('../../src/lib/auditLog.js', () => ({
  recordAuditEvent: vi.fn(),
  recordAuditEventToDb: vi.fn(async () => {}),
}));

import { app } from '../../src/app.js';
import { initializeConfig } from '../../src/config/env.js';
import { generateToken } from '../../src/lib/auth.js';
import { createApiKey } from '../../src/lib/apiKey.js';
import { resetStreamIdempotencyStore } from '../../src/routes/streams/state.js';

const SENDER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const RECIPIENT = 'GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR';

const VALID_BODY = {
  sender: SENDER,
  recipient: RECIPIENT,
  depositAmount: '1000',
  ratePerSecond: '10',
  startTime: 1000,
  endTime: 2000,
};

describe('Stream write principals (requirePrincipal)', () => {
  let jwtToken: string;

  beforeAll(() => {
    initializeConfig();
    jwtToken = generateToken({ address: SENDER, role: 'operator' });
  });

  beforeEach(() => {
    inMemoryKeys.clear();
    storedStreams.clear();
    streamCounter = 0;
    resetStreamIdempotencyStore();
  });

  it('allows API-key-only create (201) and cancel (200) without a JWT', async () => {
    const apiKey = await createApiKey('s2s-writer', ['streams:write']);

    const createRes = await request(app)
      .post('/api/streams')
      .set('X-API-Key', apiKey.key)
      .set('Idempotency-Key', 'api-key-create-1')
      .send(VALID_BODY);

    expect(createRes.status).toBe(201);
    expect(createRes.body.success).toBe(true);
    const streamId = createRes.body.data.id as string;
    expect(streamId).toBeTruthy();

    const cancelRes = await request(app)
      .delete(`/api/streams/${streamId}`)
      .set('X-API-Key', apiKey.key);

    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.data.id).toBe(streamId);
  });

  it('allows JWT-only create (201)', async () => {
    const createRes = await request(app)
      .post('/api/streams')
      .set('Authorization', `Bearer ${jwtToken}`)
      .set('Idempotency-Key', 'jwt-create-1')
      .send(VALID_BODY);

    expect(createRes.status).toBe(201);
    expect(createRes.body.success).toBe(true);
  });

  it('rejects API key lacking streams:write with 403', async () => {
    const readOnlyKey = await createApiKey('s2s-reader', ['streams:read']);

    const res = await request(app)
      .post('/api/streams')
      .set('X-API-Key', readOnlyKey.key)
      .set('Idempotency-Key', 'readonly-create-1')
      .send(VALID_BODY);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('rejects both JWT and API key headers with 400 AMBIGUOUS_CREDENTIALS', async () => {
    const apiKey = await createApiKey('s2s-writer', ['streams:write']);

    const postRes = await request(app)
      .post('/api/streams')
      .set('Authorization', `Bearer ${jwtToken}`)
      .set('X-API-Key', apiKey.key)
      .set('Idempotency-Key', 'mixed-create-1')
      .send(VALID_BODY);

    expect(postRes.status).toBe(400);
    expect(postRes.body.error.code).toBe('AMBIGUOUS_CREDENTIALS');

    const delRes = await request(app)
      .delete('/api/streams/stream-123')
      .set('Authorization', `Bearer ${jwtToken}`)
      .set('X-API-Key', apiKey.key);

    expect(delRes.status).toBe(400);
    expect(delRes.body.error.code).toBe('AMBIGUOUS_CREDENTIALS');
  });

  it('replays idempotent creates per principal type and isolates JWT vs API-key namespaces', async () => {
    const apiKey = await createApiKey('s2s-writer', ['streams:write']);
    const sharedKey = 'shared-idempotency-key-1';

    // First create with API key
    const apiFirst = await request(app)
      .post('/api/streams')
      .set('X-API-Key', apiKey.key)
      .set('Idempotency-Key', sharedKey)
      .send(VALID_BODY);
    expect(apiFirst.status).toBe(201);
    expect(apiFirst.headers['idempotency-replayed']).toBe('false');

    // Replay with same API key -> replayed 201 with same stream id
    const apiReplay = await request(app)
      .post('/api/streams')
      .set('X-API-Key', apiKey.key)
      .set('Idempotency-Key', sharedKey)
      .send(VALID_BODY);
    expect(apiReplay.status).toBe(201);
    expect(apiReplay.headers['idempotency-replayed']).toBe('true');
    expect(apiReplay.body.data.id).toBe(apiFirst.body.data.id);

    // Same Idempotency-Key with JWT principal -> separate namespace, creates a new stream
    const jwtFirst = await request(app)
      .post('/api/streams')
      .set('Authorization', `Bearer ${jwtToken}`)
      .set('Idempotency-Key', sharedKey)
      .send(VALID_BODY);
    expect(jwtFirst.status).toBe(201);
    expect(jwtFirst.headers['idempotency-replayed']).toBe('false');
    expect(jwtFirst.body.data.id).not.toBe(apiFirst.body.data.id);

    // Replay with same JWT principal -> replayed 201 with JWT's stream id
    const jwtReplay = await request(app)
      .post('/api/streams')
      .set('Authorization', `Bearer ${jwtToken}`)
      .set('Idempotency-Key', sharedKey)
      .send(VALID_BODY);
    expect(jwtReplay.status).toBe(201);
    expect(jwtReplay.headers['idempotency-replayed']).toBe('true');
    expect(jwtReplay.body.data.id).toBe(jwtFirst.body.data.id);
  });
});
