/**
 * Live-DB integration test for streamRepository.upsertStream and getById.
 *
 * Verifies that inserting a stream encrypts PII addresses with pgcrypto
 * (`armor(pgp_sym_encrypt(...))`) and decrypts them back to plaintext via
 * `decrypt_stream_address` (`pgp_sym_decrypt(dearmor(...), ...)`) on a real
 * PostgreSQL database.
 *
 * Skipped automatically when DATABASE_URL is not pointing at a live database.
 *
 * Run against a migrated Postgres instance:
 *   DATABASE_URL=postgres://fluxora:pass@localhost:5432/fluxora_e2e \
 *     pnpm vitest run tests/db/streamRepository.live.test.ts
 */

import crypto from 'crypto';
import { describe, it, expect, afterAll } from 'vitest';
import { getPool, closePool } from '../../src/db/pool.js';
import { streamRepository } from '../../src/db/repositories/streamRepository.js';
import { PGP_MESSAGE_PREFIX } from '../../src/pii/pgcryptoEncryption.js';

const DATABASE_URL = process.env['DATABASE_URL'];
const OFFLINE_TEST_DATABASE_URL = 'postgresql://localhost/fluxora_test';
const hasExplicitDatabaseUrl = Boolean(
  DATABASE_URL && DATABASE_URL !== OFFLINE_TEST_DATABASE_URL,
);

const SENDER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const RECIPIENT = 'GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR';

describe.skipIf(!hasExplicitDatabaseUrl)('streamRepository live-DB round-trip', () => {
  const insertedIds: string[] = [];

  afterAll(async () => {
    if (insertedIds.length > 0) {
      const pool = getPool();
      await pool.query('DELETE FROM streams WHERE id = ANY($1::text[])', [insertedIds]);
    }
    await closePool();
  });

  it('inserts a stream with encrypted addresses and reads it back decrypted', async () => {
    const suffix = crypto.randomBytes(8).toString('hex');
    const id = `live-test-stream-${suffix}`;
    const txHash = `live-test-tx-${suffix}`;
    insertedIds.push(id);

    const upsert = await streamRepository.upsertStream({
      id,
      sender_address: SENDER,
      recipient_address: RECIPIENT,
      amount: '1000.0000000',
      streamed_amount: '0',
      remaining_amount: '1000.0000000',
      rate_per_second: '0.0000116',
      start_time: 1700000000,
      end_time: 0,
      contract_id: 'CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM',
      transaction_hash: txHash,
      event_index: 0,
    });

    expect(upsert.created).toBe(true);
    expect(upsert.stream.id).toBe(id);
    expect(upsert.stream.sender_address).toBe(SENDER);
    expect(upsert.stream.recipient_address).toBe(RECIPIENT);
    expect(upsert.stream.amount).toBe('1000.0000000');
    expect(upsert.stream.rate_per_second).toBe('0.0000116');

    // Verify ciphertext is stored ASCII-armored at rest in PostgreSQL
    const pool = getPool();
    const raw = await pool.query<{ sender_address: string; recipient_address: string }>(
      'SELECT sender_address, recipient_address FROM streams WHERE id = $1',
      [id],
    );
    expect(raw.rows).toHaveLength(1);
    expect(raw.rows[0]!.sender_address.startsWith(PGP_MESSAGE_PREFIX)).toBe(true);
    expect(raw.rows[0]!.recipient_address.startsWith(PGP_MESSAGE_PREFIX)).toBe(true);

    // Read back via repository and confirm transparent decryption
    const fetched = await streamRepository.getById(id, { forcePrimary: true });
    expect(fetched).toBeDefined();
    expect(fetched!.id).toBe(id);
    expect(fetched!.sender_address).toBe(SENDER);
    expect(fetched!.recipient_address).toBe(RECIPIENT);
    expect(fetched!.amount).toBe('1000.0000000');
  });
});
