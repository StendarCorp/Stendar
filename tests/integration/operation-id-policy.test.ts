import { describe, expect, it } from 'vitest';
import { publishedOperationIds } from '../../apps/local-runtime/tests/fixtures/redesign/published-operations.ts';
import { definedOperationIdentifiers } from '../../scripts/lint/operation-id-policy.ts';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'operation-id-policy(one-writer)';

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
