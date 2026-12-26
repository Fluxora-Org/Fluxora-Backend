/**
 * @file tests/sdk/typescript.client.test.ts
 *
 * TypeScript SDK Client — Mocked-fetch Unit Tests
 * ================================================
 *
 * Exercises every public FluxoraClient method against a stubbed global fetch,
 * asserting HTTP verbs, URLs, request headers, request bodies, return shapes,
 * pagination behaviour, and error mapping.
 *
 * Test groups:
 *   1.  Constructor — baseUrl normalisation, header defaults
 *   2.  setBearerToken / setApiKey — auth header mutation
 *   3.  System endpoints — getRoot, getHealth, getHealthReady, getHealthLive
 *   4.  Auth — createSession (happy path + ValidationError)
 *   5.  createStream — Idempotency-Key wiring, auto-generation, field validation
 *   6.  getStream — URL, return shape, ValidationError on empty id
 *   7.  listStreams + StreamPaginator — cursor handling, autoPaginate(), max-pages guard
 *   8.  cancelStream — DELETE verb, return shape, ValidationError
 *   9.  updateStreamStatus — PATCH verb, body, ValidationError
 *  10.  Privacy — getPrivacyPolicy, getPrivacyRetention, putPrivacyConsent, getPrivacyConsent
 *  11.  Webhooks — queueWebhook, getWebhookDelivery
 *  12.  Error mapping — FluxoraApiError fields, IdempotencyConflictError, non-JSON bodies
 *  13.  Auth headers — Bearer + X-API-Key, combined, blank-string clearing
 *
 * Known bugs are marked `it.fails` with a link to the tracking issue.
 *
 * Closes: #2083
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import {
  FluxoraClient,
  FluxoraApiError,
  IdempotencyConflictError,
  ValidationError,
} from '../../sdk/typescript/src/index.js';

// ─── helpers ──────────────────────────────────────────────────────────────────

/** Minimal Stream fixture used throughout the suite. */
const STREAM = {
  id: 'stream-abc-0',
  sender: 'GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX',
  recipient: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
  depositAmount: '1000000.0000000',
  streamedAmount: '0.0000000',
  remainingAmount: '1000000.0000000',
  ratePerSecond: '0.0000116',
  startTime: 1700000000,
  endTime: 0,
  status: 'active' as const,
};

const CONSENT = {
  analytics_optout: true,
  marketing_optout: false,
  biometric_processing_consent: true,
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
};

/** Build a minimal Response-like object for vi.stubGlobal('fetch', …). */
function makeResponse(
  body: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  const bodyStr = typeof body === 'string' ? body : JSON.stringify(body);
  const headers = new Headers({ 'Content-Type': 'application/json', ...extraHeaders });
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : String(status),
    headers,
    text: () => Promise.resolve(bodyStr),
  } as unknown as Response;
}

/** Wraps a value in the standard {success, data, meta} envelope. */
function envelope(data: unknown, meta: Record<string, unknown> = {}) {
  return { success: true, data, meta: { timestamp: '2024-01-01T00:00:00.000Z', ...meta } };
}

// ─── setup ────────────────────────────────────────────────────────────────────

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// =============================================================================
// 1. Constructor
// =============================================================================

describe('FluxoraClient — constructor', () => {
  it('strips trailing slashes from baseUrl', async () => {
    const client = new FluxoraClient({ baseUrl: 'http://localhost:3000///' });
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/health',
      expect.any(Object),
    );
  });

  it('defaults baseUrl to http://localhost:3000', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const url: string = fetchMock.mock.calls[0][0];
    expect(url.startsWith('http://localhost:3000')).toBe(true);
  });

  it('merges extra headers from config into every request', async () => {
    const client = new FluxoraClient({ headers: { 'X-Custom': 'hello' } });
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['X-Custom']).toBe('hello');
  });

  it('sends Accept: application/json on every request', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['Accept']).toBe('application/json');
  });
});

// =============================================================================
// 2. setBearerToken / setApiKey
// =============================================================================

