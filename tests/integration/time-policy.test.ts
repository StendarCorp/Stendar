import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

import { Schema } from 'effect';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { reasonedOwners, ruleSettings } from '../rule-owners.js';
import { lintAsWorkspaceFile, lintWorkspaceFixture } from '../workspace-fixture.js';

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
  [
    'a Date built from numeric parts',
    ['export const proposal = { expiresAt: new Date(2027, 0, 1).toISOString() };'],
  ],
  [
    'a constant holding a built Date',
    [
      "const end = new Date('2027-01-01');",
      'export const proposal = { expiresAt: end.toISOString() };',
    ],
  ],
  [
    'a constant named as an expiry and passed by shorthand',
    ["const expiresAt = '2027-01-01T00:00:00.000Z';", 'export const proposal = { expiresAt };'],
  ],
  [
    'a fixed date moved by a fixed duration',
    ['export const proposal = { expiresAt: Date.UTC(2027, 0, 1) + 86_400_000 };'],
  ],
  [
    'a constant read twice in one expression',
    [
      'const day = 86_400_000;',
      'export const proposal = { expiresAt: Date.UTC(2027, 0, 1) + day + day };',
    ],
  ],
  [
    'either branch of a conditional',
    [
      "export const proposal = { expiresAt: process.env.LATE === undefined ? '2027-01-01T00:00:00.000Z' : '2028-01-01T00:00:00.000Z' };",
    ],
  ],
  [
    'one branch of a conditional whose other branch reads the clock',
    [
      "export const proposal = { expiresAt: process.env.LATE === undefined ? new Date(Date.now() + 1000).toISOString() : '2027-01-01T00:00:00.000Z' };",
    ],
  ],
  [
    'a parameter default',
    ["export const issue = (expiresAt = '2027-01-01T00:00:00.000Z') => ({ expiresAt });"],
  ],
  [
    'a destructured parameter default',
    ["export const issue = ({ expiresAt = '2027-01-01T00:00:00.000Z' }) => ({ expiresAt });"],
  ],
  [
    'a fallback after ??',
    ["export const proposal = { expiresAt: process.env.END ?? '2027-01-01T00:00:00.000Z' };"],
  ],
  [
    'a fallback after ||',
    ["export const proposal = { expiresAt: process.env.END || '2027-01-01T00:00:00.000Z' };"],
  ],
  [
    'a member of a local object',
    [
      "const dates = { end: '2027-01-01T00:00:00.000Z' };",
      'export const proposal = { expiresAt: dates.end };',
    ],
  ],
  ['a quoted notAfter key', ["export const window = { 'notAfter': '2027-01-01' };"]],
  ['a validUntil key', ["export const window = { validUntil: '2027-01-01T00:00:00Z' };"]],
] as const;

const daemonEdges = [
  ['a value import', [harnessImport, 'export const start = startInProcessDaemon;']],
  [
    'an import that mixes a type with a value',
    [
      "import { type InProcessDaemon, startInProcessDaemon } from '../composition-harness.js';",
      'export type Daemon = InProcessDaemon;',
      'export const start = startInProcessDaemon;',
    ],
  ],
  ['a re-export', ["export { startInProcessDaemon } from '../composition-harness.js';"]],
  ['a dynamic import', ["export const harness = import('../composition-harness.js');"]],
] as const;

const fixtureProposal = [
  "export const proposal = { displayName: 'agent', expiresAt: '2027-01-01T00:00:00.000Z' };",
  "export const label = 'agent';",
  '',
].join('\n');

const fixtureDates = "export const yearEnd = '2027-01-01T00:00:00.000Z';\n";

