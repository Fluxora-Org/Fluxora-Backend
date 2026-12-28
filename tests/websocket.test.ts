/**
 * Integration tests for the WebSocket stream channel.
 *
 * Covers backward compatibility layer that delegates to StreamHub.
 *
 * Note: These tests verify that the deprecated streamChannel API still works
 * by delegating to StreamHub, which requires clients to subscribe.
 */

import { createServer } from 'http';
import { WebSocket } from 'ws';
import {
  attachWebSocketServer,
  broadcast,
  getConnectionCount,
  closeWebSocketServer,
} from '../src/websockets/streamChannel.js';
import {
  createStreamHub,
  getStreamHub,
  resetStreamHub,
  type StreamHub,
} from '../src/ws/hub.js';
import { InMemoryContractEventStore } from '../src/indexer/store.js';

// ── Helpers ──────────────────────────────────────────────────────────────────

function waitForMessage(ws: WebSocket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    ws.once('message', (data) => resolve(JSON.parse(data.toString())));
    ws.once('error', reject);
  });
}

function waitForClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

function connectClient(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/streams`);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

function sendSubscribe(ws: WebSocket, streamId: string): void {
  ws.send(JSON.stringify({ type: 'subscribe', streamId }));
}

// ── Test suite ───────────────────────────────────────────────────────────────

describe('WebSocket stream channel (backward compatibility)', () => {
  let server: ReturnType<typeof createServer>;
  let port: number;

  beforeEach(async () => {
    server = createServer();
    attachWebSocketServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as any).port;
  });

  afterEach(async () => {
    await closeWebSocketServer();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  // ── 1. Successful connection and event receipt ──────────────────────────

  it('delivers a broadcast event to a subscribed client', async () => {
    const ws = await connectClient(port);
    
    // Client must subscribe to receive messages
    sendSubscribe(ws, 'stream-abc');
    await sleep(30);

    const msgPromise = waitForMessage(ws);
    broadcast({
      event: 'stream.created',
      streamId: 'stream-abc',
      payload: { sender: 'GABC', recipient: 'GXYZ', depositAmount: '100' },
      timestamp: '2026-01-01T00:00:00.000Z',
    });

    const msg = await msgPromise;
    expect((msg as any).type).toBe('stream_update');
    expect((msg as any).streamId).toBe('stream-abc');

    ws.close();
  });

  it('does not deliver events to unsubscribed clients', async () => {
    const ws = await connectClient(port);
    
    // Don't subscribe - client should not receive messages
    const received: unknown[] = [];
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));
    
    broadcast({
      event: 'stream.created',
      streamId: 'stream-xyz',
      payload: { sender: 'GABC', recipient: 'GXYZ', depositAmount: '100' },
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    
    await sleep(50);
    expect(received).toHaveLength(0);
    
    ws.close();
  });

  it('delivers events to multiple subscribed clients', async () => {
    const [ws1, ws2] = await Promise.all([connectClient(port), connectClient(port)]);

    // Both clients subscribe
    sendSubscribe(ws1, 's1');
    sendSubscribe(ws2, 's1');
    await sleep(30);

    const [p1, p2] = [waitForMessage(ws1), waitForMessage(ws2)];
    broadcast({ event: 'stream.updated', streamId: 's1', payload: {}, timestamp: new Date().toISOString() });

    const [m1, m2] = await Promise.all([p1, p2]);
    expect((m1 as any).type).toBe('stream_update');
    expect((m2 as any).type).toBe('stream_update');

    ws1.close();
    ws2.close();
  });

  // ── 2. No-op when no clients ────────────────────────────────────────────

  it('broadcast is a no-op when no clients are connected', () => {
    expect(getConnectionCount()).toBe(0);
    expect(() =>
      broadcast({ event: 'stream.cancelled', streamId: 's0', payload: {}, timestamp: new Date().toISOString() })
    ).not.toThrow();
  });

  // ── 3. Connection count tracking ────────────────────────────────────────

  it('tracks connection count accurately', async () => {
    expect(getConnectionCount()).toBe(0);

    const ws1 = await connectClient(port);
    await sleep(20);
    expect(getConnectionCount()).toBe(1);

    const ws2 = await connectClient(port);
    await sleep(20);
    expect(getConnectionCount()).toBe(2);

    ws1.close();
    await sleep(50);
    expect(getConnectionCount()).toBe(1);

    ws2.close();
    await sleep(50);
    expect(getConnectionCount()).toBe(0);
  });

  // ── 4. Disconnected client cleaned up before broadcast ──────────────────

  it('does not throw when a client disconnects before broadcast completes', async () => {
    const ws = await connectClient(port);
    await sleep(20);

    // Terminate abruptly (no close handshake)
    ws.terminate();
    await sleep(50);

    expect(() =>
      broadcast({ event: 'stream.updated', streamId: 's2', payload: {}, timestamp: new Date().toISOString() })
    ).not.toThrow();
  });
});

// ── Integration: hub attached to a plain http.Server (no DB) ─────────────────
//
// These tests mirror how src/index.ts wires the hub: create a bare http.Server,
// call createStreamHub(server, { eventStore }), listen on port 0, then verify
// that /ws/streams connections, subscriptions, broadcasts, and replay all work.
//
// No database or Redis is required: an InMemoryContractEventStore is used as
// the eventStore (matching defaultIndexerEventStore from index.ts), and
// subscriptions use recipientAddress (a valid Stellar key) with a JWT whose
// `sub` matches — that path skips the DB lookup in SubscriptionRouter.authorize.

import jwt from 'jsonwebtoken';

// A valid Stellar G-address (passes StrKey checksum validation).
const RECIPIENT = 'GCCFZVJYMLYWVOSZ63KUEAQSHYOYEEHZVNEK2EJBIEWJLDKAE6WFEGT7';
const JWT_SECRET = 'hub-attach-test-secret-32chars!!';

function makeToken(subject: string): string {
  return jwt.sign({ sub: subject }, JWT_SECRET, { expiresIn: '5m' });
}

function connectAuth(port: number, subject: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const token = makeToken(subject);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/streams`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req: unknown, res: { statusCode: number }) => {
      reject(new Error(`HTTP ${res.statusCode}`));
    });
  });
}

