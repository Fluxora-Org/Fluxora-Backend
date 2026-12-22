# Testing Guide

## Test Runner

The project uses **Vitest** as its single test runner. Previously the repository
had a mix of Jest and Vitest configurations, which meant some Vitest-only specs
were never executed under CI. All test files now use Vitest imports or globals.

### Rationale

-   **Single source of truth** — one runner, one config, one coverage provider.
-   **v8 coverage** — Vitest's built-in `@vitest/coverage-v8` produces
    `lcov.info` output that Codecov consumes directly.
-   **ESM-native** — Vitest handles TypeScript and ESM without ts-jest or
    separate transformers.
-   **Performance** — Vitest re-uses Vite's transform pipeline, making
    incremental test runs significantly faster.

Administrative and operational endpoints require credentials depending on their mounting context:
1. **General Admin Endpoints (`/api/admin/*`)**:
   Protected by `requireAdminAuth`, verifying that a request's `Authorization: Bearer <ADMIN_API_KEY>` matches `process.env.ADMIN_API_KEY`.
2. **Dead-Letter Queue Endpoints (`/admin/dlq/*`)**:
   Protected by `authenticate`, `requireAuth`, and `requireOperator`, requiring a valid JWT issued to an address with `role: 'operator'`.

## State Isolation & Resets

To ensure deterministic behavior and prevent test-to-test side effects, in-process state is initialized and purged in `beforeEach`/`afterEach` hooks:
- **Pause & Reindex State**: Cleared using `_resetForTest()` from `src/state/adminState.ts`.
- **API Key Records**: Persisted in PostgreSQL via `apiKeyRepository`. Tests inject an in-memory fake of `src/db/repositories/apiKeyRepository.ts` (see `tests/lib/auth.test.ts`) and reset it in `beforeEach`.
- **DLQ Entries**: Cleared using `_resetDlq()` from `src/routes/dlq.ts`.

## Supertest Integration

All endpoints are tested by running requests against the in-process Express application (`app` from `src/app.js`):

```typescript
import request from 'supertest';
import { app } from '../../src/app.js';

const res = await request(app)
  .get('/api/admin/pause')
  .set('Authorization', `Bearer \${process.env.ADMIN_API_KEY}`);
```

---

## End-to-End (E2E) Tests

E2E tests live in `tests/e2e/` and exercise the full stack: HTTP → Express → PostgreSQL → (optionally) Stellar testnet RPC.

### Test file

`tests/e2e/streams.e2e.test.ts` covers the complete stream lifecycle:

| Scenario | Expected outcome |
|---|---|
| `GET /health` | 200 `{ status: 'ok' }` |
| `POST /api/streams` (valid) | 201, decimal-string amounts |
| `POST /api/streams` (same Idempotency-Key) | 201 replay, `Idempotency-Replayed: true` header |
| `POST /api/streams` (missing Idempotency-Key) | 400 |
| `POST /api/streams` (numeric amount) | 400 |
| `GET /api/streams/:id` (exists) | 200 with stream data |
| `GET /api/streams/:id` (unknown) | 404 |
| `GET /api/streams` | 200, non-empty list |
| `DELETE /api/streams/:id` | 200 or 401 (auth-dependent) |
| Security headers | `x-content-type-options: nosniff` present |

### Running locally (offline — no database required)

The test mocks the DB layer automatically when `DATABASE_URL` is not set:

## Running Tests

```bash
# Run all tests once
pnpm test

# Run with coverage (generates ./coverage/lcov.info)
pnpm run test:coverage

# Watch mode for development
pnpm run test:watch

# Run a single test file
pnpm vitest run tests/routes/admin.test.ts

# Run tests matching a pattern
pnpm vitest run --reporter=verbose tests/routes/
```

## Live Database Tests

Live-database suites (in `tests/db/` and the database path of
`tests/e2e/streams.e2e.test.ts`) talk to a real PostgreSQL instance. They are
skipped by default so `pnpm test` stays offline and deterministic: test setup
sets `DATABASE_URL` to the placeholder `postgresql://localhost/fluxora_test`
when no database is configured, so a set `DATABASE_URL` alone is not enough to
enable live tests.

Detection is centralised in `tests/helpers/liveDb.ts`. Live mode is enabled
when either condition is true:

- `LIVE_DB_TESTS=true` is set.
- `DATABASE_URL` differs from the offline default `postgresql://localhost/fluxora_test`.

Live suites use the shared `describeLiveDb` helper, which skips the suite when
live mode is disabled. To run against a real database, set `DATABASE_URL` to
that database:

```bash
# Offline: live suites are skipped
pnpm test

# Live: explicit flag, using DATABASE_URL (or the offline default if unset)
LIVE_DB_TESTS=true DATABASE_URL=postgresql://user:pass@localhost:5432/indexer_test \
  pnpm test

# Live: any non-default DATABASE_URL enables live suites without the flag
DATABASE_URL=postgresql://user:pass@localhost:5432/indexer_test pnpm test

# Run only the database suites
pnpm vitest run tests/db
```

### Migration-specific URL overrides

The migration runtime suites accept their own database URL variables:

- `MIGRATION_ATOMICITY_DATABASE_URL` for `tests/db/migrations.atomicity.test.ts`.
- `MIGRATION_ROLLBACK_DATABASE_URL` for `tests/db/migrations.rollback.test.ts`.

Each override takes precedence when set. When it is not set, the suite falls
back to `LIVE_DATABASE_URL`. Setting an override also enables its suite even if
live mode is otherwise disabled, so these suites can be pointed at a dedicated
database:

