import {
  PAIRING_CODE_FIELD_BYTES,
  PAIRING_CODE_URL_OFFSET,
  PAIRING_LINK_MAXIMUM_LENGTH,
  RELAY_URL_MAXIMUM_LENGTH,
  RELAY_URL_PATTERN,
  isLoopbackHost,
  relayPageUrl,
  relaySocketUrl,
} from '@stendar/control/contracts/relay-wire';
import {
  MailboxIdSchema,
  RelayTokenHashSchema,
  RelayTokenSchema,
  type MailboxId,
  type RelayToken,
  type RelayTokenHash,
} from '@stendar/relay-protocol';

export {
  PAIRING_LINK_MAXIMUM_LENGTH,
  RELAY_URL_MAXIMUM_LENGTH,
  RELAY_URL_PATTERN,
  isLoopbackHost,
  relayPageUrl,
  relaySocketUrl,
};

const PAIRING_CODE_VERSION = 1;
const FIELD_BYTES = PAIRING_CODE_FIELD_BYTES;
const URL_OFFSET = PAIRING_CODE_URL_OFFSET;
const PROLOGUE_LABEL = 'stendar-paired-phone-v1';

export interface PairingCode {
  readonly relayUrl: string;
  readonly deviceToken: RelayToken;
  readonly runtimeTokenHash: RelayTokenHash;
  readonly responderKey: Uint8Array;
  readonly pairingSecret: Uint8Array;
}

export type PairingCodeParse =
  | { readonly kind: 'pairing-code'; readonly code: PairingCode }
  | { readonly kind: 'invalid' | 'unsupported-version' };

const toBase64url = (bytes: Uint8Array): string =>
  btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '');

const fromBase64url = (text: string): Uint8Array | undefined => {
  if (!/^[A-Za-z0-9_-]*$/u.test(text) || text.length % 4 === 1) return undefined;
  const bytes = Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (character) =>
    character.charCodeAt(0),
  );
  return toBase64url(bytes) === text ? bytes : undefined;
};

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_BITS = 5;
const BYTE_BITS = 8;
const BASE32_MASK = (1 << BASE32_BITS) - 1;

const toBase32 = (bytes: Uint8Array): string => {
  let text = '';
  let buffer = 0;
  let held = 0;
  for (const byte of bytes) {
    buffer = (buffer << BYTE_BITS) | byte;
    held += BYTE_BITS;
    while (held >= BASE32_BITS) {
      held -= BASE32_BITS;
      text += BASE32_ALPHABET.charAt((buffer >> held) & BASE32_MASK);
    }
    buffer &= (1 << held) - 1;
  }
  return held === 0
    ? text
    : text + BASE32_ALPHABET.charAt((buffer << (BASE32_BITS - held)) & BASE32_MASK);
};

const fromBase32 = (text: string): Uint8Array | undefined => {
  if (!/^[A-Z2-7]*$/u.test(text)) return undefined;
  const bytes = new Uint8Array(Math.floor((text.length * BASE32_BITS) / BYTE_BITS));
  let buffer = 0;
  let held = 0;
  let written = 0;
  for (const character of text) {
    buffer = (buffer << BASE32_BITS) | BASE32_ALPHABET.indexOf(character);
    held += BASE32_BITS;
    if (held >= BYTE_BITS) {
      held -= BYTE_BITS;
      bytes[written] = (buffer >> held) & 0xff;
      written += 1;
    }
    buffer &= (1 << held) - 1;
  }
  return toBase32(bytes) === text ? bytes : undefined;
};

const decodeField = (text: string): Uint8Array => {
  const bytes = fromBase64url(text);
  if (bytes?.length !== FIELD_BYTES) throw new RangeError('a pairing code field is 32 bytes');
  return bytes;
};

export const encodePairingCode = (code: PairingCode): string => {
  if (code.responderKey.length !== FIELD_BYTES || code.pairingSecret.length !== FIELD_BYTES) {
    throw new RangeError('a pairing code key and secret are 32 bytes each');
  }
  relayPageUrl(code.relayUrl);
  const url = new TextEncoder().encode(code.relayUrl);
  const bytes = new Uint8Array(URL_OFFSET + url.length);
  bytes[0] = PAIRING_CODE_VERSION;
  bytes.set(decodeField(code.deviceToken), 1);
  bytes.set(decodeField(code.runtimeTokenHash), 1 + FIELD_BYTES);
  bytes.set(code.responderKey, 1 + FIELD_BYTES * 2);
  bytes.set(code.pairingSecret, 1 + FIELD_BYTES * 3);
  bytes.set(url, URL_OFFSET);
  return toBase32(bytes);
};

export const parsePairingCode = (text: string): PairingCodeParse => {
  const bytes = fromBase32(text);
  if (bytes === undefined || bytes.length === 0) return { kind: 'invalid' };
  if (bytes[0] !== PAIRING_CODE_VERSION) return { kind: 'unsupported-version' };
  if (bytes.length <= URL_OFFSET || bytes.length > URL_OFFSET + RELAY_URL_MAXIMUM_LENGTH) {
    return { kind: 'invalid' };
  }
  const field = (index: number): Uint8Array =>
    bytes.slice(1 + FIELD_BYTES * index, 1 + FIELD_BYTES * (index + 1));
  const relayUrl = new TextDecoder('utf-8', { fatal: false }).decode(bytes.slice(URL_OFFSET));
  const deviceToken = RelayTokenSchema.safeParse(toBase64url(field(0)));
  const runtimeTokenHash = RelayTokenHashSchema.safeParse(toBase64url(field(1)));
  if (relaySocketUrl(relayUrl) === undefined || !deviceToken.success || !runtimeTokenHash.success) {
    return { kind: 'invalid' };
  }
  return {
    kind: 'pairing-code',
    code: {
      relayUrl,
      deviceToken: deviceToken.data,
      runtimeTokenHash: runtimeTokenHash.data,
      responderKey: field(2),
      pairingSecret: field(3),
    },
  };
};

export const pairingLink = (code: PairingCode): string =>
  `${relayPageUrl(code.relayUrl)}#${encodePairingCode(code)}`;

export const parsePairingLink = (link: string): PairingCodeParse => {
  if (!URL.canParse(link)) return { kind: 'invalid' };
  return parsePairingCode(new URL(link).hash.slice(1));
};

export const pairedPhonePrologue = (mailboxId: MailboxId): Uint8Array =>
  new TextEncoder().encode(`${PROLOGUE_LABEL}:${MailboxIdSchema.parse(mailboxId)}`);
