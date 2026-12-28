/**
 * Route-table walker for the Express application.
 *
 * Express does not expose a public API for listing registered routes, so this
 * recursively walks {@link Express._router}.stack — the same structure the
 * router uses at request time. It follows mounted routers (including nested
 * routers such as the ones produced by `protectRouter`) and normalises
 * Express `:param` segments to OpenAPI `{param}` syntax so that the result can
 * be compared directly with `buildOpenApiSpec().paths`.
 *
 * Skipped entries:
 *  - Middleware layers (only layers with a `route` or a mounted router stack
 *    contribute operations).
 *  - `__test` routes, which only exist when `includeTestRoutes` is enabled.
 *  - `ALL` / `_all` catch-all routes (for example 405 fallback handlers),
 *    which are not HTTP operations and cannot be represented in OpenAPI.
 *  - Implicit `HEAD` methods that Express serves for every `GET` route.
 *    Explicitly registered `HEAD` routes are kept.
 */

import type { Express } from 'express';

export interface RouteEntry {
  method: string;
  path: string;
}

interface ExpressRouteLayer {
  route?: {
    path: string | string[] | RegExp;
    methods?: Record<string, boolean>;
  };
  name?: string;
  regexp?: RegExp;
  handle?: {
    stack?: ExpressLayer[];
  };
}

type ExpressLayer = ExpressRouteLayer;

// Express's catch-all registrations (`router.all(...)`) are stored as `_all`.
// They are fallback handlers (for example 405 method rejections), not HTTP
// operations that can be represented in OpenAPI.
const NON_OPERATION_METHODS = new Set(['_all']);

/**
 * Extract the mount path from an Express router layer's `regexp`.
 *
 * Express builds these regexes with `path-to-regexp` (for example
 * `/^\/api\/streams\/?(?=\/|$)/i` for `app.use('/api/streams', router)` and
 * `/^\/?(?=\/|$)/i` for a router mounted at `/`).
 */
function mountPathFromLayer(layer: ExpressLayer): string {
  const source = layer.regexp?.source;
  if (!source || source === '^\\/?(?=\\/|$)' || source === '^\\/?(?=\\/|$)/i') {
    return '';
  }

  // Strip the leading `^` and trailing optional-slash lookahead used by
  // Express for `app.use(mountPath, router)`.
  let mount = source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\\\//g, '/');

  // Drop regexp group syntax if any survived; mount paths are plain strings in
  // this app, but keep the output safe for paths containing parameters.
  if (mount.endsWith('/')) mount = mount.slice(0, -1);
  if (mount === '/') return '';
  return mount;
}

/** Join an accumulated mount prefix with a route path. */
function joinPaths(prefix: string, routePath: string): string {
  const base = prefix || '/';
  const child = routePath || '/';
  if (base === '/') return child.startsWith('/') ? child : `/${child}`;
  if (child === '/') return base;
  return `${base.replace(/\/+$/, '')}/${child.replace(/^\/+/, '')}`;
}

/**
 * Convert Express path syntax (`/:id`, `/:id(\\d+)`, `/:id?`) to OpenAPI path
 * template syntax (`/{id}`).
 */
export function normaliseRoutePath(routePath: string): string {
  let normalised = routePath.replace(
    /:([A-Za-z0-9_]+)(?:\([^)]*\))?[?+*]?/g,
    '{$1}',
  );

  // Collapse duplicate slashes and remove a trailing slash (except for `/`).
  normalised = normalised.replace(/\/{2,}/g, '/');
  if (normalised.length > 1 && normalised.endsWith('/')) {
    normalised = normalised.slice(0, -1);
  }
  if (!normalised.startsWith('/')) normalised = `/${normalised}`;
  return normalised;
}

function isTestRoute(path: string): boolean {
  return path.split('/').includes('__test');
}

/**
 * Walk an Express router stack and collect every registered HTTP operation as
 * a `{ method, path }` pair. `method` is uppercase (`GET`, `POST`, …), `path`
 * uses OpenAPI `{param}` placeholders, and results are deduplicated and
 * sorted for stable assertions.
 */
export function getRouteTable(app: Express): RouteEntry[] {
  const routes = new Map<string, RouteEntry>();

  function walk(stack: ExpressLayer[], prefix: string): void {
    for (const layer of stack) {
      if (layer.route) {
        const routePaths = Array.isArray(layer.route.path)
          ? layer.route.path
          : [layer.route.path];

        // Express serves HEAD implicitly for GET routes at dispatch time but
        // does not add `head` to `route.methods`, so this naturally captures
        // only explicitly registered HEAD routes (and drops `_all` catch-alls).
        const methods = Object.entries(layer.route.methods ?? {})
          .filter(([method, enabled]) => enabled && !NON_OPERATION_METHODS.has(method))
          .map(([method]) => method.toUpperCase());

        for (const rawPath of routePaths) {
          // RegExp route paths cannot be meaningfully compared with OpenAPI
          // templates; none are used by this app, but skip them defensively.
          if (typeof rawPath !== 'string') continue;
          const fullPath = normaliseRoutePath(joinPaths(prefix, rawPath));
          if (isTestRoute(fullPath)) continue;
          for (const method of methods) {
            routes.set(`${method} ${fullPath}`, { method, path: fullPath });
          }
        }
      } else if (
        layer.name === 'router' &&
        layer.handle &&
        Array.isArray(layer.handle.stack)
      ) {
        const mount = mountPathFromLayer(layer);
        walk(layer.handle.stack as ExpressLayer[], joinPaths(prefix, mount));
      }
    }
  }

  walk(((app as unknown as { _router?: { stack?: ExpressLayer[] } })._router?.stack ?? []) as ExpressLayer[], '');

  return [...routes.values()].sort((a, b) =>
    a.path === b.path ? a.method.localeCompare(b.method) : a.path.localeCompare(b.path),
  );
}
