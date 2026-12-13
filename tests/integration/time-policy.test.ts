import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { reasonedOwners, ruleSettings } from '../rule-owners.js';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'time-policy(owned-timers)';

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

const liveClockRule = 'time-policy(live-clock-expiry)';
const liveClockParent = 'apps/local-runtime/tests/redesign';
const harnessImport = "import { startInProcessDaemon } from '../composition-harness.js';";

function lintLiveClock(files: Readonly<Record<string, string>>) {
  const result = lintWorkspaceFixture({ parent: liveClockParent, files });
  return { ...result, hits: result.output.split(liveClockRule).length - 1 };
}

const reachingDaemon = (lines: readonly string[]) =>
  [harnessImport, 'export const start = startInProcessDaemon;', ...lines, ''].join('\n');

const fixedExpiries = [
  ['an ISO string', ["export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };"]],
  ['a template literal', ['export const proposal = { expiresAt: `2027-01-01T00:00:00.000Z` };']],
  [
    'a constant holding the date',
    [
      "const yearEnd = '2027-01-01T00:00:00.000Z';",
      'export const proposal = { expiresAt: yearEnd };',
    ],
  ],
  [
    'a Date built from a calendar string',
    ["export const proposal = { expiresAt: new Date('2027-01-01').toISOString() };"],
  ],
  [
    'a Date built with Date.UTC',
    ['export const proposal = { expiresAt: new Date(Date.UTC(2027, 0, 1)).toISOString() };'],
  ],
  ['a quoted notAfter key', ["export const window = { 'notAfter': '2027-01-01' };"]],
  ['a validUntil key', ["export const window = { validUntil: '2027-01-01T00:00:00Z' };"]],
] as const;

describe('integration: expiries in tests that reach a running daemon', () => {
  it.each(fixedExpiries)(
    'rejects a fixed calendar expiry given as %s and names the fix',
    (_name, lines) => {
      const result = lintLiveClock({ 'module.ts': reachingDaemon(lines) });
      expect(result.status, result.output).toBe(1);
      expect(result.hits, result.output).toBe(1);
      expect(result.output).toContain('Leave the expiry out');
    },
  );

  it('rejects a fixed expiry in a test that reaches the daemon through two helper modules', () => {
    const result = lintLiveClock({
      'outer.ts': [
        "import { start } from './inner.js';",
        'export const begin = start;',
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
        '',
      ].join('\n'),
      'inner.ts': reachingDaemon([]),
    });
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
  });

  it('accepts an expiry computed from Date.now(), an omitted expiry and a fixed issue time', () => {
    const result = lintLiveClock({
      'module.ts': reachingDaemon([
        'export const relative = { expiresAt: new Date(Date.now() + 1000).toISOString() };',
        "export const defaulted = { displayName: 'agent' };",
        "export const issued = { issuedAt: '2027-01-01T00:00:00.000Z' };",
      ]),
    });
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a fixed expiry in a test that reaches no daemon or only imports its types', () => {
    const result = lintLiveClock({
      'pure.ts': "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };\n",
      'typed.ts': [
        "import type { InProcessDaemon } from '../composition-harness.js';",
        'export type Daemon = InProcessDaemon;',
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
        '',
      ].join('\n'),
    });
    expect(result.status, result.output).toBe(0);
  });
});

const liveClocks = () =>
  ruleSettings(
    'time-policy/live-clock-expiry',
    Schema.Struct({ liveClocks: reasonedOwners }),
  ).flatMap(({ liveClocks: listed }) => listed);

describe('integration: the live-clock list', () => {
  it('names files that exist, each with a reason', () => {
    const listed = liveClocks();
    expect(listed.length).toBeGreaterThan(0);
    expect(
      listed.filter(({ path, reason }) => reason === '' || !existsSync(join(repositoryRoot, path))),
    ).toEqual([]);
  });
});
