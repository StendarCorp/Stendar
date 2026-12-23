import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { projectsWithBrowserTestsApart } from '../browser-test-group.js';
import { nameRunningFiles } from '../running-files.js';
import { IntegrationSequencer } from './shard-sequencer.js';

const shared = (file: string): string => fileURLToPath(new URL(`../${file}`, import.meta.url));

export default defineConfig({
  test: {
    sequence: { sequencer: IntegrationSequencer },
    projects: projectsWithBrowserTestsApart(
      'integration',
      {
        globalSetup: [shared('isolated-home.ts'), shared('root-run.ts')],
        setupFiles: [shared('test-timeouts.ts')],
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
    ).map((project) => ({ ...project, plugins: [nameRunningFiles] })),
  },
});
