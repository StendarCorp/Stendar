import { fileURLToPath } from 'node:url';
import { configDefaults, type TestProjectInlineConfiguration } from 'vitest/config';

type ProjectTest = Omit<NonNullable<TestProjectInlineConfiguration['test']>, 'exclude'>;

const browserTestGroupOrder = 1;

const browserWarmUpSetup = fileURLToPath(new URL('browser-warm-up.ts', import.meta.url));

export const projectsWithBrowserTestsApart = (
  name: string,
  test: ProjectTest,
  browserTests: readonly string[],
): TestProjectInlineConfiguration[] => [
  {
    test: {
      ...test,
      name,
      include: [
        ...(test.include ?? configDefaults.include),
        ...browserTests.map((file) => `!${file}`),
      ],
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
