# @fluxora/sdk — TypeScript Client SDK

> **Version**: 1.0.0 · **Generated from** `openapi.yaml` by `scripts/generate-sdk-ts.mjs`.
> Do not edit by hand — run `pnpm generate:sdk:ts` to regenerate.

Typed TypeScript client for the [Fluxora Backend API](../../docs/api.md).
Zero external runtime dependencies; uses the standard Web `fetch` API.

---

## Features

| Feature | Detail |
|---------|--------|
| **Zero dependencies** | Uses native `fetch` — works in Node.js ≥ 18, Deno, Bun, and browsers |
| **Full type safety** | Every request/response is typed from `openapi.yaml` |
| **Cursor pagination** | `StreamPaginator` wraps keyset cursors behind an ergonomic async generator |
| **Idempotency** | UUID v4 key generation + canonical SHA-256 body hashing matching the server |
| **Typed error hierarchy** | `FluxoraApiError`, `IdempotencyConflictError`, `TimeoutError`, `ValidationError` |
| **Client-side validation** | Input guards throw `ValidationError` before any network round-trip |
| **Auth support** | Bearer JWT + static API key |
| **Deterministic dispatch** | Opt-in bounded retries (`maxAttempts: 1` by default); query params and JSON bodies are sent in caller insertion order |
| **Timeouts & abort** | Optional `timeoutMs` and per-call `AbortSignal` support |
| **Deterministic dispatch** | No hidden retries; query params and JSON bodies are sent in caller insertion order |

---

## Installation

This is an internal workspace package declared in `pnpm-workspace.yaml`.
Reference it from sibling packages with:

```json
{ "dependencies": { "@fluxora/sdk": "workspace:*" } }
```

---

## Quickstart

```typescript
import {
  FluxoraClient,
  generateIdempotencyKey,
  FluxoraApiError,
  IdempotencyConflictError,
} from '@fluxora/sdk';

const client = new FluxoraClient({
  baseUrl: 'http://localhost:3000',
  bearerToken: process.env.FLUXORA_TOKEN,
  timeoutMs: 30_000, // default 30s (matches Python SDK)
});

// Health probe
const health = await client.getHealth();
console.log('Status:', health.status); // 'ok' | 'degraded' | 'shutting_down'

// Create a stream (auto-generates Idempotency-Key)
const stream = await client.createStream({
  sender:        'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
  recipient:     'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
  depositAmount: '1000000.0000000',
  ratePerSecond: '0.0000116',
  startTime:     Math.floor(Date.now() / 1000),
});
console.log('Stream:', stream.id, stream.status);

// Paginate all active streams
const paginator = client.listStreams({ limit: 20, status: 'active' });
for await (const s of paginator.autoPaginate()) {
  console.log(s.id, s.depositAmount);
}
```

---

## Error handling

```typescript
import { FluxoraApiError, IdempotencyConflictError, TimeoutError, ValidationError } from '@fluxora/sdk';

try {
  await client.createStream(payload, 'my-idempotency-key');
} catch (err) {
  if (err instanceof IdempotencyConflictError) {
    // Same key, different payload — generate a new key
    console.error('Conflict:', err.storedHash, err.incomingHash);
  } else if (err instanceof TimeoutError) {
    console.error('Request timed out:', err.message);
  } else if (err instanceof FluxoraApiError) {
    console.error(`HTTP ${err.statusCode} [${err.code}]: ${err.message}`);
    // err.requestId — correlate with server logs
  } else if (err instanceof ValidationError) {
    console.error('Bad input:', err.message);
  }
}
```

## Timeouts and cancellation

Pass `timeoutMs` to set a default client timeout (30s matches the Python SDK). Each public method also accepts an optional final `{ signal }` argument for per-call cancellation.

```typescript
const client = new FluxoraClient({ timeoutMs: 30_000 });

const stream = await client.getStream('stream-123', { signal: AbortSignal.timeout(5_000) });

// Caller-initiated aborts rethrow the original AbortError.
const controller = new AbortController();
const pending = client.listStreams().nextPage(); // inherits client timeout
controller.abort();
```

