import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { projectsWithBrowserTestsApart } from '../../tests/browser-test-group.js';
import { ownedForks } from '../../tests/test-limits/owned-forks.ts';

export default defineConfig({
  test: {
    projects: projectsWithBrowserTestsApart(
      'relay-channel',
      {
        pool: ownedForks(),
        globalSetup: [fileURLToPath(new URL('../../tests/isolated-home.ts', import.meta.url))],
        globals: false,
        environment: 'node',
        testTimeout: 30_000,
        hookTimeout: 30_000,
      },
      ['tests/browser.test.ts'],
    ),
  },
});
