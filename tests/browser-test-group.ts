import { fileURLToPath } from 'node:url';
import { configDefaults, type TestProjectInlineConfiguration } from 'vitest/config';

type ProjectTest = NonNullable<TestProjectInlineConfiguration['test']>;

export const browserTestGroupOrder = 1;

export const browserWarmUpSetup = fileURLToPath(new URL('browser-warm-up.ts', import.meta.url));

export const projectsWithBrowserTestsApart = (
  name: string,
  test: ProjectTest,
  browserTests: readonly string[],
): TestProjectInlineConfiguration[] => [
  {
    test: {
      ...test,
      name,
      exclude: [...(test.exclude ?? configDefaults.exclude), ...browserTests],
    },
  },
  {
    test: {
      ...test,
      name: `${name}-browser`,
      include: [...browserTests],
      globalSetup: [...[test.globalSetup ?? []].flat(), browserWarmUpSetup],
      sequence: { ...test.sequence, groupOrder: browserTestGroupOrder },
    },
  },
];
