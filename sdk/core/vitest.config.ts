import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { ownedForks } from '../../tests/test-limits/owned-forks.ts';

export default defineConfig({
  test: {
    pool: ownedForks(),
    globalSetup: [fileURLToPath(new URL('../../tests/isolated-home.ts', import.meta.url))],
    globals: true,
    include: ['tests/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: ['dist/**', 'node_modules/**'],
  },
});
