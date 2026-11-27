import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const repositoryRoot = resolve(import.meta.dirname, '../..');
const rule = 'suppression-policy/no-suppression';

function lintSource(source: string, root = 'control/src', name = 'module.ts') {
  const directory = mkdtempSync(join(repositoryRoot, root, 'suppression-fixture-'));
  try {
    const file = join(directory, name);
    writeFileSync(file, source);
    const result = spawnSync('corepack', ['pnpm', 'lint', file], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    });
    return { status: result.status, output: result.stdout + result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

describe('integration: no suppression directive in linted source', () => {
  it.each([
    ['a type suppression', '// @ts-expect-error invalid\nexport const a: number = "x";'],
    ['a nocheck directive', '// @ts-nocheck\nexport const a = 1;'],
    [
      'a lint suppression with a reason and a ticket',
      '// eslint-disable-next-line no-console -- reason, PROJ-1\nexport const a = 1;',
    ],
    ['a block lint suppression', '/* oxlint-disable no-console */\nexport const a = 1;'],
    ['a formatter suppression', '// oxfmt-ignore\nexport const a = [1,2];'],
    ['a coverage suppression', '/* v8 ignore next */\nexport const a = 1;'],
    ['a secret-scan allow marker', `// ${['gitleaks', 'allow'].join(':')}\nexport const a = 1;`],
    [
      'a suppression of this rule itself',
      '/* oxlint-disable suppression-policy/no-suppression */\n// @ts-expect-error invalid\nexport const a: number = "x";',
    ],
  ])('rejects %s', (_name, source) => {
    const result = lintSource(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('A suppression is not the fix, with or without a reason');
  });

  it('rejects a suppression in a script', () => {
    const result = lintSource(
      '// eslint-disable-next-line\nexport const a = 1;\n',
      'scripts/lint',
      'check.mjs',
    );
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('accepts directive-like text in strings and ordinary names', () => {
    const result = lintSource(
      "export const pattern = '// eslint-disable-next-line';\nexport const tsIgnore = '@ts-ignore';\n",
    );
    expect(result.status, result.output).toBe(0);
  });
});
