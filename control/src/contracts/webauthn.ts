import { z } from 'zod';
import { parseJsonAnySpelling } from './canonical-json.js';
import { WEBAUTHN_ES256_ALGORITHM } from './paired-phone.js';

export const WEBAUTHN_REJECTIONS = [
  'malformed',
  'type_mismatch',
  'origin_mismatch',
  'challenge_mismatch',
  'rp_id_mismatch',
  'user_not_present',
  'user_not_verified',
  'algorithm_unsupported',
  'credential_mismatch',
  'signature_invalid',
  'counter_not_increasing',
] as const;

export type WebAuthnRejection = (typeof WEBAUTHN_REJECTIONS)[number];

export interface WebAuthnRegistration {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly attestationObject: string;
}

export interface WebAuthnAssertion {
  readonly credentialId: string;
  readonly clientDataJSON: string;
  readonly authenticatorData: string;
  readonly signature: string;
}

export interface WebAuthnCredential {
  readonly credentialId: string;
  readonly publicKey: string;
  readonly algorithm: number;
  readonly signCount: number;
}

export type WebAuthnRegistrationCheck =
  | { readonly kind: 'verified'; readonly credential: WebAuthnCredential }
  | { readonly kind: 'rejected'; readonly reason: WebAuthnRejection };

export type WebAuthnAssertionCheck =
  | { readonly kind: 'verified'; readonly signCount: number }
  | { readonly kind: 'rejected'; readonly reason: WebAuthnRejection };

const BASE64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const base64urlValues = new Map(
  [...BASE64URL_ALPHABET].map((character, index) => [character, index] as const),
);

export const decodeBase64url = (text: string): Uint8Array<ArrayBuffer> | null => {
  if (text.length % 4 === 1) return null;
  const bytes = new Uint8Array(Math.floor((text.length * 3) / 4));
  let written = 0;
  let accumulator = 0;
  let bits = 0;
  for (const character of text) {
    const value = base64urlValues.get(character);
    if (value === undefined) return null;
    accumulator = ((accumulator << 6) | value) & 0xff_ffff;
    bits += 6;
    if (bits < 8) continue;
    bits -= 8;
    bytes[written] = (accumulator >> bits) & 0xff;
    written += 1;
  }
  return (accumulator & ((1 << bits) - 1)) === 0 ? bytes.subarray(0, written) : null;
};

export const encodeBase64url = (bytes: Uint8Array): string => {
  let text = '';
  for (let at = 0; at < bytes.length; at += 3) {
    const first = bytes[at] ?? 0;
    const second = bytes[at + 1];
    const third = bytes[at + 2];
    text += BASE64URL_ALPHABET[first >> 2];
    text += BASE64URL_ALPHABET[((first & 0x03) << 4) | ((second ?? 0) >> 4)];
    if (second === undefined) break;
    text += BASE64URL_ALPHABET[((second & 0x0f) << 2) | ((third ?? 0) >> 6)];
    if (third === undefined) break;
    text += BASE64URL_ALPHABET[third & 0x3f];
  }
  return text;
};

type CborValue = number | string | Uint8Array | readonly CborValue[] | CborMap;

interface CborMap {
  readonly kind: 'map';
  readonly entries: ReadonlyMap<number | string, CborValue>;
}

interface CborRead {
  readonly value: CborValue;
  readonly end: number;
}

const CBOR_MAXIMUM_DEPTH = 8;
const CBOR_MAXIMUM_LENGTH = 1 << 16;

const cborLength = (
  bytes: Uint8Array,
  at: number,
): { readonly length: number; readonly end: number } | null => {
  const initial = bytes[at];
  if (initial === undefined) return null;
  const additional = initial & 0x1f;
  if (additional < 24) return { length: additional, end: at + 1 };
  if (additional === 24) {
    const first = bytes[at + 1];
    return first === undefined || first < 24 ? null : { length: first, end: at + 2 };
  }
  if (additional === 25) {
    const first = bytes[at + 1];
    const second = bytes[at + 2];
    if (first === undefined || second === undefined) return null;
    const length = (first << 8) | second;
    return length < 0x100 ? null : { length, end: at + 3 };
  }
  if (additional === 26) {
    const read = bytes.subarray(at + 1, at + 5);
    if (read.length !== 4) return null;
    const length =
      ((read[0] ?? 0) << 24) | ((read[1] ?? 0) << 16) | ((read[2] ?? 0) << 8) | (read[3] ?? 0);
    return length < 0x10000 || length < 0 ? null : { length, end: at + 5 };
  }
  return null;
};

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

