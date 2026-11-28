import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'parse-policy(failure-not-default)';

function lintSource(source: string) {
  const directory = mkdtempSync(join(repositoryRoot, 'control/src', 'parse-policy-fixture-'));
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

const withImports = (source: string): string => {
  const uses = (name: string) => new RegExp(`\\b${name}\\b`, 'u').test(source);
  const effectNames = ['Effect', 'Option', 'Either'].filter(uses);
  return [
    ...(source.includes("from 'node:fs'")
      ? []
      : [
          ...(uses('readFileSync') ? ["import { readFileSync } from 'node:fs';"] : []),
          ...(uses('readdirSync') ? ["import { readdirSync } from 'node:fs';"] : []),
        ]),
    ...(effectNames.length === 0 ? [] : [`import { ${effectNames.join(', ')} } from 'effect';`]),
    ...(uses('Schema') || /\bz\./u.test(source) ? ["import { z } from 'zod';"] : []),
    ...(uses('Schema') ? ['const Schema = z.array(z.string());'] : []),
    source,
    '',
  ].join('\n');
};

const rejected = [
  [
    'a fixture loader that maps a parse failure to []',
    'export const load = (value: unknown): readonly string[] => {\n  try {\n    return Schema.parse(value);\n  } catch {\n    return [];\n  }\n};',
  ],
  [
    'a file read whose every failure is undefined',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch {\n    return undefined;\n  }\n};",
  ],
  [
    'a failed safeParse that returns an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success) return [];\n  return parsed.data;\n};',
  ],
  [
    'a failed safeParse that skips the work',
    'export const apply = (value: unknown, write: (names: readonly string[]) => void): void => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success) return;\n  write(parsed.data);\n};',
  ],
  [
    'a parse ternary that falls back to an empty object',
    'export const view = (value: unknown) => {\n  const parsed = Schema.safeParse(value);\n  return parsed.success ? { names: parsed.data } : {};\n};',
  ],
  [
    'a JSON body whose rejection answers false',
    'export const ready = (url: string) =>\n  fetch(url)\n    .then(async (response) => response.json())\n    .catch(() => false);',
  ],
  [
    'a then rejection handler on a JSON body that answers true',
    'export const allowed = (url: string) =>\n  fetch(url)\n    .then(async (response) => response.json())\n    .then(\n      () => false,\n      () => true,\n    );',
  ],
  [
    'an Effect orElseSucceed on a parse with an empty list',
    'export const names = (value: unknown) =>\n  Effect.try(() => Schema.parse(value)).pipe(Effect.orElseSucceed(() => []));',
  ],
  [
    'an Effect catch on a parse that succeeds with zero',
    'export const count = (value: unknown) =>\n  Effect.try(() => Schema.parse(value).length).pipe(Effect.catch(() => Effect.succeed(0)));',
  ],
  [
    'a decoder that answers undefined for text that does not parse',
    'export const decode = (value: unknown): readonly string[] | undefined => {\n  try {\n    return Schema.parse(value);\n  } catch {\n    return undefined;\n  }\n};',
  ],
  [
    'a file read whose every failure is null',
    "export const read = (path: string): string | null => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch {\n    return null;\n  }\n};",
  ],
  [
    'a successful safeParse whose fall-through returns an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (parsed.success) return parsed.data;\n  return [];\n};',
  ],
  [
    'a successful safeParse whose else branch returns an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (parsed.success) {\n    return parsed.data;\n  } else {\n    return [];\n  }\n};',
  ],
  [
    'an Effect catchTag for a parse failure that succeeds with an empty list',
    "export const names = (read: () => Effect.Effect<readonly string[], { readonly _tag: 'ParseError' }>) =>\n  Effect.suspend(() => read()).pipe(\n    Effect.flatMap((names) => Effect.try(() => Schema.parse(names))),\n    Effect.catchTag('ParseError', () => Effect.succeed([])),\n  );",
  ],
  [
    'safeParse data that defaults to an empty list',
    'export const list = (value: unknown): readonly string[] => Schema.safeParse(value).data ?? [];',
  ],
  [
    'a zod schema whose catch answers an empty list',
    'export const Lenient = z.array(z.string()).catch([]);',
  ],
  [
    'a promise catch that rethrows only what it does not expect and answers false',
    'export const ready = (url: string) =>\n  fetch(url)\n    .then(async (response) => response.json())\n    .catch((cause: unknown) => {\n      if (!(cause instanceof RangeError)) throw cause;\n      return false;\n    });',
  ],
  [
    'a catch that rethrows one error class and turns every other failure into an empty list',
    'export const load = (value: unknown): readonly string[] => {\n  try {\n    return Schema.parse(value);\n  } catch (cause) {\n    if (cause instanceof RangeError) throw cause;\n    return [];\n  }\n};',
  ],
  [
    'a catch whose nested branch turns a parse failure into an empty list',
    'export const load = (value: unknown): readonly string[] => {\n  try {\n    return Schema.parse(value);\n  } catch (cause) {\n    if (cause instanceof SyntaxError) {\n      return [];\n    }\n    throw cause;\n  }\n};',
  ],
  [
    'a catch that returns a constant empty list',
    'const none: readonly string[] = [];\nexport const load = (value: unknown): readonly string[] => {\n  try {\n    return Schema.parse(value);\n  } catch {\n    return none;\n  }\n};',
  ],
  [
    'an empty catch around a parse',
    'export const load = (value: unknown): readonly string[] => {\n  let names: readonly string[] = [];\n  try {\n    names = Schema.parse(value);\n  } catch {}\n  return names;\n};',
  ],
  [
    'a catch around a named reader that answers an empty list',
    'const parseNames = (value: unknown): readonly string[] => Schema.parse(value);\nexport const load = (value: unknown): readonly string[] => {\n  try {\n    return parseNames(value);\n  } catch {\n    return [];\n  }\n};',
  ],
  [
    'a successful safeParse compared to true whose fall-through returns an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (parsed.success === true) return parsed.data;\n  return [];\n};',
  ],
  [
    'a successful safeParse that falls off the end of the function',
    'export const list = (value: unknown): readonly string[] | undefined => {\n  const parsed = Schema.safeParse(value);\n  if (parsed.success) return parsed.data;\n};',
  ],
  [
    'a safeParse success joined with another test whose alternative is undefined',
    'export const list = (value: unknown, open: boolean): readonly string[] | undefined => {\n  const parsed = Schema.safeParse(value);\n  return open && parsed.success ? parsed.data : undefined;\n};',
  ],
  [
    'a safeParse success joined with another test whose fall-through returns an empty list',
    'export const list = (value: unknown, open: boolean): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (parsed.success && open) return parsed.data;\n  return [];\n};',
  ],
  [
    'a safeParse failure joined with another test that returns an empty list',
    'export const list = (value: unknown, open: boolean): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success && open) return [];\n  if (!parsed.success) throw parsed.error;\n  return parsed.data;\n};',
  ],
  [
    'a safeParse failure joined with another test whose else branch returns an empty list',
    'export const list = (value: unknown, strict: boolean): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success && strict) {\n    throw parsed.error;\n  } else {\n    return [];\n  }\n};',
  ],
  [
    'a safeParse failure joined with another test that throws and falls through to an empty list',
    'export const list = (value: unknown, strict: boolean): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success && strict) throw parsed.error;\n  return [];\n};',
  ],
  [
    'a safeParse failure joined with another test whose ternary alternative is an empty list',
    "export const list = (value: unknown, strict: boolean): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  return !parsed.success && strict ? ['invalid'] : [];\n};",
  ],
  [
    'a catch that defaults when the error text mentions a missing value',
    "export const load = (value: unknown): readonly string[] | undefined => {\n  try {\n    return Schema.parse(value);\n  } catch (cause) {\n    if (String(cause).includes('missing')) return undefined;\n    throw cause;\n  }\n};",
  ],
  [
    'a failed safeParse whose nested branch returns an empty list',
    "export const list = (value: unknown, strict: boolean): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success) {\n    if (strict) return ['unknown'];\n    return [];\n  }\n  return parsed.data;\n};",
  ],
  [
    'a destructured failed safeParse that returns an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  const { success, data } = Schema.safeParse(value);\n  if (!success) return [];\n  return data;\n};',
  ],
  [
    'safeParse data held in a variable that defaults to an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  return parsed.data ?? [];\n};',
  ],
  [
    'an Effect catchTag for a read failure that succeeds with an empty list',
    "export const names = (read: () => Effect.Effect<readonly string[], { readonly _tag: 'ReadError' }>) =>\n  Effect.suspend(() => read()).pipe(\n    Effect.map((names) => Schema.parse(names)),\n    Effect.catchTag('ReadError', () => Effect.succeed([])),\n  );",
  ],
  [
    'a JSON body whose rejection handler does nothing',
    'export const names = (url: string) =>\n  fetch(url)\n    .then(async (response) => response.json())\n    .catch(() => {});',
  ],
  [
    'a JSON body whose rejection answers an empty list',
    'export const names = (url: string) =>\n  fetch(url)\n    .then(async (response) => response.json())\n    .catch(() => []);',
  ],
  [
    'a directory listing whose every failure is an empty list',
    'export const entries = (path: string): readonly string[] => {\n  try {\n    return readdirSync(path);\n  } catch {\n    return [];\n  }\n};',
  ],
  [
    'a call to a reader named by its prefix whose failure is an empty list',
    'const readNames = (value: unknown): readonly string[] => Schema.parse(value);\nexport const names = (value: unknown): readonly string[] => {\n  try {\n    return readNames(value);\n  } catch {\n    return [];\n  }\n};',
  ],
  [
    'a file read imported under another name whose failure is undefined',
    "import { readFileSync as readText } from 'node:fs';\nexport const read = (path: string): string | undefined => {\n  try {\n    return readText(path, 'utf8');\n  } catch {\n    return undefined;\n  }\n};",
  ],
  [
    'a destructured safeParse result that defaults its data to an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  const { data = [] } = Schema.safeParse(value);\n  return data;\n};',
  ],
  [
    'an optional chain on safeParse data that falls back to an empty list',
    'export const list = (value: unknown): readonly string[] =>\n  Schema.safeParse(value).data?.map((name) => name.trim()) ?? [];',
  ],
  [
    'a catch that logs the failure and then returns an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  try {\n    return Schema.parse(value);\n  } catch (cause) {\n    console.warn(cause);\n    return [];\n  }\n};',
  ],
  [
    'a file read that treats a refused read as absent along with ENOENT',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    const code = error instanceof Error && 'code' in error ? error.code : undefined;\n    if (code === 'ENOENT' || code === 'EACCES') return undefined;\n    throw error;\n  }\n};",
  ],
  [
    'an Effect pipe that ignores the failure of parsing work',
    'export const names = (read: () => Effect.Effect<unknown, Error>) =>\n  read().pipe(\n    Effect.map((value) => Schema.parse(value)),\n    Effect.ignore,\n  );',
  ],
  [
    'a catch around a file read that only logs',
    "export const read = (path: string, logger: { warn: (cause: unknown) => void }): string | undefined => {\n  let text: string | undefined;\n  try {\n    text = readFileSync(path, 'utf8');\n  } catch (cause) {\n    logger.warn(cause);\n  }\n  return text;\n};",
  ],
  [
    'a promise catch around a read whose handler only logs',
    'export const names = (readNames: () => Promise<unknown>, logger: { warn: (cause: unknown) => void }) =>\n  readNames().catch((cause: unknown) => {\n    logger.warn(cause);\n  });',
  ],
  [
    'an Effect catchAll that succeeds with an empty list after a decode',
    'export const names = (read: () => Effect.Effect<unknown, Error>) =>\n  read().pipe(\n    Effect.map((value) => Schema.parse(value)),\n    Effect.catchAll(() => Effect.succeed([])),\n  );',
  ],
  [
    'an Effect orElse that succeeds with an empty list after a decode',
    'export const names = (read: () => Effect.Effect<unknown, Error>) =>\n  read().pipe(\n    Effect.map((value) => Schema.parse(value)),\n    Effect.orElse(() => Effect.succeed([])),\n  );',
  ],
  [
    'an Effect match whose failure branch answers an empty list after a decode',
    'export const names = (read: () => Effect.Effect<unknown, Error>) =>\n  read().pipe(\n    Effect.map((value) => Schema.parse(value)),\n    Effect.match({ onFailure: () => [], onSuccess: (names) => names }),\n  );',
  ],
  [
    'an Option getter that turns a failed decode into undefined',
    'export const names = (decodeNames: (value: unknown) => Option.Option<readonly string[]>, value: unknown) =>\n  Option.getOrUndefined(decodeNames(value));',
  ],
  [
    'an awaited async safeParse whose data defaults to an empty list',
    'export const list = async (value: unknown): Promise<readonly string[]> => {\n  const { data = [] } = await Schema.safeParseAsync(value);\n  return data;\n};',
  ],
  [
    'a file read that treats ENOENT or any other test as absent',
    "export const read = (path: string, malformed: (cause: unknown) => boolean): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    if ((error instanceof Error && 'code' in error && error.code === 'ENOENT') || malformed(error)) return undefined;\n    throw error;\n  }\n};",
  ],
  [
    'a URL parse whose failure answers false',
    "export const secure = (text: string): boolean => {\n  try {\n    return new URL(text).protocol === 'https:';\n  } catch {\n    return false;\n  }\n};",
  ],
  [
    'a failed safeParse that only counts the failure before it skips the work',
    'export const apply = (value: unknown, tally: { failures: number }, write: (names: readonly string[]) => void): void => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success) {\n    tally.failures += 1;\n    return;\n  }\n  write(parsed.data);\n};',
  ],
  [
    'a catch around a read that logs the failure before it returns nothing',
    'export const run = (value: unknown, logger: { warn: (cause: unknown) => void }): void => {\n  try {\n    Schema.parse(value);\n  } catch (cause) {\n    logger.warn(cause);\n    return;\n  }\n};',
  ],
  [
    'a catch that rethrows only ENOENT and returns undefined for every other error',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') throw cause;\n    return undefined;\n  }\n};",
  ],
  [
    'an absent guard compared with false that returns undefined',
    "export const read = (path: string, isMissing: (cause: unknown) => boolean): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (isMissing(cause) === false) return undefined;\n    throw cause;\n  }\n};",
  ],
  [
    'an Either match whose left branch answers an empty list after a parse',
    'export const names = (parseNames: (value: unknown) => Either.Either<readonly string[], Error>, value: unknown): readonly string[] =>\n  Either.match(parseNames(value), { onLeft: () => [], onRight: (names) => names });',
  ],
  [
    'a catch that returns only for ENOENT and falls through to a default for every other error',
    "export const read = (path: string): readonly string[] => {\n  try {\n    return Schema.parse(JSON.parse(readFileSync(path, 'utf8')));\n  } catch (cause) {\n    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return [];\n  }\n  return [];\n};",
  ],
  [
    'a catch around a read that logs through a member logger before it returns nothing',
    'export class Reader {\n  constructor(private readonly logger: { error: (cause: unknown) => void }) {}\n  run(value: unknown): void {\n    try {\n      Schema.parse(value);\n    } catch (cause) {\n      this.logger.error(cause);\n      return;\n    }\n  }\n}',
  ],
  [
    'a catch whose absent check notes the failure and falls through to a default for every error',
    "export const load = (value: unknown, note: (cause: unknown) => void): readonly string[] => {\n  try {\n    return Schema.parse(value);\n  } catch (cause) {\n    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {\n      note(cause);\n    }\n  }\n  return [];\n};",
  ],
  [
    'a catch that returns only for ENOENT and lets every other error end the function with undefined',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') return undefined;\n  }\n};",
  ],
  [
    'an absent guard written with the literal first that returns undefined',
    "export const read = (path: string, isMissing: (cause: unknown) => boolean): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (false === isMissing(cause)) return undefined;\n    throw cause;\n  }\n};",
  ],
  [
    'a rethrow guard that throws only ENOENT through a comparison with false',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT') !== false) throw error;\n    return undefined;\n  }\n};",
  ],
  [
    'a rethrow guard whose absent part also admits another failure',
    "export const read = (path: string, isLocked: (cause: unknown) => boolean): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    if (!(error instanceof Error && 'code' in error && (error.code === 'ENOENT' || isLocked(error)))) throw error;\n    return undefined;\n  }\n};",
  ],
  [
    'a successful safeParse compared with the literal first whose fall-through is an empty list',
    'export const list = (value: unknown): readonly string[] => {\n  const parsed = Schema.safeParse(value);\n  if (true === parsed.success) return parsed.data;\n  return [];\n};',
  ],
  [
    'a catch that rethrows only one other failure and lets the rest end the function',
    'export const load = (value: unknown): readonly string[] | undefined => {\n  try {\n    return Schema.parse(value);\n  } catch (cause) {\n    if (cause instanceof RangeError) throw cause;\n  }\n};',
  ],
] as const;

