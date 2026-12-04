import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const fixtureDirectory = 'tests/fixtures/log-annotations-compile-fail';
let compilerOutput = '';
let compilerStatus: number | null = null;

const compilerErrorIn = (fixture: string): string =>
  compilerOutput
    .split('\n')
    .filter((line) => line.startsWith(`${fixtureDirectory}/${fixture}(`))
    .join('\n');

describe('annotateLog', () => {
  beforeAll(() => {
    const result = spawnSync(
      process.execPath,
      [
        resolve(packageRoot, '../node_modules/typescript/bin/tsc'),
        '-p',
        resolve(packageRoot, fixtureDirectory, 'tsconfig.json'),
        '--pretty',
        'false',
      ],
      { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
    );
    compilerOutput = `${result.stdout}\n${result.stderr}`;
    compilerStatus = result.status;
  }, 35_000);

  it('refuses to compile an error annotation whose tag is not a listed log error tag', () => {
    expect(compilerStatus).not.toBe(0);
    expect(compilerErrorIn('new-error-tag.ts')).toContain(
      `Type '"NewlyDeclaredError"' is not assignable`,
    );
  });

  it('refuses to compile a sweep annotation written through annotateLog, which names no sweep list', () => {
    expect(compilerErrorIn('inferred-sweep.ts')).toContain(
      "Type 'string' is not assignable to type 'never'",
    );
  });

  it('refuses to compile a sweep annotation that is not in the sweep list its producer registered', () => {
    expect(compilerErrorIn('unlisted-sweep.ts')).toContain(
      `Type '"enrollment_secrets"' is not assignable to type '"secret_effects"'`,
    );
  });

  it.each([
    ['accepts any string', 'open-annotation-schema.ts'],
    ['brands any string as a closed value', 'branded-annotation-schema.ts'],
  ])('refuses to compile a forwarded annotation schema that %s', (_name, fixture) => {
    expect(compilerErrorIn(fixture)).toContain(
      "is missing the following properties from type 'ClosedLogAnnotation<string>': closes, read",
    );
  });

  it.each([
    ['a held action', 'held-error-annotation.ts'],
    ['a secret effect left for recovery', 'recovery-error-annotation.ts'],
  ])(
    'refuses to compile an error annotation carried into the failure annotations of %s',
    (_name, fixture) => {
      expect(compilerErrorIn(fixture)).toContain("is not assignable to type 'HeldLogAnnotations'");
    },
  );

  it('refuses to compile a sweep annotation in the failure annotations of a secret effect left for recovery', () => {
    expect(compilerErrorIn('recovery-sweep.ts')).toContain(
      "Type 'string' is not assignable to type 'undefined'",
    );
  });
});
