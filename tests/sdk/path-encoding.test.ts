import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT_DIR = process.cwd();

describe('SDK path parameter encoding', () => {
  it('encodes every interpolated TypeScript route segment', () => {
    const client = fs.readFileSync(
      path.resolve(ROOT_DIR, 'sdk/typescript/src/client.ts'),
      'utf8',
    );
    const routes = [...client.matchAll(/`(\/[^`]*\$\{[^`]*)`/g)].map((match) => match[1]);

    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      const expressions = [...route.matchAll(/\$\{([^}]+)\}/g)].map((match) => match[1]);
      expect(expressions.length).toBeGreaterThan(0);
      for (const expression of expressions) {
        expect(expression).toMatch(/^encodeURIComponent\(.+\)$/);
      }
    }
  });

  it('quotes every interpolated Python route segment with no safe characters', () => {
    const client = fs.readFileSync(
      path.resolve(ROOT_DIR, 'sdk/python/fluxora/client.py'),
      'utf8',
    );
    const routes = [...client.matchAll(/f(["'])(\/[^\r\n]*?\{[^\r\n]*?)\1/g)].map((match) => match[2]);

    expect(routes.length).toBeGreaterThan(0);
    for (const route of routes) {
      const expressions = [...route.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]);
      expect(expressions.length).toBeGreaterThan(0);
      for (const expression of expressions) {
        expect(expression).toMatch(/^urllib\.parse\.quote\(.+,\s*safe=['"]{2}\)$/);
      }
    }
  });
});
