/**
 * OpenAPI 3.1 spec builder for Fluxora Backend.
 * Generates the spec from zod schemas using @asteasolutions/zod-to-openapi.
 * @module openapi/spec
 */
import { z } from 'zod';
import {
  OpenAPIRegistry,
  OpenApiGeneratorV31,
  extendZodWithOpenApi,
} from '@asteasolutions/zod-to-openapi';
import { ApiKeyCreatedSchema as _ApiKeyCreatedBase } from '../lib/apiKey.js';
import { Permission } from '../middleware/permissions.js';
import { API_STREAM_STATUSES } from '../streams/status.js';
import { FLUXORA_JSONLD_CONTEXT } from '../serialization/jsonld.js';
import {
  ContractEventSchema as SharedContractEventSchema,
  ReplayProgressSchema as SharedReplayProgressSchema,
  ReplayCursorSchema as SharedReplayCursorSchema,
  ReplayRequestSchema as SharedReplayRequestSchema,
} from '../types/index.js';
import {
  DEFAULT_PAGE_LIMIT,
  MAX_PAGE_LIMIT,
  MIN_PAGE_LIMIT,
  MAX_CURSOR_LENGTH,
} from '../validation/paginationSchema.js';
import { STELLAR_ACCOUNT_PUBLIC_KEY_REGEX } from '../validation/stellarAddress.js';
import { PrivacyConsentSchema, RevokeRequestSchema } from '../validation/schemas.js';

extendZodWithOpenApi(z);

/**
 * OpenAPI-annotated version of ApiKeyCreatedSchema.
 * ⚠️  SECURITY: `key` is the plaintext API key shown **exactly once**.
 */
const ApiKeyCreatedSchema = _ApiKeyCreatedBase.extend({
  id: z
    .string()
    .openapi({ example: 'ck1abc123', description: 'Stable opaque key identifier (cuid2)' }),
  name: z
    .string()
    .openapi({
      example: 'my-service',
      description: 'Human-readable label supplied at creation time',
    }),
  key: z.string().openapi({
    example: 'flx_a1b2c3d4...',
    description:
      '⚠️ Sensitive – plaintext API key. Returned only at creation/rotation. Store immediately; it will never be shown again.',
  }),
  prefix: z
    .string()
    .openapi({
      example: 'flx_a1b2',
      description: 'First 8 characters of the key for display/lookup',
    }),
  createdAt: z
    .string()
    .openapi({ example: '2026-06-23T14:00:00.000Z', description: 'ISO-8601 creation timestamp' }),
});

export const registry = new OpenAPIRegistry();

// ── Shared schemas ────────────────────────────────────────────────────────────

export const SharedContractEventOpenApiSchema = registry.register(
  'ContractEvent',
  SharedContractEventSchema.openapi({
    description: 'Contract event structure derived from shared type',
  })
);

export const ReplayProgressOpenApiSchema = registry.register(
  'ReplayProgress',
  SharedReplayProgressSchema.openapi({
    description: 'Replay progress tracking snapshot derived from shared type',
  })
);

export const ReplayCursorOpenApiSchema = registry.register(
  'ReplayCursor',
  SharedReplayCursorSchema.openapi({
    description: 'Durable DB-backed replay cursor derived from shared type',
  })
);

export const ReplayRequestOpenApiSchema = registry.register(
  'ReplayRequest',
  SharedReplayRequestSchema.openapi({
    description: 'Replay request parameters derived from shared type',
  })
);

const DecimalString = registry.register(
  'DecimalString',
  z.string().openapi({ example: '1000000.0000000', description: 'Decimal string amount' })
);

const StellarAddress = registry.register(
  'StellarAddress',
  z
    .string()
    .openapi({
      example: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      description: 'Stellar public key (G…)',
    })
);

const StreamStatus = registry.register(
  'StreamStatus',
  z.enum(API_STREAM_STATUSES).openapi({ example: 'active' })
);

const StreamObject = registry.register(
  'Stream',
  z
    .object({
      id: z.string().openapi({ example: 'stream-abc123' }),
      sender: StellarAddress,
      recipient: StellarAddress,
      depositAmount: DecimalString,
      streamedAmount: DecimalString,
      remainingAmount: DecimalString,
      ratePerSecond: DecimalString,
      startTime: z.number().int().openapi({ example: 1700000000 }),
      endTime: z.number().int().openapi({ example: 0 }),
      status: StreamStatus,
      contractId: z.string().openapi({ example: 'api-created' }),
      transactionHash: z.string().openapi({ example: '0a1b2c3d4e...' }),
      eventIndex: z.number().int().openapi({ example: 0 }),
      createdAt: z.string().openapi({ example: '2026-01-01T00:00:00.000Z' }),
      updatedAt: z.string().openapi({ example: '2026-01-01T00:00:00.000Z' }),
    })
    .openapi({ description: 'A treasury stream record' })
);

const ResponseMeta = registry.register(
  'ResponseMeta',
  z.object({
    timestamp: z.string().openapi({ example: '2026-01-01T00:00:00.000Z' }),
    requestId: z.string().optional().openapi({ example: 'req_abc123' }),
    idempotencyReplayed: z.boolean().optional(),
  })
);

const ErrorEnvelope = registry.register(
  'ErrorEnvelope',
  z.object({
    success: z.literal(false),
    error: z.object({
      code: z.string().openapi({ example: 'VALIDATION_ERROR' }),
      message: z.string().openapi({ example: 'Validation failed' }),
      details: z.unknown().optional(),
      requestId: z.string().optional(),
    }),
  })
);

const WebSocketSubscriptionFilter = registry.register(
  'WebSocketSubscriptionFilter',
  z
    .object({
      stream_id: z.string().optional().openapi({
        description:
          'Optional ID of the stream to subscribe/unsubscribe to. Must be a non-empty string up to 256 characters.',
        example: 'placeholder-stream-id',
      }),
      streamId: z.string().optional().openapi({
        description:
          'Alias for stream_id (camelCase). Must be a non-empty string up to 256 characters.',
        example: 'placeholder-stream-id',
      }),
      recipient_address: StellarAddress.optional().openapi({
        description:
          'Optional Stellar public key to filter recipient streams. Must be a valid Stellar StrKey (Ed25519 public key starting with G).',
        example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
      }),
      recipientAddress: StellarAddress.optional().openapi({
        description:
          'Alias for recipient_address (camelCase). Must be a valid Stellar StrKey (Ed25519 public key starting with G).',
        example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
      }),
    })
    .openapi({
      description:
        'Filter parameters for stream subscriptions. Only stream_id/streamId OR recipient_address/recipientAddress can be specified. Specifying both or providing an invalid public key checksum will result in subscription rejection.',
    })
);

registry.register(
  'WebSocketSubscribeMessage',
  z
    .object({
      type: z.literal('subscribe').openapi({ description: 'The message type' }),
      stream_id: z
        .string()
        .optional()
        .openapi({ description: 'Optional stream_id filter specified at root level' }),
      streamId: z
        .string()
        .optional()
        .openapi({ description: 'Optional streamId alias specified at root level' }),
      recipient_address: StellarAddress.optional().openapi({
        description: 'Optional recipient_address filter specified at root level',
      }),
      recipientAddress: StellarAddress.optional().openapi({
        description: 'Optional recipientAddress alias specified at root level',
      }),
      filter: z
        .lazy(() => WebSocketSubscriptionFilter)
        .optional()
        .openapi({ description: 'Optional nested filter object' }),
    })
    .openapi({
      description:
        'WebSocket message to subscribe to stream updates. Requires stream_id, recipient_address, or an explicit empty filter `{}` (specified at the root level or inside the nested `filter` object). Mutually exclusive constraint: do not specify both stream_id and recipient_address.',
      example: {
        type: 'subscribe',
        filter: {
          stream_id: 'placeholder-stream-id',
        },
      },
    })
);

registry.register(
  'WebSocketUnsubscribeMessage',
  z
    .object({
      type: z.literal('unsubscribe').openapi({ description: 'The message type' }),
      stream_id: z
        .string()
        .optional()
        .openapi({ description: 'Optional stream_id filter specified at root level' }),
      streamId: z
        .string()
        .optional()
        .openapi({ description: 'Optional streamId alias specified at root level' }),
      recipient_address: StellarAddress.optional().openapi({
        description: 'Optional recipient_address filter specified at root level',
      }),
      recipientAddress: StellarAddress.optional().openapi({
        description: 'Optional recipientAddress alias specified at root level',
      }),
      filter: z
        .lazy(() => WebSocketSubscriptionFilter)
        .optional()
        .openapi({ description: 'Optional nested filter object' }),
    })
    .openapi({
      description: 'WebSocket message to unsubscribe from stream updates.',
      example: {
        type: 'unsubscribe',
        filter: {
          recipient_address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7',
        },
      },
    })
);

// ── Security schemes ──────────────────────────────────────────────────────────

registry.registerComponent('securitySchemes', 'bearerAuth', {
  type: 'http',
  scheme: 'bearer',
  bearerFormat: 'JWT',
  description: 'JWT issued by POST /api/auth/session',
});

registry.registerComponent('securitySchemes', 'indexerWorkerToken', {
  type: 'apiKey',
  in: 'header',
  name: 'x-indexer-worker-token',
  description: 'Static shared secret for internal indexer worker endpoints',
});

/**
 * API-key scheme for the stream read surface.
 *
 * `authenticateApiKey` resolves the key from the `X-API-Key` header and attaches
 * its scopes; `requireScope('streams:read')` then authorizes the request. A
 * missing or invalid key yields `401`, and a key without the scope yields `403`.
 */
registry.registerComponent('securitySchemes', 'apiKeyAuth', {
  type: 'apiKey',
  in: 'header',
  name: 'X-API-Key',
  description:
    'API key issued by the admin API. Stream read operations require the `streams:read` scope. ' +
    'A missing, unknown, or revoked key returns `401 UNAUTHORIZED`; a valid key without ' +
    '`streams:read` returns `403 FORBIDDEN`.',
});

// ── Common response headers ───────────────────────────────────────────────────

/**
 * X-Request-ID is set on every response (success, error, and body-less 204).
 * Its value is the correlation ID resolved by the correlationId middleware and
 * is identical to the `requestId` field in the JSON envelope when a body is
 * present.  Clients, proxies, and gateways can use it to tie any response back
 * to a server-side trace without parsing the body.
 */
registry.registerComponent('headers', 'XRequestId', {
  description:
    'Opaque request identifier that matches the correlation ID attached to server-side log lines. ' +
    'Present on every response including body-less 204 responses. ' +
    'When a JSON envelope is returned its value equals `meta.requestId` (success) or `error.requestId` (error).',
  schema: { type: 'string', format: 'uuid', example: '123e4567-e89b-12d3-a456-426614174000' },
  required: true,
});

/** Reusable headers object referencing the common X-Request-ID component. */
const commonResponseHeaders = {
  'X-Request-ID': { $ref: '#/components/headers/XRequestId' },
} as const;

// ── Reusable response helpers ─────────────────────────────────────────────────

function successSchema<T extends z.ZodTypeAny>(dataSchema: T) {
  return z.object({ success: z.literal(true), data: dataSchema, meta: ResponseMeta });
}

/** Wraps a successSchema in a full response object with an example. */
function successResponse<T extends z.ZodTypeAny>(
  dataSchema: T,
  example: unknown,
  description = 'Success'
) {
  return {
    description,
    headers: commonResponseHeaders,
    content: {
      'application/json': {
        schema: successSchema(dataSchema),
        example,
      },
    },
  } as const;
}

/** Builds an ErrorEnvelope response with a validated example. */
function errorResponseWithExample(description: string, code: string, message: string) {
  return {
    description,
    headers: commonResponseHeaders,
    content: {
      'application/json': {
        schema: ErrorEnvelope,
        example: {
          success: false,
          error: { code, message, requestId: 'req_abc123' },
        },
      },
    },
  } as const;
}

const errorResponses = {
  '400': errorResponseWithExample(
    'Validation error',
    'VALIDATION_ERROR',
    'Request validation failed'
  ),
  '401': errorResponseWithExample(
    'Unauthorized',
    'UNAUTHORIZED',
    'Authentication required to access this resource'
  ),
  '403': errorResponseWithExample(
    'Forbidden',
    'FORBIDDEN',
    'Insufficient permissions to access this resource'
  ),
  '404': errorResponseWithExample('Not found', 'NOT_FOUND', 'Resource not found'),
  '408': errorResponseWithExample('Request timeout', 'REQUEST_TIMEOUT', 'Request timed out'),
  '409': errorResponseWithExample('Conflict', 'CONFLICT', 'Resource conflict'),
  '422': errorResponseWithExample(
    'Unprocessable entity',
    'UNPROCESSABLE_ENTITY',
    'Request could not be processed'
  ),
  '406': errorResponseWithExample(
    'Not acceptable',
    'NOT_ACCEPTABLE',
    'Content type specified in Accept header is not supported'
  ),
  '429': errorResponseWithExample(
    'Too many requests',
    'TOO_MANY_REQUESTS',
    'Too many requests — retry after the Retry-After header'
  ),
  '500': errorResponseWithExample(
    'Internal server error',
    'INTERNAL_ERROR',
    'An unexpected error occurred'
  ),
  '503': errorResponseWithExample(
    'Service unavailable',
    'SERVICE_UNAVAILABLE',
    'Service temporarily unavailable'
  ),
} as const;

// ── GET / ─────────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/',
  summary: 'API info',
  tags: ['meta'],
  responses: {
    '200': successResponse(
      z.object({ name: z.string(), version: z.string(), docs: z.string() }),
      {
        success: true,
        data: {
          name: 'Fluxora Backend',
          version: '0.1.0',
          docs: '/docs',
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'API metadata'
    ),
  },
});

// ── Health ────────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/health',
  summary: 'Liveness probe',
  tags: ['health'],
  responses: {
    '200': {
      description: 'Service status',
      content: {
        'application/json': {
          schema: z.object({
            status: z.enum(['ok', 'degraded', 'shutting_down']),
            service: z.string(),
            network: z.string(),
            timestamp: z.string(),
          }),
          example: {
            status: 'ok',
            service: 'fluxora-backend',
            network: 'testnet',
            timestamp: '2026-01-01T00:00:00.000Z',
          },
        },
      },
    },
    '503': errorResponses['503'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/health/ready',
  summary: 'Readiness probe',
  tags: ['health'],
  responses: {
    '200': {
      description: 'All dependencies healthy or degraded',
      content: {
        'application/json': {
          schema: z.object({
            status: z.enum(['healthy', 'degraded']),
            version: z.string(),
            dependencies: z.record(z.string(), z.string()),
          }),
          example: {
            status: 'healthy',
            version: '0.1.0',
            dependencies: { database: 'healthy', redis: 'healthy' },
          },
        },
      },
    },
    '503': {
      description: 'One or more dependencies unhealthy',
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          example: {
            success: false,
            error: {
              code: 'SERVICE_UNAVAILABLE',
              message: 'One or more dependencies are unhealthy',
              requestId: 'req_abc123',
            },
          },
        },
      },
    },
  },
});

