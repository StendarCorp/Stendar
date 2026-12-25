import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  closedLogAnnotations,
  identifierLogAnnotation,
  listedLogAnnotation,
} from '@stendar/control/resources';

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
      "is missing the following properties from type 'ClosedLogAnnotation<string>': read, [closedByThisModule]",
    );
  });

  it('refuses to compile a forwarded annotation this module did not close', () => {
    expect(compilerErrorIn('hand-built-annotation.ts')).toContain(
      "Property '[closedByThisModule]' is missing in type",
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

describe('a closed log annotation reads a value its schema or list accepts and withholds every other', () => {
  it('forwards only the generated identifier shape when its schema accepts any string', () => {
    const annotation = identifierLogAnnotation(z.string());
    const identifier = `con_${'a'.repeat(32)}`;

    expect([
      annotation.read(identifier),
      annotation.read(`con_${'A'.repeat(32)}`),
      annotation.read(`ghp_${'z'.repeat(36)}`),
      annotation.read('session=con_1; Path=/'),
      annotation.read(`${identifier} `),
      annotation.read(identifier.length),
    ]).toEqual([
      { kind: 'forwarded', value: identifier },
      { kind: 'withheld' },
      { kind: 'withheld' },
      { kind: 'withheld' },
      { kind: 'withheld' },
      { kind: 'withheld' },
    ]);
  });

  it('withholds an identifier a transforming schema appended text to', () => {
    const identifier = `con_${'a'.repeat(32)}`;
    const annotation = identifierLogAnnotation(
      z.string().transform((value) => `${value}; Set-Cookie: session=planted`),
    );

    expect(annotation.read(identifier)).toEqual({ kind: 'withheld' });
  });

  it('withholds a value a transforming schema would turn into a listed value', () => {
    const annotation = identifierLogAnnotation(
      z.string().transform((value) => `con_${'a'.repeat(32)}${value}` as `con_${string}`),
    );

    expect(annotation.read(`K${randomBytes(32).toString('hex').slice(1)}`)).toEqual({
      kind: 'withheld',
    });
  });

  it('refuses a forwarded annotation whose read a spread of a closed annotation carried', () => {
    const forged = {
      ...listedLogAnnotation(['secret_effects']),
      read: (value: unknown) => ({ kind: 'forwarded', value: String(value) }) as const,
    };

    expect(() =>
      closedLogAnnotations({
        actionId: listedLogAnnotation(['act_1']),
        cancellationRequestId: listedLogAnnotation(['acr_1']),
        connectionId: listedLogAnnotation(['con_1']),
        secretEffectId: listedLogAnnotation(['sef_1']),
        channelId: listedLogAnnotation(['mch_1']),
        referenceId: listedLogAnnotation(['mrf_1']),
        requestId: listedLogAnnotation(['cer_1']),
        error: listedLogAnnotation(['StorageOpenError']),
        sweep: forged,
      }),
    ).toThrow(/sweep/u);
  });

  it('forwards a listed value and withholds a value the list does not hold', () => {
    const annotation = listedLogAnnotation(['secret_effects', 'enrollment_claims']);

    expect([
      annotation.read('enrollment_claims'),
      annotation.read('Secret_Effects'),
      annotation.read(Object.create({ toString: () => 'secret_effects' })),
    ]).toEqual([
      { kind: 'forwarded', value: 'enrollment_claims' },
      { kind: 'withheld' },
      { kind: 'withheld' },
    ]);
  });
});
