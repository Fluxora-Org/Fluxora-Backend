/**
 * Shared live-database detection for integration suites.
 *
 * `tests/setup.ts` always sets `DATABASE_URL` to the offline default
 * (`postgresql://localhost/fluxora_test`) so application config can load
 * without a database. A truthy `DATABASE_URL` therefore does not prove that a
 * live database exists. Live suites run only when:
 *
 *  - `LIVE_DB_TESTS=true` is set explicitly, or
 *  - `DATABASE_URL` differs from the offline default.
 */

import { describe } from 'vitest';
import { OFFLINE_DATABASE_URL } from '../env-defaults.js';

/** Database URL that live suites should connect to. */
export const LIVE_DATABASE_URL = process.env['DATABASE_URL'] ?? OFFLINE_DATABASE_URL;

/** True when live-database suites should run. */
export const isLiveDb =
  process.env['LIVE_DB_TESTS'] === 'true' || LIVE_DATABASE_URL !== OFFLINE_DATABASE_URL;

/** Conditional `describe` that skips the suite when live mode is disabled. */
export const describeLiveDb = describe.skipIf(!isLiveDb);
