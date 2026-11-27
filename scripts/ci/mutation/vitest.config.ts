import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Schema } from 'effect';
import { configDefaults, defineConfig } from 'vitest/config';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const controlManifestSchema = Schema.Struct({
  exports: Schema.Record(Schema.String, Schema.Struct({ import: Schema.String })),
});
const controlManifest = Schema.decodeUnknownSync(controlManifestSchema)(
  JSON.parse(readFileSync(`${root}control/package.json`, 'utf8')),
);

const controlSource = (target: { readonly import: string }): string =>
  `${root}control/${target.import.replace(/^\.\/dist\//u, 'src/').replace(/\.js$/u, '.ts')}`;

export default defineConfig({
  root,
  resolve: {
    alias: Object.entries(controlManifest.exports).map(([subpath, target]) => ({
      find: new RegExp(`^@stendar/control${subpath.slice(1)}$`, 'u'),
      replacement: controlSource(target),
    })),
  },
  test: {
    globals: false,
    environment: 'node',
    testTimeout: 30000,
    hookTimeout: 30000,
    include: [
      'control/tests/authority-policy-evaluator.test.ts',
      'control/tests/authority-capability-controls.test.ts',
      'control/tests/authority-policy-properties.test.ts',
      'control/tests/authority-reservation-properties.test.ts',
      'apps/local-runtime/tests/redesign/authority-reservations.test.ts',
      'apps/local-runtime/tests/redesign/authority-capability-controls.test.ts',
      'apps/local-runtime/tests/redesign/authority-financial-operations.test.ts',
      'apps/local-runtime/tests/redesign/authority-standing-authorizations.test.ts',
      'apps/local-runtime/tests/redesign/control-change-capability-controls.test.ts',
      'apps/local-runtime/tests/redesign/coordination-*.test.ts',
    ],
    exclude: [...configDefaults.exclude, '**/*.e2e.test.ts'],
  },
});
