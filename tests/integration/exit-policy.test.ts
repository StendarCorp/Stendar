import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';
import { ruleOwners } from '../rule-owners.js';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');

function lintFixture(source: string) {
  return lintWorkspaceFixture({
    parent: 'control/src',
    files: {
      'program.ts': `import { Cause, Effect, Exit } from 'effect';\nexport { Cause, Exit };\ndeclare const work: Effect.Effect<number, Error>;\n${source}\n`,
    },
  });
}

describe('integration: an Effect.exit result is read through its cause', () => {
  it.each([
    [
      'a call tested with Exit.isFailure',
      'export const program = Effect.gen(function* () {\n  const exit = yield* Effect.exit(work);\n  if (Exit.isFailure(exit)) return 0;\n  return exit.value;\n});',
    ],
    [
      'a piped exit tested with Exit.isSuccess',
      'export const program = Effect.gen(function* () {\n  const exit = yield* work.pipe(Effect.exit);\n  return Exit.isSuccess(exit) ? exit.value : 0;\n});',
    ],
    [
      'a run exit tested by its tag',
      "export const read = async () => {\n  const exit = await Effect.runPromise(Effect.exit(work));\n  return exit._tag === 'Success';\n};",
    ],
  ])('rejects %s', (_name, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('exit-policy(inspect-cause)');
  });

  it.each([
    [
      'an exit whose cause is read',
      'export const program = Effect.gen(function* () {\n  const exit = yield* Effect.exit(work);\n  if (Exit.isSuccess(exit)) return exit.value;\n  return yield* Effect.failCause(exit.cause);\n});',
    ],
    [
      'an exit handed to Exit.match',
      'export const program = Effect.gen(function* () {\n  const exit = yield* Effect.exit(work);\n  return Exit.match(exit, { onSuccess: (value) => value, onFailure: (cause) => Cause.pretty(cause).length });\n});',
    ],
    [
      'a typed failure caught without an exit',
      'export const program = work.pipe(Effect.catch(() => Effect.succeed(0)));',
    ],
  ])('accepts %s', (_name, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(0);
  });
});

const naturalExitRule = 'exit-policy(natural-exit)';

function lintTestCode(source: string, name = 'harness.ts') {
  const result = lintWorkspaceFixture({ parent: 'tests/integration', files: { [name]: source } });
  return { ...result, hits: result.output.split(naturalExitRule).length - 1 };
}

function lintCliFixture(source: string) {
  return lintWorkspaceFixture({
    parent: 'interfaces/cli/src/integration',
    files: { 'command.ts': `${source}\n` },
  });
}

describe('integration: a CLI module takes its exit codes from the one exit code table', () => {
  it.each([
    [
      'a rejection code',
      'const rejectedExitCode = 2;\nexport const rejected = () => rejectedExitCode;',
    ],
    ['an exported connection failure code', 'export const connectionFailureExitCode = 4;'],
    ['an exitCode field in a result', "export const reported = { kind: 'reported', exitCode: 2 };"],
    ['a record of exit codes', 'export const checkExitCode = { match: 0, changed: 2 };'],
  ])('rejects %s kept as its own number', (_name, source) => {
    const result = lintCliFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('exit-policy(shared-exit-codes)');
  });

  it('accepts the exit code table itself', () => {
    const result = lintCliFixture(
      'export const integrationExitCodes = { success: 0, rejection: 2 } as const;',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a name for a code it reads from the table', () => {
    const result = lintCliFixture(
      'declare const integrationExitCodes: { readonly rejection: 2 };\nconst rejectedExitCode = integrationExitCodes.rejection;\nexport const rejected = () => rejectedExitCode;',
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: test code lets its process end by itself', () => {
  it.each([
    ['a process.exit call', 'process.exit(0);\n'],
    ['process.exit through globalThis', 'globalThis.process.exit(1);\n'],
    ['process.exit named by a string key', "process['exit'](2);\n"],
    ['process.exit taken as a value', 'export const stop = process.exit;\n'],
    ['exit destructured from process', 'const { exit } = process;\nexit(0);\n'],
    ['exit destructured by assignment', 'let exit;\n({ exit } = process);\nexit(0);\n'],
    ['process.exit through global', 'global.process.exit(1);\n'],
    ['process named by a string key on globalThis', "globalThis['process'].exit(1);\n"],
    ['process.exit on an alias of process', 'const host = process;\nhost.exit(0);\n'],
    [
      'process.exit on the default import of node:process',
      "import host from 'node:process';\nhost.exit(0);\n",
    ],
    ['exit imported from node:process', "import { exit } from 'node:process';\nexit(0);\n"],
    ['process.reallyExit', 'process.reallyExit(0);\n'],
    ['process.abort', 'process.abort();\n'],
    [
      'process.exit in a program the test writes',
      "export const program = `process.stdout.write('done');\\nprocess.exit(0);`;\n",
    ],
  ])('rejects %s and names the owners list', (_name, source) => {
    const result = lintTestCode(source);
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBeGreaterThan(0);
    expect(result.output).toContain('exit-policy owners in .oxlintrc.json');
  });

  it.each([
    ['an exit code set for a natural end', 'process.exitCode = 1;\n'],
    ['a usage error thrown', "throw new Error('usage: harness.ts <report path>');\n"],
    [
      'an exit code set in a program the test writes',
      "export const program = 'process.exitCode = 2;';\n",
    ],
    [
      'an exit method on a local value named process',
      'const process = { exit: (code: number) => code };\nexport const code = process.exit(0);\n',
    ],
  ])('accepts %s', (_name, source) => {
    const result = lintTestCode(source);
    expect(result.hits, result.output).toBe(0);
  });
});

describe('integration: the exit-policy owners list', () => {
  it.each(ruleOwners('exit-policy/natural-exit').map((owner) => [owner.path] as const))(
    '%s exists and still ends its process with process.exit',
    (path) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
      const result = lintTestCode(readFileSync(absolute, 'utf8'), basename(path));
      expect(
        result.hits,
        `${path} no longer calls process.exit; remove it from the owners`,
      ).toBeGreaterThan(0);
    },
  );
});
