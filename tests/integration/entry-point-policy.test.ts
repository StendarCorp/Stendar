import { describe, expect, it } from 'vitest';

import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'entry-point-policy(import-meta-main)';

const lintEntry = (parent: string, source: string) =>
  lintWorkspaceFixture({
    parent,
    files: {
      'entry.ts': `import { realpathSync } from 'node:fs';\nimport { pathToFileURL } from 'node:url';\nexport const tools = [realpathSync, pathToFileURL];\n${source}\nexport const run = (): void => undefined;\n`,
    },
  });

describe('integration: a script decides that it is the entry point with import.meta.main', () => {
  it.each([
    [
      'a module URL compared with the invoked path',
      'scripts/ci',
      'if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();',
    ],
    [
      'a real path compared with the invoked path',
      'scripts/security',
      'const invoked = process.argv[1];\nif (invoked && import.meta.url === pathToFileURL(realpathSync(invoked)).href) run();',
    ],
    [
      'the invoked path read with at',
      'formal',
      'if (import.meta.url === pathToFileURL(String(process.argv.at(1))).href) run();',
    ],
    [
      'the invoked path taken by destructuring',
      'scripts/skills',
      'const [, invoked] = process.argv;\nif (import.meta.url === pathToFileURL(String(invoked)).href) run();',
    ],
  ])('rejects %s', (_name, parent, source) => {
    const result = lintEntry(parent, source);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('accepts import.meta.main and reads of the arguments after the entry path', () => {
    const result = lintEntry(
      'scripts/ci',
      'const [, , base] = process.argv;\nif (import.meta.main && base !== process.argv[2]) run();',
    );

    expect(result.status, result.output).toBe(0);
  });
});
