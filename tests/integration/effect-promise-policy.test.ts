import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'effect-promise-policy(no-effect-promise)';

function lintSource(source: string) {
  const directory = mkdtempSync(join(repositoryRoot, 'control/src', 'effect-promise-fixture-'));
  try {
    const file = join(directory, 'module.ts');
    writeFileSync(file, source);
    const result = spawnSync('corepack', ['pnpm', 'lint', file], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    const output = result.stdout + result.stderr;
    return { status: result.status, output, hits: output.split(rule).length - 1 };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

const rejected = [
  [
    'a file read wrapped in Effect.promise',
    "import { readFile } from 'node:fs/promises';\nimport { Effect } from 'effect';\nexport const read = (path: string) => Effect.promise(() => readFile(path, 'utf8'));\n",
  ],
  [
    'Effect.promise passed as a value',
    "import { Effect } from 'effect';\nexport const run = <A>(work: () => Promise<A>) => [work].map(Effect.promise);\n",
  ],
  [
    'promise from a namespace import of effect/Effect',
    "import * as Effect from 'effect/Effect';\nexport const later = Effect.promise(() => Promise.resolve(1));\n",
  ],
  [
    'promise imported by name from effect/Effect',
    "import { promise } from 'effect/Effect';\nexport const later = promise(() => Promise.resolve(1));\n",
  ],
  [
    'Effect.promise reached through a namespace import of effect',
    "import * as Library from 'effect';\nexport const later = Library.Effect.promise(() => Promise.resolve(1));\n",
  ],
  [
    'Effect.promise through an alias of Effect',
    "import { Effect } from 'effect';\nconst Run = Effect;\nexport const later = Run.promise(() => Promise.resolve(1));\n",
  ],
  [
    'promise destructured from Effect',
    "import { Effect } from 'effect';\nconst { promise } = Effect;\nexport const later = promise(() => Promise.resolve(1));\n",
  ],
  ['promise re-exported from effect/Effect', "export { promise } from 'effect/Effect';\n"],
  [
    'Effect destructured under another name from a namespace import of effect',
    "import * as Library from 'effect';\nconst { Effect: Run } = Library;\nexport const later = Run.promise(() => Promise.resolve(1));\n",
  ],
  [
    'promise destructured from an Effect that was destructured from effect',
    "import * as Library from 'effect';\nconst { Effect } = Library;\nconst { promise } = Effect;\nexport const later = promise(() => Promise.resolve(1));\n",
  ],
  ['every export of effect/Effect re-exported', "export * from 'effect/Effect';\n"],
  ['effect/Effect re-exported as a namespace', "export * as Run from 'effect/Effect';\n"],
  ['every export of effect re-exported', "export * from 'effect';\n"],
  ['Effect re-exported from effect', "export { Effect } from 'effect';\n"],
  ['an imported Effect exported again', "import { Effect } from 'effect';\nexport { Effect };\n"],
  [
    'Effect exported under another name',
    "import { Effect } from 'effect';\nexport const Run = Effect;\n",
  ],
  ['Effect exported as the default', "import { Effect } from 'effect';\nexport default Effect;\n"],
  [
    'a rejection kept by Effect.tryPromise and then piped into Effect.orDie',
    "import { readFile } from 'node:fs/promises';\nimport { Effect } from 'effect';\nexport const read = (path: string) =>\n  Effect.tryPromise({ try: () => readFile(path, 'utf8'), catch: (cause) => cause }).pipe(Effect.orDie);\n",
  ],
  [
    'Effect.tryPromise passed to Effect.orDie',
    "import { Effect } from 'effect';\nexport const later = Effect.orDie(Effect.tryPromise(() => Promise.resolve(1)));\n",
  ],
  [
    'Effect.tryPromise given to the pipe function with Effect.orDie',
    "import { Effect, pipe } from 'effect';\nexport const later = pipe(Effect.tryPromise(() => Promise.resolve(1)), Effect.orDie);\n",
  ],
  [
    'Effect.tryPromise caught into Effect.die',
    "import { Effect } from 'effect';\nexport const later = Effect.tryPromise(() => Promise.resolve(1)).pipe(\n  Effect.catch((cause) => Effect.die(cause)),\n);\n",
  ],
  [
    'Effect.tryPromise caught into Cause.die',
    "import { Cause, Effect } from 'effect';\nexport const later = Effect.tryPromise(() => Promise.resolve(1)).pipe(\n  Effect.catchCause((cause) => Effect.failCause(Cause.die(cause))),\n);\n",
  ],
  [
    'Effect.tryPromise matched into Effect.die on failure',
    "import { Effect } from 'effect';\nexport const later = Effect.tryPromise(() => Promise.resolve(1)).pipe(\n  Effect.matchEffect({ onFailure: (cause) => Effect.die(cause), onSuccess: Effect.succeed }),\n);\n",
  ],
  [
    'Effect.tryPromise matched into Cause.die on its cause',
    "import { Cause, Effect } from 'effect';\nexport const later = Effect.tryPromise(() => Promise.resolve(1)).pipe(\n  Effect.matchCauseEffect({\n    onCause: (cause) => Effect.failCause(Cause.die(cause)),\n    onSuccess: Effect.succeed,\n  }),\n);\n",
  ],
  [
    'Effect.tryPromise with a catch that throws',
    "import { Effect } from 'effect';\nexport const later = Effect.tryPromise({\n  try: () => Promise.resolve(1),\n  catch: (cause) => {\n    throw cause;\n  },\n});\n",
  ],
  [
    'tryPromise and orDie imported by name from effect/Effect',
    "import { orDie, tryPromise } from 'effect/Effect';\nexport const later = tryPromise(() => Promise.resolve(1)).pipe(orDie);\n",
  ],
  [
    'tryPromise destructured from Effect',
    "import { Effect } from 'effect';\nconst { tryPromise } = Effect;\nexport const later = tryPromise(() => Promise.resolve(1)).pipe(Effect.orDie);\n",
  ],
  [
    'Effect.orDie held under another name',
    "import { Effect } from 'effect';\nconst toDefect = Effect.orDie;\nexport const later = Effect.tryPromise(() => Promise.resolve(1)).pipe(toDefect);\n",
  ],
  [
    'Effect.tryPromise given to pipe from effect/Function under another name',
    "import { Effect } from 'effect';\nimport { pipe as then } from 'effect/Function';\nexport const later = then(Effect.tryPromise(() => Promise.resolve(1)), Effect.orDie);\n",
  ],
  [
    'Effect.tryPromise held in a const that is then piped into Effect.orDie',
    "import { Effect } from 'effect';\nconst read = Effect.tryPromise(() => Promise.resolve(1));\nexport const later = read.pipe(Effect.orDie);\n",
  ],
  [
    'Effect.tryPromise returned by an arrow helper whose result is piped into Effect.orDie',
    "import { Effect } from 'effect';\nconst load = () => Effect.tryPromise(() => Promise.resolve(1));\nexport const later = load().pipe(Effect.orDie);\n",
  ],
  [
    'Effect.tryPromise returned by a function whose result is passed to Effect.orDie',
    "import { Effect } from 'effect';\nfunction load() {\n  return Effect.tryPromise(() => Promise.resolve(1));\n}\nexport const later = Effect.orDie(load());\n",
  ],
] as const;

const accepted = [
  [
    'a file read with a typed failure',
    "import { readFile } from 'node:fs/promises';\nimport { Effect } from 'effect';\nclass ReadFailed extends Error {}\nexport const read = (path: string) =>\n  Effect.tryPromise({\n    try: () => readFile(path, 'utf8'),\n    catch: (cause) => new ReadFailed(String(cause)),\n  });\n",
  ],
  [
    'Effect.tryPromise held in a const whose failure is caught into a value',
    "import { Effect } from 'effect';\nconst read = Effect.tryPromise(() => Promise.resolve(1));\nexport const later = read.pipe(Effect.catch(() => Effect.succeed(0)));\n",
  ],
  [
    'Effect.tryPromise returned by a function whose own parameter is the one piped into Effect.orDie',
    "import { Effect } from 'effect';\nexport function load(cached: boolean, run: () => Effect.Effect<number>) {\n  if (cached) return Effect.tryPromise(() => Promise.resolve(1));\n  return run().pipe(Effect.orDie);\n}\n",
  ],
  [
    'Effect.tryPromise returned by a helper whose call is not turned into a defect',
    "import { Effect } from 'effect';\nconst load = () => Effect.tryPromise(() => Promise.resolve(1));\nexport const later = load().pipe(Effect.catch(() => Effect.succeed(0)));\n",
  ],
  ['another export of effect re-exported', "export { pipe } from 'effect';\n"],
  [
    'an exported value built with Effect',
    "import { Effect } from 'effect';\nexport const later = Effect.succeed(1);\n",
  ],
  [
    'a typed failure from Effect.tryPromise caught into a value',
    "import { Effect } from 'effect';\nclass ReadFailed extends Error {}\nexport const later = Effect.tryPromise({\n  try: () => Promise.resolve(1),\n  catch: () => new ReadFailed('read failed'),\n}).pipe(Effect.catch(() => Effect.succeed(0)));\n",
  ],
  [
    'a typed read matched into a value on failure',
    "import { Effect } from 'effect';\nclass ReadFailed extends Error {}\nexport const later = Effect.tryPromise({\n  try: () => Promise.resolve(1),\n  catch: () => new ReadFailed('read failed'),\n}).pipe(Effect.matchEffect({ onFailure: () => Effect.succeed(0), onSuccess: Effect.succeed }));\n",
  ],
  [
    'a typed read whose later step dies on an unrelated invariant',
    "import { Effect } from 'effect';\nclass ReadFailed extends Error {}\nexport const later = Effect.tryPromise({\n  try: () => Promise.resolve('text'),\n  catch: () => new ReadFailed('read failed'),\n}).pipe(Effect.flatMap((text) => (text.length > 0 ? Effect.succeed(text) : Effect.die(new Error('empty')))));\n",
  ],
  [
    'a rejection named as a bug through the shared route',
    "import { Effect } from 'effect';\nimport { defectOnRejection } from '../resources/index.js';\nexport const later = defectOnRejection(() => Promise.resolve(1)).pipe(Effect.map((value) => value + 1));\n",
  ],
  [
    'a promise method of another object',
    'const pending = { promise: (value: number) => Promise.resolve(value) };\nexport const later = pending.promise(1);\n',
  ],
] as const;

describe('integration: work that can fail never runs through Effect.promise', () => {
  it.each(rejected)('rejects %s', (_name, source) => {
    const result = lintSource(source);
    expect(result.status, result.output).not.toBe(0);
    expect(result.hits, result.output).toBe(1);
  });

  it.each(accepted)('accepts %s', (_name, source) => {
    const result = lintSource(source);
    expect(result.status, result.output).toBe(0);
    expect(result.hits, result.output).toBe(0);
  });

  it('refuses the code of its one listed owner in any other file', () => {
    const owner = readFileSync(join(repositoryRoot, 'control/src/resources/rejection.ts'), 'utf8');

    const result = lintSource(owner);

    expect(result.hits, result.output).toBe(1);
  });
});