type Utf8Read = { readonly kind: 'text'; readonly text: string } | { readonly kind: 'not-utf8' };

const notUtf8: Utf8Read = { kind: 'not-utf8' };

const utf8Text = (bytes: Uint8Array): Utf8Read => {
  try {
    return { kind: 'text', text: utf8Decoder.decode(bytes) };
  } catch {
    return notUtf8;
  }
};

const readCbor = (bytes: Uint8Array, at: number, depth: number): CborRead | null => {
  if (depth > CBOR_MAXIMUM_DEPTH) return null;
  const initial = bytes[at];
  if (initial === undefined) return null;
  const major = initial >> 5;
  const head = cborLength(bytes, at);
  if (head === null) return null;
  const { length, end } = head;
  if (major === 0) return { value: length, end };
  if (major === 1) return { value: -length - 1, end };
  if (major === 2 || major === 3) {
    if (length > CBOR_MAXIMUM_LENGTH || end + length > bytes.length) return null;
    const body = bytes.subarray(end, end + length);
    if (major === 2) return { value: body, end: end + length };
    const text = utf8Text(body);
    return text.kind === 'text' ? { value: text.text, end: end + length } : null;
  }
  if (major === 4) {
    if (length > CBOR_MAXIMUM_LENGTH) return null;
    const items: CborValue[] = [];
    let cursor = end;
    for (let index = 0; index < length; index += 1) {
      const item = readCbor(bytes, cursor, depth + 1);
      if (item === null) return null;
      items.push(item.value);
      cursor = item.end;
    }
    return { value: items, end: cursor };
  }
  if (major === 5) {
    if (length > CBOR_MAXIMUM_LENGTH) return null;
    const entries = new Map<number | string, CborValue>();
    let cursor = end;
    for (let index = 0; index < length; index += 1) {
      const key = readCbor(bytes, cursor, depth + 1);
      if (key === null || !(typeof key.value === 'number' || typeof key.value === 'string')) {
        return null;
      }
      if (entries.has(key.value)) return null;
      const item = readCbor(bytes, key.end, depth + 1);
      if (item === null) return null;
      entries.set(key.value, item.value);
      cursor = item.end;
    }
    return { value: { kind: 'map', entries }, end: cursor };
  }
  return null;
};

export const decodeCbor = (bytes: Uint8Array): CborValue | null => {
  const read = readCbor(bytes, 0, 0);
  return read === null || read.end !== bytes.length ? null : read.value;
};

const cborMap = (value: CborValue | undefined): ReadonlyMap<number | string, CborValue> | null => {
  if (typeof value !== 'object' || value === null) return null;
  return 'kind' in value && value.kind === 'map' ? value.entries : null;
};

const cborBytes = (value: CborValue | undefined): Uint8Array | null =>
  value instanceof Uint8Array ? value : null;

const USER_PRESENT_FLAG = 0x01;
const USER_VERIFIED_FLAG = 0x04;
const ATTESTED_CREDENTIAL_DATA_FLAG = 0x40;
const EXTENSION_DATA_FLAG = 0x80;
const ATTESTATION_FORMAT_NONE = 'none';
const AUTHENTICATOR_DATA_HEAD_BYTES = 37;
const COSE_KEY_TYPE = 1;
const COSE_ALGORITHM = 3;
const COSE_CURVE = -1;
const COSE_X = -2;
const COSE_Y = -3;
const COSE_KEY_TYPE_EC2 = 2;
const COSE_CURVE_P256 = 1;
const EC_COORDINATE_BYTES = 32;