const importedDates = [
  [
    'a renamed named import',
    ["import { yearEnd as end } from './dates.js';", 'export const proposal = { expiresAt: end };'],
    {},
  ],
  [
    'a namespace import',
    [
      "import * as dates from './dates.js';",
      'export const proposal = { expiresAt: dates.yearEnd };',
    ],
    {},
  ],
  [
    'a module that re-exports it',
    ["import { yearEnd } from './shelf.js';", 'export const proposal = { expiresAt: yearEnd };'],
    { 'shelf.ts': "export { yearEnd } from './dates.js';\n" },
  ],
  [
    'a renamed import passed by shorthand',
    [
      "import { yearEnd as expiresAt } from './dates.js';",
      'export const proposal = { expiresAt };',
    ],
    {},
  ],
  [
    'a namespace that a module re-exports',
    [
      "import { dates } from './shelf.js';",
      'export const proposal = { expiresAt: dates.yearEnd };',
    ],
    { 'shelf.ts': "export * as dates from './dates.js';\n" },
  ],
  [
    'an import-equals declaration',
    [
      "import dates = require('./dates.js');",
      'export const proposal = { expiresAt: dates.yearEnd };',
    ],
    {},
  ],
  [
    'a member of an imported object',
    [
      "import { calendar } from './calendar.js';",
      'export const proposal = { expiresAt: calendar.end };',
    ],
    { 'calendar.ts': "export const calendar = { end: '2027-01-01T00:00:00.000Z' };\n" },
  ],
  [
    'a destructured namespace import',
    [
      "import * as dates from './dates.js';",
      'const { yearEnd } = dates;',
      'export const proposal = { expiresAt: yearEnd };',
    ],
    {},
  ],
] as const;

const defaultBuilder = [
  "const base = { displayName: 'agent', expiresAt: '2027-01-01T00:00:00.000Z' };",
  'export default function makeProposal() {',
  '  return { ...base };',
  '}',
  '',
].join('\n');

