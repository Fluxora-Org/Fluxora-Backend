# Server-Sent Events (SSE) Stream Updates

The SSE endpoint at `GET /api/streams/:id/events` provides a lightweight, Server-Sent Events (SSE) alternative to WebSockets for real-time stream updates. This is designed for HTTP/1.1 clients, serverless handlers, or simple dashboards where full duplex WebSocket connections are unnecessary or blocked by firewalls.

---

## Endpoint Definition

```http
GET /api/streams/:id/events
```

### Response Headers
* `Content-Type: text/event-stream`
* `Cache-Control: no-cache, no-transform`
* `Connection: keep-alive`
* `X-Accel-Buffering: no` (Bypasses proxy buffering)

Requests should send `Accept: text/event-stream, application/json`: the JSON media type is needed to pass the API's JSON negotiation middleware, while the response itself is `text/event-stream`.

---

## Authentication

The route requires an authenticated principal with the `streams:read` scope. In the current route middleware chain, supply an API key in `X-API-Key` with that scope; a Bearer JWT alone does not satisfy the earlier scope middleware. When `WS_AUTH_REQUIRED=true`, a valid JWT token is additionally required by the realtime policy. When it is false (or unset), the JWT is optional, but any supplied token must be valid.

### Token Delivery Methods

When a JWT is required, provide it using either of these methods. The `X-API-Key` header remains required independently:

1. **Authorization Header**:
   ```bash
   curl -N \
     -H "X-API-Key: <api-key>" \
     -H "Accept: text/event-stream, application/json" \
     -H "Authorization: Bearer <token>" \
     http://localhost:3000/api/streams/stream-123/events
   ```

2. **Query String Parameter**:
   ```bash
   curl -N \
     -H "X-API-Key: <api-key>" \
     -H "Accept: text/event-stream, application/json" \
     "http://localhost:3000/api/streams/stream-123/events?token=<token>"
   ```

---

## Resumption (Last-Event-ID)

The endpoint supports standard cursor-based resumption when a client disconnects. To resume without missing events, send the `Last-Event-ID` header containing the `eventId` of the last successfully processed event.

```bash
curl -N \
  -H "X-API-Key: <api-key>" \
  -H "Accept: text/event-stream, application/json" \
  -H "Last-Event-ID: evt_123" \
  http://localhost:3000/api/streams/stream-123/events
```

### Behavior
When `Last-Event-ID` is provided, the route queries the persistent event store to replay events after the specified cursor before switching to live broadcast delivery. The value must be at most 200 printable ASCII characters (`!` through `~`); invalid values return JSON `400` before SSE headers are sent.

If the event store returns `STALE_CURSOR`, the supplied cursor has been evicted,
usually because a reorg rollback removed it. The server emits an SSE `error`
event with code `STALE_CURSOR` and closes the response; clients should discard
that cursor and re-sync from the last trusted `fromLedger` checkpoint.

### In-process replay buffer

Every `stream_update` emitted on `sseEventBus` is also appended to a process-local ring buffer in `src/streams/sseEmitter.ts`. This buffer is an independent internal facility; the HTTP SSE route resumes from the persistent event store, not this ring buffer:

* Events are buffered **whether or not the stream has live SSE subscribers**. A client that disconnects while it is the only subscriber can reconnect and resume from `Last-Event-ID` without a gap.
* Events are buffered **before fan-out**, so the event a subscriber is handling is already replayable.
* Each stream keeps at most `SSE_REPLAY_BUFFER_SIZE` events (default `200`); the oldest are evicted first.
* `replayFromBuffer(streamId, afterEventId)` returns the events emitted strictly after the cursor. It throws `SseReplayExpiredError` (code `SSE_REPLAY_EXPIRED`) when the stream has no buffered events or the cursor has been evicted or was never emitted; callers should then resync from the persistent event store.
* The buffer is process-local and is cleared on shutdown (`drainSseEventBus`).

Tests can clear the buffer with `_resetSseReplayBufferForTest()`. `_resetSseSubscriptionsForTest()` also clears it, along with live subscribers.

---

## Connection Limits and Maximum Duration

SSE streams are intentionally bounded because each active connection holds an HTTP socket, heartbeat timer, max-duration timer, and live-subscription registry entry. Live fan-out uses one shared `sseEventBus` dispatcher listener for the process rather than one EventEmitter listener per connection, so EventEmitter listener count remains constant while per-event delivery scales with the number of subscribers to the updated stream.

Authentication is evaluated first; unauthenticated or invalid-token requests return `401` and do not consume SSE capacity. After authentication, the server enforces both per-IP and global concurrent connection limits before it performs stream lookup work or flushes `text/event-stream` headers. Limits are process-local; deployments running multiple Node.js processes should pair these controls with load-balancer or ingress-level connection budgets.

