import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { matching } from '../../../tests/matchers.js';
import {
  mutatePattern,
  mutationSlices,
  nodesAcrossBoundary,
  reloadsModules,
  sliceSetting,
} from './slices.ts';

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

describe('the test files a mutation slice leaves out because they run the TypeScript compiler', () => {
  it('are every CLI test that compiles a fixture, because Stryker turns type checks off in the files it copies', async () => {
    vi.stubEnv(sliceSetting, 'cli-request-terms');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });

    const { default: config } = await import('./vitest.config.ts');

    expect(config.test?.exclude).toEqual(
      matching.arrayContaining([
        'interfaces/cli/tests/exchange-plan-type-contract.test.ts',
        'interfaces/cli/tests/outcome-unknown-type-contract.test.ts',
        'interfaces/cli/tests/settled-refusal-type-contract.test.ts',
      ]),
    );
  });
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
