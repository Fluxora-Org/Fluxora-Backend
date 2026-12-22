import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  existsSync: vi.fn(),
  readdirSync: vi.fn(),
  connect: vi.fn(),
  query: vi.fn(),
  end: vi.fn(),
}));

vi.mock('fs', () => ({
  default: { existsSync: mocks.existsSync, readdirSync: mocks.readdirSync },
}));

vi.mock('pg', () => ({
  default: {
    Client: class {
      connect = mocks.connect;
      query = mocks.query;
      end = mocks.end;
    },
  },
}));

import {
  checkPendingMigrations,
  PendingMigrationsError,
} from '../../src/db/migrate.js';

const files = ['1000_first.ts', '1001_second.ts', 'run.ts', 'notes.md'];

describe('checkPendingMigrations', () => {
  const original = process.env.DATABASE_URL;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.DATABASE_URL = 'postgresql://user:pass@localhost:5432/fluxora';
    mocks.existsSync.mockReturnValue(true);
    mocks.readdirSync.mockReturnValue(files);
    mocks.connect.mockResolvedValue(undefined);
    mocks.end.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (original === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = original;
  });

  it('throws PendingMigrationsError naming the pending files', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ exists: true }] })
      .mockResolvedValueOnce({ rows: [{ name: '1000_first' }] });

    const err = await checkPendingMigrations().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PendingMigrationsError);
    expect((err as PendingMigrationsError).pending).toEqual(['1001_second']);
    expect((err as Error).message).toContain('1001_second');
    expect(mocks.end).toHaveBeenCalled();
  });

  it('resolves when every migration is applied', async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ exists: true }] })
      .mockResolvedValueOnce({
        rows: [{ name: '1000_first' }, { name: '1001_second' }],
      });

    await expect(checkPendingMigrations()).resolves.toBeUndefined();
  });

  it('treats every migration as pending when the table is missing', async () => {
    mocks.query.mockResolvedValueOnce({ rows: [{ exists: false }] });

    const err = await checkPendingMigrations().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PendingMigrationsError);
    expect((err as PendingMigrationsError).pending).toEqual([
      '1000_first',
      '1001_second',
    ]);
  });
});
