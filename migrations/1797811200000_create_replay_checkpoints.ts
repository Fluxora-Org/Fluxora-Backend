/**
 * Migration: Create replay_checkpoints table.
 *
 * Durable progress checkpoints written by PostgresContractEventStore.saveCheckpoint
 * and read by PostgresContractEventStore.getCheckpoint. Without this table those
 * methods fail on a freshly migrated database with
 * `relation "replay_checkpoints" does not exist`.
 *
 * This is distinct from indexer_replay_progress: that table is keyed by a
 * replay_cursors UUID and keeps the offset on the cursor row, whereas these
 * checkpoints are keyed by the opaque cursorId used by the store interface and
 * advance monotonically via GREATEST on conflict.
 */

import type { ColumnDefinitions, MigrationBuilder } from 'node-pg-migrate';

export const shorthands: ColumnDefinitions | undefined = undefined;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.createTable(
    'replay_checkpoints',
    {
      cursor_id: {
        type: 'text',
        primaryKey: true,
      },
      total: {
        type: 'bigint',
        notNull: true,
      },
      last_committed_offset: {
        type: 'bigint',
        notNull: true,
        check: 'last_committed_offset >= 0',
      },
      status: {
        type: 'text',
        notNull: true,
        check: "status IN ('in-progress', 'completed')",
      },
      updated_at: {
        type: 'timestamptz',
        notNull: true,
        default: pgm.func('now()'),
      },
    },
    { ifNotExists: true },
  );
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.dropTable('replay_checkpoints', { ifExists: true });
}
