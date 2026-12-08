import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { reportKnipRun, runUnusedCodeCheck } from './check-unused-code.ts';

const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

const workspace = (
  files: Readonly<Record<string, string>>,
  manifest: Readonly<Record<string, unknown>> = {},
): string => {
  const root = mkdtempSync(join(tmpdir(), 'unused-code-'));
  workspaces.push(root);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'unused-code-fixture', private: true, type: 'module', ...manifest }),
  );
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  return root;
};

describe('unused code check', () => {
  it('passes a workspace whose every export has an importer', () => {
    const result = runUnusedCodeCheck({
      cwd: workspace({
        'index.ts': "import { used } from './helper.ts';\nconsole.log(used);\n",
        'helper.ts': 'export const used = 1;\n',
      }),
    });

    expect(result.status).toBe(0);
  });

  it('fails on an export with no importer and names how to fix and rerun it', () => {
    const result = runUnusedCodeCheck({
      cwd: workspace({
        'index.ts': "import { used } from './helper.ts';\nconsole.log(used);\n",
        'helper.ts': 'export const used = 1;\nexport const forgotten = 2;\n',
      }),
    });

    expect(result.status).toBe(1);
    expect(result.output).toContain('forgotten');
    expect(result.output).toContain('Delete an unused file, export, type or dependency');
    expect(result.output).toContain('pnpm check:unused-code');
  });

  it('fails as unfinished, not as unused code, when the Knip configuration is invalid', () => {
    const result = runUnusedCodeCheck({
      cwd: workspace({ 'index.ts': 'console.log(1);\n' }, { knip: { entry: 5 } }),
    });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBe(1);
    expect(result.output).toContain('Knip could not finish');
    expect(result.output).not.toContain('Knip found unused code');
  });

  it('fails as unfinished and names the signal when Knip is killed', () => {
    const result = reportKnipRun({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' });

    expect(result.status).not.toBe(0);
    expect(result.status).not.toBe(1);
    expect(result.output).toContain('Knip could not finish');
    expect(result.output).toContain('SIGKILL');
    expect(result.output).not.toContain('Knip found unused code');
  });
});
