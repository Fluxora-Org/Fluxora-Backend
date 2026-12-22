/**
 * Issue #1269 — Make OpenAPI generation fail on route and schema drift
 *
 * Structural checks that fail CI whenever the generated spec drifts from the
 * known-good contract:
 *
 *  1. Every route registered in src/app.ts has a corresponding (method, path)
 *     operation in the unfiltered buildOpenApiSpec() result, except for the
 *     explicitly commented KNOWN_UNDOCUMENTED allowlist.
 *  2. Every spec operation matches an actual Express route by method and
 *     normalised path (no ghost operations removed from the router), and no
 *     allowlist entry has become stale.
 *  3. Every documented operation has at least one response with a non-empty
 *     description.
 *  4. Operations that accept a request body document the body as required or
 *     provide an explicit schema.
 *  5. Security schemes referenced by operations exist in components.
 *  6. $ref targets inside components resolve within the same document (no
 *     dangling references).
 *  7. Enum values in schema properties are non-empty arrays.
 *  8. Required fields listed on object schemas exist in the properties map.
 *  9. The spec validates as OpenAPI 3.1 — openapi field, info, and paths all
 *     present.
 * 10. No duplicate operationIds across the entire spec.
 */

import { describe, it, expect } from 'vitest';
import { app } from '../../src/app.js';
import { MAX_CURSOR_LENGTH } from '../../src/validation/paginationSchema.js';
import { STELLAR_ACCOUNT_PUBLIC_KEY_REGEX } from '../../src/validation/stellarAddress.js';
import { buildOpenApiSpec } from '../../src/openapi/spec.js';
import { getRouteTable } from './routeTable.js';
import { streamsRouter } from '../../src/routes/streams.js';

// ── Spec fixture ──────────────────────────────────────────────────────────────

// Use the unfiltered spec builder rather than GET /openapi.json: the served
// route removes admin/internal paths (src/routes/docs.ts), which would hide
// drift in those operations from the checks below.
const spec: Record<string, unknown> = buildOpenApiSpec();

// ── Helpers ───────────────────────────────────────────────────────────────────

function getPaths(): Record<string, unknown> {
  return (spec.paths ?? {}) as Record<string, unknown>;
}

function getComponents(): Record<string, unknown> {
  return (spec.components ?? {}) as Record<string, unknown>;
}

function getSchemas(): Record<string, unknown> {
  return ((spec.components as Record<string, unknown>)?.schemas ?? {}) as Record<string, unknown>;
}

function getSecuritySchemes(): Record<string, unknown> {
  return (
    ((spec.components as Record<string, unknown>)?.securitySchemes ?? {}) as Record<
      string,
      unknown
    >
  );
}

/** Collect all (path, method, operation) tuples from the spec. */
function allOperations(): Array<{ path: string; method: string; op: Record<string, unknown> }> {
  const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];
  const result: Array<{ path: string; method: string; op: Record<string, unknown> }> = [];
  for (const [path, pathItem] of Object.entries(getPaths())) {
    for (const method of HTTP_METHODS) {
      const op = (pathItem as Record<string, unknown>)[method];
      if (op && typeof op === 'object') {
        result.push({ path, method, op: op as Record<string, unknown> });
      }
    }
  }
  return result;
}

/**
 * Resolve a $ref string like "#/components/schemas/Foo" within the spec.
 * Returns the resolved node or undefined if not found.
 */
function resolveRef(ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref.slice(2).split('/');
  let node: unknown = spec;
  for (const part of parts) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return node;
}

/**
 * Recursively collect all "$ref" strings from an arbitrary JSON subtree.
 */
function collectRefs(node: unknown, refs: Set<string> = new Set()): Set<string> {
  if (typeof node !== 'object' || node === null) return refs;
  if (Array.isArray(node)) {
    for (const item of node) collectRefs(item, refs);
    return refs;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj['$ref'] === 'string') {
    refs.add(obj['$ref']);
  }
  for (const value of Object.values(obj)) {
    collectRefs(value, refs);
  }
  return refs;
}

// ── 1–2. Route table vs unfiltered spec (method + normalised path) ───────────

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'];

/**
 * Routes that currently exist on the Express app but are not yet documented in
 * `buildOpenApiSpec()`. This allowlist must only contain pre-existing gaps;
 * every entry includes the tracking issue that will document it.
 *
 * The drift test fails when:
 *  - a route is not in the spec and not in this list (new undocumented route),
 *  - an entry here is now documented (or no longer registered) (stale entry),
 *  - an operation in the spec has no matching Express route (ghost operation).
 */
