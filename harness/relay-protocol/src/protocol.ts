import { z } from 'zod';

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_PATH = '/relay';

const MAILBOX_LABEL = new TextEncoder().encode('stendar-relay-mailbox-v1');
export const BYTES_32_BASE64URL = /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u;

export const RelayTokenSchema = z.string().regex(BYTES_32_BASE64URL).brand<'RelayToken'>();
export type RelayToken = z.infer<typeof RelayTokenSchema>;
export const RelayTokenHashSchema = z.string().regex(BYTES_32_BASE64URL).brand<'RelayTokenHash'>();
export type RelayTokenHash = z.infer<typeof RelayTokenHashSchema>;
export const MailboxIdSchema = z.string().regex(BYTES_32_BASE64URL).brand<'MailboxId'>();
export type MailboxId = z.infer<typeof MailboxIdSchema>;

export const RelayRoleSchema = z.enum(['runtime', 'device']);
export type RelayRole = z.infer<typeof RelayRoleSchema>;

const toBase64url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');

const fromBase64url = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0),
  );

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> =>
  new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));

export const createRelayToken = (): RelayToken =>
  RelayTokenSchema.parse(toBase64url(globalThis.crypto.getRandomValues(new Uint8Array(32))));

export const hashRelayToken = async (token: RelayToken): Promise<RelayTokenHash> =>
  RelayTokenHashSchema.parse(toBase64url(await sha256(fromBase64url(token))));

export const deriveMailboxId = async (hashes: {
  readonly runtimeTokenHash: RelayTokenHash;
  readonly deviceTokenHash: RelayTokenHash;
}): Promise<MailboxId> => {
  const runtime = fromBase64url(hashes.runtimeTokenHash);
  const device = fromBase64url(hashes.deviceTokenHash);
  const input = new Uint8Array(MAILBOX_LABEL.length + runtime.length + device.length);
  input.set(MAILBOX_LABEL, 0);
  input.set(runtime, MAILBOX_LABEL.length);
  input.set(device, MAILBOX_LABEL.length + runtime.length);
  return MailboxIdSchema.parse(toBase64url(await sha256(input)));
};

const RelayRoutingKeySchema = z
  .string()
  .regex(/^[0-9a-f]$/u)
  .brand<'RelayRoutingKey'>();
export type RelayRoutingKey = z.infer<typeof RelayRoutingKeySchema>;

const ROUTING_KEY_PREFIX = '?r=';

export const mailboxRoutingKey = (mailboxId: MailboxId): RelayRoutingKey => {
  const [first = 0] = fromBase64url(mailboxId);
  return RelayRoutingKeySchema.parse((first >> 4).toString(16));
};

export type RelayRoutingKeyReading =
  | { readonly kind: 'key'; readonly key: RelayRoutingKey }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' };

export const readRelayRoutingKey = (query: string): RelayRoutingKeyReading => {
  if (query === '') return { kind: 'missing' };
  if (!query.startsWith(ROUTING_KEY_PREFIX)) return { kind: 'invalid' };
  const key = RelayRoutingKeySchema.safeParse(query.slice(ROUTING_KEY_PREFIX.length));
  return key.success ? { kind: 'key', key: key.data } : { kind: 'invalid' };
};

export const RelayAdmissionValueSchema = z.string().min(1).max(1_024);

const registrationFields = {
  type: z.literal('register'),
  version: z.literal(RELAY_PROTOCOL_VERSION),
  mailboxId: MailboxIdSchema,
  token: RelayTokenSchema,
  peerTokenHash: RelayTokenHashSchema,
};

const RelayRegistrationSchema = z.discriminatedUnion('role', [
  z.strictObject({
    ...registrationFields,
    role: z.literal('runtime'),
    admission: RelayAdmissionValueSchema.optional(),
  }),
  z.strictObject({ ...registrationFields, role: z.literal('device') }),
]);
export type RelayRegistration = z.infer<typeof RelayRegistrationSchema>;

const RelayConnectionUrlSchema = z.string().brand<'RelayConnectionUrl'>();
export type RelayConnectionUrl = z.infer<typeof RelayConnectionUrlSchema>;

export const relayConnectionUrl = (
  relayUrl: string,
  registration: Pick<RelayRegistration, 'mailboxId'>,
): RelayConnectionUrl => {
  const url = new URL(relayUrl);
  url.search = `${ROUTING_KEY_PREFIX}${mailboxRoutingKey(registration.mailboxId)}`;
  return RelayConnectionUrlSchema.parse(url.href);
};

