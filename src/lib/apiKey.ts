/**
 * API key management.
 *
 * Keys are persisted in PostgreSQL (see {@link ../db/repositories/apiKeyRepository})
 * so authentication state survives restarts and is shared across instances.
 *
 * Hardening over the legacy in-memory store:
 * - The raw key is never stored. Only `HMAC-SHA256(pepper, salt || rawKey)` is
 *   persisted, combining a per-key random salt with a server-side pepper so a
 *   leaked table cannot be brute-forced offline (no rainbow tables, no
 *   precomputation without the out-of-band pepper).
 * - Validation resolves candidate rows by an indexed key prefix, so it is
 *   O(log n) rather than a full scan over every active key.
 * - The candidate hash comparison is constant-time.
 *
 * The pepper is read from the validated `API_KEY_PEPPER` env var via config and
 * is never logged.
 */

import { createId } from '@paralleldrive/cuid2';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { z } from 'zod';
import { Permission } from '../middleware/permissions.js';
import { getConfig } from '../config/env.js';
import { apiKeyRepository } from '../db/repositories/apiKeyRepository.js';
import { recordAuditEventToDb } from './auditLog.js';
import { warn } from './logger.js';
import type { ApiKeyRecord, ApiKeyCreated, ApiKeyView } from '../db/types.js';
import { authApiKeyLookupDurationSeconds } from '../metrics/businessMetrics.js';

const ApiKeyScopesArraySchema = z.array(z.nativeEnum(Permission));
const ApiKeyScopesSchema = ApiKeyScopesArraySchema.refine(
  (scopes) => scopes.length > 0 && new Set(scopes).size === scopes.length,
  {
    message:
      'scopes must be a non-empty, de-duplicated array of Permission values',
  },
);

/**
 * Zod schema for the API key creation/rotation response.
 *
 * ⚠️  SECURITY: `key` is the plaintext API key shown **exactly once**.
 * Clients must store it immediately — it is never returned again.
 */
export const ApiKeyCreatedSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Raw key shown exactly once — store it immediately, it cannot be recovered. */
  key: z.string(),
  prefix: z.string(),
  createdAt: z.string(),
  scopes: ApiKeyScopesSchema,
});

export const CreateApiKeyRequestSchema = z.object({
  name: z.string().min(1, 'name is required'),
  scopes: ApiKeyScopesSchema.optional(),
});

const KEY_PREFIX = 'flx_';
/** Number of leading characters used as the indexed lookup prefix. */
const PREFIX_LENGTH = 8;
/** Per-key salt size in bytes. */
const SALT_BYTES = 16;
/** Raw key entropy in bytes (rendered as hex). */
const RAW_KEY_BYTES = 32;
/** HMAC-SHA256 digest size in bytes. */
const DIGEST_BYTES = 32;

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * Default scopes for backward compatibility with existing API keys.
 * Legacy keys (created before scopes feature) get full access.
 */
export const DEFAULT_SCOPES: Permission[] = [Permission.STREAMS_READ, Permission.STREAMS_WRITE];

// ---------------------------------------------------------------------------
// Hashing helpers
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------

/**
 * Resolve the server-side API-key pepper from configuration.
 *
 * Fails closed: if the pepper is not configured we refuse to hash or validate
 * keys rather than silently degrading to an unpeppered digest. The value is
 * never logged or returned to callers.
 *
 * @throws Error when `API_KEY_PEPPER` is not configured.
 */
function getPepper(): string {
  const pepper = getConfig().apiKeyPepper;
  if (!pepper) {
    throw new Error('API_KEY_PEPPER is required to hash and validate API keys');
  }
  return pepper;
}

/**
 * Optional previous pepper used during a migration window. When present we
 * accept keys hashed with either the current or previous pepper and re-hash
 * the stored digest with the current pepper on first successful use.
 */
function getPreviousPepper(): string | undefined {
  return getConfig().apiKeyPepperPrevious;
}

/**
 * Derive the stored digest for a raw key.
 *
 * Computes `HMAC-SHA256(pepper, salt || rawKey)` and returns it as hex. The
 * per-key `salt` defeats rainbow tables; the server-side pepper means the
 * database alone is insufficient to brute-force a key offline.
 *
 * @param rawKey - The raw API key (never persisted).
 * @param salt   - Per-key random salt, hex-encoded.
 * @returns Hex-encoded HMAC digest suitable for storage.
 */
function hashWithPepper(rawKey: string, salt: string, pepper: string): string {
  return createHmac('sha256', pepper).update(salt).update(rawKey).digest('hex');
}

function hashKey(rawKey: string, salt: string): string {
  return hashWithPepper(rawKey, salt, getPepper());
}

