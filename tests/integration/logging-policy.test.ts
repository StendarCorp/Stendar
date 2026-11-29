import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');

function lintFiles(files: string[]) {
  const result = spawnSync('corepack', ['pnpm', 'lint', ...files], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

function lintFixture(source: string, root = 'sdk/core/src', filename = 'application.ts') {
  const directory = mkdtempSync(join(repositoryRoot, root, 'logging-policy-fixture-'));
  try {
    const file = join(directory, filename);
    writeFileSync(file, source);
    return lintFiles([file]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('integration: product logging through root lint', () => {
  it.each([
    ['object alias', 'export const diagnostic = console;'],
    ['destructured method', 'export const { error } = console;'],
    ['computed method', "console['warn']('diagnostic');"],
    ['global property', "globalThis.console.error('diagnostic');"],
    ['computed global property', "globalThis['console'].error('diagnostic');"],
    ['destructured global property', 'export const { console: diagnostic } = globalThis;'],
    ['global object alias', 'const host = globalThis; export const diagnostic = host.console;'],
    [
      'computed property alias',
      "const key = 'console'; export const diagnostic = globalThis[key];",
    ],
    ['imported console', "import diagnostic from 'node:console'; export { diagnostic };"],
    ['required console', "export const diagnostic = require('console');"],
    ['dynamic console import', "export const diagnostic = import('node:console');"],
    [
      'assigned global destructure',
      'export let diagnostic; ({ console: diagnostic } = globalThis);',
    ],
  ])('rejects %s access before the global console escapes to application code', (_name, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('logging-policy');
  });

  it.each(['sdk/core/src', 'ai/mcp/src', 'interfaces/cli/src', 'apps/local-runtime/src'])(
    'rejects direct diagnostic output in %s with the built-in no-console error',
    (root) => {
      const result = lintFixture("console.error('diagnostic');", root);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain('no-console');
    },
  );

  it('accepts local console bindings and ordinary console properties', () => {
    const result = lintFixture(`
      export function emit(console: { error(message: string): void }) {
        console.error('diagnostic');
        const { error } = console;
        return error;
      }
      export function localHost(window: { console: unknown }) {
        return window.console;
      }
      export const record = { console: 'metadata' };
      export const label = record.console;
    `);
    expect(result.status, result.output).toBe(0);
  });

  it.each(['application.test.ts', 'application.spec.ts'])(
    'keeps console available in the explicit %s test category inside product source',
    (filename) => {
      const result = lintFixture('export const diagnostic = console;', 'sdk/core/src', filename);
      expect(result.status, result.output).toBe(0);
    },
  );

  it('keeps console available in the explicit tests directory category', () => {
    const result = lintFixture('export const diagnostic = console;', 'sdk/core/tests');
    expect(result.status, result.output).toBe(0);
  });

  it('accepts the actual dedicated logger transport and CLI response output adapter', () => {
    const result = lintFiles(['sdk/core/src/logger.ts', 'interfaces/cli/src/output.ts']);
    expect(result.status, result.output).toBe(0);
  });

  it('does not treat domain writes or CLI stdout responses as diagnostic console access', () => {
    const result = lintFixture("process.stdout.write('response'); process.stderr.write('audit');");
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: test log assertions through the production adapter', () => {
  const testFixture = (source: string) => lintFixture(source, 'control/tests', 'records.test.ts');

  it.each([
    [
      'named Logger import',
      "import { Logger } from 'effect'; export const r = Logger.make(() => {});",
    ],
    [
      'namespace effect import',
      "import * as E from 'effect'; export const r = E.Logger.make(() => {});",
    ],
    [
      'Logger module namespace',
      "import * as L from 'effect/Logger'; export const r = L.make(() => {});",
    ],
    ['Logger module named make', "import { make } from 'effect/Logger'; export const r = make;"],
    [
      'aliased Logger',
      "import { Logger } from 'effect'; const L = Logger; export const r = L.make(() => {});",
    ],
    [
      'Logger destructured from the effect namespace',
      "import * as E from 'effect'; const { Logger } = E; export const r = Logger.make(() => {});",
    ],
    [
      'dynamic Logger module import',
      "export const r = async () => (await import('effect/Logger')).make(() => {});",
    ],
    [
      'dynamic effect import',
      "export const r = async () => (await import('effect')).Logger.make(() => {});",
    ],
    ['required Logger module', "export const r = require('effect/Logger').make(() => {});"],
    [
      'destructured make',
      "import { Logger } from 'effect'; const { make } = Logger; export const r = make;",
    ],
  ])('rejects a test logger built with %s', (_name, source) => {
    const result = testFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('production-log-adapter');
  });

  it('accepts a test that records logs through the production diagnostic logger', () => {
    const result = testFixture(
      "import { Logger } from 'effect'; import { disclosureDiagnosticLogger } from '@stendar/control/contracts/assembly'; export const r = Logger.layer([disclosureDiagnosticLogger(() => {})]);",
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts Logger.make in product source, where the production adapters live', () => {
    const result = lintFixture(
      "import { Logger } from 'effect'; export const r = Logger.make(() => {});",
      'control/src',
    );
    expect(result.status, result.output).toBe(0);
  });
});