describe('FluxoraClient — credential mutation', () => {
  it('setBearerToken attaches Authorization: Bearer on subsequent requests', async () => {
    const client = new FluxoraClient();
    client.setBearerToken('tok-123');
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['Authorization']).toBe('Bearer tok-123');
  });

  it('setBearerToken with blank string clears the token (no Authorization header)', async () => {
    const client = new FluxoraClient({ bearerToken: 'old-tok' });
    client.setBearerToken('   ');
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['Authorization']).toBeUndefined();
  });

  it('setApiKey attaches X-API-Key on subsequent requests', async () => {
    const client = new FluxoraClient();
    client.setApiKey('key-abc');
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['X-API-Key']).toBe('key-abc');
  });

  it('setApiKey with blank string clears the key (no X-API-Key header)', async () => {
    const client = new FluxoraClient({ apiKey: 'old-key' });
    client.setApiKey('');
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['X-API-Key']).toBeUndefined();
  });

  it('sends both Authorization and X-API-Key when both are set', async () => {
    const client = new FluxoraClient({ bearerToken: 'tok', apiKey: 'key' });
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['Authorization']).toBe('Bearer tok');
    expect((headers as Record<string, string>)['X-API-Key']).toBe('key');
  });

  it('token set via constructor is used on first request', async () => {
    const client = new FluxoraClient({ bearerToken: 'init-tok' });
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['Authorization']).toBe('Bearer init-tok');
  });
});

// =============================================================================
// 3. System endpoints
// =============================================================================

describe('getRoot()', () => {
  it('calls GET /', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ name: 'Fluxora API', version: '0.2.0' })),
    );
    const result = await client.getRoot();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/',
      expect.objectContaining({ method: 'GET' }),
    );
    expect(result).toBeDefined();
  });
});

describe('getHealth()', () => {
  it('calls GET /health', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealth();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/health',
      expect.objectContaining({ method: 'GET' }),
    );
  });
});

describe('getHealthReady()', () => {
  it('calls GET /health/ready', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealthReady();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/health/ready',
      expect.objectContaining({ method: 'GET' }),
    );
  });
});

describe('getHealthLive()', () => {
  it('calls GET /health/live', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ status: 'ok' })));
    await client.getHealthLive();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/health/live',
      expect.objectContaining({ method: 'GET' }),
    );
  });
});

// =============================================================================
// 4. Auth — createSession
// =============================================================================

describe('createSession()', () => {
  it('requests a challenge, signs it with the callback, and calls POST /api/auth/session', async () => {
    const client = new FluxoraClient();
    const challengeText = 'Fluxora Authentication Challenge\nNonce: ' + 'a'.repeat(64);
    fetchMock
      .mockResolvedValueOnce(
        makeResponse({
          success: true,
          data: {
            challenge: challengeText,
            address: 'GABC',
            nonce: 'a'.repeat(64),
            issuedAt: '2026-01-01T00:00:00.000Z',
            expiresAt: '2026-01-01T00:05:00.000Z',
            domain: 'localhost:3000',
          },
        }),
      )
      .mockResolvedValueOnce(
        makeResponse({ success: true, data: { token: 'jwt-abc', user: { address: 'GABC', role: 'viewer' } } }),
      );

    const signer = vi.fn(async (challenge: string) => `sig-for:${challenge.slice(0, 10)}`);
    const res = await client.createSession('GABC', signer);

    expect(res.data.token).toBe('jwt-abc');
    expect(signer).toHaveBeenCalledWith(challengeText);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://localhost:3000/api/auth/challenge',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://localhost:3000/api/auth/session',
      expect.objectContaining({ method: 'POST' }),
    );
    const sessionBody = JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string);
    expect(sessionBody).toEqual({
      address: 'GABC',
      challenge: challengeText,
      signature: `sig-for:${challengeText.slice(0, 10)}`,
    });
  });

  it('throws ValidationError when address is empty', async () => {
    const client = new FluxoraClient();
    await expect(client.createSession('', () => 'sig')).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws ValidationError when signer is missing or returns an empty signature', async () => {
    const client = new FluxoraClient();
    await expect(client.createSession('GABC', undefined as any)).rejects.toThrow(ValidationError);

    fetchMock.mockResolvedValueOnce(
      makeResponse({
        success: true,
        data: { challenge: 'Fluxora Authentication Challenge', address: 'GABC', nonce: 'a'.repeat(64), issuedAt: '', expiresAt: '', domain: '' },
      }),
    );
    await expect(client.createSession('GABC', () => '')).rejects.toThrow(ValidationError);
  });

  it('sets Content-Type: application/json on challenge and session requests', async () => {
    const client = new FluxoraClient();
    fetchMock
      .mockResolvedValueOnce(
        makeResponse({
          success: true,
          data: { challenge: 'challenge-text', address: 'GABC', nonce: 'a'.repeat(64), issuedAt: '', expiresAt: '', domain: '' },
        }),
      )
      .mockResolvedValueOnce(
        makeResponse({ success: true, data: { token: 'jwt' } }),
      );
    await client.createSession('GABC', () => 'signed-value');
    const { headers: h1 } = fetchMock.mock.calls[0][1] as RequestInit;
    const { headers: h2 } = fetchMock.mock.calls[1][1] as RequestInit;
    expect((h1 as Record<string, string>)['Content-Type']).toBe('application/json');
    expect((h2 as Record<string, string>)['Content-Type']).toBe('application/json');
  });
});

