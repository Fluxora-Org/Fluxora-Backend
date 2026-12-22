/**
 * Integration tests for GET /api/audit — durable-table pagination, cursor
 * handling and sensitive field redaction.
 *
 * The listing now reads `audit_logs` through `auditRepository.listFiltered`
 * (issue #2098); these tests mock the repository with an in-memory fake that
 * mirrors the SQL semantics (same filter fields, `seq ASC` order, keyset
 * `afterSeq`, legacy `offset`) so route behaviour is tested without Postgres.
 *
 * Covers:
 *  - Unauthenticated request returns 401
 *  - limit/offset validation (0, >100, negative, non-numeric → 400)
 *  - Cursor pagination: next_cursor walks the full set with no overlap
 *  - Cursor tampering / cross-filter replay → 400
 *  - offset kept working, flagged deprecated; offset+cursor → 400
 *  - PoolExhaustedError → 503
 *  - No RESTRICTED field names (authToken, authorization, x-api-key) appear in
 *    any `meta` value — the most critical security assertion in this suite.
 */

import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { auditRouter } from '../../src/routes/audit.js';
import {
  auditRepository,
  type AuditListOptions,
  type AuditLogFilter,
  type AuditLogRow,
} from '../../src/db/repositories/auditRepository.js';
import { PoolExhaustedError } from '../../src/db/pool.js';
import { correlationIdMiddleware } from '../../src/middleware/correlationId.js';
import { errorHandler } from '../../src/middleware/errorHandler.js';
import { initializeConfig } from '../../src/config/env.js';
import { generateToken } from '../../src/lib/auth.js';

vi.mock('../../src/redis/jwtRevocationStore.js', () => ({
  isRevoked: vi.fn().mockResolvedValue(false),
}));

// ── Fake repository ───────────────────────────────────────────────────────────

let rows: AuditLogRow[] = [];

function makeRow(i: number, overrides: Partial<AuditLogRow> = {}): AuditLogRow {
  return {
    id: String(i + 1),
    seq: String(i + 1),
    timestamp: `2026-03-01T10:${String(i).padStart(2, '0')}:00.000Z`,
    action: 'STREAM_CREATED',
    resourceType: 'stream',
    resourceId: `stream-${i}`,
    correlationId: null,
    meta: null,
    ...overrides,
  };
}

function applyFilter(all: AuditLogRow[], filter: AuditLogFilter): AuditLogRow[] {
  return all
    .filter((r) => filter.actor === undefined || r.meta?.['actor'] === filter.actor)
    .filter((r) => filter.action === undefined || r.action === filter.action)
    .filter((r) => filter.resourceType === undefined || r.resourceType === filter.resourceType)
    .filter((r) => filter.resourceId === undefined || r.resourceId === filter.resourceId)
    .filter((r) => filter.dateFrom === undefined || r.timestamp >= filter.dateFrom)
    .filter((r) => filter.dateTo === undefined || r.timestamp <= filter.dateTo)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

function installFakeRepository(): void {
  vi.spyOn(auditRepository, 'listFiltered').mockImplementation(
    async (filter: AuditLogFilter = {}, opts: AuditListOptions) => {
      let result = applyFilter(rows, filter);
      if (opts.afterSeq !== undefined) {
        result = result.filter((r) => Number(r.seq) > Number(opts.afterSeq));
      }
      if (opts.offset !== undefined) result = result.slice(opts.offset);
      return result.slice(0, opts.limit);
    },
  );
  vi.spyOn(auditRepository, 'countFiltered').mockImplementation(
    async (filter: AuditLogFilter = {}) => applyFilter(rows, filter).length,
  );
}

function seedEntries(n: number, metaOverride?: Record<string, unknown>): void {
  rows = Array.from({ length: n }, (_, i) =>
    makeRow(i, metaOverride === undefined ? {} : { meta: metaOverride }),
  );
}

// ── Config & token setup ──────────────────────────────────────────────────────

let authToken: string;

beforeAll(() => {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = 'a-very-long-secret-key-for-testing-only-12345';
  initializeConfig();
  authToken = generateToken({ address: 'GTEST', role: 'operator' });
});

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use(correlationIdMiddleware);
  app.use('/api/audit', auditRouter);
  app.use(errorHandler);
  return app;
}

function authed(req: request.Test): request.Test {
  return req.set('Authorization', `Bearer ${authToken}`);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GET /api/audit — authentication', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    vi.restoreAllMocks();
    rows = [];
    installFakeRepository();
    app = makeApp();
  });

  it('returns 401 when no Authorization header is provided', async () => {
    await request(app).get('/api/audit').expect(401);
  });

  it('returns 401 when Authorization header is malformed', async () => {
    await request(app).get('/api/audit').set('Authorization', 'NotBearer token').expect(401);
  });

  it('returns 200 with a valid bearer token', async () => {
    await authed(request(app).get('/api/audit')).expect(200);
  });
});

