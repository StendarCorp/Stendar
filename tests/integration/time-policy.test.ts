import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { reasonedOwners, ruleSettings } from '../rule-owners.js';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'time-policy(owned-timers)';

const clockRule = 'time-policy(owned-clock-readings)';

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

function lintClock(source: string, parent: string, name = 'module.ts') {
  const result = lintWorkspaceFixture({ parent, files: { [name]: source } });
  return { ...result, hits: result.output.split(clockRule).length - 1 };
}

const hostReadings = [
  ['Date.now called', 'export const at = Date.now();'],
  ['Date.now passed as a time source', 'export const dependencies = { now: Date.now };'],
  ['Date.now by a computed name', "export const at = Date['now']();"],
  ['Date.now through globalThis', 'export const at = globalThis.Date.now();'],
  ['new Date without a time', 'export const at = new Date().toISOString();'],
  ['Date called as a function', 'export const at = Date();'],
  ['now taken out of Date', 'export const { now } = Date;'],
  ['Date under another name', 'export const HostDate = Date;'],
  ["Effect's clock", 'export const at = Clock.currentTimeMillis;'],
  ["Effect's date and time", 'export const at = DateTime.now;'],
  [
    "Effect's clock under another name",
    "import { Clock as Time } from 'effect';\nexport const at = Time.currentTimeMillis;",
  ],
  [
    "a reading taken out of Effect's clock",
    "import { Clock } from 'effect';\nexport const { currentTimeMillis } = Clock;",
  ],
  [
    "Effect's clock service",
    "import { Effect } from 'effect';\nexport const at = Effect.clockWith((clock) => clock.currentTimeMillis);",
  ],
  ['Temporal.Now', 'export const at = Temporal.Now.instant();'],
  ['the origin of the performance clock', 'export const at = performance.timeOrigin;'],
] as const;

const recordingRoots = [
  'control/src',
  'apps/local-runtime/src',
  'features/exchange/src',
  'harness/connections/src',
  'sdk/provider-coinbase/src',
];

const uncheckedReading = (member: string) =>
  [
    "import type { Effect } from 'effect';",
    `export const at = (clock: { readonly ${member}: () => Effect.Effect<number> }) =>`,
    `  clock.${member}();`,
    '',
  ].join('\n');

const checkpointReading = (body: string) =>
  [
    'export const at = (observation: {',
    '  readonly checkpoint: { readonly wallClockMilliseconds: number };',
    `}) => ${body};`,
    '',
  ].join('\n');

const checkpointTimes = [
  ['read from the observation', 'observation.checkpoint.wallClockMilliseconds'],
  [
    'read from a checkpoint taken out first',
    '{ const { checkpoint } = observation; return checkpoint.wallClockMilliseconds; }',
  ],
  [
    'read from a checkpoint kept under another name',
    '{ const kept = observation.checkpoint; return kept.wallClockMilliseconds; }',
  ],
  [
    'taken out of the checkpoint',
    '{ const { wallClockMilliseconds } = observation.checkpoint; return wallClockMilliseconds; }',
  ],
  [
    'taken out of the observation in one step',
    '{ const { checkpoint: { wallClockMilliseconds: at } } = observation; return at; }',
  ],
] as const;

describe('integration: recorded time comes from the trusted clock', () => {
  it.each(hostReadings)('rejects %s where the daemon records time', (_name, source) => {
    const result = lintClock(`${source}\n`, 'control/src');
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('write recordedInstant of that observation');
  });

  it.each(recordingRoots)('rejects a host clock reading in %s', (root) => {
    const result = lintClock('export const at = Date.now();\n', root);
    expect(result.hits, result.output).toBe(1);
  });

  it.each(['wallClockNow', 'readCheckpoint'])(
    'rejects a %s that control code takes without a trusted time observation',
    (member) => {
      const result = lintClock(uncheckedReading(member), 'control/src');
      expect(result.status, result.output).toBe(1);
      expect(result.hits, result.output).toBe(1);
      expect(result.output).toContain('no trusted time observation checked');
    },
  );

  it('rejects a wall clock reading taken out of its clock', () => {
    const result = lintClock(
      [
        "import type { Effect } from 'effect';",
        'export const at = (clock: { readonly wallClockNow: () => Effect.Effect<number> }) => {',
        '  const { wallClockNow } = clock;',
        '  return wallClockNow();',
        '};',
        '',
      ].join('\n'),
      'control/src',
    );
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('no trusted time observation checked');
  });

  it.each(
    ['control/src', 'apps/local-runtime/src'].flatMap((root) =>
      checkpointTimes.map(([name, body]) => [name, root, body] as const),
    ),
  )('rejects a checkpoint time %s in %s', (_name, root, body) => {
    const result = lintClock(checkpointReading(body), root);
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('keeps the time at which the uncertainty began');
  });

  it('accepts a converted time, a parsed time, the age of a stored checkpoint, a local Date and a declared clock port', () => {
    const result = lintClock(
      [
        "import type { Effect } from 'effect';",
        'export const iso = (milliseconds: number) => new Date(milliseconds).toISOString();',
        "export const parsed = Date.parse('2026-01-01T00:00:00.000Z');",
        'export const age = (now: number, read: () => { readonly wallClockMilliseconds: number }) => {',
        '  const checkpoint = read();',
        '  return now - checkpoint.wallClockMilliseconds;',
        '};',
        'export const same = (left: Date, right: unknown) => right instanceof Date && left === right;',
        'export const local = (Date: { readonly now: () => number }) => Date.now();',
        'export interface Port {',
        '  readonly wallClockNow: () => Effect.Effect<number>;',
        '}',
        '',
      ].join('\n'),
      'control/src',
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: the clock reading owners list', () => {
  const owners = ruleSettings(
    'time-policy/owned-clock-readings',
    Schema.Struct({
      observedReadings: Schema.optionalKey(Schema.Boolean),
      owners: reasonedOwners,
    }),
  ).flatMap((setting) => setting.owners);

  it.each(owners.map(({ path }) => path))('%s exists and still reads a clock', (path) => {
    const absolute = join(repositoryRoot, path);
    expect(existsSync(absolute), `${path} is listed but does not exist`).toBe(true);
    const root = path.slice(0, path.indexOf('/src/') + '/src'.length);
    const result = lintClock(readFileSync(absolute, 'utf8'), root, basename(path));
    expect(
      result.hits,
      `${path} no longer reads a clock; remove it from the owners`,
    ).toBeGreaterThan(0);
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
