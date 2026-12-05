import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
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
});
