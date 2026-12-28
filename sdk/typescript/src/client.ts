/**
 * FluxoraClient — typed HTTP client for the Fluxora Backend API.
 *
 * Generated from `openapi.yaml` by `scripts/generate-sdk-ts.mjs`.
 * Do not edit by hand — run `pnpm generate:sdk:ts` instead.
 *
 * ## Design
 * - Zero external runtime dependencies — uses the standard Web `fetch` API.
 * - All monetary amounts flow as **decimal strings** (never JS numbers).
 * - Idempotency keys are auto-generated for POST /api/streams when omitted.
 * - Cursor-based pagination is encapsulated in `StreamPaginator`.
 * - The SDK performs no hidden retries; callers own retry policy and should
 *   reuse explicit idempotency keys for retried stream creation attempts.
 *
 * ## Security notes
 * - Bearer tokens and API keys are stored in memory only; never logged.
 * - Auth headers are only set when non-empty credentials are present.
 * - Client-side validation (empty/missing required params) fires before any
 *   network round-trip, reducing the attack surface for injection.
 * - TLS validation is delegated to the platform's `fetch` implementation.
 * - Idempotency key values are never echoed in error bodies (server guarantee).
 *
 * @module @fluxora/sdk/client
 */

import { FluxoraApiError, IdempotencyConflictError, TimeoutError, ValidationError } from './errors.js';
import { FluxoraApiError, IdempotencyConflictError, ValidationError } from './errors.js';
import { subscribeSseEvents } from './sse.js';
import type { StreamUpdateEnvelope, SubscribeStreamEventsOptions } from './sse.js';
import { generateIdempotencyKey } from './idempotency.js';
import { StreamPaginator } from './pagination.js';
import type {
  Stream,
  CreateStreamInput,
  StreamListResponse,
  StreamSingleResponse,
  StreamCreateResponse,
  HealthResponse,
  RootResponse,
  AuthChallengeResponse,
  ChallengeSigner,
  AuthSessionResponse,
  PrivacyConsent,
  PrivacyConsentResponse,
  WebhookDelivery,
  ListStreamsParams,
  StreamUpdateEnvelope,
  PollStreamEventsOptions,
  ExportStreamsOptions,
  StreamExportIterator,
} from './types.js';

// ── Configuration ─────────────────────────────────────────────────────────────

/**
 * Opt-in retry policy configuration.
 *
 * Retries are disabled by default (`maxAttempts: 1`) for backward compatibility.
 */
export interface RetryConfig {
  /** Maximum total attempts including the initial request. Defaults to `1` (no retries). */
  maxAttempts?: number;
  /** Base delay in milliseconds for full-jitter exponential backoff. Defaults to `250`. */
  baseDelayMs?: number;
  /** Maximum delay cap in milliseconds (also caps `Retry-After`). Defaults to `10000`. */
  maxDelayMs?: number;
  /** HTTP status codes eligible for retry. Defaults to `[429, 503]`. */
  retryOn?: number[];
}

/**
 * Parse a `Retry-After` header value (delta-seconds or HTTP-date) into milliseconds,
 * capped by `maxDelayMs`. Returns `null` when absent or unparseable.
 */
export function parseRetryAfterMs(
  headerValue: string | null | undefined,
  maxDelayMs: number,
  nowMs: number = Date.now(),
): number | null {
  if (!headerValue) return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(maxDelayMs, Math.max(0, Math.round(seconds * 1000)));
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (!Number.isNaN(parsedDate)) {
    const deltaMs = Math.max(0, parsedDate - nowMs);
    return Math.min(maxDelayMs, deltaMs);
  }

  return null;
}

/**
 * Full-jitter exponential backoff matching `calculateNextRetryDelay` in `src/lib/retry.ts`.
 */
export function calculateBackoffDelayMs(
  attemptIndex: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number = Math.random,
): number {
  const exponential = baseDelayMs * Math.pow(2, attemptIndex);
  const capped = Math.min(maxDelayMs, exponential);
  return Math.max(0, Math.round(random() * capped));
}

