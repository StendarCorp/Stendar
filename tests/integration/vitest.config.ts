import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { projectsWithBrowserTestsApart } from '../browser-test-group.js';
import { IntegrationSequencer } from './shard-sequencer.js';

const isolatedHomeSetup = fileURLToPath(new URL('../isolated-home.ts', import.meta.url));

const pinnedToolsSetup = fileURLToPath(new URL('../pinned-tools.ts', import.meta.url));

const pinnedToolTests = [
  'scripts/security/forbidden-paths.test.ts',
  'scripts/security/gitleaks-coverage.test.ts',
  'scripts/security/gitleaks-pre-commit.test.ts',
  'scripts/security/scanner-fixtures.test.ts',
  'tests/integration/formal-models.test.ts',
];

const test = {
  environment: 'node',
  testTimeout: 30000,
  hookTimeout: 30000,
  clearMocks: true,
  restoreMocks: true,
  env: {
    RUN_INTEGRATION: 'true',
  },
} as const;

export default defineConfig({
  test: {
    sequence: { sequencer: IntegrationSequencer },
    projects: [
      ...projectsWithBrowserTestsApart(
        'integration',
        {
          ...test,
          globalSetup: [isolatedHomeSetup],
          include: [
            'tests/integration/**/*.test.ts',
            'scripts/ci/**/*.test.ts',
            'scripts/security/**/*.test.ts',
            'scripts/open-source/**/*.test.ts',
            'scripts/skills/**/*.test.ts',
            ...pinnedToolTests.map((file) => `!${file}`),
          ],
        },
        ['tests/integration/browser-warm-up.test.ts', 'tests/integration/chrome-page.test.ts'],
      ),
      {
        test: {
          ...test,
          name: 'integration-pinned-tools',
          globalSetup: [isolatedHomeSetup, pinnedToolsSetup],
          include: pinnedToolTests,
        },
      },
    ],
  },
});
