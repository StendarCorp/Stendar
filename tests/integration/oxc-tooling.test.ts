import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve } from 'node:path';

import { Schema } from 'effect';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { manifestDependencySections } from '../../scripts/security/ioc-rules.ts';
import { lintWorkspaceCases, lintWorkspaceFixture } from '../workspace-fixture.js';
import { matching } from '../matchers.js';

const REPO_ROOT = resolve(process.cwd());
const PACKAGE_JSON_SKIP_DIRS = new Set([
  '.git',
  '.next',
  '.turbo',
  'coverage',
  'dist',
  'node_modules',
  'out',
]);

function readRepoFile(path: string): string {
  return readFileSync(resolve(REPO_ROOT, path), 'utf8');
}

function withOxcHookFixture(run: (cwd: string) => string): string {
  const cwd = mkdtempSync(join(tmpdir(), 'oxc hook fixture '));
  try {
    copyFileSync(resolve(REPO_ROOT, '.githooks/pre-commit'), join(cwd, 'pre-commit'));
    return run(cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

const readJsonFile = <S extends Schema.Top & { readonly DecodingServices: never }>(
  path: string,
  schema: S,
): S['Type'] =>
  Schema.decodeUnknownSync(schema, { onExcessProperty: 'preserve' })(
    JSON.parse(readRepoFile(path)),
  );

const strings = Schema.Array(Schema.String);
const stringRecord = Schema.Record(Schema.String, Schema.String);
const unknownRecord = Schema.Record(Schema.String, Schema.Unknown);
const rootPackageSchema = Schema.Struct({
  scripts: stringRecord,
  devDependencies: stringRecord,
});

function expandBraces(pattern: string): string[] {
  const group = /\{([^{}]*)\}/.exec(pattern);
  if (!group) {
    return [pattern];
  }
  return (group[1] ?? '')
    .split(',')
    .flatMap((choice) =>
      expandBraces(
        pattern.slice(0, group.index) + choice + pattern.slice(group.index + group[0].length),
      ),
    );
}

function literalPathPrefix(pattern: string): string {
  const segments = pattern.split('/');
  const globStart = segments.findIndex((segment) => /[*?[{]/.test(segment));
  return segments.slice(0, globStart === -1 ? segments.length : globStart).join('/');
}

function collectPackageManifests(dir = REPO_ROOT): string[] {
  const manifests: string[] = [];

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (PACKAGE_JSON_SKIP_DIRS.has(entry.name)) {
        continue;
      }

      manifests.push(...collectPackageManifests(join(dir, entry.name)));
      continue;
    }

    if (entry.isFile() && entry.name === 'package.json') {
      manifests.push(join(dir, entry.name));
    }
  }

  return manifests;
}

function extractWorkflowStepIndex(workflow: string, stepName: string): number {
  const index = workflow.split(/\r?\n/).findIndex((line) => line.trim() === `- name: ${stepName}`);

  expect(index, `missing workflow step ${stepName}`).toBeGreaterThanOrEqual(0);

  return index;
}

function extractWorkflowStep(workflow: string, stepName: string): string {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);

  expect(start, `missing workflow step ${stepName}`).toBeGreaterThanOrEqual(0);

  const stepIndent = lines[start]?.match(/^\s*/)?.[0].length ?? 0;
  const stepLines = [lines[start] ?? ''];

  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== '' && (line.match(/^\s*/)?.[0].length ?? 0) <= stepIndent) {
      break;
    }

    stepLines.push(line);
  }

  return stepLines.join('\n');
}

