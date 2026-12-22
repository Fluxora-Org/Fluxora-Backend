# Security: SQL Injection and Dependency Audit

## Request Body Limits

Inbound request bodies are bounded **while they are being read**: oversized and
deeply nested payloads are refused mid-stream, so a limit protects memory
instead of merely reporting a violation after the fact. Limits are configurable
(`MAX_REQUEST_SIZE`, `MAX_JSON_DEPTH`), refusals are counted in
`fluxora_request_body_too_large_total` and
`fluxora_request_body_too_deep_total`, and the enforcement order is covered by
`tests/requestProtection.streaming.test.ts`.

See [request-limits.md](request-limits.md).

## SQL Injection Regression Tests

We exercise repository entrypoints with adversarial inputs to confirm that
parameterized `node-postgres` queries do not allow SQL injection. Tests live
in `tests/security/streamRepository.sqli.test.ts` and use payloads from
`tests/security/fixtures/sqliPayloads.ts`.

When running in CI against a real Postgres instance, ensure the test DB is
isolated and reset between runs.

## Dependency Audit (pnpm)

The repository enforces continuous security auditing of all dependencies. Findings at **moderate severity or above** fail the build unless covered by an explicit, time-bound exception.

### Audit Enforcement

The `security` job in CI runs:

```bash
pnpm run audit:check
```

This script (`scripts/audit-security.mjs`):
1. Executes `pnpm audit --audit-level=moderate --json`
2. Parses moderate/high/critical findings
3. Validates findings against `.audit-exceptions.json`
4. Checks exception expiry dates
5. **Fails the build** if any finding lacks a valid exception or if any exception has expired

### Remediation Windows

| Severity | Maximum Window | Approval Required |
|----------|---------------|-------------------|
| Critical | 7 days | Engineering lead |
| High | 14 days | Team lead |
| Moderate | 30 days | Peer review |

### Exception Process

Exceptions are recorded in `.audit-exceptions.json` with:
- Package name
- Detailed justification (with issue tracker reference)
- Severity level
- Expiry date (must align with remediation windows)
- Approver email
- Creation date

See `docs/security/dependency-audit-policy.md` for the complete exception process, validation requirements, and policy details.

## mTLS Client Certificate Validation

The indexer worker uses a mutual TLS (mTLS) connection as a high-value trust boundary between the chain-indexing process and the backend.

To detect misconfiguration or active attacks, any client-certificate validation failure on this connection generates a structured audit log entry (`INDEXER_MTLS_FAILURE`). This log captures:
- The distinct failure reason (e.g., expired certificate, unknown CA, missing certificate).
- The certificate's `subject`, `issuer`, and `serialNumber` (if provided).
- It strictly **excludes** any private key material or full PEM blobs.

Failures also increment the `indexer_mtls_validation_failures_total` Prometheus counter, which includes a `reason` label for granular alerting and faster triage.

## Double-Submit CSRF Cookie Protection

To protect browser-originated clients (such as dashboard applications) against Cross-Site Request Forgery (CSRF), Fluxora implements a Double-Submit CSRF Cookie protection scheme (`src/middleware/csrf.ts`).

### Architecture & Mechanics

1. **Token Issuance & Format**:
   - **Endpoint**: `GET /api/auth/csrf` generates a fresh random 32-byte hex token on every call, sets the `fluxora_csrf` cookie (`SameSite=Lax`, `Secure` when `NODE_ENV=production`, `HttpOnly` omitted so browser JS can read it), sets `Cache-Control: no-store`, and returns `{ token }` in the standard response envelope.
   - **Cookie**: `fluxora_csrf` (random 32-byte hex string, `SameSite=Lax`, `Secure` in production).
   - **Header**: `X-CSRF-Token` (or case-insensitive `x-csrf-token`).

2. **Scope of Enforcement**:
   - **Target Endpoints**: Enforced on mutating requests (`POST`, `PUT`, `PATCH`, `DELETE`) to `/api/streams`, `/api/privacy`, `/api/admin`, and `/api/rate-limits`.
   - **Safe Methods**: `GET`, `HEAD`, and `OPTIONS` bypass CSRF validation.
   - **Non-Browser Exemption**: Header-only requests (e.g., `Authorization: Bearer <JWT>` or `X-API-Key: <Key>`) that do not send a `Cookie` header are unaffected and bypass CSRF checks to maintain backward compatibility with external API integrations.
   - **Cookie-Bearing Sessions**: Any mutating request that sends a `Cookie` header MUST present both the `fluxora_csrf` cookie and a matching `X-CSRF-Token` header.

3. **Constant-Time Token Comparison**:
   Token comparison is executed in constant time using the same HMAC-SHA256 approach as `src/webhooks/signature.ts`. Both inputs are HMAC-hashed before comparison with `crypto.timingSafeEqual` to eliminate timing side-channels from variable-length inputs:
   ```ts
   const hashA = createHmac('sha256', key).update(cookieToken).digest('hex');
   const hashB = createHmac('sha256', key).update(headerToken).digest('hex');
   const isValid = timingSafeEqual(Buffer.from(hashA, 'utf8'), Buffer.from(hashB, 'utf8'));
   ```

4. **Error Handling**:
   Requests failing CSRF validation return an HTTP `403 Forbidden` JSON envelope with code `FORBIDDEN` and a message specifying whether the CSRF token was missing or mismatched.

### CSRF enforcement behavior (browser-facing requests)

This section spells out the precise enforcement path and important edge-cases to make behaviour explicit for developers and to define the regression surface for tests.

- **When CSRF is enforced**:
   - The middleware enforces CSRF only for mutating HTTP methods: `POST`, `PUT`, `PATCH`, `DELETE`.
   - Enforcement applies only to requests that appear to be cookie-session authenticated (i.e., an ambient `Cookie` header is present and no Authorization or API-key credentials are supplied).

- **Non-enforcement (bypass) rules**:
   - Any non-blank `Authorization` header (e.g., `Bearer <token>`) bypasses CSRF enforcement.
   - Presence of `X-API-Key` header bypasses CSRF enforcement.
   - Presence of `x-api-key` query parameter bypasses CSRF enforcement.
   - Safe methods (`GET`, `HEAD`, `OPTIONS`) bypass CSRF enforcement regardless of authentication method.

- **Token requirements when enforced**:
   - Both a `fluxora_csrf` cookie and an `X-CSRF-Token` header must be present for cookie-authenticated mutating requests.
   - The cookie value is URI-decoded when parsed; the header value is used as supplied (case-insensitive header name lookup is performed).
   - Empty strings for either token are treated as missing and will cause a 403 response.
   - If the header is provided as an array (can occur in some frameworks), the first element is used.

- **Comparison semantics**:
   - Tokens are compared in constant time by HMAC-ing each input and then using `timingSafeEqual` on the digests. This removes timing side-channels associated with variable-length inputs.

- **Error contract (regression surface)**:
   - 403 responses must use the existing JSON envelope with `error.code === 'FORBIDDEN'`.
   - Error messages will indicate whether the failure was due to a missing token or a mismatch, and may include `requestId` when available on the request object.

Include the tests under `tests/middleware/csrf.test.ts` to cover the above edge-cases so behavior remains explicit and regression-safe.

