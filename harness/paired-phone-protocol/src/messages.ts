import {
  DecisionMaterialSchema,
  type DecisionMaterial,
} from '@stendar/control/contracts/decision-material';
import {
  ActionIdSchema,
  DecisionChallengeSchema,
  PAIRED_PHONE_LIST_LIMIT,
  PHONE_STOP_ID_BYTES,
  PairedPhoneChallengeIdSchema,
  PasskeyAssertionSchema,
  PasskeyRegistrationSchema,
  PhoneDecisionOutcomeSchema,
  PhoneDecisionOutcomesSchema,
  PhonePushSubscriptionSchema,
  PhoneStopIdSchema,
  RecentDecisionSchema,
  RegistrationChallengeSchema,
  TERMINAL_CODE_ATTEMPTS,
  TerminalCodeSchema,
  WEB_PUSH_PUBLIC_KEY_BYTES,
  WaitingProposalSummarySchema,
  type DecisionChallenge,
  type PasskeyAssertion,
  type PasskeyRegistration,
  type PhoneDecisionOutcome,
  type PhoneDecisionOutcomes,
  type PhonePushSubscription,
  type PhoneStopId,
  type RecentDecision,
  type RegistrationChallenge,
  type TerminalCode,
  type WaitingProposalSummary,
} from '@stendar/control/contracts/paired-phone';
import { RelayTokenHashSchema, RelayTokenSchema } from '@stendar/relay-protocol';
import { z } from 'zod';

import { fromBase64url, toBase64url } from './base64url.js';

export const PAIRED_PHONE_PROTOCOL_VERSION = 1;

export {
  DecisionChallengeSchema,
  DecisionMaterialSchema,
  PAIRED_PHONE_LIST_LIMIT,
  PHONE_STOP_ID_BYTES,
  PasskeyAssertionSchema,
  PasskeyRegistrationSchema,
  PhoneDecisionOutcomeSchema,
  PhoneDecisionOutcomesSchema,
  PhonePushSubscriptionSchema,
  PhoneStopIdSchema,
  RecentDecisionSchema,
  RegistrationChallengeSchema,
  TERMINAL_CODE_ATTEMPTS,
  TerminalCodeSchema,
  WaitingProposalSummarySchema,
  type DecisionChallenge,
  type DecisionMaterial,
  type PasskeyAssertion,
  type PasskeyRegistration,
  type PhoneDecisionOutcome,
  type PhoneDecisionOutcomes,
  type PhonePushSubscription,
  type PhoneStopId,
  type RecentDecision,
  type RegistrationChallenge,
  type TerminalCode,
  type WaitingProposalSummary,
};

const version = z.literal(PAIRED_PHONE_PROTOCOL_VERSION);

const CODE_SHARE_BYTES = 32;
const CODE_TAG_BYTES = 64;

const encodedBytes = (length: number) =>
  z.codec(
    z.string(),
    z.custom<Uint8Array<ArrayBuffer>>(
      (value) => value instanceof Uint8Array && value.length === length,
      { message: `expected ${String(length)} bytes` },
    ),
    {
      decode: (text, context) => {
        const bytes = fromBase64url(text);
        if (bytes?.length === length) return bytes;
        context.issues.push({
          code: 'custom',
          input: text,
          message: `expected ${String(length)} bytes in base64url`,
        });
        return z.NEVER;
      },
      encode: (bytes) => toBase64url(bytes),
    },
  );

const CodeShareSchema = encodedBytes(CODE_SHARE_BYTES);
const CodeTagSchema = encodedBytes(CODE_TAG_BYTES);
const PushServerKeySchema = encodedBytes(WEB_PUSH_PUBLIC_KEY_BYTES);

const RequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);

const RegisterPasskeySchema = PasskeyRegistrationSchema.extend({
  version,
  type: z.literal('register-passkey'),
  requestId: RequestIdSchema,
  challengeId: PairedPhoneChallengeIdSchema,
});

const DecideSchema = z.strictObject({
  version,
  type: z.literal('decide'),
  requestId: RequestIdSchema,
  challengeId: PairedPhoneChallengeIdSchema,
  assertion: PasskeyAssertionSchema.optional(),
});

