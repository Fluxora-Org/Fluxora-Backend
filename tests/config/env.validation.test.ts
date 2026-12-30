import { afterEach, describe, expect, it, vi } from 'vitest';

const originalEnv = process.env;

const MAINNET_CONTRACT = 'CBXYBENCWPCNLZXXBAMSUO2MLVXH7EFBWLB5JZPWA4MCSOSLLRWX5OUA';
const MAINNET_TOKEN = 'CCKKLNWH3DU7UCY4FU7E6YDRQKJ2JNOG27UPSCQ3FQ6U4X3QQGJKHTZ5';

function validEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://localhost/fluxora_test',
    JWT_SECRET: 'a-very-long-secret-key-for-testing-only-12345',
    INDEXER_WORKER_TOKEN: 'indexer-worker-token-for-testing-only-12345',
    STELLAR_CONTRACT_ADDRESS: 'CASTMR2YNF5IXHFNX3H6B4ICCMSDKRSXNB4YVG5MXXHN74ABCIRTISIC',
    STELLAR_TOKEN_ADDRESS: 'CBFFW3D5R2P3BQOS4P2AKFRHHBEVU234RWPK7QGR4LZQIFJGG5EFTAK6',
    ...overrides,
  };
}

function validProdEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgresql://db.internal/fluxora',
    JWT_SECRET: 'prod-secret-key-that-is-at-least-32-chars-long',
    INDEXER_WORKER_TOKEN: 'prod-indexer-token-at-least-thirty-two-chars',
    STELLAR_NETWORK: 'mainnet',
    STELLAR_CONTRACT_ADDRESS: MAINNET_CONTRACT,
    STELLAR_TOKEN_ADDRESS: MAINNET_TOKEN,
    PGCRYPTO_KEY: 'prod-pgcrypto-key-min-thirty-two-chars',
    CORS_ALLOWED_ORIGINS: 'https://app.fluxora.example.com',
    ...overrides,
  };
}

async function importEnvWith(env: NodeJS.ProcessEnv) {
  vi.resetModules();
  process.env = env;
  return import('../../src/config/env.js');
}

