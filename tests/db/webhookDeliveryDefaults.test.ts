import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const databaseUrl = process.env['DATABASE_URL'];
const offlineTestDatabaseUrl = 'postgresql://localhost/fluxora_test';
const isLiveDb = Boolean(databaseUrl && databaseUrl !== offlineTestDatabaseUrl);

describe.skipIf(!isLiveDb)('webhook delivery defaults (live DB)', () => {
  let client: pg.Client;

  beforeAll(async () => {
    client = new pg.Client({ connectionString: databaseUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
  });

  it('uses the intended defaults on all webhook delivery tables', async () => {
    const result = await client.query<{
      table_name: string;
      column_name: string;
      column_default: string | null;
    }>(`
      SELECT table_name, column_name, column_default
      FROM information_schema.columns
      WHERE table_schema = current_schema()
        AND (table_name, column_name) IN (
          ('webhook_deliveries', 'status'),
          ('webhook_deliveries', 'attempts'),
          ('webhook_outbox_items', 'priority'),
          ('webhook_outbox_items', 'status'),
          ('webhook_dlq', 'reason_code')
        )
    `);

    const actual = Object.fromEntries(
      result.rows.map(({ table_name, column_name, column_default }) => [
        `${table_name}.${column_name}`,
        column_default,
      ]),
    );

    expect(actual).toEqual({
      'webhook_deliveries.status': "'pending'::text",
      'webhook_deliveries.attempts': "'[]'::jsonb",
      'webhook_outbox_items.priority': "'normal'::text",
      'webhook_outbox_items.status': "'pending'::text",
      'webhook_dlq.reason_code': "'other'::text",
    });
  });
});
