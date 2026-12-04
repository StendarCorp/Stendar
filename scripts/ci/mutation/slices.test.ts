import { describe, expect, it } from 'vitest';
import { reloadsModules } from './slices.ts';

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
