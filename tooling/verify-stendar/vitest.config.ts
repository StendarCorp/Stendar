import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { ownedForks } from '../../tests/test-limits/owned-forks.ts';

export default defineConfig({
  test: {
    pool: ownedForks(),
    globalSetup: [fileURLToPath(new URL('../../tests/isolated-home.ts', import.meta.url))],
    environment: 'node',
    globals: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    include: ['tests/**/*.test.ts'],
  },
});
