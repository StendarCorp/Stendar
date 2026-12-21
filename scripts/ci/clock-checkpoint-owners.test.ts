import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';

const command = fileURLToPath(new URL('./clock-checkpoint-owners.ts', import.meta.url));
const environment = { ...isolatedChildEnvironment(), PATH: process.env.PATH ?? '' };
const repositories: string[] = [];

const compilerOptions = {
  strict: true,
  target: 'ES2024',
  module: 'ESNext',
  moduleResolution: 'bundler',
  noEmit: true,
  skipLibCheck: true,
  types: [],
};

const resources = `
export type TrustedClockStatus = 'trusted' | 'clock_uncertain';
export interface TrustedClockCheckpoint {
  readonly status: TrustedClockStatus;
  readonly wallClockMilliseconds: number;
}
declare const observedBrand: unique symbol;
export type ObservedTrustedClockCheckpoint = TrustedClockCheckpoint & { readonly [observedBrand]: true };
const observed = new WeakSet<TrustedClockCheckpoint>();
export const observedTrustedClockCheckpoint = (
  checkpoint: TrustedClockCheckpoint,
): ObservedTrustedClockCheckpoint => {
  const sealed = { ...checkpoint };
  observed.add(sealed);
  return sealed as ObservedTrustedClockCheckpoint;
};
export function isObservedTrustedClockCheckpoint(
  checkpoint: TrustedClockCheckpoint,
): checkpoint is ObservedTrustedClockCheckpoint {
  return observed.has(checkpoint);
}
`;

const owner = `
import { observedTrustedClockCheckpoint } from '../resources/index.js';
export const sealReading = (wallClockMilliseconds: number) =>
  observedTrustedClockCheckpoint({ status: 'trusted', wallClockMilliseconds });
`;

const reading = `{ status: 'trusted', wallClockMilliseconds: 1 }`;

const workspace = (consumer: Record<string, string>): Record<string, string> => ({
  'package.json': '{"name":"fixture-root","private":true}',
  'pnpm-workspace.yaml': "packages:\n  - 'control'\n  - 'consumer'\n",
  'control/package.json': JSON.stringify({
    name: '@fixture/control',
    type: 'module',
    exports: {
      './resources': {
        types: './dist/resources/index.d.ts',
        import: './dist/resources/index.js',
      },
    },
  }),
  'control/tsconfig.json': JSON.stringify({ compilerOptions, include: ['src'] }),
  'control/src/resources/index.ts': resources,
  'control/src/lifecycle/index.ts': owner,
  'consumer/package.json': '{"name":"@fixture/consumer","type":"module"}',
  'consumer/tsconfig.json': JSON.stringify({ compilerOptions, include: ['src', 'tests'] }),
  ...consumer,
});

function repository(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'stendar-clock-checkpoint-owners-'));
  repositories.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  execFileSync('git', ['init', '-q'], { cwd: root, env: environment });
  execFileSync('git', ['add', '.'], { cwd: root, env: environment });
  return root;
}

function check(root: string, ...flags: string[]) {
  const run = spawnSync(process.execPath, [command, ...flags], {
    cwd: root,
    encoding: 'utf8',
    env: environment,
    timeout: 60_000,
  });
  const lines = run.stdout.split('\n');
  const section = (heading: string): string[] => {
    const start = lines.findIndex((line) => line.startsWith(heading));
    if (start === -1) return [];
    const rest = lines.slice(start + 1);
    const end = rest.findIndex((line) => !line.startsWith('  '));
    return (end === -1 ? rest : rest.slice(0, end)).map((line) => line.trim());
  };
  return {
    status: run.status,
    stdout: run.stdout,
    stderr: run.stderr,
    summary: lines[0] ?? '',
    allowed: section('Allowed owner references'),
    forbidden: section('Forbidden references'),
    unsupported: section('Not analysed'),
  };
}

afterAll(() => {
  for (const root of repositories.splice(0)) rmSync(root, { recursive: true, force: true });
});

