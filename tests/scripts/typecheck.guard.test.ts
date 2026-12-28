import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');
const TSCONFIG_PATH = path.join(REPO_ROOT, 'tsconfig.json');

describe('production typecheck guard', () => {
  it('wires package.json "typecheck" directly to tsconfig.json', () => {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8')) as {
      scripts?: Record<string, string>;
    };

    expect(pkg.scripts?.typecheck).toBe('tsc --noEmit --project tsconfig.json');
  });

  it('keeps strict mode enabled and covers application and migration sources', () => {
    const configFile = ts.readConfigFile(TSCONFIG_PATH, ts.sys.readFile);
    expect(configFile.error).toBeUndefined();

    const parsed = ts.parseJsonConfigFileContent(
      configFile.config,
      ts.sys,
      REPO_ROOT,
      undefined,
      TSCONFIG_PATH,
    );

    expect(parsed.errors).toEqual([]);
    expect(parsed.options.strict).toBe(true);
    expect(parsed.fileNames.some((f) => f.replace(/\\/g, '/').includes('/src/'))).toBe(true);
    expect(parsed.fileNames.some((f) => f.replace(/\\/g, '/').includes('/migrations/'))).toBe(true);
    expect(
      parsed.fileNames.some((f) => {
        const normalized = f.replace(/\\/g, '/');
        return normalized.endsWith('.test.ts') || normalized.endsWith('.spec.ts');
      }),
    ).toBe(false);
  });

  it(
    'reports zero TypeScript diagnostics for tsconfig.json',
    () => {
      const configFile = ts.readConfigFile(TSCONFIG_PATH, ts.sys.readFile);
      expect(configFile.error).toBeUndefined();

      const parsed = ts.parseJsonConfigFileContent(
        configFile.config,
        ts.sys,
        REPO_ROOT,
        { noEmit: true },
        TSCONFIG_PATH,
      );

      expect(parsed.errors).toEqual([]);

      const program = ts.createProgram({
        rootNames: parsed.fileNames,
        options: parsed.options,
      });

      const diagnostics = ts.getPreEmitDiagnostics(program);
      const formatted = diagnostics.map((diagnostic) => {
        const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n');
        if (diagnostic.file && diagnostic.start !== undefined) {
          const { line, character } = diagnostic.file.getLineAndCharacterOfPosition(
            diagnostic.start,
          );
          const relPath = path.relative(REPO_ROOT, diagnostic.file.fileName).replace(/\\/g, '/');
          return `${relPath}(${line + 1},${character + 1}): error TS${diagnostic.code}: ${message}`;
        }
        return `error TS${diagnostic.code}: ${message}`;
      });

      expect(formatted).toEqual([]);
    },
    180_000,
  );
});
