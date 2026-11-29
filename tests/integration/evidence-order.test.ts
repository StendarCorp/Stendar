import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const header = `declare const left: { readonly observedAt: string; readonly sourceSequence: number | null };
declare const right: { readonly observedAt: string; readonly sourceSequence: number | null };
`;

function lintFixture(source: string, root: string) {
  return lintWorkspaceFixture({
    parent: root,
    files: { 'application.ts': `${header}${source}\n` },
  });
}

describe('integration: one owner orders and identifies provider evidence', () => {
  it.each([
    ['parsed observation times', 'export const later = Date.parse(left.observedAt) > 0;'],
    ['observation time strings', 'export const later = left.observedAt > right.observedAt;'],
    ['source sequences', 'export const later = left.sourceSequence! > right.sourceSequence!;'],
    [
      'a sorted observation time',
      'export const order = left.observedAt.localeCompare(right.observedAt);',
    ],
    ['an observation date', 'export const at = new Date(left.observedAt);'],
    [
      'subtracted source sequences',
      'export const order = (left.sourceSequence ?? 0) - (right.sourceSequence ?? 0);',
    ],
    [
      'a converted observation time',
      'export const later = String(left.observedAt) > String(right.observedAt);',
    ],
    [
      'a defaulted observation time',
      "export const later = (left.observedAt ?? '') < (right.observedAt as string);",
    ],
    [
      'an evidence digest',
      "declare const canonicalJsonSha256: (value: unknown) => string;\nexport const digest = canonicalJsonSha256({ kind: 'x', observedAt: left.observedAt });",
    ],
  ])('rejects %s outside the owner modules', (_name, source) => {
    for (const root of ['control/src', 'features/exchange/src']) {
      const result = lintFixture(source, root);
      expect(result.status, result.output).toBe(1);
      expect(result.output).toContain('evidence-order(one-owner)');
    }
  });

  it('accepts evidence compared through the owner functions', () => {
    const result = lintFixture(
      "import { compareEvidenceSource } from '@stendar/control/contracts';\nexport const later = compareEvidenceSource(left, right) === 1;",
      'features/exchange/src',
    );
    expect(result.status, result.output).toBe(0);
  });
});