```bash
MIGRATION_ATOMICITY_DATABASE_URL=postgresql://user:pass@localhost:5432/migration_test \
  pnpm vitest run tests/db/migrations.atomicity.test.ts

MIGRATION_ROLLBACK_DATABASE_URL=postgresql://user:pass@localhost:5432/migration_test \
  pnpm vitest run tests/db/migrations.rollback.test.ts
```

## Coverage

Coverage is configured in `vitest.config.ts` with the v8 provider:

-   **Source**: `src/**/*.ts` (excluding `src/index.ts`)
-   **Output**: `./coverage/` (includes `lcov.info` for Codecov)
-   **Thresholds**: 80% across lines, functions, branches, and statements

### Per-path coverage gate (webhooks)

The `src/webhooks/` module has an additional per-path coverage gate enforced
by `scripts/check-webhooks-coverage.mjs`. This is the most safety-critical
part of the codebase (delivery, retries, DLQ, signatures, SSRF), so a
dedicated floor prevents silent degradation.

-   **Thresholds** (aggregate for `src/webhooks/**`):
    -   statements: **30%**
    -   branches: **65%**
    -   functions: **55%**
-   **Enforcement**: CI runs the check after `pnpm test:coverage`. The gate
    fails the build when aggregate coverage drops below the floor.
-   **Local verification**:
    ```bash
    pnpm test:coverage
    node scripts/check-webhooks-coverage.mjs
    ```
-   **Raising thresholds**: When new tests are added to the webhooks module,
    update the `THRESHOLDS` object in `scripts/check-webhooks-coverage.mjs`
    to reflect the new baseline.

## Test File Locations

| Location | Contents |
|---|---|
| `tests/` | Unit and integration tests |
| `tests/routes/` | HTTP route handler tests |
| `tests/e2e/` | End-to-end tests (require PostgreSQL) |
| `tests/unit/` | Pure unit tests |
| `src/*.test.ts` | Co-located unit tests alongside source |
| `tests/security/` | Security-focused tests (SQL injection, etc.) |

## Test Setup

`tests/setup.ts` runs before every test file. It sets safe environment defaults
for test mode:

-   `NODE_ENV=test`
-   `RATE_LIMIT_ENABLED=false`
-   `REDIS_ENABLED=false` (tests use in-memory fakes)
-   `DATABASE_URL` defaults to the offline placeholder `postgresql://localhost/fluxora_test`
-   `JWT_SECRET` and `INDEXER_WORKER_TOKEN` use test-only values

No test file connects to a real database, Redis, or RPC endpoint unless it
explicitly sets up those services.

## Test Type-Check (Ratcheted)

The test suite has its own TypeScript configuration, `tsconfig.test.json`, which
extends the base `tsconfig.json` and includes `tests/**/*`. This gives
contributors a separate type-check for tests that is independent of the
production-source gate (`tsconfig.json`).

Run it with:

```bash
pnpm run typecheck:tests
```

The command runs `tsc --noEmit -p tsconfig.test.json`, counts the resulting
`error TS` diagnostics, and compares the count against the committed baseline
in `scripts/test-types-baseline.json` (managed by
`scripts/check-test-types-baseline.mjs`). The check fails only when the error
count *increases*, so existing debt is frozen while improvements are always
allowed. The baseline can only go down; raising it requires maintainer approval.

To refresh the baseline after fixing type errors, run:

```bash
node scripts/check-test-types-baseline.mjs --update-baseline
```

## CI Pipeline

The CI workflow (`.github/workflows/ci.yml`) has a blocking TypeScript gate that
runs:

```bash
pnpm run typecheck
```

This uses the project `tsconfig.json` and checks the project boundary of `src/`,
`migrations/`, and `tests/`. The `exclude` list covers only `node_modules/`,
`dist/`, and the genuinely orphaned `tests/indexer/catchupTelemetry.test.ts`,
which has no importers. The other pre-existing errors are in active-graph files
and are isolated with a file-level `// @ts-nocheck` directive, tracked under
`#TBD-typecheck-backlog`:

- `src/lib/auth.ts`  (pre-existing, from upstream merge)
- `src/validation/stellarAddressValidator.ts`  (pre-existing, from upstream merge)
- `tests/jobs/retentionPurge.test.ts`  (pre-existing, from upstream merge)
- `tests/privacy/erasure.legalHold.test.ts`  (pre-existing, from upstream merge)
- `src/graphql/gateway.ts`
- `src/graphql/schema.ts`
- `src/indexer/service.ts`
- `src/metrics/indexerMetrics.ts`
- `src/middleware/requestProtection.ts`
- `src/routes/auth.ts`
- `src/routes/dlq.ts`
- `src/routes/indexer.ts`
- `src/routes/privacy.ts`
- `src/routes/streams.ts`
- `src/scripts/backup-retention.ts`
- `src/services/streamEventService.ts`
- `src/shutdown.ts`
- `src/streams/sseConnectionLimiter.ts`
- `src/tracing/index.ts`

Any new file, or any file without this directive, blocks CI when it has a type
error. This is a fixed, named boundary, not a blanket ignore. A follow-up issue
should be opened as `#TBD-typecheck-backlog` to burn down the pre-existing
backlog.

The same workflow runs `pnpm test:coverage`; the resulting `./coverage/lcov.info`
is uploaded to Codecov. The build command remains available for local and CI
verification with `pnpm run build`.

## Security Notes

-   Test setup does not load production secrets.
-   Coverage artifacts contain only code paths, not environment values.
-   CI uses `pnpm audit` for dependency vulnerability scanning.


## Live DB suite manifest

Live DB suites are listed in `tests/db/live-db.suites.json` and run via `pnpm run test:live-db`. CI invokes the script (no inline suite list). `node scripts/assert-live-db-tests.mjs` validates the manifest and, when given a Vitest JSON report, asserts live DB tests executed.
