import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import { describe, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { matching } from '../../../tests/matchers.js';
import {
  mutatePattern,
  mutationSlices,
  nodesAcrossBoundary,
  reloadsModules,
  sliceSetting,
  testsRunningTypeScriptCompiler,
} from './slices.ts';

const fileListSchema = Schema.fromJsonString(Schema.Array(Schema.Struct({ file: Schema.String })));

describe('the test files a mutation slice leaves out because they reload modules', () => {
  it('counts a test file that calls vi.resetModules', () => {
    expect(
      reloadsModules(
        "beforeEach(() => {\n  vi.resetModules();\n});\nconst { run } = await import('../src/run.js');",
      ),
    ).toBe(true);
  });

  it('does not count a test file that imports its subject once, or names vi.resetModules without calling it', () => {
    expect(reloadsModules("import { run } from '../src/run.js';")).toBe(false);
    expect(reloadsModules("const advice = 'avoid vi.resetModules in a slice';")).toBe(false);
  });
});

describe('the test files Vitest finds for a mutation slice', () => {
  it('keeps a kernel test that also compiles a TypeScript fixture', () => {
    const kernel = mutationSlices.get('kernel');
    if (kernel === undefined) throw new Error('missing kernel mutation slice');
    expect(
      testsRunningTypeScriptCompiler({
        ...kernel,
        tests: ['control/tests/dispatcher-interface.test.ts'],
      }),
    ).toEqual([]);
  });

  const root = fileURLToPath(new URL('../../../', import.meta.url));

  const foundFiles = (slice: string): readonly string[] => {
    const listed = spawnSync(
      process.execPath,
      [
        join(root, 'node_modules/vitest/vitest.mjs'),
        'list',
        '--filesOnly',
        '--json',
        '--config',
        'scripts/ci/mutation/vitest.config.ts',
      ],
      {
        cwd: root,
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH, [sliceSetting]: slice },
        encoding: 'utf8',
      },
    );
    expect(listed.status, listed.stderr).toBe(0);
    return Schema.decodeUnknownSync(fileListSchema)(listed.stdout).map(({ file }) =>
      relative(root, file),
    );
  };

  const excludedCliTests = [
    'interfaces/cli/tests/acceptance-proof.test.ts',
    'interfaces/cli/tests/consent-prompt-guard.test.ts',
    'interfaces/cli/tests/curated-signal.test.ts',
    'interfaces/cli/tests/exchange-plan-type-contract.test.ts',
    'interfaces/cli/tests/held-process-lock.test.ts',
    'interfaces/cli/tests/mcp-client-host.test.ts',
    'interfaces/cli/tests/outcome-unknown-type-contract.test.ts',
    'interfaces/cli/tests/proposal-approval-proof.test.ts',
    'interfaces/cli/tests/real-terminal-proofs.test.ts',
    'interfaces/cli/tests/settled-refusal-type-contract.test.ts',
    'interfaces/cli/tests/stopped-change-advice.test.ts',
    'interfaces/cli/tests/terms-text-types.test.ts',
  ];

  const expectedExclusions = (name: string): readonly string[] => {
    if (name.startsWith('cli-')) return excludedCliTests;
    if (name === 'exchange-evidence')
      return ['features/exchange/tests/contract-entrypoints.test.ts'];
    return [];
  };

  const candidatesFor = (name: string): string[] => {
    if (name.startsWith('cli-')) return globSync('interfaces/cli/tests/*.test.ts', { cwd: root });
    if (name === 'exchange-evidence')
      return globSync('features/exchange/tests/*.test.ts', { cwd: root });
    if (name === 'listener')
      return globSync('apps/local-runtime/tests/redesign/client-protocol-listener*.test.ts', {
        cwd: root,
      });
    if (name !== 'kernel') throw new Error(`No independent test inventory for ${name}`);
    return [
      'control/tests/authority-policy-evaluator.test.ts',
      'control/tests/authority-capability-controls.test.ts',
      'control/tests/authority-policy-properties.test.ts',
      'control/tests/authority-reservation-properties.test.ts',
      'control/tests/authority-reservations.test.ts',
      'control/tests/authority-capability-control-operations.test.ts',
      'control/tests/authority-financial-operation-programs.test.ts',
      'apps/local-runtime/tests/redesign/authority-standing-authorizations.test.ts',
      'apps/local-runtime/tests/redesign/control-change-capability-controls.test.ts',
      ...globSync(
        [
          'control/tests/coordination-*.test.ts',
          'apps/local-runtime/tests/redesign/coordination-*.test.ts',
        ],
        { cwd: root },
      ),
    ];
  };

  it.each([...mutationSlices.keys()])(
    'leaves out exactly the incompatible tests for %s',
    (name) => {
      const found = new Set(foundFiles(name));
      const candidates = new Set(candidatesFor(name));
      expect([...found].filter((file) => !candidates.has(file))).toEqual([]);
      const excluded = [...candidates].filter((file) => !found.has(file));
      expect(excluded.sort()).toEqual(expectedExclusions(name));
    },
    60_000,
  );

  it('keeps the CLI tests that exercise the prompts, read source or print the version', () => {
    const found = foundFiles('cli-request-terms');
    expect(found).toEqual(
      matching.arrayContaining([
        'interfaces/cli/tests/consent-prompt-terminal.test.ts',
        'interfaces/cli/tests/discarded-outcomes.test.ts',
        'interfaces/cli/tests/hidden-flag-text.test.ts',
        'interfaces/cli/tests/proposal-terms.test.ts',
        'interfaces/cli/tests/protected-terminal-prompt.test.ts',
        'interfaces/cli/tests/release-version.test.ts',
        'interfaces/cli/tests/type-ahead-terminal.test.ts',
      ]),
    );
  }, 60_000);
});