const PhoneRequestSchema = z.discriminatedUnion('type', [
  RegisterPasskeySchema,
  DecideSchema,
  z.strictObject({
    version,
    type: z.literal('begin-passkey-registration'),
    requestId: RequestIdSchema,
  }),
  z.strictObject({
    version,
    type: z.literal('begin-decision'),
    requestId: RequestIdSchema,
    actionId: ActionIdSchema,
    outcome: PhoneDecisionOutcomeSchema,
  }),
  z.strictObject({
    version,
    type: z.literal('emergency-stop'),
    requestId: RequestIdSchema,
    stopId: PhoneStopIdSchema,
  }),
  z.strictObject({
    version,
    type: z.literal('list-waiting-proposals'),
    requestId: RequestIdSchema,
  }),
  z.strictObject({
    version,
    type: z.literal('read-decision-material'),
    requestId: RequestIdSchema,
    actionId: ActionIdSchema,
  }),
  z.strictObject({ version, type: z.literal('list-recent-decisions'), requestId: RequestIdSchema }),
  z.strictObject({ version, type: z.literal('read-notifications'), requestId: RequestIdSchema }),
  z.strictObject({
    version,
    type: z.literal('turn-on-notifications'),
    requestId: RequestIdSchema,
    subscription: PhonePushSubscriptionSchema,
  }),
  z.strictObject({
    version,
    type: z.literal('turn-off-notifications'),
    requestId: RequestIdSchema,
  }),
]);
export type PhoneRequest = z.infer<typeof PhoneRequestSchema>;
export type PhoneRequestType = PhoneRequest['type'];

export const PHONE_REQUEST_TYPES: readonly PhoneRequestType[] = PhoneRequestSchema.options.map(
  (option) => option.shape.type.value,
);

const KNOWN_PHONE_REQUEST_TYPES = new Set<string>(PHONE_REQUEST_TYPES);

export const PAIRED_PHONE_ERROR_CODES = [
  'invalid-request',
  'unsupported-version',
  'unsupported-request',
  'not-found',
  'passkey-already-registered',
  'passkey-missing',
  'not-allowed',
  'stale',
  'challenge-rejected',
  'assertion-rejected',
  'clock-uncertain',
  'unavailable',
] as const;
export type PairedPhoneErrorCode = (typeof PAIRED_PHONE_ERROR_CODES)[number];

const RuntimeMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    version,
    type: z.literal('mailbox-assignment'),
    deviceToken: RelayTokenSchema,
    runtimeTokenHash: RelayTokenHashSchema,
    confirmation: CodeTagSchema,
  }),
  z.strictObject({ version, type: z.literal('code-answer'), share: CodeShareSchema }),
  z.strictObject({ version, type: z.literal('passkey-registered'), requestId: RequestIdSchema }),
  RegistrationChallengeSchema.extend({
    version,
    type: z.literal('passkey-registration-challenge'),
    requestId: RequestIdSchema,
  }),
  DecisionChallengeSchema.extend({
    version,
    type: z.literal('decision-challenge'),
    requestId: RequestIdSchema,
  }),
  z.strictObject({
    version,
    type: z.literal('decided'),
    requestId: RequestIdSchema,
    actionId: ActionIdSchema,
    outcome: z.enum(['approved_once', 'rejected']),
    title: DecisionMaterialSchema.shape.title,
  }),
  z.strictObject({
    version,
    type: z.literal('stopped'),
    requestId: RequestIdSchema,
    cancelled: z.number().int().min(0),
  }),
  z.strictObject({
    version,
    type: z.literal('already-stopped'),
    requestId: RequestIdSchema,
  }),
  z.strictObject({
    version,
    type: z.literal('waiting-proposals'),
    requestId: RequestIdSchema,
    proposals: z.array(WaitingProposalSummarySchema).max(PAIRED_PHONE_LIST_LIMIT),
  }),
  z.strictObject({
    version,
    type: z.literal('decision-material'),
    requestId: RequestIdSchema,
    actionId: ActionIdSchema,
    material: DecisionMaterialSchema,
    outcomes: PhoneDecisionOutcomesSchema,
  }),
  z.strictObject({
    version,
    type: z.literal('recent-decisions'),
    requestId: RequestIdSchema,
    decisions: z.array(RecentDecisionSchema).max(PAIRED_PHONE_LIST_LIMIT),
  }),
  z.strictObject({
    version,
    type: z.literal('notifications'),
    requestId: RequestIdSchema,
    enabled: z.boolean(),
    applicationServerKey: PushServerKeySchema,
  }),
  z.strictObject({
    version,
    type: z.literal('error'),
    requestId: RequestIdSchema.nullable(),
    code: z.enum(PAIRED_PHONE_ERROR_CODES),
  }),
  z.strictObject({
    version,
    type: z.literal('terminal-code-refused'),
    attemptsLeft: z
      .number()
      .int()
      .min(0)
      .max(TERMINAL_CODE_ATTEMPTS - 1),
  }),
]);
export type RuntimeMessage = z.infer<typeof RuntimeMessageSchema>;