registry.registerPath({
  method: 'get',
  path: '/health/live',
  summary: 'Detailed health report',
  tags: ['health'],
  responses: {
    '200': successResponse(
      z.object({ report: z.record(z.string(), z.unknown()) }),
      {
        success: true,
        data: {
          report: {
            status: 'healthy',
            version: '0.1.0',
            uptimeSeconds: 12345,
            dependencies: { database: 'healthy', redis: 'healthy' },
          },
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Full health report'
    ),
    '500': errorResponses['500'],
  },
});

// ── Streams ───────────────────────────────────────────────────────────────────

/**
 * Cursor semantics for GET /api/streams
 * ----------------------------------------
 * ENCODING
 *   Each cursor is an opaque base64url token. Internally it encodes a
 *   version-tagged JSON object `{ v: 1, lastId: "<stream-id>" }`, where
 *   `lastId` is the `id` of the last stream returned on the previous page.
 *   Clients MUST treat cursors as black boxes — the internal structure is
 *   not part of the public API and may change without notice. Do not
 *   construct or decode cursors manually.
 *
 *   Security: cursors do NOT contain raw database row IDs or any plaintext
 *   PII. The `lastId` value is the application-level stream identifier
 *   (e.g. `stream-abc123`), which is already visible in every list response.
 *   Ownership scoping is enforced by the repository layer on every request,
 *   independent of the cursor value.
 *
 * STABILITY
 *   Cursors are stable across inserts: new rows added after a cursor is
 *   issued do not invalidate it, because the query uses a keyset condition
 *   (`id > lastId`). However, a cursor referencing a deleted or
 *   compacted stream id will simply skip to the next matching row without
 *   error — the client observes a gap, not a failure.
 *
 *   A structurally invalid cursor (wrong base64url encoding, missing version
 *   tag, or empty `lastId`) is rejected immediately with 400
 *   INVALID_CURSOR before any database call is made.
 *
 * ORDERING
 *   Results are returned in ascending `id` order (lexicographically by
 *   application stream id). This ordering is deterministic and consistent
 *   across pages because stream ids are generated from a SHA-256 hash of
 *   the creation input, so they do not collide and are stable once written.
 *
 * PAGINATION FLOW
 *   1. Omit `cursor` to fetch the first page.
 *   2. If `has_more` is `true`, pass the returned `next_cursor` as the
 *      `cursor` parameter to fetch the next page.
 *   3. When `has_more` is `false`, `next_cursor` is `null` and you are on
 *      the last page — stop iterating.
 */

/** Cursor token schema with full semantics documented. */
const StreamCursorToken = registry.register(
  'StreamCursorToken',
  z.string().openapi({
    description:
      'Opaque base64url pagination cursor issued by the server. ' +
      'Encodes `{ v: 1, lastId }` internally; treat as a black box. ' +
      'Pass the `next_cursor` from the previous response verbatim. ' +
      'Cursors do not expose internal row ids or PII. ' +
      'Stable across inserts; invalid/expired cursors return 400 INVALID_CURSOR.',
    example: 'eyJ2IjoxLCJsYXN0SWQiOiJzdHJlYW0tYWJjMTIzIn0',
  })
);

/** Reusable list-page response schema. */
const StreamListPage = registry.register(
  'StreamListPage',
  z.object({
    streams: z.array(StreamObject).openapi({
      description: 'Streams on this page, ordered by id ASC.',
    }),
    has_more: z.boolean().openapi({
      description: 'True when additional pages exist. Fetch them by passing `next_cursor`.',
      example: true,
    }),
    next_cursor: z.union([StreamCursorToken, z.null()]).openapi({
      description:
        'Cursor to pass as `cursor` on the next request. ' +
        'Null on the last page (has_more=false).',
      example: 'eyJ2IjoxLCJsYXN0SWQiOiJzdHJlYW0tYWJjMTIzIn0',
    }),
    total: z.number().int().optional().openapi({
      description: 'Total matching rows. Only present when include_total=true.',
      example: 42,
    }),
  })
);

/** 400 body specific to invalid/expired cursor. */

registry.registerPath({
  method: 'get',
  path: '/api/streams',
  summary: 'List streams (cursor-paginated)',
  description:
    '**Authorization** — requires an API key with the `streams:read` scope (`X-API-Key` header). ' +
    'Address-scoped callers must also filter by their own `sender` or `recipient`.\n\n' +
    '## Cursor Pagination\n\n' +
    '**Encoding** — `next_cursor` is an opaque base64url token (`{ v: 1, lastId }` internally). ' +
    'Never construct or decode it manually; the internal format may change.\n\n' +
    '**Security** — Cursors do not contain raw database row ids or PII. ' +
    'The embedded `lastId` is the same application-level id that appears in list responses. ' +
    'Server-side ownership scoping is re-applied on every request.\n\n' +
    '**Stability** — Cursors survive concurrent inserts (keyset semantics: `id > lastId`). ' +
    'Deleting the row referenced by a cursor does not cause an error; the next matching row is returned.\n\n' +
    '**Ordering** — Pages are returned in ascending `id` order (deterministic lexicographic sort).\n\n' +
    '**Invalid cursor** — A malformed or tampered cursor returns `400 VALIDATION_ERROR` with ' +
    '`message: "cursor must be a valid opaque pagination token"` before any database access. ' +
    'Discard the cursor and restart from page 1.',
  tags: ['streams'],
  security: [{ apiKeyAuth: [] }],
  request: {
    query: z.object({
      limit: z.string().optional().openapi({
        example: '20',
        description:
          'Page size (1–100, default 20). ' +
          'A request above the maximum is rejected with 400 VALIDATION_ERROR.',
      }),
      cursor: z
        .string()
        .max(MAX_CURSOR_LENGTH)
        .optional()
        .openapi({
          description:
            "Opaque cursor from the previous page's `next_cursor`. " +
            'Omit to request the first page. ' +
            'Treated as a black box — do not construct manually.',
          example: 'eyJ2IjoxLCJsYXN0SWQiOiJzdHJlYW0tYWJjMTIzIn0',
        }),
      status: z.string().optional().openapi({ example: 'active' }),
      sender: z.string().regex(STELLAR_ACCOUNT_PUBLIC_KEY_REGEX).optional().openapi({
        description: 'Filter by sender Stellar address.',
        example: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      }),
      recipient: z.string().regex(STELLAR_ACCOUNT_PUBLIC_KEY_REGEX).optional().openapi({
        description: 'Filter by recipient Stellar address.',
        example: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      }),
      include_total: z.enum(['true', 'false']).optional().openapi({
        description: 'When "true", include total count of matching rows in the response.',
      }),
    }),
  },
  responses: {
    '200': {
      description:
        'Paginated stream list ordered by `id` ASC. ' +
        'Check `has_more` to determine whether additional pages exist.',
      content: {
        'application/json': {
          schema: successSchema(StreamListPage),
          examples: {
            firstPage: {
              summary: 'First page (no cursor supplied)',
              description:
                'Omit `cursor` to request the first page. `has_more: true` means more pages follow.',
              value: {
                success: true,
                data: {
                  streams: [
                    {
                      id: 'stream-aaa111',
                      sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
                      recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
                      depositAmount: '1000000.0000000',
                      streamedAmount: '0.0000000',
                      remainingAmount: '1000000.0000000',
                      ratePerSecond: '0.0000116',
                      startTime: 1700000000,
                      endTime: 0,
                      status: 'active',
                      contractId: 'api-created',
                      transactionHash: '0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b',
                      eventIndex: 0,
                      createdAt: '2026-01-01T00:00:00.000Z',
                      updatedAt: '2026-01-01T00:00:00.000Z',
                    },
                  ],
                  has_more: true,
                  next_cursor: 'eyJ2IjoxLCJsYXN0SWQiOiJzdHJlYW0tYWFhMTExIn0',
                },
                meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
              },
            },
            nextPage: {
              summary: 'Middle page (cursor from previous page)',
              description:
                'Pass `next_cursor` from the previous response as the `cursor` query param. ' +
                'The result set starts exclusively after the last id from the previous page.',
              value: {
                success: true,
                data: {
                  streams: [
                    {
                      id: 'stream-bbb222',
                      sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
                      recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
                      depositAmount: '500000.0000000',
                      streamedAmount: '0.0000000',
                      remainingAmount: '500000.0000000',
                      ratePerSecond: '0.0000058',
                      startTime: 1700001000,
                      endTime: 0,
                      status: 'active',
                      contractId: 'api-created',
                      transactionHash: '1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c',
                      eventIndex: 1,
                      createdAt: '2026-01-01T00:01:00.000Z',
                      updatedAt: '2026-01-01T00:01:00.000Z',
                    },
                  ],
                  has_more: true,
                  next_cursor: 'eyJ2IjoxLCJsYXN0SWQiOiJzdHJlYW0tYmJiMjIyIn0',
                },
                meta: { timestamp: '2026-01-01T00:01:00.000Z', requestId: 'req_bcd234' },
              },
            },
            lastPage: {
              summary: 'Last page (has_more=false, next_cursor=null)',
              description:
                'When `has_more` is `false`, `next_cursor` is `null` — stop iterating. ' +
                'The `streams` array may be empty if no rows remain after the cursor.',
              value: {
                success: true,
                data: {
                  streams: [
                    {
                      id: 'stream-zzz999',
                      sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
                      recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
                      depositAmount: '250000.0000000',
                      streamedAmount: '0.0000000',
                      remainingAmount: '250000.0000000',
                      ratePerSecond: '0.0000029',
                      startTime: 1700002000,
                      endTime: 1800000000,
                      status: 'completed',
                      contractId: 'api-created',
                      transactionHash: '2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d',
                      eventIndex: 2,
                      createdAt: '2026-01-01T00:02:00.000Z',
                      updatedAt: '2026-01-01T00:03:00.000Z',
                    },
                  ],
                  has_more: false,
                  next_cursor: null,
                },
                meta: { timestamp: '2026-01-01T00:02:00.000Z', requestId: 'req_cde345' },
              },
            },
          },
        },
      },
    },
    '400': {
      description:
        'Validation error. Also returned for an invalid or expired cursor — ' +
        '`error.code` will be `"VALIDATION_ERROR"` and ' +
        '`error.message` will be `"cursor must be a valid opaque pagination token"`. ' +
        'Discard the cursor and restart pagination from page 1 (omit `cursor`).',
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          examples: {
            invalidCursor: {
              summary: 'Invalid or expired cursor',
              value: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'cursor must be a valid opaque pagination token',
                },
              },
            },
            invalidLimit: {
              summary: 'Limit out of range',
              value: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'limit must be at most 100',
                },
              },
            },
          },
        },
      },
    },
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/streams/{id}',
  summary: 'Get stream by ID',
  description:
    '**Authorization** — requires an API key with the `streams:read` scope (`X-API-Key` header).\n\n' +
    'Returns a single stream record. Supports conditional GET via the ' +
    '`If-None-Match` request header (RFC 7232 §3.2). ' +
    'When the ETag matches, a 304 Not Modified response is returned ' +
    'with no body, indicating the client\'s cached representation is still fresh. ' +
    'The server emits a weak ETag (`W/"…"`) derived from the stream id and ' +
    '`updated_at` timestamp.',
  tags: ['streams'],
  security: [{ apiKeyAuth: [] }],
  request: {
    params: z.object({ id: z.string().openapi({ example: 'stream-abc123' }) }),
    headers: z.object({
      'If-None-Match': z.string().optional().openapi({
        description:
          'Conditional request header (RFC 7232 §3.2). ' +
          'Accepts `*`, a single entity-tag, or a comma-separated list of ' +
          'entity-tags. Weak comparison is used per the spec.',
        example: 'W/"abc123..."',
      }),
    }),
  },
  responses: {
    '200': {
      description: 'Stream record',
      content: {
        'application/json': {
          schema: successSchema(z.object({ stream: StreamObject })),
          example: {
            success: true,
            data: {
              stream: {
                id: 'stream-abc123',
                sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
                recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
                depositAmount: '1000000.0000000',
                streamedAmount: '0.0000000',
                remainingAmount: '1000000.0000000',
                ratePerSecond: '0.0000116',
                startTime: 1700000000,
                endTime: 0,
                status: 'active',
                contractId: 'api-created',
                transactionHash: '0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b',
                eventIndex: 0,
                createdAt: '2026-01-01T00:00:00.000Z',
                updatedAt: '2026-01-01T00:00:00.000Z',
              },
            },
            meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
          },
        },
      },
    },
    '304': {
      description:
        'Not Modified — the ETag matches the `If-None-Match` value. ' +
        'Body is empty. The response includes the same `ETag` and `Last-Modified` ' +
        'headers that would accompany a 200 response.',
      headers: {
        ...commonResponseHeaders,
        'ETag': {
          description: 'Weak entity-tag of the unchanged representation.',
          schema: { type: 'string', example: 'W/"abc123..."' },
        },
        'Last-Modified': {
          description: 'Last modification timestamp of the stream.',
          schema: { type: 'string', format: 'http-date', example: 'Thu, 01 Jan 2026 00:00:00 GMT' },
        },
      },
    },
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '404': errorResponses['404'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'head',
  path: '/api/streams/{id}',
  summary: 'Check whether a stream exists',
  description:
    '**Authorization** — requires an API key with the `streams:read` scope ' +
    '(`X-API-Key` header) or a valid Bearer token with `streams:read`.\n\n' +
    'Returns `200` with `ETag` and `Last-Modified` headers when the stream exists.',
  tags: ['streams'],
  security: [{ apiKeyAuth: [] }],
  request: { params: z.object({ id: z.string().openapi({ example: 'stream-abc123' }) }) },
  responses: {
    '200': {
      description: 'Stream exists',
    },
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '404': errorResponses['404'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/streams',
  summary: 'Create stream',
  description:
    'Creates a payment stream. `endTime` may be omitted or set to `0` for an open-ended stream; ' +
    'any other `endTime` must be strictly greater than `startTime` (or the current unix time when ' +
    '`startTime` is omitted). `sender` and `recipient` must be different accounts. ' +
    'Inverted time ranges and self-streams return `400 VALIDATION_ERROR`.',
  tags: ['streams'],
  security: [{ bearerAuth: [] }],
  request: {
    headers: z.object({
      'Idempotency-Key': z
        .string()
        .openapi({
          description: 'Unique key (1–128 chars) to prevent duplicate creation',
          example: 'my-key-001',
        }),
    }),
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            sender: StellarAddress,
            recipient: StellarAddress,
            depositAmount: DecimalString,
            ratePerSecond: DecimalString,
            startTime: z.number().int().optional().openapi({ example: 1700000000 }),
            endTime: z.number().int().optional().openapi({ example: 0 }),
          }),
          example: {
            sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
            recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
            depositAmount: '1000000.0000000',
            ratePerSecond: '0.0000116',
            startTime: 1700000000,
          },
        },
      },
    },
  },
  responses: {
    '201': successResponse(
      StreamObject,
      {
        success: true,
        data: {
          id: 'stream-abc123',
          sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
          recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
          depositAmount: '1000000.0000000',
          streamedAmount: '0.0000000',
          remainingAmount: '1000000.0000000',
          ratePerSecond: '0.0000116',
          startTime: 1700000000,
          endTime: 0,
          status: 'active',
          contractId: 'api-created',
          transactionHash: '0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b',
          eventIndex: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Stream created'
    ),
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '409': errorResponses['409'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/streams/{id}',
  summary: 'Cancel stream',
  tags: ['streams'],
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.string().openapi({ example: 'stream-abc123' }) }) },
  responses: {
    '200': successResponse(
      z.object({ message: z.string(), id: z.string() }),
      {
        success: true,
        data: { message: 'Stream cancelled', id: 'stream-abc123' },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Stream cancelled'
    ),
    '401': errorResponses['401'],
    '404': errorResponses['404'],
    '409': errorResponses['409'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'patch',
  path: '/api/streams/{id}/status',
  summary: 'Transition stream status',
  tags: ['streams'],
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ id: z.string().openapi({ example: 'stream-abc123' }) }),
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({ status: StreamStatus }),
          example: { status: 'paused' },
        },
      },
    },
  },
  responses: {
    '200': successResponse(
      StreamObject,
      {
        success: true,
        data: {
          id: 'stream-abc123',
          sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
          recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
          depositAmount: '1000000.0000000',
          streamedAmount: '0.0000000',
          remainingAmount: '1000000.0000000',
          ratePerSecond: '0.0000116',
          startTime: 1700000000,
          endTime: 0,
          status: 'paused',
          contractId: 'api-created',
          transactionHash: '0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b',
          eventIndex: 0,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Updated stream'
    ),
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '404': errorResponses['404'],
    '409': errorResponses['409'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

// ── Stream export, SSE, long-poll and JSON-LD ─────────────────────────────────
// ── Auth ──────────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/api/auth/csrf',
  summary: 'Issue double-submit CSRF token',
  description:
    'Rotates and returns a new CSRF token, sets the `fluxora_csrf` cookie (`SameSite=Lax`, `Secure` in production), and responds with `Cache-Control: no-store`.',
  tags: ['auth'],
  responses: {
    '200': {
      description: 'CSRF token issued',
      content: {
        'application/json': {
          schema: z.object({
            token: z.string(),
          }),
          example: { token: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' },
        },
      },
    },
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/auth/challenge',
  summary: 'Issue a single-use Stellar authentication challenge',
  description:
    'Returns a short-lived (≤ 5 min), single-use canonical challenge string that the caller must sign with their Stellar Ed25519 keypair before calling POST /api/auth/session. Rate-limited by auth lockout.',
  tags: ['auth'],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            address: z
              .string()
              .openapi({ example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN' }),
          }),
          example: {
            address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
          },
        },
      },
    },
  },
  responses: {
    '200': {
      description: 'Challenge issued',
      content: {
        'application/json': {
          schema: z.object({
            challenge: z.string(),
            address: z.string(),
            nonce: z.string(),
            issuedAt: z.string(),
            expiresAt: z.string(),
            domain: z.string(),
          }),
          example: {
            challenge:
              'Fluxora Authentication Challenge\nDomain: api.fluxora.io\nAddress: GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN\nNonce: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nIssued At: 2026-01-01T00:00:00.000Z\nExpires At: 2026-01-01T00:05:00.000Z',
            address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
            nonce: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            issuedAt: '2026-01-01T00:00:00.000Z',
            expiresAt: '2026-01-01T00:05:00.000Z',
            domain: 'api.fluxora.io',
          },
        },
      },
    },
    '400': errorResponses['400'],
    '429': errorResponses['429'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/auth/session',
  summary: 'Create session (get JWT)',
  description:
    'Issues a Fluxora JWT after verifying either a Stellar Ed25519 signature over a server-issued challenge from POST /api/auth/challenge, or an external OIDC ID token. Self-service sessions receive the viewer role unless the address is in OPERATOR_ADDRESSES.',
  tags: ['auth'],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            address: z
              .string()
              .optional()
              .openapi({ example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN' }),
            challenge: z
              .string()
              .optional()
              .openapi({ description: 'Canonical challenge text returned by POST /api/auth/challenge' }),
            signature: z
              .string()
              .optional()
              .openapi({ description: 'Base64- or hex-encoded Ed25519 signature over the challenge text' }),
            idToken: z.string().optional().openapi({ description: 'External OIDC ID token' }),
          }),
        },
      },
    },
  },
  responses: {
    '200': {
      description: 'JWT issued',
      content: {
        'application/json': {
          schema: z.object({
            token: z.string(),
            jti: z.string().optional(),
            exp: z.number().optional(),
            user: z.object({ address: z.string(), role: z.string() }),
          }),
          example: {
            token: 'eyJ...',
            jti: '550e8400-e29b-41d4-a716-446655440000',
            exp: 1798761600,
            user: { address: 'GAAZI4...', role: 'viewer' },
          },
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '429': errorResponses['429'],
    '406': errorResponses['406'],
  },
});

// ── Audit ─────────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/api/audit',
  summary: 'List audit log entries',
  tags: ['audit'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': successResponse(
      z.object({
        entries: z.array(z.record(z.string(), z.unknown())),
        total: z.number().int(),
      }),
      {
        success: true,
        data: {
          entries: [
            {
              seq: 1,
              timestamp: '2026-01-01T00:00:00.000Z',
              action: 'stream.create',
              resourceType: 'stream',
              resourceId: 'stream-abc123',
              correlationId: 'req_abc123',
              meta: null,
            },
          ],
          total: 1,
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Audit entries'
    ),
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '406': errorResponses['406'],
  },
});