describe('StreamHub attached to http.Server (index.ts wiring)', () => {
  let server: ReturnType<typeof createServer>;
  let hub: StreamHub;
  let port: number;
  const eventStore = new InMemoryContractEventStore();

  beforeEach(async () => {
    eventStore.reset();
    server = createServer();
    hub = createStreamHub(server, {
      eventStore,
      wsAuthRequired: true,
      jwtSecret: JWT_SECRET,
      // Disable timers that would keep the event loop alive in tests.
      backpressureCollector: { intervalMs: 0 },
      healthProbeIntervalMs: 0,
      batching: { flushMs: 5 },
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    await hub.gracefulClose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    resetStreamHub();
  });

  // ── connect ────────────────────────────────────────────────────────────

  it('/ws/streams accepts authenticated connections', async () => {
    const ws = await connectAuth(port, RECIPIENT);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    ws.close();
  });

  it('getStreamHub() returns the hub after attachment', () => {
    expect(getStreamHub()).toBe(hub);
  });

  it('hub has the event store set', () => {
    expect(hub.getEventStore()).toBe(eventStore);
  });

  it('guard: second createStreamHub call when hub already exists is a no-op for index.ts pattern', () => {
    // Simulate the guard in index.ts: if (!getStreamHub()) createStreamHub(...)
    const existing = getStreamHub();
    if (!existing) {
      // Should not reach here — hub was created in beforeEach.
      createStreamHub(server, { eventStore });
    }
    // The singleton is still the original hub from beforeEach.
    expect(getStreamHub()).toBe(hub);
  });

  // ── subscribe + broadcast ──────────────────────────────────────────────

  it('broadcasts a stream_update to a client subscribed by recipientAddress', async () => {
    const ws = await connectAuth(port, RECIPIENT);
    // Subscribe by recipientAddress — does not require a DB lookup.
    ws.send(JSON.stringify({ type: 'subscribe', filter: { recipientAddress: RECIPIENT } }));
    await sleep(30);

    const msgPromise = waitForMessage(ws);
    await hub.broadcast({
      streamId: 'stream-1',
      eventId: 'evt-1',
      recipientAddress: RECIPIENT,
      payload: { status: 'active' },
    });

    const msg = await msgPromise as Record<string, unknown>;
    expect(msg.type).toBe('stream_update');
    expect(msg.streamId).toBe('stream-1');
    expect(msg.eventId).toBe('evt-1');

    ws.close();
  });

  it('does not deliver events whose recipientAddress does not match the subscription', async () => {
    const ws = await connectAuth(port, RECIPIENT);
    ws.send(JSON.stringify({ type: 'subscribe', filter: { recipientAddress: RECIPIENT } }));
    await sleep(30);

    const received: unknown[] = [];
    ws.on('message', (data) => received.push(JSON.parse(data.toString())));

    // Broadcast to a different recipient — should not arrive at ws.
    await hub.broadcast({
      streamId: 'stream-B',
      eventId: 'evt-2',
      recipientAddress: 'GDACYVWFQFFZ4ZYTMTE3LXYBN2BBBRGCSJA7E2LCYKNZQSQB5VIXODB6',
      payload: {},
    });
    await sleep(60);

    expect(received).toHaveLength(0);
    ws.close();
  });

  it('delivers to multiple subscribers on the same recipientAddress', async () => {
    const [ws1, ws2] = await Promise.all([
      connectAuth(port, RECIPIENT),
      connectAuth(port, RECIPIENT),
    ]);
    ws1.send(JSON.stringify({ type: 'subscribe', filter: { recipientAddress: RECIPIENT } }));
    ws2.send(JSON.stringify({ type: 'subscribe', filter: { recipientAddress: RECIPIENT } }));
    await sleep(30);

    const [p1, p2] = [waitForMessage(ws1), waitForMessage(ws2)];
    await hub.broadcast({
      streamId: 'stream-multi',
      eventId: 'evt-3',
      recipientAddress: RECIPIENT,
      payload: {},
    });

    const [m1, m2] = await Promise.all([p1, p2]) as [
      Record<string, unknown>,
      Record<string, unknown>,
    ];
    expect(m1.type).toBe('stream_update');
    expect(m2.type).toBe('stream_update');

    ws1.close();
    ws2.close();
  });

  // ── replay ─────────────────────────────────────────────────────────────

  it('serves cursor replay from the event store', async () => {
    // Seed the in-memory store with two events.
    await eventStore.insertMany([
      {
        eventId: 'e-100',
        ledger: 100,
        ledgerHash: 'hash-100',
        contractId: 'C1',
        topic: 'stream',
        txHash: 'tx-100',
        txIndex: 0,
        operationIndex: 0,
        eventIndex: 0,
        payload: { foo: 'bar' },
        happenedAt: new Date().toISOString(),
      },
      {
        eventId: 'e-101',
        ledger: 101,
        ledgerHash: 'hash-101',
        contractId: 'C1',
        topic: 'stream',
        txHash: 'tx-101',
        txIndex: 0,
        operationIndex: 0,
        eventIndex: 0,
        payload: { baz: 'qux' },
        happenedAt: new Date().toISOString(),
      },
    ]);

    const ws = await connectAuth(port, RECIPIENT);

    const frames: unknown[] = [];
    // Collect all messages including replay frames.
    ws.on('message', (data) => frames.push(JSON.parse(data.toString())));

    // Send a replay request — no afterEventId so all events are returned.
    ws.send(JSON.stringify({ type: 'replay', limit: 10 }));

    // Wait for replay_complete frame or a safety timeout.
    await new Promise<void>((resolve) => {
      const check = (): void => {
        if (frames.some((f) => (f as { type: string }).type === 'stream_replay_complete')) {
          resolve();
        } else {
          setTimeout(check, 20);
        }
      };
      setTimeout(check, 20);
      setTimeout(resolve, 1500); // safety timeout
    });

    const replayFrames = frames.filter((f) => (f as { type: string }).type === 'stream_replay');
    expect(replayFrames.length).toBeGreaterThanOrEqual(2);

    ws.close();
  });
});
