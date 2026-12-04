import { describe, expect, it } from 'vitest';
import { mutationSlices, testsReloadingModules } from './slices.ts';

const sliceNamed = (name: string) => {
  const slice = mutationSlices.get(name);
  if (slice === undefined) throw new Error(`no mutation slice is named ${name}`);
  return slice;
};

describe('the tests a mutation slice leaves out because they reload modules', () => {
  it('names the command tests that re-import the command after vi.resetModules, and no test that only imports it once', () => {
    const reloading = testsReloadingModules(sliceNamed('cli-consent-views'));

    expect(reloading).toContain('interfaces/cli/tests/curated-signal.test.ts');
    expect(reloading).toContain('interfaces/cli/tests/stopped-change-advice.test.ts');
    expect(reloading).not.toContain('interfaces/cli/tests/proposal-terms.test.ts');
  });

  it('leaves out no listener test, because none of them reloads a module', () => {
    expect(testsReloadingModules(sliceNamed('listener'))).toEqual([]);
  });
});