---

## Idempotency

POST /api/streams requires an `Idempotency-Key` header. The SDK handles this automatically:

- If you omit `idempotencyKey`, the SDK auto-generates a UUID v4 once per `createStream()` call and reuses it across any enabled retry attempts.
- Retries are **off by default** (`retry.maxAttempts = 1`). Enable opt-in retries via `new FluxoraClient({ retry: { maxAttempts: 3 } })` or supply and reuse your own key across caller-managed retries.
- Reusing a key with a **different body** throws `IdempotencyConflictError`.

```typescript
const key = generateIdempotencyKey(); // UUID v4
const stream = await client.createStream(payload, key);
// On retry:
const same = await client.createStream(payload, key); // replays cached response
```

---

## Retries

Retries are **opt-in** and default to a single attempt (`maxAttempts: 1`) for backward compatibility.

```typescript
const client = new FluxoraClient({
  baseUrl: 'http://localhost:3000',
  retry: {
    maxAttempts: 3,       // total attempts including the initial request
    baseDelayMs: 250,     // base delay for full-jitter exponential backoff
    maxDelayMs: 10_000,   // upper cap for both backoff and Retry-After
    retryOn: [429, 503],  // retryable HTTP status codes
  },
});
```

- **Safe & idempotent only**: `GET`/`HEAD` and `POST` requests carrying an `Idempotency-Key` (such as `createStream`) are eligible for retry. `PATCH` and `DELETE` are never retried unless opted in per call (`{ retry: true }`).
- **`Retry-After`**: Delta-seconds and HTTP-date values are honoured and capped by `maxDelayMs`; otherwise full-jitter exponential backoff is used.
- **In-flight 409**: `409 CONFLICT` with the server's in-flight hint is retried for idempotent `POST`s; `409 IDEMPOTENCY_CONFLICT` is never retried.
- **Network errors**: Transient `fetch` network errors are retried for `GET`/`HEAD` requests.

---

## Security notes

- Bearer tokens and API keys are stored in memory only and never logged.
- The `Authorization` and `X-API-Key` headers are only added when non-empty credentials are present; runtime setters trim surrounding whitespace.
- Client-side input validation rejects obviously invalid values before network dispatch.
- Per-request SDK headers override constructor headers. Runtime credentials override any user-supplied `Authorization` or `X-API-Key` constructor headers.
- TLS certificate validation is performed by the platform's `fetch` implementation.
- Idempotency key values are never echoed in error bodies or logs (server-side guarantee).

---

## SDK Generation Contract

The TypeScript SDK is generated from `openapi.yaml` and its compatibility
surface is intentionally small:

- Public exports remain `types`, `errors`, `idempotency`, `pagination`, `sse`, and `client`.
- `FluxoraClient` methods preserve the current backend envelopes and unwrap only the documented stream convenience shapes.
- Regular JSON client methods use native `fetch` once per method call. SSE subscriptions reconnect internally as documented below.
- Query parameters omit only `undefined` and `null` values; `false`, `0`, and empty strings are serialized.
- JSON responses are parsed when possible. Empty successful responses resolve to `{}`; text error bodies become `FluxoraApiError` messages.
- Request IDs are read from `X-Request-ID` first, then response envelope metadata, then nested error objects.
- Generated output must pass `pnpm check:sdk:ts`; drift is treated as a regression.

---

## API Reference

### `new FluxoraClient(config?)`

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `baseUrl` | `string` | `'http://localhost:3000'` | API base URL |
| `bearerToken` | `string` | — | JWT from `createSession()` |
| `apiKey` | `string` | — | Static API key (`X-API-Key` header) |
| `headers` | `Record<string, string>` | — | Extra headers merged into every request |
| `retry` | `RetryConfig` | `{ maxAttempts: 1 }` | Opt-in bounded retry policy with `Retry-After` support |
| `timeoutMs` | `number` | — | Default request timeout in ms; omit to disable (30_000 matches the Python SDK) |