/**
 * Client initialisation options.
 *
 * @example
 * ```typescript
 * const client = new FluxoraClient({
 *   baseUrl: 'https://api.fluxora.example.com',
 *   bearerToken: process.env.FLUXORA_TOKEN,
 * });
 * ```
 */
export interface FluxoraClientConfig {
  /**
   * Base URL of the Fluxora API. Trailing slashes are stripped automatically.
   * Defaults to `'http://localhost:3000'`.
   */
  baseUrl?: string;
  /**
   * Static API key sent as `X-API-Key`.
   * Can be updated at runtime via `setApiKey()`.
   */
  apiKey?: string;
  /**
   * JWT Bearer token.
   * Can be updated at runtime via `setBearerToken()`.
   */
  bearerToken?: string;
  /**
   * Additional headers merged into every request.
   * Per-request headers take precedence over these.
   */
  headers?: Record<string, string>;
  /**
   * Opt-in bounded retry policy. Defaults to `maxAttempts: 1` (retries disabled).
   */
  retry?: RetryConfig;
  /**
   * Default request timeout in milliseconds. When set, requests abort with a
   * `TimeoutError` after this duration. Matches the Python SDK default (30 s)
   * when callers pass `30000`. Omit to disable the client-side timeout.
   */
  timeoutMs?: number;
}

/** Per-request options supported by all public methods. */
export interface RequestOptions {
  /** AbortSignal to cancel an in-flight request. */
  signal?: AbortSignal;
}

// ── Client ────────────────────────────────────────────────────────────────────

/**
 * Typed HTTP client for the Fluxora Backend API.
 *
 * All methods return strongly-typed response objects matching the shapes
 * defined in `openapi.yaml` and mirroring `src/routes/streams.ts`.
 */
export class FluxoraClient {
  private baseUrl: string;
  private apiKey?: string;
  private bearerToken?: string;
  private headers: Record<string, string>;
  private retryConfig: Required<RetryConfig>;
  private timeoutMs?: number;

  constructor(config: FluxoraClientConfig = {}) {
    this.baseUrl = (config.baseUrl ?? 'http://localhost:3000').replace(/\/+$/, '');
    this.apiKey = config.apiKey?.trim() || undefined;
    this.bearerToken = config.bearerToken?.trim() || undefined;
    this.headers = {
      'User-Agent': 'FluxoraTypeScriptSDK/0.1.0',
      Accept: 'application/json',
      ...config.headers,
    };
    this.retryConfig = {
      maxAttempts: Math.max(1, Math.floor(config.retry?.maxAttempts ?? 1)),
      baseDelayMs: Math.max(0, config.retry?.baseDelayMs ?? 250),
      maxDelayMs: Math.max(0, config.retry?.maxDelayMs ?? 10_000),
      retryOn: config.retry?.retryOn ? [...config.retry.retryOn] : [429, 503],
    };
    this.timeoutMs = typeof config.timeoutMs === 'number' && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
      ? config.timeoutMs
      : undefined;
  }

  /**
   * Update the JWT Bearer token for authenticated requests.
   * The new value is used immediately on the next call.
   * @security Token is stored in memory only; never logged.
   */
  public setBearerToken(token: string): void {
    this.bearerToken = token.trim() || undefined;
  }

  /**
   * Update the static API key (`X-API-Key` header).
   * @security Key is stored in memory only; never logged.
   */
  public setApiKey(apiKey: string): void {
    this.apiKey = apiKey.trim() || undefined;
  }

  // ── Core HTTP dispatcher ───────────────────────────────────────────────────