// =============================================================================
// 5. createStream
// =============================================================================

describe('createStream()', () => {
  const INPUT = {
    sender: STREAM.sender,
    recipient: STREAM.recipient,
    depositAmount: STREAM.depositAmount,
    ratePerSecond: STREAM.ratePerSecond,
    startTime: STREAM.startTime,
  };

  it('calls POST /api/streams', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(STREAM)));
    await client.createStream(INPUT);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/streams',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('attaches Idempotency-Key header', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(STREAM)));
    await client.createStream(INPUT);
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['Idempotency-Key']).toBeDefined();
    expect((headers as Record<string, string>)['Idempotency-Key'].length).toBeGreaterThan(0);
  });

  it('uses the caller-supplied idempotency key when provided', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(STREAM)));
    await client.createStream(INPUT, 'my-key-xyz');
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    expect((headers as Record<string, string>)['Idempotency-Key']).toBe('my-key-xyz');
  });

  it('auto-generates a UUID-shaped idempotency key when omitted', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(STREAM)));
    await client.createStream(INPUT);
    const { headers } = fetchMock.mock.calls[0][1] as RequestInit;
    const key = (headers as Record<string, string>)['Idempotency-Key'];
    expect(key).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('returns the stream from res.data (unwrapped)', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(STREAM)));
    const result = await client.createStream(INPUT);
    expect(result.id).toBe(STREAM.id);
    expect(result.status).toBe('active');
  });

  it('throws ValidationError when sender is missing', async () => {
    const client = new FluxoraClient();
    await expect(
      client.createStream({ ...INPUT, sender: '' }),
    ).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws ValidationError when recipient is missing', async () => {
    const client = new FluxoraClient();
    await expect(
      client.createStream({ ...INPUT, recipient: '' }),
    ).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws ValidationError when depositAmount is missing', async () => {
    const client = new FluxoraClient();
    await expect(
      client.createStream({ ...INPUT, depositAmount: '' }),
    ).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('throws ValidationError when ratePerSecond is missing', async () => {
    const client = new FluxoraClient();
    await expect(
      client.createStream({ ...INPUT, ratePerSecond: '' }),
    ).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends request body as JSON', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(STREAM)));
    await client.createStream(INPUT, 'k');
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.sender).toBe(INPUT.sender);
    expect(body.recipient).toBe(INPUT.recipient);
    expect(body.depositAmount).toBe(INPUT.depositAmount);
  });
});

// =============================================================================
// 6. getStream
// =============================================================================

describe('getStream()', () => {
  it('calls GET /api/streams/:id', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ stream: STREAM })));
    await client.getStream('stream-abc-0');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/streams/stream-abc-0',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('returns res.data.stream (unwrapped from envelope)', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ stream: STREAM })));
    const result = await client.getStream('stream-abc-0');
    expect(result.id).toBe(STREAM.id);
    expect(result.status).toBe('active');
  });

  it('throws ValidationError when streamId is empty string', async () => {
    const client = new FluxoraClient();
    await expect(client.getStream('')).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('propagates FluxoraApiError on 404', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(
        { error: { code: 'NOT_FOUND', message: 'Stream not found' } },
        404,
        { 'x-request-id': 'req-404' },
      ),
    );
    const err = await client.getStream('missing').catch((e) => e);
    expect(err).toBeInstanceOf(FluxoraApiError);
    expect((err as FluxoraApiError).statusCode).toBe(404);
  });
});

