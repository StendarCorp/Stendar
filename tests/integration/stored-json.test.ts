import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

function lintFixture(source: string) {
  return lintWorkspaceFixture({
    parent: 'control/src',
    files: {
      'assembly.ts': `declare const row: { readonly document_json: string };\n${source}\n`,
    },
  });
}

describe('integration: control parses JSON through the stored-json owner', () => {
  it.each([
    ['a direct parse', 'export const value: unknown = JSON.parse(row.document_json);'],
    ['a computed parse', "export const value: unknown = JSON['parse'](row.document_json);"],
    ['a global parse', 'export const value: unknown = globalThis.JSON.parse(row.document_json);'],
    [
      'a destructured parse',
      'const { parse } = JSON;\nexport const value: unknown = parse(row.document_json);',
    ],
    [
      'an aliased JSON object',
      'const codec = JSON;\nexport const value: unknown = codec.parse(row.document_json);',
    ],
  ])('rejects %s in control', (_name, source) => {
    const result = lintFixture(source);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('stored-json(one-owner)');
  });

  it('accepts JSON read through the owner parsers', () => {
    const result = lintFixture(
      "import { parseCanonicalJson, parseJsonAnySpelling } from '@stendar/control/contracts';\nexport const bound = parseCanonicalJson(row.document_json);\nexport const unbound = parseJsonAnySpelling(row.document_json);\nexport const text = JSON.stringify(bound);",
    );
    expect(result.status, result.output).toBe(0);
  });
});

describe('integration: only the audit module names the tables of the audit record', () => {
  const lintStatement = (parent: string, statement: string) =>
    lintWorkspaceFixture({
      parent,
      files: { 'assembly.ts': `export const statement = ${statement};\n` },
    });

  it.each([
    [
      'a read in another control module',
      'control/src/lifecycle',
      "'SELECT recorded_at FROM stendar_audit_records'",
    ],
    [
      'a template in an app',
      'apps/local-runtime/src',
      '`DELETE FROM stendar_audit_chain_state WHERE singleton = ${1}`',
    ],
  ])('rejects %s', (_name, parent, statement) => {
    const result = lintStatement(parent, statement);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain('stored-damage(table-through-owner)');
  });

  it.each([
    ['the audit module', 'control/src/audit', "'SELECT recorded_at FROM stendar_audit_records'"],
    [
      'another audit table elsewhere',
      'control/src/lifecycle',
      "'SELECT scope FROM stendar_audit_evidence_manifests'",
    ],
  ])('accepts %s', (_name, parent, statement) => {
    const result = lintStatement(parent, statement);
    expect(result.status, result.output).toBe(0);
  });
});
