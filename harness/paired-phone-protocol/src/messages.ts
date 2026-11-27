import {
  DecisionMaterialSchema,
  type DecisionMaterial,
} from '@stendar/control/contracts/decision-material';
import {
  ActionIdSchema,
  PAIRED_PHONE_LIST_LIMIT,
  PairedPhonePasskeySchema,
  RecentDecisionSchema,
  WaitingProposalSummarySchema,
  type PairedPhonePasskey,
  type RecentDecision,
  type WaitingProposalSummary,
} from '@stendar/control/contracts/paired-phone';
import { RelayTokenHashSchema, RelayTokenSchema } from '@stendar/relay-protocol';
import { z } from 'zod';

export const PAIRED_PHONE_PROTOCOL_VERSION = 1;

export {
  DecisionMaterialSchema,
  PAIRED_PHONE_LIST_LIMIT,
  PairedPhonePasskeySchema,
  RecentDecisionSchema,
  WaitingProposalSummarySchema,
  type DecisionMaterial,
  type PairedPhonePasskey,
  type RecentDecision,
  type WaitingProposalSummary,
};

const version = z.literal(PAIRED_PHONE_PROTOCOL_VERSION);
const RequestIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);

const RegisterPasskeySchema = PairedPhonePasskeySchema.extend({
  version,
  type: z.literal('register-passkey'),
  requestId: RequestIdSchema,
});

const PhoneRequestSchema = z.discriminatedUnion('type', [
  RegisterPasskeySchema,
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
]);
export type PhoneRequest = z.infer<typeof PhoneRequestSchema>;
export type PhoneRequestType = PhoneRequest['type'];

const PHONE_REQUEST_TYPES = new Set<string>(
  PhoneRequestSchema.options.map((option) => option.shape.type.value),
);

export const PAIRED_PHONE_ERROR_CODES = [
  'invalid-request',
  'unsupported-version',
  'unsupported-request',
  'not-found',
  'passkey-already-registered',
  'unavailable',
] as const;
export type PairedPhoneErrorCode = (typeof PAIRED_PHONE_ERROR_CODES)[number];

const RuntimeMessageSchema = z.discriminatedUnion('type', [
  z.strictObject({
    version,
    type: z.literal('mailbox-assignment'),
    deviceToken: RelayTokenSchema,
    runtimeTokenHash: RelayTokenHashSchema,
  }),
  z.strictObject({ version, type: z.literal('passkey-registered'), requestId: RequestIdSchema }),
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
  }),
  z.strictObject({
    version,
    type: z.literal('recent-decisions'),
    requestId: RequestIdSchema,
    decisions: z.array(RecentDecisionSchema).max(PAIRED_PHONE_LIST_LIMIT),
  }),
  z.strictObject({
    version,
    type: z.literal('error'),
    requestId: RequestIdSchema.nullable(),
    code: z.enum(PAIRED_PHONE_ERROR_CODES),
  }),
]);
export type RuntimeMessage = z.infer<typeof RuntimeMessageSchema>;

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
  const envelope = json.kind === 'json' ? EnvelopeSchema.safeParse(json.value) : undefined;
  const requestId = envelope?.success === true ? (envelope.data.requestId ?? null) : null;
  if (json.kind === 'invalid' || envelope?.success !== true) {
    return { kind: 'refusal', code: 'invalid-request', requestId };
  }
  if (envelope.data.version !== PAIRED_PHONE_PROTOCOL_VERSION) {
    return { kind: 'refusal', code: 'unsupported-version', requestId };
  }
  if (typeof envelope.data.type !== 'string' || !PHONE_REQUEST_TYPES.has(envelope.data.type)) {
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
  JSON.stringify(RuntimeMessageSchema.parse(message));