// =============================================================================
// 7. listStreams + StreamPaginator
// =============================================================================

describe('listStreams() / StreamPaginator', () => {
  it('calls GET /api/streams', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ streams: [STREAM], has_more: false, next_cursor: null })),
    );
    const paginator = client.listStreams();
    await paginator.nextPage();
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/streams'),
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('passes limit as a query param', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ streams: [], has_more: false, next_cursor: null })),
    );
    const paginator = client.listStreams({ limit: 10 });
    await paginator.nextPage();
    const url: string = fetchMock.mock.calls[0][0];
    expect(url).toContain('limit=10');
  });

  it('passes status filter as a query param', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ streams: [], has_more: false, next_cursor: null })),
    );
    const paginator = client.listStreams({ status: 'active' });
    await paginator.nextPage();
    const url: string = fetchMock.mock.calls[0][0];
    expect(url).toContain('status=active');
  });

  it('nextPage() returns null after has_more: false', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ streams: [STREAM], has_more: false, next_cursor: null })),
    );
    const paginator = client.listStreams();
    await paginator.nextPage();
    const second = await paginator.nextPage();
    expect(second).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('autoPaginate() yields streams from all three pages and stops', async () => {
    const client = new FluxoraClient();
    const s1 = { ...STREAM, id: 'stream-p1-0' };
    const s2 = { ...STREAM, id: 'stream-p2-0' };
    const s3 = { ...STREAM, id: 'stream-p3-0' };

    fetchMock
      .mockResolvedValueOnce(
        makeResponse(envelope({ streams: [s1], has_more: true, next_cursor: 'cur-1' })),
      )
      .mockResolvedValueOnce(
        makeResponse(envelope({ streams: [s2], has_more: true, next_cursor: 'cur-2' })),
      )
      .mockResolvedValueOnce(
        makeResponse(envelope({ streams: [s3], has_more: false, next_cursor: null })),
      );

    const paginator = client.listStreams({ limit: 1 });
    const collected: string[] = [];
    for await (const stream of paginator.autoPaginate()) {
      collected.push(stream.id);
    }

    expect(collected).toEqual(['stream-p1-0', 'stream-p2-0', 'stream-p3-0']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('autoPaginate() sends next_cursor from previous page as cursor param', async () => {
    const client = new FluxoraClient();
    fetchMock
      .mockResolvedValueOnce(
        makeResponse(envelope({ streams: [STREAM], has_more: true, next_cursor: 'opaque-cur' })),
      )
      .mockResolvedValueOnce(
        makeResponse(envelope({ streams: [], has_more: false, next_cursor: null })),
      );

    const paginator = client.listStreams({ limit: 1 });
    // consume both pages
    for await (const _ of paginator.autoPaginate()) { /* noop */ }

    const secondUrl: string = fetchMock.mock.calls[1][0];
    expect(secondUrl).toContain('cursor=opaque-cur');
  });

  it('autoPaginate() stops after maxPages even if server never sets has_more: false', async () => {
    const client = new FluxoraClient();
    // Always return has_more: true with a fresh cursor — should trip the guard
    fetchMock.mockResolvedValue(
      makeResponse(envelope({ streams: [STREAM], has_more: true, next_cursor: 'always-more' })),
    );

    let count = 0;
    const paginator = client.listStreams({ limit: 1, maxPages: 3 });
    for await (const _ of paginator.autoPaginate()) {
      count++;
    }
    // maxPages=3, 1 stream per page → 3 items max
    expect(count).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('throws Error when limit is out of range (< 1)', () => {
    const client = new FluxoraClient();
    expect(() => client.listStreams({ limit: 0 })).toThrow(/limit must be/);
  });

  it('throws Error when limit is out of range (> 100)', () => {
    const client = new FluxoraClient();
    expect(() => client.listStreams({ limit: 101 })).toThrow(/limit must be/);
  });

  it('nextPage() rejects concurrent in-flight calls with ValidationError', async () => {
    const client = new FluxoraClient();
    // Slow fetch that never resolves during test
    let resolveFetch!: () => void;
    fetchMock.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveFetch = () =>
          resolve(
            makeResponse(envelope({ streams: [], has_more: false, next_cursor: null })),
          );
      }),
    );

    const paginator = client.listStreams();
    const first = paginator.nextPage(); // in-flight
    await expect(paginator.nextPage()).rejects.toThrow(ValidationError);
    resolveFetch();
    await first; // clean up
  });
});

