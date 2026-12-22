import express, { type Request, type Response, type NextFunction } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiErrorCode, errorHandler, forbidden, unauthorized } from '../../middleware/errorHandler.js';
import { getIdempotencyStore, resetStreamIdempotencyStore } from './state.js';
import { registerWriteRoutes } from './write.js';

const SENDER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const OTHER_USER = 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN7';
const OPERATOR = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';
const RECIPIENT = 'GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR';

const mockGetById = vi.fn();
const mockUpdateStream = vi.fn();
const mockRecordAuditEvent = vi.fn();

vi.mock('../../services/stellar-rpc.js', () => ({
  RpcFallbackExhaustedError: class extends Error {},
}));

vi.mock('../../db/repositories/streamRepository.js', () => ({
  streamRepository: {
    getById: (...args: unknown[]) => mockGetById(...args),
    updateStream: (...args: unknown[]) => mockUpdateStream(...args),
  },
  StatusConflictError: class StatusConflictError extends Error {
    name = 'StatusConflictError';
  },
}));

vi.mock('../../lib/auditLog.js', () => ({
  recordAuditEvent: (...args: unknown[]) => mockRecordAuditEvent(...args),
}));

vi.mock('./guards.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./guards.js')>()),
  parseCreateStreamBody: (body: unknown) => body,
}));

const authState: {
  authenticated: boolean;
  user?: { address: string; role: string };
  scopes: string[];
  keyId?: string;
} = {
  authenticated: true,
  user: { address: SENDER, role: 'user' },
  scopes: ['streams:write'],
};

vi.mock('../../middleware/auth.js', () => ({
  authenticate: (req: Request, _res: Response, next: NextFunction) => {
    if (authState.authenticated && authState.user) {
      req.user = authState.user as Request['user'];
      req.callerAddress = authState.user.role === 'operator' ? undefined : authState.user.address;
    }
    next();
  },
  requireAuth: (req: Request, _res: Response, next: NextFunction) => {
    if (!authState.authenticated) {
      return next(unauthorized('Authentication required'));
    }
    next();
  },
  authenticateApiKey: (req: Request, _res: Response, next: NextFunction) => {
    if (authState.keyId) {
      req.keyId = authState.keyId;
    }
    next();
  },
  requireScope: (scope: string) => (_req: Request, _res: Response, next: NextFunction) => {
    if (!authState.scopes.includes(scope)) {
      return next(forbidden(`Missing required scope: ${scope}`));
    }
    next();
  },
}));

function makeRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 'stream-1',
    sender_address: SENDER,
    recipient_address: RECIPIENT,
    amount: '1000',
    streamed_amount: '0',
    remaining_amount: '1000',
    rate_per_second: '10',
    start_time: 1700000000,
    end_time: 0,
    status: 'active',
    contract_id: 'api-created',
    transaction_hash: 'a'.repeat(64),
    event_index: 0,
    created_at: '2024-01-01T00:00:00.000Z',
    updated_at: '2024-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function buildApp() {
  const app = express();
  const router = express.Router();
  registerWriteRoutes(router);
  app.use(express.json(), router, errorHandler);
  return app;
}

beforeEach(() => {
  vi.clearAllMocks();
  authState.authenticated = true;
  authState.user = { address: SENDER, role: 'user' };
  authState.scopes = ['streams:write'];
  authState.keyId = undefined;
});

afterEach(resetStreamIdempotencyStore);

it('returns 409 CONFLICT and the retry hint for an in-flight stream request', async () => {
  const key = 'in-flight-stream';
  expect(await getIdempotencyStore().start(key, SENDER, 60)).toBe(true);

  const app = buildApp();

  const response = await request(app)
    .post('/')
    .set('Idempotency-Key', key)
    .send({ sender: SENDER, recipient: RECIPIENT, depositAmount: '1000', ratePerSecond: '10' })
    .expect(409);

  expect(response.body.error).toMatchObject({
    code: ApiErrorCode.CONFLICT,
    message: 'An identical request is already being processed',
    details: { hint: 'Retry after the in-flight request completes' },
  });
});

describe('PATCH /:id/status auth, scope, ownership, and audit', () => {
  it('returns 401 for an anonymous caller and leaves the stream unchanged', async () => {
    authState.authenticated = false;
    authState.user = undefined;

    const app = buildApp();
    const res = await request(app)
      .patch('/stream-1/status')
      .send({ status: 'paused' })
      .expect(401);

    expect(res.body.error.code).toBe(ApiErrorCode.UNAUTHORIZED);
    expect(mockGetById).not.toHaveBeenCalled();
    expect(mockUpdateStream).not.toHaveBeenCalled();
  });

  it('returns 403 when the caller lacks the streams:write scope', async () => {
    authState.scopes = ['streams:read'];

    const app = buildApp();
    const res = await request(app)
      .patch('/stream-1/status')
      .send({ status: 'paused' })
      .expect(403);

    expect(res.body.error.code).toBe(ApiErrorCode.FORBIDDEN);
    expect(mockGetById).not.toHaveBeenCalled();
    expect(mockUpdateStream).not.toHaveBeenCalled();
  });

  it('returns 404 for a non-owner scoped caller and does not update the stream', async () => {
    authState.user = { address: OTHER_USER, role: 'user' };
    mockGetById.mockResolvedValue(makeRecord({ sender_address: SENDER }));

    const app = buildApp();
    const res = await request(app)
      .patch('/stream-1/status')
      .send({ status: 'paused' })
      .expect(404);

    expect(res.body.error.code).toBe(ApiErrorCode.NOT_FOUND);
    expect(mockUpdateStream).not.toHaveBeenCalled();
    expect(mockRecordAuditEvent).not.toHaveBeenCalled();
  });

  it('returns 200 for the stream owner and records the actor in the audit entry', async () => {
    authState.user = { address: SENDER, role: 'user' };
    mockGetById.mockResolvedValue(makeRecord({ status: 'active' }));
    mockUpdateStream.mockResolvedValue(makeRecord({ status: 'paused' }));

    const app = buildApp();
    const res = await request(app)
      .patch('/stream-1/status')
      .send({ status: 'paused' })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('paused');
    expect(mockUpdateStream).toHaveBeenCalledWith('stream-1', { status: 'paused' }, '');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      'STREAM_STATUS_UPDATED',
      'stream',
      'stream-1',
      '',
      expect.objectContaining({ from: 'active', to: 'paused', actor: SENDER }),
    );
  });

  it('returns 200 for an operator and records the actor in the audit entry', async () => {
    authState.user = { address: OPERATOR, role: 'operator' };
    mockGetById.mockResolvedValue(makeRecord({ sender_address: SENDER, status: 'active' }));
    mockUpdateStream.mockResolvedValue(makeRecord({ sender_address: SENDER, status: 'paused' }));

    const app = buildApp();
    const res = await request(app)
      .patch('/stream-1/status')
      .send({ status: 'paused' })
      .expect(200);

    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('paused');
    expect(mockRecordAuditEvent).toHaveBeenCalledWith(
      'STREAM_STATUS_UPDATED',
      'stream',
      'stream-1',
      '',
      expect.objectContaining({ from: 'active', to: 'paused', actor: OPERATOR }),
    );
  });
});