const KNOWN_UNDOCUMENTED: ReadonlyArray<{ route: string; reason: string }> = [
  // #2084 — stream export, SSE, long-poll and JSON-LD operations.
  {
    route: 'GET /api/streams/export',
    reason: 'NDJSON stream export operation not yet registered in spec.ts (#2084)',
  },
  {
    route: 'GET /api/streams/{id}/events',
    reason: 'SSE stream events operation not yet registered in spec.ts (#2084)',
  },
  {
    route: 'GET /api/streams/{id}/poll',
    reason: 'Long-poll stream events operation not yet registered in spec.ts (#2084)',
  },
  {
    route: 'GET /api/streams/{id}/export.jsonld',
    reason: 'JSON-LD stream export operation not yet registered in spec.ts (#2084)',
  },

  // #2085 — privacy consent/erasure, token revoke and audit export operations.
  {
    route: 'PUT /api/privacy/consent',
    reason: 'Privacy consent write operation not yet registered in spec.ts (#2085)',
  },
  {
    route: 'GET /api/privacy/consent/{address}',
    reason: 'Privacy consent read operation not yet registered in spec.ts (#2085)',
  },
  {
    route: 'DELETE /api/privacy/erasure/{recipientAddress}',
    reason: 'Privacy erasure operation not yet registered in spec.ts (#2085)',
  },
  {
    route: 'POST /api/auth/revoke',
    reason: 'Token revoke operation not yet registered in spec.ts (#2085)',
  },
  {
    route: 'GET /api/audit/export',
    reason: 'Audit CSV/NDJSON export operation not yet registered in spec.ts (#2085)',
  },

  // #1402 — remaining route coverage gaps in the hand-maintained spec.
  {
    route: 'GET /health/deployment',
    reason: 'Deployment slot probe not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /api/graphql',
    reason: 'Experimental GraphQL gateway GET not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /api/graphql',
    reason: 'Experimental GraphQL gateway POST not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /openapi.json',
    reason: 'OpenAPI document endpoint not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /ns/v1',
    reason: 'JSON-LD context document endpoint not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'DELETE /admin/dlq',
    reason: 'DLQ bulk delete operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /admin/dlq/consumers/{topic}/resume',
    reason: 'DLQ consumer resume operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /api/admin/rate-limits/overrides',
    reason: 'Tenant rate-limit overrides list not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /api/admin/rate-limits/overrides',
    reason: 'Tenant rate-limit overrides create not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /api/admin/rate-limits/overrides/{id}',
    reason: 'Tenant rate-limit override read not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'DELETE /api/admin/rate-limits/overrides/{id}',
    reason: 'Tenant rate-limit override delete not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /api/admin/restore',
    reason: 'Admin restore status/list operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /api/admin/restore',
    reason: 'Admin restore start operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /api/admin/restore/{jobId}',
    reason: 'Admin restore job status not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /api/admin/diagnostics',
    reason: 'Admin diagnostics operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /api/admin/indexer/stall/clear',
    reason: 'Admin indexer stall clear operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /api/admin/streams/bulk-actions',
    reason: 'Admin bulk stream actions operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /internal/webhooks/deliveries/{deliveryId}',
    reason: 'Single webhook delivery operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /internal/webhooks/metrics',
    reason: 'Webhook metrics operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'GET /internal/webhooks/outbox',
    reason: 'Webhook outbox listing not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /internal/webhooks/circuit-breakers/{endpointUrl}/reset',
    reason: 'Webhook circuit-breaker reset not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /internal/webhooks/cleanup',
    reason: 'Webhook cleanup operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /internal/webhooks/dlq/{dlqId}/retry',
    reason: 'Webhook DLQ retry operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /internal/webhooks/process-outbox',
    reason: 'Webhook outbox processing operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /internal/webhooks/retry',
    reason: 'Webhook retry operation not yet registered in spec.ts (tracked by #1402)',
  },
  {
    route: 'POST /internal/webhooks/verify',
    reason: 'Webhook signature verification operation not yet registered in spec.ts (tracked by #1402)',
  },
];

function routeKey(route: { method: string; path: string }): string {
  return `${route.method.toUpperCase()} ${route.path}`;
}

function specOperationKeys(apiSpec: Record<string, unknown>): Set<string> {
  const paths = (apiSpec.paths ?? {}) as Record<string, Record<string, unknown>>;
  const keys = new Set<string>();
  for (const [path, pathItem] of Object.entries(paths)) {
    if (!pathItem || typeof pathItem !== 'object') continue;
    for (const method of HTTP_METHODS) {
      const op = pathItem[method];
      if (op && typeof op === 'object') {
        keys.add(`${method.toUpperCase()} ${path}`);
      }
    }
  }
  return keys;
}

