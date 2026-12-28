import { proposalCardActionSchema } from '@stendar/control/authority/financial-operations';
import { CARD_ANSWER_REFUSALS, CARD_DECIDED_OUTCOMES } from '@stendar/control/authority/proposals';
import { z } from 'zod';

export const CardOutcomeSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('decided'),
      outcome: z.enum(CARD_DECIDED_OUTCOMES),
      action: proposalCardActionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal('not_decided'),
      reason: z.enum([
        'dismissed',
        'not_sent',
        'not_shown',
        'clock_uncertain',
        'unknown',
        ...CARD_ANSWER_REFUSALS,
      ]),
    })
    .strict(),
  z.object({ kind: z.literal('outcome_unknown') }).strict(),
]);

export type CardOutcome = z.infer<typeof CardOutcomeSchema>;
