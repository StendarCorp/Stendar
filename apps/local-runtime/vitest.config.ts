import { configDefaults, defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: false,
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts'],
  },
});
