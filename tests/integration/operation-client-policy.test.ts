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

const uncheckedReads = [
  [
    'through a raw daemon client',
    `import { createInstallationClient } from '@stendar/client-wire';

export const policyOf = async (socketPath: string, trustRecordPath: string, query: PolicyQuery) => {
  const answer = await createInstallationClient({ socketPath, trustRecordPath }).query(query);
  return answer.kind === 'normalized-result' ? answer.output : undefined;
};`,
    'operation-client-policy(no-wire-client)',
  ],
  [
    'by the name of its operation',
    `import type { OperationClient } from '@stendar/operation-client';
import { queryByName } from '@stendar/operation-client/by-name';

export const policyOf = async (client: OperationClient, query: PolicyQuery) => {
  const answer = await queryByName(client, query);
  return answer.kind === 'succeeded' ? answer.answer.output : undefined;
};`,
    'operation-client-policy(named-call-owner)',
  ],
  [
    'through a raw invoke that its caller was given',
    `export const policyOf = (connection: RawConnection, revision: number) =>
  connection.invoke('authority.policy.read', { revision });`,
    'outcome-policy(invoke-through-state-change)',
  ],
] as const;

const checkedRead = `import type { OperationClient } from '@stendar/operation-client';
import { operations } from '@stendar/operation-client/operations';

export const policyOf = async (client: OperationClient, revision: number) => {
  const answer = await client.read(operations.settings.readPolicy, { revision });
  return answer.kind === 'succeeded' ? answer.answer.output : undefined;
};`;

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

  it.each(
    trees.flatMap((tree) =>
      uncheckedReads.map(([name, source, rule]) => [name, tree, source, rule] as const),
    ),
  )('rejects a new read %s in %s', (_name, tree, source, rule) => {
    const result = lintFixture(tree, source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it.each(trees)('accepts the same read through the operation client in %s', (tree) => {
    const result = lintFixture(tree, checkedRead);
    expect(result.status, result.output).toBe(0);
  });
});
