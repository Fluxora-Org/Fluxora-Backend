import { getConfig } from '../config/env.js';
import { warn } from '../lib/logger.js';
import { AUTH_CHALLENGE_TTL_SECONDS } from '../lib/stellarAuth.js';
import { createRedisClient, type RedisClient } from './client.js';

const CHALLENGE_PREFIX = 'fluxora:auth:challenge:';

export interface AuthChallengeRecord {
  address: string;
  challenge: string;
  expiresAt: number;
}

export interface AuthChallengeStore {
  save(nonce: string, record: AuthChallengeRecord, ttlSeconds?: number): Promise<void>;
  consume(nonce: string): Promise<AuthChallengeRecord | null>;
}

/**
 * Single-use authentication challenge store backed by Redis with an in-memory fallback.
 *
 * Nonces are stored with a TTL capped at 5 minutes (300 seconds) and deleted
 * atomically on consumption so a challenge can never be replayed.
 */
export class RedisAuthChallengeStore implements AuthChallengeStore {
  private readonly memory = new Map<string, { record: AuthChallengeRecord; expiresAt: number }>();

  constructor(private readonly client: RedisClient | null = null) {}

  private buildKey(nonce: string): string {
    return `${CHALLENGE_PREFIX}${nonce}`;
  }

  private pruneMemory(now: number): void {
    if (this.memory.size < 1000) return;
    for (const [k, entry] of this.memory.entries()) {
      if (now > entry.expiresAt) {
        this.memory.delete(k);
      }
    }
  }

  async save(
    nonce: string,
    record: AuthChallengeRecord,
    ttlSeconds: number = AUTH_CHALLENGE_TTL_SECONDS,
  ): Promise<void> {
    const clampedTtl = Math.min(Math.max(1, Math.floor(ttlSeconds)), AUTH_CHALLENGE_TTL_SECONDS);
    const now = Date.now();
    const expiresAt = Math.min(record.expiresAt, now + clampedTtl * 1000);
    const normalized: AuthChallengeRecord = { ...record, expiresAt };

    if (this.client) {
      try {
        await this.client.set(this.buildKey(nonce), JSON.stringify(normalized), { ex: clampedTtl });
        return;
      } catch (err) {
        warn('AuthChallengeStore Redis write failed — falling back to in-memory store', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.pruneMemory(now);
    this.memory.set(nonce, { record: normalized, expiresAt });
  }

  async consume(nonce: string): Promise<AuthChallengeRecord | null> {
    const now = Date.now();

    if (this.client) {
      try {
        const key = this.buildKey(nonce);
        const raw = this.client.getDel
          ? await this.client.getDel(key)
          : await (async () => {
              const v = await this.client!.get(key);
              if (v !== null) await this.client!.del(key);
              return v;
            })();

        if (raw !== null) {
          const parsed = JSON.parse(raw) as AuthChallengeRecord;
          if (now > parsed.expiresAt) {
            return null;
          }
          return parsed;
        }
      } catch (err) {
        warn('AuthChallengeStore Redis consume failed — checking in-memory fallback', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const entry = this.memory.get(nonce);
    if (!entry) {
      return null;
    }
    this.memory.delete(nonce);

    if (now > entry.expiresAt || now > entry.record.expiresAt) {
      return null;
    }
    return entry.record;
  }

  clear(): void {
    this.memory.clear();
  }
}

let storeInstance: AuthChallengeStore | null = null;
let initPromise: Promise<AuthChallengeStore> | null = null;

export function setAuthChallengeStore(store: AuthChallengeStore | null): void {
  storeInstance = store;
  initPromise = null;
}

export function resetAuthChallengeStore(): void {
  if (storeInstance instanceof RedisAuthChallengeStore) {
    storeInstance.clear();
  }
  storeInstance = null;
  initPromise = null;
}

export async function getAuthChallengeStore(): Promise<AuthChallengeStore> {
  if (storeInstance) {
    return storeInstance;
  }

  if (!initPromise) {
    initPromise = (async () => {
      const config = getConfig();
      if (config.redisEnabled && config.nodeEnv !== 'test') {
        try {
          const client = await createRedisClient({
            url: config.redisUrl,
            enabled: config.redisEnabled,
            mode: config.redisMode,
            sentinelHosts: config.redisSentinelHosts,
            sentinelName: config.redisSentinelName,
            clusterNodes: config.redisClusterNodes,
            instanceName: 'auth-challenge',
          });
          return new RedisAuthChallengeStore(client);
        } catch (err) {
          warn('AuthChallengeStore failed to initialize Redis client — using in-memory fallback', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      return new RedisAuthChallengeStore(null);
    })();
  }

  storeInstance = await initPromise;
  return storeInstance;
}
