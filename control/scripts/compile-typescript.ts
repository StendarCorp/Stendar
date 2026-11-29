import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

export interface CompileRequest {
  readonly projectDirectory: string;
  readonly outDirectory: string;
  readonly environment?: NodeJS.ProcessEnv;
}

export type CompileResult =
  | { readonly kind: 'compiled' }
  | { readonly kind: 'failed'; readonly exitCode: number; readonly reason: string };

export function compileTypeScript(request: CompileRequest): CompileResult {
  const compiler = createRequire(import.meta.url).resolve('typescript/bin/tsc');
  const compiled = spawnSync(process.execPath, [compiler, '--outDir', request.outDirectory], {
    cwd: request.projectDirectory,
    ...(request.environment === undefined ? {} : { env: request.environment }),
    stdio: 'inherit',
  });
  if (compiled.status === 0) return { kind: 'compiled' };
  if (compiled.error !== undefined)
    return { kind: 'failed', exitCode: 1, reason: compiled.error.message };
  if (compiled.signal !== null)
    return { kind: 'failed', exitCode: 1, reason: `tsc was stopped by ${compiled.signal}` };
  return {
    kind: 'failed',
    exitCode: compiled.status ?? 1,
    reason: `tsc exited with status ${String(compiled.status)}`,
  };
}
