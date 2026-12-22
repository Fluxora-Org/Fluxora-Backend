import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WebSocket } from 'ws';

vi.mock('../metrics/wsBackpressure.js', () => ({
  recordWsBroadcastBatchFlushLatency: vi.fn(),
  wsBatchEventsCoalescedTotal: { inc: vi.fn() },
  wsBatchFlushTotal: { inc: vi.fn() },
  wsBatchSizeExceededTotal: { inc: vi.fn() },
}));

import {
  wsBatchEventsCoalescedTotal,
  wsBatchFlushTotal,
} from '../metrics/wsBackpressure.js';
import { InMemoryDedupCache } from '../redis/dedup.js';
import { SSE_STREAM_UPDATE_EVENT, sseEventBus } from '../streams/sseEmitter.js';
import { BatchAccumulator, type DeliverFrame } from './batching.js';
import { ConnectionRegistry, createClientState } from './connectionRegistry.js';
import { FANOUT_YIELD_BATCH } from './hubConfig.js';
import type { ClientState, StreamUpdateEvent } from './hubTypes.js';
import type { SubscriptionFilter } from './messageHandler.js';
import { SubscriptionRouter } from './subscriptionRouter.js';
import {
  broadcastEvent,
  dispatchEvent,
  type BroadcastDeps,
  type DeliverBatch,
  type FanoutDeps,
} from './fanout.js';

function fakeSocket(open = true): WebSocket {
  return { readyState: open ? WebSocket.OPEN : WebSocket.CLOSED } as unknown as WebSocket;
}

function registerSubscriber(
  registry: ConnectionRegistry,
  id: string,
  filter: SubscriptionFilter,
  open = true
): { ws: WebSocket; state: ClientState } {
  const ws = fakeSocket(open);
  const state = createClientState({ id, connectedAt: Date.now(), ip: '127.0.0.1' });
  registry.register(ws, state);
  registry.addSubscription(ws, filter);
  return { ws, state };
}

function makeEvent(overrides: Partial<StreamUpdateEvent> = {}): StreamUpdateEvent {
  return {
    streamId: 's1',
    eventId: 'e1',
    payload: { amount: '100' },
    ...overrides,
  };
}

interface TestHarness {
  registry: ConnectionRegistry;
  router: SubscriptionRouter;
  batches: BatchAccumulator;
  batchDeliver: ReturnType<typeof vi.fn<DeliverFrame>>;
  deliverBatch: ReturnType<typeof vi.fn<DeliverBatch>>;
  deps: FanoutDeps;
  droppedCount: () => number;
}

function createHarness(): TestHarness {
  let dropped = 0;
  const registry = new ConnectionRegistry();
  const router = new SubscriptionRouter(registry, 32, vi.fn(), vi.fn());
  const batchDeliver = vi.fn<DeliverFrame>(() => true);
  const batches = new BatchAccumulator(50, 10, batchDeliver);
  const deliverBatch = vi.fn<DeliverBatch>((batch) => {
    let sent = 0;
    for (const ws of batch) {
      if (ws.readyState === WebSocket.OPEN) {
        sent++;
      } else {
        dropped++;
      }
    }
    return sent;
  });

  const deps: FanoutDeps = { router, batches, deliverBatch };
  return {
    registry,
    router,
    batches,
    batchDeliver,
    deliverBatch,
    deps,
    droppedCount: () => dropped,
  };
}

