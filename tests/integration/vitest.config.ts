import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { projectsWithBrowserTestsApart } from '../browser-test-group.js';
import { IntegrationSequencer } from './shard-sequencer.js';
import { ownedForks } from '../test-limits/owned-forks.ts';

export default defineConfig({
  test: {
    sequence: { sequencer: IntegrationSequencer },
    projects: projectsWithBrowserTestsApart(
      'integration',
      {
        pool: ownedForks(),
        globalSetup: [fileURLToPath(new URL('../isolated-home.ts', import.meta.url))],
        environment: 'node',
        include: [
          'tests/integration/**/*.test.ts',
          'scripts/ci/**/*.test.ts',
          'scripts/security/**/*.test.ts',
          'scripts/open-source/**/*.test.ts',
          'scripts/skills/**/*.test.ts',
        ],
        testTimeout: 30000,
        hookTimeout: 30000,
        clearMocks: true,
        restoreMocks: true,
        env: {
          RUN_INTEGRATION: 'true',
        },
      },
      ['tests/integration/browser-warm-up.test.ts', 'tests/integration/chrome-page.test.ts'],
    ),
  },
});
