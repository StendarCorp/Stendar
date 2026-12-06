import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runUnusedCodeCheck } from './check-unused-code.ts';

const workspaces: string[] = [];

afterEach(() => {
  for (const workspace of workspaces.splice(0)) rmSync(workspace, { recursive: true, force: true });
});

const workspace = (files: Readonly<Record<string, string>>): string => {
  const root = mkdtempSync(join(tmpdir(), 'unused-code-'));
  workspaces.push(root);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'unused-code-fixture', private: true, type: 'module' }),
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
});