// ── Privacy ───────────────────────────────────────────────────────────────────

/**
 * Envelope shared by SSE `stream_update` frames and long-poll bodies.
 * Mirrors `streamUpdateEnvelope()` in `src/serialization/stream.ts`.
 */
const StreamUpdateEnvelope = registry.register(
  'StreamUpdateEnvelope',
  z
    .object({
      type: z.literal('stream_update').openapi({ description: 'Event type discriminator.' }),
      streamId: z.string().openapi({ example: 'stream-abc123' }),
      eventId: z.string().openapi({
        description: 'Cursor to echo back as `Last-Event-ID` (SSE) or `since` (long-poll).',
        example: 'evt_000000000042',
      }),
      payload: z.unknown().openapi({
        description: 'Indexed contract-event payload; its shape follows the stored event.',
      }),
      correlationId: z.string().optional().openapi({
        description: 'Correlation id of the request or broadcast that produced the event.',
        example: 'req_abc123',
      }),
    })
    .openapi({
      description:
        'Update envelope emitted on the SSE `stream_update` event and returned as the long-poll body.',
    })
);

/** `data` payload of the SSE `close` event (`SSE_CLOSE_EVENT` in `src/streams/sseEmitter.ts`). */
registry.register(
  'SseCloseEvent',
  z
    .object({
      reason: z.enum(['max_duration', 'server_shutdown', 'backpressure']).openapi({
        description:
          'Why the server closed the stream: `max_duration` when the connection lifetime cap is ' +
          'reached, `server_shutdown` during a graceful drain, or `backpressure` when the client ' +
          'falls too far behind.',
        example: 'max_duration',
      }),
    })
    .openapi({ description: '`data` payload of the SSE `close` event.' })
);

/** `data` payload of the SSE `error` event emitted when a replay cursor was evicted. */
registry.register(
  'SseErrorEvent',
  z
    .object({
      code: z.literal('STALE_CURSOR').openapi({
        description: 'Stable error code (`STALE_CURSOR_ERROR_CODE` in `src/indexer/store.ts`).',
      }),
      message: z.string().openapi({
        example: 'Replay cursor no longer exists; resync from fromLedger',
      }),
    })
    .openapi({ description: '`data` payload of the SSE `error` event.' })
);

/** Raw NDJSON body: one JSON object per line, each terminated by `\n`. */
const NdjsonStreamExport = registry.register(
  'StreamExportNdjson',
  z.string().openapi({
    description:
      'Newline-delimited JSON. Each line is either a stream record or a ' +
      '`{"resumption_cursor":"…"}` marker emitted after every page of up to 100 streams.',
  })
);

/** Raw SSE body: `id:`/`event:`/`data:` frames separated by blank lines. */
const SseEventStream = registry.register(
  'SseEventStream',
  z.string().openapi({
    description:
      'Raw `text/event-stream` frames. `stream_update` frames carry a JSON update envelope; ' +
      '`close` and `error` frames carry the payloads documented by `SseCloseEvent` and ' +
      '`SseErrorEvent`. Lines starting with `:` are comments (acknowledgement and heartbeats).',
  })
);

/** JSON-LD `PaymentStream` document returned by GET /api/streams/{id}/export.jsonld. */
const StreamJsonLd = registry.register(
  'StreamJsonLd',
  z
    .object({
      '@context': z.string().openapi({
        description: 'Fluxora JSON-LD context URI, also advertised in the `Link` response header.',
        example: FLUXORA_JSONLD_CONTEXT,
      }),
      '@type': z.literal('PaymentStream'),
      '@id': z.string().openapi({
        description: 'Resolvable URI identifying this stream document.',
        example: 'https://fluxora.dev/streams/stream-abc123',
      }),
      identifier: z.string().openapi({ example: 'stream-abc123' }),
      sender: StellarAddress,
      recipient: StellarAddress,
      depositAmount: DecimalString,
      streamedAmount: DecimalString,
      remainingAmount: DecimalString,
      ratePerSecond: DecimalString,
      startTime: z.number().int().openapi({ example: 1700000000 }),
      endTime: z.number().int().openapi({
        description: 'Unix timestamp (seconds) when the stream ends; `0` means indefinite.',
        example: 0,
      }),
      status: StreamStatus,
      contractId: z.string().openapi({ example: 'api-created' }),
      transactionHash: z
        .string()
        .openapi({ example: '0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b' }),
    })
    .openapi({ description: 'Self-describing JSON-LD `PaymentStream` document.' })
);

/** `Retry-After` header sent with every 429 from the long-lived stream endpoints. */
const retryAfterHeader = {
  description: 'Seconds the client must wait before retrying the connection.',
  schema: { type: 'integer', minimum: 1, example: 15 },
} as const;

