import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LIVE_DB_TITLE_PATTERN,
  evaluateLiveDbReport,
  isLiveDbAssertion,
  run,
} from './assert-live-db-tests.mjs';

const CI_MANIFEST_SUITES = [
  {
    name: '/repo/tests/db/vacuumCollector.collect.test.ts',
    title: 'collectVacuumMetrics — partition rollup (live DB)',
  },
  {
    name: '/repo/tests/db/webhookOutbox.dispatchIndex.test.ts',
    title: 'webhook_outbox dispatch index (live DB)',
  },
  {
    name: '/repo/tests/db/streams.compositeIndexes.test.ts',
    title: 'streams composite pagination indexes (live DB)',
  },
  {
    name: '/repo/tests/db/hotPathQueryIndexes.test.ts',
    title: 'Hot-Path Query Indexes — Live DB Integration',
  },
  {
    name: '/repo/tests/db/logicalReplication.test.ts',
    title: 'Postgres Logical Replication (Live DB Integration Tests)',
  },
  {
    name: '/repo/tests/db/contractEvents.partitionPruning.test.ts',
    title: 'contract_events Partition Pruning (live DB)',
  },
  {
    name: '/repo/tests/db/rowMapping.schema.test.ts',
    title: 'replay_cursors row mapping schema contract (live DB)',
  },
  {
    name: '/repo/tests/db/migrations.atomicity.test.ts',
    title: 'migration atomicity (live PostgreSQL)',
  },
];

function makeReport(overrides = {}) {
  return {
    testResults: CI_MANIFEST_SUITES.map(({ name, title }) => ({
      name,
      assertionResults: [
        {
          ancestorTitles: ['offline contract'],
          title: 'validates offline contract',
          status: 'passed',
        },
        {
          ancestorTitles: [title],
          title: 'runs against live postgres',
          status: overrides[name] ?? 'passed',
        },
      ],
    })),
  };
}

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function writeReportFixture(report) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fluxora-live-db-'));
  tempDirs.push(dir);
  const reportPath = path.join(dir, 'live-db-vitest.json');
  fs.writeFileSync(reportPath, JSON.stringify(report), 'utf8');
  return reportPath;
}

function makeLogger() {
  const logs = [];
  const errors = [];
  return {
    logs,
    errors,
    log: (msg) => logs.push(msg),
    error: (msg) => errors.push(msg),
  };
}

describe('LIVE_DB_TITLE_PATTERN / isLiveDbAssertion', () => {
  it.each([
    'collectVacuumMetrics — partition rollup (live DB)',
    'Hot-Path Query Indexes — Live DB Integration',
    'Postgres Logical Replication (Live DB Integration Tests)',
    'migration atomicity (live PostgreSQL)',
    'custom suite (LIVE db)',
    'custom suite (Live Postgresql)',
  ])('matches title variant: %s', (title) => {
    expect(LIVE_DB_TITLE_PATTERN.test(title)).toBe(true);
    expect(isLiveDbAssertion({ ancestorTitles: [title] })).toBe(true);
  });

  it.each([
    'offline contract',
    'Hot-Path Query Indexes — Offline Contract',
    'migration transaction wrapping (offline)',
  ])('does not match non-live title: %s', (title) => {
    expect(LIVE_DB_TITLE_PATTERN.test(title)).toBe(false);
    expect(isLiveDbAssertion({ ancestorTitles: [title] })).toBe(false);
  });
});