const P256_SPKI_PREFIX = Uint8Array.of(
  0x30,
  0x59,
  0x30,
  0x13,
  0x06,
  0x07,
  0x2a,
  0x86,
  0x48,
  0xce,
  0x3d,
  0x02,
  0x01,
  0x06,
  0x08,
  0x2a,
  0x86,
  0x48,
  0xce,
  0x3d,
  0x03,
  0x01,
  0x07,
  0x03,
  0x42,
  0x00,
  0x04,
);

const joinBytes = (...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
};

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let at = 0; at < left.length; at += 1) difference |= (left[at] ?? 0) ^ (right[at] ?? 0);
  return difference === 0;
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

interface AuthenticatorData {
  readonly rpIdHash: Uint8Array;
  readonly flags: number;
  readonly signCount: number;
  readonly bytes: Uint8Array;
}

const readAuthenticatorData = (bytes: Uint8Array): AuthenticatorData | null => {
  if (bytes.length < AUTHENTICATOR_DATA_HEAD_BYTES) return null;
  const counter = bytes.subarray(33, 37);
  return {
    rpIdHash: bytes.subarray(0, 32),
    flags: bytes[32] ?? 0,
    signCount:
      ((counter[0] ?? 0) * 0x100_0000 +
        (counter[1] ?? 0) * 0x1_0000 +
        (counter[2] ?? 0) * 0x100 +
        (counter[3] ?? 0)) >>>
      0,
    bytes,
  };
};

const ClientDataSchema = z.object({
  type: z.string(),
  challenge: z.string(),
  origin: z.string(),
  crossOrigin: z.boolean().optional(),
});

type ClientData = z.infer<typeof ClientDataSchema>;

type ClientDataRead =
  | { readonly kind: 'client-data'; readonly clientData: ClientData }
  | { readonly kind: 'malformed' };

const malformedClientData: ClientDataRead = { kind: 'malformed' };

const readClientData = (bytes: Uint8Array): ClientDataRead => {
  const text = utf8Text(bytes);
  if (text.kind === 'not-utf8') return malformedClientData;
  let parsed: unknown;
  try {
    parsed = parseJsonAnySpelling(text.text);
  } catch (cause) {
    if (cause instanceof SyntaxError) return malformedClientData;
    throw cause;
  }
  const read = ClientDataSchema.safeParse(parsed);
  return read.success ? { kind: 'client-data', clientData: read.data } : malformedClientData;
};

const rejected = (
  reason: WebAuthnRejection,
): { readonly kind: 'rejected'; readonly reason: WebAuthnRejection } => ({
  kind: 'rejected',
  reason,
});

export const relyingPartyIdOfOrigin = (origin: string): string | null =>
  URL.canParse(origin) ? new URL(origin).hostname : null;

const checkClientData = async (input: {
  readonly clientData: ClientData;
  readonly expectedType: 'webauthn.create' | 'webauthn.get';
  readonly expectedChallenge: string;
  readonly expectedOrigin: string;
  readonly rpIdHash: Uint8Array;
  readonly flags: number;
}): Promise<WebAuthnRejection | null> => {
  if (input.clientData.type !== input.expectedType) return 'type_mismatch';
  if (input.clientData.origin !== input.expectedOrigin) return 'origin_mismatch';
  if (input.clientData.crossOrigin === true) return 'origin_mismatch';
  const issued = decodeBase64url(input.expectedChallenge);
  const presented = decodeBase64url(input.clientData.challenge);
  if (issued === null || presented === null || !sameBytes(issued, presented)) {
    return 'challenge_mismatch';
  }
  const relyingPartyId = relyingPartyIdOfOrigin(input.expectedOrigin);
  if (relyingPartyId === null) return 'origin_mismatch';
  const expectedRpIdHash = await sha256(new TextEncoder().encode(relyingPartyId));
  if (!sameBytes(expectedRpIdHash, input.rpIdHash)) return 'rp_id_mismatch';
  if ((input.flags & USER_PRESENT_FLAG) === 0) return 'user_not_present';
  if ((input.flags & USER_VERIFIED_FLAG) === 0) return 'user_not_verified';
  return null;
};