registry.registerPath({
  method: 'get',
  path: '/api/streams/export',
  summary: 'Export streams as NDJSON',
  description:
    'Streams every visible stream as newline-delimited JSON (`application/x-ndjson`).\n\n' +
    '**Framing** — one JSON stream object per line. Every page of up to 100 streams is followed by ' +
    'a `{"resumption_cursor":"…"}` line. The export is bounded to 1000 pages; when the bound is ' +
    'reached the response ends normally and the last cursor can be used to continue.\n\n' +
    '**Resumption** — pass the last `resumption_cursor` value as `resume_from` to continue after a ' +
    'disconnect. A malformed token returns `400 VALIDATION_ERROR` with ' +
    '`message: "cursor must be a valid opaque pagination token"`.\n\n' +
    '**Caching** — export bodies are never cached: `Cache-Control: no-store` is always set.\n\n' +
    '**Authorization** — requires an API key with the `streams:read` scope. Address-scoped (JWT) ' +
    'callers are rejected with `403 FORBIDDEN`; only unscoped or operator callers may export the ' +
    'full stream set.',
  tags: ['streams'],
  security: [{ apiKeyAuth: [] }],
  request: {
    query: z.object({
      resume_from: z.string().optional().openapi({
        description:
          'Opaque `resumption_cursor` value from a previous export line. Omit to start at the ' +
          'beginning. Treated as a black box.',
        example: 'eyJ2IjoxLCJsYXN0SWQiOiJzdHJlYW0tYWFhMTExIiwic2NvcGUiOiJzdHJlYW1zOnYxIn0',
      }),
    }),
  },
  responses: {
    '200': {
      description:
        'NDJSON export. Each line is a stream object or a `{"resumption_cursor":"…"}` marker. ' +
        'The response ends when no rows remain or the 1000-page bound is reached.',
      headers: {
        ...commonResponseHeaders,
        'Cache-Control': {
          description: 'Always `no-store` — export responses are never cached.',
          schema: { type: 'string', example: 'no-store' },
        },
      },
      content: {
        'application/x-ndjson': {
          schema: NdjsonStreamExport,
          examples: {
            exportPage: {
              summary: 'One stream followed by its resumption cursor',
              description:
                'Streams are written one JSON object per line. The cursor line lets the client ' +
                'resume with `?resume_from=<resumption_cursor>` after a disconnect.',
              value:
                '{"id":"stream-aaa111","sender":"GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN","recipient":"GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN","depositAmount":"1000000.0000000","streamedAmount":"0.0000000","remainingAmount":"1000000.0000000","ratePerSecond":"0.0000116","startTime":1700000000,"endTime":0,"status":"active"}\n' +
                '{"resumption_cursor":"eyJ2IjoxLCJsYXN0SWQiOiJzdHJlYW0tYWFhMTExIiwic2NvcGUiOiJzdHJlYW1zOnYxIn0"}\n',
            },
          },
        },
      },
    },
    '400': {
      description:
        'Validation error. An invalid `resume_from` value returns `error.code: "VALIDATION_ERROR"` ' +
        'and `error.message: "cursor must be a valid opaque pagination token"`; restart the ' +
        'export without `resume_from`.',
      headers: commonResponseHeaders,
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          examples: {
            invalidResumeFrom: {
              summary: 'Malformed resume_from cursor',
              value: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'cursor must be a valid opaque pagination token',
                  requestId: 'req_abc123',
                },
              },
            },
          },
        },
      },
    },
    '401': errorResponses['401'],
    '403': {
      description:
        'Forbidden — the API key lacks the `streams:read` scope, or an address-scoped caller ' +
        'attempted a full export.',
      headers: commonResponseHeaders,
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          examples: {
            insufficientScope: {
              summary: 'API key without streams:read',
              value: {
                success: false,
                error: {
                  code: 'FORBIDDEN',
                  message: 'Insufficient scopes. Required: streams:read',
                  requestId: 'req_abc123',
                },
              },
            },
            scopedCaller: {
              summary: 'Address-scoped caller',
              value: {
                success: false,
                error: {
                  code: 'FORBIDDEN',
                  message: 'Scoped users are not authorized to use the full export endpoint',
                  requestId: 'req_abc123',
                },
              },
            },
          },
        },
      },
    },
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/streams/{id}/events',
  summary: 'Stream live updates over Server-Sent Events',
  description:
    'Opens a `text/event-stream` response delivering live updates for one stream.\n\n' +
    '**Event names** — `stream_update` (one per update; the frame `id:` is the event id), `close` ' +
    '(`{"reason":"max_duration" | "server_shutdown" | "backpressure"}`), and `error` ' +
    '(`{"code":"STALE_CURSOR","message":"…"}`) when a resumed cursor has been evicted.\n\n' +
    '**Framing** — on connect the server writes an `: ok` comment and a `retry:` hint, then a ' +
    '`: heartbeat` comment every 30 seconds. When the maximum connection duration is reached it ' +
    'writes `event: close` and ends the response.\n\n' +
    '**Resumption** — send `Last-Event-ID` to replay stored events after that cursor before live ' +
    'delivery resumes. The value must be printable ASCII (`0x21`–`0x7E`) and at most 200 ' +
    'characters; anything else returns a JSON `400 VALIDATION_ERROR` before the stream starts.\n\n' +
    '**Limits** — per-IP, per-API-key and global connection caps reject with ' +
    '`429 TOO_MANY_REQUESTS` and a `Retry-After` header; a rejected request never opens a stream.\n\n' +
    '**Authorization** — requires an API key with the `streams:read` scope. The realtime token ' +
    'policy (`WS_AUTH_REQUIRED`) is additionally enforced by the handler.',
  tags: ['streams'],
  security: [{ apiKeyAuth: [] }],
  request: {
    params: z.object({ id: z.string().openapi({ example: 'stream-abc123' }) }),
    headers: z.object({
      'Last-Event-ID': z.string().optional().openapi({
        description:
          'Resume cursor: the `eventId` of the last successfully processed event. Printable ASCII ' +
          '(0x21–0x7E) only — control characters, spaces, empty values and values longer than 200 ' +
          'characters are rejected with 400 before the stream starts.',
        example: 'evt_000000000042',
      }),
    }),
  },
  responses: {
    '200': {
      description:
        'Event stream. Frames are separated by blank lines; `id:` carries the event id used for ' +
        '`Last-Event-ID` resumption, and `event:` names the event type.',
      headers: {
        ...commonResponseHeaders,
        'Content-Type': {
          description: 'Server-Sent Events media type.',
          schema: { type: 'string', example: 'text/event-stream' },
        },
        'Cache-Control': {
          description: '`no-cache, no-transform` — the stream must not be cached or transformed.',
          schema: { type: 'string', example: 'no-cache, no-transform' },
        },
        'Connection': {
          description: 'Keeps the underlying HTTP/1.1 connection open for the stream.',
          schema: { type: 'string', example: 'keep-alive' },
        },
        'X-Accel-Buffering': {
          description: 'Disables reverse-proxy response buffering so frames flush immediately.',
          schema: { type: 'string', example: 'no' },
        },
      },
      content: {
        'text/event-stream': {
          schema: SseEventStream,
          examples: {
            updateFrame: {
              summary: 'stream_update event',
              description: 'Live or replayed update. The `id:` line is the cursor for resumption.',
              value:
                ': ok\n\n' +
                'retry: 5000\n\n' +
                'id: evt_000000000042\n' +
                'event: stream_update\n' +
                'data: {"type":"stream_update","streamId":"stream-abc123","eventId":"evt_000000000042","payload":{"status":"active","streamedAmount":"250.0000000"},"correlationId":"req_abc123"}\n\n',
            },
            heartbeatFrame: {
              summary: 'Heartbeat comment',
              description: 'Sent every 30 seconds so proxies do not reap the idle connection.',
              value: ': heartbeat\n\n',
            },
            closeFrame: {
              summary: 'close event',
              description:
                'Written when the server ends the stream. Clients should reconnect per their retry policy.',
              value: 'event: close\ndata: {"reason":"max_duration"}\n\n',
            },
            errorFrame: {
              summary: 'error event (evicted replay cursor)',
              description:
                'Emitted when `Last-Event-ID` refers to an evicted cursor; the server then ends the ' +
                'response. Resync from the last trusted `fromLedger` checkpoint.',
              value:
                'event: error\ndata: {"code":"STALE_CURSOR","message":"Replay cursor no longer exists; resync from fromLedger"}\n\n',
            },
          },
        },
      },
    },
    '400': {
      description:
        'Validation error — the `Last-Event-ID` header is empty, contains characters outside ' +
        'printable ASCII (0x21–0x7E), or exceeds 200 characters. Returned as JSON before the ' +
        'event stream is opened.',
      headers: commonResponseHeaders,
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          examples: {
            invalidLastEventId: {
              summary: 'Invalid Last-Event-ID',
              value: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message:
                    'Last-Event-ID contains invalid characters or exceeds the 200-character limit',
                  requestId: 'req_abc123',
                },
              },
            },
          },
        },
      },
    },
    '401': errorResponses['401'],
    '404': errorResponses['404'],
    '429': {
      description:
        'Connection limit exceeded (per IP, per API key, or process-wide). The response is a JSON ' +
        'error envelope and no event stream is opened. Wait for the number of seconds in ' +
        '`Retry-After` before reconnecting.',
      headers: {
        ...commonResponseHeaders,
        'Retry-After': retryAfterHeader,
      },
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          examples: {
            globalLimit: {
              summary: 'Global connection cap reached',
              value: {
                success: false,
                error: {
                  code: 'TOO_MANY_REQUESTS',
                  message: 'Too many active SSE connections',
                  details: {
                    reason: 'global_limit',
                    maxConnectionsPerIp: 10,
                    maxGlobalConnections: 1000,
                    retryAfterSeconds: 15,
                  },
                  requestId: 'req_abc123',
                },
              },
            },
          },
        },
      },
    },
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/streams/{id}/poll',
  summary: 'Long-poll for a single stream update',
  description:
    'Long-polling fallback for clients that cannot use WebSockets or SSE. The request is held open ' +
    'until an update for the stream arrives or the timeout elapses, then answered with the same ' +
    'update envelope the SSE endpoint uses, or `data: null` on timeout.\n\n' +
    '**`since`** — opaque event id cursor; only events after this cursor are returned. Same ' +
    'validation as `Last-Event-ID`: printable ASCII (0x21–0x7E), at most 200 characters.\n\n' +
    '**`timeout`** — values from 1 to 1000 are interpreted as seconds; values greater than 1000 are ' +
    'interpreted as milliseconds (e.g. `timeout=5` and `timeout=5000` both mean 5 seconds). The ' +
    'hold time is capped at 30 seconds (30 000 ms) and at the deployment maximum connection ' +
    'duration. Omitting `timeout` defaults to 30 seconds.\n\n' +
    '**Responses** — `200` with an update envelope when an event arrives, or `200` with ' +
    '`data: null` when the timeout elapses. A `since` cursor that no longer exists returns ' +
    '`400 VALIDATION_ERROR` with `error.details.code: "STALE_CURSOR"`; resync from the last ' +
    'trusted `fromLedger` checkpoint.\n\n' +
    '**Limits** — per-IP, per-API-key and global connection caps reject with ' +
    '`429 TOO_MANY_REQUESTS` and a `Retry-After` header.\n\n' +
    '**Authorization** — requires an API key with the `streams:read` scope.',
  tags: ['streams'],
  security: [{ apiKeyAuth: [] }],
  request: {
    params: z.object({ id: z.string().openapi({ example: 'stream-abc123' }) }),
    query: z.object({
      since: z.string().optional().openapi({
        description:
          'Opaque event id cursor; only events after it are returned. Printable ASCII (0x21–0x7E), ' +
          'maximum 200 characters.',
        example: 'evt_000000000042',
      }),
      timeout: z.string().optional().openapi({
        description:
          'Maximum time to hold the request open. 1–1000 is interpreted as seconds; values above ' +
          '1000 are interpreted as milliseconds. Capped at 30 seconds. Defaults to 30 seconds. ' +
          'Non-numeric, zero, or more than 15 digits returns 400.',
        example: '25',
      }),
    }),
  },
  responses: {
    '200': {
      description:
        'An update arrived (envelope) or the timeout elapsed (`data: null`). Both are successful ' +
        'responses — a timeout is not an error.',
      headers: commonResponseHeaders,
      content: {
        'application/json': {
          schema: successSchema(z.union([StreamUpdateEnvelope, z.null()])),
          examples: {
            event: {
              summary: 'Update delivered',
              value: {
                success: true,
                data: {
                  type: 'stream_update',
                  streamId: 'stream-abc123',
                  eventId: 'evt_000000000042',
                  payload: { status: 'active', streamedAmount: '250.0000000' },
                  correlationId: 'req_abc123',
                },
                meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
              },
            },
            timeout: {
              summary: 'Timeout elapsed with no update',
              description:
                '`data` is `null` when no event arrived before `timeout`. Re-poll with the last ' +
                '`eventId` as `since`.',
              value: {
                success: true,
                data: null,
                meta: { timestamp: '2026-01-01T00:00:30.000Z', requestId: 'req_abc123' },
              },
            },
          },
        },
      },
    },
    '400': {
      description:
        'Validation error. A stale `since` cursor returns `error.code: "VALIDATION_ERROR"` with ' +
        '`error.details.code: "STALE_CURSOR"`; an invalid `timeout` or `since` value returns the ' +
        'same code with a message naming the offending parameter.',
      headers: commonResponseHeaders,
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          examples: {
            staleCursor: {
              summary: 'Stale since cursor',
              value: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'Replay cursor no longer exists; resync from fromLedger',
                  details: { code: 'STALE_CURSOR' },
                  requestId: 'req_abc123',
                },
              },
            },
            invalidTimeout: {
              summary: 'Invalid timeout',
              value: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'timeout must be a positive integer',
                  requestId: 'req_abc123',
                },
              },
            },
          },
        },
      },
    },
    '401': errorResponses['401'],
    '404': errorResponses['404'],
    '429': {
      description:
        'Connection limit exceeded (per IP, per API key, or process-wide). Wait for the number of ' +
        'seconds in `Retry-After` before re-polling.',
      headers: {
        ...commonResponseHeaders,
        'Retry-After': retryAfterHeader,
      },
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          examples: {
            perIpLimit: {
              summary: 'Per-IP connection cap reached',
              value: {
                success: false,
                error: {
                  code: 'TOO_MANY_REQUESTS',
                  message: 'Too many active long-polling connections from this IP address',
                  details: {
                    reason: 'per_ip_limit',
                    maxConnectionsPerIp: 10,
                    maxGlobalConnections: 1000,
                    retryAfterSeconds: 15,
                  },
                  requestId: 'req_abc123',
                },
              },
            },
          },
        },
      },
    },
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/streams/{id}/export.jsonld',
  summary: 'Export a stream as JSON-LD',
  description:
    'Returns a single stream as a self-describing JSON-LD `PaymentStream` document ' +
    '(`application/ld+json`). The body is the raw JSON-LD object — there is no success envelope — ' +
    'so linked-data processors can consume it directly.\n\n' +
    '**Context** — the `Link` response header advertises the context document ' +
    '(`rel="http://www.w3.org/ns/json-ld#context"`), which is also served unauthenticated at ' +
    '`/ns/v1`. The document `@context` always matches that URI.\n\n' +
    '**Caching** — `ETag` is a weak entity-tag derived from the stream id and `updated_at`, and ' +
    '`Last-Modified` is the stream update timestamp. Send `If-None-Match` to receive ' +
    '`304 Not Modified` with an empty body when the representation is unchanged. `Cache-Control` ' +
    'is `public, max-age=300, stale-while-revalidate=60` for terminal streams and ' +
    '`private, no-store` otherwise.\n\n' +
    '**Authorization** — requires an API key with the `streams:read` scope.',
  tags: ['streams'],
  security: [{ apiKeyAuth: [] }],
  request: {
    params: z.object({ id: z.string().openapi({ example: 'stream-abc123' }) }),
    headers: z.object({
      'If-None-Match': z.string().optional().openapi({
        description:
          'Conditional request header (RFC 7232 §3.2). Accepts `*`, a single entity-tag, or a ' +
          'comma-separated list; weak comparison is used.',
        example: 'W/"abc123..."',
      }),
    }),
  },
  responses: {
    '200': {
      description: 'JSON-LD `PaymentStream` document (no success envelope).',
      headers: {
        ...commonResponseHeaders,
        'Content-Type': {
          description: 'JSON-LD media type.',
          schema: { type: 'string', example: 'application/ld+json' },
        },
        'Link': {
          description:
            'Advertises the JSON-LD context document for this representation ' +
            '(`rel="http://www.w3.org/ns/json-ld#context"`).',
          schema: {
            type: 'string',
            example: `<${FLUXORA_JSONLD_CONTEXT}>; rel="http://www.w3.org/ns/json-ld#context"; type="application/ld+json"`,
          },
        },
        'ETag': {
          description: 'Weak entity-tag derived from the stream id and `updated_at`.',
          schema: { type: 'string', example: 'W/"abc123..."' },
        },
        'Last-Modified': {
          description: 'Last modification timestamp of the stream.',
          schema: { type: 'string', format: 'http-date', example: 'Thu, 01 Jan 2026 00:00:00 GMT' },
        },
        'Cache-Control': {
          description:
            '`public, max-age=300, stale-while-revalidate=60` for terminal streams; ' +
            '`private, no-store` for mutable ones.',
          schema: { type: 'string', example: 'public, max-age=300, stale-while-revalidate=60' },
        },
      },
      content: {
        'application/ld+json': {
          schema: StreamJsonLd,
          examples: {
            activeStream: {
              summary: 'Active stream as JSON-LD',
              value: {
                '@context': FLUXORA_JSONLD_CONTEXT,
                '@type': 'PaymentStream',
                '@id': 'https://fluxora.dev/streams/stream-abc123',
                identifier: 'stream-abc123',
                sender: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
                recipient: 'GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZCP2J7F1NRQKQOHP3OGN',
                depositAmount: '1000000.0000000',
                streamedAmount: '0.0000000',
                remainingAmount: '1000000.0000000',
                ratePerSecond: '0.0000116',
                startTime: 1700000000,
                endTime: 0,
                status: 'active',
                contractId: 'api-created',
                transactionHash:
                  '0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b',
              },
            },
          },
        },
      },
    },
    '304': {
      description:
        'Not Modified — the `If-None-Match` entity-tag matches the current representation. The ' +
        'body is empty and the same `ETag` and `Last-Modified` validators are returned.',
      headers: {
        ...commonResponseHeaders,
        'ETag': {
          description: 'Weak entity-tag of the unchanged representation.',
          schema: { type: 'string', example: 'W/"abc123..."' },
        },
        'Last-Modified': {
          description: 'Last modification timestamp of the stream.',
          schema: { type: 'string', format: 'http-date', example: 'Thu, 01 Jan 2026 00:00:00 GMT' },
        },
      },
    },
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '404': errorResponses['404'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

// ── Auth ──────────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'post',
  path: '/api/auth/challenge',
  summary: 'Issue a single-use Stellar authentication challenge',
  description:
    'Returns a short-lived (≤ 5 min), single-use canonical challenge string that the caller must sign with their Stellar Ed25519 keypair before calling POST /api/auth/session. Rate-limited by auth lockout.',
  tags: ['auth'],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            address: z
              .string()
              .openapi({ example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN' }),
          }),
          example: {
            address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
          },
        },
      },
    },
  },
  responses: {
    '200': {
      description: 'Challenge issued',
      content: {
        'application/json': {
          schema: z.object({
            challenge: z.string(),
            address: z.string(),
            nonce: z.string(),
            issuedAt: z.string(),
            expiresAt: z.string(),
            domain: z.string(),
          }),
          example: {
            challenge:
              'Fluxora Authentication Challenge\nDomain: api.fluxora.io\nAddress: GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN\nNonce: 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef\nIssued At: 2026-01-01T00:00:00.000Z\nExpires At: 2026-01-01T00:05:00.000Z',
            address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
            nonce: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
            issuedAt: '2026-01-01T00:00:00.000Z',
            expiresAt: '2026-01-01T00:05:00.000Z',
            domain: 'api.fluxora.io',
          },
        },
      },
    },
    '400': errorResponses['400'],
    '429': errorResponses['429'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/auth/session',
  summary: 'Create session (get JWT)',
  description:
    'Issues a Fluxora JWT after verifying either a Stellar Ed25519 signature over a server-issued challenge from POST /api/auth/challenge, or an external OIDC ID token. Self-service sessions receive the viewer role unless the address is in OPERATOR_ADDRESSES.',
  tags: ['auth'],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            address: z
              .string()
              .optional()
              .openapi({ example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN' }),
            challenge: z
              .string()
              .optional()
              .openapi({ description: 'Canonical challenge text returned by POST /api/auth/challenge' }),
            signature: z
              .string()
              .optional()
              .openapi({ description: 'Base64- or hex-encoded Ed25519 signature over the challenge text' }),
            idToken: z.string().optional().openapi({ description: 'External OIDC ID token' }),
          }),
        },
      },
    },
  },
  responses: {
    '200': {
      description: 'JWT issued',
      content: {
        'application/json': {
          schema: z.object({
            token: z.string(),
            jti: z.string().optional(),
            exp: z.number().optional(),
            user: z.object({ address: z.string(), role: z.string() }),
          }),
          example: {
            token: 'eyJ...',
            jti: '550e8400-e29b-41d4-a716-446655440000',
            exp: 1798761600,
            user: { address: 'GAAZI4...', role: 'viewer' },
          },
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '429': errorResponses['429'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/auth/revoke',
  summary: 'Revoke a JWT',
  description:
    'Admin-only endpoint that adds a JWT ID to the Redis-backed revocation list before its natural expiry.',
  tags: ['auth'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: RevokeRequestSchema.openapi({
            description: 'JWT revocation request',
          }),
          example: {
            jti: '2a4f6c8e-1234-5678-90ab-cdef12345678',
            exp: 1798761600,
            ttl: 3600,
          },
        },
      },
    },
  },
  responses: {
    '200': successResponse(
      z.object({
        jti: z.string(),
        revoked: z.boolean(),
        ttl: z.number().int(),
      }),
      {
        success: true,
        data: {
          jti: '2a4f6c8e-1234-5678-90ab-cdef12345678',
          revoked: true,
          ttl: 3600,
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Token revoked successfully'
    ),
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '403': errorResponses['403'],
  },
});

// ── Audit ─────────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/api/audit',
  summary: 'List audit log entries',
  tags: ['audit'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': successResponse(
      z.object({
        entries: z.array(z.record(z.string(), z.unknown())),
        total: z.number().int(),
      }),
      {
        success: true,
        data: {
          entries: [
            {
              seq: 1,
              timestamp: '2026-01-01T00:00:00.000Z',
              action: 'stream.create',
              resourceType: 'stream',
              resourceId: 'stream-abc123',
              correlationId: 'req_abc123',
              meta: null,
            },
          ],
          total: 1,
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Audit entries'
    ),
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/audit/export',
  summary: 'Export the durable audit log',
  description:
    'Streams the durable audit_logs table as CSV or NDJSON. Exporting is itself recorded as an AUDIT_EXPORTED audit event.',
  tags: ['audit'],
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      format: z.enum(['csv', 'ndjson']).optional().openapi({ example: 'csv' }),
      actor: z.string().optional().openapi({ example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN' }),
      actionType: z.string().optional().openapi({ example: 'STREAM_CREATED' }),
      resourceType: z.string().optional().openapi({ example: 'stream' }),
      resourceId: z.string().optional().openapi({ example: 'stream-abc123' }),
      dateFrom: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/)
        .optional()
        .openapi({ example: '2026-01-01T00:00:00.000Z' }),
      dateTo: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/)
        .optional()
        .openapi({ example: '2026-01-31T23:59:59.999Z' }),
    }),
  },
  responses: {
    '200': {
      description: 'Audit export stream',
      headers: {
        'Content-Disposition': {
          description: 'Server-generated attachment filename',
          schema: { type: 'string', example: 'attachment; filename="audit-export-2026-01-01T00-00-00-000Z.csv"' },
        },
        'X-Request-ID': { $ref: '#/components/headers/XRequestId' },
      },
      content: {
        'text/csv': {
          schema: z.string(),
          example:
            'id,seq,timestamp,action,resource_type,resource_id,correlation_id,meta\n' +
            '"audit-001","1","2026-01-01T00:00:00.000Z","STREAM_CREATED","stream","stream-abc123","req_abc123","{}"\n',
        },
        'application/x-ndjson': {
          schema: z.string(),
          example:
            '{"id":"audit-001","seq":1,"timestamp":"2026-01-01T00:00:00.000Z","action":"STREAM_CREATED","resourceType":"stream","resourceId":"stream-abc123","correlationId":"req_abc123","meta":{}}\n',
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '500': errorResponses['500'],
  },
});

// ── Privacy ───────────────────────────────────────────────────────────────────

/**
 * TrustBoundary schema — describes what each actor class may and may not do.
 * Consumed by the GET /api/privacy/policy endpoint and referenced in
 * authorization middleware for automated compliance checks.
 */
const TrustBoundarySchema = registry.register(
  'TrustBoundary',
  z
    .object({
      actor: z.string().openapi({
        example: 'Anonymous client',
        description: 'The actor class this boundary applies to.',
      }),
      description: z.string().openapi({
        example: 'Unauthenticated public internet request.',
        description: 'Human-readable description of the actor class.',
      }),
      allowed: z.array(z.string()).openapi({
        example: ['Read public stream list and individual stream details'],
        description: 'Operations this actor class is permitted to perform.',
      }),
      denied: z.array(z.string()).openapi({
        example: ['Create or mutate stream records (future: requires auth)'],
        description: 'Operations explicitly denied to this actor class.',
      }),
    })
    .openapi({
      description:
        'Defines access boundaries for a specific actor class. ' +
        'The denied array must not reference internal bypass mechanisms or undocumented admin paths.',
    })
);

const PrivacyPolicyResponseSchema = z.object({
  service: z.string().openapi({ example: 'fluxora-backend' }),
  version: z.string().openapi({ example: '0.1.0' }),
  piiPolicy: z.object({
    summary: z.string(),
    dataClassifications: z.array(
      z.object({
        level: z.string().openapi({ example: 'PUBLIC' }),
        description: z.string(),
      })
    ),
    fieldPolicies: z.object({
      streamFields: z.record(z.string(), z.unknown()),
      requestFields: z.record(z.string(), z.unknown()),
    }),
    retentionSchedule: z.array(z.record(z.string(), z.unknown())),
    trustBoundaries: z.array(TrustBoundarySchema).openapi({
      description:
        'Trust boundary definitions for all actor classes. ' +
        'Enables automated compliance checks to verify the declared access model.',
    }),
  }),
  _links: z.record(z.string(), z.string()),
});

registry.registerPath({
  method: 'get',
  path: '/api/privacy/policy',
  summary: 'PII policy document',
  description:
    'Returns the full PII policy document including field classifications, ' +
    'retention schedule, and trust boundaries for all actor classes. ' +
    'Suitable for machine-readable compliance audits and data-controller integrations.',
  tags: ['privacy'],
  responses: {
    '200': {
      description: 'Full PII policy including trustBoundaries array',
      content: {
        'application/json': {
          schema: PrivacyPolicyResponseSchema,
          example: {
            service: 'fluxora-backend',
            version: '0.1.0',
            piiPolicy: {
              summary:
                'Fluxora stores only chain-derived pseudonymous data (Stellar public keys and on-chain amounts).',
              dataClassifications: [
                { level: 'PUBLIC', description: 'Stellar public keys and amounts' },
              ],
              fieldPolicies: {
                streamFields: {},
                requestFields: {},
              },
              retentionSchedule: [],
              trustBoundaries: [
                {
                  actor: 'Anonymous client',
                  description: 'Unauthenticated public internet request.',
                  allowed: ['Read public stream list and individual stream details'],
                  denied: ['Create or mutate stream records (future: requires auth)'],
                },
              ],
            },
            _links: { self: '/api/privacy/policy' },
          },
        },
      },
    },
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/privacy/retention',
  summary: 'Data retention schedule',
  tags: ['privacy'],
  responses: {
    '200': {
      description: 'Retention schedule',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            retentionSchedule: [
              { dataClass: 'STREAM_METADATA', retentionDays: 365 },
              { dataClass: 'AUDIT_LOG', retentionDays: 90 },
            ],
            _links: { self: '/api/privacy/retention', fullPolicy: '/api/privacy/policy' },
          },
        },
      },
    },
    '406': errorResponses['406'],
  },
});