describe('evaluateLiveDbReport', () => {
  it('passes and counts all 8 CI manifest suites when all live assertions pass', () => {
    const result = evaluateLiveDbReport(makeReport());
    expect(result.ok).toBe(true);
    expect(result.liveAssertions).toHaveLength(8);
    expect(result.passed).toHaveLength(8);
    expect(result.skipped).toHaveLength(0);
    expect(result.message).toBe('Live database tests executed: 8');
    expect(result.error).toBeNull();
  });

  it.each([
    '/repo/tests/db/hotPathQueryIndexes.test.ts',
    '/repo/tests/db/logicalReplication.test.ts',
    '/repo/tests/db/migrations.atomicity.test.ts',
  ])('fails when title-variant suite %s is skipped', (suiteName) => {
    const result = evaluateLiveDbReport(makeReport({ [suiteName]: 'skipped' }));
    expect(result.ok).toBe(false);
    expect(result.passed).toHaveLength(7);
    expect(result.skipped).toHaveLength(1);
    expect(result.error).toBe(
      'Live database tests must all execute; found 1 skipped test(s).',
    );
  });

  it('fails when pending or todo statuses are present', () => {
    const result = evaluateLiveDbReport(
      makeReport({
        '/repo/tests/db/vacuumCollector.collect.test.ts': 'pending',
        '/repo/tests/db/rowMapping.schema.test.ts': 'todo',
      }),
    );
    expect(result.ok).toBe(false);
    expect(result.skipped).toHaveLength(2);
    expect(result.error).toContain('found 2 skipped test(s)');
  });

  it('fails when no live assertions are reported', () => {
    const result = evaluateLiveDbReport({
      testResults: [
        {
          name: '/repo/tests/db/offline.test.ts',
          assertionResults: [
            { ancestorTitles: ['offline contract'], title: 'ok', status: 'passed' },
          ],
        },
      ],
    });
    expect(result.ok).toBe(false);
    expect(result.liveAssertions).toHaveLength(0);
    expect(result.error).toBe(
      'No live database tests were reported; the suite may have been skipped.',
    );
  });

  it('verifies expectedSuites when provided', () => {
    const expectedSuites = CI_MANIFEST_SUITES.map((s) =>
      s.name.replace('/repo/', ''),
    );
    expect(evaluateLiveDbReport(makeReport(), { expectedSuites }).ok).toBe(true);

    const reportMissingOne = {
      testResults: makeReport().testResults.slice(0, -1),
    };
    const missingResult = evaluateLiveDbReport(reportMissingOne, {
      expectedSuites,
    });
    expect(missingResult.ok).toBe(false);
    expect(missingResult.missingSuites).toEqual([
      'tests/db/migrations.atomicity.test.ts',
    ]);
    expect(missingResult.error).toContain('tests/db/migrations.atomicity.test.ts');
  });
});

describe('run (CLI entrypoint)', () => {
  const env = { DATABASE_URL: 'postgresql://test_user:test_password@localhost:5432/indexer_test' };

  it('returns 0 when all 8 live-DB suites pass', () => {
    const reportPath = writeReportFixture(makeReport());
    const logger = makeLogger();
    const code = run([reportPath], env, logger);
    expect(code).toBe(0);
    expect(logger.logs).toEqual(['Live database tests executed: 8']);
    expect(logger.errors).toEqual([]);
  });

  it('returns 1 when a suite is skipped', () => {
    const reportPath = writeReportFixture(
      makeReport({ '/repo/tests/db/migrations.atomicity.test.ts': 'skipped' }),
    );
    const logger = makeLogger();
    const code = run([reportPath], env, logger);
    expect(code).toBe(1);
    expect(logger.logs).toEqual(['Live database tests executed: 7']);
    expect(logger.errors).toEqual([
      'Live database tests must all execute; found 1 skipped test(s).',
    ]);
  });

  it('returns 1 when DATABASE_URL is missing', () => {
    const reportPath = writeReportFixture(makeReport());
    const logger = makeLogger();
    const code = run([reportPath], {}, logger);
    expect(code).toBe(1);
    expect(logger.errors).toEqual([
      'Live database tests require DATABASE_URL in CI.',
    ]);
  });

  it('returns 1 when report file cannot be read', () => {
    const logger = makeLogger();
    const code = run(['non-existent-report.json'], env, logger);
    expect(code).toBe(1);
    expect(logger.errors[0]).toMatch(/^Unable to read Vitest JSON report:/);
  });
});
