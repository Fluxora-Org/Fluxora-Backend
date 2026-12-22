import { afterEach, describe, expect, it, vi } from 'vitest';
import { FluxoraClient, TimeoutError } from '../../sdk/typescript/src/index.js';

function hangOnAbort(): typeof fetch {
  return vi.fn((_url: string, init?: RequestInit) => {
    return new Promise((_resolve, reject) => {
      const signal = init?.signal as AbortSignal | undefined;
      signal?.addEventListener('abort', () => {
        reject((signal as unknown as { reason?: unknown }).reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }));
      }, { once: true });
    }) as Promise<Response>;
  }) as typeof fetch;
}

describe('FluxoraClient timeout and AbortSignal', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('aborts slow requests with a typed TimeoutError when timeoutMs is set', async () => {
    vi.useFakeTimers();
    globalThis.fetch = hangOnAbort();

    const client = new FluxoraClient({ baseUrl: 'http://example.test', timeoutMs: 30 });
    const promise = client.getHealth();
    const assertion = expect(promise).rejects.toBeInstanceOf(TimeoutError);
    await vi.advanceTimersByTimeAsync(31);
    await assertion;
    await expect(promise).rejects.toMatchObject({ code: 'TIMEOUT', statusCode: 0 });
  });

  it('cancels an in-flight call with a caller AbortSignal and rethrows the abort', async () => {
    globalThis.fetch = hangOnAbort();

    const client = new FluxoraClient({ baseUrl: 'http://example.test', timeoutMs: 30_000 });
    const controller = new AbortController();
    const promise = client.getStream('stream-1', { signal: controller.signal });
    const abortError = Object.assign(new Error('caller cancelled'), { name: 'AbortError' });
    controller.abort(abortError);

    await expect(promise).rejects.toBe(abortError);
    await expect(promise).rejects.not.toBeInstanceOf(TimeoutError);
  });

  it('passes the signal through to fetch for other public methods', async () => {
    const calls: RequestInit[] = [];
    globalThis.fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response(JSON.stringify({ success: true, data: { message: 'ok', id: 'stream-1' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    const client = new FluxoraClient();
    const controller = new AbortController();
    await client.cancelStream('stream-1', { signal: controller.signal });
    expect(calls[0]?.signal).toBeDefined();
  });

  it('keeps existing signatures source-compatible', async () => {
    globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({ status: 'ok' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
    const client = new FluxoraClient();
    expect((await client.getHealth()).status).toBe('ok');
  });
});
