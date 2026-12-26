import { fileURLToPath } from 'node:url';
import { configDefaults, type TestProjectInlineConfiguration } from 'vitest/config';

type ProjectTest = Omit<NonNullable<TestProjectInlineConfiguration['test']>, 'exclude'>;

export const minimumBrowserTestTimeout = 30_000;

const browserTestGroupOrder = 1;

const browserWarmUpSetup = fileURLToPath(new URL('browser-warm-up.ts', import.meta.url));

const testTimeoutsSetup = fileURLToPath(new URL('test-timeouts.ts', import.meta.url));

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
      setupFiles: [...new Set([...[test.setupFiles ?? []].flat(), testTimeoutsSetup])],
      provide: { ...test.provide, shortestTestMilliseconds: minimumBrowserTestTimeout },
      sequence: { ...test.sequence, groupOrder: browserTestGroupOrder },
    },
  },
];
