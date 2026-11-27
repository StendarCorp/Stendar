import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'time-policy(owned-timers)';

type Context = 'source' | 'test';

const fixtureRoot: Record<Context, string> = { source: 'control/src', test: 'tests/integration' };

function lintSource(source: string, context: Context, name = 'module.ts') {
  const directory = mkdtempSync(join(repositoryRoot, fixtureRoot[context], 'time-fixture-'));
  try {
    const file = join(directory, name);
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

const timers = [
  ['a global setTimeout', 'setTimeout(() => {}, 10);'],
  ['a global setInterval', 'setInterval(() => {}, 10);'],
  ['setTimeout through globalThis', 'globalThis.setTimeout(() => {}, 10);'],
  [
    'an imported setTimeout',
    "import { setTimeout } from 'node:timers';\nsetTimeout(() => {}, 10);",
  ],
  [
    'a timers/promises sleep',
    "import { setTimeout as sleep } from 'node:timers/promises';\nawait sleep(10);",
  ],
  ['a required timers module', "const timers = require('timers');\nexport { timers };"],
  ['a dynamic timers import', "export const timers = import('node:timers/promises');"],
  ['a setTimeout kept under another name', 'const later = setTimeout;\nlater(() => {}, 10);'],
  [
    'a promisified setTimeout',
    "import { promisify } from 'node:util';\nexport const sleep = promisify(setTimeout);",
  ],
  ['a setInterval passed by reference', 'export const repeat = [setInterval];'],
  ['a globalThis.setTimeout kept as a value', 'export const later = globalThis.setTimeout;'],
  ['an Atomics.wait', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);'],
  [
    'an Effect.sleep',
    "import { Effect } from 'effect';\nexport const wait = Effect.sleep('1 second');",
  ],
  [
    'an Effect.timeout',
    "import { Effect } from 'effect';\nexport const bounded = Effect.void.pipe(Effect.timeout('1 second'));",
  ],
  [
    'a Schedule.spaced',
    "import { Schedule } from 'effect';\nexport const schedule = Schedule.spaced('1 second');",
  ],
] as const;

describe('integration: timers only where time is owned', () => {
  it.each(timers)('rejects %s in product source and names the owners list', (_name, source) => {
    const result = lintSource(`${source}\n`, 'source');
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('time-policy owners in .oxlintrc.json');
  });

  it.each(timers)('rejects %s in a test and names the fix', (_name, source) => {
    const result = lintSource(`${source}\n`, 'test', 'module.test.ts');
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('Wait for the event that the code emits');
  });

  it('accepts a local function named setTimeout, type imports, property names and an unrelated Effect member', () => {
    const result = lintSource(
      [
        "import type { setTimeout as Timer } from 'node:timers/promises';",
        "import { type setTimeout as Later } from 'node:timers/promises';",
        "import { Effect } from 'effect';",
        'const setTimeout = (run: () => void) => run();',
        'setTimeout(() => {});',
        'export const value = Effect.succeed(1);',
        'export const names = { setInterval: 1 };',
        'export const read = (clock: { setInterval: number }) => clock.setInterval;',
        'export type T = typeof Timer | typeof Later | ReturnType<typeof globalThis.setInterval>;',
        '',
      ].join('\n'),
      'source',
    );
    expect(result.status, result.output).toBe(0);
  });

  it('accepts Effect timers in a test that imports TestClock, but no other timer', () => {
    const testClock = lintSource(
      [
        "import { Effect } from 'effect';",
        "import { TestClock } from 'effect/testing';",
        "export const slept = Effect.sleep('1 second').pipe(Effect.provide(TestClock.layer()));",
        '',
      ].join('\n'),
      'test',
      'module.test.ts',
    );
    expect(testClock.status, testClock.output).toBe(0);
    const realTimer = lintSource(
      [
        "import { TestClock } from 'effect/testing';",
        'export const clock = TestClock;',
        'setTimeout(() => {}, 10);',
        '',
      ].join('\n'),
      'test',
      'module.test.ts',
    );
    expect(realTimer.status, realTimer.output).toBe(1);
  });

  it('rejects a real timer in a test that only names TestClock in text or installs vi.useFakeTimers', () => {
    const named = lintSource(
      [
        "import { Effect } from 'effect';",
        "export const note = 'uses TestClock';",
        "export const slept = Effect.sleep('1 second');",
        '',
      ].join('\n'),
      'test',
      'module.test.ts',
    );
    expect(named.status, named.output).toBe(1);
    const faked = lintSource(
      ["import { vi } from 'vitest';", 'vi.useFakeTimers();', 'setTimeout(() => {}, 10);', ''].join(
        '\n',
      ),
      'test',
      'module.test.ts',
    );
    expect(faked.status, faked.output).toBe(1);
  });
});

interface Owner {
  readonly path: string;
  readonly reason: string;
}

const configuredOwners = (): { readonly context: Context; readonly owner: Owner }[] => {
  const config = JSON.parse(readFileSync(join(repositoryRoot, '.oxlintrc.json'), 'utf8')) as {
    readonly overrides: readonly { readonly rules?: Record<string, unknown> }[];
  };
  return config.overrides.flatMap((override) => {
    const setting = override.rules?.['time-policy/owned-timers'];
    if (!Array.isArray(setting)) return [];
    const options = setting[1] as { readonly context: Context; readonly owners?: Owner[] };
    return (options.owners ?? []).map((owner) => ({ context: options.context, owner }));
  });
};

describe('integration: the time-policy owners list', () => {
  const owners = configuredOwners();

  it('lists owners in both contexts', () => {
    expect(owners.some(({ context }) => context === 'source')).toBe(true);
    expect(owners.some(({ context }) => context === 'test')).toBe(true);
  });

  it.each(owners.map(({ context, owner }) => [owner.path, context, owner] as const))(
    '%s exists and still holds a timer',
    (path, context) => {
      const absolute = join(repositoryRoot, path);
      expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
      const result = lintSource(readFileSync(absolute, 'utf8'), context, basename(path));
      expect(
        result.hits,
        `${path} no longer holds a timer; remove it from the owners`,
      ).toBeGreaterThan(0);
    },
  );
});
