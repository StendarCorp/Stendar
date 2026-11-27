import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const entrypoint = path.join(
  repositoryRoot,
  'apps/local-runtime/src/composition/executable-entry.ts',
);
const isolatedComposition = path.relative(
  repositoryRoot,
  path.join(repositoryRoot, 'apps/local-runtime/tests/fixtures/redesign/isolated-composition.ts'),
);

describe('isolated redesign composition reachability', () => {
  it('keeps the isolated composition outside the executable entrypoint resolved graph', async () => {
    const result = await build({
      absWorkingDir: repositoryRoot,
      entryPoints: [entrypoint],
      bundle: true,
      packages: 'external',
      platform: 'node',
      format: 'esm',
      write: false,
      metafile: true,
    });

    expect(Object.keys(result.metafile.inputs)).not.toContain(isolatedComposition);
  });
});
