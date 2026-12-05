import { defineConfig } from 'vitest/config';
import { isolatedHomeSetup } from '../../tests/isolated-home.ts';

export default defineConfig({
  test: {
    globalSetup: [isolatedHomeSetup],
    globals: true,
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
  },
});
