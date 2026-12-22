# Deployment

## Graceful shutdown

Shutdown hooks run in this order: `intake` (stop accepting work and drain SSE/WebSocket
connections), `workers` (stop webhook dispatch, replay, background jobs, and gRPC
health), `leases` (release leader-election leases), `stores` (close Redis and the
PostgreSQL pool), then `telemetry` (flush OpenTelemetry). Hooks within a phase run
in parallel. Each hook has a name and a timeout (5 seconds by default); a timeout
is logged and counted, and does not prevent later hooks or phases from running.

Process-wide hooks are registered once by startup, not by `createApp`, so building
additional app instances does not add duplicate teardown work.

## Tiered startup dependency probing

Fluxora checks dependencies before accepting traffic. Postgres is a hard dependency: one `SELECT 1` probe fails fast and terminates the process. Redis and Stellar RPC are soft dependencies: `PING` and `getLatestLedger` retry with jittered backoff, then the service starts degraded if their shared budget is consumed.

After the probes pass, startup runs `checkPendingMigrations()` before binding the port. If files in `migrations/` have not been applied, it logs the pending names and the process exits non-zero instead of serving against a stale schema. Migrations are not run automatically at startup, apply them first with `pnpm run migrate`.

`STARTUP_PROBE_BUDGET_MS` defaults to `30000` and is capped at `60000` ms. This is a shared soft-tier wall-clock budget; retry sleeps and the final in-flight attempt are capped to the remaining window. Set it below the container readiness timeout. `STARTUP_PROBE_POSTGRES_TIMEOUT_MS` (default `5000`), `STARTUP_PROBE_REDIS_TIMEOUT_MS` (default `3000`), and `STARTUP_PROBE_STELLAR_TIMEOUT_MS` (default `5000`) control individual attempts. Logs include the dependency tier and final action; errors are sanitised so credentials and URLs are not emitted.

## Deployment parity report (`GET /health/deployment`)

`GET /health/deployment` returns the staging-to-production deployment checklist report (configured auth, Redis, workers, indexer freshness, and live dependency health). Because this report exposes operational configuration and triggers a full dependency check, it is gated by `requireAdminAuth` and requires an `Authorization: Bearer <ADMIN_API_KEY>` header. Anonymous requests receive `401 Unauthorized` without running dependency probes. The liveness and readiness probe endpoints (`/health`, `/health/ready`, and `/health/live`) remain public.
## Health probe response shapes

The `/health*` endpoints are an intentional exception to the app-wide HTTP `ErrorEnvelope` contract. Their health, liveness, and readiness bodies retain their probe-specific fields so Kubernetes, load balancers, and monitoring clients can consume operational status directly; this exception does not apply to the application-wide startup readiness guard on other routes.

# Canary Routing Deployment

## Overview
The **canary routing middleware** enables a deterministic, percentage-based traffic split for canary deployments. It tags a configurable portion of requests as canary by computing a stable hash of the client identity (API key or IP address) combined with a dedicated salt. This ensures:

- **Deterministic routing**: The same client always lands in the same bucket for the lifetime of a deployment.
- **Independence from feature flags**: Uses its own salt (`CANARY_SALT`) to avoid correlation with feature-flag rollout hashes.
- **Graceful degradation**: Clients without determinable identity are skipped without error.
- **End-to-end traceability**: Canary decisions are logged with the request's correlation ID, making them traceable through the structured logging pipeline.

## Configuration

| Variable | Description | Default | Range |
|----------|-------------|---------|-------|
| `CANARY_TRAFFIC_PERCENT` | Percentage of requests to tag as canary (0–100). | `0` | 0–100 |
| `CANARY_SALT` | Salt to isolate canary hashing from other rollout mechanisms. | `canary-routing-v1` | Arbitrary string |

### Environment Setup
```bash
# Enable 10% canary traffic
export CANARY_TRAFFIC_PERCENT=10

# Use a custom salt (recommended for multi‑tenant or multi‑experiment setups)
export CANARY_SALT="my‑team‑canary‑v2"
```

The middleware reads these values at request time via `loadConfig()` so they can be changed without restarting the process (provided the process handles hot‑reloaded configuration).

## How It Works

1. **Identity Resolution**  
   - Preference order: `X-API-Key` header → `req.ip` (Express‑resolved, respects `trust proxy`).  
   - If neither is present, the request is not tagged as canary.

2. **Hashing**  
   - Computes `SHA‑256(CANARY_SALT + ':' + clientIdentity)`.  
   - Takes the first 8 hex characters of the digest, interprets as a uint32.  
   - Maps to a bucket in `[0, 100)` via modulo operation.

3. **Decision**  
   - If `bucket < CANARY_TRAFFIC_PERCENT`, the request is marked as canary (`req.isCanary = true`).  
   - A response header `X-Fluxora-Canary: true` is added for canary requests.

4. **Logging**  
   - Debug‑level logs include the correlation ID, bucket number, and traffic percent when a request is tagged as canary.

## Integration Points

- **Correlation ID**: Must run **after** `correlationIdMiddleware` so `req.correlationId` is available.
- **Placement in middleware stack**: Typically placed early, after correlation ID and before business logic handlers.
- **Express compatibility**: Works with any Express app; no special routing requirements.

## Security Considerations

- **Identity Privacy**: Raw client IP and API keys are never logged; only the derived bucket decision is logged.
- **Salt Protection**: `CANARY_SALT` is stored in environment variables and never written to logs or response bodies.
- **Header Injection**: The middleware sanitizes the `X-Fluxora-Canary` header value (`true`) to prevent header injection attacks.
- **Rate Limiting**: Because the decision is deterministic, canary traffic can be rate‑limited using standard IP‑based or API‑key‑based limits without risk of uneven distribution.

## Testing

The existing test suite (`tests/middleware/canaryRouting.test.ts`) covers:

- Deterministic bucket calculation (`computeCanaryBucket`).
- Identity resolution (`resolveClientIdentity`).
- Middleware behavior for enabled/disabled traffic, header echo, and `req.isCanary` setting.
- Environment variable overrides for traffic percent and salt.
- Correlation‑ID integration.
- Security checks (no raw secrets logged).

Run tests with:

```bash
npx vitest run
```

## NatSpec Documentation (Source)

The middleware includes full NatSpec‑style comments that describe each public API:

- `computeCanaryBucket(salt, identity, modulus)` – core hashing logic.
- `resolveClientIdentity(req)` – identity selection rules.
- `createCanaryRoutingMiddleware(options)` – middleware factory.
- `canaryRoutingMiddleware` – pre‑configured middleware instance.

These comments are parsed by documentation generators and provide inline guidance for developers and operators.

## Deployment Checklist

- [ ] `CANARY_TRAFFIC_PERCENT` set appropriately in the environment for the target deployment.
- [ ] `CANARY_SALT` set to a value that distinguishes this canary effort from other rollouts.
- [ ] Verify that `correlationIdMiddleware` is mounted **before** the canary middleware.
- [ ] Confirm that logs include `canary-routing` debug entries for canary‑tagged requests.
- [ ] Run the middleware test suite in CI to ensure no regressions.
- [ ] Document the chosen salt and traffic percent in release notes or runbooks.

## See Also

- `src/middleware/correlationId.ts` – request correlation ID handling.
- `src/middleware/httpMetrics.ts` – metrics instrumentation for canary traffic.
- Feature flag rollout patterns – keep canary and feature‑flag spaces independent.
