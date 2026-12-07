import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'operation-id-policy(one-writer)';

const lintCliModule = (lines: readonly string[], parent = 'interfaces/cli/src/integration') =>
  lintWorkspaceFixture({
    parent,
    files: { 'module.ts': [...lines, ''].join('\n') },
  });

describe('operation-id-policy one-writer', () => {
  it('reports a CLI string that repeats an operation id control defines, naming the id', () => {
    const result = lintCliModule([
      "export const capRead = (invoke: (operationId: string) => unknown) => invoke('authority.card-approval-cap.read');",
    ]);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('authority.card-approval-cap.read');
  });

  it('reports a template string with no expressions that repeats an operation id control defines', () => {
    const result = lintCliModule(['export const operationId = `identity.self.read`;']);

    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
  });

  it('accepts a CLI module that imports the operation id from control', () => {
    const result = lintCliModule([
      "import { AGENT_CARD_APPROVALS_LIST_OPERATION } from '@stendar/control/authority/approval-settings';",
      'export const operationId: string = AGENT_CARD_APPROVALS_LIST_OPERATION;',
    ]);

    expect(result.status, result.output).toBe(0);
  });

  it('accepts a dotted CLI string that control does not define', () => {
    const result = lintCliModule(["export const fileName = 'remote-token.json';"]);

    expect(result.status, result.output).toBe(0);
  });

  it('leaves CLI tests free to name operation ids as independent protocol evidence', () => {
    const result = lintCliModule(
      ["export const operationId = 'authority.card-approval-cap.read';"],
      'interfaces/cli/tests',
    );

    expect(result.status, result.output).toBe(0);
  });
});
