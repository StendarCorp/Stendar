import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ControlChangeProposalV2Schema } from '@stendar/control/authority/control-changes';
import { PolicyRevisionDocumentSchema } from '@stendar/control/authority/policy';
import { StandingAuthorizationStoredDocumentSchema } from '@stendar/control/authority/standing-authorizations';
import { DecisionMaterialSchema } from '@stendar/control/contracts/decision-material';

const FILL_IN_KINDS: ReadonlySet<string> = new Set(['default', 'prefault', 'catch']);

const childSchemas = (value: unknown): readonly (readonly [string, z.ZodType])[] => {
  if (value instanceof z.ZodType) return [['', value]];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    item instanceof z.ZodType ? [[`.${key}`, item] as const] : [],
  );
};

const fillInPaths = (root: z.ZodType): readonly string[] => {
  const found: string[] = [];
  const seen = new Set<z.ZodType>();
  const visit = (schema: z.ZodType, path: string): void => {
    if (seen.has(schema)) return;
    seen.add(schema);
    if (FILL_IN_KINDS.has(schema.def.type)) found.push(path);
    for (const [key, value] of Object.entries(schema.def)) {
      for (const [step, child] of childSchemas(value)) visit(child, `${path}.${key}${step}`);
    }
  };
  visit(root, '$');
  return found;
};

describe('schemas that parse a stored row whose stored digest is checked against the parsed value', () => {
  it.each([
    ['control-change proposals', ControlChangeProposalV2Schema],
    ['policy revision documents', PolicyRevisionDocumentSchema],
    ['stored standing authorization documents', StandingAuthorizationStoredDocumentSchema],
    ['decision material', DecisionMaterialSchema],
  ])(
    'the schema for %s fills no missing field with a default, so a row written by an earlier build parses to the value its digest covers',
    (_name, schema) => {
      expect(fillInPaths(schema)).toStrictEqual([]);
    },
  );

  it('the default finder reports a default nested in an object inside a union, so the rows above would catch one', () => {
    const nested = z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('plain') }),
      z.object({
        kind: z.literal('filled'),
        document: z.object({ margin: z.string().default('0.01') }),
      }),
    ]);

    expect(fillInPaths(nested)).toStrictEqual(['$.options.1.shape.document.shape.margin']);
  });
});
