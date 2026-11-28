import { z } from 'zod';
import {
  CHANNEL_DECISION_OUTCOMES,
  DecisionMaterialSchema,
  PROPOSAL_DECISION_OUTCOMES,
  type DecisionMaterial,
} from './decision-material.js';
import { BYTES_32_BASE64URL, RELAY_URL_MAXIMUM_LENGTH, isLoopbackHost } from './relay-wire.js';

export const WEBAUTHN_ES256_ALGORITHM = -7;

export const PAIRED_PHONE_LIST_LIMIT = 20;
export const PAIRED_PHONE_CHALLENGE_LIFETIME_MILLISECONDS = 120_000;
export const PAIRED_PHONE_CHALLENGE_BYTES = 32;
export const PHONE_STOP_ID_BYTES = 32;
export const TERMINAL_CODE_ATTEMPTS = 3;

export const TerminalCodeSchema = z.string().regex(/^[0-9]{6}$/u);
export type TerminalCode = z.infer<typeof TerminalCodeSchema>;

export const PhoneStopIdSchema = z.string().regex(BYTES_32_BASE64URL).brand<'PhoneStopId'>();
export type PhoneStopId = z.infer<typeof PhoneStopIdSchema>;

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
  algorithm: z.literal(WEBAUTHN_ES256_ALGORITHM),
  origin: PasskeyOriginSchema,
  signCount: z.number().int().min(0).max(4_294_967_295),
});
export type PairedPhonePasskey = z.infer<typeof PairedPhonePasskeySchema>;

export const PasskeyRegistrationSchema = z.strictObject({
  credentialId: base64url(1_366),
  clientDataJSON: base64url(4_096),
  attestationObject: base64url(16_384),
});
export type PasskeyRegistration = z.infer<typeof PasskeyRegistrationSchema>;

export const PasskeyAssertionSchema = z.strictObject({
  credentialId: base64url(1_366),
  clientDataJSON: base64url(4_096),
  authenticatorData: base64url(4_096),
  signature: base64url(1_024),
});
export type PasskeyAssertion = z.infer<typeof PasskeyAssertionSchema>;

export const PairedPhoneChallengeIdSchema = z.string().regex(/^ppc_[0-9a-f]{32}$/u);
export type PairedPhoneChallengeId = z.infer<typeof PairedPhoneChallengeIdSchema>;

export const PhoneDecisionOutcomeSchema = z.enum(CHANNEL_DECISION_OUTCOMES);
export type PhoneDecisionOutcome = z.infer<typeof PhoneDecisionOutcomeSchema>;

export const DecisionChallengeSchema = z.strictObject({
  challengeId: PairedPhoneChallengeIdSchema,
  challenge: base64url(64),
  expiresAt: timestamp,
  credentialId: base64url(1_366)
    .nullable()
    .describe('The passkey to confirm an approval with, and null where no passkey confirms it.'),
  relyingPartyId: z.string().min(1).max(253),
  actionId: ActionIdSchema,
  outcome: PhoneDecisionOutcomeSchema,
});
export type DecisionChallenge = z.infer<typeof DecisionChallengeSchema>;

export const RegistrationChallengeSchema = z.strictObject({
  challengeId: PairedPhoneChallengeIdSchema,
  challenge: base64url(64),
  expiresAt: timestamp,
  relyingPartyId: z.string().min(1).max(253),
  algorithm: z.literal(WEBAUTHN_ES256_ALGORITHM),
});
export type RegistrationChallenge = z.infer<typeof RegistrationChallengeSchema>;

export const PhoneDecisionOutcomesSchema = z
  .array(PhoneDecisionOutcomeSchema)
  .max(CHANNEL_DECISION_OUTCOMES.length)
  .describe('The outcomes this phone may decide the proposal with, approve before reject.');
export type PhoneDecisionOutcomes = z.infer<typeof PhoneDecisionOutcomesSchema>;

export interface OpenedProposal {
  readonly material: DecisionMaterial;
  readonly outcomes: PhoneDecisionOutcomes;
}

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
