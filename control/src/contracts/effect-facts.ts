import { z } from 'zod';
import { DecimalSchema } from './decimal.js';
import { ExecutionPostureSchema } from './execution-posture.js';

const nonemptyIdentifier = z.string().min(1);
const effectType = z.string().regex(/^[a-z][a-z0-9_-]*$/u);
const capabilityDigest = z.string().regex(/^[a-f0-9]{64}$/u);
const compareByCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export const EffectFactsSchema = z
  .object({
    effectType,
    workspaceId: nonemptyIdentifier,
    accountId: nonemptyIdentifier,
    instrumentIds: z
      .array(nonemptyIdentifier)
      .min(1)
      .refine((values) =>
        values.every(
          (value, index) => index === 0 || compareByCodeUnit(values[index - 1]!, value) < 0,
        ),
      ),
    side: z.enum(['buy', 'sell']),
    executionPosture: ExecutionPostureSchema,
    bindingId: nonemptyIdentifier,
    bindingRevision: z.number().int().positive(),
    capabilityDigest,
    recoveryStrength: z.enum(['conclusive_lookup', 'none']),
    worstCaseNotional: DecimalSchema,
    count: z.number().int().positive(),
  })
  .strict();

export type EffectFacts = z.infer<typeof EffectFactsSchema>;
