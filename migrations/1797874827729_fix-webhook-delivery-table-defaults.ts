import type { MigrationBuilder } from 'node-pg-migrate';

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(`
    ALTER TABLE webhook_deliveries
      ALTER COLUMN status SET DEFAULT 'pending',
      ALTER COLUMN attempts SET DEFAULT '[]'::jsonb;

    ALTER TABLE webhook_outbox_items
      ALTER COLUMN priority SET DEFAULT 'normal',
      ALTER COLUMN status SET DEFAULT 'pending';

    ALTER TABLE webhook_dlq
      ALTER COLUMN reason_code SET DEFAULT 'other';

    UPDATE webhook_deliveries
      SET status = 'pending'
      WHERE status = '''pending''';

    UPDATE webhook_outbox_items
      SET priority = 'normal'
      WHERE priority = '''normal''';

    UPDATE webhook_outbox_items
      SET status = 'pending'
      WHERE status = '''pending''';

    UPDATE webhook_dlq
      SET reason_code = 'other'
      WHERE reason_code = '''other''';
  `);
}

export async function down(_pgm: MigrationBuilder): Promise<void> {
  // Keep the corrected defaults; restoring the previous defaults would reintroduce the bug.
}
