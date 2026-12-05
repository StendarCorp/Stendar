import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { mutatePattern, reloadsModules } from './slices.ts';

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

describe('the line range a mutation slice takes from a split file', () => {
  const path = 'interfaces/cli/src/integration/secret-input.ts';
  const lineStarting = (text: string): number =>
    readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8')
      .split('\n')
      .findIndex((line) => line.startsWith(text)) + 1;

  it('splits a top-level declaration just before a variable declared inside it when the boundary names it as outer.inner', () => {
    const outer = lineStarting('export const readOwnedChunk = ');
    const inner = lineStarting('    const take = () => {');

    expect(mutatePattern({ path, from: 'readOwnedChunk', before: 'readOwnedChunk.take' })).toBe(
      `${path}:${String(outer)}-${String(inner - 1)}`,
    );
    expect(
      mutatePattern({ path, from: 'readOwnedChunk.take', before: 'EchoLayout' }).startsWith(
        `${path}:${String(inner)}-`,
      ),
    ).toBe(true);
  });

  it('refuses a boundary that names no variable declared inside the declaration', () => {
    expect(() =>
      mutatePattern({ path, from: 'readOwnedChunk', before: 'readOwnedChunk.missing' }),
    ).toThrow('has no declaration named readOwnedChunk.missing');
  });
});