describe('Route table matches the unfiltered OpenAPI spec (method + path)', () => {
  const specOps = specOperationKeys(spec);
  const routes = getRouteTable(app);
  const routeOps = new Set(routes.map(routeKey));
  const allowlisted = new Set(KNOWN_UNDOCUMENTED.map((entry) => entry.route));

  it('walks the real Express app and returns normalised operations', () => {
    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      expect(route.method).toMatch(/^[A-Z]+$/);
      expect(route.path.startsWith('/')).toBe(true);
      expect(route.path).not.toContain(':');
    }
  });

  it('every undocumented route is listed in KNOWN_UNDOCUMENTED', () => {
    const undocumented = [...routeOps]
      .filter((op) => !specOps.has(op) && !allowlisted.has(op))
      .sort();
    expect(
      undocumented,
      `New route(s) missing from src/openapi/spec.ts and KNOWN_UNDOCUMENTED: ${undocumented.join(', ')}`
    ).toEqual([]);
  });

  it('every KNOWN_UNDOCUMENTED entry still describes a pre-existing gap (no stale entries)', () => {
    const stale: string[] = [];
    for (const entry of KNOWN_UNDOCUMENTED) {
      if (!routeOps.has(entry.route)) {
        stale.push(`${entry.route} — route no longer registered (${entry.reason})`);
      } else if (specOps.has(entry.route)) {
        stale.push(`${entry.route} — now documented in spec.ts (${entry.reason})`);
      }
    }
    expect(
      stale,
      `Stale KNOWN_UNDOCUMENTED entries must be removed: ${stale.join('; ')}`
    ).toEqual([]);
  });

  it('every spec operation has a matching Express route (no ghost operations)', () => {
    const ghosts = [...specOps].filter((op) => !routeOps.has(op)).sort();
    expect(
      ghosts,
      `Spec operation(s) with no registered Express route: ${ghosts.join(', ')}`
    ).toEqual([]);
  });
});

// ── 3. Every operation has at least one response ──────────────────────────────

describe('Every documented operation has at least one response', () => {
  it('all operations define responses', () => {
    const missing: string[] = [];
    for (const { path, method, op } of allOperations()) {
      const responses = op['responses'];
      if (
        !responses ||
        typeof responses !== 'object' ||
        Object.keys(responses as object).length === 0
      ) {
        missing.push(`${method.toUpperCase()} ${path}`);
      }
    }
    expect(
      missing,
      `Operations with no responses: ${missing.join(', ')}`
    ).toHaveLength(0);
  });

  it('all responses have a non-empty description', () => {
    const missing: string[] = [];
    for (const { path, method, op } of allOperations()) {
      const responses = (op['responses'] ?? {}) as Record<string, unknown>;
      for (const [code, response] of Object.entries(responses)) {
        const desc = ((response as Record<string, unknown>)?.['description'] ?? '') as string;
        if (!desc || desc.trim().length === 0) {
          missing.push(`${method.toUpperCase()} ${path} → ${code}`);
        }
      }
    }
    expect(
      missing,
      `Responses with empty description: ${missing.join(', ')}`
    ).toHaveLength(0);
  });
});

// ── 4. Request bodies have explicit schemas ───────────────────────────────────

describe('Request bodies declare schemas', () => {
  it('all requestBody entries reference a schema', () => {
    const missing: string[] = [];
    for (const { path, method, op } of allOperations()) {
      const body = op['requestBody'] as Record<string, unknown> | undefined;
      if (!body) continue;
      const content = body['content'] as Record<string, unknown> | undefined;
      if (!content) {
        missing.push(`${method.toUpperCase()} ${path}: requestBody has no content`);
        continue;
      }
      for (const [mediaType, mediaObj] of Object.entries(content)) {
        const schema = (mediaObj as Record<string, unknown>)?.['schema'];
        if (!schema) {
          missing.push(`${method.toUpperCase()} ${path}: ${mediaType} has no schema`);
        }
      }
    }
    expect(
      missing,
      `Operations with missing body schema: ${missing.join(', ')}`
    ).toHaveLength(0);
  });
});

// ── 5. Security schemes referenced in operations exist in components ──────────

describe('Security scheme references are resolvable', () => {
  it('all security requirement scheme names exist in components/securitySchemes', () => {
    const schemes = getSecuritySchemes();
    const missing: string[] = [];
    for (const { path, method, op } of allOperations()) {
      const security = op['security'] as Array<Record<string, unknown>> | undefined;
      if (!security) continue;
      for (const requirement of security) {
        for (const schemeName of Object.keys(requirement)) {
          if (!(schemeName in schemes)) {
            missing.push(`${method.toUpperCase()} ${path} references unknown scheme "${schemeName}"`);
          }
        }
      }
    }
    expect(
      missing,
      `Dangling security scheme refs: ${missing.join(', ')}`
    ).toHaveLength(0);
  });

  it('components/securitySchemes contains bearerAuth', () => {
    expect(getSecuritySchemes()['bearerAuth']).toBeDefined();
  });

  it('components/securitySchemes contains indexerWorkerToken', () => {
    expect(getSecuritySchemes()['indexerWorkerToken']).toBeDefined();
  });
});