const PrivacyConsentResponseSchema = z.object({
  analytics_optout: z.boolean(),
  marketing_optout: z.boolean(),
  biometric_processing_consent: z.boolean(),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
});

registry.registerPath({
  method: 'put',
  path: '/api/privacy/consent',
  summary: 'Update privacy consent preferences',
  tags: ['privacy'],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: PrivacyConsentSchema.openapi({
            description: 'Stellar address and CCPA/BIPA consent preferences',
          }),
          example: {
            address: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
            analytics_optout: true,
            marketing_optout: false,
            biometric_processing_consent: false,
          },
        },
      },
    },
  },
  responses: {
    '200': successResponse(
      z.object({ consent: PrivacyConsentResponseSchema }),
      {
        success: true,
        data: {
          consent: {
            analytics_optout: true,
            marketing_optout: false,
            biometric_processing_consent: false,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Consent preferences stored'
    ),
    '400': errorResponses['400'],
    '405': {
      description: 'Method not allowed',
      headers: {
        Allow: {
          description: 'Allowed HTTP method',
          schema: { type: 'string', example: 'PUT' },
        },
        'X-Request-ID': { $ref: '#/components/headers/XRequestId' },
      },
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          example: {
            success: false,
            error: {
              code: 'METHOD_NOT_ALLOWED',
              message: 'POST is not allowed on this resource',
              requestId: 'req_abc123',
            },
          },
        },
      },
    },
    '503': errorResponses['503'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/privacy/consent/{address}',
  summary: 'Get privacy consent preferences',
  tags: ['privacy'],
  request: {
    params: z.object({
      address: z
        .string()
        .openapi({
          description: 'Stellar account address',
          example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
        }),
    }),
  },
  responses: {
    '200': successResponse(
      z.object({ consent: PrivacyConsentResponseSchema }),
      {
        success: true,
        data: {
          consent: {
            analytics_optout: true,
            marketing_optout: false,
            biometric_processing_consent: false,
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
          },
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Consent preferences'
    ),
    '400': errorResponses['400'],
    '404': errorResponses['404'],
    '405': {
      description: 'Method not allowed',
      headers: {
        Allow: {
          description: 'Allowed HTTP methods',
          schema: { type: 'string', example: 'GET, HEAD' },
        },
        'X-Request-ID': { $ref: '#/components/headers/XRequestId' },
      },
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          example: {
            success: false,
            error: {
              code: 'METHOD_NOT_ALLOWED',
              message: 'POST is not allowed on this resource',
              requestId: 'req_abc123',
            },
          },
        },
      },
    },
    '503': errorResponses['503'],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/privacy/erasure/{recipientAddress}',
  summary: 'Erase a recipient address from PII columns',
  description:
    'Admin-authorised right-to-erasure operation. Streams protected by legal hold are skipped and reported.',
  tags: ['privacy'],
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({
      recipientAddress: z
        .string()
        .openapi({
          description: 'Stellar account address to erase',
          example: 'GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN',
        }),
    }),
  },
  responses: {
    '200': successResponse(
      z.object({
        erased: z.boolean(),
        rowsErased: z.number().int().nonnegative(),
        rowsSkippedLegalHold: z.number().int().nonnegative(),
        message: z.string(),
      }),
      {
        success: true,
        data: {
          erased: true,
          rowsErased: 2,
          rowsSkippedLegalHold: 1,
          message: '2 row(s) erased. 1 row(s) skipped due to legal hold.',
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Erasure completed'
    ),
    '400': errorResponseWithExample(
      'Invalid recipient address',
      'INVALID_ADDRESS',
      'recipientAddress must be a valid Stellar account address.'
    ),
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '500': errorResponseWithExample(
      'Erasure failed',
      'ERASURE_FAILED',
      'An internal error occurred while processing the erasure request.'
    ),
  },
});

// ── Admin ─────────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/api/admin/status/read-only',
  summary: 'Read pause flags (no auth)',
  tags: ['admin'],
  responses: {
    '200': successResponse(
      z.object({ pauseFlags: z.record(z.string(), z.boolean()) }),
      {
        success: true,
        data: { pauseFlags: { streamCreation: false, ingestion: false } },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Pause flags'
    ),
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/admin/status',
  summary: 'Admin status (pause flags + reindex state)',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': successResponse(
      z.object({
        pauseFlags: z.record(z.string(), z.boolean()),
        reindex: z.record(z.string(), z.unknown()),
      }),
      {
        success: true,
        data: {
          pauseFlags: { streamCreation: false, ingestion: false },
          reindex: { status: 'idle', lastCompletedAt: null },
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Admin status'
    ),
    '401': errorResponses['401'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/admin/pause',
  summary: 'Get pause flags',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': successResponse(
      z.record(z.string(), z.boolean()),
      {
        success: true,
        data: { streamCreation: false, ingestion: false },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Pause flags'
    ),
    '401': errorResponses['401'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'put',
  path: '/api/admin/pause',
  summary: 'Update pause flags',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            streamCreation: z.boolean().optional(),
            ingestion: z.boolean().optional(),
          }),
          example: { streamCreation: true, ingestion: false },
        },
      },
    },
  },
  responses: {
    '200': successResponse(
      z.object({ message: z.string(), pauseFlags: z.record(z.string(), z.boolean()) }),
      {
        success: true,
        data: {
          message: 'Pause flags updated.',
          pauseFlags: { streamCreation: true, ingestion: false },
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Updated pause flags'
    ),
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

const ReindexTargetSchema = z
  .object({
    contract_id: z.string().openapi({ example: 'CASTMR2YNF5IXHFNX3H6B4ICCMSDKRSXNB4YVG5MXXHN74ABCIRTISIC' }),
    ledger: z.number().int().nonnegative().openapi({ example: 7 }),
    from_block: z.number().int().nonnegative().optional().openapi({ example: 1000 }),
    to_block: z.number().int().nonnegative().optional().openapi({ example: 2000 }),
  })
  .openapi({ description: 'Range of historical contract events to replay' });

const ReindexStateSchema = z
  .object({
    status: z.enum(['idle', 'running', 'completed', 'failed', 'cancelled']),
    startedAt: z.string().nullable(),
    completedAt: z.string().nullable(),
    error: z.string().nullable(),
    processedItems: z
      .number()
      .int()
      .openapi({ description: 'Source rows committed so far, from replay batch results' }),
    totalItems: z
      .number()
      .int()
      .nullable()
      .openapi({ description: 'Source rows to replay; null until the replay has counted them' }),
    target: ReindexTargetSchema.nullable(),
  })
  .openapi({ description: 'Reindex job state' });

const exampleReindexState = {
  status: 'running',
  startedAt: '2026-01-01T00:00:00.000Z',
  completedAt: null,
  error: null,
  processedItems: 500,
  totalItems: 1200,
  target: { contract_id: 'CASTMR2YNF5IXHFNX3H6B4ICCMSDKRSXNB4YVG5MXXHN74ABCIRTISIC', ledger: 7 },
};

registry.registerPath({
  method: 'get',
  path: '/api/admin/reindex',
  summary: 'Get reindex state',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': successResponse(
      ReindexStateSchema,
      {
        success: true,
        data: exampleReindexState,
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Reindex state'
    ),
    '401': errorResponses['401'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/admin/reindex',
  summary: 'Trigger reindex',
  description:
    'Replays the given contract/ledger range through the indexer. Progress comes from committed ' +
    'replay batches; poll GET /api/admin/reindex until status is completed, failed or cancelled.',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: ReindexTargetSchema,
          example: { contract_id: 'CASTMR2YNF5IXHFNX3H6B4ICCMSDKRSXNB4YVG5MXXHN74ABCIRTISIC', ledger: 7 },
        },
      },
    },
  },
  responses: {
    '202': successResponse(
      z.object({ message: z.string(), reindex: ReindexStateSchema }),
      {
        success: true,
        data: {
          message: 'Reindex started.',
          reindex: { ...exampleReindexState, processedItems: 0, totalItems: null },
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Reindex started'
    ),
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '409': errorResponses['409'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/admin/reindex',
  summary: 'Cancel reindex',
  description:
    'Stops the running reindex at its next replay batch boundary. Committed batches are kept and ' +
    'the job ends as cancelled. 409 when no reindex is running.',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  responses: {
    '202': successResponse(
      z.object({ message: z.string(), reindex: ReindexStateSchema }),
      {
        success: true,
        data: { message: 'Reindex cancellation requested.', reindex: exampleReindexState },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Cancellation requested'
    ),
    '401': errorResponses['401'],
    '409': errorResponses['409'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/admin/ws/disconnect',
  summary: 'Disconnect WebSocket subscribers',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({ stream_id: z.string().openapi({ example: 'stream-abc123' }) }),
          example: { stream_id: 'stream-abc123' },
        },
      },
    },
  },
  responses: {
    '200': successResponse(
      z.object({
        message: z.string(),
        stream_id: z.string(),
        disconnectedCount: z.number().int(),
      }),
      {
        success: true,
        data: {
          message: 'WebSocket subscribers disconnected.',
          stream_id: 'stream-abc123',
          disconnectedCount: 3,
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'WebSocket subscribers disconnected'
    ),
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '503': errorResponses['503'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/admin/api-keys',
  summary: 'List API keys (hashes only)',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': successResponse(
      z.object({ apiKeys: z.array(z.record(z.string(), z.unknown())) }),
      {
        success: true,
        data: {
          apiKeys: [
            {
              id: 'ck1abc123',
              name: 'my-service',
              prefix: 'flx_a1b2',
              createdAt: '2026-01-01T00:00:00.000Z',
              lastUsedAt: null,
              revokedAt: null,
            },
          ],
        },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'API key list'
    ),
    '401': errorResponses['401'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/admin/api-keys',
  summary: 'Create API key',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            name: z.string().openapi({ example: 'my-service' }),
            scopes: z.array(z.nativeEnum(Permission)).optional(),
          }),
        },
      },
    },
  },
  responses: {
    '201': {
      description: 'API key created (raw key returned once)',
      content: {
        'application/json': {
          schema: ApiKeyCreatedSchema,
          example: {
            id: 'ck1abc123',
            name: 'my-service',
            key: 'flx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6',
            prefix: 'flx_a1b2',
            createdAt: '2026-01-01T00:00:00.000Z',
            scopes: ['streams:read', 'streams:write'],
          },
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/api/admin/api-keys/{id}/rotate',
  summary: 'Rotate API key',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.string() }) },
  responses: {
    '200': {
      description: 'New raw key returned once',
      content: {
        'application/json': {
          schema: ApiKeyCreatedSchema,
          example: {
            id: 'ck1abc123',
            name: 'my-service',
            key: 'flx_newrotatedkey000000000000000000',
            prefix: 'flx_new',
            createdAt: '2026-01-01T00:00:00.000Z',
            scopes: ['streams:read', 'streams:write'],
          },
        },
      },
    },
    '401': errorResponses['401'],
    '404': errorResponses['404'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/api/admin/api-keys/{id}',
  summary: 'Revoke API key',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.string() }) },
  responses: {
    '204': { description: 'Key revoked' },
    '401': errorResponses['401'],
    '404': errorResponses['404'],
    '406': errorResponses['406'],
  },
});

// ── Deprecations ─────────────────────────────────────────────────────────────

const DeprecatedRouteEntry = registry.register(
  'DeprecatedRouteEntry',
  z.object({
    route: z.string().openapi({ example: '/api/rate-limits/config', description: 'Deprecated route path' }),
    sunsetDate: z.string().openapi({ example: '2026-09-30T00:00:00.000Z', description: 'ISO-8601 planned removal date' }),
    link: z.string().optional().openapi({ example: '/docs/api/deprecation-policy.md#current-deprecations', description: 'Migration or policy documentation URL' }),
    daysUntilSunset: z.number().int().openapi({ example: 93, description: 'Days until sunset; negative if already past sunset date' }),
  }).openapi({ description: 'A deprecated route entry with sunset metadata' })
);

registry.registerPath({
  method: 'get',
  path: '/api/admin/ban-store/status',
  summary: 'Ban store health',
  description:
    'Reports whether the global HybridBanStore is initialised (`available`) and whether it is ' +
    'currently serving bans from its in-memory fallback because Redis is unreachable (`usingFallback`).',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': successResponse(
      z.object({
        banStore: z.object({
          available: z.boolean().openapi({
            description: 'True once the global HybridBanStore has been initialised',
          }),
          usingFallback: z.boolean().openapi({
            description: 'True while bans are served from the in-memory fallback instead of Redis',
          }),
        }),
      }),
      {
        success: true,
        data: { banStore: { available: true, usingFallback: false } },
        meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
      },
      'Ban store status'
    ),
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '406': errorResponses['406'],
    '503': errorResponses['503'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/admin/deprecations',
  summary: 'List deprecated routes',
  description: 'Returns all registered deprecated routes with their sunset dates and computed daysUntilSunset. Past-sunset entries have negative daysUntilSunset.',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': {
      description: 'Deprecations list',
      content: {
        'application/json': {
          schema: z.object({
            success: z.literal(true),
            data: z.array(DeprecatedRouteEntry),
            meta: z.object({ timestamp: z.string() }),
          }),
          example: {
            success: true,
            data: [
              {
                route: '/api/rate-limits/config',
                sunsetDate: '2026-09-30T00:00:00.000Z',
                link: '/docs/api/deprecation-policy.md#current-deprecations',
                daysUntilSunset: 93,
              },
            ],
            meta: { timestamp: '2026-01-01T00:00:00.000Z' },
          },
        },
      },
    },
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '406': errorResponses['406'],
  },
});

// ── DLQ ───────────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/admin/dlq',
  summary: 'List dead-letter queue entries',
  description:
    'Lists dead-lettered deliveries. Each entry carries `error` (the first recorded failure cause, ' +
    'never overwritten) and `failureHistory` (every recorded failure, oldest first).',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      limit: z.string().optional().openapi({ example: '50' }),
      offset: z.string().optional().openapi({ example: '0' }),
      topic: z.string().optional(),
    }),
  },
  responses: {
    '200': {
      description: 'DLQ entries',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            success: true,
            data: {
              entries: [
                {
                  id: 'dlq_001',
                  topic: 'stream.created',
                  payload: { streamId: 'stream-abc123' },
                  error: 'RPC timeout',
                  attempts: 2,
                  firstFailedAt: '2026-01-01T00:00:00.000Z',
                  lastFailedAt: '2026-01-01T00:05:00.000Z',
                  failureHistory: [
                    {
                      error: 'RPC timeout',
                      attempt: 1,
                      failedAt: '2026-01-01T00:00:00.000Z',
                      source: 'enqueue',
                    },
                    {
                      error: 'signature mismatch',
                      attempt: 2,
                      failedAt: '2026-01-01T00:05:00.000Z',
                      source: 'replay',
                    },
                  ],
                },
              ],
              total: 1,
              limit: 50,
              offset: 0,
              has_more: false,
              suspendedTopics: [],
            },
            meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
          },
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '403': errorResponses['403'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/admin/dlq/{id}',
  summary: 'Get DLQ entry',
  description:
    'Fetches one dead-lettered delivery, including its full `failureHistory` and its first/last ' +
    'recorded causes. The history is append-only: a later attempt never replaces an earlier cause.',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.string() }) },
  responses: {
    '200': {
      description: 'DLQ entry',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            success: true,
            data: {
              entry: {
                id: 'dlq_001',
                topic: 'stream.created',
                payload: { streamId: 'stream-abc123' },
                error: 'RPC timeout',
                attempts: 2,
                firstFailedAt: '2026-01-01T00:00:00.000Z',
                lastFailedAt: '2026-01-01T00:05:00.000Z',
                failureHistory: [
                  {
                    error: 'RPC timeout',
                    attempt: 1,
                    failedAt: '2026-01-01T00:00:00.000Z',
                    source: 'enqueue',
                  },
                  {
                    error: 'signature mismatch',
                    attempt: 2,
                    failedAt: '2026-01-01T00:05:00.000Z',
                    source: 'replay',
                  },
                ],
              },
              failureHistory: [
                {
                  error: 'RPC timeout',
                  attempt: 1,
                  failedAt: '2026-01-01T00:00:00.000Z',
                  source: 'enqueue',
                },
                {
                  error: 'signature mismatch',
                  attempt: 2,
                  failedAt: '2026-01-01T00:05:00.000Z',
                  source: 'replay',
                },
              ],
              failureCount: 2,
              firstFailure: 'RPC timeout',
              latestFailure: 'signature mismatch',
              consumerSuspended: false,
              consecutiveFailures: 0,
            },
            meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
          },
        },
      },
    },
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '404': errorResponses['404'],
  },
});

