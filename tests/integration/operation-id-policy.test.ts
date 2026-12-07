import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { publishedOperationIds } from '../../apps/local-runtime/tests/fixtures/redesign/published-operations.ts';
import {
  definedOperationIdentifiers,
  excludedWorkspaceRoots,
  operationIdSources,
} from '../../scripts/lint/operation-id-policy.ts';
import { parseWorkspaceGlobs } from '../../scripts/open-source/check-readiness-classifications.ts';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'operation-id-policy(one-writer)';

const repositoryRoot = resolve(import.meta.dirname, '../..');

const workspaceRootOf = (glob: string): string => glob.split('/')[0] ?? glob;

const withWorkspace = <T>(
  files: Readonly<Record<string, string>>,
  read: (root: string) => T,
): T => {
  const root = mkdtempSync(join(tmpdir(), 'operation-id-sources-'));
  try {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return read(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const lintModule = (lines: readonly string[], parent = 'interfaces/cli/src/integration') =>
  lintWorkspaceFixture({
    parent,
    files: { 'module.ts': [...lines, ''].join('\n') },
  });

describe('operation-id-policy one-writer', () => {
  it('collects every operation id the daemon publishes, so a copy of any of them fails lint', () => {
    const defined = definedOperationIdentifiers();

    expect(publishedOperationIds.filter((operationId) => !defined.has(operationId))).toEqual([]);
  });

  it('sorts every glob in pnpm-workspace.yaml into scanned or excluded by name, and every excluded name matches a glob', () => {
    const globs = parseWorkspaceGlobs(
      readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8'),
    );
    const { scanned, excluded } = operationIdSources();

    expect([...scanned, ...excluded].sort()).toEqual([...globs].sort());
    expect(scanned.filter((glob) => excluded.includes(glob))).toEqual([]);
    expect(
      [...excludedWorkspaceRoots].filter(
        (name) => !excluded.some((glob) => workspaceRootOf(glob) === name),
      ),
    ).toEqual([]);
  });

  it('collects operation ids from a package under a workspace glob that no exclusion names, and none from an excluded one', () => {
    const defined = withWorkspace(
      {
        'pnpm-workspace.yaml': [
          'packages:',
          '  - control',
          '  - interfaces/*',
          '  - bots/*',
          '',
        ].join('\n'),
        'control/package.json': '{}',
        'control/src/operations.ts': "export const READ_OPERATION = 'ledger.entry.read';\n",
        'interfaces/cli/package.json': '{}',
        'interfaces/cli/src/operations.ts': "export const LIST_OPERATION = 'ledger.entry.list';\n",
        'bots/pager/package.json': '{}',
        'bots/pager/src/operations.ts': "export const PAGE_OPERATION = 'pager.alert.send';\n",
      },
      definedOperationIdentifiers,
    );

    expect([...defined].sort()).toEqual(['ledger.entry.read', 'pager.alert.send']);
  });

  it('reports a CLI string that repeats an operation id control defines, naming the id', () => {
    const result = lintModule([
      "export const capRead = (invoke: (operationId: string) => unknown) => invoke('authority.card-approval-cap.read');",
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('authority.card-approval-cap.read');
  });

  it('reports a template string with no expressions that repeats an operation id control defines', () => {
    const result = lintModule(['export const operationId = `identity.self.read`;']);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('reports a CLI string that repeats an operation id the connections package defines', () => {
    const result = lintModule(["export const operationId = 'connections.list';"]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('connections.list');
  });

  it('reports a CLI string that repeats a ceremony method control defines', () => {
    const result = lintModule(["export const method = 'identity.enrollment.begin';"]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('identity.enrollment.begin');
  });

  it('reports an app string that repeats an operation id control defines', () => {
    const result = lintModule(
      ["export const operationId = 'lifecycle.status';"],
      'apps/local-runtime/src/composition',
    );

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('lifecycle.status');
  });

  it('accepts a CLI module that imports the operation id from control', () => {
    const result = lintModule([
      "import { AGENT_CARD_APPROVALS_LIST_OPERATION } from '@stendar/control/authority/approval-settings';",
      'export const operationId: string = AGENT_CARD_APPROVALS_LIST_OPERATION;',
    ]);

    expect(result.status, result.output).toBe(0);
  });

  it('accepts dotted CLI strings that control holds but that name no operation, such as a symbol key, a file name or a host', () => {
    const result = lintModule([
      "export const inspect = Symbol.for('nodejs.util.inspect.custom');",
      "export const files = ['index.html', 'product.sqlite'];",
      "export const host = 'api.telegram.org';",
    ]);

    expect(result.status, result.output).toBe(0);
  });

  it('leaves CLI tests free to name operation ids as independent protocol evidence', () => {
    const result = lintModule(
      ["export const operationId = 'authority.card-approval-cap.read';"],
      'interfaces/cli/tests',
    );

    expect(result.status, result.output).toBe(0);
  });
});