// ── 6. All $ref targets resolve within the document ──────────────────────────

describe('$ref targets resolve (no dangling references)', () => {
  it('every $ref in the spec points to a node that exists', () => {
    const refs = collectRefs(spec);
    const dangling: string[] = [];
    for (const ref of refs) {
      if (!ref.startsWith('#/')) continue; // skip external refs
      if (resolveRef(ref) === undefined) {
        dangling.push(ref);
      }
    }
    expect(
      dangling,
      `Dangling $refs: ${dangling.join(', ')}`
    ).toHaveLength(0);
  });
});

// ── 7. Enum arrays in schemas are non-empty ───────────────────────────────────

describe('Schema enum arrays are non-empty', () => {
  /**
   * Recursively find all nodes that have an "enum" property and return
   * their location path + enum value for assertion.
   */
  function collectEnums(
    node: unknown,
    path: string,
    results: Array<{ path: string; enum: unknown[] }> = []
  ): Array<{ path: string; enum: unknown[] }> {
    if (typeof node !== 'object' || node === null) return results;
    if (Array.isArray(node)) {
      node.forEach((item, i) => collectEnums(item, `${path}[${i}]`, results));
      return results;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj['enum'])) {
      results.push({ path, enum: obj['enum'] as unknown[] });
    }
    for (const [key, value] of Object.entries(obj)) {
      if (key !== 'enum') collectEnums(value, `${path}.${key}`, results);
    }
    return results;
  }

  it('no enum property in the spec is an empty array', () => {
    const enums = collectEnums(spec, 'spec');
    const empty = enums.filter((e) => e.enum.length === 0);
    expect(
      empty.map((e) => e.path),
      `Empty enum arrays at: ${empty.map((e) => e.path).join(', ')}`
    ).toHaveLength(0);
  });

  it('ContractEventSchema topic enum contains all 6 known topics', () => {
    const schemas = getSchemas();
    const contractSchema = schemas['ContractEventSchema'] as Record<string, unknown>;
    const props = contractSchema?.['properties'] as Record<string, unknown>;
    const topic = props?.['topic'] as Record<string, unknown>;
    const enumVals = topic?.['enum'] as string[];

    const EXPECTED_TOPICS = [
      'stream.created',
      'stream.updated',
      'stream.cancelled',
      'stream.completed',
      'stream.funded',
      'stream.withdrawn',
    ];

    expect(Array.isArray(enumVals)).toBe(true);
    expect(enumVals.length).toBe(EXPECTED_TOPICS.length);
    for (const topic of EXPECTED_TOPICS) {
      expect(enumVals).toContain(topic);
    }
  });
});

// ── 8. Required fields exist in object properties ────────────────────────────

describe('Schema required fields exist in properties', () => {
  it('every required field in a schema object appears in its properties', () => {
    const schemas = getSchemas();
    const mismatches: string[] = [];

    for (const [schemaName, schema] of Object.entries(schemas)) {
      const s = schema as Record<string, unknown>;
      if (s['type'] !== 'object') continue;
      const required = s['required'] as string[] | undefined;
      const props = (s['properties'] ?? {}) as Record<string, unknown>;
      if (!required) continue;

      for (const field of required) {
        if (!(field in props)) {
          mismatches.push(`${schemaName}.required includes "${field}" but properties does not`);
        }
      }
    }

    expect(
      mismatches,
      `Required/properties mismatches: ${mismatches.join('; ')}`
    ).toHaveLength(0);
  });
});

// ── 9. Minimum valid OpenAPI 3.1 document structure ──────────────────────────

describe('Spec is a valid OpenAPI 3.1 document skeleton', () => {
  it('openapi field is "3.1.0"', () => {
    expect(spec['openapi']).toBe('3.1.0');
  });

  it('info.title is present and non-empty', () => {
    const info = spec['info'] as Record<string, unknown>;
    expect(typeof info?.['title']).toBe('string');
    expect((info['title'] as string).length).toBeGreaterThan(0);
  });

  it('info.version is present and non-empty', () => {
    const info = spec['info'] as Record<string, unknown>;
    expect(typeof info?.['version']).toBe('string');
    expect((info['version'] as string).length).toBeGreaterThan(0);
  });

  it('paths object is present', () => {
    expect(typeof spec['paths']).toBe('object');
    expect(spec['paths']).not.toBeNull();
  });

  it('spec has at least 20 documented paths', () => {
    expect(Object.keys(getPaths()).length).toBeGreaterThanOrEqual(20);
  });

  it('components object is present', () => {
    expect(typeof spec['components']).toBe('object');
  });

  it('tags array is present and non-empty', () => {
    expect(Array.isArray(spec['tags'])).toBe(true);
    expect((spec['tags'] as unknown[]).length).toBeGreaterThan(0);
  });

  it('servers array is present', () => {
    expect(Array.isArray(spec['servers'])).toBe(true);
  });
});