const defaultBuilderImports = [
  ['a default import', ["import makeProposal from './builder.js';"], {}],
  [
    'a named re-export of the default',
    ["import { makeProposal } from './shelf.js';"],
    { 'shelf.ts': "export { default as makeProposal } from './builder.js';\n" },
  ],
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

  it.each(daemonEdges)('treats %s of the daemon harness as reaching the daemon', (_name, lines) => {
    const result = lintLiveClock({
      'module.ts': [
        ...lines,
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
        '',
      ].join('\n'),
    });
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
  });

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

  it.each(importedDates)(
    'rejects a fixed date that a daemon test gives an expiry through %s of a neutrally named constant',
    (_name, lines, extra) => {
      const result = lintLiveClock({
        'issuing.ts': reachingDaemon(lines),
        'dates.ts': fixtureDates,
        ...extra,
      });
      expect(result.status, result.output).toBe(1);
      expect(result.hits, result.output).toBe(1);
      expect(result.output).toContain('Leave the expiry out');
    },
  );

  it('rejects a daemon test that imports its issuance proposal from a fixture with a fixed expiry, at that import', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import { proposal } from './proposal.js';",
        'export const issued = proposal;',
      ]),
      'proposal.ts': fixtureProposal,
    });
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('proposal.ts, which this test uses through this import');
  });

  it('rejects a daemon test whose imported fixture function builds a proposal from a fixed expiry the fixture keeps unexported', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import { makeProposal } from './builder.js';",
        'export const issued = makeProposal();',
      ]),
      'builder.ts': [
        "const base = { displayName: 'agent', expiresAt: '2027-01-01T00:00:00.000Z' };",
        'export const makeProposal = () => ({ ...base });',
        '',
      ].join('\n'),
    });
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('builder.ts, which this test uses through this import');
  });

  it.each(defaultBuilderImports)(
    'rejects a daemon test that uses a default-exported fixture builder with a fixed expiry through %s',
    (_name, lines, extra) => {
      const result = lintLiveClock({
        'issuing.ts': reachingDaemon([...lines, 'export const issued = makeProposal();']),
        'builder.ts': defaultBuilder,
        ...extra,
      });
      expect(result.status, result.output).toBe(1);
      expect(result.hits, result.output).toBe(1);
      expect(result.output).toContain('builder.ts, which this test uses through this import');
    },
  );

  it('rejects a daemon test that calls an imported fixture builder whose expiry parameter defaults to a fixed date, at the import', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import { build } from './builder.js';",
        'export const issued = build();',
      ]),
      'builder.ts':
        "export const build = (expiresAt = '2027-01-01T00:00:00.000Z') => ({ expiresAt });\n",
    });
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('builder.ts, which this test uses through this import');
  });

  it('accepts a daemon test that uses a fixed-expiry fixture only for its type', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import { label, proposal } from './proposal.js';",
        'export type Proposal = typeof proposal;',
        'export const issued = { displayName: label };',
      ]),
      'proposal.ts': fixtureProposal,
    });
    expect(result.status, result.output).toBe(0);
  });

  it('reports an expiry-named fixture constant passed by shorthand once, at the import', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import { expiresAt } from './dates.js';",
        'export const proposal = { expiresAt };',
      ]),
      'dates.ts': "export const expiresAt = '2027-01-01T00:00:00.000Z';\n",
    });
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('dates.ts, which this test uses through this import');
  });

  it('accepts a clock-relative fixture date passed by shorthand through a renamed import', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import { nextWeek as expiresAt } from './dates.js';",
        'export const proposal = { expiresAt };',
      ]),
      'dates.ts': 'export const nextWeek = new Date(Date.now() + 604_800_000).toISOString();\n',
    });
    expect(result.status, result.output).toBe(0);
  });

  it('rejects a daemon test that destructures the fixed-expiry proposal from a fixture namespace, at the import', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import * as fixture from './proposal.js';",
        'const { proposal: chosen } = fixture;',
        'export const issued = chosen;',
      ]),
      'proposal.ts': fixtureProposal,
    });
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('proposal.ts, which this test uses through this import');
  });

  it('rejects a daemon test that uses a fixture through a whole namespace that another module re-exports, at the import', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import * as shelf from './shelf.js';",
        'export const fixtures = shelf;',
      ]),
      'shelf.ts': "export * as fixture from './proposal.js';\n",
      'proposal.ts': fixtureProposal,
    });
    expect(result.status, result.output).toBe(1);
    expect(result.hits, result.output).toBe(1);
    expect(result.output).toContain('proposal.ts, which this test uses through this import');
  });

  it('accepts a daemon test that destructures only an unrelated value from a fixture namespace', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import * as fixture from './proposal.js';",
        'const { label } = fixture;',
        'const { label: shown } = fixture;',
        'export const issued = { displayName: label, shown };',
      ]),
      'proposal.ts': fixtureProposal,
    });
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a daemon test that imports only an unrelated value from a fixture that also holds a fixed-expiry proposal', () => {
    const result = lintLiveClock({
      'issuing.ts': reachingDaemon([
        "import { label } from './proposal.js';",
        'export const issued = { displayName: label };',
      ]),
      'proposal.ts': fixtureProposal,
    });
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a constant that refers back to itself without failing the lint', () => {
    const result = lintLiveClock({
      'module.ts': reachingDaemon([
        'const first: string = second;',
        'const second: string = first;',
        'export const proposal = { expiresAt: first };',
      ]),
    });
    expect(result.hits, result.output).toBe(0);
    expect(result.output).not.toContain('RangeError');
  });

  const daemonSource = '../../../src/composition/daemon.js';

  it.each([
    ['a named import', `import { productionDaemonProgram } from '${daemonSource}';`],
    ['a renamed import', `import { productionDaemon as start } from '${daemonSource}';`],
    ['a namespace import', `import * as daemon from '${daemonSource}';`],
    [
      'the composition index',
      "import { productionDaemonProgram } from '../../../src/composition/index.js';",
    ],
    ['a package import', "import { productionDaemonProgram } from 'local-runtime/composition';"],
    [
      'the executable entry',
      "import { runDaemonProcess } from '../../../src/composition/executable-entry.js';",
    ],
    ['the package root', "import { runDaemonProcess } from 'local-runtime';"],
  ])(
    'rejects a fixed expiry in a test that starts the production daemon through %s',
    (_, start) => {
      const result = lintLiveClock({
        'module.ts': [
          start,
          "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
          '',
        ].join('\n'),
      });
      expect(result.hits, result.output).toBe(1);
    },
  );

  it('rejects a fixed expiry in a test that runs the daemon start command', () => {
    const result = lintLiveClock({
      'module.ts': [
        "export const argv = ['daemon', 'start', '--automation'];",
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
        '',
      ].join('\n'),
    });
    expect(result.hits, result.output).toBe(1);
  });

  it('accepts a fixed expiry in a test that runs only another daemon command', () => {
    const result = lintLiveClock({
      'module.ts': [
        "export const argv = ['daemon', 'status'];",
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
        '',
      ].join('\n'),
    });
    expect(result.hits, result.output).toBe(0);
  });

  it.each([
    ['a type-only import', `import type { productionDaemonProgram } from '${daemonSource}';`],
    ['an import of another export', `import { resolveDaemonLayout } from '${daemonSource}';`],
  ])('accepts a fixed expiry in a test that takes %s from the daemon source', (_, start) => {
    const result = lintLiveClock({
      'module.ts': [
        start,
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
        '',
      ].join('\n'),
    });
    expect(result.hits, result.output).toBe(0);
  });

  it('still checks a file on the fixed-date list once it reaches a running daemon', () => {
    const result = lintAsWorkspaceFile({
      path: 'apps/local-runtime/tests/fixtures/redesign/m2-lineage.ts',
      source: [
        "import { startInProcessDaemon } from '../../redesign/composition-harness.js';",
        'export const start = startInProcessDaemon;',
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
        '',
      ].join('\n'),
    });
    expect(result.status, result.output).toBe(1);
    expect(result.output.split(liveClockRule).length - 1, result.output).toBe(1);
  });

  it('accepts the fixed dates of a file on the fixed-date list when a daemon test uses that file', () => {
    const result = lintLiveClock({
      'migrating.ts': reachingDaemon([
        "import { createM2Lineage } from '../../fixtures/redesign/m2-lineage.js';",
        'export const lineage = createM2Lineage;',
      ]),
    });
    expect(result.status, result.output).toBe(0);
  });

  it('accepts the same fixed-expiry fixture when only a test that reaches no daemon imports it', () => {
    const result = lintLiveClock({
      'controlled.ts': [
        "import { proposal } from './proposal.js';",
        'export const issued = proposal;',
        '',
      ].join('\n'),
      'proposal.ts': fixtureProposal,
    });
    expect(result.status, result.output).toBe(0);
  });

  it.each([
    [
      'an expiry computed from Date.now',
      ['export const relative = { expiresAt: new Date(Date.now() + 1000).toISOString() };'],
    ],
    [
      'an expiry a year after the current year begins',
      [
        'const now = new Date();',
        'export const nextYear = { expiresAt: new Date(Date.UTC(now.getUTCFullYear() + 1, 0, 1)).toISOString() };',
      ],
    ],
    [
      'an expiry computed from a Date of now',
      [
        'const now = new Date();',
        'export const later = { expiresAt: new Date(now.getTime() + 1000).toISOString() };',
      ],
    ],
    ['a duration', ['export const duration = { expiresInSeconds: 3600 };']],
    ['an omitted expiry', ["export const defaulted = { displayName: 'agent' };"]],
    ['a fixed issue time', ["export const issued = { issuedAt: '2027-01-01T00:00:00.000Z' };"]],
    [
      'a choice between two clock-relative expiries',
      [
        'export const either = { expiresAt: process.env.LATE === undefined ? new Date(Date.now() + 1000).toISOString() : new Date(Date.now() + 2000).toISOString() };',
      ],
    ],
    [
      'a clock-relative fallback',
      [
        'export const fallback = { expiresAt: process.env.END ?? new Date(Date.now() + 1000).toISOString() };',
      ],
    ],
    [
      'a clock-relative parameter default',
      [
        'export const issue = (expiresAt = new Date(Date.now() + 1000).toISOString()) => ({ expiresAt });',
      ],
    ],
  ])('accepts %s in a test that reaches a running daemon', (_, lines) => {
    const result = lintLiveClock({ 'module.ts': reachingDaemon(lines) });
    expect(result.status, result.output).toBe(0);
  });

  it.each([
    ['reaches no daemon', ["export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };"]],
    [
      'imports only a type from the daemon harness',
      [
        "import type { InProcessDaemon } from '../composition-harness.js';",
        'export type Daemon = InProcessDaemon;',
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
      ],
    ],
    [
      'imports only an inline type from the daemon harness',
      [
        "import { type InProcessDaemon } from '../composition-harness.js';",
        'export type Daemon = InProcessDaemon;',
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
      ],
    ],
    [
      'names the daemon harness only in text',
      [
        'export const note = "import { startInProcessDaemon } from \'../composition-harness.js\';";',
        "export const proposal = { expiresAt: '2027-01-01T00:00:00.000Z' };",
      ],
    ],
  ])('accepts a fixed expiry in a test that %s', (_, lines) => {
    const result = lintLiveClock({ 'module.ts': [...lines, ''].join('\n') });
    expect(result.hits, result.output).toBe(0);
  });
});

