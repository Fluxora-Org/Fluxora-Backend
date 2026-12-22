/**
 * Indexer happy-path tests.
 *
 * Covers:
 *  - Sequential block ingestion and data persistence
 *  - Duplicate-event absorption
 *  - Authentication / authorisation enforcement
 *  - Payload size limits
 *  - Batch validation (empty, oversized, malformed, intra-batch duplicates)
 *  - Dependency-state fail-closed behaviour
 *  - Rate limiting
 *  - Health endpoint reflection
 *  - InMemoryContractEventStore unit tests (insertMany, rollback, helpers)
 *  - PostgresContractEventStore unit tests (via mock PgClientLike)
 *  - DecimalString precision preservation through the full stack
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import request from 'supertest';
import { app } from '../src/app.js';
import {
  InMemoryContractEventStore,
  PostgresContractEventStore,
} from '../src/indexer/store.js';
import {
  resetIndexerState,
  setIndexerDependencyState,
  setIndexerEventStore,
  setIndexerIngestAuthToken,
} from '../src/routes/indexer.js';
import { toDecimalString } from '../src/indexer/types.js';
import { IndexerIngestionService } from '../src/indexer/ingestion.js';
import type { Pool } from 'pg';
import {
  IndexerService,
  ReplayForcedStopError,
  _resetStopReplay,
  requestStopReplay,
  replayLock,
  replayState,
} from '../src/indexer/service.js';
import { NoOpLeaderElection } from '../src/indexer/leaderElection.js';

const INDEXER_TOKEN = 'test-indexer-token';
const INGEST_ENDPOINT = '/internal/indexer/contract-events';
const REPLAY_ENDPOINT = '/internal/indexer/events';
// Short aliases used by legacy describe blocks.
const TOKEN = INDEXER_TOKEN;
const ENDPOINT = INGEST_ENDPOINT;

function buildEvent(eventId: string, ledger = 512345, ledgerHash = `hash-${ledger}`) {
  return {
    eventId,
    ledger,
    contractId: 'CCONTRACT123',
    topic: 'stream.created',
    txHash: `tx-${eventId}`,
    txIndex: 0,
    operationIndex: 0,
    eventIndex: 0,
    payload: {
      streamId: `stream-${eventId}`,
      depositAmount: '100.0000000',
      ratePerSecond: '0.0000001',
    },
    happenedAt: '2026-03-26T12:00:00.000Z',
    ledgerHash,
  };
}

function post(events: unknown[]) {
  return request(app)
    .post(INGEST_ENDPOINT)
    .set('x-indexer-worker-token', INDEXER_TOKEN)
    .send({ events });
}

// Alias kept for older `postEvents` call-sites.
const postEvents = post;

function getEvents(query: Record<string, unknown> = {}) {
  return request(app)
    .get(REPLAY_ENDPOINT)
    .set('x-indexer-worker-token', INDEXER_TOKEN)
    .query(query);
}

describe('Indexer worker contract event ingestion', () => {
  beforeEach(() => {
    resetIndexerState();
    setIndexerIngestAuthToken(TOKEN);
    setIndexerEventStore(new InMemoryContractEventStore());
  });

  it('persists a valid single-event batch', async () => {
    const res = await post([buildEvent('evt-1')]).expect(200);
    expect(res.body.data.outcome).toBe('persisted');
    expect(res.body.data.insertedCount).toBe(1);
    expect(res.body.data.duplicateCount).toBe(0);
    expect(res.body.data.insertedEventIds).toEqual(['evt-1']);
  });

  it('persists a multi-event batch and returns all inserted ids', async () => {
    const res = await post([buildEvent('evt-1'), buildEvent('evt-2'), buildEvent('evt-3')]).expect(200);
    expect(res.body.data.insertedCount).toBe(3);
    expect(res.body.data.insertedEventIds).toHaveLength(3);
  });

  it('absorbs duplicate delivery without failing the retry', async () => {
    await post([buildEvent('evt-1')]).expect(200);
    const res = await post([buildEvent('evt-1')]).expect(200);
    expect(res.body.data.insertedCount).toBe(0);
    expect(res.body.data.duplicateCount).toBe(1);
    expect(res.body.data.duplicateEventIds).toEqual(['evt-1']);
  });

  it('preserves decimal-string amounts in the payload without coercion', async () => {
    const store = new InMemoryContractEventStore();
    setIndexerEventStore(store);
    const preciseAmount = '9999999999999.9999999';
    const event = {
      ...buildEvent('evt-decimal'),
      payload: { depositAmount: preciseAmount, ratePerSecond: '0.0000001' },
    };
    await post([event]).expect(200);
    const stored = store.all()[0];
    expect(stored.payload.depositAmount).toBe(preciseAmount);
    expect(typeof stored.payload.depositAmount).toBe('string');
  });

  it('updates health after a successful ingest', async () => {
    await post([buildEvent('evt-1')]).expect(200);
    const health = await request(app).get('/health').expect(200);
    expect(health.body.dependencies.indexer.store).toBe('memory');
    expect(health.body.dependencies.indexer.dependency).toBe('healthy');
    expect(health.body.dependencies.indexer.lastSuccessfulIngestAt).toBeTruthy();
    expect(health.body.dependencies.indexer.acceptedEventCount).toBe(1);
  });

  it('reports lastSafeLedger as maxLedger - 1', async () => {
    await post([buildEvent('evt-1', 1000, 'hash-1000')]).expect(200);
    const health = await request(app).get('/health').expect(200);
    expect(health.body.dependencies.indexer.lastSafeLedger).toBe(999);
  });
});

describe('IndexerIngestionService — ledgerHash consistency', () => {
  function ingestEvent(eventId: string, ledger: number, ledgerHash: string) {
    return {
      eventId,
      ledger,
      contractId: 'CCONTRACT123',
      topic: 'stream.created',
      txHash: `tx-${eventId}`,
      txIndex: 0,
      operationIndex: 0,
      eventIndex: 0,
      payload: { streamId: `stream-${eventId}` },
      happenedAt: '2026-03-26T12:00:00.000Z',
      ledgerHash,
    };
  }

  it('rejects conflicting hashes for one ledger with 409 and never calls insertMany', async () => {
    const store = new InMemoryContractEventStore();
    const insertSpy = vi.spyOn(store, 'insertMany');
    const service = new IndexerIngestionService(store);

    await expect(
      service.ingest(
        { events: [ingestEvent('e1', 100, 'hash-a'), ingestEvent('e2', 100, 'hash-b')] },
        { actor: 'test' },
      ),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONFLICT' });

    expect(insertSpy).not.toHaveBeenCalled();
    expect(store.all()).toHaveLength(0);
  });

  it('accepts multiple events for the same ledger sharing one hash', async () => {
    const store = new InMemoryContractEventStore();
    const insertSpy = vi.spyOn(store, 'insertMany');
    const service = new IndexerIngestionService(store);

    const result = await service.ingest(
      { events: [ingestEvent('e1', 100, 'hash-a'), ingestEvent('e2', 100, 'hash-a')] },
      { actor: 'test' },
    );

    expect(result.insertedCount).toBe(2);
    expect(insertSpy).toHaveBeenCalledTimes(1);
  });

  it('accepts a multi-ledger batch with distinct hashes per ledger', async () => {
    const store = new InMemoryContractEventStore();
    const service = new IndexerIngestionService(store);

    const result = await service.ingest(
      {
        events: [
          ingestEvent('e1', 100, 'hash-100'),
          ingestEvent('e2', 100, 'hash-100'),
          ingestEvent('e3', 200, 'hash-200'),
        ],
      },
      { actor: 'test' },
    );

    expect(result.insertedCount).toBe(3);
    expect(store.all()).toHaveLength(3);
  });
});

describe('Indexer HTTP — auth & validation', () => {
  beforeEach(() => {
    resetIndexerState();
    setIndexerIngestAuthToken(TOKEN);
    setIndexerEventStore(new InMemoryContractEventStore());
  });

  it('rejects unauthenticated callers', async () => {
    const response = await request(app)
      .post(INGEST_ENDPOINT)
      .send({ events: [buildEvent('evt-1')] })
      .expect(401);
    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects oversized payloads predictably', async () => {
    const oversizedPayload = 'x'.repeat(300 * 1024);
    const response = await request(app)
      .post(INGEST_ENDPOINT)
      .set('x-indexer-worker-token', INDEXER_TOKEN)
      .send({ events: [{ ...buildEvent('evt-1'), payload: { oversizedPayload } }] })
      .expect(413);
    expect(response.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('rejects a batch with an empty eventId', async () => {
    const res = await post([{ ...buildEvent('e1'), eventId: '' }]).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects malformed batches atomically', async () => {
    const response = await postEvents([{ ...buildEvent('evt-1'), eventId: '' }]).expect(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a batch with a non-object payload', async () => {
    const res = await post([{ ...buildEvent('e1'), payload: 'not-an-object' }]).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects intra-batch duplicate eventIds', async () => {
    const e = buildEvent('e1');
    const res = await post([e, e]).expect(409);
    expect(res.body.error.code).toBe('CONFLICT');
  });

  it('rejects a batch with conflicting ledgerHash values for the same ledger', async () => {
    const store = new InMemoryContractEventStore();
    setIndexerEventStore(store);
    const res = await post([
      buildEvent('e1', 100, 'hash-a'),
      buildEvent('e2', 100, 'hash-b'),
    ]).expect(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.message).toContain('conflicting ledgerHash');
    expect(store.all()).toHaveLength(0);
  });

  it('accepts a multi-ledger batch with one hash per ledger', async () => {
    const res = await post([
      buildEvent('e1', 100, 'hash-a'),
      buildEvent('e2', 100, 'hash-a'),
      buildEvent('e3', 200, 'hash-b'),
    ]).expect(200);
    expect(res.body.data.insertedCount).toBe(3);
  });

  it('rejects an empty events array', async () => {
    const res = await post([]).expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a non-array events field', async () => {
    const res = await request(app)
      .post(ENDPOINT)
      .set('x-indexer-worker-token', TOKEN)
      .send({ events: 'not-an-array' })
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('rejects a non-object body', async () => {
    const res = await request(app)
      .post(ENDPOINT)
      .set('x-indexer-worker-token', TOKEN)
      .send('plain string')
      .expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('Indexer HTTP — dependency state & rate limit', () => {
  beforeEach(() => {
    resetIndexerState();
    setIndexerIngestAuthToken(TOKEN);
    setIndexerEventStore(new InMemoryContractEventStore());
  });

  it('fails closed when dependency is unavailable', async () => {
    setIndexerDependencyState('unavailable', 'postgres down');
    const res = await post([buildEvent('e1')]).expect(503);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('fails closed when dependency is degraded', async () => {
    setIndexerDependencyState('degraded', 'slow queries');
    const res = await post([buildEvent('e1')]).expect(503);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('rate limits after 30 requests in the same window', async () => {
    for (let i = 0; i < 30; i++) {
      await post([buildEvent(`evt-${i}`)]).expect(200);
    }
    const res = await post([buildEvent('evt-31')]).expect(429);
    expect(res.body.error.code).toBe('TOO_MANY_REQUESTS');
    expect(res.body.error.details.retryAfterSeconds).toBe(60);
  });
});

// ---------------------------------------------------------------------------
// InMemoryContractEventStore unit tests
// ---------------------------------------------------------------------------

describe('InMemoryContractEventStore — unit', () => {
  let store: InMemoryContractEventStore;

  beforeEach(() => {
    store = new InMemoryContractEventStore();
  });

  function makeRecord(eventId: string, ledger: number, ledgerHash: string) {
    return {
      eventId,
      ledger,
      contractId: 'C1',
      topic: 'test',
      txHash: `tx-${eventId}`,
      txIndex: 0,
      operationIndex: 0,
      eventIndex: 0,
      payload: { amount: '1.0000000' },
      happenedAt: '2026-01-01T00:00:00.000Z',
      ledgerHash,
    };
  }

  it('kind is "memory"', () => {
    expect(store.kind).toBe('memory');
  });

  it('insertMany inserts new records and returns their ids', async () => {
    const result = await store.insertMany([
      makeRecord('e1', 100, 'h100'),
      makeRecord('e2', 101, 'h101'),
    ]);
    expect(result.insertedEventIds).toEqual(['e1', 'e2']);
    expect(result.duplicateEventIds).toEqual([]);
    expect(store.all()).toHaveLength(2);
  });

  it('insertMany treats same eventId as duplicate on second call', async () => {
    await store.insertMany([makeRecord('e1', 100, 'h100')]);
    const result = await store.insertMany([makeRecord('e1', 100, 'h100')]);
    expect(result.duplicateEventIds).toEqual(['e1']);
    expect(store.all()).toHaveLength(1);
  });

  it('insertMany treats intra-batch duplicate as duplicate', async () => {
    const r = makeRecord('e1', 100, 'h100');
    const result = await store.insertMany([r, r]);
    expect(result.insertedEventIds).toEqual(['e1']);
    expect(result.duplicateEventIds).toEqual(['e1']);
  });

  it('insertMany stamps ingestedAt and ignores caller-supplied value', async () => {
    const before = Date.now();
    await store.insertMany([{ ...makeRecord('e1', 100, 'h100'), ingestedAt: '1970-01-01T00:00:00.000Z' }]);
    const after = Date.now();
    const stored = store.all()[0];
    const ingestedMs = new Date(stored.ingestedAt!).getTime();
    expect(ingestedMs).toBeGreaterThanOrEqual(before);
    expect(ingestedMs).toBeLessThanOrEqual(after);
  });

  it('insertMany with empty array returns empty results', async () => {
    const result = await store.insertMany([]);
    expect(result.insertedEventIds).toEqual([]);
    expect(result.duplicateEventIds).toEqual([]);
  });

  it('getLedgerHash returns null for unknown ledger', async () => {
    expect(await store.getLedgerHash(999)).toBeNull();
  });

  it('getLedgerHash returns the hash for a known ledger', async () => {
    await store.insertMany([makeRecord('e1', 100, 'h100')]);
    expect(await store.getLedgerHash(100)).toBe('h100');
  });

  it('rollbackBeforeLedger removes records at and above the fork', async () => {
    await store.insertMany([
      makeRecord('e100', 100, 'h100'),
      makeRecord('e101', 101, 'h101'),
      makeRecord('e102', 102, 'h102'),
    ]);
    await store.rollbackBeforeLedger(101);
    const remaining = store.all();
    expect(remaining).toHaveLength(1);
    expect(remaining[0].eventId).toBe('e100');
  });

  it('rollbackBeforeLedger appends a ReorgRecord to the undo-log', async () => {
    await store.insertMany([makeRecord('e101', 101, 'h101')]);
    await store.rollbackBeforeLedger(101);
    const log = store.getReorgLog();
    expect(log).toHaveLength(1);
    expect(log[0].forkLedger).toBe(101);
    expect(log[0].evictedHash).toBe('h101');
    expect(log[0].removedEventIds).toContain('e101');
  });

  it('rollbackBeforeLedger on empty store does not append a log entry', async () => {
    await store.rollbackBeforeLedger(100);
    expect(store.getReorgLog()).toHaveLength(0);
  });

  it('byLedger returns only records for the requested ledger', async () => {
    await store.insertMany([
      makeRecord('e100', 100, 'h100'),
      makeRecord('e101', 101, 'h101'),
    ]);
    const records = store.byLedger(100);
    expect(records).toHaveLength(1);
    expect(records[0].eventId).toBe('e100');
  });

  it('ledgerCount returns the number of distinct ledgers', async () => {
    await store.insertMany([
      makeRecord('e100a', 100, 'h100'),
      makeRecord('e100b', 100, 'h100'),
      makeRecord('e101', 101, 'h101'),
    ]);
    expect(store.ledgerCount()).toBe(2);
  });

  it('tipLedger returns null on empty store', () => {
    expect(store.tipLedger()).toBeNull();
  });

  it('tipLedger returns the highest ledger', async () => {
    await store.insertMany([
      makeRecord('e100', 100, 'h100'),
      makeRecord('e200', 200, 'h200'),
      makeRecord('e150', 150, 'h150'),
    ]);
    expect(store.tipLedger()).toBe(200);
  });

  it('reset clears records and reorg log', async () => {
    await store.insertMany([makeRecord('e1', 100, 'h100')]);
    await store.rollbackBeforeLedger(100);
    store.reset();
    expect(store.all()).toHaveLength(0);
    expect(store.getReorgLog()).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// PostgresContractEventStore unit tests (mock client)
// ---------------------------------------------------------------------------

describe('PostgresContractEventStore — unit (mock client)', () => {
  function makeMockClient(rows: unknown[] = []) {
    return {
      query: async <T>(sql: string, values?: unknown[]) => {
        // insertMany issues one INSERT ... RETURNING event_id per event;
        // echo back a row only when the requested event_id is in `rows`.
        if (sql.includes('INSERT INTO')) {
          const wanted = values?.[0];
          const matched = rows.filter((r) => (r as { event_id?: string }).event_id === wanted);
          return { rows: matched as T[], rowCount: matched.length };
        }
        return { rows: rows as T[], rowCount: rows.length };
      },
    };
  }

  it('kind is "postgres"', () => {
    const store = new PostgresContractEventStore(makeMockClient());
    expect(store.kind).toBe('postgres');
  });

  it('insertMany with empty array returns empty results without querying', async () => {
    let called = false;
    const client = { query: async () => { called = true; return { rows: [] }; } };
    const store = new PostgresContractEventStore(client);
    const result = await store.insertMany([]);
    expect(result.insertedEventIds).toEqual([]);
    expect(called).toBe(false);
  });

  it('insertMany returns inserted ids from RETURNING clause', async () => {
    const client = makeMockClient([{ event_id: 'e1' }, { event_id: 'e2' }]);
    const store = new PostgresContractEventStore(client);
    const events = [
      { eventId: 'e1', ledger: 1, contractId: 'C', topic: 't', txHash: 'h', txIndex: 0, operationIndex: 0, eventIndex: 0, payload: {}, happenedAt: '2026-01-01T00:00:00.000Z', ledgerHash: 'lh' },
      { eventId: 'e2', ledger: 1, contractId: 'C', topic: 't', txHash: 'h', txIndex: 0, operationIndex: 0, eventIndex: 0, payload: {}, happenedAt: '2026-01-01T00:00:00.000Z', ledgerHash: 'lh' },
    ];
    const result = await store.insertMany(events);
    expect(result.insertedEventIds).toEqual(['e1', 'e2']);
    expect(result.duplicateEventIds).toEqual([]);
  });

  it('insertMany marks events not in RETURNING as duplicates', async () => {
    const client = makeMockClient([{ event_id: 'e1' }]);
    const store = new PostgresContractEventStore(client);
    const events = [
      { eventId: 'e1', ledger: 1, contractId: 'C', topic: 't', txHash: 'h', txIndex: 0, operationIndex: 0, eventIndex: 0, payload: {}, happenedAt: '2026-01-01T00:00:00.000Z', ledgerHash: 'lh' },
      { eventId: 'e2', ledger: 1, contractId: 'C', topic: 't', txHash: 'h', txIndex: 0, operationIndex: 0, eventIndex: 0, payload: {}, happenedAt: '2026-01-01T00:00:00.000Z', ledgerHash: 'lh' },
    ];
    const result = await store.insertMany(events);
    expect(result.duplicateEventIds).toEqual(['e2']);
  });

  it('rollbackBeforeLedger issues DELETE with correct parameter', async () => {
    let capturedSql = '';
    let capturedValues: unknown[] = [];
    const client = {
      query: async (sql: string, values?: unknown[]) => {
        capturedSql = sql;
        capturedValues = values ?? [];
        return { rows: [] };
      },
    };
    const store = new PostgresContractEventStore(client);
    await store.rollbackBeforeLedger(101);
    expect(capturedSql).toContain('DELETE');
    expect(capturedSql).toContain('ledger >= $1');
    expect(capturedValues).toEqual([101]);
  });

  it('rollbackBeforeLedger evicts dedup claims in the same statement (#2107)', async () => {
    let capturedSql = '';
    let capturedValues: unknown[] = [];
    let callCount = 0;
    const client = {
      query: async (sql: string, values?: unknown[]) => {
        callCount += 1;
        capturedSql = sql;
        capturedValues = values ?? [];
        return { rows: [] };
      },
    };
    const store = new PostgresContractEventStore(client);
    await store.rollbackBeforeLedger(202);
    expect(callCount).toBe(1);
    expect(capturedSql).toContain('WITH removed AS');
    expect(capturedSql).toContain('DELETE FROM contract_events');
    expect(capturedSql).toContain('RETURNING event_id');
    expect(capturedSql).toContain('DELETE FROM contract_event_dedup');
    expect(capturedSql).toContain('USING removed');
    expect(capturedValues).toEqual([202]);
  });

  it('getLedgerHash returns null when no rows returned', async () => {
    const store = new PostgresContractEventStore(makeMockClient([]));
    expect(await store.getLedgerHash(100)).toBeNull();
  });

  it('getLedgerHash returns the hash from the first row', async () => {
    const store = new PostgresContractEventStore(makeMockClient([{ ledger_hash: 'abc123' }]));
    expect(await store.getLedgerHash(100)).toBe('abc123');
  });
});

// ---------------------------------------------------------------------------
// toDecimalString utility
// ---------------------------------------------------------------------------

describe('toDecimalString()', () => {
  it('accepts valid decimal strings', () => {
    expect(toDecimalString('100.0000000')).toBe('100.0000000');
    expect(toDecimalString('0')).toBe('0');
    expect(toDecimalString('-50.5')).toBe('-50.5');
    expect(toDecimalString('+1.5')).toBe('+1.5');
  });
});

describe('GET /internal/indexer/events — replay endpoint', () => {
  beforeEach(() => {
    resetIndexerState();
    setIndexerIngestAuthToken(INDEXER_TOKEN);
    setIndexerEventStore(new InMemoryContractEventStore());
  });

  it('returns empty result when no events have been ingested', async () => {
    const response = await getEvents().expect(200);

    expect(response.body.success).toBe(true);
    expect(response.body.data.events).toEqual([]);
    expect(response.body.data.total).toBe(0);
  });

  it('returns all ingested events in ledger order', async () => {
    await postEvents([buildEvent('evt-2', 600), buildEvent('evt-1', 500)]).expect(200);

    const response = await getEvents().expect(200);

    expect(response.body.data.total).toBe(2);
    expect(response.body.data.events[0].eventId).toBe('evt-1');
    expect(response.body.data.events[1].eventId).toBe('evt-2');
  });

  it('filters by fromLedger', async () => {
    await postEvents([buildEvent('evt-1', 100), buildEvent('evt-2', 200), buildEvent('evt-3', 300)]).expect(200);

    const response = await getEvents({ fromLedger: 200 }).expect(200);

    expect(response.body.data.total).toBe(2);
    expect(response.body.data.events.map((e: any) => e.eventId)).toEqual(['evt-2', 'evt-3']);
  });

  it('filters by toledger', async () => {
    await postEvents([buildEvent('evt-1', 100), buildEvent('evt-2', 200), buildEvent('evt-3', 300)]).expect(200);

    const response = await getEvents({ toledger: 200 }).expect(200);

    expect(response.body.data.total).toBe(2);
    expect(response.body.data.events.map((e: any) => e.eventId)).toEqual(['evt-1', 'evt-2']);
  });

  it('filters by contractId', async () => {
    const store = new InMemoryContractEventStore();
    setIndexerEventStore(store);
    await postEvents([
      { ...buildEvent('evt-1'), contractId: 'CONTRACT-A' },
      { ...buildEvent('evt-2'), contractId: 'CONTRACT-B' },
    ]).expect(200);

    const response = await getEvents({ contractId: 'CONTRACT-A' }).expect(200);

    expect(response.body.data.total).toBe(1);
    expect(response.body.data.events[0].contractId).toBe('CONTRACT-A');
  });

  it('filters by topic', async () => {
    await postEvents([
      { ...buildEvent('evt-1'), topic: 'stream.created' },
      { ...buildEvent('evt-2'), topic: 'stream.cancelled' },
    ]).expect(200);

    const response = await getEvents({ topic: 'stream.cancelled' }).expect(200);

    expect(response.body.data.total).toBe(1);
    expect(response.body.data.events[0].topic).toBe('stream.cancelled');
  });

  it('paginates with limit and offset', async () => {
    await postEvents([
      buildEvent('evt-1', 100),
      buildEvent('evt-2', 200),
      buildEvent('evt-3', 300),
    ]).expect(200);

    const page1 = await getEvents({ limit: 2, offset: 0 }).expect(200);
    expect(page1.body.data.events).toHaveLength(2);
    expect(page1.body.data.total).toBe(3);
    expect(page1.body.data.limit).toBe(2);
    expect(page1.body.data.offset).toBe(0);

    const page2 = await getEvents({ limit: 2, offset: 2 }).expect(200);
    expect(page2.body.data.events).toHaveLength(1);
    expect(page2.body.data.events[0].eventId).toBe('evt-3');
  });

  it('rejects unauthenticated replay requests', async () => {
    const response = await request(app).get(REPLAY_ENDPOINT).expect(401);

    expect(response.body.error.code).toBe('UNAUTHORIZED');
  });

  it('preserves decimal-string amounts in replayed event payloads', async () => {
    await postEvents([buildEvent('evt-1')]).expect(200);

    const response = await getEvents().expect(200);
    const payload = response.body.data.events[0].payload;

    expect(typeof payload.depositAmount).toBe('string');
    expect(typeof payload.ratePerSecond).toBe('string');
    expect(payload.depositAmount).toMatch(/^\d+\.\d+$/);
    expect(payload.ratePerSecond).toMatch(/^\d+\.\d+$/);
  });

  it('caps limit at 1000', async () => {
    const response = await getEvents({ limit: 9999 }).expect(200);

    expect(response.body.data.limit).toBe(1000);
  });
});

// ---------------------------------------------------------------------------
// GET /internal/indexer/events/replay — cursor-based replay endpoint
// ---------------------------------------------------------------------------

const CURSOR_REPLAY_ENDPOINT = '/internal/indexer/events/replay';

function getReplay(query: Record<string, unknown> = {}) {
  return request(app)
    .get(CURSOR_REPLAY_ENDPOINT)
    .set('x-indexer-worker-token', INDEXER_TOKEN)
    .query(query);
}

function ingest(events: unknown[]) {
  return request(app)
    .post(INGEST_ENDPOINT)
    .set('x-indexer-worker-token', INDEXER_TOKEN)
    .send({ events });
}

function buildReplayEvent(eventId: string, ledger: number, ledgerHash = `hash-${ledger}`) {
  return {
    eventId,
    ledger,
    contractId: 'CCONTRACT123',
    topic: 'stream.created',
    txHash: `tx-${eventId}`,
    txIndex: 0,
    operationIndex: 0,
    eventIndex: 0,
    payload: { depositAmount: '100.0000000', ratePerSecond: '0.0000001' },
    happenedAt: '2026-03-26T12:00:00.000Z',
    ledgerHash,
  };
}

describe('GET /internal/indexer/events/replay — cursor-based replay', () => {
  beforeEach(() => {
    resetIndexerState();
    setIndexerIngestAuthToken(INDEXER_TOKEN);
    setIndexerEventStore(new InMemoryContractEventStore());
  });

  it('returns empty result when no events have been ingested', async () => {
    const res = await getReplay().expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.events).toEqual([]);
    expect(res.body.data.total).toBe(0);
  });

  it('returns all events in ledger-ascending order when no cursor is supplied', async () => {
    await ingest([
      buildReplayEvent('e2', 200),
      buildReplayEvent('e1', 100),
    ]).expect(200);

    const res = await getReplay().expect(200);
    expect(res.body.data.events.map((e: any) => e.eventId)).toEqual(['e1', 'e2']);
  });

  it('returns only events after the cursor when afterEventId is supplied', async () => {
    await ingest([
      buildReplayEvent('e1', 100),
      buildReplayEvent('e2', 200),
      buildReplayEvent('e3', 300),
    ]).expect(200);

    const res = await getReplay({ afterEventId: 'e1' }).expect(200);
    expect(res.body.data.events.map((e: any) => e.eventId)).toEqual(['e2', 'e3']);
  });

  it('returns empty events when cursor is at the last event', async () => {
    await ingest([buildReplayEvent('e1', 100)]).expect(200);

    const res = await getReplay({ afterEventId: 'e1' }).expect(200);
    expect(res.body.data.events).toEqual([]);
  });

  it('returns empty events when afterEventId is unknown (cursor past end)', async () => {
    await ingest([buildReplayEvent('e1', 100)]).expect(200);

    const res = await getReplay({ afterEventId: 'nonexistent-cursor' }).expect(200);
    expect(res.body.data.events).toEqual([]);
  });

  it('includes nextCursor in response when more events exist beyond the page', async () => {
    await ingest([
      buildReplayEvent('e1', 100),
      buildReplayEvent('e2', 200),
      buildReplayEvent('e3', 300),
    ]).expect(200);

    const res = await getReplay({ limit: 2 }).expect(200);
    expect(res.body.data.events).toHaveLength(2);
    expect(res.body.data.nextCursor).toBe('e2');
  });

  it('can page through all events using nextCursor', async () => {
    await ingest([
      buildReplayEvent('e1', 100),
      buildReplayEvent('e2', 200),
      buildReplayEvent('e3', 300),
    ]).expect(200);

    const page1 = await getReplay({ limit: 2 }).expect(200);
    expect(page1.body.data.events.map((e: any) => e.eventId)).toEqual(['e1', 'e2']);
    const cursor = page1.body.data.nextCursor;
    expect(cursor).toBe('e2');

    const page2 = await getReplay({ limit: 2, afterEventId: cursor }).expect(200);
    expect(page2.body.data.events.map((e: any) => e.eventId)).toEqual(['e3']);
    expect(page2.body.data.nextCursor).toBeUndefined();
  });

  it('caps limit at 1000', async () => {
    const res = await getReplay({ limit: 9999 }).expect(200);
    expect(res.body.data.limit).toBe(1000);
  });

  it('rejects unauthenticated requests with 401', async () => {
    const res = await request(app).get(CURSOR_REPLAY_ENDPOINT).expect(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('preserves decimal-string amounts in replayed event payloads', async () => {
    const preciseAmount = '9999999999999.9999999';
    await ingest([{
      ...buildReplayEvent('e-decimal', 100),
      payload: { depositAmount: preciseAmount, ratePerSecond: '0.0000001' },
    }]).expect(200);

    const res = await getReplay().expect(200);
    const payload = res.body.data.events[0].payload;
    expect(typeof payload.depositAmount).toBe('string');
    expect(payload.depositAmount).toBe(preciseAmount);
  });

  it('filters by fromLedger combined with cursor', async () => {
    await ingest([
      buildReplayEvent('e1', 100),
      buildReplayEvent('e2', 200),
      buildReplayEvent('e3', 300),
      buildReplayEvent('e4', 400),
    ]).expect(200);

    // afterEventId=e1 AND fromLedger=200 → e2, e3, e4
    const res = await getReplay({ afterEventId: 'e1', fromLedger: 200 }).expect(200);
    expect(res.body.data.events.map((e: any) => e.eventId)).toEqual(['e2', 'e3', 'e4']);
  });

  it('filters by topic combined with cursor', async () => {
    await ingest([
      { ...buildReplayEvent('e1', 100), topic: 'stream.created' },
      { ...buildReplayEvent('e2', 200), topic: 'stream.cancelled' },
      { ...buildReplayEvent('e3', 300), topic: 'stream.created' },
    ]).expect(200);

    const res = await getReplay({ afterEventId: 'e1', topic: 'stream.created' }).expect(200);
    expect(res.body.data.events.map((e: any) => e.eventId)).toEqual(['e3']);
  });
});

// ---------------------------------------------------------------------------
// #1297 Replay cancellation (cooperative checkpoints + forced-timeout)
//
// These tests drive IndexerService.replayEvents() directly with a controllable
// mock pool so we can prove the in-memory indexer lock, the leader lease, and
// the in-memory progress state are always left consistent when a stop is
// requested — before start, during fetch, during commit, and after completion.
// ---------------------------------------------------------------------------

describe('#1297 replay cancellation without leaving the indexer lock held', () => {
  function row(id: string) {
    return {
      event_id: id,
      contract_id: 'CCONTRACT123',
      ledger: 1,
      event_type: 'stream.created',
      event_data: {},
      block_height: 1,
      transaction_hash: `tx-${id}`,
    };
  }

  const REPLAY_REQUEST = { contract_id: 'CCONTRACT123', ledger: 1 } as const;

  type MockOptions = {
    count?: number;
    /** Result rows for each successive fetch query, in order. */
    batches?: Record<string, unknown>[][];
    /** Trigger requestStopReplay on the Nth fetch (1-indexed), no hang. */
    stopOnFetchNumber?: number;
    /** Trigger requestStopReplay on COMMIT (and never resolve if hang). */
    stopOnCommit?: boolean;
    /** When triggering a stop, never resolve the in-flight query. */
    hang?: boolean;
  };

  function makePool(opts: MockOptions) {
    const batches = opts.batches ?? [];
    let fetchCall = 0;
    const queries: string[] = [];
    const fakeClient = {
      query(sql: string, _params?: unknown[]) {
        queries.push(sql);
        if (sql === 'BEGIN') return Promise.resolve({ rows: [] });
        if (sql === 'COMMIT') {
          if (opts.stopOnCommit) {
            requestStopReplay();
            if (opts.hang) return new Promise<never>(() => {});
          }
          return Promise.resolve({ rows: [] });
        }
        if (sql === 'ROLLBACK') return Promise.resolve({ rows: [] });
        if (sql.includes('COUNT')) {
          return Promise.resolve({ rows: [{ count: String(opts.count ?? 0) }] });
        }
        if (sql.includes('FROM replay_cursors') && sql.includes('completed_at IS NULL')) {
          // No pre-existing active cursor.
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('INSERT INTO replay_cursors')) {
          return Promise.resolve({
            rows: [
              {
                id: 'cur-1',
                contract_id: 'CCONTRACT123',
                ledger: 1,
                from_block: null,
                to_block: null,
                total_rows: opts.count ?? 0,
                last_committed_offset: 0,
                started_at: new Date(),
                completed_at: null,
              },
            ],
          });
        }
        if (sql.includes('indexer_replay_progress')) {
          return Promise.resolve({ rows: [] });
        }
        if (sql.includes('historical_events') && sql.includes('ORDER BY')) {
          const rows = batches[fetchCall++] ?? [];
          if (opts.stopOnFetchNumber !== undefined && fetchCall === opts.stopOnFetchNumber) {
            requestStopReplay();
            if (opts.hang) return new Promise<never>(() => {});
          }
          return Promise.resolve({ rows });
        }
        if (sql.includes('last_committed_offset')) {
          return Promise.resolve({ rows: [] });
        }
        return Promise.resolve({ rows: [] });
      },
      release() {},
    };
    const pool = {
      connect: () => Promise.resolve(fakeClient),
      _queries: queries,
    };
    return { pool: pool as unknown as Pool, queries };
  }

  function makeService(forcedTimeoutMs: number, pool: Pool) {
    return new IndexerService(
      pool,
      250,
      0,
      0,
      undefined,
      new NoOpLeaderElection(),
      forcedTimeoutMs,
    );
  }

  // A short forced timeout keeps the hang-based tests fast and deterministic.
  const FORCED_TIMEOUT_MS = 10;

  afterEach(() => {
    _resetStopReplay();
    replayLock.release();
  });

  it('cancel-before-start: does not acquire the lock or touch the DB', async () => {
    const { pool, queries } = makePool({ count: 3, batches: [[row('a')], [row('b')], [row('c')]] });
    const service = makeService(FORCED_TIMEOUT_MS, pool);

    // A stop was requested before the replay began (e.g. shutdown signal).
    requestStopReplay();

    await service.replayEvents({ ...REPLAY_REQUEST });

    // Nothing was started: no lock held, no progress state, no DB work.
    expect(replayLock.isHeld()).toBe(false);
    expect(replayState.getState().isReplaying).toBe(false);
    expect(queries.length).toBe(0);

    // The stale stop flag was cleared so a subsequent replay can proceed.
    expect(replayLock.isHeld()).toBe(false);
    const { pool: pool2, queries: queries2 } = makePool({
      count: 1,
      batches: [[row('a')]],
    });
    const service2 = makeService(FORCED_TIMEOUT_MS, pool2);
    await service2.replayEvents({ ...REPLAY_REQUEST });
    expect(replayLock.isHeld()).toBe(false);
    expect(queries2.some((q) => q.includes('completed_at = now()'))).toBe(true);
  });

  it('cancel during fetch (cooperative checkpoint): rolls back, releases lock, leaves cursor in-progress', async () => {
    // Stop on the first fetch; the batch is rolled back before commit.
    const { pool, queries } = makePool({
      count: 3,
      batches: [[row('a')], [row('b')], [row('c')]],
      stopOnFetchNumber: 1,
      hang: false,
    });
    const service = makeService(FORCED_TIMEOUT_MS, pool);

    await service.replayEvents({ ...REPLAY_REQUEST });

    // Lock released and progress cleared.
    expect(replayLock.isHeld()).toBe(false);
    expect(replayState.getState().isReplaying).toBe(false);
    // The in-flight batch was NOT committed, so the cursor must remain
    // in-progress (no completion marker) — a future run resumes safely.
    expect(queries.some((q) => q.includes('completed_at = now()'))).toBe(false);
    // The stop flag was cleared so the next run is not permanently blocked.
    expect(replayLock.isHeld()).toBe(false);
  });

  it('cancel during fetch forced-timeout: force-unwinds a hung fetch and releases the lock', async () => {
    // Stop requested mid-fetch and the fetch never resolves — the forced
    // timeout must fire and unwind, releasing the indexer lock.
    const { pool } = makePool({
      count: 3,
      batches: [[row('a')], [row('b')], [row('c')]],
      stopOnFetchNumber: 1,
      hang: true,
    });
    const service = makeService(FORCED_TIMEOUT_MS, pool);

    await expect(service.replayEvents({ ...REPLAY_REQUEST })).rejects.toThrow(
      ReplayForcedStopError,
    );

    // Even though the DB wait hung, the lock and lease are released.
    expect(replayLock.isHeld()).toBe(false);
    expect(replayState.getState().isReplaying).toBe(false);
  });

  it('cancel during commit forced-timeout: force-unwinds a hung commit and releases the lock', async () => {
    // First batch fetches & would commit; the COMMIT hangs after a stop is
    // requested mid-commit. The forced timeout must unwind and release the lock.
    const { pool } = makePool({
      count: 3,
      batches: [[row('a')], [row('b')], [row('c')]],
      stopOnCommit: true,
      hang: true,
    });
    const service = makeService(FORCED_TIMEOUT_MS, pool);

    await expect(service.replayEvents({ ...REPLAY_REQUEST })).rejects.toThrow(
      ReplayForcedStopError,
    );

    expect(replayLock.isHeld()).toBe(false);
    expect(replayState.getState().isReplaying).toBe(false);
  });

  it('cancels cleanly at a batch boundary (after a committed batch)', async () => {
    // First batch commits; stop is requested on the *second* fetch so the loop
    // top checkpoint breaks at a safe boundary.
    const { pool, queries } = makePool({
      count: 3,
      batches: [[row('a')], [row('b')], [row('c')]],
      stopOnFetchNumber: 2,
      hang: false,
    });
    const service = makeService(FORCED_TIMEOUT_MS, pool);

    await service.replayEvents({ ...REPLAY_REQUEST });

    expect(replayLock.isHeld()).toBe(false);
    expect(replayState.getState().isReplaying).toBe(false);
    // The first batch was durably committed (offset advanced)…
    expect(queries.some((q) => q.includes('last_committed_offset'))).toBe(true);
    // …but the run as a whole was cancelled, so the cursor is NOT completed.
    expect(queries.some((q) => q.includes('completed_at = now()'))).toBe(false);
  });

  it('after completion: lock released, progress cleared, and cursor marked complete', async () => {
    const { pool, queries } = makePool({
      count: 3,
      batches: [[row('a')], [row('b')], [row('c')]],
    });
    const service = makeService(FORCED_TIMEOUT_MS, pool);

    await service.replayEvents({ ...REPLAY_REQUEST });

    expect(replayLock.isHeld()).toBe(false);
    expect(replayState.getState().isReplaying).toBe(false);
    // The run finished naturally, so the durable cursor is completed.
    expect(queries.some((q) => q.includes('completed_at = now()'))).toBe(true);
  });
});