export const RUNTIME_MESSAGE_TYPES: readonly RuntimeMessage['type'][] =
  RuntimeMessageSchema.options.map((option) => option.shape.type.value);

type Json = { readonly kind: 'json'; readonly value: unknown } | { readonly kind: 'invalid' };

const parseJson = (text: string): Json => {
  try {
    return { kind: 'json', value: JSON.parse(text) };
  } catch (cause) {
    if (cause instanceof SyntaxError) return { kind: 'invalid' };
    throw cause;
  }
};

const EnvelopeSchema = z.object({
  version: z.unknown(),
  type: z.unknown(),
  requestId: RequestIdSchema.optional().catch(undefined),
});

export type PhoneRequestParse =
  | { readonly kind: 'request'; readonly request: PhoneRequest }
  | {
      readonly kind: 'refusal';
      readonly code: Extract<
        PairedPhoneErrorCode,
        'invalid-request' | 'unsupported-version' | 'unsupported-request'
      >;
      readonly requestId: string | null;
    };

export const parsePhoneRequest = (text: string): PhoneRequestParse => {
  const json = parseJson(text);
  if (json.kind === 'invalid') return { kind: 'refusal', code: 'invalid-request', requestId: null };
  const envelope = EnvelopeSchema.safeParse(json.value);
  if (!envelope.success) return { kind: 'refusal', code: 'invalid-request', requestId: null };
  const requestId = envelope.data.requestId ?? null;
  if (envelope.data.version !== PAIRED_PHONE_PROTOCOL_VERSION) {
    return { kind: 'refusal', code: 'unsupported-version', requestId };
  }
  if (
    typeof envelope.data.type !== 'string' ||
    !KNOWN_PHONE_REQUEST_TYPES.has(envelope.data.type)
  ) {
    return { kind: 'refusal', code: 'unsupported-request', requestId };
  }
  const request = PhoneRequestSchema.safeParse(json.value);
  return request.success
    ? { kind: 'request', request: request.data }
    : { kind: 'refusal', code: 'invalid-request', requestId };
};

export const parseRuntimeMessage = (
  text: string,
):
  | { readonly kind: 'message'; readonly message: RuntimeMessage }
  | { readonly kind: 'invalid' } => {
  const json = parseJson(text);
  if (json.kind === 'invalid') return json;
  const message = RuntimeMessageSchema.safeParse(json.value);
  return message.success ? { kind: 'message', message: message.data } : { kind: 'invalid' };
};

export const encodePhoneMessage = (request: PhoneRequest): string =>
  JSON.stringify(PhoneRequestSchema.parse(request));

export const encodeRuntimeMessage = (message: RuntimeMessage): string =>
  JSON.stringify(RuntimeMessageSchema.encode(message));

const PairingProofSchema = z.discriminatedUnion('type', [
  z.strictObject({ version, type: z.literal('code-share'), share: CodeShareSchema }),
  z.strictObject({ version, type: z.literal('code-confirmation'), tag: CodeTagSchema }),
]);
export type PairingProof = z.infer<typeof PairingProofSchema>;

export const PAIRING_PROOF_TYPES: readonly PairingProof['type'][] = PairingProofSchema.options.map(
  (option) => option.shape.type.value,
);

export const encodePairingProof = (proof: PairingProof): string =>
  JSON.stringify(PairingProofSchema.encode(proof));

export const parsePairingProof = (
  text: string,
): { readonly kind: 'proof'; readonly proof: PairingProof } | { readonly kind: 'invalid' } => {
  const json = parseJson(text);
  if (json.kind === 'invalid') return json;
  const proof = PairingProofSchema.safeParse(json.value);
  return proof.success ? { kind: 'proof', proof: proof.data } : { kind: 'invalid' };
};
