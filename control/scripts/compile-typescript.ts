import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { createRequire } from 'node:module';

const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');

export function compileTypeScript(
  projectDirectory: string,
  outDirectory: string,
): SpawnSyncReturns<Buffer> {
  return spawnSync(process.execPath, [compiler, '--outDir', outDirectory], {
    cwd: projectDirectory,
    stdio: 'inherit',
  });
}