const forbiddenFixtures: Record<string, { readonly source: string; readonly found: string[] }> = {
  'consumer/src/direct.ts': {
    source: `
import { observedTrustedClockCheckpoint } from '@fixture/control/resources';
export const forged = observedTrustedClockCheckpoint(${reading});
`,
    found: [
      'imports it as observedTrustedClockCheckpoint',
      'refers to it as observedTrustedClockCheckpoint',
    ],
  },
  'consumer/src/renamed.ts': {
    source: `
import { observedTrustedClockCheckpoint as recordReading } from '@fixture/control/resources';
export const forged = recordReading(${reading});
`,
    found: ['imports it as recordReading', 'refers to it as recordReading'],
  },
  'consumer/src/namespace.ts': {
    source: `
import * as resources from '../../control/src/resources/index.js';
export const forged = resources.observedTrustedClockCheckpoint(${reading});
`,
    found: ['reads it as the member observedTrustedClockCheckpoint'],
  },
  'consumer/src/barrel.ts': {
    source: `export { observedTrustedClockCheckpoint as seal } from '@fixture/control/resources';\n`,
    found: ['re-exports it as seal'],
  },
  'consumer/src/through-barrel.ts': {
    source: `
import { seal } from './barrel.js';
import * as barrel from './barrel.js';
export const forged = seal(${reading});
export const forgedAgain = barrel.seal(${reading});
`,
    found: ['imports it as seal', 'refers to it as seal', 'reads it as the member seal'],
  },
  'consumer/src/wildcard-barrel.ts': {
    source: `export * from '@fixture/control/resources';\n`,
    found: ['re-exports it through export *'],
  },
  'consumer/src/through-wildcard.ts': {
    source: `
import { observedTrustedClockCheckpoint as fromWildcard } from './wildcard-barrel.js';
export const forged = fromWildcard(${reading});
`,
    found: ['imports it as fromWildcard', 'refers to it as fromWildcard'],
  },
  'consumer/src/destructuring.ts': {
    source: `
import * as resources from '@fixture/control/resources';
const { observedTrustedClockCheckpoint: unpacked } = resources;
export const forged = unpacked(${reading});
export const later = async () => {
  const { observedTrustedClockCheckpoint } = await import('@fixture/control/resources');
  return observedTrustedClockCheckpoint(${reading});
};
`,
    found: ['destructures it as unpacked', 'destructures it as observedTrustedClockCheckpoint'],
  },
  'consumer/src/computed.ts': {
    source: `
import * as resources from '@fixture/control/resources';
const key = 'observedTrustedClockCheckpoint' as const;
export const forged = resources['observedTrustedClockCheckpoint'](${reading});
export const forgedByKey = resources[key](${reading});
`,
    found: [
      'reads it as the member "observedTrustedClockCheckpoint"',
      'reads it as the member "observedTrustedClockCheckpoint"',
    ],
  },
  'consumer/src/alias.ts': {
    source: `
import { observedTrustedClockCheckpoint } from '@fixture/control/resources';
export const seal = observedTrustedClockCheckpoint;
export const wrapped = (wallClockMilliseconds: number) =>
  observedTrustedClockCheckpoint({ status: 'trusted', wallClockMilliseconds });
export const api = { observedTrustedClockCheckpoint };
`,
    found: [
      'imports it as observedTrustedClockCheckpoint',
      'refers to it as observedTrustedClockCheckpoint',
      'refers to it as observedTrustedClockCheckpoint',
      'refers to it as observedTrustedClockCheckpoint',
    ],
  },
  'consumer/tests/forged.test.ts': {
    source: `
import { observedTrustedClockCheckpoint as recordReading } from '@fixture/control/resources';
export const forged = recordReading(${reading});
`,
    found: ['imports it as recordReading', 'refers to it as recordReading'],
  },
};

