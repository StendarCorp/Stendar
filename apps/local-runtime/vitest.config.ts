import { configDefaults, defineConfig } from 'vitest/config';
import { isolatedHomeSetup } from '../../tests/isolated-home.ts';

export default defineConfig({
  test: {
    globalSetup: [isolatedHomeSetup],
    globals: false,
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts'],
  },
});