const credentialPublicKey = (
  cose: ReadonlyMap<number | string, CborValue>,
):
  | { readonly publicKey: Uint8Array<ArrayBuffer>; readonly algorithm: number }
  | WebAuthnRejection => {
  const algorithm = cose.get(COSE_ALGORITHM);
  if (typeof algorithm !== 'number') return 'malformed';
  if (algorithm !== WEBAUTHN_ES256_ALGORITHM) return 'algorithm_unsupported';
  if (cose.get(COSE_KEY_TYPE) !== COSE_KEY_TYPE_EC2) return 'algorithm_unsupported';
  if (cose.get(COSE_CURVE) !== COSE_CURVE_P256) return 'algorithm_unsupported';
  const x = cborBytes(cose.get(COSE_X));
  const y = cborBytes(cose.get(COSE_Y));
  if (x?.length !== EC_COORDINATE_BYTES || y?.length !== EC_COORDINATE_BYTES) return 'malformed';
  return { publicKey: joinBytes(P256_SPKI_PREFIX, x, y), algorithm };
};

const derInteger = (value: Uint8Array): Uint8Array | null => {
  const first = value[0];
  if (first === undefined) return null;
  if ((first & 0x80) !== 0) return null;
  if (first !== 0) return value;
  const second = value[1];
  if (second === undefined || (second & 0x80) === 0) return null;
  return value.subarray(1);
};

const derSignatureToRaw = (signature: Uint8Array): Uint8Array<ArrayBuffer> | null => {
  if (signature[0] !== 0x30) return null;
  const bodyLength = signature[1];
  if (bodyLength === undefined || bodyLength > 0x7f || signature.length !== bodyLength + 2) {
    return null;
  }
  const raw = new Uint8Array(EC_COORDINATE_BYTES * 2);
  let at = 2;
  for (const half of [0, 1]) {
    if (signature[at] !== 0x02) return null;
    const length = signature[at + 1];
    if (length === undefined || length === 0 || length > EC_COORDINATE_BYTES + 1) return null;
    const value = signature.subarray(at + 2, at + 2 + length);
    if (value.length !== length) return null;
    const trimmed = derInteger(value);
    if (trimmed === null || trimmed.length > EC_COORDINATE_BYTES) return null;
    if (trimmed.every((byte) => byte === 0)) return null;
    raw.set(trimmed, half * EC_COORDINATE_BYTES + (EC_COORDINATE_BYTES - trimmed.length));
    at += 2 + length;
  }
  return at === signature.length ? raw : null;
};

const importVerifyingKey = async (
  publicKey: Uint8Array<ArrayBuffer>,
): Promise<Awaited<ReturnType<typeof crypto.subtle.importKey>> | null> =>
  crypto.subtle
    .importKey('spki', publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
    .catch(() => null);

const verifySignature = async (input: {
  readonly publicKey: Uint8Array<ArrayBuffer>;
  readonly signature: Uint8Array;
  readonly signed: Uint8Array<ArrayBuffer>;
}): Promise<'verified' | 'signature_invalid' | 'malformed'> => {
  const key = await importVerifyingKey(input.publicKey);
  if (key === null) return 'malformed';
  const raw = derSignatureToRaw(input.signature);
  if (raw === null) return 'signature_invalid';
  const verified = await crypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    raw,
    input.signed,
  );
  return verified ? 'verified' : 'signature_invalid';
};