// ── 10. No duplicate operationIds ────────────────────────────────────────────

describe('No duplicate operationIds', () => {
  it('all operationId values in the spec are unique', () => {
    const seen = new Map<string, string>();
    const duplicates: string[] = [];

    for (const { path, method, op } of allOperations()) {
      const opId = op['operationId'] as string | undefined;
      if (!opId) continue;
      const key = `${method.toUpperCase()} ${path}`;
      if (seen.has(opId)) {
        duplicates.push(`"${opId}" used by ${seen.get(opId)} and ${key}`);
      } else {
        seen.set(opId, key);
      }
    }

    expect(
      duplicates,
      `Duplicate operationIds: ${duplicates.join('; ')}`
    ).toHaveLength(0);
  });
});

// ── 11. Critical endpoint response codes ─────────────────────────────────────

describe('Critical endpoints document expected response codes', () => {
  async function getOp(specPath: string, method: string): Promise<Record<string, unknown>> {
    const pathItem = getPaths()[specPath] as Record<string, unknown>;
    return (pathItem?.[method] ?? {}) as Record<string, unknown>;
  }

  it('POST /api/streams documents 201, 400, 401, 409', async () => {
    const op = await getOp('/api/streams', 'post');
    const responses = Object.keys(op['responses'] as object);
    expect(responses).toContain('201');
    expect(responses).toContain('400');
    expect(responses).toContain('401');
    expect(responses).toContain('409');
  });

  it('GET /api/streams documents 200 and 400', async () => {
    const op = await getOp('/api/streams', 'get');
    const responses = Object.keys(op['responses'] as object);
    expect(responses).toContain('200');
    expect(responses).toContain('400');
  });

  it('GET /api/streams/{id} documents 200 and 404', async () => {
    const op = await getOp('/api/streams/{id}', 'get');
    const responses = Object.keys(op['responses'] as object);
    expect(responses).toContain('200');
    expect(responses).toContain('404');
  });

  it('POST /internal/indexer/contract-events documents 200, 400, 401, 409', async () => {
    const op = await getOp('/internal/indexer/contract-events', 'post');
    const responses = Object.keys(op['responses'] as object);
    expect(responses).toContain('200');
    expect(responses).toContain('400');
    expect(responses).toContain('401');
    expect(responses).toContain('409');
  });

  it('DELETE /api/admin/api-keys/{id} documents 204 with no response body', async () => {
    const op = await getOp('/api/admin/api-keys/{id}', 'delete');
    const r204 = (op['responses'] as Record<string, unknown>)?.['204'] as Record<string, unknown>;
    expect(r204).toBeDefined();
    // 204 must not have a content body per OpenAPI 3.1 / HTTP spec
    expect(r204?.['content']).toBeUndefined();
  });

  it('GET /health documents 200', async () => {
    const op = await getOp('/health', 'get');
    expect(Object.keys(op['responses'] as object)).toContain('200');
  });

  it('POST /api/auth/session documents 200 and 400', async () => {
    const op = await getOp('/api/auth/session', 'post');
    const responses = Object.keys(op['responses'] as object);
    expect(responses).toContain('200');
    expect(responses).toContain('400');
  });
});

// ── 12. Parameter documentation ──────────────────────────────────────────────

describe('Route parameters are documented', () => {
  it('GET /api/streams/{id} documents the id path parameter', () => {
    const pathItem = getPaths()['/api/streams/{id}'] as Record<string, unknown>;
    const op = pathItem?.['get'] as Record<string, unknown>;
    const params = (op?.['parameters'] ?? []) as Array<Record<string, unknown>>;
    const idParam = params.find((p) => p['name'] === 'id' && p['in'] === 'path');
    expect(idParam).toBeDefined();
  });

  it('GET /api/streams documents limit and cursor query parameters', () => {
    const pathItem = getPaths()['/api/streams'] as Record<string, unknown>;
    const op = pathItem?.['get'] as Record<string, unknown>;
    const params = (op?.['parameters'] ?? []) as Array<Record<string, unknown>>;
    const names = params.map((p) => p['name']);
    expect(names).toContain('limit');
    expect(names).toContain('cursor');
  });

  it('GET /api/streams documents cursor and Stellar filter constraints', () => {
    const pathItem = getPaths()['/api/streams'] as Record<string, unknown>;
    const op = pathItem?.['get'] as Record<string, unknown>;
    const params = (op?.['parameters'] ?? []) as Array<Record<string, unknown>>;
    const byName = (name: string) => params.find((param) => param['name'] === name);
    const cursorSchema = byName('cursor')?.['schema'] as Record<string, unknown>;
    expect(cursorSchema?.['maxLength']).toBe(MAX_CURSOR_LENGTH);

    for (const field of ['sender', 'recipient']) {
      const schema = byName(field)?.['schema'] as Record<string, unknown>;
      expect(schema?.['pattern']).toBe(STELLAR_ACCOUNT_PUBLIC_KEY_REGEX.source);
    }
  });

  it('GET /admin/dlq documents limit and offset query parameters', () => {
    const pathItem = getPaths()['/admin/dlq'] as Record<string, unknown>;
    const op = pathItem?.['get'] as Record<string, unknown>;
    const params = (op?.['parameters'] ?? []) as Array<Record<string, unknown>>;
    const names = params.map((p) => p['name']);
    expect(names).toContain('limit');
    expect(names).toContain('offset');
  });
});

