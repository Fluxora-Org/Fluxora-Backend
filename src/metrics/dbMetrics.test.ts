import { beforeEach, describe, expect, it } from 'vitest';
import {
  dbQueryDurationSeconds,
  dbQueryErrorsTotal,
  dbSlowQueriesTotal,
} from './dbMetrics.js';

describe('database metrics', () => {
  beforeEach(() => {
    dbQueryDurationSeconds.reset();
    dbQueryErrorsTotal.reset();
    dbSlowQueriesTotal.reset();
  });

  it('records query duration by repository and operation', async () => {
    dbQueryDurationSeconds.observe({ repository: 'streamRepository', operation: 'select' }, 0.025);

    const metric = await dbQueryDurationSeconds.get();
    expect(metric.values).toContainEqual(
      expect.objectContaining({
        labels: { repository: 'streamRepository', operation: 'select' },
        metricName: 'fluxora_db_query_duration_seconds_sum',
        value: 0.025,
      })
    );
    expect(metric.values).toContainEqual(
      expect.objectContaining({
        labels: { repository: 'streamRepository', operation: 'select' },
        metricName: 'fluxora_db_query_duration_seconds_count',
        value: 1,
      })
    );
  });

  it('records query failures by bounded error type', async () => {
    dbQueryErrorsTotal.inc({ error_type: 'query_timeout' });

    const metric = await dbQueryErrorsTotal.get();
    expect(metric.values).toContainEqual(
      expect.objectContaining({
        labels: { error_type: 'query_timeout' },
        value: 1,
      })
    );
  });

  it('records slow queries by table hint', async () => {
    dbSlowQueriesTotal.inc({ table_hint: 'streams' });

    const metric = await dbSlowQueriesTotal.get();
    expect(metric.values).toContainEqual(
      expect.objectContaining({
        labels: { table_hint: 'streams' },
        value: 1,
      })
    );
  });
});
