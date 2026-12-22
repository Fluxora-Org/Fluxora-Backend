import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from './client.js';
import { FakeRedisClient } from './__test__/fakeRedisClient.js';
import {
  InMemoryIdempotencyStore,
  NoOpIdempotencyStore,
  RedisIdempotencyStore,
} from './idempotencyStore.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('idempotency store expiry and availability', () => {
  it('expires a response at the original lock deadline', async () => {
    let now = 100;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const store = new InMemoryIdempotencyStore();

    expect(await store.start('request-key', 'tenant-a', 5)).toBe(true);
    now = 4_000;
    await store.set('request-key', 'tenant-a', {
      version: 1,
      requestFingerprint: 'fingerprint',
      statusCode: 201,
      body: { id: 'resource' },
    }, 5);

    now = 5_099;
    expect(await store.get('request-key', 'tenant-a')).not.toBeNull();
    now = 5_100;
    expect(await store.get('request-key', 'tenant-a')).toBeNull();

    now = 6_000;
    expect(await store.start('late-request', 'tenant-a', 1)).toBe(true);
    now = 7_000;
    await store.set('late-request', 'tenant-a', {
      version: 1,
      requestFingerprint: 'fingerprint',
      statusCode: 201,
      body: { id: 'late-resource' },
    }, 5);
    expect(await store.get('late-request', 'tenant-a')).toBeNull();
  });

  it('writes Redis responses with only the remaining lock lifetime', async () => {
    let now = 100;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const client = {
      setNx: vi.fn().mockResolvedValue(true),
      set: vi.fn().mockResolvedValue(undefined),
    } as unknown as RedisClient;
    const store = new RedisIdempotencyStore(client);
    const entry = {
      version: 1,
      requestFingerprint: 'fingerprint',
      statusCode: 201,
      body: { id: 'resource' },
    };

    expect(await store.start('request-key', 'tenant-a', 5)).toBe(true);
    now = 2_100;
    await store.set('request-key', 'tenant-a', entry, 5);
    expect(client.set).toHaveBeenCalledWith(
      'fluxora:idempotency:tenant-a:request-key',
      expect.any(String),
      { pxat: 5_100 },
    );

    expect(await store.start('expired-key', 'tenant-a', 1)).toBe(true);
    now += 1_000;
    vi.mocked(client.set).mockClear();
    await store.set('expired-key', 'tenant-a', entry, 1);
    expect(client.set).not.toHaveBeenCalled();
  });

  it('fails open at the adapter boundary and reports Redis unavailability', async () => {
    const onStateChange = vi.fn();
    const client = {
      setNx: vi.fn().mockRejectedValue(new Error('redis unavailable')),
      get: vi.fn().mockRejectedValue(new Error('redis unavailable')),
      set: vi.fn().mockRejectedValue(new Error('redis unavailable')),
    } as unknown as RedisClient;
    const store = new RedisIdempotencyStore(client, { onStateChange });

    expect(await store.start('request-key', 'tenant-a', 5)).toBe(true);
    expect(await store.get('request-key', 'tenant-a')).toBeNull();
    await expect(store.set('request-key', 'tenant-a', {
      version: 1,
      requestFingerprint: 'fingerprint',
      statusCode: 201,
      body: {},
    }, 5)).resolves.toBeUndefined();
    expect(onStateChange).toHaveBeenNthCalledWith(1, false);
    expect(onStateChange).toHaveBeenNthCalledWith(2, false);
    expect(onStateChange).toHaveBeenNthCalledWith(3, false);
  });

  it('releases in_progress reservations but never deletes completed responses (InMemory & NoOp)', async () => {
    const store = new InMemoryIdempotencyStore();
    expect(await store.start('k1', 'tenant-a', 60)).toBe(true);
    expect(await store.get('k1', 'tenant-a')).toBe('in_progress');

    // Releasing a different tenant does not affect tenant-a
    await store.release('k1', 'tenant-b');
    expect(await store.get('k1', 'tenant-a')).toBe('in_progress');

    // Releasing tenant-a clears the reservation
    await store.release('k1', 'tenant-a');
    expect(await store.get('k1', 'tenant-a')).toBeNull();
    expect(await store.start('k1', 'tenant-a', 60)).toBe(true);

    // Once completed, release must not delete the stored response
    const entry = { version: 1, requestFingerprint: 'fp', statusCode: 201, body: { id: 's1' } };
    await store.set('k1', 'tenant-a', entry, 60);
    await store.release('k1', 'tenant-a');
    expect(await store.get('k1', 'tenant-a')).toEqual(entry);

    const noop = new NoOpIdempotencyStore();
    await expect(noop.release('k1', 'tenant-a')).resolves.toBeUndefined();
  });

  it('releases Redis in_progress reservations via Lua CAS without deleting completed responses', async () => {
    const fakeRedis = new FakeRedisClient();
    const delIfValueSpy = vi.spyOn(fakeRedis, 'delIfValue');
    const store = new RedisIdempotencyStore(fakeRedis);

    expect(await store.start('k1', 'tenant-a', 60)).toBe(true);
    expect(await store.get('k1', 'tenant-a')).toBe('in_progress');

    // Releasing another tenant leaves tenant-a intact
    await store.release('k1', 'tenant-b');
    expect(await store.get('k1', 'tenant-a')).toBe('in_progress');

    // Releasing tenant-a calls delIfValue with IN_PROGRESS and frees the key
    await store.release('k1', 'tenant-a');
    expect(delIfValueSpy).toHaveBeenCalledWith('fluxora:idempotency:tenant-a:k1', 'IN_PROGRESS');
    expect(await store.get('k1', 'tenant-a')).toBeNull();
    expect(await store.start('k1', 'tenant-a', 60)).toBe(true);

    // Completed response is never deleted by release
    const entry = { version: 1, requestFingerprint: 'fp', statusCode: 201, body: { id: 's1' } };
    await store.set('k1', 'tenant-a', entry, 60);
    await store.release('k1', 'tenant-a');
    expect(await store.get('k1', 'tenant-a')).toEqual(entry);
  });

  it('fails open on Redis release errors and logs only keyLength', async () => {
    const fakeRedis = new FakeRedisClient();
    const onStateChange = vi.fn();
    const mockLogger = {
      warn: vi.fn(),
      info: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as ConstructorParameters<typeof RedisIdempotencyStore>[1] extends { logger?: infer L } ? L : never;

    const store = new RedisIdempotencyStore(fakeRedis, { onStateChange, logger: mockLogger });
    const secretKey = 'super-secret-idempotency-key';
    expect(await store.start(secretKey, 'tenant-a', 60)).toBe(true);

    fakeRedis.throwOnNext('delIfValue', 'redis down');
    await expect(store.release(secretKey, 'tenant-a')).resolves.toBeUndefined();

    expect(onStateChange).toHaveBeenLastCalledWith(false);
    expect(mockLogger!.warn).toHaveBeenCalledWith(
      expect.stringContaining('Redis release failed'),
      undefined,
      expect.objectContaining({
        operation: 'release',
        keyLength: secretKey.length,
        error: 'redis down',
      }),
    );
    const logged = JSON.stringify(vi.mocked(mockLogger!.warn).mock.calls);
    expect(logged).not.toContain(secretKey);
  });
});
