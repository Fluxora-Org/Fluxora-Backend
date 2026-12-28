# Which authentication helper to use (#1579)

**`src/middleware/auth.ts` is the authoritative authentication entry point.**
Every new HTTP handler takes its guards from it:

| Caller | Guard chain |
|---|---|
| User / service JWT | `authenticate` → `requireAuth` or `requirePermission(Permission.X)` |
| API key (`X-API-Key`) | `authenticateApiKey` → `requireScope('scope')` |

`authenticate` alone lets anonymous requests through; it must always be
followed by `requireAuth` or `requirePermission`. `requirePermission` without
`authenticate` in front of it rejects everyone (this was the bug on
`POST /api/auth/revoke`, fixed in #1579).

The other modules exist for narrower jobs. Use them only for exactly that job:

| Module | What it is for | Do not use it for |
|---|---|---|
| `src/lib/auth.ts` | `generateToken` / `verifyToken` primitives | Guarding a handler: `verifyToken` skips revocation and payload validation |
| `src/middleware/adminAuth.ts` | `requireAdminAuth`: operator gate (`ADMIN_API_KEY` or admin/DPO JWT) for `/api/admin`, `/metrics`, `/internal/webhooks`, rate-limit config, privacy erasure | Tenant or user routes: it is an operator-only guard; its JWT fallback validates the shared JWT claim schema and checks revocation |
| `src/middleware/tokenAuth.ts` | `verifyWsToken`: WebSocket upgrades, and the extra `?token=` check on the SSE / long-poll stream routes (which run `authenticateApiKey` + `requireScope` first) | The sole guard on any HTTP route: it checks the signature only |
| `src/services/oidcProvider.ts` | `verifyIdToken`: OIDC ID-token exchange in `POST /api/auth/session` | Authenticating API requests |

`createBearerTokenAuth` (a static shared-token check in `tokenAuth.ts`) was
removed in #1579: no route used it and it compared tokens with `!==` rather
than in constant time. `tests/security/auth-entrypoint.test.ts` fails if a
route file calls `verifyToken`/`jsonwebtoken` directly or uses
`requireAuth`/`requirePermission` without `authenticate`.

# Authentication & Authorization (RBAC)

This document describes the fine-grained permission model introduced to replace simple `role` checks.

JWT claim structure
- `address` (string): account address
- `role` (string): convenience hint (e.g. `operator`, `viewer`, `admin`)
- `permissions` (string[]): explicit permission scopes such as `streams:read` or `admin:pause`
- `jti` (string, UUID v4): unique token identifier, present on every token issued by `POST /api/auth/session` since #2069. Used by the revocation endpoint to invalidate a specific session without affecting others.

Permission enum (representative)
- `streams:read`, `streams:write`
- `admin:pause`, `admin:reindex`, `indexer:replay`
- `dlq:list`, `dlq:read`, `dlq:replay`, `dlq:delete`
- `audit:read`, `audit:write`

Roles and default permissions
- `operator`: elevated operational permissions (streams read/write, DLQ, basic audit read)
- `viewer`: read-only (`streams:read`)
- `admin`: all permissions

Middleware
- `authenticate`: verifies JWT and validates payload with Zod (must include `permissions` array).
- `requireAuth`: ensures an authenticated user exists.
- `requirePermission(permission)`: middleware factory that ensures the caller holds the requested permission.

Notes
- Tokens without a `permissions` claim are rejected by `authenticate`.
- For backward compatibility in tests and local token generation, `generateToken()` will backfill sensible permissions based on `role` if `permissions` is not supplied.

# API Keys

Service-to-service callers authenticate with long-lived API keys instead of
JWTs. Keys are minted, rotated, and revoked through the admin API and are
persisted in PostgreSQL (`api_keys` table) so authentication state survives
restarts and is shared across all instances.

## Key format

A raw key looks like `flx_<64 hex chars>`. The leading 8 characters
(`flx_` + 4 hex) form the **prefix**, which is stored as an indexed lookup
column. The raw key is returned **exactly once** at creation/rotation and is
never recoverable afterwards.

## Storage & hashing

The raw key is never stored. For each key we persist:

| Column     | Purpose |
| :--------- | :------ |
| `key_hash` | `HMAC-SHA256(pepper, salt ‖ rawKey)`, hex-encoded |
| `salt`     | Per-key random 16-byte value (hex) |
| `prefix`   | Indexed lookup column (first 8 chars of the raw key) |

- **Per-key salt** defeats precomputed rainbow tables, even across keys that
  share material.
- **Server-side pepper** (`API_KEY_PEPPER`) is mixed into every hash and is
  *never* stored in the database. A leaked `api_keys` table therefore cannot be
  brute-forced offline without also compromising the application secret. The
  pepper is read from the validated env var only and is never logged (it is in
  the secret deny-list, see `src/pii/sanitizer.ts`).

## Validation (constant time, no full scan)

`isValidApiKey()` derives the prefix from the presented key, fetches the small
set of active rows sharing that prefix via the `api_keys_prefix_active_idx`
index (O(log n) — never a full-table scan), then performs a **constant-time**
HMAC comparison against each candidate. Prefix collisions are handled safely:
every candidate in the bucket is compared, so only the key whose salted hash
matches authenticates.

## Lifecycle & auditing

Create, rotate, and revoke each write a durable row to `audit_logs`
(`API_KEY_CREATED` / `API_KEY_ROTATED` / `API_KEY_REVOKED`) via
`recordAuditEventToDb`, including the key prefix and name but never the raw key.
Rotation issues a fresh raw key and immediately invalidates the previous one;
revocation flips `active = false` so the key can no longer authenticate.

### Admin endpoints

| Method & path | Description |
| :--- | :--- |
| `POST /api/admin/api-keys` | Create a key. Body `{ "name": "service-a" }`. Returns the raw key once. |
| `GET /api/admin/api-keys` | List key metadata (hashes only — never the raw key). |
| `POST /api/admin/api-keys/:id/rotate` | Rotate a key; returns a new raw key once. |
| `DELETE /api/admin/api-keys/:id` | Revoke a key. |

## Configuration

| Environment Variable | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `API_KEY_PEPPER` | String (≥ 32 chars) | Required to mint/validate keys | Server-side pepper mixed into every API-key hash. Keep it out of the database and rotate it only with a re-hash plan, since rotating it invalidates all existing keys. |

# Authentication: Stellar Challenge Signing & Pluggable OIDC Support

Fluxora supports two parallel authentication paths at `POST /api/auth/session` to obtain a Fluxora JWT:

1. **Signed Stellar Challenge Authentication (Self-Service):** The caller proves control of a Stellar Ed25519 account by requesting a server-issued, single-use, short-lived challenge (`POST /api/auth/challenge`), signing it with the account's Ed25519 private key, and submitting `{ address, challenge, signature }` to `POST /api/auth/session`.
2. **Pluggable OIDC/OAuth2 Authentication:** Exchanges an ID token from an external Identity Provider (SSO) for a Fluxora JWT.

---

## Configuration

| Environment Variable | Type | Required | Description |
| :--- | :--- | :--- | :--- |
| `OPERATOR_ADDRESSES` | Comma-separated Stellar addresses | No | Allowlist of Stellar account addresses granted the `operator` role on signed challenge sessions. Unlisted self-service addresses always receive `viewer`. |
| `AUTH_ALLOW_UNSIGNED_SESSIONS` | Boolean | No | Legacy deprecation flag allowing unsigned `POST /api/auth/session` requests for one release. Defaults to `true` in `development` and `false` outside `development`. Logs a deprecation warning when used. |
| `OIDC_ISSUER_URL` | URL | No | The base URL of the identity provider (e.g. `https://keycloak.example.com/realms/myrealm` or `https://auth0.com`). If set, OIDC authentication is enabled. |
| `OIDC_AUDIENCE` | String | No | The client ID / audience expected in incoming ID tokens. Signature claims validation will enforce this check if set. |

---

## Flow: Signed Stellar Challenge Authentication

1. **Request a challenge** (`POST /api/auth/challenge`, rate-limited by `authLockoutMiddleware`):
   ```http
   POST /api/auth/challenge
   Content-Type: application/json

   {
     "address": "GCSX22222222222222222222222222222222222222222222222222UV"
   }
   ```
   The server generates a 32-byte random nonce, stores `nonce → { address, challenge, expiresAt }` in Redis (with an in-memory fallback) with a TTL of 5 minutes (300 seconds), and returns the canonical challenge text:
   ```json
   {
     "success": true,
     "data": {
       "challenge": "Fluxora Authentication Challenge\nDomain: api.fluxora.io\nAddress: GCSX...\nNonce: <64-hex>\nIssued At: 2026-01-01T00:00:00.000Z\nExpires At: 2026-01-01T00:05:00.000Z",
       "address": "GCSX...",
       "nonce": "<64-hex>",
       "issuedAt": "2026-01-01T00:00:00.000Z",
       "expiresAt": "2026-01-01T00:05:00.000Z",
       "domain": "api.fluxora.io"
     }
   }
   ```
2. **Sign the challenge** with the Stellar account's Ed25519 private key over the UTF-8 bytes of `challenge` (base64 or 128-char hex encoded).
3. **Exchange for a JWT** (`POST /api/auth/session`, rate-limited by `authLockoutMiddleware`):
   ```http
   POST /api/auth/session
   Content-Type: application/json

   {
     "address": "GCSX22222222222222222222222222222222222222222222222222UV",
     "challenge": "Fluxora Authentication Challenge\n...",
     "signature": "<base64-ed25519-signature>"
   }
   ```
   The server atomically loads and deletes the nonce (single-use), verifies expiry, address match, canonical text match, and the Ed25519 signature against the account's public key. Failed attempts record a lockout failure for both source IP and Stellar address.

- **Role enforcement:** Self-service sessions ignore any `role` field in the request body and always receive `viewer` unless the address is explicitly listed in `OPERATOR_ADDRESSES`.
- **Legacy unsigned requests:** Rejected with `401` unless `AUTH_ALLOW_UNSIGNED_SESSIONS=true` (default `true` only in `development`).

---

## Flow: OIDC ID Token Exchange

Enterprise dashboard clients or operators can exchange their OIDC ID Token for a Fluxora JWT.

```mermaid
sequenceDiagram
    autonumber
    actor Operator as Enterprise Operator
    participant Client as Dashboard Client
    participant IdP as Identity Provider (SSO)
    participant Server as Fluxora Backend

    Operator->>Client: Clicks SSO Log In
    Client->>IdP: Redirects to login
    IdP->>Operator: Asks for credentials
    Operator->>IdP: Authenticates
    IdP->>Client: Returns OIDC ID Token
    Client->>Server: POST /api/auth/session { idToken }
    Server->>Server: Decodes header, extracts kid
    Note over Server: Retrieves & caches JWKS from OIDC_ISSUER_URL/.well-known/jwks.json
    Server->>Server: Verifies token signature & claims (iss, aud, exp)
    Server->>Server: Asserts token is not replayed
    Server->>Client: Returns Fluxora JWT
```

### Request Example
```http
POST /api/auth/session
Content-Type: application/json

{
  "idToken": "eyJhbGciOiJSUzI1NiIsImtpZCI6ImtleS1pZC0xIi... "
}
```

### Response Example
```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "jti": "550e8400-e29b-41d4-a716-446655440000",
  "exp": 1735689600,
  "user": {
    "address": "GCSX22222222222222222222222222222222222222222222222222UV",
    "role": "operator"
  }
}
```

`jti` and `exp` are included in the response so operators can revoke a session
immediately via `POST /api/auth/revoke` without needing to base64-decode the
token. Both values are identical to the claims embedded inside the JWT.

---

## Security & Implementation Details

- **JWKS Cache Policy:** The JWKS retrieved from the provider is cached in Redis (under the key `fluxora:jwks:<issuer_url>`) and locally in memory for 24 hours to reduce latency.
- **Key Rotation Support:** If a token contains a `kid` that is not found in the cache, Fluxora will automatically perform a force refresh once to fetch fresh keys from the provider.
- **Token Replay Prevention:** Verified ID tokens are hashed via SHA-256 and registered in Redis (and memory) with a TTL matching the token's expiration (`exp`). If a duplicate token is presented during this period, it is rejected with an unauthorized error.
- **Address Claims Mapping:** To map the SSO identity to a Stellar account address, Fluxora parses claims in the following order of precedence:
  1. `stellar_address`
  2. `address`
  3. `sub`