// =============================================================================
// 8. cancelStream
// =============================================================================

describe('cancelStream()', () => {
  it('calls DELETE /api/streams/:id', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ message: 'Stream cancelled', id: 'stream-abc-0' })),
    );
    await client.cancelStream('stream-abc-0');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/streams/stream-abc-0',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('returns { message, id } unwrapped from envelope', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ message: 'Stream cancelled', id: 'stream-abc-0' })),
    );
    const result = await client.cancelStream('stream-abc-0');
    expect(result.message).toBe('Stream cancelled');
    expect(result.id).toBe('stream-abc-0');
  });

  it('throws ValidationError when streamId is empty', async () => {
    const client = new FluxoraClient();
    await expect(client.cancelStream('')).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// =============================================================================
// 9. updateStreamStatus
// =============================================================================

describe('updateStreamStatus()', () => {
  it('calls PATCH /api/streams/:id/status', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ ...STREAM, status: 'paused' })));
    await client.updateStreamStatus('stream-abc-0', 'paused');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/streams/stream-abc-0/status',
      expect.objectContaining({ method: 'PATCH' }),
    );
  });

  it('sends { status } in the request body', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ ...STREAM, status: 'paused' })));
    await client.updateStreamStatus('stream-abc-0', 'paused');
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body).toEqual({ status: 'paused' });
  });

  it('returns the updated stream from res.data', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ ...STREAM, status: 'paused' })));
    const result = await client.updateStreamStatus('stream-abc-0', 'paused');
    expect(result.status).toBe('paused');
  });

  it('throws ValidationError when streamId is empty', async () => {
    const client = new FluxoraClient();
    await expect(client.updateStreamStatus('', 'active')).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('accepts all four valid status values', async () => {
    const client = new FluxoraClient();
    for (const status of ['active', 'paused', 'completed', 'cancelled'] as const) {
      fetchMock.mockResolvedValueOnce(makeResponse(envelope({ ...STREAM, status })));
      const result = await client.updateStreamStatus('stream-abc-0', status);
      expect(result.status).toBe(status);
    }
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

// =============================================================================
// 10. Privacy endpoints
// =============================================================================

describe('getPrivacyPolicy()', () => {
  it('calls GET /api/privacy/policy', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse({ service: 'fluxora-backend', version: '0.2.0', piiPolicy: {}, _links: {} }),
    );
    await client.getPrivacyPolicy();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/privacy/policy',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('returns the full response body (no envelope unwrap)', async () => {
    const client = new FluxoraClient();
    const payload = { service: 'fluxora-backend', version: '0.2.0', piiPolicy: { summary: 'x' }, _links: {} };
    fetchMock.mockResolvedValueOnce(makeResponse(payload));
    const result = await client.getPrivacyPolicy();
    expect((result as typeof payload).piiPolicy).toEqual({ summary: 'x' });
  });
});

describe('getPrivacyRetention()', () => {
  it('calls GET /api/privacy/retention', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse({ retentionSchedule: {}, legalHold: {}, _links: {} }));
    await client.getPrivacyRetention();
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/privacy/retention',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('returns the full response body (no envelope unwrap)', async () => {
    const client = new FluxoraClient();
    const payload = { retentionSchedule: { streams: '90d' }, legalHold: {}, _links: {} };
    fetchMock.mockResolvedValueOnce(makeResponse(payload));
    const result = await client.getPrivacyRetention();
    expect((result as typeof payload).retentionSchedule).toEqual({ streams: '90d' });
  });
});

