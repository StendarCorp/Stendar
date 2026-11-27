import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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
