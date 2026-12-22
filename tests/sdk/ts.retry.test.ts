import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  FluxoraClient,
  FluxoraApiError,
  IdempotencyConflictError,
  parseRetryAfterMs,
  calculateBackoffDelayMs,
} from '../../sdk/typescript/src/index.js';

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

const VALID_STREAM_INPUT = {
  sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
  recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
  depositAmount: '1000.0000000',
  ratePerSecond: '0.0001000',
};

const SAMPLE_STREAM = {
  id: 'stream-abc',
  ...VALID_STREAM_INPUT,
  streamedAmount: '0.0000000',
  remainingAmount: '1000.0000000',
  startTime: 1700000000,
  endTime: 0,
  status: 'active',
};

describe('TypeScript SDK opt-in retry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('defaults to 1 attempt (retries disabled)', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse(503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'busy' } }, { 'Retry-After': '1' }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({ baseUrl: 'http://localhost:3000' });
    await expect(client.getHealth()).rejects.toThrow(FluxoraApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('retries 429 honouring Retry-After delta-seconds and succeeds', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(429, { error: { code: 'RATE_LIMITED', message: 'slow down' } }, { 'Retry-After': '2' }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { status: 'ok' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({
      baseUrl: 'http://localhost:3000',
      retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 5000 },
    });

    const promise = client.getHealth();
    await vi.advanceTimersByTimeAsync(1999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('honours Retry-After HTTP-date capped by maxDelayMs', async () => {
    const now = new Date('2026-12-21T12:00:00.000Z').getTime();
    vi.setSystemTime(now);
    const futureDate = new Date(now + 60_000).toUTCString();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'down' } }, { 'Retry-After': futureDate }),
      )
      .mockResolvedValueOnce(jsonResponse(200, { status: 'ok' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({
      baseUrl: 'http://localhost:3000',
      retry: { maxAttempts: 2, maxDelayMs: 3000 },
    });

    const promise = client.getHealth();
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const result = await promise;
    expect(result.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up with the last error after 503 x N', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, { error: { code: 'UNAVAILABLE', message: 'fail-1' } }))
      .mockResolvedValueOnce(jsonResponse(503, { error: { code: 'UNAVAILABLE', message: 'fail-2' } }))
      .mockResolvedValueOnce(jsonResponse(503, { error: { code: 'UNAVAILABLE', message: 'fail-3' } }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({
      baseUrl: 'http://localhost:3000',
      retry: { maxAttempts: 3, baseDelayMs: 100, maxDelayMs: 1000 },
    });

    const promise = client.getHealth();
    const assertion = expect(promise).rejects.toMatchObject({
      statusCode: 503,
      message: 'fail-3',
    });
    await vi.runAllTimersAsync();
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('reuses the same auto-generated Idempotency-Key across createStream retries', async () => {
    const seenKeys: string[] = [];
    const fetchMock = vi.fn().mockImplementation(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      seenKeys.push(headers['Idempotency-Key']);
      if (seenKeys.length < 3) {
        return jsonResponse(503, { error: { code: 'SERVICE_UNAVAILABLE', message: 'retry me' } }, { 'Retry-After': '0' });
      }
      return jsonResponse(201, { success: true, data: SAMPLE_STREAM });
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({
      baseUrl: 'http://localhost:3000',
      retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100 },
    });

    const promise = client.createStream(VALID_STREAM_INPUT);
    await vi.runAllTimersAsync();
    const stream = await promise;

    expect(stream.id).toBe('stream-abc');
    expect(seenKeys).toHaveLength(3);
    expect(seenKeys[0]).toBeTruthy();
    expect(seenKeys[1]).toBe(seenKeys[0]);
    expect(seenKeys[2]).toBe(seenKeys[0]);
  });

  it('retries 409 CONFLICT with in-flight hint for idempotent POSTs', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(409, {
          error: {
            code: 'CONFLICT',
            message: 'An identical request is already being processed',
            details: { hint: 'Retry after the in-flight request completes' },
          },
        }),
      )
      .mockResolvedValueOnce(jsonResponse(201, { success: true, data: SAMPLE_STREAM }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({
      baseUrl: 'http://localhost:3000',
      retry: { maxAttempts: 3, baseDelayMs: 50, maxDelayMs: 500 },
    });

    const promise = client.createStream(VALID_STREAM_INPUT, 'key-123');
    await vi.runAllTimersAsync();
    const stream = await promise;

    expect(stream.id).toBe('stream-abc');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never retries 409 IDEMPOTENCY_CONFLICT', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse(409, {
        error: {
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'Payload mismatch',
        },
        stored_hash: 'aaa',
        incoming_hash: 'bbb',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({
      baseUrl: 'http://localhost:3000',
      retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100, retryOn: [409, 429, 503] },
    });

    await expect(client.createStream(VALID_STREAM_INPUT, 'key-123')).rejects.toThrow(
      IdempotencyConflictError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry PATCH or DELETE by default, but allows per-call opt-in', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(503, { error: { code: 'UNAVAILABLE', message: 'busy' } }))
      .mockResolvedValueOnce(jsonResponse(503, { error: { code: 'UNAVAILABLE', message: 'busy' } }))
      .mockResolvedValueOnce(jsonResponse(200, { success: true, data: SAMPLE_STREAM }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({
      baseUrl: 'http://localhost:3000',
      retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 100 },
    });

    await expect(client.updateStreamStatus('stream-abc', 'paused')).rejects.toThrow(FluxoraApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const optInPromise = client.updateStreamStatus('stream-abc', 'paused', { retry: true });
    await vi.runAllTimersAsync();
    const updated = await optInPromise;
    expect(updated.id).toBe('stream-abc');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('retries network errors for GET requests', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(jsonResponse(200, { status: 'ok' }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new FluxoraClient({
      baseUrl: 'http://localhost:3000',
      retry: { maxAttempts: 2, baseDelayMs: 10, maxDelayMs: 100 },
    });

    const promise = client.getHealth();
    await vi.runAllTimersAsync();
    const health = await promise;
    expect(health.status).toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('parses Retry-After and computes full-jitter backoff helpers', () => {
    expect(parseRetryAfterMs('3', 10_000)).toBe(3000);
    expect(parseRetryAfterMs('30', 5000)).toBe(5000);
    expect(parseRetryAfterMs('invalid', 5000)).toBeNull();
    expect(calculateBackoffDelayMs(0, 250, 1000, () => 0.5)).toBe(125);
    expect(calculateBackoffDelayMs(3, 250, 1000, () => 1.0)).toBe(1000);
  });
});
