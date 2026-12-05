import { defineConfig } from 'vitest/config';
import { isolatedHomeSetup } from '../../tests/isolated-home.ts';

export default defineConfig({
  test: {
    globalSetup: [isolatedHomeSetup],
    environment: 'node',
    globals: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    include: ['tests/**/*.test.ts'],
  },
});
