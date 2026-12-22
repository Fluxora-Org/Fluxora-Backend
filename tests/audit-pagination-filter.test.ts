/**
 * Pagination and filtering tests for GET /api/audit (issue #2098).
 *
 * The listing reads the durable `audit_logs` table through
 * `auditRepository.listFiltered`/`countFiltered`; these tests mock the
 * repository with an in-memory fake mirroring the SQL semantics (same filter
 * fields as the export's `streamFiltered`, `seq ASC` order, keyset
 * `afterSeq`, legacy `offset`).
 *
 * Covers:
 * - Pagination with limit/offset (defaults, custom, max) and cursor
 * - Filtering by actionType, actor, resourceType/Id, dateFrom, dateTo
 * - Combined filters, empty results
 * - List-vs-export consistency: both endpoints return the same population
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

import { auditRouter } from '../src/routes/audit.js';
import {
  auditRepository,
  type AuditListOptions,
  type AuditLogFilter,
  type AuditLogRow,
} from '../src/db/repositories/auditRepository.js';
import * as auditLogModule from '../src/lib/auditLog.js';
import { correlationIdMiddleware } from '../src/middleware/correlationId.js';
import { errorHandler } from '../src/middleware/errorHandler.js';
import { generateToken } from '../src/lib/auth.js';
import { initializeConfig } from '../src/config/env.js';

type SupertestApp = any;

let testToken: string;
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
  vi.spyOn(auditRepository, 'streamFiltered').mockImplementation(
    async function* (filter: AuditLogFilter = {}) {
      for (const row of applyFilter(rows, filter)) yield row;
    } as typeof auditRepository.streamFiltered,
  );
}

function seed(n: number): void {
  rows = Array.from({ length: n }, (_, i) => makeRow(i));
}

function createTestApp(): SupertestApp {
  const app = express();
  app.use(express.json());
  app.use(correlationIdMiddleware);
  app.use('/api/audit', auditRouter);
  app.use(errorHandler);
  return app;
}

function withAuth(req: request.Test): request.Test {
  return req.set('Authorization', `Bearer ${testToken}`);
}

describe('GET /api/audit — Pagination and filtering', () => {
  let app: SupertestApp;

  beforeEach(() => {
    vi.restoreAllMocks();
    rows = [];
    installFakeRepository();
    process.env.NODE_ENV = 'test';
    process.env.JWT_SECRET = 'a-very-long-secret-key-for-testing-only-12345';
    initializeConfig();
    testToken = generateToken({ address: 'GTEST', role: 'operator' });
    app = createTestApp();
  });

  // ── Pagination ─────────────────────────────────────────────────────────────

  it('returns first page with default limit (20)', async () => {
    seed(25);
    const res = await withAuth(request(app).get('/api/audit')).expect(200);
    expect(res.body.data.entries).toHaveLength(20);
    expect(res.body.data.total).toBe(25);
    expect(res.body.data.next_cursor).not.toBeNull();
  });

  it('returns custom page size (limit=5)', async () => {
    seed(10);
    const res = await withAuth(request(app).get('/api/audit?limit=5')).expect(200);
    expect(res.body.data.entries).toHaveLength(5);
    expect(res.body.data.total).toBe(10);
    expect(res.body.data.entries[0].resourceId).toBe('stream-0');
    expect(res.body.data.entries[4].resourceId).toBe('stream-4');
  });

  it('returns second page (offset=5, limit=5)', async () => {
    seed(15);
    const res = await withAuth(request(app).get('/api/audit?offset=5&limit=5')).expect(200);
    expect(res.body.data.entries).toHaveLength(5);
    expect(res.body.data.entries[0].resourceId).toBe('stream-5');
    expect(res.body.data.entries[4].resourceId).toBe('stream-9');
  });

  it('rejects page size above the maximum (limit=200)', async () => {
    seed(150);
    const res = await withAuth(request(app).get('/api/audit?limit=200')).expect(400);
    expect(res.body.error).toBeDefined();
  });

  it('returns empty array when offset exceeds total', async () => {
    seed(2);
    const res = await withAuth(request(app).get('/api/audit?offset=100')).expect(200);
    expect(res.body.data.entries).toHaveLength(0);
    expect(res.body.data.total).toBe(2);
  });

  it('cursor pages are stable when rows are inserted between requests', async () => {
    seed(6);
    const first = await withAuth(request(app).get('/api/audit?limit=3')).expect(200);
    // A concurrent insert lands after the cursor position; it must not shift
    // or duplicate entries on the next page.
    rows.push(makeRow(6));
    const second = await withAuth(
      request(app).get(
        `/api/audit?limit=3&cursor=${encodeURIComponent(first.body.data.next_cursor as string)}`,
      ),
    ).expect(200);
    const ids = [
      ...first.body.data.entries.map((e: { resourceId: string }) => e.resourceId),
      ...second.body.data.entries.map((e: { resourceId: string }) => e.resourceId),
    ];
    expect(ids).toEqual(['stream-0', 'stream-1', 'stream-2', 'stream-3', 'stream-4', 'stream-5']);
  });

  // ── Filtering ──────────────────────────────────────────────────────────────

  it('filters by actionType (only STREAM_CREATED entries)', async () => {
    rows = [
      makeRow(0, { resourceId: 's1' }),
      makeRow(1, { action: 'STREAM_CANCELLED', resourceId: 's2' }),
      makeRow(2, { resourceId: 's3' }),
      makeRow(3, { action: 'PAUSE_FLAGS_UPDATED', resourceType: 'pauseFlags', resourceId: 'system' }),
    ];
    const res = await withAuth(request(app).get('/api/audit?actionType=STREAM_CREATED')).expect(200);
    expect(res.body.data.entries).toHaveLength(2);
    expect(res.body.data.entries.every((e: { action: string }) => e.action === 'STREAM_CREATED')).toBe(true);
    expect(res.body.data.total).toBe(2);
  });

  it('filters by actor, resourceType and resourceId', async () => {
    rows = [
      makeRow(0, { resourceId: 's1', meta: { actor: 'alice' } }),
      makeRow(1, { resourceId: 's2', meta: { actor: 'bob' } }),
      makeRow(2, { resourceType: 'webhook', resourceId: 'w1', meta: { actor: 'alice' } }),
    ];
    const byActor = await withAuth(request(app).get('/api/audit?actor=alice')).expect(200);
    expect(byActor.body.data.total).toBe(2);
    const byResource = await withAuth(
      request(app).get('/api/audit?resourceType=webhook&resourceId=w1'),
    ).expect(200);
    expect(byResource.body.data.total).toBe(1);
    expect(byResource.body.data.entries[0].resourceId).toBe('w1');
  });

  it('filters by dateFrom (entries at or after timestamp)', async () => {
    seed(5);
    const cutoff = rows[2]!.timestamp;
    const res = await withAuth(
      request(app).get(`/api/audit?dateFrom=${encodeURIComponent(cutoff)}`),
    ).expect(200);
    expect(res.body.data.total).toBe(3);
    expect(res.body.data.entries[0].resourceId).toBe('stream-2');
  });

  it('filters by dateTo (entries at or before timestamp)', async () => {
    seed(5);
    const cutoff = rows[0]!.timestamp;
    const res = await withAuth(
      request(app).get(`/api/audit?dateTo=${encodeURIComponent(cutoff)}`),
    ).expect(200);
    expect(res.body.data.entries).toHaveLength(1);
    expect(res.body.data.entries[0].resourceId).toBe('stream-0');
  });

  it('combines actionType + date range filters', async () => {
    rows = [
      makeRow(0, { resourceId: 's1' }),
      makeRow(1, { resourceId: 's2' }),
      makeRow(2, { action: 'STREAM_CANCELLED', resourceId: 's3' }),
      makeRow(3, { resourceId: 's4' }),
    ];
    const cutoff = rows[0]!.timestamp;
    const res = await withAuth(
      request(app).get(
        `/api/audit?actionType=STREAM_CREATED&dateFrom=${encodeURIComponent(cutoff)}`,
      ),
    ).expect(200);
    expect(res.body.data.entries.every((e: { action: string }) => e.action === 'STREAM_CREATED')).toBe(true);
    expect(res.body.data.total).toBe(3);
  });

  it('returns empty array when no entries match filters', async () => {
    seed(2);
    const res = await withAuth(request(app).get('/api/audit?actionType=NONEXISTENT_ACTION')).expect(200);
    expect(res.body.data.entries).toHaveLength(0);
    expect(res.body.data.total).toBe(0);
    expect(res.body.data.next_cursor).toBeNull();
  });

  // ── List vs export consistency ─────────────────────────────────────────────

  it('listing and export return the same population for the same filters', async () => {
    rows = [
      makeRow(0, { resourceId: 's1', meta: { actor: 'alice' } }),
      makeRow(1, { action: 'STREAM_CANCELLED', resourceId: 's2', meta: { actor: 'alice' } }),
      makeRow(2, { resourceId: 's3', meta: { actor: 'bob' } }),
      makeRow(3, { resourceId: 's4', meta: { actor: 'alice' } }),
      makeRow(4, { resourceId: 's5', meta: { actor: 'alice' } }),
    ];
    vi.spyOn(auditLogModule, 'recordAuditEventToDb').mockResolvedValue({} as never);

    // Walk the listing with cursors (page size 2) under a filter.
    const listIds: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const qs =
        cursor === null
          ? 'limit=2&actor=alice&actionType=STREAM_CREATED'
          : `limit=2&actor=alice&actionType=STREAM_CREATED&cursor=${encodeURIComponent(cursor)}`;
      const res = await withAuth(request(app).get(`/api/audit?${qs}`)).expect(200);
      listIds.push(...res.body.data.entries.map((e: { id: string }) => e.id));
      cursor = res.body.data.next_cursor as string | null;
      if (cursor === null) break;
    }

    const exportRes = await withAuth(
      request(app).get('/api/audit/export?format=ndjson&actor=alice&actionType=STREAM_CREATED'),
    ).expect(200);
    const exportIds = exportRes.text
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line: string) => (JSON.parse(line) as { id: string }).id);

    expect(listIds).toEqual(exportIds);
    expect(listIds).toEqual(['1', '4', '5']);
  });
});