/** Generate a new random raw key, e.g. `flx_<64 hex chars>`. */
function generateRawKey(): string {
  return `${KEY_PREFIX}${randomBytes(RAW_KEY_BYTES).toString('hex')}`;
}

/**
 * Constant-time comparison of two hex digests.
 *
 * Operates on a single candidate row so authentication time does not leak
 * which (if any) stored hash matched. Inputs are normalized to fixed-size
 * buffers before comparison so malformed lengths do not short-circuit.
 */
function hashesMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  const paddedA = Buffer.alloc(DIGEST_BYTES);
  const paddedB = Buffer.alloc(DIGEST_BYTES);
  bufA.copy(paddedA, 0, 0, DIGEST_BYTES);
  bufB.copy(paddedB, 0, 0, DIGEST_BYTES);

  // Always compare fixed-size buffers. Length and digest validity are checked
  // after the constant-time operation so malformed candidates do not take a
  // faster branch.
  const equal = timingSafeEqual(paddedA, paddedB);
  return equal && bufA.length === DIGEST_BYTES && bufB.length === DIGEST_BYTES;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Project an internal {@link ApiKeyRecord} to its safe display shape.
 *
 * Strips `keyHash` and `salt` so the credential material never leaves the
 * service boundary. Call this before serialising any record into an HTTP
 * response, a log line, or any other outbound channel.
 *
 * @param record - Full internal record fetched from the repository.
 * @returns A view safe for serialisation into HTTP responses.
 */
export function toApiKeyView(record: ApiKeyRecord): ApiKeyView {
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    createdAt: record.createdAt,
    rotatedAt: record.rotatedAt,
    active: record.active,
    scopes: record.scopes,
  };
}

/**
 * Creates a new API key with optional scopes. Returns the record plus the raw key (shown once).
 *
 * Persists a salted/peppered hash and emits an `API_KEY_CREATED` audit row.
 *
 * @param name          - Human-readable label for the key.
 * @param scopes        - Optional array of valid `Permission` values (e.g., [Permission.STREAMS_READ]). Must be non-empty and free of duplicates. Defaults to DEFAULT_SCOPES.
 * @param correlationId - Optional request correlation id for the audit trail.
 */
export async function createApiKey(name: string, scopes?: Permission[], correlationId?: string): Promise<ApiKeyCreated> {
  if (!name || typeof name !== 'string' || !name.trim()) {
    throw new Error('name is required');
  }

  const raw = generateRawKey();
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const id = createId();
  const now = new Date().toISOString();
  let keyScopes = scopes;
  if (keyScopes === undefined) {
    keyScopes = DEFAULT_SCOPES;
  } else {
    const parsed = ApiKeyScopesSchema.safeParse(keyScopes);
    if (!parsed.success) {
      throw new Error(parsed.error.issues[0].message);
    }
    keyScopes = parsed.data;
  }

  const record: ApiKeyRecord = {
    id,
    name: name.trim(),
    keyHash: hashKey(raw, salt),
    salt,
    prefix: raw.slice(0, PREFIX_LENGTH),
    createdAt: now,
    rotatedAt: null,
    active: true,
    scopes: keyScopes,
  };

  await apiKeyRepository.insert(record);
  await recordAuditEventToDb('API_KEY_CREATED', 'api_key', id, correlationId, {
    prefix: record.prefix,
    name: record.name,
    scopes: record.scopes,
  });

  return { id, name: record.name, key: raw, prefix: record.prefix, createdAt: now, scopes: record.scopes };
}

/**
 * Rotates an existing key: invalidates the old hash and issues a new raw key.
 * Preserves the existing scopes.
 * Returns the new raw key (shown once) and emits an `API_KEY_ROTATED` audit row.
 *
 * @param id            - Identifier of the key to rotate.
 * @param correlationId - Optional request correlation id for the audit trail.
 */
export async function rotateApiKey(id: string, correlationId?: string): Promise<ApiKeyCreated> {
  const record = await apiKeyRepository.getById(id);
  if (!record) throw new Error(`API key not found: ${id}`);
  if (!record.active) throw new Error(`API key is revoked: ${id}`);

  const raw = generateRawKey();
  const salt = randomBytes(SALT_BYTES).toString('hex');
  const now = new Date().toISOString();

  const updated = await apiKeyRepository.rotate(id, {
    keyHash: hashKey(raw, salt),
    salt,
    prefix: raw.slice(0, PREFIX_LENGTH),
    rotatedAt: now,
    scopes: record.scopes,
  });
  if (!updated) throw new Error(`API key not found: ${id}`);

  await recordAuditEventToDb('API_KEY_ROTATED', 'api_key', id, correlationId, {
    prefix: updated.prefix,
    name: updated.name,
  });

  return { id, name: updated.name, key: raw, prefix: updated.prefix, createdAt: record.createdAt, scopes: updated.scopes };
}