describe('GET /api/audit — pagination parameter validation', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    vi.restoreAllMocks();
    rows = [];
    installFakeRepository();
    app = makeApp();
  });

  it.each([
    ['limit=0', 'limit=0'],
    ['limit=9999 (exceeds maximum of 100)', 'limit=9999'],
    ['limit=101 (just above maximum)', 'limit=101'],
    ['limit=-1 (negative)', 'limit=-1'],
    ['non-numeric limit', 'limit=abc'],
    ['offset=-1 (negative)', 'offset=-1'],
    ['non-numeric offset', 'offset=abc'],
  ])('returns 400 for %s', async (_label, qs) => {
    const res = await authed(request(app).get(`/api/audit?${qs}`)).expect(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('accepts limit=1 (minimum boundary)', async () => {
    await authed(request(app).get('/api/audit?limit=1')).expect(200);
  });

  it('accepts limit=100 (maximum boundary)', async () => {
    await authed(request(app).get('/api/audit?limit=100')).expect(200);
  });

  it('accepts offset=0 (minimum boundary)', async () => {
    await authed(request(app).get('/api/audit?offset=0')).expect(200);
  });

  it('rejects combining cursor and offset', async () => {
    seedEntries(5);
    const first = await authed(request(app).get('/api/audit?limit=2')).expect(200);
    const cursor = first.body.data.next_cursor as string;
    const res = await authed(
      request(app).get(`/api/audit?limit=2&offset=2&cursor=${encodeURIComponent(cursor)}`),
    ).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a malformed date bound instead of silently mis-ranging', async () => {
    const res = await authed(request(app).get('/api/audit?dateFrom=2026-02-31T00:00:00.000Z')).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('GET /api/audit — pagination behaviour', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    vi.restoreAllMocks();
    installFakeRepository();
    app = makeApp();
    seedEntries(25);
  });

  it('returns at most `limit` entries when limit=10', async () => {
    const res = await authed(request(app).get('/api/audit?limit=10&offset=0')).expect(200);
    expect(res.body.data.entries.length).toBe(10);
  });

  it('total always reflects the full matching count regardless of limit/offset', async () => {
    const res = await authed(request(app).get('/api/audit?limit=5&offset=0')).expect(200);
    expect(res.body.data.total).toBe(25);
  });

  it('offset skips the correct number of entries and is flagged deprecated', async () => {
    const page1 = await authed(request(app).get('/api/audit?limit=5&offset=0')).expect(200);
    const page2 = await authed(request(app).get('/api/audit?limit=5&offset=5')).expect(200);
    const p1Ids = page1.body.data.entries.map((e: { resourceId: string }) => e.resourceId);
    const p2Ids = page2.body.data.entries.map((e: { resourceId: string }) => e.resourceId);
    expect(p1Ids.filter((id: string) => p2Ids.includes(id))).toHaveLength(0);
    expect(page2.headers['deprecation']).toBe('true');
    expect(page2.headers['sunset']).toBeDefined();
  });

  it('does not flag cursor pagination as deprecated', async () => {
    const res = await authed(request(app).get('/api/audit?limit=5')).expect(200);
    expect(res.headers['deprecation']).toBeUndefined();
  });

  it('returns an empty entries array when offset exceeds total', async () => {
    const res = await authed(request(app).get('/api/audit?limit=10&offset=100')).expect(200);
    expect(res.body.data.entries).toEqual([]);
    expect(res.body.data.total).toBe(25);
    expect(res.body.data.next_cursor).toBeNull();
  });

  it('uses default limit=20 when limit param is absent', async () => {
    const res = await authed(request(app).get('/api/audit')).expect(200);
    expect(res.body.data.entries.length).toBe(20);
  });

  it('returns remaining entries on final page when count < limit', async () => {
    const res = await authed(request(app).get('/api/audit?limit=20&offset=20')).expect(200);
    expect(res.body.data.entries.length).toBe(5);
    expect(res.body.data.next_cursor).toBeNull();
  });

  it('cursor pagination walks the full set exactly once, in order', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const qs = cursor === null ? 'limit=10' : `limit=10&cursor=${encodeURIComponent(cursor)}`;
      const res = await authed(request(app).get(`/api/audit?${qs}`)).expect(200);
      seen.push(...res.body.data.entries.map((e: { resourceId: string }) => e.resourceId));
      cursor = res.body.data.next_cursor as string | null;
      if (cursor === null) break;
    }
    expect(seen).toEqual(Array.from({ length: 25 }, (_, i) => `stream-${i}`));
  });

  it('returns 503 when the connection pool is exhausted', async () => {
    vi.spyOn(auditRepository, 'listFiltered').mockRejectedValue(new PoolExhaustedError());
    const res = await authed(request(app).get('/api/audit')).expect(503);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });
});

