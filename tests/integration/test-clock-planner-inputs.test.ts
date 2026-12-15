import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { repositoryImports } from '../../scripts/ci/money-path.ts';

const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url));

const plannerInputs = (): ReadonlySet<string> => {
  const importsOf = repositoryImports(repositoryRoot);
  const found = new Set(['scripts/ci/review-plan.ts']);
  for (const file of found) {
    for (const dependency of importsOf(file, true).files) found.add(dependency);
  }
  return found;
};

const inputs = plannerInputs();

describe('the test clock and the protected change planner', () => {
  it('gives the planner only the option that carries the clock, so the code that patches Node at run time is no planner input', () => {
    expect(inputs.has('tests/isolated-home.ts')).toBe(true);
    expect([...inputs].filter((file) => file.startsWith('tests/test-clock'))).toEqual([
      'tests/test-clock-option.ts',
    ]);
  });
});
