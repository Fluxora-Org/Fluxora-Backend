/**
 * Regression tests for the Postgres checkpoint methods in
 * `PostgresContractEventStore` (issue: replay_checkpoints had no migration).
 *
 * - The mock-client suite pins the SQL and parameter order, including the
 *   monotonic `GREATEST` upsert and the row-to-checkpoint mapping.
 * - The live-DB round trip runs only when an explicit DATABASE_URL is set,
 *   matching the gating used by the other tests/db suites.
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import {
  PostgresContractEventStore,
  type PgClientLike,
  type ReplayProgressCheckpoint,
} from '../../src/indexer/store.js';

function createMockClient(rows: Record<string, unknown>[] = []) {
  const query = vi.fn().mockResolvedValue({ rows, rowCount: rows.length });
  return { client: { query } as unknown as PgClientLike, query };
}

describe('PostgresContractEventStore checkpoints (mock client)', () => {
  it('upserts into replay_checkpoints with monotonic offsets', async () => {
    const { client, query } = createMockClient();
    const store = new PostgresContractEventStore(client);
    const checkpoint: ReplayProgressCheckpoint = {
      cursorId: 'cursor-1',
      total: 120,
      lastCommittedOffset: 40,
      status: 'in-progress',
      updatedAt: '2026-12-21T00:00:00.000Z',
    };

    await store.saveCheckpoint(checkpoint);

    expect(query).toHaveBeenCalledTimes(1);
    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('INSERT INTO replay_checkpoints');
    expect(sql).toContain('last_committed_offset = GREATEST(');
    expect(values).toEqual([
      'cursor-1',
      120,
      40,
      'in-progress',
      '2026-12-21T00:00:00.000Z',
    ]);
  });

  it('lets the database default updated_at when the checkpoint omits it', async () => {
    const { client, query } = createMockClient();
    const store = new PostgresContractEventStore(client);

    await store.saveCheckpoint({
      cursorId: 'cursor-2',
      total: 10,
      lastCommittedOffset: 0,
      status: 'completed',
    });

    const [, values] = query.mock.calls[0] as [string, unknown[]];
    expect(values[4]).toBeNull();
  });

  it('maps a stored row into a checkpoint', async () => {
    const updatedAt = new Date('2026-12-21T01:02:03.000Z');
    const { client, query } = createMockClient([
      {
        cursor_id: 'cursor-3',
        total: '57',
        last_committed_offset: '12',
        status: 'completed',
        updated_at: updatedAt,
      },
    ]);
    const store = new PostgresContractEventStore(client);

    await expect(store.getCheckpoint('cursor-3')).resolves.toEqual({
      cursorId: 'cursor-3',
      total: 57,
      lastCommittedOffset: 12,
      status: 'completed',
      updatedAt: updatedAt.toISOString(),
    });
    const [sql, values] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('FROM replay_checkpoints WHERE cursor_id = $1');
    expect(values).toEqual(['cursor-3']);
  });

  it('returns null when no checkpoint exists', async () => {
    const { client } = createMockClient();
    const store = new PostgresContractEventStore(client);

    await expect(store.getCheckpoint('missing')).resolves.toBeNull();
  });
});

const DATABASE_URL = process.env['DATABASE_URL'];
const OFFLINE_TEST_DATABASE_URL = 'postgresql://localhost/fluxora_test';
const hasExplicitDatabaseUrl = Boolean(DATABASE_URL && DATABASE_URL !== OFFLINE_TEST_DATABASE_URL);

describe.skipIf(!hasExplicitDatabaseUrl)('replay_checkpoints round trip (live DB)', () => {
  let client: pg.Client;
  let connected = false;
  const cursorId = `checkpoint-test-${process.pid}-${Date.now()}`;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: DATABASE_URL, connectionTimeoutMillis: 5000 });
    await client.connect();
    connected = true;
  });

  afterAll(async () => {
    if (connected) {
      await client.query('DELETE FROM replay_checkpoints WHERE cursor_id = $1', [cursorId]);
      await client.end();
    }
  });

  it('saves, advances without regressing, and reads the checkpoint back', async () => {
    const store = new PostgresContractEventStore(client as unknown as PgClientLike);

    await store.saveCheckpoint({
      cursorId,
      total: 100,
      lastCommittedOffset: 30,
      status: 'in-progress',
    });

    await store.saveCheckpoint({
      cursorId,
      total: 100,
      lastCommittedOffset: 10,
      status: 'completed',
    });

    const checkpoint = await store.getCheckpoint(cursorId);
    expect(checkpoint).not.toBeNull();
    expect(checkpoint).toMatchObject({
      cursorId,
      total: 100,
      lastCommittedOffset: 30,
      status: 'completed',
    });
    expect(checkpoint?.updatedAt).toBeTruthy();
  });
});