describe('GET /api/audit — cursor integrity', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    vi.restoreAllMocks();
    installFakeRepository();
    app = makeApp();
    seedEntries(10);
  });

  async function firstCursor(qs = 'limit=3'): Promise<string> {
    const res = await authed(request(app).get(`/api/audit?${qs}`)).expect(200);
    return res.body.data.next_cursor as string;
  }

  it('rejects a garbage cursor', async () => {
    const res = await authed(request(app).get('/api/audit?cursor=not-a-cursor')).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a cursor whose scope was tampered with', async () => {
    const cursor = await firstCursor();
    const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      scope: string;
    };
    payload.scope = payload.scope.replace(/^./, payload.scope.startsWith('a') ? 'b' : 'a');
    const tampered = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    await authed(request(app).get(`/api/audit?limit=3&cursor=${tampered}`)).expect(400);
  });

  it('rejects a cursor replayed against different filters', async () => {
    const cursor = await firstCursor('limit=3&actionType=STREAM_CREATED');
    await authed(
      request(app).get(`/api/audit?limit=3&actionType=STREAM_CANCELLED&cursor=${encodeURIComponent(cursor)}`),
    ).expect(400);
  });

  it('rejects a cursor with a non-numeric position', async () => {
    const cursor = await firstCursor();
    const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      lastId: string;
    };
    payload.lastId = '1; DROP TABLE audit_logs';
    const tampered = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    await authed(request(app).get(`/api/audit?limit=3&cursor=${tampered}`)).expect(400);
  });
});

describe('GET /api/audit — sensitive field redaction', () => {
  let app: ReturnType<typeof makeApp>;

  beforeEach(() => {
    vi.restoreAllMocks();
    installFakeRepository();
    app = makeApp();
  });

  it('does not expose authToken values in audit entry meta', async () => {
    rows = [makeRow(0, { resourceId: 's1', meta: { authToken: 'super-secret', depositAmount: '100' } })];
    const res = await authed(request(app).get('/api/audit')).expect(200);
    const meta = res.body.data.entries[0].meta as Record<string, unknown>;
    expect(meta['authToken']).toBe('[REDACTED]');
    expect(meta['depositAmount']).toBe('100');
  });

  it('does not expose authorization or x-api-key values, regardless of key case', async () => {
    rows = [
      makeRow(0, {
        resourceId: 's2',
        meta: { AUTHORIZATION: 'Bearer eyJhbGci...', 'X-API-KEY': 'my-api-key-1234', sender: 'GABC' },
      }),
    ];
    const res = await authed(request(app).get('/api/audit')).expect(200);
    const meta = res.body.data.entries[0].meta as Record<string, unknown>;
    expect(meta['AUTHORIZATION']).toBe('[REDACTED]');
    expect(meta['X-API-KEY']).toBe('[REDACTED]');
    expect(meta['sender']).toBe('GABC');
  });

  it('preserves all non-restricted meta fields intact', async () => {
    rows = [
      makeRow(0, {
        action: 'PAUSE_FLAGS_UPDATED',
        resourceType: 'pauseFlags',
        resourceId: 'system',
        meta: { streamCreation: true, ingestion: false, previous: { streamCreation: false } },
      }),
    ];
    const res = await authed(request(app).get('/api/audit')).expect(200);
    const meta = res.body.data.entries[0].meta as Record<string, unknown>;
    expect(meta['streamCreation']).toBe(true);
    expect(meta['previous']).toEqual({ streamCreation: false });
  });

  it('returns no RESTRICTED field values across multiple entries', async () => {
    rows = [
      makeRow(0, { resourceId: 'a', meta: { authToken: 'tok1' } }),
      makeRow(1, { action: 'STREAM_CANCELLED', resourceId: 'b', meta: { 'x-api-key': 'key1' } }),
      makeRow(2, { action: 'PAUSE_FLAGS_UPDATED', resourceType: 'pauseFlags', resourceId: 'system', meta: { streamCreation: true } }),
    ];
    const res = await authed(request(app).get('/api/audit')).expect(200);
    const entries = res.body.data.entries as Array<{ meta?: Record<string, unknown> }>;
    for (const entry of entries) {
      if (!entry.meta) continue;
      for (const key of ['authToken', 'authorization', 'x-api-key']) {
        if (Object.prototype.hasOwnProperty.call(entry.meta, key)) {
          expect(entry.meta[key]).toBe('[REDACTED]');
        }
      }
    }
  });
});