export const verifyWebAuthnRegistration = async (input: {
  readonly registration: WebAuthnRegistration;
  readonly expectedChallenge: string;
  readonly expectedOrigin: string;
}): Promise<WebAuthnRegistrationCheck> => {
  const { registration } = input;
  const clientDataBytes = decodeBase64url(registration.clientDataJSON);
  const attestationBytes = decodeBase64url(registration.attestationObject);
  if (clientDataBytes === null || attestationBytes === null) return rejected('malformed');
  const clientData = readClientData(clientDataBytes);
  const attestation = cborMap(decodeCbor(attestationBytes) ?? undefined);
  const authenticatorBytes = cborBytes(attestation?.get('authData'));
  if (clientData.kind === 'malformed' || authenticatorBytes === null) return rejected('malformed');
  if (attestation?.get('fmt') !== ATTESTATION_FORMAT_NONE) return rejected('malformed');
  const authenticator = readAuthenticatorData(authenticatorBytes);
  if (authenticator === null) return rejected('malformed');
  const refusal = await checkClientData({
    clientData: clientData.clientData,
    expectedType: 'webauthn.create',
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: input.expectedOrigin,
    rpIdHash: authenticator.rpIdHash,
    flags: authenticator.flags,
  });
  if (refusal !== null) return rejected(refusal);
  if ((authenticator.flags & ATTESTED_CREDENTIAL_DATA_FLAG) === 0) return rejected('malformed');
  const attested = authenticatorBytes.subarray(AUTHENTICATOR_DATA_HEAD_BYTES);
  if (attested.length < 18) return rejected('malformed');
  const credentialIdLength = ((attested[16] ?? 0) << 8) | (attested[17] ?? 0);
  const credentialIdBytes = attested.subarray(18, 18 + credentialIdLength);
  if (credentialIdBytes.length !== credentialIdLength) return rejected('malformed');
  const presentedCredentialId = decodeBase64url(registration.credentialId);
  if (presentedCredentialId === null || !sameBytes(presentedCredentialId, credentialIdBytes)) {
    return rejected('credential_mismatch');
  }
  const cose = readCbor(attested, 18 + credentialIdLength, 0);
  const coseEntries = cose === null ? null : cborMap(cose.value);
  if (cose === null || coseEntries === null) return rejected('malformed');
  if ((authenticator.flags & EXTENSION_DATA_FLAG) === 0 && cose.end !== attested.length) {
    return rejected('malformed');
  }
  const key = credentialPublicKey(coseEntries);
  if (typeof key === 'string') return rejected(key);
  if ((await importVerifyingKey(key.publicKey)) === null) return rejected('malformed');
  return {
    kind: 'verified',
    credential: {
      credentialId: registration.credentialId,
      publicKey: encodeBase64url(key.publicKey),
      algorithm: key.algorithm,
      signCount: authenticator.signCount,
    },
  };
};

export const signCountAdvances = (stored: number, presented: number): boolean =>
  (stored === 0 && presented === 0) || presented > stored;

export const verifyWebAuthnAssertion = async (input: {
  readonly assertion: WebAuthnAssertion;
  readonly expectedChallenge: string;
  readonly expectedOrigin: string;
  readonly credential: WebAuthnCredential;
}): Promise<WebAuthnAssertionCheck> => {
  const { assertion, credential } = input;
  if (assertion.credentialId !== credential.credentialId) return rejected('credential_mismatch');
  if (credential.algorithm !== WEBAUTHN_ES256_ALGORITHM) return rejected('algorithm_unsupported');
  const clientDataBytes = decodeBase64url(assertion.clientDataJSON);
  const authenticatorBytes = decodeBase64url(assertion.authenticatorData);
  const signature = decodeBase64url(assertion.signature);
  const publicKey = decodeBase64url(credential.publicKey);
  if (
    clientDataBytes === null ||
    authenticatorBytes === null ||
    signature === null ||
    publicKey === null
  ) {
    return rejected('malformed');
  }
  const clientData = readClientData(clientDataBytes);
  const authenticator = readAuthenticatorData(authenticatorBytes);
  if (clientData.kind === 'malformed' || authenticator === null) return rejected('malformed');
  const refusal = await checkClientData({
    clientData: clientData.clientData,
    expectedType: 'webauthn.get',
    expectedChallenge: input.expectedChallenge,
    expectedOrigin: input.expectedOrigin,
    rpIdHash: authenticator.rpIdHash,
    flags: authenticator.flags,
  });
  if (refusal !== null) return rejected(refusal);
  if (!signCountAdvances(credential.signCount, authenticator.signCount)) {
    return rejected('counter_not_increasing');
  }
  const signed = joinBytes(authenticatorBytes, await sha256(clientDataBytes));
  const verified = await verifySignature({ publicKey, signature, signed });
  return verified === 'verified'
    ? { kind: 'verified', signCount: authenticator.signCount }
    : rejected(verified);
};
