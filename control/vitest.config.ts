import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globalSetup: [fileURLToPath(new URL('../tests/isolated-home.ts', import.meta.url))],
    globals: false,
    environment: 'node',
    env: { TZ: 'UTC' },
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
