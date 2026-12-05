import { defineConfig } from 'vitest/config';
import { isolatedHomeSetup } from '../../tests/isolated-home.ts';

export default defineConfig({
  test: {
    globalSetup: [isolatedHomeSetup],
    globals: true,
    env: { TZ: 'UTC' },
    maxConcurrency: 8,
  },
});
