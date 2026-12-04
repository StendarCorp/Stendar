import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { Cause } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { matching } from '../../tests/matchers.ts';
import { loggedErrorNames, renderGeneratedModule } from './check-log-error-names.ts';

const roots: string[] = [];
const driverSource = 'SetCode(env, SQLITE_IOERR_WRITE, "SQLITE_IOERR_WRITE");';

function listedIn(files: Readonly<Record<string, string>>) {
  const repoRoot = mkdtempSync(join(tmpdir(), 'stendar-log-error-names-'));
  roots.push(repoRoot);
  const entries = {
    'package.json': '{"name":"root"}',
    'pnpm-workspace.yaml': "packages:\n  - 'control'\n",
    'control/package.json': '{"name":"@stendar/control"}',
    ...files,
  };
  for (const [path, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(repoRoot, path)), { recursive: true });
    writeFileSync(join(repoRoot, path), content);
  }
  return loggedErrorNames({
    repoRoot,
    trackedFiles: Object.keys(entries),
    runtimeModules: [{ Cause }],
    driverSource,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('the error names a daemon log line can carry follow the producers that declare them', () => {
  it('lists the tag of a tagged error, the name a subclass sets and the name a member write sets', () => {
    const { listed, problems } = listedIn({
      'control/src/errors.ts': [
        "import { Data } from 'effect';",
        "export class StorageOpenError extends Data.TaggedError('StorageOpenError')<{",
        '  readonly path: string;',
        '}> {}',
        'export class CustodyUnavailable extends Error {',
        "  override readonly name = 'CustodyUnavailable';",
        '}',
        'export const aborted = (): Error => {',
        "  const error = new Error('aborted');",
        "  error.name = 'AbortError';",
        '  return error;',
        '};',
      ].join('\n'),
    });

    expect({ problems, listed: listed.names }).toEqual({
      problems: [],
      listed: matching.arrayContaining(['AbortError', 'CustodyUnavailable', 'StorageOpenError']),
    });
  });

  it('lists the name a DOMException carries and the name a failure guard compares', () => {
    const { listed } = listedIn({
      'control/src/crypto.ts': [
        'export const refused = (cause: unknown): boolean =>',
        "  cause instanceof DOMException && cause.name === 'OperationError';",
        "export const refusal = (): DOMException => new DOMException('refused', 'DataError');",
      ].join('\n'),
    });

    expect(listed.names).toEqual(matching.arrayContaining(['DataError', 'OperationError']));
  });

  it('lists the runtime error names the Effect package declares, which Effect.try can produce', () => {
    const { listed } = listedIn({});

    expect(listed.names).toEqual(
      matching.arrayContaining(['NoSuchElementError', 'TimeoutError', 'UnknownError']),
    );
  });

  it('lists the code a producer declares and the result codes the SQLite driver declares', () => {
    const { listed } = listedIn({
      'control/src/state-file.ts': [
        'export class StateFileShortWrite extends Error {',
        "  override readonly name = 'StateFileShortWrite';",
        "  readonly code = 'ESHORTWRITE';",
        '}',
        'export const held = (): Error =>',
        "  Object.assign(new Error('held'), { code: 'DIAGNOSTICS_LOCK_HELD' });",
      ].join('\n'),
    });

    expect({ codes: listed.codes, sqliteCodes: listed.sqliteCodes }).toEqual({
      codes: ['DIAGNOSTICS_LOCK_HELD', 'ESHORTWRITE'],
      sqliteCodes: ['SQLITE_IOERR_WRITE'],
    });
  });

  it('leaves out an error class that only a file outside package source declares', () => {
    const { listed } = listedIn({
      'control/tests/venue.ts': [
        "import { Data } from 'effect';",
        "export class VenueStorageUnavailable extends Data.TaggedError('VenueStorageUnavailable')<{",
        '  readonly bindingId: string;',
        '}> {}',
      ].join('\n'),
    });

    expect(listed.names).not.toContain('VenueStorageUnavailable');
  });

  it('refuses an error subclass that sets no name, which would log under the name of its base', () => {
    const { listed, problems } = listedIn({
      'control/src/locks.ts': 'export class SetupInProgress extends Error {}',
    });

    expect({ problems, listed: listed.names }).toEqual({
      problems: [
        matching.stringContaining(
          'control/src/locks.ts:1 class SetupInProgress extends Error and sets no name',
        ),
      ],
      listed: matching.not.arrayContaining(['SetupInProgress']),
    });
  });

  it('refuses an error tag and an error name that an expression builds', () => {
    const { problems } = listedIn({
      'control/src/built.ts': [
        "import { Data } from 'effect';",
        "declare const suffix: 'Rejected';",
        'export class Built extends Data.TaggedError(`Plan${suffix}`)<{',
        '  readonly reason: string;',
        '}> {}',
        'export class Named extends Error {',
        '  constructor(name: string) {',
        "    super('refused');",
        '    this.name = name;',
        '  }',
        '}',
      ].join('\n'),
    });

    expect(problems).toEqual(
      matching.arrayContaining([
        matching.stringContaining('control/src/built.ts:3 builds the _tag of an error'),
        matching.stringContaining('control/src/built.ts:9 builds the name of an error'),
      ]),
    );
  });

  it.each([
    [
      'a member write on an error a local holds',
      ['export const aborted = (tag: string): Error => {', "  const error = new Error('x');"],
      '  error.name = tag;',
    ],
    [
      'a member write on a caught error',
      ['export const rethrow = (tag: string): void => {', '  try {', "    throw new Error('x');"],
      '  } catch (error) { error.name = tag;',
    ],
    [
      'an Object.assign call on an error a local holds',
      ['export const named = (tag: string): Error => {', "  const error = new Error('x');"],
      '  Object.assign(error, { name: tag });',
    ],
    [
      'an Object.defineProperty call on an error a local holds',
      ['export const named = (tag: string): Error => {', "  const error = new Error('x');"],
      "  Object.defineProperty(error, 'name', { value: tag });",
    ],
    [
      'an Object.defineProperties call on an error a local holds',
      ['export const named = (tag: string): Error => {', "  const error = new Error('x');"],
      '  Object.defineProperties(error, { name: { value: tag } });',
    ],
    [
      'a shorthand name in an Object.assign call',
      ['export const named = (name: string): Error => {', "  const error = new Error('x');"],
      '  Object.assign(error, { name });',
    ],
    [
      'a spread in an Object.assign call',
      [
        'declare const carried: { readonly name: string };',
        'export const named = (): Error => {',
        "  const error = new Error('x');",
      ],
      '  Object.assign(error, { ...carried });',
    ],
    [
      'an element access on an error a local holds',
      ['export const named = (tag: string): Error => {', "  const error = new Error('x');"],
      "  error['name'] = tag;",
    ],
    [
      'a cast of an error a local holds',
      ['export const named = (tag: string): Error => {', '  const error: unknown = new Error();'],
      '  (error as Error).name = tag;',
    ],
    [
      'a member write on an error a parameter holds',
      ['export const named = (error: Error, tag: string): Error => {'],
      '  error.name = tag;',
    ],
    [
      'a member write on an error subclass a local holds',
      [
        'export class StartInProgress extends Error {',
        "  override readonly name = 'StartInProgress';",
        '}',
        'export const named = (tag: string): Error => {',
        '  const error = new StartInProgress();',
      ],
      '  error.name = tag;',
    ],
    [
      'a compound assignment on an error a local holds',
      ['export const named = (tag: string): Error => {', "  const error = new Error('x');"],
      '  error.name += tag;',
    ],
    [
      'a nullish assignment on an error a local holds',
      ['export const named = (tag: string): Error => {', "  const error = new Error('x');"],
      '  error.name ??= tag;',
    ],
    [
      'a member write on a local that a cast initializes',
      [
        'export const named = (caught: unknown, tag: string): Error => {',
        '  const error = caught as Error;',
      ],
      '  error.name = tag;',
    ],
    [
      'a member write on a local that an untyped call returns',
      [
        'declare const made: () => Error;',
        'export const named = (tag: string): Error => {',
        '  const error = made();',
      ],
      '  error.name = tag;',
    ],
    [
      'a member write on a caught error a callback parameter holds',
      [
        'export const named = (work: Promise<void>, tag: string): Error => {',
        "  const error = new Error('x');",
        '  void work.catch((caught) => {',
      ],
      '    caught.name = tag; });',
    ],
    [
      'a member write on a local that a member read initializes',
      [
        'declare const result: { readonly error: Error };',
        'export const named = (tag: string): Error => {',
        '  const error = result.error;',
      ],
      '  error.name = tag;',
    ],
    [
      'a member write on a caught error whose name a typed parameter elsewhere shares',
      [
        'export const status = (res: Response): number => res.status;',
        'export const named = (tag: string): Error => {',
        "  const error = new Error('x');",
        '  try { throw error; }',
      ],
      '  catch (res) { res.name = tag; }',
    ],
    [
      'a member write on a local whose name a plain parameter elsewhere shares',
      [
        'export const length = (error: string): number => error.length;',
        'export const named = (tag: string): Error => {',
        "  const error = Object.assign(new Error('x'), { a: 1 });",
      ],
      '  error.name = tag;',
    ],
    [
      'a member write on a destructured error whose name a plain parameter elsewhere shares',
      [
        'declare const result: { readonly error: Error };',
        'export const length = (error: string): number => error.length;',
        'export const named = (tag: string): Error => {',
        '  const { error } = result;',
      ],
      '  error.name = tag;',
    ],
    [
      'a member write on an imported error whose name a plain local elsewhere shares',
      [
        "import { error } from './made.js';",
        "export const plain = (): string => { const error: string = 'a'; return error; };",
        'export const named = (tag: string): Error => {',
      ],
      '  error.name = tag;',
    ],
    [
      'a member write on a parameter whose generic type extends Error',
      ['export const named = <E extends Error>(error: E, tag: string): Error => {'],
      '  error.name = tag;',
    ],
    [
      'a member write on a local whose interface extends Error',
      [
        'interface Failure extends Error { readonly code: string }',
        'declare const make: () => Failure;',
        'export const named = (tag: string): Error => {',
        '  const error: Failure = make();',
      ],
      '  error.name = tag;',
    ],
    [
      'a member write on a parameter whose type aliases Error',
      ['type Failure = Error;', 'export const named = (error: Failure, tag: string): Error => {'],
      '  error.name = tag;',
    ],
    [
      'a member write on a parameter whose object type declares a name',
      ['export const named = (error: { name: string }, tag: string): Error => {'],
      '  error.name = tag;',
    ],
    [
      'a member write on a parameter whose object type declares a name and has a default',
      ["export const named = (error: { name: string } = { name: 'a' }, tag: string): Error => {"],
      '  error.name = tag;',
    ],
    [
      'a member write on an untyped parameter with an object default',
      ["export const named = (error = { name: 'a' }, tag: string): Error => {"],
      '  error.name = tag;',
    ],
    [
      'a member write on a parameter whose object type declares a computed name',
      ["export const named = (error: { ['name']: string }, tag: string): Error => {"],
      '  error.name = tag;',
    ],
    [
      'a member write on a parameter of a partial error type',
      ['export const named = (error: Partial<Error>, tag: string): Error => {'],
      '  error.name = tag;',
    ],
    [
      'a member write on a parameter typed any',
      ['export const named = (error: any, tag: string): Error => {'],
      '  error.name = tag;',
    ],
    [
      'a member write on an element of a list of errors',
      [
        'declare const errors: Error[];',
        'export const named = (tag: string): Error => {',
        '  const error = new Error();',
      ],
      '  errors[0]!.name = tag;',
    ],
  ])('refuses an error name that an expression builds in %s', (_name, lead, write) => {
    const { problems } = listedIn({
      'control/src/named.ts': [...lead, write, '  return error;', '};'].join('\n'),
    });

    expect(problems).toEqual([
      matching.stringContaining(
        `control/src/named.ts:${String(lead.length + 1)} builds the name of an error`,
      ),
    ]);
  });

  it.each([
    [
      'an Object.assign call on an error a local holds',
      "  Object.assign(error, { name: 'AssignedName' });",
    ],
    [
      'an Object.defineProperty call on an error a local holds',
      "  Object.defineProperty(error, 'name', { value: 'AssignedName' });",
    ],
    ['an element access on an error a local holds', "  error['name'] = 'AssignedName';"],
  ])('lists the name %s sets', (_name, write) => {
    const { listed, problems } = listedIn({
      'control/src/named.ts': [
        'export const named = (): Error => {',
        "  const error = new Error('x');",
        write,
        '  return error;',
        '};',
      ].join('\n'),
    });

    expect({ problems, listed: listed.names }).toEqual({
      problems: [],
      listed: matching.arrayContaining(['AssignedName']),
    });
  });

  it('lists nothing for a name a plain object local holds', () => {
    const { problems } = listedIn({
      'control/src/plain.ts': [
        'export const parsed = (value: string): string | undefined => {',
        '  const current: { name?: string } = {};',
        '  current.name = value;',
        '  return current.name;',
        '};',
      ].join('\n'),
    });

    expect(problems).toEqual([]);
  });

  it('refuses an error subclass whose only name is a static member, which names the class and not its errors', () => {
    const { problems } = listedIn({
      'control/src/static.ts': [
        'export class Bee extends Error {',
        "  static readonly tag = 'Bee';",
        "  static override readonly name = 'Bee';",
        '}',
      ].join('\n'),
    });

    expect(problems).toEqual([
      matching.stringContaining('control/src/static.ts:1 class Bee extends Error and sets no name'),
    ]);
  });

  it('refuses an error subclass whose name a getter returns', () => {
    const { problems } = listedIn({
      'control/src/getter.ts': [
        'export class Named extends Error {',
        '  override get name(): string {',
        "    return 'Named';",
        '  }',
        '}',
      ].join('\n'),
    });

    expect(problems).toEqual(
      matching.arrayContaining([
        matching.stringContaining('control/src/getter.ts:2 builds the name of an error'),
      ]),
    );
  });

  it('lists the name of an error whose code a classifier builds, and no code for it', () => {
    const { listed, problems } = listedIn({
      'control/src/codes.ts': [
        'declare const codeOf: (cause: unknown) => string | undefined;',
        'export class StateFileShortWrite extends Error {',
        "  override readonly name = 'StateFileShortWrite';",
        '  readonly code: string | undefined;',
        '  constructor(cause: unknown) {',
        "    super('short write');",
        '    this.code = codeOf(cause);',
        '  }',
        '}',
      ].join('\n'),
    });

    expect({ problems, names: listed.names, codes: listed.codes }).toEqual({
      problems: [],
      names: matching.arrayContaining(['StateFileShortWrite']),
      codes: [],
    });
  });

  it('writes each list on one line while it fits the width the repository formatter keeps', () => {
    const listed = { names: ['Error'], codes: ['ESHORTWRITE'], sqliteCodes: ['SQLITE_IOERR'] };

    expect(renderGeneratedModule({ listed, printWidth: 60 })).toBe(
      [
        "export const PRODUCED_ERROR_NAMES = ['Error'] as const;",
        '',
        'export const PRODUCED_ERROR_CODES = [',
        "  'ESHORTWRITE',",
        '] as const;',
        '',
        'export const SQLITE_RESULT_CODES = [',
        "  'SQLITE_IOERR',",
        '] as const;',
        '',
      ].join('\n'),
    );
  });
});
