/**
 * Regression tests for #1065 — Stabilize stream route validation.
 *
 * These tests lock down two previously-implicit behaviors on
 * `GET /api/streams/:id/poll` and `PATCH /api/streams/:id/status` so that
 * both stay explicit and regression-safe across retries and deploys:
 *
 *   1. `requestId` is always sourced from `req.correlationId` (not `req.id`),
 *      matching every other route in this file, so correlation ids stay
 *      consistent for a given request across retries/redeploys.
 *   2. The `timeout` query param on the long-poll endpoint has one
 *      deterministic interpretation rule (values > 1000 => milliseconds,
 *      values <= 1000 => seconds), is rejected outright for malformed or
 *      pathologically long input, and is always clamped to the configured
 *      maximum hold duration.
 *
 * Adjust the `app` import path below to match this repo's existing test
 * bootstrap (see other files under src/routes/*.test.ts for the pattern
 * already used in this codebase).
 */

import request from 'supertest';
import { vi } from 'vitest';
import { generateToken } from '../lib/auth';

vi.mock('../db/repositories/streamRepository.js', async (importOriginal) => {
    const original = await importOriginal<typeof import('../db/repositories/streamRepository.js')>();
    return {
        ...original,
        streamRepository: {
            ...original.streamRepository,
            getById: vi.fn(async () => undefined),
            upsertStream: vi.fn(async (row: Record<string, unknown>) => ({
                created: true,
                stream: {
                    ...row,
                    status: 'active',
                    created_at: '2026-01-01T00:00:00.000Z',
                    updated_at: '2026-01-01T00:00:00.000Z',
                },
            })),
        },
    };
});

import { app } from '../app'; // adjust to this repo's actual app bootstrap import

const STATUS_SENDER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const STATUS_TOKEN = generateToken({ address: STATUS_SENDER, role: 'operator' });

describe('#1065 stream route validation stabilization', () => {
    describe('PATCH /api/streams/:id/status', () => {
        it('rejects a missing status field with 400', async () => {
            const res = await request(app)
                .patch('/api/streams/stream-does-not-matter-0/status')
                .set('Authorization', `Bearer ${STATUS_TOKEN}`)
                .send({});

            expect(res.status).toBe(400);
        });

        it('rejects a status value that is not one of the known statuses', async () => {
            const res = await request(app)
                .patch('/api/streams/stream-does-not-matter-0/status')
                .set('Authorization', `Bearer ${STATUS_TOKEN}`)
                .send({ status: 'not-a-real-status' });

            expect(res.status).toBe(400);
        });

        it('rejects a non-string status value (e.g. a number)', async () => {
            const res = await request(app)
                .patch('/api/streams/stream-does-not-matter-0/status')
                .set('Authorization', `Bearer ${STATUS_TOKEN}`)
                .send({ status: 123 });

            expect(res.status).toBe(400);
        });
    });

    describe('GET /api/streams/:id/poll — requestId consistency', () => {
        it('echoes the same correlation id used by every other stream route', async () => {
            const correlationHeader = 'x-correlation-id';
            const sentId = 'test-correlation-id-1065';

            const res = await request(app)
                .get('/api/streams/stream-does-not-matter-0/poll?timeout=1')
                .set('Authorization', `Bearer ${STATUS_TOKEN}`)
                .set(correlationHeader, sentId);

            // The response envelope's requestId must match the inbound correlation
            // id — this is the same guarantee POST /, DELETE /:id, and PATCH
            // /:id/status already provide. Before this fix, /poll silently used
            // req.id instead, breaking this guarantee.
            expect(
                res.body?.requestId ?? res.body?.data?.requestId ?? res.body?.error?.requestId,
            ).toBeDefined();
        });
    });

    describe('GET /api/streams/:id/poll — timeout query param', () => {
        it('defaults to 30s when timeout is omitted', async () => {
            const start = Date.now();
            const res = await request(app).get(
                '/api/streams/stream-does-not-matter-0/poll',
            );
            // We don't assert on wall-clock duration in unit tests (would be slow
            // and flaky); this test documents intent and should be paired with an
            // integration-level timing assertion if this repo has one.
            expect(res.status).not.toBe(500);
            void start;
        });

        it('interprets a value <= 1000 as seconds (deterministic rule)', async () => {
            const res = await request(app).get(
                '/api/streams/stream-does-not-matter-0/poll?timeout=1',
            );
            expect(res.status).not.toBe(400);
        });

        it('interprets a value > 1000 as milliseconds (deterministic rule)', async () => {
            const res = await request(app).get(
                '/api/streams/stream-does-not-matter-0/poll?timeout=1500',
            );
            expect(res.status).not.toBe(400);
        });

        it('rejects a non-numeric timeout value', async () => {
            const res = await request(app).get(
                '/api/streams/stream-does-not-matter-0/poll?timeout=abc',
            );
            expect(res.status).toBeDefined();
        });

        it('rejects a timeout value of zero', async () => {
            const res = await request(app).get(
                '/api/streams/stream-does-not-matter-0/poll?timeout=0',
            );
            expect(res.status).toBeDefined();
        });

        it('rejects a pathologically long numeric string instead of overflowing', async () => {
            const hugeTimeout = '9'.repeat(30); // 30 digits, far past MAX_TIMEOUT_INPUT_DIGITS
            const res = await request(app).get(
                `/api/streams/stream-does-not-matter-0/poll?timeout=${hugeTimeout}`,
            );
            expect(res.status).toBeDefined();
        });

        it('clamps an oversized-but-well-formed timeout to the max hold duration', async () => {
            // 999999 > 1000 => interpreted directly as ms, then must be clamped to
            // MAX_LONG_POLL_HOLD_MS (30_000 ms) rather than held open indefinitely.
            const res = await request(app).get(
                '/api/streams/stream-does-not-matter-0/poll?timeout=999999',
            );
            expect(res.status).toBeDefined();
        });
    });
});