const clockLists = () =>
  ruleSettings(
    'time-policy/live-clock-expiry',
    Schema.Struct({
      liveClocks: Schema.Array(
        Schema.Struct({
          path: Schema.String,
          exports: Schema.optionalKey(Schema.Array(Schema.String)),
          reason: Schema.String,
        }),
      ),
      fixedDates: Schema.optionalKey(reasonedOwners),
    }),
  );

const exportedValueNames = (path: string): ReadonlySet<string> => {
  const source = ts.createSourceFile(
    path,
    readFileSync(join(repositoryRoot, path), 'utf8'),
    ts.ScriptTarget.Latest,
  );
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly && statement.exportClause)
      if (ts.isNamedExports(statement.exportClause))
        for (const element of statement.exportClause.elements)
          if (!element.isTypeOnly) names.add(element.name.text);
    const exported =
      ts.canHaveModifiers(statement) &&
      (ts.getModifiers(statement) ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
      );
    if (exported && ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
    if (
      exported &&
      (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) &&
      statement.name !== undefined
    )
      names.add(statement.name.text);
  }
  return names;
};

const listedStarts = (): ReadonlyMap<string, ReadonlySet<string>> => {
  const starts = new Map<string, Set<string>>();
  for (const { liveClocks } of clockLists())
    for (const { path, exports = [] } of liveClocks)
      starts.set(path, new Set([...(starts.get(path) ?? []), ...exports]));
  return starts;
};