registry.registerPath({
  method: 'delete',
  path: '/admin/dlq/{id}',
  summary: 'Delete DLQ entry',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: { params: z.object({ id: z.string() }) },
  responses: {
    '200': {
      description: 'Entry deleted',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            success: true,
            data: { message: 'DLQ entry removed', id: 'dlq_001' },
            meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
          },
        },
      },
    },
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '404': errorResponses['404'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/admin/dlq/{id}/replay',
  summary: 'Retry DLQ entry',
  description:
    'Replays a dead-lettered entry. The response echoes the entry’s `failureHistory` as stored ' +
    'after the call. When a retry is known to have failed, the reported cause is appended to that ' +
    'history — the original cause recorded in `entry.error` is never replaced.',
  tags: ['admin'],
  security: [{ bearerAuth: [] }],
  request: {
    params: z.object({ id: z.string() }),
    body: {
      required: false,
      content: {
        'application/json': {
          schema: z.object({
            failed: z.boolean().optional().openapi({ example: false }),
            error: z.string().optional().openapi({ example: 'signature mismatch' }),
          }),
          example: { failed: true, error: 'signature mismatch' },
        },
      },
    },
  },
  responses: {
    '200': {
      description: 'Retry queued',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            success: true,
            data: {
              message: 'DLQ entry replayed',
              id: 'dlq_001',
              topic: 'stream.created',
              failureHistory: [
                {
                  error: 'RPC timeout',
                  attempt: 1,
                  failedAt: '2026-01-01T00:00:00.000Z',
                  source: 'enqueue',
                },
              ],
            },
            meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
          },
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '404': errorResponses['404'],
  },
});

