import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');

function lintFixture(source: string) {
  const directory = mkdtempSync(join(repositoryRoot, 'control/src', 'exit-policy-fixture-'));
  try {
    const file = join(directory, 'program.ts');
    writeFileSync(
      file,
      `import { Cause, Effect, Exit } from 'effect';\nexport { Cause, Exit };\ndeclare const work: Effect.Effect<number, Error>;\n${source}\n`,
    );
    const result = spawnSync('corepack', ['pnpm', 'lint', file], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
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
  const directory = mkdtempSync(join(repositoryRoot, 'tests/integration', 'exit-fixture-'));
  try {
    const file = join(directory, name);
    writeFileSync(file, source);
    const result = spawnSync('corepack', ['pnpm', 'lint', file], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    const output = result.stdout + result.stderr;
    return { status: result.status, output, hits: output.split(naturalExitRule).length - 1 };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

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

interface ExitOwner {
  readonly path: string;
  readonly reason: string;
}

const exitOwners = (): readonly ExitOwner[] => {
  const config = JSON.parse(readFileSync(join(repositoryRoot, '.oxlintrc.json'), 'utf8')) as {
    readonly overrides: readonly { readonly rules?: Record<string, unknown> }[];
  };
  return config.overrides.flatMap((override) => {
    const setting = override.rules?.['exit-policy/natural-exit'];
    if (!Array.isArray(setting)) return [];
    const options = setting[1] as { readonly owners?: ExitOwner[] };
    return options.owners ?? [];
  });
};

describe('integration: the exit-policy owners list', () => {
  it.each(exitOwners().map((owner) => [owner.path] as const))(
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