  /**
   * Execute an HTTP request and return the parsed JSON response body.
   *
   * On non-2xx responses the method throws:
   * - `IdempotencyConflictError` for 409 `IDEMPOTENCY_CONFLICT`
   * - `FluxoraApiError` for all other non-2xx responses
   * - `TimeoutError` when the configured timeout elapses
   *
   * The dispatcher performs exactly one `fetch` call. Retry policy belongs to
   * the caller. A per-call `AbortSignal` and/or client `timeoutMs` can be
   * provided; caller-initiated aborts are rethrown as-is.
   *
   * @param method  - HTTP verb (GET, POST, DELETE, PATCH, PUT).
   * @param path    - Request path (e.g. `'/api/streams'`).
   * @param options - Optional query params, body, headers, and abort signal.
   */
  private async request<T>(
    method: string,
    path: string,
    options: {
      params?: Record<string, unknown>;
      body?: unknown;
      headers?: Record<string, string>;
      retry?: boolean;
      signal?: AbortSignal;
    } = {},
  ): Promise<T> {
    let url = `${this.baseUrl}${path}`;

    if (options.params) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(options.params)) {
        if (v !== undefined && v !== null) qs.append(k, String(v));
      }
      const s = qs.toString();
      if (s) url += `?${s}`;
    }

    const headers: Record<string, string> = { ...this.headers, ...options.headers };
    if (this.bearerToken) headers['Authorization'] = `Bearer ${this.bearerToken}`;
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;

    let bodyPayload: string | undefined;
    if (options.body !== undefined) {
      bodyPayload = JSON.stringify(options.body);
      headers['Content-Type'] = 'application/json';
    }

    const upperMethod = method.toUpperCase();
    const hasIdempotencyKey = Object.entries(headers).some(
      ([k, v]) => k.toLowerCase() === 'idempotency-key' && typeof v === 'string' && v.trim().length > 0,
    );
    const isSafeMethod = upperMethod === 'GET' || upperMethod === 'HEAD';
    const isIdempotentPost = upperMethod === 'POST' && hasIdempotencyKey;
    const isOptInMutation = (upperMethod === 'PATCH' || upperMethod === 'DELETE') && options.retry === true;
    const canRetryMethod = isSafeMethod || isIdempotentPost || isOptInMutation;
    const { maxAttempts, baseDelayMs, maxDelayMs, retryOn } = this.retryConfig;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let response: Response;
      try {
        response = await fetch(url, {
          method: upperMethod,
          headers,
          body: bodyPayload,
        });
      } catch (networkErr) {
        if (isSafeMethod && attempt < maxAttempts) {
          const delayMs = calculateBackoffDelayMs(attempt - 1, baseDelayMs, maxDelayMs);
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
          continue;
        }
        throw networkErr;
      }
    const { signal, timedOut } = this.composeSignal(options.signal);

    let response: Response;
    try {
      response = await fetch(url, {
        method: method.toUpperCase(),
        headers,
        body: bodyPayload,
        signal,
      });
    } catch (err) {
      if (this.isAbortError(err)) {
        if (timedOut()) {
          throw new TimeoutError(`Request timed out after ${this.timeoutMs}ms`, undefined, method, path);
        }
        throw err;
      }
      throw err;
    }

      let data: unknown = {};
      const text = await response.text();
      if (text) {
        try { data = JSON.parse(text); } catch { data = { message: text }; }
      }

      if (!response.ok) {
        const d = data as Record<string, unknown>;
        const errObj = d['error'] as Record<string, unknown> | undefined;
        const requestId =
          response.headers.get('x-request-id') ??
          ((d['meta'] as Record<string, unknown>)?.['requestId'] as string | undefined) ??
          (errObj?.['requestId'] as string | undefined);
        const errorCode = (errObj?.['code'] ?? d['code'] ?? 'HTTP_ERROR') as string;
        const errorMessage = (errObj?.['message'] ?? d['message'] ?? response.statusText) as string;
        const details = errObj?.['details'] ?? d['details'];

        if (response.status === 409 && errorCode === 'IDEMPOTENCY_CONFLICT') {
          throw new IdempotencyConflictError(
            response.status,
            'IDEMPOTENCY_CONFLICT',
            errorMessage,
            (d['stored_hash'] ?? (d['details'] as Record<string, unknown>)?.['stored_hash']) as string | undefined,
            (d['incoming_hash'] ?? (d['details'] as Record<string, unknown>)?.['incoming_hash']) as string | undefined,
            d,
            requestId,
          );
        }

        const hint =
          typeof (details as Record<string, unknown> | undefined)?.['hint'] === 'string'
            ? ((details as Record<string, unknown>)['hint'] as string)
            : '';
        const isInFlightConflict =
          response.status === 409 &&
          isIdempotentPost &&
          errorCode === 'CONFLICT' &&
          (hint.toLowerCase().includes('in-flight') ||
            errorMessage.toLowerCase().includes('already being processed'));

        const isRetryableStatus = retryOn.includes(response.status) || isInFlightConflict;

        if (canRetryMethod && isRetryableStatus && attempt < maxAttempts) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'), maxDelayMs);
          const delayMs =
            retryAfterMs !== null
              ? retryAfterMs
              : calculateBackoffDelayMs(attempt - 1, baseDelayMs, maxDelayMs);
          await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
          continue;
        }

        throw new FluxoraApiError(
          response.status,
          errorCode,
          errorMessage,
          details,
          requestId,
        );
      }

      return data as T;
    }

    throw new FluxoraApiError(0, 'RETRY_EXHAUSTED', 'Request failed after maximum retry attempts');
  }

  private isAbortError(err: unknown): boolean {
    if (!err || typeof err !== 'object') return false;
    const e = err as { name?: unknown; code?: unknown };
    return e.name === 'AbortError' || e.name === 'TimeoutError' || e.code === 20;
  }

  private composeSignal(callerSignal?: AbortSignal): { signal?: AbortSignal; timedOut: () => boolean } {
    const timeoutMs = this.timeoutMs;
    if (typeof timeoutMs !== 'number' || !(timeoutMs > 0)) {
      return { signal: callerSignal, timedOut: () => false };
    }

    const ctor = typeof AbortSignal !== 'undefined'
      ? AbortSignal as unknown as {
          timeout?: (ms: number) => AbortSignal;
          any?: (signals: AbortSignal[]) => AbortSignal;
        }
      : undefined;
    const timeoutSignal = typeof ctor?.timeout === 'function' ? ctor.timeout(timeoutMs) : undefined;

    if (callerSignal && timeoutSignal && typeof ctor?.any === 'function') {
      const combined = ctor.any([callerSignal, timeoutSignal]);
      return { signal: combined, timedOut: () => timeoutSignal.aborted && !callerSignal.aborted };
    }
    if (!callerSignal && timeoutSignal) {
      return { signal: timeoutSignal, timedOut: () => timeoutSignal.aborted };
    }

    const controller = new AbortController();
    let didTimeout = false;
    const onAbort = () => {
      if (!controller.signal.aborted) controller.abort((callerSignal as unknown as { reason?: unknown })?.reason);
    };
    if (callerSignal) {
      if (callerSignal.aborted) {
        controller.abort((callerSignal as unknown as { reason?: unknown }).reason);
      } else {
        callerSignal.addEventListener('abort', onAbort, { once: true });
      }
    }
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (timeoutSignal) {
      const onTimeout = () => {
        didTimeout = true;
        if (!controller.signal.aborted) controller.abort((timeoutSignal as unknown as { reason?: unknown }).reason);
      };
      if (timeoutSignal.aborted) onTimeout();
      else timeoutSignal.addEventListener('abort', onTimeout, { once: true });
    } else {
      timeoutId = setTimeout(() => {
        didTimeout = true;
        if (!controller.signal.aborted) {
          const reason = typeof DOMException !== 'undefined'
            ? new DOMException('The operation was aborted due to timeout', 'TimeoutError')
            : Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
          controller.abort(reason);
        }
      }, timeoutMs);
      if (typeof (timeoutId as unknown as { unref?: () => void })?.unref === 'function') (timeoutId as unknown as { unref: () => void }).unref();
    }
    controller.signal.addEventListener('abort', () => {
      if (timeoutId) clearTimeout(timeoutId);
      if (callerSignal) callerSignal.removeEventListener('abort', onAbort);
    }, { once: true });

    return { signal: controller.signal, timedOut: () => didTimeout && !callerSignal?.aborted };
  }

  // ── System Endpoints ───────────────────────────────────────────────────────

  /** GET / — API root metadata. */
  async getRoot(options: RequestOptions = {}): Promise<RootResponse> {
    const res = await this.request<{ success?: boolean; data?: RootResponse } & RootResponse>('GET', '/', options);
    return (res.data ?? res) as RootResponse;
  }

  /** GET /health — Liveness probe. Returns 503 during graceful shutdown. */
  async getHealth(options: RequestOptions = {}): Promise<HealthResponse> {
    const res = await this.request<{ success?: boolean; data?: HealthResponse } & HealthResponse>('GET', '/health', options);
    return (res.data ?? res) as HealthResponse;
  }

  /** GET /health/ready — Readiness probe. Returns 503 if any dependency is unhealthy. */
  async getHealthReady(options: RequestOptions = {}): Promise<HealthResponse> {
    const res = await this.request<{ success?: boolean; data?: HealthResponse } & HealthResponse>('GET', '/health/ready', options);
    return (res.data ?? res) as HealthResponse;
  }

  /** GET /health/live — Detailed liveness report. */
  async getHealthLive(options: RequestOptions = {}): Promise<HealthResponse> {
    const res = await this.request<{ success?: boolean; data?: HealthResponse } & HealthResponse>('GET', '/health/live', options);
    return (res.data ?? res) as HealthResponse;
  }

  // ── Auth Endpoints ─────────────────────────────────────────────────────────

  /**
   * POST /api/auth/challenge — Request a single-use Stellar authentication challenge.
   *
   * @param address - Stellar public key (56-char G…).
   * @throws {ValidationError} When `address` is empty.
   * @throws {FluxoraApiError} On 400 (invalid address format) or 429 (rate-limited).
   */
  async createAuthChallenge(address: string, options: RequestOptions = {}): Promise<AuthChallengeResponse> {
    if (!address) throw new ValidationError('address is required for createAuthChallenge');
    return this.request<AuthChallengeResponse>('POST', '/api/auth/challenge', {
      body: { address },
      ...options,
    });
  }

  /**
   * POST /api/auth/challenge + POST /api/auth/session — Create an authenticated session.
   *
   * Requests a single-use challenge for `address`, invokes `signer(challenge)`
   * to produce an Ed25519 signature proving key ownership, and exchanges the
   * signed challenge for a Fluxora JWT.
   *
   * @param address - Stellar public key (56-char G…).
   * @param signer  - Callback that signs the canonical challenge text and returns a base64 or hex signature.
   * @throws {ValidationError} When `address` is empty or `signer` is missing / returns an empty signature.
   * @throws {FluxoraApiError} On 400/401/429 API errors.
   */
  async createSession(
    address: string,
    signer: ChallengeSigner,
    options: RequestOptions = {},
  ): Promise<AuthSessionResponse> {
    if (!address) throw new ValidationError('address is required for createSession');
    if (typeof signer !== 'function') {
      throw new ValidationError('signer callback is required for createSession');
    }
    const challengeRes = await this.createAuthChallenge(address, options);
    const challenge = challengeRes.data?.challenge;
    if (!challenge) {
      throw new ValidationError('Auth challenge response did not contain a challenge');
    }
    const signature = await signer(challenge);
    if (!signature) {
      throw new ValidationError('signer returned an empty signature for createSession');
    }
    return this.request<AuthSessionResponse>('POST', '/api/auth/session', {
      body: { address, challenge, signature },
      ...options,
    });
  }

  // ── Stream Endpoints ───────────────────────────────────────────────────────

  /**
   * GET /api/streams/:id/events — Subscribe to live stream updates over SSE.
   * The iterator reconnects with Last-Event-ID and stops when its signal aborts.
   */
  subscribeStreamEvents(
    streamId: string,
    options: SubscribeStreamEventsOptions = {},
  ): AsyncIterable<StreamUpdateEnvelope> {
    if (!streamId) throw new ValidationError('streamId is required');
    const headers: Record<string, string> = { ...this.headers, Accept: 'text/event-stream, application/json' };
    if (this.bearerToken) headers['Authorization'] = `Bearer ${this.bearerToken}`;
    if (this.apiKey) headers['X-API-Key'] = this.apiKey;
    const url = `${this.baseUrl}/api/streams/${encodeURIComponent(streamId)}/events`;
    return subscribeSseEvents(url, headers, options);
  }

  /**
   * POST /api/streams — Create a new treasury stream.
   *
   * Automatically generates an idempotency key when `idempotencyKey` is
   * omitted. Supply your own key when retrying a failed request to prevent
   * duplicate creation.
   *
   * @param input          - Stream creation parameters.
   * @param idempotencyKey - Optional client-supplied idempotency key (UUID v4 recommended).
   * @returns Created stream record.
   *
   * @throws {ValidationError}          When required fields are missing.
   * @throws {IdempotencyConflictError} On 409 key + body mismatch.
   * @throws {FluxoraApiError}          On other API errors.
   *
   * @example
   * ```typescript
   * const stream = await client.createStream({
   *   sender:        'GAAZI4...',
   *   recipient:     'GBBD47...',
   *   depositAmount: '1000000.0000000',
   *   ratePerSecond: '0.0000116',
   *   startTime:     Math.floor(Date.now() / 1000),
   * });
   * ```
   */
  async createStream(input: CreateStreamInput, idempotencyKey?: string, options: RequestOptions = {}): Promise<Stream> {
    if (!input?.sender || !input.recipient || !input.depositAmount || !input.ratePerSecond) {
      throw new ValidationError(
        'CreateStreamInput must include sender, recipient, depositAmount, and ratePerSecond',
      );
    }
    const key = idempotencyKey ?? generateIdempotencyKey();
    const res = await this.request<StreamCreateResponse>('POST', '/api/streams', {
      body: input,
      headers: { 'Idempotency-Key': key },
      ...options,
    });
    return res.data;
  }

  /**
   * GET /api/streams/:id — Fetch a single stream by ID.
   *
   * @param streamId - The stream identifier.
   * @throws {ValidationError} When `streamId` is empty.
   * @throws {FluxoraApiError} On 404 (not found) or 503.
   */
  async getStream(streamId: string, options: RequestOptions = {}): Promise<Stream> {
    if (!streamId) throw new ValidationError('streamId is required');
    const res = await this.request<StreamSingleResponse>('GET', `/api/streams/${encodeURIComponent(streamId)}`);
    const res = await this.request<StreamSingleResponse>('GET', `/api/streams/${streamId}`, options);
    return res.data.stream;
  }

  /**
   * GET /api/streams — List streams with cursor-based pagination.
   *
   * Returns a `StreamPaginator` which lazily fetches pages on demand.
   *
   * @param params - Optional filter and pagination parameters.
   * @returns A `StreamPaginator` instance.
   *
   * @example
   * ```typescript
   * for await (const stream of client.listStreams({ status: 'active' }).autoPaginate()) {
   *   console.log(stream.id, stream.depositAmount);
   * }
   * ```
   */
  listStreams(params: ListStreamsParams = {}, options: RequestOptions = {}): StreamPaginator {
    return new StreamPaginator(
      (p) => this.request<StreamListResponse>('GET', '/api/streams', {
        params: p as Record<string, unknown>,
        ...options,
      }),
      params,
    );
  }

  /**
   * DELETE /api/streams/:id — Cancel an active stream.
   *
   * @param streamId - The stream identifier.
   * @throws {ValidationError} When `streamId` is empty.
   * @throws {FluxoraApiError} On 404, 409 (already completed/cancelled), or 503.
   */
  async cancelStream(
    streamId: string,
    options?: { retry?: boolean },
  ): Promise<{ message: string; id: string }> {
  async cancelStream(streamId: string, options: RequestOptions = {}): Promise<{ message: string; id: string }> {
    if (!streamId) throw new ValidationError('streamId is required');
    const res = await this.request<{ success: boolean; data: { message: string; id: string } }>(
      'DELETE',
      `/api/streams/${streamId}`,
      { retry: options?.retry },
      `/api/streams/${encodeURIComponent(streamId)}`,
      options,
    );
    return res.data;
  }

  /**
   * PATCH /api/streams/:id/status — Transition a stream to a new lifecycle status.
   *
   * @param streamId  - The stream identifier.
   * @param newStatus - Target status (`active`, `paused`, `completed`, or `cancelled`).
   * @param options   - Optional per-call options (set `retry: true` to opt in to retries).
   * @returns Updated stream record.
   *
   * @throws {ValidationError} When `streamId` is empty.
   * @throws {FluxoraApiError} On 409 (invalid transition) or 404.
   */
  async updateStreamStatus(
    streamId: string,
    newStatus: 'active' | 'paused' | 'completed' | 'cancelled',
    options?: { retry?: boolean },
    options: RequestOptions = {},
  ): Promise<Stream> {
    if (!streamId) throw new ValidationError('streamId is required');
    const res = await this.request<StreamCreateResponse>(
      'PATCH',
      `/api/streams/${streamId}/status`,
      { body: { status: newStatus }, retry: options?.retry },
      `/api/streams/${encodeURIComponent(streamId)}/status`,
      { body: { status: newStatus } },
      { body: { status: newStatus }, ...options },
    );
    return res.data;
  }

  // ── Privacy Endpoints ──────────────────────────────────────────────────────

  /** GET /api/privacy/policy — Retrieve the PII policy document. */
  async getPrivacyPolicy(options: RequestOptions = {}): Promise<Record<string, unknown>> {
    return this.request('GET', '/api/privacy/policy', options);
  }

  /** GET /api/privacy/retention — Retrieve the data retention schedule. */
  async getPrivacyRetention(options: RequestOptions = {}): Promise<Record<string, unknown>> {
    return this.request('GET', '/api/privacy/retention', options);
  }

  /**
   * PUT /api/privacy/consent — Record or update a user's privacy consent.
   * @param consent - Consent record; `address` identifies the user.
   */
  async putPrivacyConsent(consent: {
    address: string;
    analytics_optout: boolean;
    marketing_optout: boolean;
    biometric_processing_consent: boolean;
  }, options: RequestOptions = {}): Promise<PrivacyConsent> {
    const res = await this.request<PrivacyConsentResponse>('PUT', '/api/privacy/consent', {
      body: consent,
      ...options,
    });
    return res.data.consent;
  }

  /**
   * GET /api/privacy/consent/:address — Fetch a user's current consent record.
   * @throws {ValidationError} When `address` is empty.
   */
  async getPrivacyConsent(address: string, options: RequestOptions = {}): Promise<PrivacyConsent> {
    if (!address) throw new ValidationError('address is required');
    const res = await this.request<PrivacyConsentResponse>('GET', `/api/privacy/consent/${encodeURIComponent(address)}`);
    const res = await this.request<PrivacyConsentResponse>('GET', `/api/privacy/consent/${address}`, options);
    return res.data.consent;
  }

  // ── Webhook Endpoints ──────────────────────────────────────────────────────

  /** POST /internal/webhooks/queue — Queue a webhook delivery. */
  async queueWebhook(payload: Record<string, unknown>, options: RequestOptions = {}): Promise<WebhookDelivery> {
    const res = await this.request<{ success: boolean; data: WebhookDelivery }>(
      'POST',
      '/internal/webhooks/queue',
      { body: payload, ...options },
    );
    return res.data;
  }

  /**
   * GET /internal/webhooks/deliveries/:id — Retrieve a webhook delivery record.
   *
   * @param id - The delivery identifier.
   * @throws {ValidationError} When `id` is empty.
   * @throws {FluxoraApiError} On 404 (not found) or 503.
   */
  async getWebhookDelivery(id: string): Promise<WebhookDelivery> {
    if (!id) throw new ValidationError('id is required');
    const res = await this.request<{ success: boolean; data: WebhookDelivery }>(
      'GET',
      `/internal/webhooks/${encodeURIComponent(id)}`,
      `/internal/webhooks/deliveries/${encodeURIComponent(id)}`,
  /** GET /internal/webhooks/:id — Retrieve a webhook delivery record. */
  async getWebhookDelivery(id: string, options: RequestOptions = {}): Promise<WebhookDelivery> {
    const res = await this.request<{ success: boolean; data: WebhookDelivery }>(
      'GET',
      `/internal/webhooks/${id}`,
      options,
    );
    return res.data;
  }

  // ── Stream Poll / Export ───────────────────────────────────────────────────

  /**
   * GET /api/streams/:id/poll — Long-poll for a stream update.
   *
   * Returns the update envelope when an event arrives, or `null` when the poll
   * window elapses without an update.
   */
  async pollStreamEvents(
    streamId: string,
    options: (PollStreamEventsOptions & RequestOptions) = {},
  ): Promise<StreamUpdateEnvelope | null> {
    if (!streamId) throw new ValidationError('streamId is required');
    const { signal, since, timeoutSeconds } = options;
    const res = await this.request<{ success: boolean; data: StreamUpdateEnvelope | null }>(
      'GET',
      `/api/streams/${encodeURIComponent(streamId)}/poll`,
      {
        params: { since, timeout: timeoutSeconds },
        ...(signal ? { signal } : {}),
      },
    );
    return res.data ?? null;
  }

  /**
   * GET /api/streams/export — Stream NDJSON export as an async iterable.
   *
   * Yields stream records. The returned iterator exposes `resumeCursor` with the
   * latest cursor seen in the export, so callers can resume after interruption.
   */
  exportStreams(options: (ExportStreamsOptions & RequestOptions) = {}): StreamExportIterator {
    const { signal, resumeFrom } = options;
    const iterator = this.createExportIterator(resumeFrom, signal);
    return iterator;
  }

  private createExportIterator(resumeFrom?: string, signal?: AbortSignal): StreamExportIterator {
    const client = this;
    let resumeCursor: string | null = resumeFrom ?? null;
    const iterable: StreamExportIterator = {
      get resumeCursor() {
        return resumeCursor;
      },
      async *[Symbol.asyncIterator](): AsyncGenerator<Stream, void, unknown> {
        let url = `${client.baseUrl}/api/streams/export`;
        if (resumeFrom) {
          const qs = new URLSearchParams();
          qs.set('resume_from', resumeFrom);
          url += `?${qs.toString()}`;
        }

        const headers: Record<string, string> = { ...client.headers, Accept: 'application/x-ndjson' };
        if (client.bearerToken) headers['Authorization'] = `Bearer ${client.bearerToken}`;
        if (client.apiKey) headers['X-API-Key'] = client.apiKey;

        const { signal: composed, timedOut } = client.composeSignal(signal);

        let response: Response;
        try {
          response = await fetch(url, { method: 'GET', headers, signal: composed });
        } catch (err) {
          if (client.isAbortError(err)) {
            if (timedOut()) {
              throw new TimeoutError(`Request timed out after ${client.timeoutMs}ms`, undefined, 'GET', '/api/streams/export');
            }
            throw err;
          }
          throw err;
        }

        if (!response.ok) {
          const text = await response.text();
          let data: unknown = {};
          if (text) {
            try { data = JSON.parse(text); } catch { data = { message: text }; }
          }
          const d = data as Record<string, unknown>;
          const errObj = d['error'] as Record<string, unknown> | undefined;
          const requestId = response.headers.get('x-request-id') ?? ((d['meta'] as Record<string, unknown>)?.['requestId'] as string | undefined);
          const errorCode = (errObj?.['code'] ?? d['code'] ?? 'HTTP_ERROR') as string;
          const errorMessage = (errObj?.['message'] ?? d['message'] ?? response.statusText) as string;
          throw new FluxoraApiError(response.status, errorCode, errorMessage, errObj?.['details'] ?? d['details'], requestId);
        }

        if (!response.body) return;
        const body = response.body as ReadableStream<Uint8Array> | null;
        const reader = body && typeof (body as unknown as { getReader?: () => ReadableStreamDefaultReader<Uint8Array> }).getReader === 'function'
          ? (body as unknown as { getReader: () => ReadableStreamDefaultReader<Uint8Array> }).getReader()
          : null;
        const decoder = new TextDecoder();
        let buffer = '';

        const processLine = (line: string): Stream | null => {
          const trimmed = line.trim();
          if (!trimmed) return null;
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          if (typeof parsed['resumption_cursor'] === 'string') {
            resumeCursor = parsed['resumption_cursor'] as string;
            return null;
          }
          return parsed as unknown as Stream;
        };

        if (reader) {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 1);
              const item = processLine(line);
              if (item) yield item;
            }
          }
          buffer += decoder.decode();
        } else {
          const text = await response.text();
          buffer = text;
          let idx;
          while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            const item = processLine(line);
            if (item) yield item;
          }
        }

        if (buffer.length > 0) {
          const line = buffer;
          buffer = '';
          const item = processLine(line);
          if (item) yield item;
        }
      },
    };
    return iterable;
  }
}
