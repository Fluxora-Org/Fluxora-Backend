import { afterEach, describe, expect, it, vi } from 'vitest';
import { FluxoraClient } from '../../sdk/typescript/src/client.js';
import { StaleCursorError, FluxoraApiError } from '../../sdk/typescript/src/errors.js';
import { parseSseStream } from '../../sdk/typescript/src/sse.js';

function responseFromChunks(chunks: string[], status = 200, headers?: HeadersInit): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status, headers });
}

function updateFrame(id: string): string {
  return `id: ${id}\nevent: stream_update\ndata: {"type":"stream_update","streamId":"stream-1","eventId":"${id}","payload":{"status":"active"}}\n\n`;
}

function staleFrame(): string {
  return 'event: error\ndata: {"code":"STALE_CURSOR","message":"expired"}\n\n';
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('SSE parser', () => {
  it('handles split CRLF frames, comments, retry/id fields, and multi-line data', async () => {
    const chunks = [': hea', 'rtbeat\r', '\nretry: 250\r\nid: evt-9\r\nevent: stream_update\r\ndata: first', '\r\ndata: second\r\n\r\n'];
    const response = responseFromChunks(chunks);
    const frames = [];
    for await (const frame of parseSseStream(response.body!)) frames.push(frame);
    expect(frames).toEqual([{ data: 'first\nsecond', event: 'stream_update', id: 'evt-9', retry: 250 }]);
  });
});

describe('FluxoraClient.subscribeStreamEvents', () => {
  it('yields parsed updates and resumes with the last id and API key after EOF', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(responseFromChunks([`retry: 0\n\n${updateFrame('evt-1')}`]))
      .mockResolvedValueOnce(responseFromChunks([staleFrame()]));
    vi.stubGlobal('fetch', fetchMock);
    const client = new FluxoraClient({ baseUrl: 'https://api.example.test', apiKey: 'secret-key' });
    const iterator = client.subscribeStreamEvents('stream-1', { lastEventId: 'evt-0' })[Symbol.asyncIterator]();

    const first = await iterator.next();
    expect(first.value).toMatchObject({ type: 'stream_update', eventId: 'evt-1', streamId: 'stream-1' });
    await expect(iterator.next()).rejects.toBeInstanceOf(StaleCursorError);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const firstInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(firstInit.headers).toMatchObject({ Accept: 'text/event-stream, application/json', 'X-API-Key': 'secret-key', 'Last-Event-ID': 'evt-0' });
    expect(secondInit.headers).toMatchObject({ 'Last-Event-ID': 'evt-1' });
  });

  it('reconnects after a typed close frame using the starting cursor', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(responseFromChunks(['retry: 0\n\nevent: close\ndata: {"reason":"max_duration"}\n\n']))
      .mockResolvedValueOnce(responseFromChunks([staleFrame()]));
    vi.stubGlobal('fetch', fetchMock);
    const client = new FluxoraClient({ apiKey: 'key' });
    const iterator = client.subscribeStreamEvents('stream-1', { lastEventId: 'evt-start' })[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toBeInstanceOf(StaleCursorError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).headers).toMatchObject({ 'Last-Event-ID': 'evt-start' });
  });

  it('honors Retry-After on 429 before resuming', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"error":{"code":"TOO_MANY_REQUESTS","message":"busy"}}', {
        status: 429,
        headers: { 'Retry-After': '0' },
      }))
      .mockResolvedValueOnce(responseFromChunks([staleFrame()]));
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const iterator = new FluxoraClient({ apiKey: 'key' }).subscribeStreamEvents('stream-1')[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toBeInstanceOf(StaleCursorError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('does not retry terminal unauthorized responses', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"error":{"code":"UNAUTHORIZED","message":"bad key"}}', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    const iterator = new FluxoraClient({ apiKey: 'bad-key' }).subscribeStreamEvents('stream-1')[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toMatchObject<Partial<FluxoraApiError>>({ statusCode: 401 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops after the bounded sequence of transient failures', async () => {
    const fetchMock = vi.fn(async () => new Response('{"error":{"code":"UNAVAILABLE","message":"busy"}}', {
      status: 503,
      headers: { 'Retry-After': '0' },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const iterator = new FluxoraClient({ apiKey: 'key' }).subscribeStreamEvents('stream-1')[Symbol.asyncIterator]();
    await expect(iterator.next()).rejects.toBeInstanceOf(FluxoraApiError);
    expect(fetchMock).toHaveBeenCalledTimes(8);
  });

  it('does not make a request when the caller signal is already aborted', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();
    controller.abort();
    const iterator = new FluxoraClient({ apiKey: 'key' }).subscribeStreamEvents('stream-1', { signal: controller.signal })[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
