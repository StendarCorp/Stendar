import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { reasonedOwners, ruleOwners, ruleSettings } from '../rule-owners.js';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'time-policy(owned-timers)';

const waitRule = 'time-policy(shared-wait)';

const contexts = Schema.Literals(['source', 'test']);
type Context = typeof contexts.Type;

const fixtureRoot: Record<Context, string> = { source: 'control/src', test: 'tests/integration' };

function lintSource(source: string, context: Context, name = 'module.ts') {
  const result = lintWorkspaceFixture({ parent: fixtureRoot[context], files: { [name]: source } });
  return { ...result, hits: result.output.split(rule).length - 1 };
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
        "import { Effect } from 'effect';",
        'const setTimeout = (run: () => void) => run();',
        'setTimeout(() => {});',
        'export const value = Effect.succeed(1);',
        'export const names = { setInterval: 1 };',
        'export const read = (clock: { setInterval: number }) => clock.setInterval;',
        'export type T = typeof Timer | ReturnType<typeof globalThis.setInterval>;',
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

const loops = [
  ['stops before a last look', 'while (Date.now() < end) { if (look()) break; await delay(5); }'],
  [
    'asks after a look',
    'for (;;) { if (look() || performance.now() >= end) break; await delay(5); }',
  ],
  [
    'keeps the time that is left',
    'for (;;) { const left = end - Date.now(); if (left <= 0 || look()) break; await delay(left); }',
  ],
  ['asks a helper for the time', 'while (!over(end)) { if (look()) break; await delay(5); }'],
  ['counts its tries', 'for (let tries = 0; tries < 9 && !look(); tries += 1) await delay(5);'],
  ['asks at its end', 'do { await delay(5); } while (!look());'],
  ['pauses under another name', 'while (!look()) await rest(5);'],
  ['pauses through a helper of its own', 'while (!look()) await pause(5);'],
  [
    'pauses on a bare timer',
    'while (!look()) await new Promise((resolve) => { setTimeout(resolve, 5); });',
  ],
] as const;

const looping = (loop: string) =>
  [
    "import { delay, delay as rest } from '@stendar/verify-stendar/src/wait';",
    'const over = (end: number) => Date.now() >= end;',
    'const pause = (milliseconds: number) =>',
    '  new Promise((resolve) => { setTimeout(resolve, milliseconds); });',
    'export const wait = async (look: () => boolean, end: number) => {',
    `  ${loop}`,
    '  await Promise.all([delay(1), rest(1), pause(1)]);',
    '  return over(end);',
    '};',
    '',
  ].join('\n');

function lintAt(parent: string, name: string, source: string) {
  const result = lintWorkspaceFixture({ parent, files: { [name]: source } });
  return (listed: string) => result.output.split('\n').filter((line) => line.includes(listed));
}

describe('integration: one wait decides when to stop looking', () => {
  it.each(loops)('rejects a loop that %s and names the shared wait', (_name, loop) => {
    const hits = lintAt('tooling/verify-stendar/src', 'module.ts', looping(loop))(waitRule);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain('lookUntil in tooling/verify-stendar/src/wait.ts');
  });

  it.each([
    ['scripts/ci', 'module.ts'],
    ['scripts/ci', 'module.test.ts'],
    ['tests/integration', 'harness.ts'],
    ['tests/integration', 'module.test.ts'],
    ['tooling/verify-stendar/tests', 'module.test.ts'],
  ])('covers %s/%s', (parent, name) => {
    expect(lintAt(parent, name, looping(loops[0][1]))(waitRule)).toHaveLength(1);
  });

  it('accepts a loop that does not pause, a pause outside a loop and a limit inside a called function', () => {
    const source = [
      "import { delay } from '../wait.js';",
      'const limited = async (run: () => Promise<void>, stop: () => void) => {',
      '  const timer = setTimeout(() => { stop(); }, 1_000);',
      '  await run();',
      '  clearTimeout(timer);',
      '};',
      'export const measure = async (runs: readonly (() => Promise<void>)[], end: number) => {',
      '  let slowest = 0;',
      '  for (const run of runs) {',
      '    const started = performance.now();',
      '    if (started > end) break;',
      '    await limited(run, () => undefined);',
      '    if (performance.now() - started > slowest) slowest = performance.now() - started;',
      '  }',
      '  const later = runs.map(() => async () => { await delay(5); });',
      '  await delay(5);',
      '  return { slowest, later };',
      '};',
      '',
    ].join('\n');
    expect(lintAt('tooling/verify-stendar/src', 'module.ts', source)(waitRule)).toEqual([]);
  });

  it.each([
    ['scripts/ci', "import { setTimeout as rest } from 'node:timers/promises';"],
    ['scripts/ci', "import { delay as rest } from '../../tooling/verify-stendar/src/wait.ts';"],
    ['scripts/ci', "import * as rest from '../../tooling/verify-stendar/src/wait.ts';"],
    ['scripts/ci', "export const rest = import('../../tooling/verify-stendar/src/wait.ts');"],
    ['tests/integration', "import { delay } from '../../tooling/verify-stendar/src/wait.ts';"],
  ])('leaves %s no pause to build a wait from: %s', (parent, source) => {
    expect(lintAt(parent, 'module.test.ts', `${source}\n`)(rule)).toHaveLength(1);
  });

  it('exempts only the module that holds the shared wait', () => {
    const owners = ruleOwners('time-policy/shared-wait').map(({ path }) => path);
    expect(owners).toEqual(['tooling/verify-stendar/src/wait.ts']);
    const wait = readFileSync(join(repositoryRoot, owners[0] ?? ''), 'utf8');
    expect(lintAt('tooling/verify-stendar/src', 'module.ts', wait)(waitRule)).toHaveLength(1);
  });
});

const configuredOwners = () =>
  ruleSettings(
    'time-policy/owned-timers',
    Schema.Struct({
      context: contexts,
      owners: Schema.optionalKey(reasonedOwners),
    }),
  ).flatMap(({ context, owners }) => (owners ?? []).map((owner) => ({ context, owner })));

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