type StartModule = (specifier: string, importer: string) => string | undefined;

type StartRule = {
  readonly daemonStartModule: StartModule;
  readonly daemonStartCommand: (node: ts.Node) => boolean;
};

const startsImportedBy = (
  source: ts.SourceFile,
  path: string,
  starts: ReadonlyMap<string, ReadonlySet<string>>,
  daemonStartModule: StartModule,
) => {
  const named = new Set<string>();
  const namespaces = new Map<string, ReadonlySet<string>>();
  const reexported = new Set<string>();
  for (const statement of source.statements) {
    const specifier =
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : undefined;
    const target =
      specifier === undefined
        ? undefined
        : daemonStartModule(specifier, join(repositoryRoot, path));
    const names =
      target === undefined
        ? undefined
        : starts.get(
            target
              .slice(repositoryRoot.length + 1)
              .split('\\')
              .join('/'),
          );
    if (names === undefined) continue;
    if (
      ts.isImportDeclaration(statement) &&
      statement.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword
    ) {
      const bindings = statement.importClause?.namedBindings;
      if (bindings !== undefined && ts.isNamespaceImport(bindings))
        namespaces.set(bindings.name.text, names);
      else
        for (const element of bindings?.elements ?? [])
          if (!element.isTypeOnly && names.has((element.propertyName ?? element.name).text))
            named.add(element.name.text);
    }
    if (
      ts.isExportDeclaration(statement) &&
      !statement.isTypeOnly &&
      (statement.exportClause === undefined || ts.isNamespaceExport(statement.exportClause))
    )
      for (const name of statement.exportClause === undefined
        ? names
        : [statement.exportClause.name.text])
        reexported.add(name);
    if (ts.isExportDeclaration(statement) && !statement.isTypeOnly)
      for (const element of statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
        ? statement.exportClause.elements
        : [])
        if (!element.isTypeOnly && names.has((element.propertyName ?? element.name).text))
          reexported.add(element.name.text);
  }
  return { named, namespaces, reexported };
};

