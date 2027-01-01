import { z } from 'zod';

export const PROPOSAL_DECISION_OUTCOMES = [
  'approved_once',
  'changes_requested',
  'rejected',
] as const;
export type ProposalDecisionOutcome = (typeof PROPOSAL_DECISION_OUTCOMES)[number];

export const PROPOSAL_DECISION_DECIDED_EVENT = 'authority.proposal-decision.decided';

export const CHANNEL_DECISION_OUTCOMES = ['approve', 'reject'] as const;
export type ChannelDecisionOutcome = (typeof CHANNEL_DECISION_OUTCOMES)[number];

export const DecisionMaterialSchema = z
  .object({
    revision: z.literal('decision-material.v1'),
    effectType: z.string().regex(/^[a-z][a-z0-9_-]*$/u),
    title: z.string().min(1).max(128),
    lines: z
      .array(
        z
          .object({
            label: z.string().min(1).max(64),
            value: z.string().min(1).max(256),
            disclosureClass: z.enum(['terms', 'identifier']),
          })
          .strict(),
      )
      .min(1)
      .max(32),
    consequences: z.string().min(1).max(512),
    feeExplanation: z.string().min(1).max(512),
    expiresAt: z.iso.datetime({ offset: true }),
  })
  .strict();
export type DecisionMaterial = z.infer<typeof DecisionMaterialSchema>;

const outsidePrintableAscii = /[^\x20-\x7e]/gu;

const codeUnits = (character: string): string =>
  Array.from(
    { length: character.length },
    (_, index) => `\\u${character.charCodeAt(index).toString(16).padStart(4, '0')}`,
  ).join('');

export const escapedTermsText = (value: string): string =>
  JSON.stringify(value).slice(1, -1).replace(outsidePrintableAscii, codeUnits);

export const quotedTermsText = (value: string): string => `"${escapedTermsText(value)}"`;

export const expiryTermsText = (expiresAt: string): string => {
  const end = new Date(expiresAt);
  const shown = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long' }).format(
    end,
  );
  return `ends ${shown} (${end.toISOString()})`;
};

export type DecisionMaterialRowForm = 'quoted-in-full' | 'quoted-to-fit' | 'text' | 'expiry';

export interface DecisionMaterialRow {
  readonly label: string;
  readonly value: string;
  readonly form: DecisionMaterialRowForm;
}

export interface DecisionMaterialRows {
  readonly details: readonly DecisionMaterialRow[];
  readonly closing: readonly DecisionMaterialRow[];
}

export const decisionMaterialRows = (
  actionId: string,
  material: DecisionMaterial,
): DecisionMaterialRows => ({
  details: [
    { label: 'Action ID', value: actionId, form: 'quoted-in-full' },
    { label: 'Title', value: material.title, form: 'quoted-in-full' },
    ...material.lines.map(
      (line): DecisionMaterialRow => ({
        label: line.label,
        value: line.value,
        form: line.disclosureClass === 'identifier' ? 'quoted-in-full' : 'quoted-to-fit',
      }),
    ),
  ],
  closing: [
    { label: 'Consequences', value: material.consequences, form: 'text' },
    { label: 'Fees', value: material.feeExplanation, form: 'text' },
    { label: 'Expiry', value: material.expiresAt, form: 'expiry' },
  ],
});

const valueInFull = (row: DecisionMaterialRow): string => {
  switch (row.form) {
    case 'quoted-in-full':
    case 'quoted-to-fit':
      return quotedTermsText(row.value);
    case 'text':
      return escapedTermsText(row.value);
    case 'expiry':
      return expiryTermsText(row.value);
  }
};

export const decisionMaterialRowInFull = (
  row: DecisionMaterialRow,
): { readonly label: string; readonly value: string } => ({
  label: escapedTermsText(row.label),
  value: valueInFull(row),
});