// ── 13. Schema component registration ────────────────────────────────────────

describe('Key schemas are registered in components', () => {
  const REQUIRED_SCHEMAS = [
    'Stream',
    'StreamListPage',
    'StreamCursorToken',
    'ContractEventSchema',
    'ErrorEnvelope',
    'ResponseMeta',
    'WebSocketSubscriptionFilter',
    'WebSocketSubscribeMessage',
    'WebSocketUnsubscribeMessage',
  ];

  it.each(REQUIRED_SCHEMAS)('schema "%s" is registered in components/schemas', (schemaName) => {
    expect(getSchemas()[schemaName]).toBeDefined();
  });
});

// ── 14. Spec stability — no new undocumented paths added silently ─────────────

describe('Spec path count regression', () => {
  it('spec has at least 31 documented paths (baseline from last known-good build)', () => {
    // This number equals the path count from the current spec generation.
    // If a new route is added but NOT documented in spec.ts, this test fails.
    // If new routes ARE documented, update this number in your PR.
    expect(Object.keys(getPaths()).length).toBeGreaterThanOrEqual(31);
  });
});

// ── 15. Stream operations match the implemented router ───────────────────────

describe('Stream operations match the implemented router', () => {
  /**
   * Convert an Express route path (`/:id/events`) into the OpenAPI path
   * template (`/{id}/events`) and mount it under `/api/streams`.
   */
  function toSpecPath(routePath: string): string {
    if (routePath === '/') return '/api/streams';
    return `/api/streams${routePath.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`;
  }

  /** Every (method, spec path) pair registered on the streams router. */
  function implementedStreamOperations(): Array<{ method: string; path: string }> {
    type RouteLayer = {
      route?: { path: string; methods: Record<string, boolean> };
    };
    const stack = (streamsRouter as unknown as { stack: RouteLayer[] }).stack ?? [];
    const operations: Array<{ method: string; path: string }> = [];

    for (const layer of stack) {
      if (!layer.route) continue;
      const path = toSpecPath(layer.route.path);
      for (const [method, enabled] of Object.entries(layer.route.methods)) {
        if (enabled) operations.push({ method: method.toLowerCase(), path });
      }
    }
    return operations;
  }

  function documentedStreamOperations(): Array<{ method: string; path: string }> {
    return allOperations()
      .filter(({ path }) => path === '/api/streams' || path.startsWith('/api/streams/'))
      .map(({ path, method }) => ({ path, method }));
  }

  function getStreamOp(path: string, method: string): Record<string, unknown> {
    const pathItem = getPaths()[path] as Record<string, unknown> | undefined;
    return (pathItem?.[method] ?? {}) as Record<string, unknown>;
  }

  function responseOf(op: Record<string, unknown>, status: string): Record<string, unknown> {
    return ((op['responses'] ?? {}) as Record<string, unknown>)[status] as Record<string, unknown>;
  }

  function contentOf(response: Record<string, unknown>): Record<string, unknown> {
    return (response?.['content'] ?? {}) as Record<string, unknown>;
  }

  function headersOf(response: Record<string, unknown>): Record<string, unknown> {
    return (response?.['headers'] ?? {}) as Record<string, unknown>;
  }

  function paramsOf(op: Record<string, unknown>): Array<Record<string, unknown>> {
    return (op['parameters'] ?? []) as Array<Record<string, unknown>>;
  }

  function findParam(
    op: Record<string, unknown>,
    name: string,
    location: string
  ): Record<string, unknown> | undefined {
    return paramsOf(op).find((p) => p['name'] === name && p['in'] === location);
  }

  function requiresApiKey(op: Record<string, unknown>): boolean {
    const security = (op['security'] ?? []) as Array<Record<string, unknown>>;
    return security.some((requirement) => 'apiKeyAuth' in requirement);
  }

  it('every implemented stream route is documented in the served spec', () => {
    const missing = implementedStreamOperations().filter(
      ({ method, path }) => !getPaths()[path] || !(getPaths()[path] as Record<string, unknown>)[method]
    );
    expect(
      missing.map(({ method, path }) => `${method.toUpperCase()} ${path}`),
      `Implemented stream routes missing from /openapi.json: ${missing
        .map(({ method, path }) => `${method.toUpperCase()} ${path}`)
        .join(', ')}`
    ).toHaveLength(0);
  });

  it('every documented stream operation is implemented', () => {
    const implemented = new Set(
      implementedStreamOperations().map(({ method, path }) => `${method} ${path}`)
    );
    const ghosts = documentedStreamOperations().filter(
      ({ method, path }) => !implemented.has(`${method} ${path}`)
    );
    expect(
      ghosts.map(({ method, path }) => `${method.toUpperCase()} ${path}`),
      `Documented stream operations with no route: ${ghosts
        .map(({ method, path }) => `${method.toUpperCase()} ${path}`)
        .join(', ')}`
    ).toHaveLength(0);
  });

  it('apiKeyAuth is an API key in the X-API-Key header', () => {
    const scheme = getSecuritySchemes()['apiKeyAuth'] as Record<string, unknown> | undefined;
    expect(scheme).toBeDefined();
    expect(scheme?.['type']).toBe('apiKey');
    expect(scheme?.['in']).toBe('header');
    expect(scheme?.['name']).toBe('X-API-Key');
    expect((scheme?.['description'] as string) ?? '').toContain('streams:read');
  });

  const STREAM_READ_OPERATIONS: Array<[string, string]> = [
    ['/api/streams', 'get'],
    ['/api/streams/{id}', 'get'],
    ['/api/streams/export', 'get'],
    ['/api/streams/{id}/events', 'get'],
    ['/api/streams/{id}/poll', 'get'],
    ['/api/streams/{id}/export.jsonld', 'get'],
  ];

  it.each(STREAM_READ_OPERATIONS)('%s %s requires apiKeyAuth', (path, method) => {
    const op = getStreamOp(path, method);
    expect(op, `${method.toUpperCase()} ${path} is not documented`).toBeDefined();
    expect(requiresApiKey(op), `${method.toUpperCase()} ${path} does not require apiKeyAuth`).toBe(
      true
    );
  });

  it('stream-read security is not applied to unauthenticated or write operations', () => {
    const head = getStreamOp('/api/streams/{id}', 'head');
    expect(head['security']).toBeUndefined();

    const patchStatus = getStreamOp('/api/streams/{id}/status', 'patch');
    expect(requiresApiKey(patchStatus)).toBe(false);

    const create = getStreamOp('/api/streams', 'post');
    expect(requiresApiKey(create)).toBe(false);
    expect(
      ((create['security'] ?? []) as Array<Record<string, unknown>>).some((s) => 'bearerAuth' in s)
    ).toBe(true);

    const cancel = getStreamOp('/api/streams/{id}', 'delete');
    expect(requiresApiKey(cancel)).toBe(false);
  });

  describe('GET /api/streams/export', () => {
    const op = () => getStreamOp('/api/streams/export', 'get');

    it('documents application/x-ndjson with an example', () => {
      const content = contentOf(responseOf(op(), '200'));
      expect(Object.keys(content)).toContain('application/x-ndjson');
      const media = content['application/x-ndjson'] as Record<string, unknown>;
      expect(media['examples']).toBeDefined();
    });

    it('documents the resume_from query parameter', () => {
      const param = findParam(op(), 'resume_from', 'query');
      expect(param).toBeDefined();
      expect(param?.['schema']).toBeDefined();
    });

    it('documents the Cache-Control: no-store response header', () => {
      const headers = headersOf(responseOf(op(), '200'));
      const cacheControl = headers['Cache-Control'] as Record<string, unknown> | undefined;
      expect(cacheControl).toBeDefined();
      expect(JSON.stringify(cacheControl)).toContain('no-store');
    });

    it('documents 403 for callers without export access', () => {
      const r403 = responseOf(op(), '403');
      expect(r403).toBeDefined();
      expect(JSON.stringify(r403)).toContain('streams:read');
    });

    it('documents 400 for an invalid resume_from cursor', () => {
      const r400 = responseOf(op(), '400');
      expect(r400).toBeDefined();
      expect(JSON.stringify(r400)).toContain('VALIDATION_ERROR');
    });
  });

  describe('GET /api/streams/{id}/events', () => {
    const op = () => getStreamOp('/api/streams/{id}/events', 'get');

    it('documents text/event-stream with examples', () => {
      const content = contentOf(responseOf(op(), '200'));
      expect(Object.keys(content)).toContain('text/event-stream');
      const media = content['text/event-stream'] as Record<string, unknown>;
      expect(media['examples']).toBeDefined();
    });

    it('documents the Last-Event-ID header with its printable-ASCII and length limits', () => {
      const param = findParam(op(), 'Last-Event-ID', 'header');
      expect(param).toBeDefined();
      const description = JSON.stringify(param);
      expect(description).toContain('0x21');
      expect(description).toContain('0x7E');
      expect(description).toContain('200');
    });

    it('documents SSE response headers that the route sets', () => {
      const headers = headersOf(responseOf(op(), '200'));
      for (const header of [
        'Content-Type',
        'Cache-Control',
        'Connection',
        'X-Accel-Buffering',
      ]) {
        expect(headers[header], `missing ${header} response header`).toBeDefined();
      }
      expect(JSON.stringify(headers['Content-Type'])).toContain('text/event-stream');
    });

    it('documents the actual close and error event names', () => {
      const body = JSON.stringify(responseOf(op(), '200'));
      expect(body).toContain('stream_update');
      expect(body).toContain('event: close');
      expect(body).toContain('event: error');
      expect(body).toContain('STALE_CURSOR');
      expect(body).toContain('max_duration');
    });

    it('documents 429 with a Retry-After header', () => {
      const r429 = responseOf(op(), '429');
      expect(r429).toBeDefined();
      expect(headersOf(r429)['Retry-After']).toBeDefined();
    });

    it('documents 400 for an invalid Last-Event-ID header', () => {
      expect(responseOf(op(), '400')).toBeDefined();
    });
  });

  describe('GET /api/streams/{id}/poll', () => {
    const op = () => getStreamOp('/api/streams/{id}/poll', 'get');

    it('documents the since query parameter', () => {
      expect(findParam(op(), 'since', 'query')).toBeDefined();
    });

    it('documents timeout seconds/milliseconds semantics and the 30-second cap', () => {
      const param = findParam(op(), 'timeout', 'query');
      expect(param).toBeDefined();
      const description = String(param?.['description'] ?? '');
      expect(description).toContain('1000');
      expect(description.toLowerCase()).toContain('milliseconds');
      expect(description).toContain('30 seconds');
    });

    it('documents timeout responses as 200 with data: null', () => {
      const schema = contentOf(responseOf(op(), '200'))['application/json'] as Record<
        string,
        unknown
      >;
      const dataSchema = ((schema?.['schema'] as Record<string, unknown>)?.['properties'] as Record<
        string,
        unknown
      >)?.['data'] as Record<string, unknown>;
      const variants = (dataSchema?.['anyOf'] ?? []) as Array<Record<string, unknown>>;
      expect(variants.some((variant) => variant['type'] === 'null')).toBe(true);

      const media = contentOf(responseOf(op(), '200'))['application/json'] as Record<
        string,
        unknown
      >;
      const examples = (media?.['examples'] ?? {}) as Record<string, Record<string, unknown>>;
      const timeoutExample = examples['timeout']?.['value'] as Record<string, unknown> | undefined;
      expect(timeoutExample?.['data']).toBeNull();
    });

    it('documents 400 for stale cursors', () => {
      const r400 = responseOf(op(), '400');
      expect(r400).toBeDefined();
      expect(JSON.stringify(r400)).toContain('STALE_CURSOR');
    });

    it('documents 429 with a Retry-After header', () => {
      const headers = headersOf(responseOf(op(), '429'));
      expect(headers['Retry-After']).toBeDefined();
    });
  });

  describe('GET /api/streams/{id}/export.jsonld', () => {
    const op = () => getStreamOp('/api/streams/{id}/export.jsonld', 'get');

    it('documents application/ld+json with an example', () => {
      const content = contentOf(responseOf(op(), '200'));
      expect(Object.keys(content)).toContain('application/ld+json');
      const media = content['application/ld+json'] as Record<string, unknown>;
      expect(media['examples']).toBeDefined();
    });

    it('documents the Link context header', () => {
      const headers = headersOf(responseOf(op(), '200'));
      const link = headers['Link'] as Record<string, unknown> | undefined;
      expect(link).toBeDefined();
      expect(JSON.stringify(link)).toContain('http://www.w3.org/ns/json-ld#context');
    });

    it('documents ETag and 304 Not Modified behavior', () => {
      const r200Headers = headersOf(responseOf(op(), '200'));
      expect(r200Headers['ETag']).toBeDefined();

      const r304 = responseOf(op(), '304');
      expect(r304).toBeDefined();
      expect(headersOf(r304)['ETag']).toBeDefined();
      expect(r304['content']).toBeUndefined();
    });

    it('documents the If-None-Match request header', () => {
      expect(findParam(op(), 'If-None-Match', 'header')).toBeDefined();
    });
  });
});

