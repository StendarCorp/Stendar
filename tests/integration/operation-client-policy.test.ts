import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const lintFixture = (parent: string, source: string) =>
  lintWorkspaceFixture({ parent, files: { 'zz-command.ts': `${source}\n` } });

const trees = ['interfaces/cli/src/integration', 'ai/mcp/src'] as const;

const doors = [
  ['no-wire-client', '@stendar/client-wire'],
  ['named-call-owner', '@stendar/operation-client/by-name'],
] as const;

const imports = [
  ['a value import', (door: string) => `import { open } from '${door}';`],
  ['a namespace import', (door: string) => `import * as raw from '${door}';`],
  ['a type import', (door: string) => `import type { Raw } from '${door}';`],
  ['an inline type', (door: string) => `export type Raw = import('${door}').Raw;`],
  ['a dynamic import', (door: string) => `export const raw = () => import('${door}');`],
  ['a template import', (door: string) => `export const raw = () => import(\`${door}\`);`],
  [
    'an assembled import',
    (door: string) =>
      `export const raw = () => import('${door.slice(0, 9)}' + '${door.slice(9)}');`,
  ],
  ['a re-export', (door: string) => `export * from '${door}';`],
  ['a type re-export', (door: string) => `export type { Raw } from '${door}';`],
  ['a submodule', (door: string) => `export * from '${door}/raw';`],
] as const;

describe('integration: the CLI and MCP reach the daemon only through the operation client', () => {
  it.each(
    trees.flatMap((tree) =>
      doors.flatMap(([rule, door]) =>
        imports.map(([name, source]) => [name, door, tree, source(door), rule] as const),
      ),
    ),
  )('rejects %s of %s in %s', (_name, _door, tree, source, rule) => {
    const result = lintFixture(tree, source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(`operation-client-policy(${rule})`);
  });

  it.each(trees)('accepts the operation client in %s', (tree) => {
    const result = lintFixture(
      tree,
      "export type { OperationClient } from '@stendar/operation-client';",
    );
    expect(result.output).not.toContain('operation-client-policy(');
  });
});