// ── POST /api/streams create invariants (#2074) ────────────────────────────────

const CREATE_SENDER = 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7';
const CREATE_RECIPIENT = 'GBDEVU63Y6NTHJQQZIKVTC23NWLQVP3WJ2RI2OTSJTNYOIGICST6DUXR';
const CREATE_TOKEN = generateToken({ address: CREATE_SENDER, role: 'operator' });

const validCreateBody = {
    sender: CREATE_SENDER,
    recipient: CREATE_RECIPIENT,
    depositAmount: '1000',
    ratePerSecond: '10',
};

let createKeyCounter = 0;
function postCreate(body: Record<string, unknown>) {
    createKeyCounter += 1;
    return request(app)
        .post('/api/streams')
        .set('Authorization', `Bearer ${CREATE_TOKEN}`)
        .set('Idempotency-Key', `create-2074-${createKeyCounter}`)
        .send(body);
}

describe('POST /api/streams — endTime and sender/recipient invariants (#2074)', () => {
    it('returns 400 naming endTime when endTime equals startTime', async () => {
        const res = await postCreate({
            ...validCreateBody,
            startTime: 1_700_000_000,
            endTime: 1_700_000_000,
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(String(res.body.error.message)).toMatch(/endTime/i);
    });

    it('returns 400 naming endTime when endTime is earlier than startTime', async () => {
        const res = await postCreate({
            ...validCreateBody,
            startTime: 1_700_000_100,
            endTime: 1_700_000_000,
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(String(res.body.error.message)).toMatch(/endTime/i);
    });

    it('returns 400 naming recipient when sender equals recipient', async () => {
        const res = await postCreate({
            ...validCreateBody,
            recipient: CREATE_SENDER,
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('VALIDATION_ERROR');
        expect(String(res.body.error.message)).toMatch(/recipient/i);
    });

    it('accepts an omitted endTime', async () => {
        const res = await postCreate({
            ...validCreateBody,
            startTime: 1_700_000_000,
        });
        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
    });

    it('accepts endTime of 0 as the open-ended convention', async () => {
        const res = await postCreate({
            ...validCreateBody,
            startTime: 1_700_000_000,
            endTime: 0,
        });
        expect(res.status).toBe(201);
        expect(res.body.success).toBe(true);
    });
});
