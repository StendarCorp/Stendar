import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';
import { ownedForks } from '../../tests/test-limits/owned-forks.ts';

export default defineConfig({
  test: {
    pool: ownedForks(),
    globalSetup: [fileURLToPath(new URL('../../tests/isolated-home.ts', import.meta.url))],
    globals: false,
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts'],
  },
});
