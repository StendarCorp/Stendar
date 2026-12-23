import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { build } from 'esbuild';

const packageRoot = join(import.meta.dirname, '..');

const bundled = await build({
  absWorkingDir: packageRoot,
  entryPoints: ['src/approval-card-page/index.ts'],
  tsconfig: 'src/approval-card-page/tsconfig.json',
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'none',
  write: false,
  logLevel: 'warning',
});
const [script] = bundled.outputFiles;
if (script === undefined) throw new Error('esbuild wrote no approval card page script');

mkdirSync(join(packageRoot, 'dist'), { recursive: true });
writeFileSync(
  join(packageRoot, 'dist', 'approval-card-page.json'),
  JSON.stringify({ script: script.text }),
);