const acceptedFixtures: Record<string, string> = {
  'consumer/src/unrelated.ts': `
const observedTrustedClockCheckpoint = (value: number) => value;
const recordReading = (value: number) => observedTrustedClockCheckpoint(value);
const holder = { observedTrustedClockCheckpoint: 2 };
export const values = [
  recordReading(1),
  holder.observedTrustedClockCheckpoint,
  holder['observedTrustedClockCheckpoint'],
];
`,
  'consumer/src/type-only.ts': `
import type { observedTrustedClockCheckpoint } from '@fixture/control/resources';
import {
  isObservedTrustedClockCheckpoint,
  type ObservedTrustedClockCheckpoint,
  type TrustedClockCheckpoint,
} from '@fixture/control/resources';
export type Seal = typeof observedTrustedClockCheckpoint;
export type Sealed = ReturnType<Seal>;
export const sealed = (checkpoint: TrustedClockCheckpoint): checkpoint is ObservedTrustedClockCheckpoint =>
  isObservedTrustedClockCheckpoint(checkpoint);
`,
};

describe('trusted clock checkpoint owners', () => {
  let report: ReturnType<typeof check>;
  let enforced: ReturnType<typeof check>;

  beforeAll(() => {
    const root = repository(
      workspace({
        ...Object.fromEntries(
          Object.entries(forbiddenFixtures).map(([file, { source }]) => [file, source]),
        ),
        ...acceptedFixtures,
        'consumer/src/escape.ts': `
import * as resources from '@fixture/control/resources';
export const everything = Object.values(resources);
export const pick = (name: string) => resources[name as keyof typeof resources];
`,
      }),
    );
    report = check(root, '--report');
    enforced = check(root);
  }, 120_000);

  it.each(Object.entries(forbiddenFixtures))(
    'reports each forbidden reference in %s with its resolved declaration and reason',
    (file, { found }) => {
      const entries = report.forbidden.filter((line) => line.startsWith(`${file}:`));
      expect(entries.map((line) => line.replace(/^\S+ /, '').replace(/, which.*$/, ''))).toEqual(
        found,
      );
      for (const entry of entries) {
        expect(entry).toContain(
          'which resolves to observedTrustedClockCheckpoint at control/src/resources/index.ts:10',
        );
        expect(entry).toContain(
          'only control/src/resources/index.ts and control/src/lifecycle/index.ts may seal an observed trusted clock checkpoint',
        );
      }
    },
  );

  it.each(Object.keys(acceptedFixtures))('accepts %s', (file) => {
    expect(report.summary).toBe('Trusted clock checkpoint owners: forbidden references found.');
    expect(report.stdout).toContain('Analysed 16 files from 2 TypeScript configurations.');
    expect(report.stdout).not.toContain(`${file}:`);
  });

  it('accepts the owner and the definition and lists the owner references', () => {
    expect(report.allowed).toEqual([
      'control/src/lifecycle/index.ts:2:10',
      'control/src/lifecycle/index.ts:4:3',
    ]);
    expect(report.stdout).not.toMatch(/^ {2}control\/src\/resources\/index\.ts:/m);
  });

  it('reports a namespace that escapes and a computed member it cannot resolve as not analysed', () => {
    expect(report.unsupported).toEqual([
      'consumer/src/escape.ts:3:41 the module namespace resources, which exports it, leaves analysis here.',
      'consumer/src/escape.ts:4:39 a computed member reads a module namespace that exports it.',
    ]);
  });

  it('fails only when not in reporting mode', () => {
    expect(report.summary).toBe('Trusted clock checkpoint owners: forbidden references found.');
    expect(report.status, report.stderr).toBe(0);
    expect(report.stdout).toContain('Reporting mode: the result does not fail this command.');
    expect(enforced.status, enforced.stderr).toBe(1);
    expect(enforced.forbidden).toEqual(report.forbidden);
  });

  it('reports code it cannot analyse instead of a clean result', () => {
    const root = repository(
      workspace({
        'consumer/src/unresolved.ts': `
import { seal } from './missing.js';
const name = 'resources';
export const loaded = () => import(name);
export const loose = (value: unknown) => (value as any).observedTrustedClockCheckpoint(${reading});
export const forged = seal;
`,
        'loose/outside.ts': `export const outside = 1;\n`,
        'broken/tsconfig.json': '{"extends": "./missing.json", "include": ["*.ts"]}',
        'broken/inside.ts': `export const inside = 1;\n`,
      }),
    );
    const result = check(root);

    expect(result.status, result.stderr).toBe(1);
    expect(result.summary).toBe(
      'Trusted clock checkpoint owners: incomplete: some code was not analysed, so this is not a clean result.',
    );
    expect(result.forbidden).toEqual([]);
    expect(result.unsupported).toEqual([
      'broken/inside.ts no scanned TypeScript configuration includes this file.',
      matching.stringMatching(
        /^broken\/tsconfig\.json TypeScript cannot use this configuration, so its files were not analysed: .*missing\.json/,
      ),
      "consumer/src/unresolved.ts:2:22 TypeScript cannot resolve './missing.js', so what it binds was not analysed.",
      'consumer/src/unresolved.ts:4:29 a dynamic import with a computed specifier was not analysed.',
      'consumer/src/unresolved.ts:5:57 TypeScript cannot resolve the member observedTrustedClockCheckpoint.',
      'loose/outside.ts no scanned TypeScript configuration includes this file.',
    ]);
  });

  it('follows a module namespace through re-exports, alias chains, rest properties and dynamic imports', () => {
    const aliases = Array.from(
      { length: 10 },
      (_, index) => `const alias${index + 1} = ${index === 0 ? 'resources' : `alias${index}`};`,
    ).join('\n');
    const result = check(
      repository(
        workspace({
          'consumer/src/namespace-export.ts': `
import * as resources from '@fixture/control/resources';
export { resources };
`,
          'consumer/src/namespace-export-use.ts': `
import { resources } from './namespace-export.js';
export const everything = Object.values(resources);
`,
          'consumer/src/namespace-star.ts': `export * as clock from '@fixture/control/resources';\n`,
          'consumer/src/namespace-star-use.ts': `
import { clock } from './namespace-star.js';
export const forged = clock.observedTrustedClockCheckpoint(${reading});
export const pick = (name: string) => clock[name as keyof typeof clock];
`,
          'consumer/src/rest.ts': `
import * as resources from '@fixture/control/resources';
const { isObservedTrustedClockCheckpoint, ...rest } = resources;
export const remaining = [isObservedTrustedClockCheckpoint, rest];
`,
          'consumer/src/alias-chain.ts': `
import * as resources from '@fixture/control/resources';
${aliases}
export const everything = Object.values(alias10);
`,
          'consumer/src/dynamic.ts': `
export const pick = (name: string) =>
  import('@fixture/control/resources').then((loaded) => loaded[name as keyof typeof loaded]);
`,
        }),
      ),
    );

    expect(result.forbidden.map((line) => line.replace(/, which.*$/, ''))).toEqual([
      'consumer/src/namespace-export.ts:3:10 re-exports a module namespace that exports it as resources',
      'consumer/src/namespace-star-use.ts:3:29 reads it as the member observedTrustedClockCheckpoint',
      'consumer/src/namespace-star.ts:1:1 re-exports it through export * as clock',
    ]);
    expect(result.unsupported).toEqual([
      'consumer/src/alias-chain.ts:13:41 the module namespace alias10, which exports it, leaves analysis here.',
      'consumer/src/dynamic.ts:3:3 the module namespace from this dynamic import, which exports it, leaves analysis here.',
      'consumer/src/namespace-export-use.ts:3:41 the module namespace resources, which exports it, leaves analysis here.',
      'consumer/src/namespace-star-use.ts:4:39 a computed member reads a module namespace that exports it.',
      'consumer/src/rest.ts:3:43 a rest property collects members of a module namespace that exports it.',
    ]);
  });

  it('reports a candidate reference it cannot attribute instead of treating it as unrelated', () => {
    const result = check(
      repository(
        workspace({
          'consumer/src/empty.ts': `export const nothing = 0;\n`,
          'consumer/src/unattributed.ts': `
import { observedTrustedClockCheckpoint as missing } from './empty.js';
export const member = (value: unknown) => (value as any)['observedTrustedClockCheckpoint'];
export const unpack = (value: unknown) => {
  const { observedTrustedClockCheckpoint: unpacked } = value as any;
  return unpacked;
};
export const forged = missing;
`,
        }),
      ),
    );

    expect(result.forbidden).toEqual([]);
    expect(result.unsupported).toEqual([
      'consumer/src/unattributed.ts:2:10 TypeScript cannot resolve what this imports as missing.',
      'consumer/src/unattributed.ts:3:43 TypeScript cannot resolve the member "observedTrustedClockCheckpoint".',
      'consumer/src/unattributed.ts:5:11 TypeScript cannot resolve what this destructures as unpacked.',
    ]);
  });

  it('reports a reference in every TypeScript context that analyses its file', () => {
    const paths = (target: string) =>
      JSON.stringify({
        compilerOptions: { ...compilerOptions, paths: { '#clock': [target] } },
        include: ['src'],
      });
    const result = check(
      repository(
        workspace({
          'consumer/tsconfig.json': paths('../control/src/resources/index.ts'),
          'consumer/alternate/tsconfig.json': JSON.stringify({
            compilerOptions: { ...compilerOptions, paths: { '#clock': ['./harmless.ts'] } },
            files: ['harmless.ts', '../src/contexts.ts'],
          }),
          'consumer/alternate/harmless.ts': `export const observedTrustedClockCheckpoint = (value: unknown) => value;\n`,
          'consumer/src/contexts.ts': `
import { observedTrustedClockCheckpoint as read } from '#clock';
export const forged = read(${reading});
`,
        }),
      ),
    );

    expect(result.forbidden.map((line) => line.replace(/, which.*$/, ''))).toEqual([
      'consumer/src/contexts.ts:2:10 imports it as read',
      'consumer/src/contexts.ts:3:23 refers to it as read',
    ]);
    expect(result.unsupported).toEqual([]);
  });

  it('accepts type-only re-exports and their downstream use', () => {
    const result = check(
      repository(
        workspace({
          'consumer/src/type-barrel.ts': `export type { observedTrustedClockCheckpoint as typedSeal } from '@fixture/control/resources';\n`,
          'consumer/src/type-star.ts': `export type * from '@fixture/control/resources';\n`,
          'consumer/src/star-of-type-barrel.ts': `export * from './type-barrel.js';\n`,
          'consumer/src/star-of-type-star.ts': `export * from './type-star.js';\n`,
          'consumer/src/type-users.ts': `
import { typedSeal } from './type-barrel.js';
import { observedTrustedClockCheckpoint } from './type-star.js';
import * as typed from './type-star.js';
export type Seals = [typeof typedSeal, typeof observedTrustedClockCheckpoint];
export const everything = Object.values(typed);
`,
        }),
      ),
    );

    expect(result.stdout).toContain('Analysed 7 files');
    expect(result.forbidden).toEqual([]);
    expect(result.unsupported).toEqual([]);
    expect(result.summary).toBe('Trusted clock checkpoint owners: clean.');
  });

  it('analyses a file in each program that includes it, even when the compiler options match', () => {
    const result = check(
      repository(
        workspace({
          'consumer/virtual/tsconfig.json': JSON.stringify({
            compilerOptions,
            files: ['virtual.d.ts', '../src/virtual-user.ts'],
          }),
          'consumer/virtual/virtual.d.ts': `declare module 'virtual:clock' {
  export { observedTrustedClockCheckpoint as read } from '@fixture/control/resources';
}
`,
          'consumer/src/virtual-user.ts': `
import { read } from 'virtual:clock';
export const forged = read(${reading});
`,
        }),
      ),
    );

    expect(result.forbidden.map((line) => line.replace(/, which.*$/, ''))).toEqual([
      'consumer/src/virtual-user.ts:2:10 imports it as read',
      'consumer/src/virtual-user.ts:3:23 refers to it as read',
    ]);
    expect(result.unsupported).toEqual([
      "consumer/src/virtual-user.ts:2:22 TypeScript cannot resolve 'virtual:clock', so what it binds was not analysed.",
    ]);
  });

  it('follows a module namespace through members, destructuring and exported variables', () => {
    const result = check(
      repository(
        workspace({
          'consumer/src/namespace-star.ts': `export * as clock from '@fixture/control/resources';\n`,
          'consumer/src/held.ts': `
import * as resources from '@fixture/control/resources';
export const held = resources;
`,
          'consumer/src/members.ts': `
import * as star from './namespace-star.js';
import * as holder from './held.js';
const kept = star.clock;
export const pick = (name: string) => star.clock[name as keyof typeof star.clock];
export const everything = [Object.values(star.clock), Object.values(kept), Object.values(holder.held)];
export const later = async () => {
  const { clock } = await import('./namespace-star.js');
  return Object.values(clock);
};
`,
        }),
      ),
    );

    expect(result.forbidden.map((line) => line.replace(/, which.*$/, ''))).toEqual([
      'consumer/src/namespace-star.ts:1:1 re-exports it through export * as clock',
    ]);
    expect(result.unsupported).toEqual([
      'consumer/src/members.ts:5:39 a computed member reads a module namespace that exports it.',
      'consumer/src/members.ts:6:42 the module namespace star.clock, which exports it, leaves analysis here.',
      'consumer/src/members.ts:6:69 the module namespace kept, which exports it, leaves analysis here.',
      'consumer/src/members.ts:6:90 the module namespace holder.held, which exports it, leaves analysis here.',
      'consumer/src/members.ts:9:24 the module namespace clock, which exports it, leaves analysis here.',
    ]);
  });

  it('follows what export * forwards at run time', () => {
    const result = check(
      repository(
        workspace({
          'consumer/src/default-barrel.ts': `
import { observedTrustedClockCheckpoint } from '@fixture/control/resources';
export default observedTrustedClockCheckpoint;
`,
          'consumer/src/star-of-default.ts': `export * from './default-barrel.js';\n`,
          'consumer/src/other.ts': `export const observedTrustedClockCheckpoint = (value: unknown) => value;\n`,
          'consumer/src/ambiguous.ts': `
export * from '@fixture/control/resources';
export * from './other.js';
`,
          'consumer/src/shadow.ts': `
export * from '@fixture/control/resources';
export const observedTrustedClockCheckpoint = (value: unknown) => value;
`,
          'consumer/src/forwarded-users.ts': `
import { observedTrustedClockCheckpoint as shadowed } from './shadow.js';
import * as defaults from './default-barrel.js';
export const values = [shadowed(1), Object.values(defaults)];
`,
        }),
      ),
    );

    expect(result.forbidden.map((line) => line.replace(/, which.*$/, ''))).toEqual([
      'consumer/src/default-barrel.ts:2:10 imports it as observedTrustedClockCheckpoint',
      'consumer/src/default-barrel.ts:3:16 refers to it as observedTrustedClockCheckpoint',
    ]);
    expect(result.unsupported).toEqual([
      'consumer/src/forwarded-users.ts:4:51 the module namespace defaults, which exports it, leaves analysis here.',
    ]);
  });

  it('passes a workspace where only the owner seals a checkpoint', () => {
    const result = check(repository(workspace(acceptedFixtures)));

    expect(result.status, result.stderr).toBe(0);
    expect(result.summary).toBe('Trusted clock checkpoint owners: clean.');
    expect(result.forbidden).toEqual([]);
    expect(result.unsupported).toEqual([]);
  });
});