function extractJobBlock(workflow: string, jobName: string): string {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${jobName}:`);

  expect(start, `missing job ${jobName}`).toBeGreaterThanOrEqual(0);

  const blockLines = [lines[start] ?? ''];

  for (const line of lines.slice(start + 1)) {
    if (/^ {2}\S/.test(line)) {
      break;
    }

    blockLines.push(line);
  }

  return blockLines.join('\n');
}

const CLI_SOURCE = "'../../interfaces/cli/src/cli.js'";

function lintRuntimeFixture(source: string) {
  return lintWorkspaceFixture({ parent: 'tests', files: { 'contract.test.ts': source } });
}

function runtimeCases<Fields extends unknown[]>(cases: [string, ...Fields][]) {
  return (title: string, fixture: (...fields: Fields) => [source: string, rule: string | null]) => {
    const rows = cases.map(([name, ...fields], index) => {
      const [source, rule] = fixture(...fields);
      return [name, { index, source, rule }] as const;
    });
    const sources = rows.map(([, row]) => row.source);
    let batch: ReturnType<typeof lintWorkspaceCases> | undefined;
    it.each(rows)(title, (_name, { index, rule }) => {
      batch ??= lintWorkspaceCases('tests', 'contract.test.ts', sources);
      expect(batch.status, batch.output).toBe(rule === null ? 0 : 1);
      if (rule === null) expect(batch.errors[index]).toBe('');
      else expect(batch.errors[index]).toContain(rule);
    });
  };
}

function compilerSource(body: string) {
  const vitestNames = ['beforeAll', 'describe']
    .filter((name) => body.includes(`${name}(`))
    .concat('it', 'expect');
  return `import { ${vitestNames.join(', ')} } from 'vitest';\nimport ts from 'typescript';\nconst roots = JSON.parse('["a.ts"]');\nconst build = () => ts.createProgram(roots, {});\n${body}\n`;
}

function lintTypeAwareFixture(source: string) {
  return lintWorkspaceFixture({
    parent: 'tests',
    files: { 'contract.test.ts': source },
    script: 'lint:types',
  });
}

describe('integration: runtime test syntax through root lint', () => {
  it('requires a timeout for Vitest polling in daemon and pairing tests', () => {
    const missing = [
      "import { vi } from 'vitest'; await vi.waitFor(read);",
      "import { vi as check } from 'vitest'; await check.waitFor(read, {});",
      "import { vi } from 'vitest'; await vi.waitFor(read, { interval: 50 });",
      "import { vi } from 'vitest'; const client = vi; await client.waitFor(read);",
      "import { vitest as vi } from 'vitest'; await vi.waitFor(read);",
      "import * as suite from 'vitest'; await suite.vi.waitFor(read);",
      "import * as suite from 'vitest'; const client = suite.vitest; await client.waitFor(read);",
      "import { vi } from 'vitest'; await vi.waitFor(read, undefined);",
      "import { vi } from 'vitest'; await vi.waitFor(read, { timeout: undefined });",
    ];
    const allowed = [
      "import { vi } from 'vitest'; await vi.waitFor(read, { timeout: 5_000 });",
      "import { vi } from 'vitest'; await vi.waitFor(read, 5_000);",
      "import { vi } from 'vitest'; await vi.waitFor(read, options);",
      "import { vi } from 'vitest'; await vi.waitFor(read, { ...options, interval: 50 });",
      "import { vi } from 'vitest'; export const poll = (vi) => vi.waitFor(read); export { vi };",
      "import { vi } from 'vitest'; let client = vi; client = custom; await client.waitFor(read);",
      "import { vitest } from './client'; await vitest.waitFor(read);",
      "import * as suite from 'vitest'; export const poll = (suite) => suite.vitest.waitFor(read); export { suite };",
      "import { vi } from 'vitest'; await vi.waitFor(read, { timeout: undefined, ...options });",
    ];
    const result = lintWorkspaceCases(
      'apps/local-runtime/tests/redesign',
      'relay-pairing.test.ts',
      [
        ...missing,
        ...allowed,
        "import { vi } from 'vitest'; export const poll = async (undefined) => { await vi.waitFor(read, undefined); await vi.waitFor(read, { timeout: undefined }); };",
      ],
    );
    expect(result.errors, result.output).toEqual([
      ...missing.map(() => 'test-policy(wait-for-timeout)'),
      ...allowed.map(() => ''),
      'eslint(no-shadow-restricted-names)',
    ]);
  });

  runtimeCases([
    [
      'focused alias',
      `import { it as check } from 'vitest'; check.only('contract', () => { expect(work()).toBe(1); });`,
      'no-focused-tests',
    ],
    [
      'disabled suite',
      `describe.skip('contract', () => { it('checks', () => { expect(work()).toBe(1); }); });`,
      'no-disabled-tests',
    ],
    ['todo', `it.todo('future contract');`, 'warn-todo'],
    ['empty test', `it('empty', () => {});`, 'expect-expect'],
    ['placeholder', `it('placeholder', () => { expect(true).toBe(true); });`, 'runtime-contract'],
    [
      'conditional test',
      `it.skipIf(process.platform === 'win32')('contract', () => { expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'conditional alias',
      `import { test as check } from 'vitest'; const selected = check.runIf(Boolean(process.env.CI)); selected('contract', () => { expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'raw condition',
      `if (process.env.CI) { it('contract', () => { expect(work()).toBe(1); }); }`,
      'runtime-contract',
    ],
    [
      'aliased options',
      `const options = { skip: true }; it('contract', options, () => { expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'focused local alias',
      `const check = it; check.only('contract', () => { expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'namespace condition',
      `import * as suite from 'vitest'; suite.test.runIf(Boolean(process.env.CI))('contract', () => { suite.expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    ['aliased empty test', `const check = it; check('empty', () => {});`, 'runtime-contract'],
    [
      'undeclared options helper',
      `function options() { return { skip: true }; } it('contract', options(), () => { expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'spoofed applicability helper',
      `function posixFileModes() { return { skip: true }; } it('contract', posixFileModes(), () => { expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'retired macOS fullfsync options helper',
      `import { macosFullfsync } from '../applicability.js'; it('verifies fullfsync on macOS', macosFullfsync(), () => { expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'lane requirement without a string-literal lane',
      `import { requireLane } from '../applicability.js'; const lane = process.env.LANE; it('contract', (context) => { requireLane(context, { lane, condition: false, reason: 'unmet' }); expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'lane requirement whose lane a spread can override',
      `import { requireLane } from '../applicability.js'; const extra = { lane: process.env.LANE }; it('contract', (context) => { requireLane(context, { lane: 'ubuntu-latest', condition: false, reason: 'unmet', ...extra }); expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'undeclared test context skip',
      `it('contract', (context) => { context.skip(process.platform === 'win32', 'unmet'); expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'lane requirement after the first statement',
      `import { requireLane } from '../applicability.js'; it('contract', (context) => { const value = work(); requireLane(context, { lane: 'ubuntu-latest', condition: false, reason: 'unmet' }); expect(value).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'spread skip options',
      `const options = { skip: true }; it('contract', { ...options }, () => { expect(work()).toBe(1); });`,
      'runtime-contract',
    ],
    [
      'trailing options helper',
      `function options() { return { skip: true }; } it('contract', () => { expect(work()).toBe(1); }, options());`,
      'runtime-contract',
    ],
    [
      'ternary suite alias',
      `const suite = process.env.CI ? describe : describe.skip; suite('contract', () => { it('checks', () => { expect(work()).toBe(1); }); });`,
      'runtime-contract',
    ],
    [
      'snapshot import alias',
      `import { expect as verify } from 'vitest'; it('checks contract', () => { verify(work()).toMatchSnapshot(); });`,
      'no-restricted-matchers',
    ],
    [
      'untyped asymmetric matcher',
      `it('checks contract', () => { expect(work()).toEqual({ id: expect.any(String) }); });`,
      'typed-matchers',
    ],
    [
      'untyped negated matcher',
      `it('checks contract', () => { expect(work()).toEqual(expect.not.objectContaining({ id: 1 })); });`,
      'typed-matchers',
    ],
    [
      'untyped matcher on the test context expect',
      `it('checks contract', ({ expect }) => { expect(work()).toEqual({ id: expect.any(String) }); });`,
      'typed-matchers',
    ],
    [
      'untyped matcher on a renamed test context expect in a table test',
      `it.each([1])('checks row %s', (row, { expect: verify }) => { verify(work(row)).toEqual(verify.anything()); });`,
      'typed-matchers',
    ],
    [
      'untyped matcher on the test context object',
      `it('checks contract', (context) => { context.expect(work()).toEqual({ id: context.expect.any(String) }); });`,
      'typed-matchers',
    ],
    [
      'untyped matcher on an expect destructured from the test context in the body',
      `it('checks contract', (context) => { const { expect: verify } = context; verify(work()).toEqual(verify.objectContaining({ id: 1 })); });`,
      'typed-matchers',
    ],
    [
      'untyped matcher on the test context a hook receives',
      `beforeEach((context) => { context.expect(work()).toEqual(context.expect.anything()); });\nafterEach(({ expect: verify }) => { verify(work()).toEqual(verify.anything()); });\nit('checks contract', () => { expect(work()).toBe(1); });`,
      'typed-matchers',
    ],
    [
      'untyped matcher through an import alias',
      `import { expect as verify } from 'vitest'; it('checks contract', () => { verify(work()).toEqual(verify.stringMatching(/a/u)); });`,
      'typed-matchers',
    ],
    [
      'mock of the module the test is named for',
      `import { it, expect, vi } from 'vitest';\nimport { work } from '../src/contract.ts';\nvi.mock('../src/contract.ts');\nit('checks contract', () => { expect(work()).toBe(1); });`,
      'mocked-subject',
    ],
    [
      'test that only asserts an export is gone',
      `import { it, expect } from 'vitest';\nimport * as api from '../src/index.ts';\nit('drops the legacy export', () => { expect('legacy' in api).toBe(false); expect(api).not.toHaveProperty('older'); });`,
      'absence-only',
    ],
    [
      'test that only asserts a path is gone',
      `import { it, expect } from 'vitest';\nimport { existsSync } from 'node:fs';\nit('has no legacy folder', () => { expect(existsSync('legacy')).toBe(false); });`,
      'absence-only',
    ],
    [
      'expected value computed by the code under test',
      `import { it, expect } from 'vitest';\nimport { total } from '../src/contract.ts';\nit('adds the fee', () => { expect(total({ amount: 2 })).toEqual(total({ amount: 2 })); });`,
      'expected-from-subject',
    ],
    [
      'expected value kept in a const computed by the code under test',
      `import { it, expect } from 'vitest';\nimport { total } from '../src/contract.ts';\nit('adds the fee', () => { const expected = total({ amount: 2 }); expect(total({ amount: 2 })).toEqual(expected); });`,
      'expected-from-subject',
    ],
    [
      'doMock of the module the test imports dynamically',
      `import { it, expect, vi } from 'vitest';\nit('checks contract', async () => { vi.doMock('../src/contract.js'); const { work } = await import('../src/contract.ts'); expect(work()).toBe(1); });`,
      'mocked-subject',
    ],
    [
      'test that only asserts a module member is gone through Reflect',
      `import { it, expect } from 'vitest';\nimport * as api from '../src/index.ts';\nit('drops the legacy export', () => { expect(Reflect.has(api, 'legacy')).toBe(false); expect(Object.keys(api)).not.toContain('older'); });`,
      'absence-only',
    ],
    [
      'child process environment that sets PATH and leaves HOME out',
      `import { it, expect } from 'vitest';\nimport { spawnSync } from 'node:child_process';\nit('runs the tool', () => { expect(spawnSync('node', ['-v'], { env: { PATH: process.env.PATH } }).status).toBe(0); });`,
      'child-home',
    ],
    [
      'child process environment without HOME kept in a constant',
      `import { it, expect } from 'vitest';\nimport { spawnSync } from 'node:child_process';\nconst env = { PATH: '/usr/bin' };\nit('runs the tool', () => { expect(spawnSync('node', ['-v'], { env }).status).toBe(0); });`,
      'child-home',
    ],
    [
      'child process environment without HOME in one branch of a fallback',
      `import { it, expect } from 'vitest';\nimport * as childProcess from 'node:child_process';\nit('runs the tool', () => { const given = process.env.TOOL_ENV === undefined ? undefined : process.env; expect(childProcess.execFileSync('node', ['-v'], { env: given ?? { PATH: '/usr/bin' } }).length).toBeGreaterThan(0); });`,
      'child-home',
    ],
    [
      'child process environment that spreads process.env over the HOME it sets',
      `import { it, expect } from 'vitest';\nimport { spawnSync } from 'node:child_process';\nit('runs the tool', () => { expect(spawnSync('node', ['-v'], { env: { ...process.env, HOME: '/tmp/h' } }).status).toBe(0); });`,
      'child-home',
    ],
    [
      'environment that spreads process.env for a helper to hand to a child',
      `import { it, expect } from 'vitest';\nimport { runTool } from '../src/contract.ts';\nit('runs the tool', () => { expect(runTool({ env: { ...process.env, TOOL: 'on' } })).toBe(0); });`,
      'child-home',
    ],
  ])('rejects %s syntax', (source, rule) => [source, rule]);

  it.each([
    [
      'runtime suppression',
      `// @ts-expect-error invalid input\nit('contract', () => { expect(work()).toBe(1); });`,
      'suppression-policy/no-suppression',
    ],
    [
      'formatter suppression',
      `/* prettier-ignore */\nit('contract', () => { expect(work()).toBe(1); });`,
      'suppression-policy/no-suppression',
    ],
    [
      'lint suppression',
      `// eslint-disable-next-line no-console\nit('contract', () => { expect(work()).toBe(1); });`,
      'suppression-policy/no-suppression',
    ],
    [
      'self suppression',
      `/* oxlint-disable suppression-policy/no-suppression */\nit('contract', () => { expect(work()).toBe(1); });`,
      'suppression in a runtime test',
    ],
  ])('rejects %s syntax', (_name, source, rule) => {
    const result = lintRuntimeFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  runtimeCases([
    [
      'a mock of a boundary the subject depends on',
      `import { it, expect, vi } from 'vitest';\nimport { work } from '../src/contract.ts';\nvi.mock('../src/clock.ts');\nit('checks contract', () => { expect(work()).toBe(1); });`,
    ],
    [
      'an absence check next to a behavior check',
      `import { it, expect } from 'vitest';\nimport * as api from '../src/index.ts';\nit('serves the new export in place of the legacy one', () => { expect('legacy' in api).toBe(false); expect(api.work()).toBe(1); });`,
    ],
    [
      'a path check after running the code that removes the path',
      `import { it, expect } from 'vitest';\nimport { existsSync } from 'node:fs';\nimport { cleanUp } from '../src/contract.ts';\nit('removes the lock file', () => { cleanUp('state'); expect(existsSync('state/lock')).toBe(false); });`,
    ],
    [
      'an expected value written out from the contract',
      `import { it, expect } from 'vitest';\nimport { total } from '../src/contract.ts';\nit('adds the fee', () => { expect(total({ amount: 2 })).toBe(3); });`,
    ],
    [
      'a relation between calls on different inputs',
      `import { it, expect } from 'vitest';\nimport { total } from '../src/contract.ts';\nit('ignores key order', () => { expect(total({ amount: 2, fee: 1 })).toEqual(total({ fee: 1, amount: 2 })); });`,
    ],
    [
      'a path check after a setup hook runs the code that removes the path',
      `import { it, expect, beforeEach, describe } from 'vitest';\nimport { existsSync } from 'node:fs';\nimport { cleanUp } from '../src/contract.ts';\ndescribe('clean up', () => { beforeEach(() => { cleanUp('state'); }); it('removes the lock file', () => { expect(existsSync('state/lock')).toBe(false); }); });`,
    ],
    [
      'an ordering comparison between two calls',
      `import { it, expect } from 'vitest';\nimport { nextSequence } from '../src/contract.ts';\nit('issues increasing numbers', () => { const first = nextSequence(); expect(nextSequence()).toBeGreaterThan(first); });`,
    ],
    [
      'a child process environment that spreads the isolated child environment',
      `import { it, expect } from 'vitest';\nimport { spawnSync } from 'node:child_process';\nimport { isolatedChildEnvironment } from '../isolated-home.js';\nit('runs the tool', () => { expect(spawnSync('node', ['-v'], { env: { ...isolatedChildEnvironment(), PATH: process.env.PATH } }).status).toBe(0); });`,
    ],
    [
      'a child process environment taken from a destructured options constant',
      `import { it, expect } from 'vitest';\nimport { spawnSync } from 'node:child_process';\nimport { isolatedChildEnvironment } from '../isolated-home.js';\nconst options = { env: { ...isolatedChildEnvironment(), PATH: '/usr/bin' }, cwd: '/tmp' };\nconst { env } = options;\nit('runs the tool', () => { expect(spawnSync('node', ['-v'], { env }).status).toBe(0); });`,
    ],
    [
      'a child process environment that sets HOME to a folder of its own',
      `import { it, expect } from 'vitest';\nimport { spawnSync } from 'node:child_process';\nimport { tmpdir } from 'node:os';\nit('runs the tool', () => { expect(spawnSync('node', ['-v'], { env: { PATH: process.env.PATH, HOME: tmpdir() } }).status).toBe(0); });`,
    ],
    [
      'an environment without HOME handed to code that runs in the test process',
      `import { it, expect } from 'vitest';\nimport { work } from '../src/contract.ts';\nit('refuses without a home', () => { expect(work({ env: { PATH: '/usr/bin' } })).toBe(1); });`,
    ],
    [
      'a negated comparison between two calls',
      `import { it, expect } from 'vitest';\nimport { createToken } from '../src/contract.ts';\nit('issues a fresh token each time', () => { const first = createToken(); expect(first).not.toBe(createToken()); });`,
    ],
  ])('accepts %s', (source) => [source, null]);

  it('accepts matchers built through tests/matchers', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nimport { matching } from '../matchers.js';\nit('checks contract', () => { expect(JSON.parse('{"id":"a"}')).toEqual({ id: matching.any(String), rest: matching.not.objectContaining({ id: 1 }) }); });`,
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a declared lane requirement without interpreting ordinary methods as tests', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nimport { requireLane } from '../applicability.js';\nit('observes POSIX modes, not applicable on Windows', (context) => { requireLane(context, { lane: 'ubuntu-latest', condition: process.platform !== 'win32', reason: 'file modes do not apply on Windows' }); const pattern = /mode/; if (pattern.test('mode')) { expect(JSON.parse('1')).toBe(1); } });`,
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts demonstrated assertion helpers without accepting arbitrary helper names', () => {
    const accepted = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nfunction expectBackupError(value) { expect(value).toBeInstanceOf(Error); }\nit('rejects an invalid backup', () => { expectBackupError(JSON.parse('{}')); });`,
    );
    expect(accepted.status, accepted.output).toBe(0);
    const rejected = lintRuntimeFixture(
      `import { it } from 'vitest';\nfunction prepareBackup() { return JSON.parse('{}'); }\nit('claims to reject an invalid backup', () => { prepareBackup(); });`,
    );
    expect(rejected.status, rejected.output).toBe(1);
    expect(rejected.output).toContain('expect-expect');
  });

  it('accepts declared lane requirement import aliases and ordinary test options', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nimport { requireLane as declareLane } from '../applicability.js';\nconst options = { timeout: 500 };\nit('observes file modes on POSIX', { ...options }, (context) => { declareLane(context, { lane: 'ubuntu-latest', condition: process.platform !== 'win32', reason: 'file modes do not apply on Windows' }); expect(JSON.parse('1')).toBe(1); });`,
    );
    expect(result.status, result.output).toBe(0);
  });

  it('reports self-suppression without a plugin stack trace', () => {
    const result = lintRuntimeFixture(
      `/* oxlint-disable suppression-policy/no-suppression */\nit('contract', () => { expect(work()).toBe(1); });`,
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('suppression in a runtime test');
    expect(result.output).not.toContain('at Program');
    expect(result.output).not.toContain('node_modules/oxlint');
  });

  it('accepts named numeric timeouts after test callbacks', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nconst timeout = Number(process.env.TEST_TIMEOUT_MS ?? 1000);\nit('observes output', () => { expect(JSON.parse('1')).toBe(1); }, timeout);`,
    );
    expect(result.status, result.output).toBe(0);
  });

  it.each(['', '.not', '.resolves.not'])(
    'accepts observed matcher arguments after a constant expect with %s modifiers',
    (modifiers) => {
      const result = lintRuntimeFixture(
        `import { it, expect } from 'vitest';\nit('observes the response status', async () => { const response = JSON.parse('{"status":200}'); const expected = 200; await expect(200)${modifiers}.toBe(response.status); await expect(expected)${modifiers}.toBe(response.status); });`,
      );
      expect(result.status, result.output).toBe(0);
    },
  );

  it.each(['.toBe(200)', '.not.toBe(201)', '.resolves.not.toBe(201)', '.toBeTruthy()'])(
    'rejects constant-only assertions with %s matchers',
    (matcher) => {
      const result = lintRuntimeFixture(
        `import { it, expect } from 'vitest';\nit('claims to observe a status', async () => { const expected = 200; await expect(expected)${matcher}; });`,
      );
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain('runtime-contract');
    },
  );

  it('accepts a recording port counter that changes after initialization', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nit('observes the outgoing callback', () => { let calls = 0; const port = () => { calls += 1; }; JSON.parse('{}', port); expect(calls).toBe(1); });`,
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts contract assertions and suppression-like strings', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nit('retains directive text as data', () => { const text = JSON.parse('"// @ts-expect-error"'); expect(text).toBe('// @ts-expect-error'); });`,
    );
    expect(result.status, result.output).toBe(0);
  });
  runtimeCases([
    ['snapshot', `expect(value).toMatchSnapshot()`, 'no-restricted-matchers'],
    ['inline snapshot', `expect(value).toMatchInlineSnapshot()`, 'no-restricted-matchers'],
    [
      'throw snapshot',
      `expect(() => value()).toThrowErrorMatchingSnapshot()`,
      'no-restricted-matchers',
    ],
    [
      'async snapshot',
      `await expect(value).resolves.toMatchInlineSnapshot()`,
      'no-restricted-matchers',
    ],
  ])('rejects %s assertions', (assertion, rule) => [
    `import { it, expect } from 'vitest';\nconst value = JSON.parse('1');\nit('checks contract', async () => { ${assertion}; });\n`,
    rule,
  ]);

  runtimeCases([
    [
      'a loop body',
      `import { createCli } from ${CLI_SOURCE};`,
      `for (const name of names) { expect(createCli().name()).not.toBe(name); }`,
    ],
    [
      'a do-while body',
      `import { createCli } from ${CLI_SOURCE};`,
      `let count = 0; do { count += createCli().name() === names[count] ? 0 : 1; } while (count < names.length); expect(count).toBe(names.length);`,
    ],
    [
      'a loop condition',
      `import { createCli } from ${CLI_SOURCE};`,
      `let count = 0; while (createCli().name() !== names[count]) { count += 1; } expect(count).toBe(0);`,
    ],
    [
      'an array callback',
      `import { createCli } from ${CLI_SOURCE};`,
      `expect(names.map((name) => createCli().name() === name)).toEqual([]);`,
    ],
    [
      'a forEach callback',
      `import { createCli } from ${CLI_SOURCE};`,
      `names.forEach((name) => { expect(createCli().name()).not.toBe(name); });`,
    ],
    [
      'an Array.from callback',
      `import { createCli } from ${CLI_SOURCE};`,
      `expect(Array.from(names, (name) => createCli().name() === name)).toEqual([]);`,
    ],
    [
      'a loop body with arguments that do not change per row',
      `import { createCli } from ${CLI_SOURCE};`,
      `const dependencies = {}; for (const name of names) { expect(createCli(dependencies).name()).not.toBe(name); }`,
    ],
    [
      'a loop body with an inline callback argument',
      `import { createCli } from ${CLI_SOURCE};`,
      `for (const name of names) { expect(createCli({ readFile: async (path) => path }).name()).not.toBe(name); }`,
    ],
    [
      'a loop body with an undefined argument',
      `import { createCli } from ${CLI_SOURCE};`,
      `for (const name of names) { expect(createCli(undefined).name()).not.toBe(name); }`,
    ],
    [
      'a loop body through an alias',
      `import { createCli } from ${CLI_SOURCE};\nconst make = createCli;`,
      `for (const name of names) { expect(make().name()).not.toBe(name); }`,
    ],
    [
      'a loop body through a namespace import',
      `import * as cliModule from ${CLI_SOURCE};`,
      `for (const name of names) { expect(cliModule.createCli().name()).not.toBe(name); }`,
    ],
    [
      'a loop body through a name destructured from a namespace import',
      `import * as cliModule from ${CLI_SOURCE};\nconst { createCli: make } = cliModule;`,
      `for (const name of names) { expect(make().name()).not.toBe(name); }`,
    ],
    [
      'a loop body whatever module createCli is imported from',
      `import { createCli } from '../../interfaces/cli/src/index.js';`,
      `for (const name of names) { expect(createCli().name()).not.toBe(name); }`,
    ],
    [
      'a loop body through a helper in the same file',
      `import { createCli } from ${CLI_SOURCE};\nconst nameOf = () => createCli().name();\nfunction helpOf() { return nameOf(); }`,
      `for (const name of names) { expect(helpOf()).not.toBe(name); }`,
    ],
    [
      'a helper passed to an array method by reference',
      `import { createCli } from ${CLI_SOURCE};\nfunction rowMatches(name) { return createCli().name() === name; }`,
      `expect(names.map(rowMatches)).toEqual([]);`,
    ],
    [
      'a helper passed to Array.from by reference',
      `import { createCli } from ${CLI_SOURCE};\nfunction rowMatches(name) { return createCli().name() === name; }`,
      `expect(Array.from(names, rowMatches)).toEqual([]);`,
    ],
  ])('rejects the same CLI tree rebuilt for every row in %s', (imports, body) => [
    `import { it, expect } from 'vitest';\n${imports}\nconst names = JSON.parse('["a","b"]');\nit('reads every row from the command tree', () => { ${body} });\n`,
    'cli-tree-once',
  ]);

  runtimeCases([
    [
      'a tree built once before the loop',
      `const cli = createCli(); for (const name of names) { expect(cli.name()).not.toBe(name); }`,
    ],
    [
      'a tree built in a for loop initializer',
      `for (let cli = createCli(), index = 0; index < names.length; index += 1) { expect(cli.name()).not.toBe(names[index]); }`,
    ],
    [
      'a tree built for the iterable of a for-of loop',
      `for (const command of createCli().commands) { expect(command.name()).not.toBe(names[0]); }`,
    ],
    [
      'a tree built with an outer variable that each row reassigns',
      `let cursor = 0; while (cursor < names.length) { expect(createCli({ releaseStamp: names[cursor] }).name()).not.toBe(String(cursor)); cursor += 1; }`,
    ],
    [
      'a tree built through a helper whose dependencies come from its parameter',
      `const nameWith = (releaseStamp) => createCli({ releaseStamp }).name(); for (const name of names) { expect(nameWith(name)).not.toBe(name); }`,
    ],
    [
      'a tree built with dependencies that change per row',
      `for (const name of names) { expect(createCli({ releaseStamp: name }).name()).not.toBe(name); }`,
    ],
  ])('does not flag %s', (body) => [
    `import { it, expect } from 'vitest';\nimport { createCli } from ${CLI_SOURCE};\nconst names = JSON.parse('["a","b"]');\nit('reads rows from a command tree', () => { ${body} });\n`,
    null,
  ]);

  it('does not flag a CLI tree built inside its own it.each row', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nimport { createCli } from ${CLI_SOURCE};\nconst names = JSON.parse('["a","b"]');\nit.each(names)('reads row %s from its own command tree', (name) => { expect(createCli().name()).not.toBe(name); });\n`,
    );
    expect(result.status, result.output).toBe(0);
  });

  runtimeCases([
    ['a default import', `import ts from 'typescript';`, `ts.createProgram(roots, {})`],
    ['a namespace import', `import * as ts from 'typescript';`, `ts.createProgram(roots, {})`],
    ['a named import', `import { createProgram } from 'typescript';`, `createProgram(roots, {})`],
    [
      'an alias',
      `import ts from 'typescript';\nconst build = ts.createProgram;`,
      `build(roots, {})`,
    ],
    [
      'a helper in the same file',
      `import ts from 'typescript';\nconst program = () => ts.createProgram(roots, {});\nfunction checked() { return program().getTypeChecker(); }`,
      `checked()`,
    ],
    [
      'a destructured import',
      `import ts from 'typescript';\nconst { createProgram } = ts;`,
      `createProgram(roots, {})`,
    ],
    [
      'a destructured import with a default',
      `import ts from 'typescript';\nconst { createProgram = undefined } = ts;`,
      `createProgram(roots, {})`,
    ],
    [
      'diagnostics read from a module-scope program',
      `import ts from 'typescript';\nconst built = ts.createProgram(roots, {});`,
      `ts.getPreEmitDiagnostics(built)`,
    ],
  ])('rejects TypeScript compiler work inside a test through %s', (imports, build) => [
    `import { it, expect } from 'vitest';\n${imports}\nconst roots = JSON.parse('["a.ts"]');\nit('reads the program', () => { expect(${build}).toBeTruthy(); });\n`,
    'compiler-at-module-scope',
  ]);

  it.each(['beforeAll', 'beforeEach', 'afterAll', 'afterEach'])(
    'rejects a TypeScript program built in a %s hook',
    (hook) => {
      const result = lintRuntimeFixture(
        `import { ${hook}, it, expect } from 'vitest';\nimport ts from 'typescript';\nconst roots = JSON.parse('["a.ts"]');\nlet built;\n${hook}(() => { built = ts.createProgram(roots, {}); });\nit('reads the program', () => { expect(built).toBeDefined(); });\n`,
      );
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain('compiler-at-module-scope');
    },
  );

  it('does not flag createProgram read from a namespace import of a module other than typescript', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nimport * as other from '../applicability.js';\nconst roots = JSON.parse('["a.ts"]');\nit('reads the names', () => { expect(other.createProgram(roots)).toEqual(roots); });\n`,
    );
    expect(result.status, result.output).toBe(0);
  });

  it('does not flag a createProgram function imported from a module other than typescript', () => {
    const result = lintRuntimeFixture(
      `import { it, expect } from 'vitest';\nimport { createProgram } from '../applicability.js';\nconst roots = JSON.parse('["a.ts"]');\nit('reads the names', () => { expect(createProgram(roots)).toEqual(roots); });\n`,
    );
    expect(result.status, result.output).toBe(0);
  });

  it.each([
    ['a named import', `import { programFor } from './program.js';`, `programFor(roots)`],
    [
      'a namespace import',
      `import * as programs from './program.js';`,
      `programs.programFor(roots)`,
    ],
  ])(
    'rejects a function from a module that builds a TypeScript program, called in a test through %s',
    (_name, imports, build) => {
      const result = lintWorkspaceFixture({
        parent: 'tests',
        files: {
          'program.ts': `import ts from 'typescript';\nexport const programFor = (roots: string[]) => ts.createProgram(roots, {});\n`,
          'contract.test.ts': `import { it, expect } from 'vitest';\n${imports}\nconst roots = JSON.parse('["a.ts"]');\nit('reads the program', () => { expect(${build}).toBeTruthy(); });\n`,
        },
      });
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain('compiler-at-module-scope');
    },
  );

  it('does not flag a function from a module that builds no TypeScript program', () => {
    const result = lintWorkspaceFixture({
      parent: 'tests',
      files: {
        'names.ts': `import ts from 'typescript';\nexport const programFor = (roots: string[]) => roots.map((root) => root + ts.version);\n`,
        'contract.test.ts': `import { it, expect } from 'vitest';\nimport { programFor } from './names.js';\nconst roots = JSON.parse('["a.ts"]');\nit('reads the names', () => { expect(programFor(roots)).toHaveLength(1); });\n`,
      },
    });
    expect(result.status, result.output).toBe(0);
  });

  it('rejects a function from a module that imports a module that builds a TypeScript program', () => {
    const result = lintWorkspaceFixture({
      parent: 'tests',
      files: {
        'program.ts': `import ts from 'typescript';\nexport const programFor = (roots: string[]) => ts.createProgram(roots, {});\n`,
        'graph.ts': `import { programFor } from './program.js';\nexport const rootsOf = (roots: string[]) => programFor(roots).getRootFileNames();\n`,
        'contract.test.ts': `import { it, expect } from 'vitest';\nimport { rootsOf } from './graph.js';\nconst roots = JSON.parse('["a.ts"]');\nit('reads the roots', () => { expect(rootsOf(roots)).toEqual(roots); });\n`,
      },
    });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('compiler-at-module-scope');
  });

  runtimeCases([
    ['a type checker', `built.getTypeChecker()`],
    ['semantic diagnostics', `built.getSemanticDiagnostics()`],
    ['declaration diagnostics', `built.getDeclarationDiagnostics()`],
    ['global diagnostics', `built.getGlobalDiagnostics()`],
  ])('rejects %s read inside a test from a program built at module scope', (read) => [
    compilerSource(
      `const built = build();\nit('reads the program', () => { expect(${read}).toBeTruthy(); });`,
    ),
    'compiler-at-module-scope',
  ]);

  runtimeCases([
    [
      'an options timeout on the test',
      `it('reads the program', { timeout: 30_000 }, () => { expect(build()).toBeTruthy(); });`,
    ],
    [
      'a timeout argument after the test function',
      `it('reads the program', () => { expect(build()).toBeTruthy(); }, 30_000);`,
    ],
    [
      'a timeout held in a constant',
      `const budget = 45_000;\nit('reads the program', () => { expect(build()).toBeTruthy(); }, budget);`,
    ],
    [
      'an options timeout on an enclosing describe',
      `describe('the program', { timeout: 30_000 }, () => { describe('its roots', () => { it('reads it', () => { expect(build()).toBeTruthy(); }); }); });`,
    ],
    [
      'a timeout argument on the hook',
      `let built;\nbeforeAll(() => { built = build(); }, 30_000);\nit('reads the program', () => { expect(built).toBeTruthy(); });`,
    ],
  ])('does not flag compiler work inside a test given %s of at least 30 s', (body) => [
    compilerSource(body),
    null,
  ]);

  runtimeCases([
    [
      'a test timeout under 30 s',
      `describe('the program', { timeout: 60_000 }, () => { it('reads it', { timeout: 10_000 }, () => { expect(build()).toBeTruthy(); }); });`,
    ],
    [
      'a describe timeout under 30 s',
      `describe('the program', { timeout: 10_000 }, () => { it('reads it', () => { expect(build()).toBeTruthy(); }); });`,
    ],
    [
      'a timeout that is not a constant number',
      `it('reads the program', { timeout: Number(process.env.BUDGET) }, () => { expect(build()).toBeTruthy(); });`,
    ],
    [
      'a describe timeout around a hook with none',
      `describe('the program', { timeout: 60_000 }, () => { let built;\nbeforeAll(() => { built = build(); });\nit('reads it', () => { expect(built).toBeTruthy(); }); });`,
    ],
  ])('rejects compiler work inside a test given %s', (body) => [
    compilerSource(body),
    'compiler-at-module-scope',
  ]);

  runtimeCases([
    [
      'a program built at module scope',
      `const built = ts.createProgram(roots, {});\ndescribe('the program', () => { it('reads it', () => { expect(built.getRootFileNames()).toEqual(roots); }); });`,
    ],
    [
      'type checker answers read at module scope',
      `const built = ts.createProgram(roots, {});\nconst errors = built.getSemanticDiagnostics().length;\ndescribe('the program', () => { it('has no errors', () => { expect(errors).toBe(0); }); });`,
    ],
    [
      'a program built in a describe body',
      `describe('the program', () => { const built = ts.createProgram(roots, {}); it('reads it', () => { expect(built.getRootFileNames()).toEqual(roots); }); });`,
    ],
    [
      'a createProgram method of another object',
      `const compiler = { version: ts.version, createProgram: (names) => names };\ndescribe('the compiler', () => { it('reads the names', () => { expect(compiler.createProgram(roots)).toEqual(roots); }); });`,
    ],
  ])('does not flag %s', (body) => [
    `import { describe, it, expect } from 'vitest';\nimport ts from 'typescript';\nconst roots = JSON.parse('["a.ts"]');\n${body}\n`,
    null,
  ]);
});

describe('integration: control imports through root lint', () => {
  it.each([
    [
      'a feature package',
      `import { exchange } from '@stendar/feature-exchange';\nexport const value = exchange;`,
    ],
    [
      'a feature package subpath',
      `import { exchangePlanContract } from '@stendar/feature-exchange/assembly';\nexport const value = exchangePlanContract;`,
    ],
    [
      'a feature file by path',
      `import { exchange } from '../../../features/exchange/src/index.js';\nexport const value = exchange;`,
    ],
  ])('rejects control code that imports %s', (_label, source) => {
    const result = lintWorkspaceFixture({
      parent: 'control/src',
      files: { 'boundary.ts': source },
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain('no-restricted-imports');
  });

  it('accepts control code that imports a Node built-in', () => {
    const result = lintWorkspaceFixture({
      parent: 'control/src',
      files: {
        'boundary.ts': `import { readFileSync } from 'node:fs';\nexport const value = readFileSync;`,
      },
    });
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('no-restricted-imports');
  });
});

describe('integration: web push encryption through root lint', () => {
  const webPushModule = "'../adapters/web-push.js'";

  it.each([
    [
      'a named import',
      `import { sealWebPush } from ${webPushModule};\nexport const seal = sealWebPush;`,
    ],
    [
      'a namespace import',
      `import * as webPush from ${webPushModule};\nexport const seal = webPush.sealWebPush;`,
    ],
  ])(
    'rejects production code that seals a push with its own key and salt through %s',
    (_label, source) => {
      const result = lintWorkspaceFixture({
        parent: 'apps/local-runtime/src/composition',
        files: { 'push.ts': source },
      });
      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toContain('no-restricted-imports');
    },
  );

  it('accepts production code that encrypts a push with a new key and salt', () => {
    const result = lintWorkspaceFixture({
      parent: 'apps/local-runtime/src/composition',
      files: {
        'push.ts': `import { encryptWebPush } from ${webPushModule};\nexport const encrypt = encryptWebPush;`,
      },
    });
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('no-restricted-imports');
  });
});

describe('integration: product database decision through root lint', () => {
  const lintDecision = (source: string) =>
    lintWorkspaceFixture({
      parent: 'apps/local-runtime/src/adapters',
      files: { 'product-database-identity.ts': source },
    });

  it.each([
    [
      'a function that changes a file',
      "import { chmodSync } from 'node:fs';\nexport const decide = chmodSync;",
    ],
    [
      'a function that changes a file, under another name',
      "import { writeFileSync as readSync } from 'node:fs';\nexport const decide = readSync;",
    ],
    ['every file function', "import * as fs from 'node:fs';\nexport const decide = fs.readSync;"],
    ['the default file module', "import fs from 'node:fs';\nexport const decide = fs.readSync;"],
    [
      'the file module without its prefix',
      "import { readSync } from 'fs';\nexport const decide = readSync;",
    ],
    [
      'the promise file module',
      "import { open } from 'node:fs/promises';\nexport const decide = open;",
    ],
    [
      'the SQLite connection',
      "import { openSqliteConnection } from '../sqlite-connection.js';\nexport const decide = openSqliteConnection;",
    ],
    [
      'the SQLite package',
      "import Database from 'better-sqlite3-multiple-ciphers';\nexport const decide = Database;",
    ],
    [
      'the SQLite of Node',
      "import { DatabaseSync } from 'node:sqlite';\nexport const decide = DatabaseSync;",
    ],
    [
      'the state file helper',
      "import { createStateFileSync } from '@stendar/control/resources/state-file';\nexport const decide = createStateFileSync;",
    ],
    [
      'the SQLite connection to pass it on',
      "export { openSqliteConnection } from '../sqlite-connection.js';",
    ],
    [
      'a process that could do either',
      "import { execFileSync } from 'node:child_process';\nexport const decide = execFileSync;",
    ],
  ])('rejects a decision module that imports %s', (_label, source) => {
    const result = lintDecision(source);
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain('no-restricted-imports');
  });

  it('rejects a decision module that opens a file for writing', () => {
    const result = lintDecision(
      "import { constants, openSync } from 'node:fs';\nexport const decide = (path: string) => openSync(path, constants.O_RDWR);",
    );
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain('file-write-policy');
  });

  it.each([
    ['a dynamic import', "export const decide = async () => import('../sqlite-connection.js');"],
    [
      'a dynamic import of a computed name',
      'export const decide = async (name: string) => import(name);',
    ],
    ['require', "export const decide = require('../sqlite-connection.js');"],
    ['require under another name', 'const load = require;\nexport const decide = load;'],
    [
      'an import that requires',
      "import connection = require('../sqlite-connection.js');\nexport const decide = connection;",
    ],
    [
      'createRequire',
      "import { createRequire } from 'node:module';\nexport const decide = createRequire('/')('../sqlite-connection.js');",
    ],
    [
      'the built-in modules of the process',
      "export const decide = process.getBuiltinModule('node:sqlite');",
    ],
    [
      'the built-in modules of the global process',
      "export const decide = globalThis.process.getBuiltinModule('node:sqlite');",
    ],
  ])('rejects a decision module that loads another module through %s', (_label, source) => {
    const result = lintDecision(source);
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain('dependency-policy(static-imports-only)');
  });

  it.each([
    [
      'the functions that only read a file',
      "import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';\nexport const decide = (path: string, bytes: Uint8Array) => {\n  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);\n  readSync(descriptor, bytes);\n  const inspected = [existsSync(path), lstatSync(path), fstatSync(descriptor)];\n  closeSync(descriptor);\n  return inspected;\n};",
    ],
    ['path names', "import path from 'node:path';\nexport const decide = path.join;"],
    [
      'the lineage postures',
      "import type { LineagePosture } from '@stendar/control/lifecycle';\nexport type Decision = LineagePosture;",
    ],
  ])('accepts a decision module that imports %s', (_label, source) => {
    const result = lintDecision(source);
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('no-restricted-imports');
  });
});

describe('integration: CLI test listeners through root lint', () => {
  const listenerModule =
    "'../../../../apps/local-runtime/src/adapters/client-protocol-listener.js'";

  it.each([
    [
      'a named import',
      `import { createTlsLocalIpcClientProtocolListener } from ${listenerModule};\nexport const start = createTlsLocalIpcClientProtocolListener;`,
    ],
    [
      'a namespace import',
      `import * as listener from ${listenerModule};\nexport const start = listener.createTlsLocalIpcClientProtocolListener;`,
    ],
  ])('rejects a CLI test that starts the client protocol listener through %s', (_label, source) => {
    const result = lintWorkspaceFixture({
      parent: 'interfaces/cli/tests',
      files: { 'listener.test.ts': source },
    });
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain('no-restricted-imports');
  });

  it('accepts a CLI test that takes only the listener option types from the listener module', () => {
    const result = lintWorkspaceFixture({
      parent: 'interfaces/cli/tests',
      files: {
        'listener.test.ts': `import type { ClientProtocolListenerOptions } from ${listenerModule};\nexport type Options = ClientProtocolListenerOptions;`,
      },
    });
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('no-restricted-imports');
  });
});

describe('integration: CLI test refusal texts through root lint', () => {
  it.each([
    [
      'a named import of the consent refusal text',
      "import { consentRefusalText } from '../src/integration/consent-prompt.js';\nexport const text = consentRefusalText('no-terminal');",
    ],
    [
      'a namespace import of the consent refusal text',
      "import * as consent from '../src/integration/consent-prompt.js';\nexport const text = consent.consentRefusalText('no-terminal');",
    ],
    [
      'the still-arriving message',
      "import { stillArrivingMessage } from '../src/integration/secret-input.js';\nexport const text = stillArrivingMessage;",
    ],
    [
      'the login refusal table',
      "import { loginPassphraseRefusals } from '../src/integration/login-passphrase.js';\nexport const text = loginPassphraseRefusals.terminalRequired;",
    ],
    [
      'the still-arriving message from a test two folders down',
      "import { stillArrivingMessage } from '../../src/integration/secret-input.js';\nexport const text = stillArrivingMessage;",
    ],
    [
      'the forbidden-secret message',
      "import { forbiddenSecretMessage } from '../src/integration/secret-input.js';\nexport const text = forbiddenSecretMessage;",
    ],
    [
      'the cancelled-answer message',
      "import { cancelledAnswerMessage } from '../src/integration/secret-input.js';\nexport const text = cancelledAnswerMessage;",
    ],
  ])('rejects a CLI test that takes its expected refusal from %s', (_label, source) => {
    const result = lintWorkspaceFixture({
      parent: 'interfaces/cli/tests',
      files: { 'refusal.test.ts': source },
    });
    expect(result.status, result.output).not.toBe(0);
    expect(result.output).toContain('no-restricted-imports');
  });

  it('bans every exported CLI source constant named as a refusal text: a Message that is not a function, or anything ending in Refusals or RefusalText', () => {
    const sourceRoot = resolve(REPO_ROOT, 'interfaces/cli/src');
    const sourceFiles = readdirSync(sourceRoot, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .map((file) => join(sourceRoot, file));
    const refusalTexts = sourceFiles.flatMap((file) =>
      ts
        .createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest)
        .statements.filter(ts.isVariableStatement)
        .filter((statement) =>
          (statement.modifiers ?? []).some(
            (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
          ),
        )
        .flatMap((statement) => [...statement.declarationList.declarations])
        .flatMap((declaration) => {
          if (!ts.isIdentifier(declaration.name)) return [];
          const name = declaration.name.text;
          const computed =
            declaration.initializer !== undefined &&
            (ts.isArrowFunction(declaration.initializer) ||
              ts.isFunctionExpression(declaration.initializer));
          return /(?:Refusals|RefusalText)$/u.test(name) || (name.endsWith('Message') && !computed)
            ? [name]
            : [];
        }),
    );
    const bannedNames = (value: unknown): readonly string[] => {
      if (Array.isArray(value)) return value.flatMap(bannedNames);
      if (typeof value !== 'object' || value === null) return [];
      const names = 'importNames' in value ? value.importNames : undefined;
      if (Array.isArray(names) && names.includes('consentRefusalText')) {
        return names.filter((name) => typeof name === 'string');
      }
      return Object.values(value).flatMap(bannedNames);
    };
    const banned: unknown = JSON.parse(readRepoFile('.oxlintrc.json'));

    expect([...bannedNames(banned)].toSorted()).toEqual([...new Set(refusalTexts)].toSorted());
  });

  it('accepts a CLI test that takes only the consent outcome type from the consent prompt', () => {
    const result = lintWorkspaceFixture({
      parent: 'interfaces/cli/tests',
      files: {
        'refusal.test.ts':
          "import type { ConsentOutcome } from '../src/integration/consent-prompt.js';\nexport type Outcome = ConsentOutcome;",
      },
    });
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('no-restricted-imports');
  });
});

describe('integration: Oxc tooling', () => {
  it('keeps Oxlint configured as the sole root linter', () => {
    const config = readJsonFile(
      '.oxlintrc.json',
      Schema.Struct({
        categories: stringRecord,
        env: Schema.Record(Schema.String, Schema.Boolean),
        ignorePatterns: strings,
        plugins: strings,
        rules: unknownRecord,
        overrides: Schema.Array(
          Schema.Struct({
            files: strings,
            env: Schema.optionalKey(Schema.Record(Schema.String, Schema.Boolean)),
            plugins: Schema.optionalKey(strings),
            rules: Schema.optionalKey(unknownRecord),
          }),
        ),
      }),
    );

    expect(config.env).toMatchObject({
      builtin: true,
      node: true,
    });
    expect(config.categories).toMatchObject({
      correctness: 'error',
      pedantic: 'error',
      perf: 'error',
      style: 'warn',
      suspicious: 'error',
    });
    expect(config.plugins).toEqual(
      matching.arrayContaining(['typescript', 'import', 'promise', 'node', 'unicorn']),
    );
    expect(config.ignorePatterns).toEqual(
      matching.arrayContaining([
        '**/dist/**',
        '**/.next/**',
        '**/.astro/**',
        '**/*.astro',
        '**/node_modules/**',
      ]),
    );
    expect(config.rules).toMatchObject({
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'typescript/await-thenable': 'error',
      'typescript/no-floating-promises': 'error',
      'typescript/no-misused-promises': 'error',
    });
    expect(config.overrides).toContainEqual(
      matching.objectContaining({
        files: ['docs/**/*.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
        env: matching.objectContaining({
          browser: true,
          serviceworker: true,
          worker: true,
        }),
      }),
    );
    expect(config.overrides).toContainEqual(
      matching.objectContaining({
        env: matching.objectContaining({
          browser: true,
          node: true,
          vitest: true,
        }),
        plugins: matching.arrayContaining(['vitest']),
        rules: matching.objectContaining({
          'no-console': 'error',
        }),
      }),
    );

    const rootPackage = readJsonFile('package.json', rootPackageSchema);

    expect(rootPackage.scripts.lint).toBe('oxlint --quiet');
    expect(rootPackage.scripts['lint:types']).toBe('oxlint --type-aware --quiet');
    expect(rootPackage.scripts['lint:fix']).toBe('oxlint --fix');
    expect(rootPackage.devDependencies.oxlint).toBe('catalog:');
    expect(rootPackage.devDependencies['oxlint-tsgolint']).toBe('catalog:');

    expect(existsSync(resolve(REPO_ROOT, 'eslint.config.js'))).toBe(false);
  });

  it('documents every intentionally disabled Oxlint rule', () => {
    const config = readJsonFile(
      '.oxlintrc.json',
      Schema.Struct({
        rules: unknownRecord,
        overrides: Schema.Array(Schema.Struct({ rules: Schema.optionalKey(unknownRecord) })),
      }),
    );
    const curation = readJsonFile(
      'scripts/lint/oxlint-rule-curation.json',
      Schema.Struct({
        groups: Schema.Array(
          Schema.Struct({ id: Schema.String, reason: Schema.String, rules: strings }),
        ),
      }),
    );
    const disabledRules = [
      ...Object.entries(config.rules),
      ...config.overrides.flatMap((override) => Object.entries(override.rules ?? {})),
    ]
      .filter(([, value]) => value === 'off')
      .map(([rule]) => rule)
      .sort();
    const documentedRules = curation.groups.flatMap((group) => group.rules).sort();

    expect([...new Set(disabledRules)]).toEqual([...new Set(documentedRules)]);
    for (const group of curation.groups) {
      expect(group.id).toMatch(/^[a-z0-9-]+$/);
      expect(group.reason.trim().length).toBeGreaterThan(40);
      expect(group.rules.length).toBeGreaterThan(0);
    }
  });

  it('scopes every Oxlint override to paths that exist in the active tree', () => {
    const config = readJsonFile(
      '.oxlintrc.json',
      Schema.Struct({ overrides: Schema.Array(Schema.Struct({ files: strings })) }),
    );
    const prefixes = new Set(
      config.overrides
        .flatMap((override) => override.files)
        .flatMap(expandBraces)
        .map(literalPathPrefix),
    );
    prefixes.delete('');
    const missingPaths = [...prefixes].filter(
      (path) =>
        execFileSync('git', ['ls-files', '--', path], { cwd: REPO_ROOT, encoding: 'utf8' }) === '',
    );

    expect(missingPaths).toEqual([]);
  });

  it('gives type-aware Oxlint a tsconfig that contains every file it lints', () => {
    const { ignorePatterns } = readJsonFile(
      '.oxlintrc.json',
      Schema.Struct({ ignorePatterns: strings }),
    );
    const linted = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
      .split('\n')
      .filter((path) => /\.[cm]?[jt]sx?$/.test(path) && !path.endsWith('.d.ts'))
      .filter((path) => !ignorePatterns.some((glob) => posix.matchesGlob(path, glob)));
    const projects = new Map<string, ReadonlySet<string>>();
    const projectFiles = (config: string): ReadonlySet<string> => {
      const known = projects.get(config);
      if (known) {
        return known;
      }
      const parsed = ts.getParsedCommandLineOfConfigFile(resolve(REPO_ROOT, config), undefined, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
        },
      });
      const files = new Set(parsed?.fileNames.map((file) => relative(REPO_ROOT, file)));
      projects.set(config, files);
      return files;
    };
    const ancestorConfigs = (path: string): string[] => {
      const configs: string[] = [];
      for (let dir = dirname(path); ; dir = dirname(dir)) {
        const config = dir === '.' ? 'tsconfig.json' : `${dir}/tsconfig.json`;
        if (existsSync(resolve(REPO_ROOT, config))) {
          configs.push(config);
        }
        if (dir === '.') {
          return configs;
        }
      }
    };
    const inferred = linted
      .filter((path) => !ancestorConfigs(path).some((config) => projectFiles(config).has(path)))
      .filter((path) => existsSync(resolve(REPO_ROOT, path)));

    expect(inferred).toEqual([]);
  });

  it('keeps every tracked script outside the archive in TypeScript', () => {
    const javascript = execFileSync(
      'git',
      ['ls-files', '--', '*.js', '*.mjs', '*.cjs', '*.jsx', ':!:archive/**'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    )
      .split('\n')
      .filter(Boolean);

    expect(javascript).toEqual([]);
  });

  it('names only files that exist in Oxlint overrides that list a literal path', () => {
    const overrides = readJsonFile(
      '.oxlintrc.json',
      Schema.Struct({
        overrides: Schema.Array(Schema.Struct({ files: Schema.Array(Schema.String) })),
      }),
    ).overrides;
    const missing = overrides
      .flatMap(({ files }) => files)
      .filter((path) => !/[*?{[]/u.test(path) && !existsSync(resolve(REPO_ROOT, path)));

    expect(missing).toEqual([]);
  });

  it('names only scripts that exist in workflow steps and root package scripts', () => {
    const manifestSchema = Schema.Struct({ name: Schema.optionalKey(Schema.String) });
    const packageDirectories = new Map(
      execFileSync('git', ['ls-files', '--', '*package.json', ':!:archive/**'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      })
        .split('\n')
        .filter(Boolean)
        .map((manifest) => [
          readJsonFile(manifest, manifestSchema).name,
          resolve(REPO_ROOT, dirname(manifest)),
        ]),
    );
    const rootScripts = readJsonFile(
      'package.json',
      Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) }),
    ).scripts;
    const workflowLines = readdirSync(resolve(REPO_ROOT, '.github/workflows'))
      .filter((name) => /\.ya?ml$/u.test(name))
      .flatMap((name) => readRepoFile(`.github/workflows/${name}`).split(/\r?\n/u));
    const missing = [...workflowLines, ...Object.values(rootScripts)].flatMap((line) => {
      const filter = /--filter\s+(\S+)\s+exec\b/u.exec(line)?.[1];
      const base = filter === undefined ? REPO_ROOT : packageDirectories.get(filter);
      return [...line.matchAll(/(?<![\w./-])((?:scripts|tests)\/[\w./-]+\.[cm]?[jt]s)(?![\w-])/gu)]
        .map((match) => match[1] ?? '')
        .filter((path) => base === undefined || !existsSync(resolve(base, path)));
    });

    expect(missing).toEqual([]);
  });

  it('runs only scripts that import no packages in workflow jobs that install none', () => {
    const staticImports = (file: string, seen: Set<string>): string[] => {
      if (seen.has(file)) return [];
      seen.add(file);
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
      return source.statements.flatMap((statement) => {
        const specifier =
          (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
          statement.moduleSpecifier !== undefined &&
          ts.isStringLiteral(statement.moduleSpecifier)
            ? statement.moduleSpecifier.text
            : undefined;
        if (specifier === undefined || specifier.startsWith('node:')) return [];
        if (specifier.startsWith('.')) {
          return staticImports(resolve(dirname(file), specifier), seen);
        }
        return [`${relative(REPO_ROOT, file)} imports ${specifier}`];
      });
    };
    const workflows = readdirSync(resolve(REPO_ROOT, '.github/workflows')).filter((name) =>
      /\.ya?ml$/u.test(name),
    );
    const packageImports = workflows.flatMap((name) => {
      const workflow = readRepoFile(`.github/workflows/${name}`);
      const jobs = [
        ...workflow.slice(workflow.indexOf('\njobs:')).matchAll(/^ {2}([\w-]+):\s*$/gmu),
      ].map((match) => match[1] ?? '');
      return jobs
        .map((job) => extractJobBlock(workflow, job))
        .filter((job) => !/pnpm install|npm ci\b/u.test(job))
        .flatMap((job) => [...job.matchAll(/\bnode\s+((?:scripts|tests)\/[\w./-]+\.ts)\b/gu)])
        .flatMap((match) => staticImports(resolve(REPO_ROOT, match[1] ?? ''), new Set()))
        .map((hit) => `${name}: ${hit}`);
    });

    expect(packageImports).toEqual([]);
  });

  it('runs Oxlint in CI immediately after install', () => {
    const workflow = extractJobBlock(readRepoFile('.github/workflows/ci.yml'), 'static-analysis');
    const installIndex = extractWorkflowStepIndex(workflow, 'Install dependencies');
    const lintIndex = extractWorkflowStepIndex(workflow, 'Lint workspace');
    const formatIndex = extractWorkflowStepIndex(workflow, 'Format workspace');
    const lintStep = extractWorkflowStep(workflow, 'Lint workspace');

    expect(lintIndex).toBeGreaterThan(installIndex);
    expect(lintIndex).toBeLessThan(formatIndex);
    expect(lintStep).toContain('run: node scripts/ci/select-scope.ts --check lint');
    expect(workflow).not.toContain('corepack pnpm turbo lint');
  });

  it('runs type-aware Oxlint after typecheck in static analysis', () => {
    const workflow = extractJobBlock(readRepoFile('.github/workflows/ci.yml'), 'static-analysis');
    const typecheckIndex = extractWorkflowStepIndex(workflow, 'Typecheck workspace');
    const typeAwareLintIndex = extractWorkflowStepIndex(workflow, 'Lint type-aware workspace');
    const typeAwareLintStep = extractWorkflowStep(workflow, 'Lint type-aware workspace');

    expect(typeAwareLintIndex).toBeGreaterThan(typecheckIndex);
    expect(typeAwareLintStep).toContain('run: node scripts/ci/select-scope.ts --check lint:types');
  });

  it('treats a string-literal template interpolation as a type-aware error', () => {
    const result = lintTypeAwareFixture("export const value = `${'prefix'}suffix`;\n");

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('no-unnecessary-template-expression');
  });

  it('leaves a string-literal template interpolation unreported without type-aware Oxlint', () => {
    const result = lintRuntimeFixture("export const value = `${'prefix'}suffix`;\n");

    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('no-unnecessary-template-expression');
  });

  it('accepts a template interpolation of a string variable under type-aware Oxlint', () => {
    const result = lintTypeAwareFixture(
      "const prefix = 'prefix';\nexport const value = `${prefix}suffix`;\n",
    );

    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toContain('no-unnecessary-template-expression');
  });

  it('keeps Oxfmt configured as the sole root formatter', () => {
    const config = readJsonFile(
      '.oxfmtrc.json',
      Schema.Struct({
        singleQuote: Schema.Boolean,
        semi: Schema.Boolean,
        trailingComma: Schema.String,
        printWidth: Schema.Number,
        tabWidth: Schema.Number,
        ignorePatterns: strings,
      }),
    );
    const rootPackage = readJsonFile('package.json', rootPackageSchema);
    const workspace = readRepoFile('pnpm-workspace.yaml');
    const turbo = readJsonFile('turbo.json', Schema.Struct({ tasks: unknownRecord }));

    expect(config).toEqual({
      singleQuote: true,
      semi: true,
      trailingComma: 'all',
      printWidth: 100,
      tabWidth: 2,
      ignorePatterns: ['**/.astro/**', '**/*.astro'],
    });
    expect(rootPackage.scripts.format).toBe('oxfmt --check');
    expect(rootPackage.scripts['format:fix']).toBe('oxfmt');
    expect(rootPackage.devDependencies.oxfmt).toBe('catalog:');
    expect(rootPackage.devDependencies).not.toHaveProperty('prettier');
    expect(workspace).toContain('  oxfmt: 0.56.0');
    expect(workspace).not.toMatch(/^\s+prettier:/m);
    expect(turbo.tasks).not.toHaveProperty('format');
    expect(existsSync(resolve(REPO_ROOT, '.prettierrc.json'))).toBe(false);
  });

  it('runs Oxfmt in CI between lint and typecheck', () => {
    const workflow = extractJobBlock(readRepoFile('.github/workflows/ci.yml'), 'static-analysis');
    const lintIndex = extractWorkflowStepIndex(workflow, 'Lint workspace');
    const formatIndex = extractWorkflowStepIndex(workflow, 'Format workspace');
    const typecheckIndex = extractWorkflowStepIndex(workflow, 'Typecheck workspace');
    const formatStep = extractWorkflowStep(workflow, 'Format workspace');

    expect(formatIndex).toBeGreaterThan(lintIndex);
    expect(formatIndex).toBeLessThan(typecheckIndex);
    expect(formatStep).toContain('run: node scripts/ci/select-scope.ts --check format');
  });

  it('keeps package.json dependency map keys in lexicographic order', () => {
    for (const manifestPath of collectPackageManifests()) {
      const relativePath = manifestPath.slice(REPO_ROOT.length + 1);

      const manifest = readJsonFile(relativePath, unknownRecord);

      for (const mapName of manifestDependencySections) {
        const map = manifest[mapName];
        if (map === undefined) {
          continue;
        }

        if (map === null || typeof map !== 'object' || Array.isArray(map)) {
          throw new Error(`${relativePath} ${mapName} must be a JSON object`);
        }

        const keys = Object.keys(map);
        expect(keys, `${relativePath} ${mapName} keys must stay lexicographic`).toEqual(
          [...keys].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
        );
      }
    }
  });

  it('runs staged Oxlint and Oxfmt from the pre-commit hook', () => {
    const preCommit = readRepoFile('.githooks/pre-commit');

    expect(preCommit).toContain('check_staged_oxlint');
    expect(preCommit).toContain('node_modules/.bin/oxlint');
    expect(preCommit).toContain('"${oxlint_bin}" --quiet "${staged_files[@]}"');
    expect(preCommit).toContain('oxlint not found - run pnpm install');
    expect(preCommit).toContain('check_staged_oxfmt');
    expect(preCommit).toContain('node_modules/.bin/oxfmt');
    expect(preCommit).toContain('oxfmt not found - run pnpm install');
    expect(preCommit).toContain('git diff --cached --name-only --diff-filter=ACMR -z');
    expect(preCommit).toContain('git stash push --quiet --keep-index --include-untracked');
    expect(preCommit).toContain('restore_stashed_unstaged_changes');
    expect(preCommit).toContain('git stash pop --quiet');
    expect(preCommit).not.toContain('partial staging is unsupported');
    expect(preCommit).not.toContain('--fix');

    expect(preCommit).toContain('sequencer_in_progress');
    expect(preCommit).toContain('MERGE_HEAD');
    expect(preCommit).toContain('CHERRY_PICK_HEAD');
    expect(preCommit).toContain('REVERT_HEAD');
  });

  it('pipes Git directly and uses fixed Bash programs for hook tests', () => {
    const harnesses = [
      'scripts/security/forbidden-paths.test.ts',
      'scripts/security/gitleaks-pre-commit.test.ts',
      'tests/integration/oxc-tooling.test.ts',
    ];
    const isHookParameter = (expression: ts.Expression, index: number): boolean => {
      if (!ts.isIdentifier(expression)) return false;
      const owner = ts.findAncestor(expression, ts.isBlock)?.parent;
      const parameter =
        owner && ts.isFunctionDeclaration(owner) && owner.name?.text === 'runHookBash'
          ? owner.parameters[index]?.name
          : undefined;
      return (
        parameter !== undefined && ts.isIdentifier(parameter) && parameter.text === expression.text
      );
    };

    const fixedBashSource = (expression: ts.Expression): boolean => {
      if (ts.isStringLiteralLike(expression)) return true;
      if (!ts.isCallExpression(expression) || !ts.isPropertyAccessExpression(expression.expression))
        return false;
      const { name, expression: pieces } = expression.expression;
      const [separator] = expression.arguments;
      return (
        name.text === 'join' &&
        ts.isArrayLiteralExpression(pieces) &&
        separator !== undefined &&
        ts.isStringLiteral(separator) &&
        pieces.elements.every((piece) => ts.isStringLiteralLike(piece) || isHookParameter(piece, 0))
      );
    };

    const findings = harnesses.flatMap((path) => {
      const source = ts.createSourceFile(path, readRepoFile(path), ts.ScriptTarget.Latest, true);
      const unsafeSources: ts.Node[] = [];
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const [command, args] = node.arguments;
          if (
            ts.isIdentifier(node.expression) &&
            node.expression.text === 'runHookBash' &&
            (!command || !fixedBashSource(command))
          ) {
            unsafeSources.push(command ?? node);
          }
          if (command && ts.isStringLiteral(command) && command.text === 'bash') {
            if (
              path === 'scripts/security/forbidden-paths.test.ts' ||
              !args ||
              !ts.isArrayLiteralExpression(args)
            ) {
              unsafeSources.push(args ?? node);
            } else {
              const [mode, script, ...scriptArgs] = args.elements;
              const isHookFile =
                path === 'scripts/security/gitleaks-pre-commit.test.ts' &&
                args.elements.length === 1 &&
                mode !== undefined &&
                ts.isStringLiteral(mode) &&
                mode.text === './.githooks/pre-commit';
              const isFixedCommand =
                mode !== undefined &&
                ts.isStringLiteral(mode) &&
                mode.text === '-c' &&
                script !== undefined &&
                fixedBashSource(script) &&
                scriptArgs.every(
                  (arg) =>
                    ts.isStringLiteralLike(arg) ||
                    (path === 'scripts/security/gitleaks-pre-commit.test.ts' &&
                      ts.isSpreadElement(arg) &&
                      isHookParameter(arg.expression, 1)),
                );
              if (!isHookFile && !isFixedCommand) unsafeSources.push(script ?? args);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);

      return unsafeSources.map((node) => {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        return `${path}:${line + 1}`;
      });
    });

    expect(findings, 'Use direct process piping and fixed Bash programs for hook fixtures').toEqual(
      [],
    );
  });
});

describe('integration: pre-commit hook merge safety', () => {
  it('skips the stash during a merge, cherry-pick or revert so the commit keeps every parent, and still stashes a normal commit', () => {
    const output = withOxcHookFixture((cwd) =>
      execFileSync(
        'bash',
        [
          '-c',
          `
set -eu
hook="$PWD/pre-commit"
T=""; T2=""
cleanup() { [ -n "$T" ] && rm -rf "$T"; [ -n "$T2" ] && rm -rf "$T2"; }
trap cleanup EXIT

T="$(mktemp -d)"
cd "$T"
git init -q
git config user.email ci@example.com
git config user.name CI
echo base > a.txt; git add a.txt
git -c commit.gpgsign=false commit -qm base
git checkout -q -b feature
echo feat > b.txt; git add b.txt
git -c commit.gpgsign=false commit -qm feat
git checkout -q -
echo main > c.txt; git add c.txt
git -c commit.gpgsign=false commit -qm main
git merge --no-ff --no-commit feature >/dev/null 2>&1 || true
echo junk > untracked.txt

source "$hook"

test -e .git/MERGE_HEAD
stash_unstaged_changes_for_staged_checks
test -e .git/MERGE_HEAD
test "\${OXC_UNSTAGED_STASHED}" = "0"
restore_stashed_unstaged_changes
git add -A
GIT_AUTHOR_NAME=CI GIT_AUTHOR_EMAIL=ci@example.com \
  GIT_COMMITTER_NAME=CI GIT_COMMITTER_EMAIL=ci@example.com \
  git -c commit.gpgsign=false commit -qm merge --no-verify
test "$(git rev-list --parents -n1 HEAD | awk '{print NF}')" = "3"
echo MERGE_OK

T2="$(mktemp -d)"
cd "$T2"
git init -q
git config user.email ci@example.com
git config user.name CI
echo one > f.txt; git add f.txt
git -c commit.gpgsign=false commit -qm one
echo two >> f.txt
OXC_UNSTAGED_STASHED=0
stash_unstaged_changes_for_staged_checks
test "\${OXC_UNSTAGED_STASHED}" = "1"
restore_stashed_unstaged_changes
echo CONTROL_OK
echo ALL_OK
`,
        ],
        { cwd, encoding: 'utf8', timeout: 30_000 },
      ),
    );

    expect(output).toContain('MERGE_OK');
    expect(output).toContain('CONTROL_OK');
    expect(output).toContain('ALL_OK');
  });
});

describe('integration: pre-commit hook oxfmt ignore handling', () => {
  it('does not abort when every staged file is excluded by oxfmt ignore rules', () => {
    const output = withOxcHookFixture((cwd) => {
      symlinkSync(resolve(REPO_ROOT, 'node_modules'), join(cwd, 'node_modules'), 'junction');
      return execFileSync(
        'bash',
        [
          '-c',
          `
set -eu
hook="$PWD/pre-commit"
REAL_NODE_MODULES="$PWD/node_modules"
test -x "$REAL_NODE_MODULES/.bin/oxfmt" || { echo "NO_OXFMT"; exit 9; }
T="$(mktemp -d)"
# Remove the node_modules symlink explicitly before deleting the temp tree so the
# real node_modules (its target) can never be recursed into.
cleanup() { rm -f "$T/node_modules" 2>/dev/null || true; rm -rf "$T"; }
trap cleanup EXIT
cd "$T"
git init -q
git config user.email ci@example.com
git config user.name CI
mkdir -p internal/apps/web
ln -s "$REAL_NODE_MODULES" node_modules
cat > .oxfmtrc.json <<JSON
{ "singleQuote": true, "semi": true, "trailingComma": "all", "printWidth": 100, "tabWidth": 2, "ignorePatterns": ["internal/apps/web/next-env.d.ts"] }
JSON
echo seed > seed.txt
git add seed.txt
git -c commit.gpgsign=false commit -qm seed
printf "import   './x'\n" > internal/apps/web/next-env.d.ts

source "$hook"

git reset -q
git add internal/apps/web/next-env.d.ts
rc=0; check_staged_oxfmt || rc=$?
echo "EXCLUDED_ONLY_RC=$rc"

printf "export const a = 1;\n" > good.ts
git add good.ts
rc=0; check_staged_oxfmt || rc=$?
echo "GOOD_RC=$rc"

printf "export const b=1\n" > bad.ts
git add bad.ts
rc=0; check_staged_oxfmt || rc=$?
echo "BAD_RC=$rc"
echo DONE
`,
        ],
        { cwd, encoding: 'utf8', timeout: 30_000 },
      );
    });

    expect(output).toContain('EXCLUDED_ONLY_RC=0');
    expect(output).toContain('GOOD_RC=0');
    expect(output).toMatch(/BAD_RC=[1-9]/);
    expect(output).toContain('DONE');
  });
});