describe('EnvSchema startup validation', () => {
  afterEach(() => {
    process.env = originalEnv;
    vi.resetModules();
  });

  it('loads when all required vars are present', async () => {
    const { loadConfig } = await importEnvWith(validEnv());

    const config = loadConfig();

    expect(config.databaseUrl).toBe('postgresql://localhost/fluxora_test');
    expect(config.jwtSecret).toBe('a-very-long-secret-key-for-testing-only-12345');
    expect(config.indexerWorkerToken).toBe('indexer-worker-token-for-testing-only-12345');
  });

  it('throws EnvironmentError at module load when a required var is missing', async () => {
    const env = validEnv();
    delete env.DATABASE_URL;

    await expect(importEnvWith(env)).rejects.toMatchObject({
      name: 'EnvironmentError',
      issues: expect.arrayContaining(['DATABASE_URL: required']),
    });
  });

  it('rejects invalid integer values with a descriptive variable name', async () => {
    await expect(importEnvWith(validEnv({ PORT: 'not-an-integer' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining('PORT'),
    });
  });

  it('rejects an invalid RPC timeout during startup', async () => {
    await expect(importEnvWith(validEnv({ RPC_TIMEOUT_MS: 'not-a-timeout' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining('RPC_TIMEOUT_MS'),
    });
  });

  it('rejects malformed RPC operation deadlines during startup', async () => {
    await expect(importEnvWith(validEnv({ STELLAR_RPC_OPERATION_DEADLINES: '{not-json' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining('STELLAR_RPC_OPERATION_DEADLINES'),
    });
  });

  it('uses defaults when optional vars are absent', async () => {
    const { loadConfig } = await importEnvWith(validEnv());

    const config = loadConfig();

    expect(config.port).toBe(3000);
    expect(config.redisEnabled).toBe(true);
    expect(config.maxRequestSizeBytes).toBe(1024 * 1024);
    expect(config.webhookPollIntervalMs).toBe(10000);
    expect(config.redisQueueWarningThreshold).toBe(500);
    expect(config.redisQueueWarningRateLimitMs).toBe(30_000);
    expect(config.redisSaturationPollIntervalMs).toBe(10_000);
    // Tracing knobs must resolve to stable defaults so deploys that omit them
    // get deterministic config (not undefined).
    expect(config.tracingEnabled).toBe(false);
    expect(config.tracingSampleRate).toBe(1);
    expect(config.tracingSamplingStrategy).toBe('head');
    expect(config.tracingTailKeepErrors).toBe(true);
    expect(config.tracingOtelEnabled).toBe(false);
    expect(config.tracingLogEvents).toBe(false);
    expect(config.poolMode).toBe('session');
    expect(config.databaseSsl).toBe(false);
  });

  it('rejects an invalid POOL_MODE', async () => {
    await expect(importEnvWith(validEnv({ POOL_MODE: 'bogus' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining('POOL_MODE'),
    });
  });

  it('parses DATABASE_SSL=no-verify into the ssl option', async () => {
    const { loadConfig } = await importEnvWith(validEnv({ DATABASE_SSL: 'no-verify' }));
    expect(loadConfig().databaseSsl).toEqual({ rejectUnauthorized: false });
  });

  it('defaults SHUTDOWN_TIMEOUT_MS to 30000 when unset', async () => {
    const { loadConfig } = await importEnvWith(validEnv());

    const config = loadConfig();

    expect(config.shutdownTimeoutMs).toBe(30_000);
  });

  it('honours an explicit SHUTDOWN_TIMEOUT_MS', async () => {
    const { loadConfig } = await importEnvWith(validEnv({ SHUTDOWN_TIMEOUT_MS: '45000' }));

    const config = loadConfig();

    expect(config.shutdownTimeoutMs).toBe(45_000);
  });

  it('accepts the SHUTDOWN_TIMEOUT_MS boundary values', async () => {
    const low = await importEnvWith(validEnv({ SHUTDOWN_TIMEOUT_MS: '1000' }));
    expect(low.loadConfig().shutdownTimeoutMs).toBe(1_000);

    const high = await importEnvWith(validEnv({ SHUTDOWN_TIMEOUT_MS: '300000' }));
    expect(high.loadConfig().shutdownTimeoutMs).toBe(300_000);
  });

  it('rejects SHUTDOWN_TIMEOUT_MS values outside 1000-300000', async () => {
    await expect(importEnvWith(validEnv({ SHUTDOWN_TIMEOUT_MS: '999' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining('SHUTDOWN_TIMEOUT_MS'),
    });

    await expect(importEnvWith(validEnv({ SHUTDOWN_TIMEOUT_MS: '300001' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining('SHUTDOWN_TIMEOUT_MS'),
    });
  });

  it('rejects a non-numeric SHUTDOWN_TIMEOUT_MS', async () => {
    await expect(importEnvWith(validEnv({ SHUTDOWN_TIMEOUT_MS: '30s' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining('SHUTDOWN_TIMEOUT_MS'),
    });
  });

  it('loads valid Redis saturation settings', async () => {
    const { loadConfig } = await importEnvWith(
      validEnv({
        REDIS_QUEUE_WARNING_THRESHOLD: '750',
        REDIS_QUEUE_WARNING_RATE_LIMIT_MS: '45000',
        REDIS_SATURATION_POLL_INTERVAL_MS: '15000',
      }),
    );

    const config = loadConfig();

    expect(config.redisQueueWarningThreshold).toBe(750);
    expect(config.redisQueueWarningRateLimitMs).toBe(45_000);
    expect(config.redisSaturationPollIntervalMs).toBe(15_000);
  });

  it.each([
    ['REDIS_QUEUE_WARNING_THRESHOLD', '5OO'],
    ['REDIS_QUEUE_WARNING_RATE_LIMIT_MS', '0'],
    ['REDIS_SATURATION_POLL_INTERVAL_MS', '-1'],
  ])('rejects invalid %s during startup', async (name, value) => {
    await expect(importEnvWith(validEnv({ [name]: value }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining(name),
    });
  });

  it('does not include secret values in validation messages', async () => {
    const secretValue = 'short-secret';

    await expect(importEnvWith(validEnv({ JWT_SECRET: secretValue }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      message: expect.stringContaining('JWT_SECRET'),
    });

    try {
      await importEnvWith(validEnv({ JWT_SECRET: secretValue }));
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).not.toContain(secretValue);
    }
  });

  it('throws EnvironmentError when API_KEYS is set but API_KEY_PEPPER is missing', async () => {
    const env = validEnv({ API_KEYS: 'key1,key2' });
    delete env.API_KEY_PEPPER;

    await expect(importEnvWith(env)).rejects.toMatchObject({
      name: 'EnvironmentError',
      issues: expect.arrayContaining([expect.stringContaining('API_KEY_PEPPER: API_KEY_PEPPER is required when API_KEYS is configured')]),
    });
  });

  it('loads successfully when both API_KEYS and API_KEY_PEPPER are provided', async () => {
    const env = validEnv({ 
      API_KEYS: 'key1,key2',
      API_KEY_PEPPER: 'a-very-long-pepper-key-for-testing-only-123'
    });

    const { loadConfig } = await importEnvWith(env);
    expect(() => loadConfig()).not.toThrow();
  });
});

describe('production env validation', () => {
  afterEach(() => {
    process.env = originalEnv;
    vi.resetModules();
  });

  it('passes for a fully valid production env', async () => {
    const { loadConfig } = await importEnvWith(validProdEnv());

    const config = loadConfig();
    expect(config.nodeEnv).toBe('production');
    expect(config.stellarNetwork).toBe('mainnet');
    expect(config.logLevel).toBe('info');
  });

  it('fails when LOG_LEVEL is debug in production', async () => {
    await expect(importEnvWith(validProdEnv({ LOG_LEVEL: 'debug' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      issues: expect.arrayContaining(['LOG_LEVEL: LOG_LEVEL must not be "debug" in production']),
    });
  });

  it('fails when CORS_ALLOWED_ORIGINS is a wildcard in production', async () => {
    await expect(importEnvWith(validProdEnv({ CORS_ALLOWED_ORIGINS: '*' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      issues: expect.arrayContaining(['CORS_ALLOWED_ORIGINS: CORS_ALLOWED_ORIGINS must not contain a wildcard "*" origin in production']),
    });
  });

  it('fails when CORS_ALLOWED_ORIGINS contains a wildcard alongside other origins in production', async () => {
    await expect(
      importEnvWith(validProdEnv({ CORS_ALLOWED_ORIGINS: 'https://app.example.com,*,https://admin.example.com' })),
    ).rejects.toMatchObject({
      name: 'EnvironmentError',
      issues: expect.arrayContaining(['CORS_ALLOWED_ORIGINS: CORS_ALLOWED_ORIGINS must not contain a wildcard "*" origin in production']),
    });
  });

  it('passes when CORS_ALLOWED_ORIGINS is explicit origins in production', async () => {
    const { loadConfig } = await importEnvWith(
      validProdEnv({ CORS_ALLOWED_ORIGINS: 'https://app.fluxora.example.com,https://admin.fluxora.example.com' }),
    );
    expect(() => loadConfig()).not.toThrow();
  });

  it('passes when CORS_ALLOWED_ORIGINS is unset in production', async () => {
    const env = validProdEnv();
    delete env.CORS_ALLOWED_ORIGINS;

    const { loadConfig } = await importEnvWith(env);
    expect(() => loadConfig()).not.toThrow();
  });

  it('fails when PGCRYPTO_KEY is missing in production', async () => {
    const env = validProdEnv();
    delete env.PGCRYPTO_KEY;

    await expect(importEnvWith(env)).rejects.toMatchObject({
      name: 'EnvironmentError',
      issues: expect.arrayContaining(['PGCRYPTO_KEY: PGCRYPTO_KEY is required in production (minimum 32 characters)']),
    });
  });

  it('fails when PGCRYPTO_KEY is too short in production', async () => {
    await expect(importEnvWith(validProdEnv({ PGCRYPTO_KEY: 'too-short' }))).rejects.toMatchObject({
      name: 'EnvironmentError',
      issues: expect.arrayContaining(['PGCRYPTO_KEY: PGCRYPTO_KEY is required in production (minimum 32 characters)']),
    });
  });

  it('fails when multiple production invariants are violated', async () => {
    await expect(
      importEnvWith(
        validProdEnv({
          LOG_LEVEL: 'debug',
          CORS_ALLOWED_ORIGINS: '*',
        }),
      ),
    ).rejects.toMatchObject({
      name: 'EnvironmentError',
    });

    try {
      await importEnvWith(
        validProdEnv({
          LOG_LEVEL: 'debug',
          CORS_ALLOWED_ORIGINS: '*',
        }),
      );
    } catch (error) {
      const e = error as Error;
      expect(e.message).toContain('LOG_LEVEL');
      expect(e.message).toContain('CORS_ALLOWED_ORIGINS');
    }
  });
});
