/**
 * tests/metrics/wsBackpressure.registry.test.ts
 *
 * Registry wiring tests for the WebSocket backpressure / micro-batching
 * metric module (issue #2109).
 *
 * ## Acceptance criteria
 *
 *   1. Every `fluxora_ws_*` metric defined in `src/metrics/wsBackpressure.ts`
 *      is registered on the app registry (`registry` from `src/metrics.ts`)
 *      that `/metrics` scrapes — including the six batch and slow-client
 *      series that previously fell through to prom-client's global default
 *      registry and never reached Prometheus.
 *   2. Every one of those metric names appears in the exposition output of
 *      `await registry.metrics()` — i.e. the payload served at `/metrics`.
 *   3. Importing the module twice (as tests using `vi.resetModules()` do)
 *      does not raise a duplicate-registration error, and the module-level
 *      exports reuse the single registry instance rather than recreating
 *      collectors on a detached registry.
 */

import { describe, expect, it, vi } from 'vitest';
import { register as globalDefaultRegistry } from 'prom-client';
import { registry } from '../../src/metrics.js';
import {
  wsClientBufferedBytes,
  wsMaxBufferedBytes,
  wsBroadcastBatchFlushLatencySeconds,
  wsSlowClients,
  wsMaxSubscriptionsPerConnection,
  wsMaxOutboundQueuePerConnection,
  wsMaxOutboundQueueBytesPerConnection,
  wsMaxInboundMessageBytes,
  wsSubscriptionLimitViolationsTotal,
  wsOutboundQueueLimitViolationsTotal,
  wsInboundMessageSizeLimitViolationsTotal,
  wsStreamSubscriberCount,
  wsBatchFlushTotal,
  wsBatchEventsCoalescedTotal,
  wsBatchSizeExceededTotal,
  resetWsBackpressureMetrics,
} from '../../src/metrics/wsBackpressure.js';
import {
  wsConnectionHealthTotal,
} from '../../src/metrics/wsHealth.js';
import { wsAuthFailureTotal } from '../../src/metrics/businessMetrics.js';

/** Every `fluxora_ws_*` metric this module defines, keyed by export name. */
const wsMetrics = {
  wsClientBufferedBytes,
  wsMaxBufferedBytes,
  wsBroadcastBatchFlushLatencySeconds,
  wsSlowClients,
  wsMaxSubscriptionsPerConnection,
  wsMaxOutboundQueuePerConnection,
  wsMaxOutboundQueueBytesPerConnection,
  wsMaxInboundMessageBytes,
  wsSubscriptionLimitViolationsTotal,
  wsOutboundQueueLimitViolationsTotal,
  wsInboundMessageSizeLimitViolationsTotal,
  wsStreamSubscriberCount,
  wsBatchFlushTotal,
  wsBatchEventsCoalescedTotal,
  wsBatchSizeExceededTotal,
} as const;

/** The six series explicitly named in issue #2109. */
const ISSUE_2109_METRICS = [
  'fluxora_ws_broadcast_batch_flush_seconds',
  'fluxora_ws_slow_clients',
  'fluxora_ws_stream_subscriber_count',
  'fluxora_ws_batch_flush_total',
  'fluxora_ws_batch_events_coalesced_total',
  'fluxora_ws_batch_size_exceeded_total',
] as const;

describe('wsBackpressure metrics registry wiring (issue #2109)', () => {
  it('registers every fluxora_ws_* metric from the module on the app registry', () => {
    for (const [exportName, metric] of Object.entries(wsMetrics)) {
      expect(metric, `${exportName} should be defined`).toBeDefined();
      const name = (metric as unknown as { name: string }).name;
      expect(name.startsWith('fluxora_ws_'), `${exportName} name ${name}`).toBe(true);
      expect(
        registry.getSingleMetric(name),
        `${name} must be registered on the app registry served at /metrics`,
      ).toBe(metric);
    }
  });

  it('registers the six batch and slow-client metrics from issue #2109 on the app registry', () => {
    for (const name of ISSUE_2109_METRICS) {
      expect(registry.getSingleMetric(name), `${name} missing from app registry`).toBeDefined();
    }
  });

  it('exposes every fluxora_ws_* metric in the /metrics scrape output', async () => {
    const scrape = await registry.metrics();

    for (const name of Object.values(wsMetrics).map((m) => (m as unknown as { name: string }).name)) {
      expect(scrape, `scrape output must mention ${name}`).toContain(name);
    }

    // Cross-check the other fluxora_ws_* series living in sibling modules,
    // so the goal "all WebSocket metrics are exported from /metrics" holds.
    expect(scrape).toContain((wsConnectionHealthTotal as unknown as { name: string }).name);
    expect(scrape).toContain((wsAuthFailureTotal as unknown as { name: string }).name);
  });

  it('does not leak the six issue-#2109 metrics onto prom-client global default registry', () => {
    for (const name of ISSUE_2109_METRICS) {
      expect(
        globalDefaultRegistry.getSingleMetric(name),
        `${name} must not be registered on prom-client's global default registry`,
      ).toBeUndefined();
    }
  });

  it('does not raise duplicate-registration errors when the module is imported twice', async () => {
    // Warm reset keeps subsequent registry assertions deterministic even if
    // earlier suites observed counters.
    resetWsBackpressureMetrics();

    // A first re-import through a fresh module graph must not throw
    // "A metric with the name ... has already been registered".
    vi.resetModules();
    await import('../../src/metrics/wsBackpressure.js');

    vi.resetModules();
    await import('../../src/metrics/wsBackpressure.js');

    // The still-referenced registry keeps exposing every fluxora_ws_* name.
    const scrape = await registry.metrics();
    for (const name of ISSUE_2109_METRICS) {
      expect(scrape).toContain(name);
    }
  });
});
