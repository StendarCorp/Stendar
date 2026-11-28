import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'effect-generator-policy(no-try-around-yield)';

function lintSource(source: string) {
  const directory = mkdtempSync(join(repositoryRoot, 'control/src', 'effect-generator-fixture-'));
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
    'a secret wiped in a finally around a yield in Effect.gen',
    "import { Effect } from 'effect';\nexport const run = (secret: Buffer, work: Effect.Effect<number, Error>) =>\n  Effect.gen(function* () {\n    try {\n      return yield* work;\n    } finally {\n      secret.fill(0);\n    }\n  });\n",
  ],
  [
    'a catch around a yield in Effect.gen',
    "import { Effect } from 'effect';\nexport const run = (work: Effect.Effect<number, Error>) =>\n  Effect.gen(function* () {\n    try {\n      return yield* work;\n    } catch {\n      return 0;\n    }\n  });\n",
  ],
  [
    'a finally after a catch that yields in Effect.gen',
    "import { Effect } from 'effect';\nexport const run = (secret: Buffer, work: Effect.Effect<number, Error>) =>\n  Effect.gen(function* () {\n    try {\n      return JSON.parse('1');\n    } catch {\n      return yield* work;\n    } finally {\n      secret.fill(0);\n    }\n  });\n",
  ],
  [
    'a finally around a yield in a named Effect.fn',
    "import { Effect } from 'effect';\nexport const run = Effect.fn('run')(function* (secret: Buffer, work: Effect.Effect<number, Error>) {\n  try {\n    return yield* work;\n  } finally {\n    secret.fill(0);\n  }\n});\n",
  ],
  [
    'a finally around a yield in a generator bound to a name and passed to Effect.gen',
    "import { Effect } from 'effect';\nexport const run = (secret: Buffer, work: Effect.Effect<number, Error>) => {\n  const program = function* () {\n    try {\n      return yield* work;\n    } finally {\n      secret.fill(0);\n    }\n  };\n  return Effect.gen(program);\n};\n",
  ],
  [
    'a finally around a yield in a generator declaration passed to Effect.gen',
    "import { Effect } from 'effect';\nexport const run = (secret: Buffer, work: Effect.Effect<number, Error>) => {\n  function* program() {\n    try {\n      return yield* work;\n    } finally {\n      secret.fill(0);\n    }\n  }\n  return Effect.gen(program);\n};\n",
  ],
  [
    'a finally around a yield in Effect.gen with a this argument first',
    "import { Effect } from 'effect';\nexport class Holder {\n  secret = Buffer.alloc(1);\n  run(work: Effect.Effect<number, Error>) {\n    return Effect.gen(this, function* () {\n      try {\n        return yield* work;\n      } finally {\n        this.secret.fill(0);\n      }\n    });\n  }\n}\n",
  ],
  [
    'a finally around a yield in Effect.fnUntraced',
    "import { Effect } from 'effect';\nexport const run = Effect.fnUntraced(function* (secret: Buffer, work: Effect.Effect<number, Error>) {\n  try {\n    return yield* work;\n  } finally {\n    secret.fill(0);\n  }\n});\n",
  ],
  [
    'a finally around a yield in a generator passed to Effect.gen through a type assertion',
    "import { Effect } from 'effect';\nexport const run = (secret: Buffer, work: Effect.Effect<number, Error>) => {\n  const program = function* () {\n    try {\n      return yield* work;\n    } finally {\n      secret.fill(0);\n    }\n  };\n  return Effect.gen(program as typeof program);\n};\n",
  ],
] as const;

const accepted = [
  [
    'a secret wiped with Effect.ensuring',
    "import { Effect } from 'effect';\nexport const run = (secret: Buffer, work: Effect.Effect<number, Error>) =>\n  Effect.gen(function* () {\n    return yield* work;\n  }).pipe(Effect.ensuring(Effect.sync(() => secret.fill(0))));\n",
  ],
  [
    'a try with no yield inside Effect.gen',
    "import { Effect } from 'effect';\nexport const run = (text: string, release: () => void) =>\n  Effect.gen(function* () {\n    const trimmed = (() => {\n      try {\n        return text.trim();\n      } finally {\n        release();\n      }\n    })();\n    return yield* Effect.succeed(trimmed);\n  });\n",
  ],
  [
    'a finally around a yield in a plain generator',
    'export function* numbers(release: () => void) {\n  try {\n    yield 1;\n  } finally {\n    release();\n  }\n}\n',
  ],
] as const;

describe('integration: Effect generators never rely on catch or finally around a yield', () => {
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
});