const exportedDaemonStarts = (
  path: string,
  starts: ReadonlyMap<string, ReadonlySet<string>>,
  { daemonStartModule, daemonStartCommand }: StartRule,
) => {
  const source = ts.createSourceFile(
    path,
    readFileSync(join(repositoryRoot, path), 'utf8'),
    ts.ScriptTarget.Latest,
    true,
  );
  const imported = startsImportedBy(source, path, starts, daemonStartModule);
  const declarations = new Map<string, ts.Node>();
  const exported = new Map<string, string>();
  const isExported = (node: ts.Node) =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);
  for (const statement of source.statements) {
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      const local = statement.name?.text ?? 'default';
      declarations.set(local, statement);
      const isDefault = (ts.getModifiers(statement) ?? []).some(
        (modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword,
      );
      if (isExported(statement)) exported.set(isDefault ? 'default' : local, local);
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      declarations.set('default', statement);
      exported.set('default', 'default');
    }
    if (ts.isVariableStatement(statement))
      for (const declaration of statement.declarationList.declarations)
        if (ts.isIdentifier(declaration.name)) {
          declarations.set(declaration.name.text, declaration);
          if (isExported(statement)) exported.set(declaration.name.text, declaration.name.text);
        }
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier === undefined &&
      statement.exportClause !== undefined &&
      ts.isNamedExports(statement.exportClause)
    )
      for (const element of statement.exportClause.elements)
        exported.set(element.name.text, (element.propertyName ?? element.name).text);
  }
  const starting = new Set([
    ...imported.named,
    ...[...exported].filter(([name]) => starts.get(path)?.has(name)).map(([, local]) => local),
  ]);
  const usesStart = (node: ts.Node): boolean =>
    daemonStartCommand(node) ||
    (ts.isIdentifier(node) && starting.has(node.text)) ||
    (ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      (imported.namespaces.get(node.expression.text)?.has(node.name.text) ?? false)) ||
    ts.forEachChild(node, usesStart) === true;
  for (let grew = true; grew; ) {
    grew = false;
    for (const [name, declaration] of declarations)
      if (!starting.has(name) && usesStart(declaration)) {
        starting.add(name);
        grew = true;
      }
  }
  return [
    ...imported.reexported,
    ...[...exported].filter(([, local]) => starting.has(local)).map(([name]) => name),
  ];
};

describe('integration: the live-clock and fixed-date lists', () => {
  it('list every source export that starts the production daemon', async () => {
    const rule = await import('../../scripts/lint/live-clock-expiry.ts');
    const starts = listedStarts();
    const startNames = [...starts.values()].flatMap((names) => [...names]);
    const sources = execFileSync('git', ['ls-files', '-z', '--', '*.ts'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\0')
      .filter(
        (path) =>
          path.includes('/src/') &&
          !path.includes('/tests/') &&
          !path.endsWith('.d.ts') &&
          [...startNames, 'daemon'].some((name) =>
            readFileSync(join(repositoryRoot, path), 'utf8').includes(name),
          ),
      );
    const missing = sources.flatMap((path) =>
      exportedDaemonStarts(path, starts, rule)
        .filter((name) => !(starts.get(path)?.has(name) ?? false))
        .map((name) => `${path}: ${name}`),
    );
    expect(sources.length).toBeGreaterThan(0);
    expect(missing).toEqual([]);
  });

  it('name files that exist, each with a reason', () => {
    const listed = clockLists().flatMap(({ liveClocks, fixedDates = [] }) => [
      ...liveClocks,
      ...fixedDates,
    ]);
    expect(listed.length).toBeGreaterThan(0);
    expect(
      listed.filter(({ path, reason }) => reason === '' || !existsSync(join(repositoryRoot, path))),
    ).toEqual([]);
  });

  it('name daemon starts that their source files still export as values', () => {
    const starts = clockLists().flatMap(({ liveClocks }) =>
      liveClocks.flatMap(({ path, exports = [] }) => exports.map((name) => ({ path, name }))),
    );
    expect(starts.length).toBeGreaterThan(0);
    expect(starts.filter(({ path, name }) => !exportedValueNames(path).has(name))).toEqual([]);
  });
});
