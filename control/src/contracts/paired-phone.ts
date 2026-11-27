import { z } from 'zod';
import { DecisionMaterialSchema, PROPOSAL_DECISION_OUTCOMES } from './decision-material.js';
import { RELAY_URL_MAXIMUM_LENGTH, isLoopbackHost } from './relay-wire.js';

export const PAIRED_PHONE_LIST_LIMIT = 20;

export const ActionIdSchema = z.string().regex(/^act_[0-9a-f]{32}$/u);
const timestamp = z.iso.datetime({ offset: true });
const base64url = (maximumCharacters: number) =>
  z
    .string()
    .min(2)
    .max(maximumCharacters)
    .regex(/^[A-Za-z0-9_-]+$/u);

const PasskeyOriginSchema = z
  .string()
  .max(RELAY_URL_MAXIMUM_LENGTH)
  .refine((text) => {
    if (!URL.canParse(text)) return false;
    const url = new URL(text);
    return (
      url.origin === text &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname)))
    );
  });

export const PairedPhonePasskeySchema = z.strictObject({
  credentialId: base64url(1_366),
  publicKey: base64url(2_732).describe(
    'The passkey public key as a DER-encoded SubjectPublicKeyInfo, in unpadded base64url.',
  ),
  algorithm: z.number().int().min(-65_536).max(65_535),
  origin: PasskeyOriginSchema,
});
export type PairedPhonePasskey = z.infer<typeof PairedPhonePasskeySchema>;

export const WaitingProposalSummarySchema = z.strictObject({
  actionId: ActionIdSchema,
  title: DecisionMaterialSchema.shape.title,
  effectType: DecisionMaterialSchema.shape.effectType,
  assignedAt: timestamp,
  expiresAt: timestamp,
});
export type WaitingProposalSummary = z.infer<typeof WaitingProposalSummarySchema>;

export const RecentDecisionSchema = z.strictObject({
  actionId: ActionIdSchema,
  outcome: z.enum(PROPOSAL_DECISION_OUTCOMES),
  decidedAt: timestamp,
  title: DecisionMaterialSchema.shape.title.nullable(),
});
export type RecentDecision = z.infer<typeof RecentDecisionSchema>;