| Environment variable | Default | Description |
| --- | ---: | --- |
| `SSE_MAX_CONNECTIONS_PER_IP` | `10` | Maximum active SSE connections accepted from a single client IP. |
| `SSE_MAX_CONNECTIONS_PER_API_KEY` | `50` | Maximum active SSE connections accepted for a single API key (`x-api-key` header). Enforced independently of the per-IP and global caps. |
| `SSE_MAX_GLOBAL_CONNECTIONS` | `1000` | Maximum active SSE connections accepted process-wide. |
| `SSE_MAX_CONNECTION_DURATION_MS` | `1800000` | Maximum lifetime of one SSE response before the server closes it. Defaults to 30 minutes. Valid range: 1 ms to 24 hours. |
| `SSE_RETRY_AFTER_SECONDS` | `15` | Value sent in the `Retry-After` header when the endpoint rejects a connection with `429`. Valid range: 1 second to 24 hours. |

Client IP extraction reuses the WebSocket limiter helper. `X-Forwarded-For` is trusted only when the immediate peer is listed in `WS_TRUSTED_PROXIES`.

When a connection would exceed either cap, the endpoint returns a normal JSON error envelope and does not open an SSE stream:

```http
HTTP/1.1 429 Too Many Requests
Retry-After: 15
Content-Type: application/json
```

```json
{
  "success": false,
  "error": {
    "code": "TOO_MANY_REQUESTS",
    "message": "Too many active SSE connections",
    "details": {
      "reason": "global_limit",
      "maxConnectionsPerIp": 10,
      "maxGlobalConnections": 1000,
      "retryAfterSeconds": 15
    }
  }
}
```

When `SSE_MAX_CONNECTION_DURATION_MS` is reached, the server writes a final `event: close` frame with `{"reason":"max_duration"}` and then ends the response. Browser `EventSource` clients should reconnect according to their normal retry policy.

### Metrics

The endpoint exports these Prometheus metrics through the existing registry:

* `fluxora_sse_active_connections` — gauge of active SSE responses in the current process.
* `fluxora_sse_connections_rejected_total{reason="per_ip_limit|per_key_limit|global_limit"}` — counter of rejected SSE connection attempts.

### Live fan-out efficiency

Live updates are indexed by `streamId` in memory. A broadcast for `stream-123` is delivered only to active SSE clients subscribed to `stream-123`; other SSE connections do not run per-event filter checks.

---

## Heartbeat and Keep-Alive

To prevent intermediate proxies, firewalls, and load balancers (such as Cloudflare or AWS ALB) from abruptly closing inactive connections, the server sends a periodic comment heartbeat every **30 seconds**.

```text
: heartbeat
```

Clients should ignore lines starting with a colon (`:`) as they are comments in the Server-Sent Events specification.

---

## Example SSE Stream Output

Upon initial connection, the server sends an `: ok` acknowledgement. Then, as stream updates or replayed events occur, standard SSE formatted blocks are flushed:

```text
: ok

id: evt-001
event: stream_update
data: {"type":"stream_update","streamId":"stream-123","eventId":"evt-001","payload":{"status":"active","streamedAmount":"100"},"correlationId":"44526bf5-b33d-45f2-bd1d-9ce414f13635"}

: heartbeat

id: evt-002
event: stream_update
data: {"type":"stream_update","streamId":"stream-123","eventId":"evt-002","payload":{"status":"completed","streamedAmount":"1000"},"correlationId":"63ad759f-ba95-4c6b-a5db-86a491fcded9"}
```


---

## SDK subscriptions and reconnect behavior

Both SDKs provide a reconnecting subscription helper:

```typescript
const controller = new AbortController();
for await (const update of client.subscribeStreamEvents(streamId, {
  lastEventId: "evt-101", // optional initial cursor
  signal: controller.signal,
})) {
  await handle(update);
}
// Later: controller.abort();
```

```python
from fluxora import StaleCursorError

updates = client.subscribe_stream_events(stream_id, last_event_id="evt-101")
try:
    for update in updates:
        handle(update)
finally:
    updates.close()
```

The clients parse multi-line `data:` fields, ignore comment heartbeats, update the cursor from each `id:`, and send the latest cursor as `Last-Event-ID` after a disconnect. They honor the server's `retry:` interval and a `429` response's `Retry-After`, with bounded exponential backoff and jitter for transient failures. Reconnects stop after eight consecutive failures; `401`, `403`, and `404` are terminal. A `close` event ends that connection and prompts a resumed connection. A `retry: 0` shutdown directive is honored as an immediate retry delay.

An `error` event with `code: STALE_CURSOR` raises `StaleCursorError` in either SDK. Discard the stale cursor, resynchronize from a trusted `fromLedger` checkpoint, then subscribe again. Other pre-stream HTTP errors remain ordinary API errors; these occur before the `200 text/event-stream` response begins:

| Status | Client behavior |
| --- | --- |
| `400` | Invalid `Last-Event-ID`; terminal |
| `401` / `403` | Missing/invalid credentials or insufficient scope; terminal |
| `404` | Stream not found; terminal |
| `429` | Retry after `Retry-After` |
| `5xx` | Bounded retry with backoff |

The TypeScript helper uses Fetch streaming and accepts an `AbortSignal`. The Python helper uses `urllib` and returns a generator; close it to cancel the active response. Neither helper relies on browser `EventSource`, so clients can send authenticated headers.