// ── Rate limits ───────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/api/rate-limits',
  summary: "Caller's current rate-limit status",
  tags: ['rate-limits'],
  responses: {
    '200': {
      description: 'Rate-limit status',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            limit: 100,
            remaining: 95,
            resetAt: '2026-01-01T00:01:00.000Z',
            windowMs: 60000,
          },
        },
      },
    },
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/api/rate-limits/config',
  summary: 'Active rate-limit config (admin)',
  tags: ['rate-limits'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': {
      description: 'Rate-limit config',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            ip: { windowMs: 60000, max: 100, enabled: true },
            apiKey: { windowMs: 60000, max: 200, enabled: true },
            admin: { windowMs: 60000, max: 50, enabled: true },
            source: 'default',
          },
        },
      },
    },
    '401': errorResponses['401'],
    '406': errorResponses['406'],
  },
});

registry.registerPath({
  method: 'put',
  path: '/api/rate-limits/config',
  summary: 'Update rate-limit config (admin)',
  tags: ['rate-limits'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            ip: z
              .object({
                windowMs: z.number().optional(),
                max: z.number().optional(),
                enabled: z.boolean().optional(),
              })
              .optional(),
            apiKey: z
              .object({
                windowMs: z.number().optional(),
                max: z.number().optional(),
                enabled: z.boolean().optional(),
              })
              .optional(),
            admin: z
              .object({
                windowMs: z.number().optional(),
                max: z.number().optional(),
                enabled: z.boolean().optional(),
              })
              .optional(),
          }),
          example: { ip: { max: 200 } },
        },
      },
    },
  },
  responses: {
    '200': {
      description: 'Updated config',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            message: 'Rate-limit config updated.',
            config: {
              ip: { windowMs: 60000, max: 200, enabled: true },
              apiKey: { windowMs: 60000, max: 200, enabled: true },
              admin: { windowMs: 60000, max: 50, enabled: true },
            },
          },
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '409': errorResponses['409'],
    '406': errorResponses['406'],
  },
});

// ── Internal indexer ──────────────────────────────────────────────────────────

/**
 * Known contract event topics — kept in sync with the on-chain Fluxora ABI.
 * Any topic not in this list is rejected at the ingest boundary.
 */
const CONTRACT_EVENT_TOPICS = [
  'stream.created',
  'stream.updated',
  'stream.cancelled',
  'stream.completed',
  'stream.funded',
  'stream.withdrawn',
] as const;

/**
 * Typed schema for a single ingest event.
 *
 * Security: `strictObject` rejects any keys not explicitly declared,
 * preventing forged or malformed shapes from reaching the store.
 */
const ContractEventSchema = registry.register(
  'ContractEventSchema',
  z
    .strictObject({
      eventId: z.string().min(1).openapi({
        description: 'Application-level deduplication key for this event.',
        example: 'evt-abc-001',
      }),
      ledger: z.number().int().nonnegative().openapi({
        description: 'Stellar ledger sequence number in which the event was emitted.',
        example: 512345,
      }),
      contractId: z.string().min(1).openapi({
        description: 'Soroban contract address that emitted the event.',
        example: 'CBIELTK6YBZJU5UP2WWQEQPMCSB5TTNBMMKVDPKA2QCMXGFQKQKJ4AB',
      }),
      topic: z.enum(CONTRACT_EVENT_TOPICS).openapi({
        description: 'Semantic event type; constrained to known Fluxora contract topics.',
        example: 'stream.created',
      }),
      txHash: z.string().min(1).openapi({
        description: 'Hash of the transaction that emitted this event.',
        example: 'a3f4b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3',
      }),
      txIndex: z.number().int().nonnegative().openapi({
        description: 'Position of the transaction within the ledger.',
        example: 0,
      }),
      operationIndex: z.number().int().nonnegative().openapi({
        description: 'Position of the operation within the transaction.',
        example: 0,
      }),
      eventIndex: z.number().int().nonnegative().openapi({
        description: 'Position of this event within the operation.',
        example: 0,
      }),
      payload: z.record(z.string(), z.unknown()).openapi({
        description:
          'Arbitrary chain-derived event data. Amount-like fields must be decimal strings.',
        example: {
          streamId: 'stream-abc123',
          depositAmount: '1000000.0000000',
          ratePerSecond: '0.0000116',
        },
      }),
      happenedAt: z.string().min(1).openapi({
        description: 'ISO-8601 close time of the ledger that included this event.',
        example: '2026-01-01T00:00:00.000Z',
      }),
      ledgerHash: z.string().min(1).openapi({
        description: 'Content hash of the ledger header, used for reorg detection.',
        example: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
      }),
    })
    .openapi({
      description:
        'A single contract event emitted on-chain. ' +
        'The `topic` field is constrained to the Fluxora topic enum; ' +
        'unknown topics are rejected. ' +
        'Unknown top-level keys are also rejected to prevent forged event shapes.',
    })
);