describe('fanout', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('is a no-op when there are no matching subscribers', () => {
    const harness = createHarness();
    const enqueueSpy = vi.spyOn(harness.batches, 'enqueue');

    dispatchEvent(makeEvent(), harness.deps);

    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(harness.deliverBatch).not.toHaveBeenCalled();
  });

  it('yields to the event loop every FANOUT_YIELD_BATCH immediate subscribers', async () => {
    const harness = createHarness();
    const count = FANOUT_YIELD_BATCH * 2 + 1;
    for (let i = 0; i < count; i++) {
      registerSubscriber(harness.registry, `c${i}`, { streamId: 's1' });
    }

    const event = makeEvent({ correlationId: 'corr-yield' });
    dispatchEvent(event, harness.deps);

    // First chunk runs synchronously; remaining chunks are scheduled via setImmediate.
    expect(harness.deliverBatch).toHaveBeenCalledTimes(1);
    expect(harness.deliverBatch.mock.calls[0][0]).toHaveLength(FANOUT_YIELD_BATCH);

    await vi.runAllTimersAsync();

    expect(harness.deliverBatch).toHaveBeenCalledTimes(3);
    expect(harness.deliverBatch.mock.calls.map(([batch]) => batch.length)).toEqual([
      FANOUT_YIELD_BATCH,
      FANOUT_YIELD_BATCH,
      1,
    ]);

    const parsed = JSON.parse(harness.deliverBatch.mock.calls[0][1]) as {
      type: string;
      streamId: string;
      eventId: string;
      payload: unknown;
      correlationId?: string;
    };
    expect(parsed).toEqual({
      type: 'stream_update',
      streamId: 's1',
      eventId: 'e1',
      payload: { amount: '100' },
      correlationId: 'corr-yield',
    });
    expect(harness.deliverBatch.mock.calls[0][2]).toBe('s1');
    expect(harness.deliverBatch.mock.calls[0][3]).toBe('e1');
  });

  it('delivers only to subscribers whose streamId or recipientAddress filter matches', () => {
    const harness = createHarness();
    const matchingStream = registerSubscriber(harness.registry, 'match-stream', {
      streamId: 's1',
    });
    const matchingRecipient = registerSubscriber(harness.registry, 'match-recipient', {
      recipientAddress: 'G_RECIPIENT_1',
    });
    const otherStream = registerSubscriber(harness.registry, 'other-stream', {
      streamId: 's2',
    });
    const otherRecipient = registerSubscriber(harness.registry, 'other-recipient', {
      recipientAddress: 'G_RECIPIENT_2',
    });

    dispatchEvent(
      makeEvent({ payload: { recipientAddress: 'G_RECIPIENT_1' } }),
      harness.deps
    );

    expect(harness.deliverBatch).toHaveBeenCalledTimes(1);
    const recipients = harness.deliverBatch.mock.calls[0][0];
    expect(recipients).toContain(matchingStream.ws);
    expect(recipients).toContain(matchingRecipient.ws);
    expect(recipients).not.toContain(otherStream.ws);
    expect(recipients).not.toContain(otherRecipient.ws);
  });

  it('routes batched subscribers to BatchAccumulator and immediate subscribers to deliverBatch', () => {
    const harness = createHarness();
    const batched = registerSubscriber(harness.registry, 'batched-1', {
      streamId: 's1',
      batchingEnabled: true,
    });
    const immediate = registerSubscriber(harness.registry, 'immediate-1', {
      streamId: 's1',
    });
    const enqueueSpy = vi.spyOn(harness.batches, 'enqueue');

    dispatchEvent(makeEvent({ correlationId: 'corr-mixed' }), harness.deps);

    // Immediate subscriber receives a stream_update frame synchronously.
    expect(harness.deliverBatch).toHaveBeenCalledTimes(1);
    expect(harness.deliverBatch.mock.calls[0][0]).toEqual([immediate.ws]);
    const immediateFrame = JSON.parse(harness.deliverBatch.mock.calls[0][1]) as {
      type: string;
      streamId: string;
      eventId: string;
      correlationId?: string;
    };
    expect(immediateFrame.type).toBe('stream_update');
    expect(immediateFrame.correlationId).toBe('corr-mixed');

    // Batched subscriber is enqueued and flushed as a stream_update_batch frame.
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(enqueueSpy).toHaveBeenCalledWith(batched.ws, batched.state, {
      streamId: 's1',
      eventId: 'e1',
      payload: { amount: '100' },
      correlationId: 'corr-mixed',
    });
    expect(harness.batchDeliver).not.toHaveBeenCalled();

    vi.advanceTimersByTime(50);

    expect(harness.batchDeliver).toHaveBeenCalledTimes(1);
    const [targetWs, rawBatch, frameCount] = harness.batchDeliver.mock.calls[0];
    expect(targetWs).toBe(batched.ws);
    expect(frameCount).toBe(1);
    expect(JSON.parse(rawBatch)).toEqual({
      type: 'stream_update_batch',
      streamId: 's1',
      events: [
        {
          eventId: 'e1',
          payload: { amount: '100' },
          correlationId: 'corr-mixed',
        },
      ],
    });
    expect(wsBatchFlushTotal.inc).toHaveBeenCalledTimes(1);
    expect(wsBatchEventsCoalescedTotal.inc).toHaveBeenCalledWith(1);
  });

  it('does not call deliverBatch when all matching subscribers use batching', () => {
    const harness = createHarness();
    registerSubscriber(harness.registry, 'batched-only', {
      streamId: 's1',
      batchingEnabled: true,
    });

    dispatchEvent(makeEvent(), harness.deps);

    expect(harness.deliverBatch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(50);
    expect(harness.batchDeliver).toHaveBeenCalledTimes(1);
  });

  it('tracks dropped immediate frames and skips closed batched sockets on flush', () => {
    const harness = createHarness();
    registerSubscriber(harness.registry, 'closed-immediate', { streamId: 's1' }, false);
    registerSubscriber(harness.registry, 'open-immediate', { streamId: 's1' }, true);
    registerSubscriber(
      harness.registry,
      'closed-batched',
      { streamId: 's1', batchingEnabled: true },
      false
    );

    dispatchEvent(makeEvent(), harness.deps);
    vi.advanceTimersByTime(50);

    expect(harness.deliverBatch).toHaveBeenCalledTimes(1);
    expect(harness.deliverBatch.mock.results[0].value).toBe(1);
    expect(harness.droppedCount()).toBe(1);

    // Closed batched socket is dropped when the accumulator flushes.
    expect(harness.batchDeliver).not.toHaveBeenCalled();
    expect(wsBatchFlushTotal.inc).not.toHaveBeenCalled();
  });

  it('delivers all immediate subscribers synchronously at or below FANOUT_YIELD_BATCH without cancellation', () => {
    const harness = createHarness();
    for (let i = 0; i < FANOUT_YIELD_BATCH; i++) {
      registerSubscriber(harness.registry, `c${i}`, { streamId: 's1' });
    }

    const result = dispatchEvent(makeEvent(), harness.deps);

    expect(result).toBeUndefined();
    expect(dispatchEvent.length).toBe(2);
    expect(harness.deliverBatch).toHaveBeenCalledTimes(1);
    expect(harness.deliverBatch.mock.calls[0][0]).toHaveLength(FANOUT_YIELD_BATCH);
  });

  it('deduplicates repeated events and mirrors fresh events to SSE in broadcastEvent', async () => {
    const harness = createHarness();
    registerSubscriber(harness.registry, 'c1', { streamId: 's1' });
    const dedup = new InMemoryDedupCache();
    const deps: BroadcastDeps = { ...harness.deps, dedup };
    const sseListener = vi.fn<(event: StreamUpdateEvent) => void>();
    sseEventBus.on(SSE_STREAM_UPDATE_EVENT, sseListener);

    try {
      const event = makeEvent({ eventId: 'evt-dedup' });
      await broadcastEvent(event, deps);
      await broadcastEvent(event, deps);

      expect(sseListener).toHaveBeenCalledTimes(1);
      expect(sseListener).toHaveBeenCalledWith(event);
      expect(harness.deliverBatch).toHaveBeenCalledTimes(1);
    } finally {
      sseEventBus.off(SSE_STREAM_UPDATE_EVENT, sseListener);
      await dedup.close();
    }
  });
});