### Stream methods

| Method | Description |
|--------|-------------|
| `createStream(input, key?)` | POST /api/streams — auto-generates key if omitted |
| `getStream(id)` | GET /api/streams/:id |
| `subscribeStreamEvents(streamId, options?)` | Resumable SSE updates as an `AsyncIterable` |
| `listStreams(params?)` | Returns a `StreamPaginator` |
| `pollStreamEvents(id, { since?, timeoutSeconds?, signal? })` | GET /api/streams/:id/poll — returns update envelope or `null` on timeout |
| `exportStreams({ resumeFrom?, signal? })` | GET /api/streams/export — async iterator of streams with `resumeCursor` |
| `cancelStream(id)` | DELETE /api/streams/:id |
| `updateStreamStatus(id, status)` | PATCH /api/streams/:id/status |

### Other methods

| Method | Description |
|--------|-------------|
| `getRoot()` | GET / |
| `getHealth()` | GET /health |
| `getHealthReady()` | GET /health/ready |
| `getHealthLive()` | GET /health/live |
| `createSession(address, role?)` | POST /api/auth/session |
| `getPrivacyPolicy()` | GET /api/privacy/policy |
| `getPrivacyRetention()` | GET /api/privacy/retention |
| `putPrivacyConsent(consent)` | PUT /api/privacy/consent — **requires Bearer token; caller must own the address or be admin/DPO** |
| `getPrivacyConsent(address)` | GET /api/privacy/consent/:address — **requires Bearer token; caller must own the address or be admin/DPO** |
| `queueWebhook(payload)` | POST /internal/webhooks/queue |
| `getWebhookDelivery(id)` | GET /internal/webhooks/deliveries/:id |

---

## Server-Sent Events

`client.subscribeStreamEvents(streamId, { lastEventId?, signal? })` returns an `AsyncIterable<StreamUpdateEnvelope>`. It sends the configured API-key/Bearer headers, parses multi-line SSE frames, reconnects with the latest `Last-Event-ID`, and honors server `retry:` and HTTP `Retry-After` hints with bounded jitter/backoff. Abort the supplied signal or stop iteration to close the stream. `StaleCursorError` is thrown for `STALE_CURSOR`; resync from a trusted checkpoint before subscribing again.

The request includes `Accept: text/event-stream, application/json` to satisfy the API's JSON negotiation middleware while requesting the SSE representation.

## Pagination

`listStreams()` returns a `StreamPaginator`. Use `autoPaginate()` or `nextPage()`:

```typescript
// Async generator — iterate all streams
for await (const stream of client.listStreams().autoPaginate()) {
  process(stream);
}

// Manual paging
const pager = client.listStreams({ limit: 50, status: 'active' });
let page = await pager.nextPage();
while (page) {
  doSomething(page);
  page = await pager.nextPage();
}
```

Cursors are **opaque base64url tokens** — never construct or decode them.
See [`docs/openapi/README.md`](../../docs/openapi/README.md) for full cursor semantics.

---

## Long-poll and NDJSON export

```typescript
// Long-poll for the next stream update (null when the hold window elapses)
const update = await client.pollStreamEvents('stream-123', { since: 'evt-1', timeoutSeconds: 10 });

// Iterate an NDJSON export, resuming from the last cursor if interrupted
const exportIter = client.exportStreams({ resumeFrom: lastCursor });
for await (const stream of exportIter) {
  process(stream);
}
const nextCursor = exportIter.resumeCursor;
```

---

## Regenerating the SDK

```bash
pnpm generate:sdk:ts        # regenerate sdk/typescript/
pnpm check:sdk:ts           # CI drift check — exits 1 if files differ
```

The generator reads `openapi.yaml` and overwrites all files under `sdk/typescript/`.