export const registrationMailboxId = async (
  registration: Pick<RelayRegistration, 'role' | 'token' | 'peerTokenHash'>,
): Promise<MailboxId> => {
  const ownTokenHash = await hashRelayToken(registration.token);
  return deriveMailboxId(
    registration.role === 'runtime'
      ? { runtimeTokenHash: ownTokenHash, deviceTokenHash: registration.peerTokenHash }
      : { runtimeTokenHash: registration.peerTokenHash, deviceTokenHash: ownTokenHash },
  );
};

const parseJson = (
  text: string,
): { readonly kind: 'json'; readonly value: unknown } | { readonly kind: 'invalid' } => {
  try {
    return { kind: 'json', value: JSON.parse(text) };
  } catch (cause) {
    if (cause instanceof SyntaxError) return { kind: 'invalid' };
    throw cause;
  }
};

const VersionedMessageSchema = z.object({ type: z.literal('register'), version: z.unknown() });

export const parseRelayClientMessage = (
  text: string,
):
  | { readonly kind: 'registration'; readonly registration: RelayRegistration }
  | { readonly kind: 'refusal'; readonly code: 'INVALID_MESSAGE' | 'UNSUPPORTED_VERSION' } => {
  const json = parseJson(text);
  if (json.kind === 'invalid') return { kind: 'refusal', code: 'INVALID_MESSAGE' };
  const registration = RelayRegistrationSchema.safeParse(json.value);
  if (registration.success) return { kind: 'registration', registration: registration.data };
  const versioned = VersionedMessageSchema.safeParse(json.value);
  return {
    kind: 'refusal',
    code:
      versioned.success && versioned.data.version !== RELAY_PROTOCOL_VERSION
        ? 'UNSUPPORTED_VERSION'
        : 'INVALID_MESSAGE',
  };
};

export const RelayRefusalCodeSchema = z.enum([
  'INVALID_MESSAGE',
  'UNSUPPORTED_VERSION',
  'MAILBOX_MISMATCH',
  'MAILBOX_NOT_OPEN',
  'ADMISSION_REFUSED',
  'REGISTRATION_TIMEOUT',
  'IDLE_TIMEOUT',
  'RATE_LIMITED',
  'REPLACED',
]);
export type RelayRefusalCode = z.infer<typeof RelayRefusalCodeSchema>;

export const RELAY_REFUSAL_CLOSE_CODES = {
  INVALID_MESSAGE: 4_000,
  UNSUPPORTED_VERSION: 4_001,
  MAILBOX_MISMATCH: 4_002,
  MAILBOX_NOT_OPEN: 4_003,
  ADMISSION_REFUSED: 4_004,
  REGISTRATION_TIMEOUT: 4_005,
  IDLE_TIMEOUT: 4_006,
  RATE_LIMITED: 4_007,
  REPLACED: 4_008,
} as const satisfies Record<RelayRefusalCode, number>;

export const RelayErrorCodeSchema = z.enum(['PEER_OFFLINE', ...RelayRefusalCodeSchema.options]);
export type RelayErrorCode = z.infer<typeof RelayErrorCodeSchema>;

const PeerStateSchema = z.enum(['online', 'offline']);
export type RelayPeerState = z.infer<typeof PeerStateSchema>;

const RelayNoticeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('registered'), peer: PeerStateSchema }),
  z.strictObject({ type: z.literal('peer'), peer: PeerStateSchema }),
  z.strictObject({ type: z.literal('error'), code: RelayErrorCodeSchema }),
]);
export type RelayNotice = z.infer<typeof RelayNoticeSchema>;

export const relayNoticeText = (notice: RelayNotice): string => JSON.stringify(notice);

export const parseRelayNotice = (
  text: string,
): { readonly kind: 'notice'; readonly notice: RelayNotice } | { readonly kind: 'invalid' } => {
  const json = parseJson(text);
  if (json.kind === 'invalid') return json;
  const notice = RelayNoticeSchema.safeParse(json.value);
  return notice.success ? { kind: 'notice', notice: notice.data } : { kind: 'invalid' };
};

export const createRelayRegistration = async (
  input:
    | {
        readonly role: 'runtime';
        readonly token: RelayToken;
        readonly peerTokenHash: RelayTokenHash;
        readonly admission?: string;
      }
    | {
        readonly role: 'device';
        readonly token: RelayToken;
        readonly peerTokenHash: RelayTokenHash;
      },
): Promise<RelayRegistration> =>
  RelayRegistrationSchema.parse({
    type: 'register',
    version: RELAY_PROTOCOL_VERSION,
    mailboxId: await registrationMailboxId(input),
    ...input,
  });
