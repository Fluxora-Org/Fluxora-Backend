import { afterEach, describe, expect, it, vi } from 'vitest';
import { FluxoraClient } from '../../sdk/typescript/src/index.js';

const stream1 = '{"id":"s1","sender":"G","recipient":"R","depositAmount":"1","streamedAmount":"0","remainingAmount":"1","ratePerSecond":"1","startTime":1,"endTime":0,"status":"active"}';
const stream2 = '{"id":"s2","sender":"G","recipient":"R","depositAmount":"1","streamedAmount":"0","remainingAmount":"1","ratePerSecond":"1","startTime":1,"endTime":0,"status":"active"}';

describe('FluxoraClient poll and NDJSON export', () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = originalFetch; vi.restoreAllMocks(); });

  it('pollStreamEvents returns the envelope or null on timeout and encodes the id', async () => {
    const calls: string[] = [];
    globalThis.fetch = vi.fn(async (url: string) => {
      calls.push(url);
      return new Response(JSON.stringify({ success: true, data: null, meta: {} }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const client = new FluxoraClient({ baseUrl: 'http://example.test' });
    expect(await client.pollStreamEvents('abc/def', { since: 'evt-1', timeoutSeconds: 5 })).toBeNull();
    expect(calls[0]).toContain('/api/streams/abc%2Fdef/poll?since=evt-1&timeout=5');

    const envelope = { type: 'stream_update', streamId: 'abc/def', eventId: 'evt-2', payload: { ok: true } };
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ success: true, data: envelope }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
    expect(await client.pollStreamEvents('abc/def')).toEqual(envelope);
  });

  it('exportStreams yields every stream and exposes the last resume cursor across chunk splits', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      `${stream1}\n{"resumption_cursor":"cur`,
      `1"}\n${stream2}\n{"resumption_cursor":"cur2"}`,
    ];
    let i = 0;
    globalThis.fetch = vi.fn(async () => new Response(new ReadableStream({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(encoder.encode(chunks[i++]));
        else controller.close();
      },
    }), { status: 200, headers: { 'content-type': 'application/x-ndjson' } })) as typeof fetch;

    const client = new FluxoraClient({ baseUrl: 'http://example.test' });
    const iterator = client.exportStreams({ resumeFrom: 'start' });
    const got: Array<{ id: string }> = [];
    for await (const stream of iterator) got.push(stream);
    expect(got.map(s => s.id)).toEqual(['s1', 's2']);
    expect(iterator.resumeCursor).toBe('cur2');
  });

  it('exportStreams handles a trailing line with no newline', async () => {
    globalThis.fetch = vi.fn(async () => new Response(stream1, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson' },
    })) as typeof fetch;

    const client = new FluxoraClient({ baseUrl: 'http://example.test' });
    const iterator = client.exportStreams();
    const got: Array<{ id: string }> = [];
    for await (const stream of iterator) got.push(stream);
    expect(got.map(s => s.id)).toEqual(['s1']);
    expect(iterator.resumeCursor).toBeNull();
  });
});