const accepted = [
  [
    'a file read that treats only ENOENT as absent',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;\n    throw error;\n  }\n};",
  ],
  [
    'a decoder that answers a typed failure for text that does not parse',
    "export const decode = (value: unknown) => {\n  try {\n    return { kind: 'names' as const, names: Schema.parse(value) };\n  } catch {\n    return { kind: 'invalid' as const };\n  }\n};",
  ],
  [
    'a failed safeParse that returns a typed failure',
    "export const list = (value: unknown) => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success) return { kind: 'invalid' as const, issues: parsed.error.issues };\n  return { kind: 'valid' as const, names: parsed.data };\n};",
  ],
  [
    'a safeParse success joined with another test whose alternative is a typed failure',
    "export const list = (value: unknown, open: boolean) => {\n  const parsed = Schema.safeParse(value);\n  return open && parsed.success\n    ? { kind: 'valid' as const, names: parsed.data }\n    : { kind: 'invalid' as const };\n};",
  ],
  [
    'a catch around work that reads no input',
    'export const tried = (work: () => void): boolean => {\n  try {\n    work();\n    return true;\n  } catch {\n    return false;\n  }\n};',
  ],
  [
    'an Effect catchTag for the case that means absent',
    "export const names = (read: () => Effect.Effect<unknown, { readonly _tag: 'Missing' }>) =>\n  Effect.suspend(() => read()).pipe(\n    Effect.map((names) => Schema.parse(names)),\n    Effect.catchTag('Missing', () => Effect.succeed([])),\n  );",
  ],
  [
    'a file read that switches on the absent code and rethrows the rest',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    switch (error instanceof Error && 'code' in error ? error.code : undefined) {\n      case 'ENOENT':\n        return undefined;\n      default:\n        throw error;\n    }\n  }\n};",
  ],
  [
    'a successful safeParse whose fall-through returns a typed failure',
    "export const list = (value: unknown) => {\n  const parsed = Schema.safeParse(value);\n  if (parsed.success === true) return { kind: 'valid' as const, names: parsed.data };\n  return { kind: 'invalid' as const };\n};",
  ],
  [
    'a file read that rethrows every code but ENOENT before it returns undefined',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    if (!(error instanceof Error && 'code' in error) || error.code !== 'ENOENT') throw error;\n    return undefined;\n  }\n};",
  ],
  [
    'a default after constants that name each other',
    'export const pick = (): unknown => {\n  const first: unknown = second;\n  const second: unknown = first;\n  return first ?? [];\n};',
  ],
  [
    'an optional field read after a success check',
    "const Batch = z.object({ names: z.array(z.string()).optional() });\nexport const list = (value: unknown) => {\n  const batch = Batch.safeParse(value);\n  if (!batch.success) return { kind: 'invalid' as const };\n  return { kind: 'valid' as const, names: batch.data.names ?? [] };\n};",
  ],
  [
    'a file read that treats ENOENT or ENOTDIR as absent and rethrows the rest',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    const code = error instanceof Error && 'code' in error ? error.code : undefined;\n    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;\n    throw error;\n  }\n};",
  ],
  [
    'a catch that reports the failure before it returns',
    'export const run = (value: unknown, report: (cause: unknown) => void): void => {\n  try {\n    Schema.parse(value);\n  } catch (cause) {\n    report(cause);\n    return;\n  }\n};',
  ],
  [
    'a failed safeParse that reports the failure before it skips the work',
    'export const apply = (value: unknown, note: (text: string) => void, write: (names: readonly string[]) => void): void => {\n  const parsed = Schema.safeParse(value);\n  if (!parsed.success) {\n    note(parsed.error.message);\n    return;\n  }\n  write(parsed.data);\n};',
  ],
  [
    'a rethrow guard that throws every code but ENOENT and ENOTDIR',
    "export const read = (path: string): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (error) {\n    const code = error instanceof Error && 'code' in error ? error.code : undefined;\n    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;\n    return undefined;\n  }\n};",
  ],
  [
    'a rethrow guard that compares the absent check with false',
    "export const read = (path: string, isMissing: (cause: unknown) => boolean): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (isMissing(cause) === false) throw cause;\n    return undefined;\n  }\n};",
  ],
  [
    'a rethrow guard that compares the absent check with true',
    "export const read = (path: string, isMissing: (cause: unknown) => boolean): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (isMissing(cause) !== true) throw cause;\n    return undefined;\n  }\n};",
  ],
  [
    'a rethrow guard with the literal first',
    "export const read = (path: string, isMissing: (cause: unknown) => boolean): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (false === isMissing(cause)) throw cause;\n    return undefined;\n  }\n};",
  ],
  [
    'a negated absent check before the rethrow',
    "export const read = (path: string, isMissing: (cause: unknown) => boolean): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (!isMissing(cause)) throw cause;\n    return undefined;\n  }\n};",
  ],
  [
    'a successful safeParse compared with the literal first',
    "export const list = (value: unknown) => {\n  const parsed = Schema.safeParse(value);\n  if (true === parsed.success) return { kind: 'valid' as const, names: parsed.data };\n  return { kind: 'invalid' as const };\n};",
  ],
  [
    'a catch that reports the failure before a later return',
    'export const scan = (line: string, report: (cause: unknown) => void): boolean => {\n  try {\n    Schema.parse(line);\n  } catch (cause) {\n    report(cause);\n  }\n  return true;\n};',
  ],
  [
    'a catch that rethrows every failure but the absent one before a later empty list',
    'export const listEntries = (dir: string, isMissing: (cause: unknown) => boolean): readonly string[] => {\n  try {\n    return readdirSync(dir);\n  } catch (cause) {\n    if (!isMissing(cause)) throw cause;\n  }\n  return [];\n};',
  ],
  [
    'a catch that answers undefined when the failure kind names absence',
    "export const read = (path: string, kindOf: (cause: unknown) => { readonly kind: string }): string | undefined => {\n  try {\n    return readFileSync(path, 'utf8');\n  } catch (cause) {\n    if (kindOf(cause).kind === 'absent') return undefined;\n    throw cause;\n  }\n};",
  ],
] as const;

describe('integration: a failed read or parse never becomes a default', () => {
  it.each(rejected)('rejects %s', (_name, source) => {
    const result = lintSource(withImports(source));
    expect(result.status, result.output).not.toBe(0);
    expect(result.hits, result.output).toBe(1);
  });

  it.each(accepted)('accepts %s', (_name, source) => {
    const result = lintSource(withImports(source));
    expect(result.status, result.output).toBe(0);
    expect(result.hits, result.output).toBe(0);
  });
});