describe('putPrivacyConsent()', () => {
  const consentInput = {
    address: STREAM.sender,
    analytics_optout: true,
    marketing_optout: false,
    biometric_processing_consent: true,
  };

  it('calls PUT /api/privacy/consent', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ consent: CONSENT })));
    await client.putPrivacyConsent(consentInput);
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/api/privacy/consent',
      expect.objectContaining({ method: 'PUT' }),
    );
  });

  it('sends consent fields in the request body', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ consent: CONSENT })));
    await client.putPrivacyConsent(consentInput);
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.address).toBe(consentInput.address);
    expect(body.analytics_optout).toBe(true);
    expect(body.marketing_optout).toBe(false);
    expect(body.biometric_processing_consent).toBe(true);
  });

  it('returns res.data.consent (unwrapped)', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ consent: CONSENT })));
    const result = await client.putPrivacyConsent(consentInput);
    expect(result.analytics_optout).toBe(true);
    expect(result.created_at).toBe(CONSENT.created_at);
  });
});

describe('getPrivacyConsent()', () => {
  it('calls GET /api/privacy/consent/:address', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ consent: CONSENT })));
    await client.getPrivacyConsent(STREAM.sender);
    expect(fetchMock).toHaveBeenCalledWith(
      `http://localhost:3000/api/privacy/consent/${STREAM.sender}`,
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('returns res.data.consent (unwrapped)', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope({ consent: CONSENT })));
    const result = await client.getPrivacyConsent(STREAM.sender);
    expect(result.marketing_optout).toBe(false);
    expect(result.biometric_processing_consent).toBe(true);
  });

  it('throws ValidationError when address is empty', async () => {
    const client = new FluxoraClient();
    await expect(client.getPrivacyConsent('')).rejects.toThrow(ValidationError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// =============================================================================
// 11. Webhooks
// =============================================================================

const WEBHOOK_DELIVERY = {
  id: 'wh-1',
  delivery_id: 'del-1',
  event_id: 'evt-1',
  event_type: 'stream.created',
  status: 'success' as const,
  created_at: '2024-01-01T00:00:00.000Z',
  updated_at: '2024-01-01T00:00:00.000Z',
};

describe('queueWebhook()', () => {
  it('calls POST /internal/webhooks/queue', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(WEBHOOK_DELIVERY)));
    await client.queueWebhook({ event: 'test', data: {} });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/internal/webhooks/queue',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('sends the payload body as JSON', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(WEBHOOK_DELIVERY)));
    await client.queueWebhook({ event: 'stream.created', streamId: 'abc' });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.event).toBe('stream.created');
    expect(body.streamId).toBe('abc');
  });

  it('returns the WebhookDelivery object (unwrapped)', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(WEBHOOK_DELIVERY)));
    const result = await client.queueWebhook({ event: 'x' });
    expect(result.id).toBe('wh-1');
    expect(result.status).toBe('success');
  });
});

describe('getWebhookDelivery()', () => {
  it('calls GET /internal/webhooks/:id', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(WEBHOOK_DELIVERY)));
    await client.getWebhookDelivery('del-1');
    expect(fetchMock).toHaveBeenCalledWith(
      'http://localhost:3000/internal/webhooks/del-1',
      expect.objectContaining({ method: 'GET' }),
    );
  });

  it('returns the WebhookDelivery object (unwrapped)', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(makeResponse(envelope(WEBHOOK_DELIVERY)));
    const result = await client.getWebhookDelivery('del-1');
    expect(result.event_type).toBe('stream.created');
  });
});

// =============================================================================
// 12. Error mapping
// =============================================================================

