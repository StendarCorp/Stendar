import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';
import { compileTypeScript } from '../scripts/compile-typescript.ts';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('compileTypeScript', () => {
  it('reports a compile with type errors as failed with the exit status tsc defines for it', () => {
    const project = mkdtempSync(join(tmpdir(), 'stendar-compile-'));
    directories.push(project);
    writeFileSync(join(project, 'tsconfig.json'), JSON.stringify({ files: ['value.ts'] }));
    writeFileSync(join(project, 'value.ts'), "export const value: number = 'text';\n");
    const status = ts.ExitStatus.DiagnosticsPresent_OutputsGenerated;

    expect(compileTypeScript({ projectDirectory: project, outDirectory: 'out' })).toEqual({
      kind: 'failed',
      exitCode: status,
      reason: `tsc exited with status ${String(status)}`,
    });
  });

  it('compiles a project with an empty PATH, so the build never needs the node_modules/.bin shim that spawn cannot run on Windows', () => {
    const project = mkdtempSync(join(tmpdir(), 'stendar-compile-'));
    directories.push(project);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(
      join(project, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: { module: 'nodenext', target: 'es2022', strict: true },
        files: ['value.ts'],
      }),
    );
    writeFileSync(join(project, 'value.ts'), 'export const value: number = 1;\n');
    const compiled = compileTypeScript({
      projectDirectory: project,
      outDirectory: 'out',
      environment: { PATH: '' },
    });

    expect(compiled).toEqual({ kind: 'compiled' });
    expect(readFileSync(join(project, 'out', 'value.js'), 'utf8')).toContain(
      'export const value = 1;',
    );
  });
});
