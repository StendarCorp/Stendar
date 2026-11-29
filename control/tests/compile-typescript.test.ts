import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compileTypeScript } from '../scripts/compile-typescript.ts';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('compileTypeScript', () => {
  it('compiles a project when no command on the PATH can run tsc, as on Windows where node_modules/.bin holds only shims that spawn cannot run', () => {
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
    const path = process.env.PATH;
    process.env.PATH = '';
    let compiled: ReturnType<typeof compileTypeScript>;
    try {
      compiled = compileTypeScript(project, 'out');
    } finally {
      process.env.PATH = path;
    }

    expect(compiled.error).toBeUndefined();
    expect(compiled.status).toBe(0);
    expect(readFileSync(join(project, 'out', 'value.js'), 'utf8')).toContain(
      'export const value = 1;',
    );
  });
});