/**
 * Revokes an API key so it can no longer authenticate requests.
 * Emits an `API_KEY_REVOKED` audit row.
 *
 * @param id            - Identifier of the key to revoke.
 * @param correlationId - Optional request correlation id for the audit trail.
 */
export async function revokeApiKey(id: string, correlationId?: string): Promise<void> {
  const revoked = await apiKeyRepository.revoke(id);
  if (!revoked) throw new Error(`API key not found: ${id}`);

  await recordAuditEventToDb('API_KEY_REVOKED', 'api_key', id, correlationId, {
    prefix: revoked.prefix,
    name: revoked.name,
  });
}

/**
 * Returns all stored key records projected to safe display fields.
 *
 * `keyHash` and `salt` are stripped before returning — only the non-secret
 * display fields (`id`, `name`, `prefix`, `createdAt`, `rotatedAt`, `active`,
 * `scopes`) are included in each entry.
 */
export async function listApiKeys(): Promise<ApiKeyView[]> {
  const records = await apiKeyRepository.listAll();
  return records.map(toApiKeyView);
}

/**
 * Looks up the full ApiKeyRecord for a given raw key.
 *
 * Resolves by prefix (O(log n)), then performs a constant-time hash comparison
 * to find the matching active record. Returns the record including scopes, or
 * `undefined` if the key is not found or is inactive.
 *
 * Only active keys are returned — revoked keys yield `undefined`.
 *
 * @param rawKey - The raw key presented by the caller (e.g. `flx_...`).
 */
export async function findRecordByRawKey(rawKey: string): Promise<ApiKeyRecord | undefined> {
  const endTimer = authApiKeyLookupDurationSeconds.startTimer();

  if (!rawKey || typeof rawKey !== 'string') {
    endTimer({ outcome: 'failure' });
    return undefined;
  }

  const prefix = rawKey.slice(0, PREFIX_LENGTH);
  const candidates = await apiKeyRepository.findActiveByPrefix(prefix);

  let matchedRecord: ApiKeyRecord | undefined;
  const previousPepper = getPreviousPepper();
  for (const candidate of candidates) {
    // Compare every candidate (do not early-return) so timing does not reveal
    // which row, if any, matched within a colliding prefix bucket.
    const currentDigest = hashWithPepper(rawKey, candidate.salt, getPepper());
    if (hashesMatch(currentDigest, candidate.keyHash)) {
      matchedRecord = candidate;
      continue;
    }

    // If a previous pepper is configured, allow a match against it and
    // re-hash the stored digest using the current pepper so future auths use
    // the latest server-side secret without forcing a global key rotation.
    if (previousPepper) {
      const prevDigest = hashWithPepper(rawKey, candidate.salt, previousPepper);
      if (hashesMatch(prevDigest, candidate.keyHash)) {
        matchedRecord = candidate;
        // Best-effort update: do not fail authentication if the DB update
        // races or errors — authentication succeeded regardless.
        const newHash = currentDigest;
        // Persist new hash so subsequent validations succeed with current pepper.
        // Use repository method that only updates the digest to minimize churn.
        // Handle asynchronous failures too: auth must not fail if this write
        // fails, and the rejection must never go unhandled. Log the key id
        // only, never the raw key or either digest.
        const keyId = candidate.id;
        void apiKeyRepository.updateKeyHash(keyId, newHash).catch((err: unknown) => {
          warn('API key re-hash failed', {
            keyId,
            error: err instanceof Error ? err.name : 'UnknownError',
          });
        });
      }
    }
  }
  endTimer({ outcome: matchedRecord ? 'success' : 'failure' });
  return matchedRecord;
}

/**
 * @deprecated Alias for {@link findRecordByRawKey}, kept so existing callers
 * and tests written against the older name keep working unchanged.
 */
export const getApiKeyRecord = findRecordByRawKey;

/**
 * Validates a raw API key.
 *
 * Thin wrapper over {@link findRecordByRawKey} — a key is valid iff a
 * matching active record is found. Delegating here (rather than duplicating
 * the prefix-lookup/hash-comparison loop) guarantees `isValidApiKey` and the
 * record-returning lookup used by the auth middleware can never drift apart.
 *
 * @param rawKey - The raw key presented by the caller.
 */
export async function isValidApiKey(rawKey: string): Promise<boolean> {
  return (await findRecordByRawKey(rawKey)) !== undefined;
}

/**
 * Extracts the API key from common request headers.
 */
export function getApiKeyFromRequest(
  headers: Record<string, string | string[] | undefined>,
): string | undefined {
  const key = headers['x-api-key'] || headers['X-API-Key'];
  if (Array.isArray(key)) return key[0];
  return key;
}