describe('Error mapping — FluxoraApiError', () => {
  it('throws FluxoraApiError with statusCode on a 404 response', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(
        { error: { code: 'NOT_FOUND', message: 'Stream not found' } },
        404,
      ),
    );
    const err = await client.getStream('missing').catch((e) => e);
    expect(err).toBeInstanceOf(FluxoraApiError);
    expect((err as FluxoraApiError).statusCode).toBe(404);
    expect((err as FluxoraApiError).code).toBe('NOT_FOUND');
    expect((err as FluxoraApiError).message).toContain('Stream not found');
  });

  it('extracts requestId from x-request-id response header', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(
        { error: { code: 'NOT_FOUND', message: 'gone' } },
        404,
        { 'x-request-id': 'req-abc-123' },
      ),
    );
    const err = await client.getStream('x').catch((e) => e);
    expect((err as FluxoraApiError).requestId).toBe('req-abc-123');
  });

  it('throws FluxoraApiError on 503', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse({ error: { code: 'SERVICE_UNAVAILABLE', message: 'DB down' } }, 503),
    );
    const err = await client.getHealth().catch((e) => e);
    expect(err).toBeInstanceOf(FluxoraApiError);
    expect((err as FluxoraApiError).statusCode).toBe(503);
  });

  it('handles a non-JSON error body gracefully', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse('Internal Server Error', 500),
    );
    const err = await client.getHealth().catch((e) => e);
    expect(err).toBeInstanceOf(FluxoraApiError);
    expect((err as FluxoraApiError).statusCode).toBe(500);
  });

  it('FluxoraApiError is an instanceof FluxoraApiError and Error', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse({ error: { code: 'NOT_FOUND', message: 'x' } }, 404),
    );
    const err = await client.getStream('x').catch((e) => e);
    expect(err instanceof FluxoraApiError).toBe(true);
    expect(err instanceof Error).toBe(true);
  });
});

describe('Error mapping — IdempotencyConflictError', () => {
  const INPUT = {
    sender: STREAM.sender,
    recipient: STREAM.recipient,
    depositAmount: STREAM.depositAmount,
    ratePerSecond: STREAM.ratePerSecond,
  };

  it('throws IdempotencyConflictError on 409 IDEMPOTENCY_CONFLICT', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(
        {
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'Key reused with different body' },
          stored_hash: 'hash-aaa',
          incoming_hash: 'hash-bbb',
        },
        409,
      ),
    );
    const err = await client.createStream(INPUT, 'dup-key').catch((e) => e);
    expect(err).toBeInstanceOf(IdempotencyConflictError);
    expect((err as IdempotencyConflictError).storedHash).toBe('hash-aaa');
    expect((err as IdempotencyConflictError).incomingHash).toBe('hash-bbb');
  });

  it('IdempotencyConflictError is a subclass of FluxoraApiError', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(
        { error: { code: 'IDEMPOTENCY_CONFLICT', message: 'conflict' }, stored_hash: 'a', incoming_hash: 'b' },
        409,
      ),
    );
    const err = await client.createStream(INPUT, 'dup-key').catch((e) => e);
    expect(err instanceof FluxoraApiError).toBe(true);
    expect(err instanceof IdempotencyConflictError).toBe(true);
  });

  it('regular 409 (non-idempotency) throws plain FluxoraApiError, not IdempotencyConflictError', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(
        { error: { code: 'INVALID_TRANSITION', message: 'Cannot cancel completed stream' } },
        409,
      ),
    );
    const err = await client.updateStreamStatus('stream-abc-0', 'cancelled').catch((e) => e);
    expect(err).toBeInstanceOf(FluxoraApiError);
    expect(err instanceof IdempotencyConflictError).toBe(false);
  });
});

describe('Error mapping — ValidationError', () => {
  it('ValidationError is not a FluxoraApiError', () => {
    const err = new ValidationError('bad input');
    expect(err instanceof FluxoraApiError).toBe(false);
  });

  it('ValidationError message is accessible', () => {
    const err = new ValidationError('address is required');
    expect(err.message).toBe('address is required');
    expect(err.name).toBe('ValidationError');
  });
});

// =============================================================================
// 13. Query parameter handling
// =============================================================================

describe('Query parameter handling', () => {
  it('omits undefined params from the query string', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ streams: [], has_more: false, next_cursor: null })),
    );
    const paginator = client.listStreams({ limit: 20 });
    await paginator.nextPage();
    const url: string = fetchMock.mock.calls[0][0];
    expect(url).not.toContain('cursor=');
    expect(url).not.toContain('status=');
  });

  it('includes sender and recipient filters when set', async () => {
    const client = new FluxoraClient();
    fetchMock.mockResolvedValueOnce(
      makeResponse(envelope({ streams: [], has_more: false, next_cursor: null })),
    );
    const paginator = client.listStreams({ sender: 'GABC', recipient: 'GXYZ' });
    await paginator.nextPage();
    const url: string = fetchMock.mock.calls[0][0];
    expect(url).toContain('sender=GABC');
    expect(url).toContain('recipient=GXYZ');
  });
});
