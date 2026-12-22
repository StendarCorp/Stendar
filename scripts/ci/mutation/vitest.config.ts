import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import { configDefaults, defineConfig } from 'vitest/config';
import {
  selectedMutationSlice,
  testsReloadingModules,
  testsRunningTypeScriptCompiler,
} from './slices.ts';
import { ownedForks } from '../../../tests/test-limits/owned-forks.ts';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const manifestSchema = Schema.Struct({
  name: Schema.String,
  exports: Schema.Record(Schema.String, Schema.Struct({ import: Schema.String })),
});

const sourceAliases = (packageDirectory: string) => {
  const manifest = Schema.decodeUnknownSync(manifestSchema)(
    JSON.parse(readFileSync(`${root}${packageDirectory}/package.json`, 'utf8')),
  );
  return Object.entries(manifest.exports).map(([subpath, target]) => ({
    find: new RegExp(`^${manifest.name}${subpath.slice(1)}$`, 'u'),
    replacement: `${root}${packageDirectory}/${target.import.replace(/^\.\/dist\//u, 'src/').replace(/\.js$/u, '.ts')}`,
  }));
};

const { slice } = selectedMutationSlice();

export default defineConfig({
  root,
  resolve: { alias: slice.sourcePackages.flatMap(sourceAliases) },
  test: {
    pool: ownedForks(),
    globalSetup: [fileURLToPath(new URL('../../../tests/isolated-home.ts', import.meta.url))],
    globals: false,
    environment: 'node',
    env: { TZ: 'UTC' },
    testTimeout: 30000,
    hookTimeout: 30000,
    include: [...slice.tests],
    setupFiles: ['scripts/ci/mutation/child-processes.ts'],
    exclude: [
      ...configDefaults.exclude,
      '**/*.e2e.test.ts',
      ...slice.testsInstrumentationBreaks,
      ...testsReloadingModules(slice),
      ...testsRunningTypeScriptCompiler(slice),
    ],
  },
});