describe('the line range a mutation slice takes from a split file', () => {
  const path = 'interfaces/cli/src/integration/secret-input.ts';
  const lineStarting = (text: string, after = 0): number => {
    const index = readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')
      .split('\n')
      .findIndex((line, lineIndex) => lineIndex >= after && line.startsWith(text));
    if (index === -1) throw new Error(`${path} has no line starting with ${text}`);
    return index + 1;
  };

  it('splits a top-level declaration just before a variable declared inside it when the boundary names it as outer.inner', () => {
    const outer = lineStarting('export const readOwnedChunk = ');
    const inner = lineStarting('    const take = () => {');
    const next = lineStarting('export interface EchoLayout');

    expect(mutatePattern({ path, from: 'readOwnedChunk', before: 'readOwnedChunk.take' })).toBe(
      `${path}:${String(outer)}-${String(inner - 1)}`,
    );
    expect(mutatePattern({ path, from: 'readOwnedChunk.take', before: 'EchoLayout' })).toBe(
      `${path}:${String(inner)}-${String(next - 1)}`,
    );
  });

  it.each(['readOwnedChunk.missing', 'readOwnedChunk.take.inner'])(
    'refuses the boundary %s, which names no variable declared directly in a top-level declaration',
    (boundary) => {
      expect(() => mutatePattern({ path, from: 'readOwnedChunk', before: boundary })).toThrow(
        `has no declaration named ${boundary}`,
      );
    },
  );

  it('names each function and block that crosses a nested boundary a slice uses, because Stryker mutates a node only inside one range and no slice holds these', () => {
    const outer = lineStarting('export const readOwnedChunk = ');
    const executor = lineStarting('  new Promise((resolve, reject) => {', outer);
    const nestedBoundaries = [...mutationSlices.values()]
      .flatMap((slice) => slice.mutate)
      .flatMap((target) =>
        typeof target !== 'string' && target.from?.includes('.') === true
          ? [{ path: target.path, boundary: target.from }]
          : [],
      );

    expect(nestedBoundaries.map((boundary) => nodesAcrossBoundary(boundary))).toEqual([
      [
        `${String(outer)} ArrowFunction`,
        `${String(executor)} ArrowFunction`,
        `${String(executor)} Block`,
      ],
    ]);
  });
});

describe('the files a mutation slice names', () => {
  it('match at least one file in the repository for every mutated path and every test pattern', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const unmatched = [...mutationSlices].flatMap(([name, slice]) =>
      [
        ...slice.mutate.map((target) => (typeof target === 'string' ? target : target.path)),
        ...slice.tests,
        ...slice.testsInstrumentationBreaks,
      ]
        .filter((pattern) => globSync(pattern, { cwd: root }).length === 0)
        .map((pattern) => `${name}: ${pattern}`),
    );
    expect(unmatched).toEqual([]);
  });
});