registry.registerPath({
  method: 'post',
  path: '/internal/indexer/contract-events',
  summary: 'Ingest contract event batch',
  description:
    'Accepts a batch of up to 100 typed contract events and persists them atomically. ' +
    'Each event must carry a known `topic` value from the Fluxora topic enum. ' +
    'Unknown top-level fields are rejected. ' +
    'Duplicate `eventId` values within a batch return 409. ' +
    'Cross-batch duplicates are silently absorbed (idempotent re-delivery).',
  tags: ['indexer'],
  security: [{ indexerWorkerToken: [] }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: z.object({
            events: z.array(ContractEventSchema).min(1).max(100).openapi({
              description: 'Array of 1-100 contract events to ingest.',
            }),
          }),
          examples: {
            streamCreated: {
              summary: 'Single stream.created event',
              value: {
                events: [
                  {
                    eventId: 'evt-abc-001',
                    ledger: 512345,
                    contractId: 'CBIELTK6YBZJU5UP2WWQEQPMCSB5TTNBMMKVDPKA2QCMXGFQKQKJ4AB',
                    topic: 'stream.created',
                    txHash: 'a3f4b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3',
                    txIndex: 0,
                    operationIndex: 0,
                    eventIndex: 0,
                    payload: {
                      streamId: 'stream-abc123',
                      depositAmount: '1000000.0000000',
                      ratePerSecond: '0.0000116',
                    },
                    happenedAt: '2026-01-01T00:00:00.000Z',
                    ledgerHash: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
                  },
                ],
              },
            },
            streamCancelled: {
              summary: 'Single stream.cancelled event',
              value: {
                events: [
                  {
                    eventId: 'evt-abc-002',
                    ledger: 512400,
                    contractId: 'CBIELTK6YBZJU5UP2WWQEQPMCSB5TTNBMMKVDPKA2QCMXGFQKQKJ4AB',
                    topic: 'stream.cancelled',
                    txHash: 'b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5',
                    txIndex: 1,
                    operationIndex: 0,
                    eventIndex: 0,
                    payload: { streamId: 'stream-abc123', reason: 'sender_cancelled' },
                    happenedAt: '2026-01-02T00:00:00.000Z',
                    ledgerHash: 'b1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6b1b2',
                  },
                ],
              },
            },
          },
        },
      },
    },
  },
  responses: {
    '200': {
      description: 'Batch persisted. Cross-batch duplicates are counted but do not cause errors.',
      content: {
        'application/json': {
          schema: successSchema(
            z.object({
              outcome: z.string().openapi({ example: 'persisted' }),
              insertedCount: z.number().int().openapi({ example: 1 }),
              duplicateCount: z.number().int().openapi({ example: 0 }),
              insertedEventIds: z.array(z.string()).openapi({ example: ['evt-abc-001'] }),
              duplicateEventIds: z.array(z.string()).openapi({ example: [] }),
            })
          ),
          example: {
            success: true,
            data: {
              outcome: 'persisted',
              insertedCount: 1,
              duplicateCount: 0,
              insertedEventIds: ['evt-abc-001'],
              duplicateEventIds: [],
            },
            meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
          },
        },
      },
    },
    '400': {
      description:
        'Validation error — missing required fields, unknown topic, extra keys, or empty batch.',
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          examples: {
            unknownTopic: {
              summary: 'Unknown topic value',
              value: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message:
                    'events.0.topic: Invalid enum value. Expected one of: stream.created | stream.updated | stream.cancelled | stream.completed | stream.funded | stream.withdrawn',
                },
              },
            },
            emptyBatch: {
              summary: 'Empty events array',
              value: {
                success: false,
                error: { code: 'VALIDATION_ERROR', message: 'events must not be empty' },
              },
            },
            extraKeys: {
              summary: 'Unknown extra field on event',
              value: {
                success: false,
                error: {
                  code: 'VALIDATION_ERROR',
                  message: "events.0: Unrecognized key(s) in object: 'unknownField'",
                },
              },
            },
          },
        },
      },
    },
    '401': errorResponses['401'],
    '409': {
      description: 'Intra-batch duplicate eventId.',
      content: {
        'application/json': {
          schema: ErrorEnvelope,
          example: {
            success: false,
            error: { code: 'CONFLICT', message: 'Duplicate eventId "evt-abc-001" within batch' },
          },
        },
      },
    },
    '413': errorResponseWithExample(
      'Payload too large',
      'PAYLOAD_TOO_LARGE',
      'Request payload exceeds the maximum allowed size'
    ),
    '429': errorResponses['429'],
    '503': errorResponses['503'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/internal/indexer/events',
  summary: 'List stored contract events',
  tags: ['indexer'],
  security: [{ indexerWorkerToken: [] }],
  request: {
    query: z.object({
      fromLedger: z.string().optional().openapi({
        description: 'Only return events at or after this ledger (inclusive lower bound). Non-negative integer.',
        example: '510000',
      }),
      toledger: z.string().optional().openapi({
        description: 'Only return events at or before this ledger (inclusive upper bound). Non-negative integer.',
        example: '520000',
      }),
      contractId: z.string().optional().openapi({
        description: 'Filter events by Soroban contract address.',
        example: 'CBIELTK6YBZJU5UP2WWQEQPMCSB5TTNBMMKVDPKA2QCMXGFQKQKJ4AB',
      }),
      topic: z.string().optional().openapi({
        description: 'Filter events by topic. One of: stream.created | stream.updated | stream.cancelled | stream.completed | stream.funded | stream.withdrawn.',
        example: 'stream.created',
      }),
      limit: z.string().optional().openapi({
        description: 'Maximum events to return (1–1000, default 100).',
        example: '100',
      }),
      offset: z.string().optional().openapi({
        description: 'Number of events to skip before returning results. Non-negative integer. Default 0.',
        example: '0',
      }),
    }),
  },
  responses: {
    '200': {
      description: 'Offset-paginated event list ordered by `ledger` ASC, `eventId` ASC.',
      content: {
        'application/json': {
          schema: successSchema(z.record(z.string(), z.unknown())),
          example: {
            success: true,
            data: {
              events: [
                {
                  eventId: 'evt-abc-001',
                  ledger: 512345,
                  contractId: 'CBIELTK6YBZJU5UP2WWQEQPMCSB5TTNBMMKVDPKA2QCMXGFQKQKJ4AB',
                  topic: 'stream.created',
                  txHash: 'a3f4b2c1d0e9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3',
                  txIndex: 0,
                  operationIndex: 0,
                  eventIndex: 0,
                  payload: { streamId: 'stream-abc123' },
                  happenedAt: '2026-01-01T00:00:00.000Z',
                  ledgerHash: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
                },
              ],
              total: 1,
              limit: 100,
              offset: 0,
            },
            meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
          },
        },
      },
    },
    '401': errorResponses['401'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/internal/indexer/events/replay',
  summary: 'Cursor-based event replay',
  tags: ['indexer'],
  security: [{ indexerWorkerToken: [] }],
  request: {
    query: z.object({
      afterEventId: z.string().optional().openapi({
        description: 'Exclusive cursor: only return events with an eventId strictly after this value in canonical (ledger ASC, eventId ASC) order. Omit to start from the beginning.',
      }),
      fromLedger: z.string().optional().openapi({
        description: 'Only return events at or after this ledger (inclusive lower bound). Non-negative integer.',
        example: '510000',
      }),
      toledger: z.string().optional().openapi({
        description: 'Only return events at or before this ledger (inclusive upper bound). Non-negative integer.',
        example: '520000',
      }),
      contractId: z.string().optional().openapi({
        description: 'Filter events by Soroban contract address.',
        example: 'CBIELTK6YBZJU5UP2WWQEQPMCSB5TTNBMMKVDPKA2QCMXGFQKQKJ4AB',
      }),
      topic: z.string().optional().openapi({
        description: 'Filter events by topic. One of: stream.created | stream.updated | stream.cancelled | stream.completed | stream.funded | stream.withdrawn.',
        example: 'stream.created',
      }),
      limit: z.string().optional().openapi({
        description: 'Maximum events to return (1–1000, default 100).',
        example: '100',
      }),
    }),
  },
  responses: {
    '200': {
      description: 'Cursor-paginated event page ordered by `ledger` ASC, `eventId` ASC.',
      content: {
        'application/json': {
          schema: successSchema(z.record(z.string(), z.unknown())),
          example: {
            success: true,
            data: {
              events: [
                {
                  eventId: 'evt-abc-002',
                  ledger: 512400,
                  contractId: 'CBIELTK6YBZJU5UP2WWQEQPMCSB5TTNBMMKVDPKA2QCMXGFQKQKJ4AB',
                  topic: 'stream.cancelled',
                  txHash: 'b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5',
                  txIndex: 1,
                  operationIndex: 0,
                  eventIndex: 0,
                  payload: { streamId: 'stream-abc123' },
                  happenedAt: '2026-01-02T00:00:00.000Z',
                  ledgerHash: 'b1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6b1b2c3d4e5f6b1b2',
                },
              ],
              hasMore: false,
              nextAfterEventId: null,
            },
            meta: { timestamp: '2026-01-01T00:00:00.000Z', requestId: 'req_abc123' },
          },
        },
      },
    },
    '401': errorResponses['401'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/internal/indexer/events/replay',
  summary: 'Trigger historical DB backfill',
  tags: ['indexer'],
  security: [{ bearerAuth: [] }],
  request: {
    body: {
      required: true,
      content: {
        'application/json': {
          schema: ReplayRequestOpenApiSchema,
        },
      },
    },
  },
  responses: {
    '202': {
      description: 'Replay accepted and running asynchronously.',
      content: {
        'application/json': {
          schema: successSchema(
            z.object({
              message: z.string(),
              status: ReplayProgressOpenApiSchema,
            })
          ),
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '409': errorResponses['409'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/internal/indexer/status',
  summary: 'Get current replay progress',
  tags: ['indexer'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': {
      description: 'Replay progress snapshot.',
      content: { 'application/json': { schema: successSchema(ReplayProgressOpenApiSchema) } },
    },
    '401': errorResponses['401'],
    '403': errorResponses['403'],
    '500': errorResponses['500'],
  },
});

// ── Webhooks ──────────────────────────────────────────────────────────────────

const webhookOffsetPaginationQuery = z.object({
  limit: z.string().regex(/^\d+$/).optional().openapi({
    description: `Maximum number of results to return (${MIN_PAGE_LIMIT}–${MAX_PAGE_LIMIT}, default ${DEFAULT_PAGE_LIMIT}).`,
    example: String(DEFAULT_PAGE_LIMIT),
  }),
  offset: z.string().regex(/^\d+$/).optional().openapi({
    description: 'Number of results to skip. Must be non-negative. Default 0.',
    example: '0',
  }),
});

registry.registerPath({
  method: 'get',
  path: '/internal/webhooks/deliveries',
  summary: 'List webhook deliveries',
  tags: ['webhooks'],
  security: [{ bearerAuth: [] }],
  request: {
    query: webhookOffsetPaginationQuery.extend({
      status: z.string().optional().openapi({
        description: 'Filter deliveries by status.',
      }),
    }),
  },
  responses: {
    '200': successResponse(
      z.object({
        total: z.number(),
        limit: z.number(),
        offset: z.number(),
        deliveries: z.array(z.object({
          id: z.string(),
          deliveryId: z.string(),
          eventId: z.string(),
          eventType: z.string(),
          status: z.string(),
          attemptCount: z.number(),
          createdAt: z.string(),
          updatedAt: z.string(),
        })),
      }),
      {
        success: true,
        data: {
          total: 1,
          limit: DEFAULT_PAGE_LIMIT,
          offset: 0,
          deliveries: [{
            id: 'delivery_001',
            deliveryId: 'deliv_001',
            eventId: 'event_001',
            eventType: 'stream.created',
            status: 'delivered',
            attemptCount: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:01.000Z',
          }],
        },
        meta: { timestamp: '2026-01-01T00:00:01.000Z', requestId: 'req_abc123' },
      },
      'Paginated webhook deliveries'
    ),
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '403': errorResponses['403'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/internal/webhooks/dlq',
  summary: 'List webhook dead-letter queue items',
  tags: ['webhooks'],
  security: [{ bearerAuth: [] }],
  request: { query: webhookOffsetPaginationQuery },
  responses: {
    '200': successResponse(
      z.object({
        total: z.number(),
        limit: z.number(),
        offset: z.number(),
        items: z.array(z.object({
          id: z.string(),
          deliveryId: z.string(),
          eventId: z.string(),
          eventType: z.string(),
          endpointUrl: z.string(),
          failureReason: z.string(),
          attemptCount: z.number(),
          createdAt: z.string(),
          processedAt: z.string().nullable(),
        })),
      }),
      {
        success: true,
        data: {
          total: 1,
          limit: DEFAULT_PAGE_LIMIT,
          offset: 0,
          items: [{
            id: 'dlq_001',
            deliveryId: 'deliv_001',
            eventId: 'event_001',
            eventType: 'stream.created',
            endpointUrl: 'https://receiver.example/webhooks',
            failureReason: 'Receiver returned 500',
            attemptCount: 3,
            createdAt: '2026-01-01T00:00:00.000Z',
            processedAt: null,
          }],
        },
        meta: { timestamp: '2026-01-01T00:00:01.000Z', requestId: 'req_abc123' },
      },
      'Paginated webhook dead-letter queue items'
    ),
    '400': errorResponses['400'],
    '401': errorResponses['401'],
    '403': errorResponses['403'],
  },
});

registry.registerPath({
  method: 'get',
  path: '/internal/webhooks/circuit-breakers',
  summary: 'Inspect a webhook receiver circuit breaker',
  description:
    'Returns the receiver circuit state, whether deliveries are paused, the pause reason, and the latest time the pause may end. With no endpointUrl, returns an empty states array and an explanatory note.',
  tags: ['webhooks'],
  security: [{ bearerAuth: [] }],
  request: {
    query: z.object({
      endpointUrl: z.string().optional().openapi({
        example: 'https://receiver.example/webhooks',
        description: 'Receiver URL to inspect. Omit to receive an empty states list.',
      }),
    }),
  },
  responses: {
    '200': successResponse(
      z.object({
        total: z.number(),
        states: z.array(z.object({
          endpointUrl: z.string(),
          state: z.enum(['closed', 'open', 'half-open']),
          paused: z.boolean(),
          reason: z.enum([
            'deliveries-allowed',
            'failure-threshold',
            'reset-elapsed',
            'half-open-probe-in-flight',
          ]),
          consecutiveFailures: z.number(),
          failureCount: z.number(),
          threshold: z.number(),
          resetMs: z.number(),
          lastFailureTime: z.string().nullable(),
          resumeAt: z.string().nullable(),
          nextAttemptTime: z.string().nullable(),
        })),
        note: z.string().optional(),
        observedAt: z.string().optional(),
      }),
      {
        success: true,
        data: {
          total: 1,
          states: [{
            endpointUrl: 'https://receiver.example/webhooks',
            state: 'open',
            paused: true,
            reason: 'failure-threshold',
            consecutiveFailures: 4,
            failureCount: 4,
            threshold: 4,
            resetMs: 300000,
            lastFailureTime: '2023-11-14T22:13:20.003Z',
            resumeAt: '2023-11-14T22:18:20.003Z',
            nextAttemptTime: '2023-11-14T22:18:20.003Z',
          }],
          observedAt: '2023-11-14T22:14:20.003Z',
        },
        meta: { timestamp: '2023-11-14T22:14:20.003Z', requestId: 'req_abc123' },
      },
    ),
    '400': errorResponseWithExample(
      'Invalid endpointUrl query parameter',
      'INVALID_ENDPOINT_URL',
      'endpointUrl must be a string'
    ),
    '401': errorResponses['401'],
    '403': errorResponses['403'],
  },
});

registry.registerPath({
  method: 'post',
  path: '/internal/webhooks/receive',
  summary: 'Receive and verify an inbound Fluxora webhook',
  tags: ['webhooks'],
  request: {
    headers: z.object({
      'x-fluxora-delivery-id': z
        .string()
        .openapi({ description: 'Stable delivery ID for deduplication' }),
      'x-fluxora-timestamp': z.string().openapi({ description: 'Unix timestamp in seconds' }),
      'x-fluxora-signature': z.string().openapi({ description: 'HMAC-SHA256 hex signature' }),
      'x-fluxora-event': z.string().optional().openapi({ example: 'stream.created' }),
    }),
    body: {
      required: true,
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
    },
  },
  responses: {
    '200': {
      description: 'Webhook verified and accepted',
      content: {
        'application/json': {
          schema: z.object({
            ok: z.literal(true),
            deliveryId: z.string().openapi({ example: 'del_01HXYZ', description: 'Echoed delivery ID' }),
            eventType: z.string().nullable().openapi({ example: 'stream.created' }),
            event: z.record(z.string(), z.unknown()).nullable().openapi({ description: 'Parsed event payload' }),
          }),
          example: {
            ok: true,
            deliveryId: 'del_01HXYZ',
            eventType: 'stream.created',
            event: { streamId: 'stream-abc123', amount: '1000000.0000000' },
          },
        },
      },
    },
    '400': errorResponses['400'],
    '401': errorResponseWithExample(
      'Invalid signature or missing required headers',
      'UNAUTHORIZED',
      'Webhook signature verification failed'
    ),
    '409': {
      description: 'Duplicate delivery — already processed this delivery ID',
      content: {
        'application/json': {
          schema: z.object({
            error: z.literal('duplicate_delivery'),
            message: z.string(),
            deliveryId: z.string(),
          }),
          example: {
            error: 'duplicate_delivery',
            message: 'Duplicate delivery id',
            deliveryId: 'del_01HXYZ',
          },
        },
      },
    },
    '413': errorResponseWithExample(
      'Payload too large (> 1 MB)',
      'PAYLOAD_TOO_LARGE',
      'Request payload exceeds the maximum allowed size'
    ),
  },
});

registry.registerPath({
  method: 'post',
  path: '/internal/webhooks/queue',
  summary: 'Queue a webhook delivery',
  tags: ['webhooks'],
  request: {
    body: {
      required: true,
      content: { 'application/json': { schema: z.record(z.string(), z.unknown()) } },
    },
  },
  responses: {
    '200': {
      description: 'Queued',
      content: {
        'application/json': {
          schema: z.record(z.string(), z.unknown()),
          example: {
            ok: true,
            outboxId: 'out_01HXYZ',
            message: 'Webhook queued for delivery',
          },
        },
      },
    },
    '400': errorResponses['400'],
  },
});

// ── Metrics ───────────────────────────────────────────────────────────────────

registry.registerPath({
  method: 'get',
  path: '/metrics',
  summary: 'Prometheus metrics',
  description:
    'Returns Prometheus-format metrics for scraping. Protected by Bearer token authorization using ADMIN_API_KEY or an authorized JWT token with admin/data-protection-officer role. Unauthorised requests are refused and logged.',
  tags: ['observability'],
  security: [{ bearerAuth: [] }],
  responses: {
    '200': {
      description: 'Prometheus text format',
      content: {
        'text/plain': {
          schema: z.string(),
          example:
            '# HELP http_requests_total Total HTTP requests\n' +
            '# TYPE http_requests_total counter\n' +
            'http_requests_total{method="GET",path="/health"} 42\n',
        },
      },
    },
    '401': {
      description: 'Unauthorized — missing or invalid Bearer authorization scheme/token',
    },
    '403': {
      description: 'Forbidden — invalid admin credentials or insufficient role',
    },
    '503': {
      description: 'Service Unavailable — admin API / ADMIN_API_KEY is not configured',
    },
  },
});

// ── Generator ─────────────────────────────────────────────────────────────────

/**
 * Build and return the complete OpenAPI 3.1 document.
 *
 * This function is **intentionally free of runtime-reloadable configuration**.
 * It reads only from:
 *   - The module-level `registry` (statically populated at import time)
 *   - Hardcoded Zod schemas and string literals
 *
 * It does NOT read feature flags (`getFlags`, `isEnabled`), environment
 * variables, or any other state modified by `reloadFlags()` / SIGHUP.
 *
 * Because of this, the cache in `src/routes/docs.ts` is correctly
 * process-lifetime — invalidating it on config reloads would be wasted work.
 *
 * ⚠️  FUTURE CONTRIBUTORS — if you add feature-flag-gated content here
 * (e.g. `if (isEnabled('some-flag', 'system')) registry.registerPath(...)`)
 * you MUST update `src/routes/docs.ts` to call `resetSpecCache()` after each
 * successful `reloadFlags()` call, and update `src/routes/docs.test.ts` to
 * cover the dynamic path. See the module-level comment in docs.ts for the
 * full checklist.
 *
 * Called once on first `/openapi.json` request; the result is cached by
 * `getSpec()` in the docs route for the remainder of the process lifetime.
 */
export function buildOpenApiSpec(): Record<string, unknown> {
  const generator = new OpenApiGeneratorV31(registry.definitions);
  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Fluxora Backend API',
      version: '0.2.0',
      description:
        'REST API and WebSocket protocol for the Fluxora treasury streaming protocol on Stellar.\n\n' +
        '### WebSocket Protocol\n' +
        'Fluxora exposes real-time stream updates on the WebSocket endpoint `/ws/streams` (Switching Protocols upgrade).\n' +
        'Clients can connect and send JSON control frames over the open channel. ' +
        'See components `WebSocketSubscribeMessage`, `WebSocketUnsubscribeMessage`, and `WebSocketSubscriptionFilter` for client payload schemas.\n\n' +
        '### Content Negotiation\n' +
        'The API only produces `application/json`. The supported `Accept` media ranges are ' +
        '`application/json`, `application/*`, `application/*+json` (vendor JSON subtypes), and `*/*`. ' +
        'A request whose `Accept` header cannot be satisfied by any of these — or that disallows them ' +
        'with `q=0` — is rejected with `406 Not Acceptable` and the standard error envelope.\n\n' +
        'Covers stream CRUD, health, admin, indexer ingestion, webhook delivery, and observability.',
      contact: {
        name: 'Fluxora Engineering',
        url: 'https://github.com/Fluxora-Org/Fluxora-Backend',
      },
      license: { name: 'MIT' },
    },
    servers: [{ url: 'http://localhost:3000', description: 'Local development' }],
    tags: [
      { name: 'meta', description: 'API metadata' },
      { name: 'health', description: 'Liveness and readiness probes' },
      { name: 'streams', description: 'Treasury stream CRUD' },
      { name: 'auth', description: 'Session / JWT issuance' },
      { name: 'audit', description: 'Audit log' },
      { name: 'privacy', description: 'PII policy and retention' },
      { name: 'admin', description: 'Admin operations (pause, reindex, API keys, DLQ)' },
      { name: 'rate-limits', description: 'Rate-limit status and config' },
      { name: 'indexer', description: 'Internal indexer worker endpoints' },
      { name: 'webhooks', description: 'Webhook receive and queue' },
      { name: 'observability', description: 'Metrics' },
    ],
  }) as unknown as Record<string, unknown>;
}
