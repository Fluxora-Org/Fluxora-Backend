# Fluxora Python Client SDK

Typed Python client for the Fluxora HTTP API generated directly from `openapi.yaml`.

## Features
- **Zero External Dependencies**: Built strictly using standard Python libraries (`urllib.request`, `json`, `dataclasses`, `typing`).
- **Cursor Pagination**: Native support for server-driven cursor pagination per `src/validation/paginationSchema.ts` semantics (`cursor`, `limit` 1..100, `status`, `sender`, `recipient`, `include_total`).
- **Idempotency Header & Collision Handling**: Built-in support for `Idempotency-Key` headers and canonical SHA-256 body hashing per `src/validation/idempotency.ts`.
- **Stream Status Management**: `update_stream_status` transitions streams through the `active → paused → completed / cancelled` lifecycle.
- **Privacy Consent API**: `get_privacy_policy`, `get_privacy_retention`, `put_privacy_consent`, and `get_privacy_consent` match the TypeScript SDK's privacy surface exactly.
- **Complete Endpoint Coverage**: Supports streams, privacy, webhooks, auth, health monitoring, and internal operational routes.
- **Consistent Return Shapes**: `get_stream` and consent calls unwrap envelope data to match the TypeScript SDK, so both SDKs return the same object shapes.
- **NatSpec / Docstrings**: Full type annotations and Sphinx/Google style docstrings on all methods and models.

## Migration from v0.1.x

### `get_stream` return shape changed

v0.1.x returned the full response envelope:
```python
# v0.1.x
result = client.get_stream("stream-abc-0")
stream = result["data"]["stream"]  # manual unwrap needed
```

v0.2.0 unwraps the envelope automatically to match the TypeScript SDK:
```python
# v0.2.0
stream = client.get_stream("stream-abc-0")  # returns stream object directly
print(stream["id"], stream["status"])
```

## Installation

```bash
pip install fluxora-sdk
```

## Quickstart

```python
from fluxora import FluxoraClient, StreamPaginator, generate_idempotency_key

# Initialize client
client = FluxoraClient(base_url="http://localhost:3000")

# 1. Check system health
health = client.get_health()
print(f"Service status: {health.get('status')}")

# 2. Create an auth session
session = client.create_session(
    address="GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX",
    role="operator"
)
client.set_bearer_token(session.get("token"))

# 3. Create a stream with idempotency key
idempotency_key = generate_idempotency_key()
stream = client.create_stream(
    idempotency_key=idempotency_key,
    stream_data={
        "sender": "GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX",
        "recipient": "GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN",
        "amount": "100.5000000",
        "asset": "XLM"
    }
)
print(f"Created stream ID: {stream.get('id')}")

# 4. Update stream status
updated = client.update_stream_status(stream["id"], "paused")
print(f"Stream status: {updated['status']}")

# 5. List streams using StreamPaginator for cursor pagination
paginator: StreamPaginator = client.list_streams(limit=20, status="active")
for page in paginator:
    for stream in page:
        print(f"Stream: {stream.get('id')} - {stream.get('status')}")

# Alternatively, auto-paginate through individual items
for stream in client.list_streams(limit=10).auto_paginate():
    print(f"Stream item: {stream.get('id')}")
```

## Privacy Consent API

```python
# Fetch the PII policy document
policy = client.get_privacy_policy()
print(policy["piiPolicy"]["summary"])

# Fetch the data retention schedule
retention = client.get_privacy_retention()
print(retention["retentionSchedule"])

# Record or update a user's consent preferences
consent = client.put_privacy_consent(
    address="GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX",
    analytics_optout=True,
    marketing_optout=False,
    biometric_processing_consent=True,
)
print(consent["analytics_optout"])

# Retrieve a user's stored consent record
consent = client.get_privacy_consent(
    "GBBD47UZQ5CYVVEUVRYNQZX3G5KRZTAYF5XSVS2UKMCCWW5LJJLXNVQX"
)
print(consent["updated_at"])
```

## Handling Idempotency Conflicts

When a POST request is replayed with an existing `Idempotency-Key` but a different payload, the API raises an `IdempotencyConflictError` (HTTP 409):

```python
from fluxora.exceptions import IdempotencyConflictError

try:
    client.create_stream(
        idempotency_key="reused-key",
        stream_data={"sender": "G...", "recipient": "G...", "amount": "50"}
    )
except IdempotencyConflictError as err:
    print(f"Conflict detected! Stored hash: {err.stored_hash}, Incoming hash: {err.incoming_hash}")
```

## License
MIT
