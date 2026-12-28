/**
 * Shared pagination contract tests for ContractEventStore implementations.
 *
 * Both InMemoryContractEventStore and PostgresContractEventStore must page
 * events identically: (ledger ASC, eventId ASC) keyset ordering, cursor
 * advancing strictly after the cursor position, StaleCursorError for unknown
 * cursors, and offset ignored when a cursor is given.
 *
 * The Postgres store is exercised against a fake PgClientLike that faithfully
 * re-implements the query patterns the store issues, so the contract tests are
 * deterministic without a real database connection.
 */

import { describe, it, expect, beforeEach } from 'vitest';
import {
  InMemoryContractEventStore,
  PostgresContractEventStore,
  StaleCursorError,
  STALE_CURSOR_ERROR_CODE,
  type PgClientLike,
} from '../src/indexer/store.js';
import type { ContractEventRecord } from '../src/indexer/types.js';
import type { StreamEventReplayFilter } from '../src/db/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRecord(
  eventId: string,
  ledger: number,
  overrides: Partial<ContractEventRecord> = {},
): ContractEventRecord {
  return {
    eventId,
    ledger,
    contractId: 'contract-1',
    topic: 'stream.created',
    txHash: `tx-${eventId}`,
    txIndex: 0,
    operationIndex: 0,
    eventIndex: 0,
    payload: { amount: '1.0000000' },
    happenedAt: '2026-01-01T00:00:00.000Z',
    ledgerHash: `hash-${ledger}`,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Fake Postgres client
//
// Simulates the three SQL patterns PostgresContractEventStore.getEvents issues:
//
//   1. SELECT ledger … WHERE event_id = $1 LIMIT 1   (cursor lookup)
//   2. SELECT COUNT(*) AS count FROM …               (total count)
//   3. SELECT * FROM … ORDER BY ledger ASC, event_id ASC LIMIT $n OFFSET $m
//
// The client maintains a sorted in-memory table that mirrors what the real
// database would hold after the equivalent insertMany calls.
// ---------------------------------------------------------------------------

interface FakeRow {
  event_id: string;
  ledger: number;
  ledger_hash: string | null;
  contract_id: string;
  topic: string;
  tx_hash: string;
  tx_index: number;
  operation_index: number;
  event_index: number;
  payload: Record<string, unknown>;
  happened_at: string;
  ingested_at: string;
}

function recordToFakeRow(r: ContractEventRecord): FakeRow {
  return {
    event_id: r.eventId,
    ledger: r.ledger,
    ledger_hash: r.ledgerHash ?? null,
    contract_id: r.contractId,
    topic: r.topic,
    tx_hash: r.txHash,
    tx_index: r.txIndex,
    operation_index: r.operationIndex,
    event_index: r.eventIndex,
    payload: r.payload,
    happened_at: r.happenedAt,
    ingested_at: r.ingestedAt ?? new Date().toISOString(),
  };
}

function makeFakeClient(records: ContractEventRecord[]): PgClientLike {
  // Canonical sort order: ledger ASC, event_id ASC
  const sorted: FakeRow[] = records
    .map(recordToFakeRow)
    .sort((a, b) => a.ledger - b.ledger || a.event_id.localeCompare(b.event_id));

  return {
    query: async <T>(sql: string, values?: unknown[]) => {
      // ── cursor lookup ──────────────────────────────────────────────────
      if (/WHERE event_id = \$1 LIMIT 1/.test(sql)) {
        const targetId = values![0] as string;
        const row = sorted.find((r) => r.event_id === targetId);
        if (!row) return { rows: [] as T[], rowCount: 0 };
        return { rows: [{ ledger: row.ledger }] as T[], rowCount: 1 };
      }

      // ── apply WHERE predicates to get the working set ──────────────────
      // Parse the WHERE clause built by getEvents and filter the in-memory
      // rows to match. We only implement the predicates used by the tests.
      let filtered = [...sorted];
      // Extract everything between WHERE and the first ORDER BY / LIMIT, or
      // to end-of-string when neither is present (COUNT queries have neither).
      const whereMatch = sql.match(/WHERE\s+([\s\S]+?)(?:\s+ORDER BY|\s+LIMIT|$)/i);
      const where = whereMatch?.[1] ?? '';

      // Parse out the keyset predicate values by extracting positional params.
      // We rely on the fact that the store always adds keyset last.
      if (values && values.length > 0) {
        // fromLedger: ledger >= $n
        const fromLedgerMatch = where.match(/ledger >= \$(\d+)/);
        if (fromLedgerMatch) {
          const v = values[Number(fromLedgerMatch[1]) - 1] as number;
          filtered = filtered.filter((r) => r.ledger >= v);
        }
        // toledger: ledger <= $n
        const toLedgerMatch = where.match(/ledger <= \$(\d+)/);
        if (toLedgerMatch) {
          const v = values[Number(toLedgerMatch[1]) - 1] as number;
          filtered = filtered.filter((r) => r.ledger <= v);
        }
        // contractId: contract_id = $n
        const contractMatch = where.match(/contract_id = \$(\d+)/);
        if (contractMatch) {
          const v = values[Number(contractMatch[1]) - 1] as string;
          filtered = filtered.filter((r) => r.contract_id === v);
        }
        // topic: topic = $n
        const topicMatch = where.match(/topic = \$(\d+)/);
        if (topicMatch) {
          const v = values[Number(topicMatch[1]) - 1] as string;
          filtered = filtered.filter((r) => r.topic === v);
        }
        // keyset: (ledger > $a OR (ledger = $a AND event_id > $b))
        const keysetMatch = where.match(/ledger > \$(\d+).*?event_id > \$(\d+)/s);
        if (keysetMatch) {
          const cursorLedger = values[Number(keysetMatch[1]) - 1] as number;
          const cursorEventId = values[Number(keysetMatch[2]) - 1] as string;
          filtered = filtered.filter(
            (r) =>
              r.ledger > cursorLedger ||
              (r.ledger === cursorLedger && r.event_id.localeCompare(cursorEventId) > 0),
          );
        }
      }

      // ── COUNT(*) ───────────────────────────────────────────────────────
      if (/SELECT COUNT\(\*\)/.test(sql)) {
        return { rows: [{ count: String(filtered.length) }] as T[], rowCount: 1 };
      }

      // ── data query with LIMIT / OFFSET ─────────────────────────────────
      if (/SELECT \*/.test(sql)) {
        const limitMatch = sql.match(/LIMIT \$(\d+)/);
        const offsetMatch = sql.match(/OFFSET \$(\d+)/);
        const lim = limitMatch ? (values![Number(limitMatch[1]) - 1] as number) : filtered.length;
        const off = offsetMatch ? (values![Number(offsetMatch[1]) - 1] as number) : 0;
        const page = filtered.slice(off, off + lim);
        return { rows: page as T[], rowCount: page.length };
      }

      // Fallback for any other queries (insertMany, etc.) — not used here.
      return { rows: [] as T[], rowCount: 0 };
    },
  };
}

// ---------------------------------------------------------------------------
// Store factory: returns both store types pre-loaded with the given records
// ---------------------------------------------------------------------------

type StoreUnderTest =
  | { kind: 'memory'; store: InMemoryContractEventStore }
  | { kind: 'postgres'; store: PostgresContractEventStore };

async function makeStores(records: ContractEventRecord[]): Promise<StoreUnderTest[]> {
  const memory = new InMemoryContractEventStore();
  await memory.insertMany(records);

  const postgres = new PostgresContractEventStore(makeFakeClient(records));

  return [
    { kind: 'memory', store: memory },
    { kind: 'postgres', store: postgres },
  ];
}

// ---------------------------------------------------------------------------
// Contract tests
// ---------------------------------------------------------------------------

describe('ContractEventStore pagination contract', () => {
  // ── 1. Multi-ledger paging ──────────────────────────────────────────────
  describe('multi-ledger paging delivers every event exactly once in (ledger, eventId) order', () => {
    // Events deliberately created in scrambled order to verify sort stability.
    const records: ContractEventRecord[] = [
      makeRecord('e-10-b', 10),
      makeRecord('e-10-a', 10),
      makeRecord('e-20-a', 20),
      makeRecord('e-30-a', 30),
      makeRecord('e-30-b', 30),
      makeRecord('e-20-b', 20),
    ];

    // Expected canonical order after (ledger ASC, eventId ASC) sort:
    // e-10-a (ledger 10), e-10-b (ledger 10),
    // e-20-a (ledger 20), e-20-b (ledger 20),
    // e-30-a (ledger 30), e-30-b (ledger 30)
    const canonicalOrder = ['e-10-a', 'e-10-b', 'e-20-a', 'e-20-b', 'e-30-a', 'e-30-b'];

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])('%s store: page-1 returns first two events, nextCursor points at second', async (_label, kind) => {
      const stores = await makeStores(records);
      const { store } = stores.find((s) => s.kind === kind)!;

      const page1 = await store.getEvents({ limit: 2 });
      expect(page1.events.map((e) => e.eventId)).toEqual(canonicalOrder.slice(0, 2));
      expect(page1.nextCursor).toBe(canonicalOrder[1]);
      expect(page1.offset).toBe(0);
    });

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])('%s store: page-2 picks up after cursor, returns next two events', async (_label, kind) => {
      const stores = await makeStores(records);
      const { store } = stores.find((s) => s.kind === kind)!;

      const page1 = await store.getEvents({ limit: 2 });
      const page2 = await store.getEvents({ limit: 2, afterEventId: page1.nextCursor });
      expect(page2.events.map((e) => e.eventId)).toEqual(canonicalOrder.slice(2, 4));
      expect(page2.nextCursor).toBe(canonicalOrder[3]);
    });

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])('%s store: page-3 returns last two events with no nextCursor', async (_label, kind) => {
      const stores = await makeStores(records);
      const { store } = stores.find((s) => s.kind === kind)!;

      const page1 = await store.getEvents({ limit: 2 });
      const page2 = await store.getEvents({ limit: 2, afterEventId: page1.nextCursor });
      const page3 = await store.getEvents({ limit: 2, afterEventId: page2.nextCursor });
      expect(page3.events.map((e) => e.eventId)).toEqual(canonicalOrder.slice(4, 6));
      expect(page3.nextCursor).toBeUndefined();
    });

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])('%s store: cursor at a ledger boundary advances into the next ledger', async (_label, kind) => {
      const stores = await makeStores(records);
      const { store } = stores.find((s) => s.kind === kind)!;

      // cursor is the last event in ledger 10 — next page must start at ledger 20
      const result = await store.getEvents({ limit: 2, afterEventId: 'e-10-b' });
      expect(result.events[0]!.eventId).toBe('e-20-a');
      expect(result.events[0]!.ledger).toBe(20);
    });

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])(
      '%s store: full sequential scan via cursor collects all events without duplicates',
      async (_label, kind) => {
        const stores = await makeStores(records);
        const { store } = stores.find((s) => s.kind === kind)!;

        const collected: string[] = [];
        let cursor: string | undefined;
        do {
          const filter: StreamEventReplayFilter = { limit: 2, ...(cursor ? { afterEventId: cursor } : {}) };
          const result = await store.getEvents(filter);
          for (const e of result.events) collected.push(e.eventId);
          cursor = result.nextCursor;
        } while (cursor !== undefined);

        expect(collected).toEqual(canonicalOrder);
        expect(new Set(collected).size).toBe(canonicalOrder.length);
      },
    );
  });

  // ── 2. Unknown cursor throws StaleCursorError ───────────────────────────
  describe('unknown cursor throws StaleCursorError', () => {
    const records: ContractEventRecord[] = [makeRecord('existing-event', 100)];

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])('%s store: throws StaleCursorError for a cursor that does not exist', async (_label, kind) => {
      const stores = await makeStores(records);
      const { store } = stores.find((s) => s.kind === kind)!;

      await expect(store.getEvents({ afterEventId: 'ghost-cursor' })).rejects.toBeInstanceOf(
        StaleCursorError,
      );
    });

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])('%s store: StaleCursorError carries the STALE_CURSOR code', async (_label, kind) => {
      const stores = await makeStores(records);
      const { store } = stores.find((s) => s.kind === kind)!;

      await expect(store.getEvents({ afterEventId: 'evicted-id' })).rejects.toMatchObject({
        code: STALE_CURSOR_ERROR_CODE,
        afterEventId: 'evicted-id',
      });
    });

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])(
      '%s store: a cursor that is the last event in the store returns an empty page (not StaleCursorError)',
      async (_label, kind) => {
        const stores = await makeStores(records);
        const { store } = stores.find((s) => s.kind === kind)!;

        const result = await store.getEvents({ afterEventId: 'existing-event' });
        expect(result.events).toHaveLength(0);
        expect(result.nextCursor).toBeUndefined();
      },
    );
  });

  // ── 3. Cursor + offset: offset is ignored when cursor is given ──────────
  describe('offset is ignored when afterEventId cursor is given', () => {
    const records: ContractEventRecord[] = [
      makeRecord('e1', 1),
      makeRecord('e2', 2),
      makeRecord('e3', 3),
      makeRecord('e4', 4),
      makeRecord('e5', 5),
    ];

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])(
      '%s store: supplying offset=2 alongside a cursor does not skip extra events',
      async (_label, kind) => {
        const stores = await makeStores(records);
        const { store } = stores.find((s) => s.kind === kind)!;

        // cursor is at e2; without offset the next event should be e3.
        // Passing offset=2 must not cause the store to additionally skip e3 and e4.
        const result = await store.getEvents({ afterEventId: 'e2', offset: 2, limit: 10 });
        expect(result.events[0]!.eventId).toBe('e3');
        expect(result.offset).toBe(0);
      },
    );

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])(
      '%s store: result.offset is 0 regardless of the offset supplied with a cursor',
      async (_label, kind) => {
        const stores = await makeStores(records);
        const { store } = stores.find((s) => s.kind === kind)!;

        const result = await store.getEvents({ afterEventId: 'e1', offset: 99, limit: 10 });
        expect(result.offset).toBe(0);
      },
    );

    it.each([
      ['memory', 'memory' as const],
      ['postgres', 'postgres' as const],
    ])(
      '%s store: without a cursor, offset is applied normally',
      async (_label, kind) => {
        const stores = await makeStores(records);
        const { store } = stores.find((s) => s.kind === kind)!;

        const result = await store.getEvents({ offset: 2, limit: 10 });
        // Events are e1..e5 sorted; skip 2 → start at e3
        expect(result.events[0]!.eventId).toBe('e3');
        expect(result.offset).toBe(2);
      },
    );
  });
});
