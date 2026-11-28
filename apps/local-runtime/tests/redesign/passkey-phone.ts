import {
  WEBAUTHN_ES256_ALGORITHM,
  type PasskeyAssertion,
  type PasskeyRegistration,
} from '@stendar/control/contracts/paired-phone';

export const USER_PRESENT_FLAG = 0x01;
export const USER_VERIFIED_FLAG = 0x04;
export const ATTESTED_CREDENTIAL_DATA_FLAG = 0x40;

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

export const base64url = (bytes: Uint8Array): string => {
  let text = '';
  for (let at = 0; at < bytes.length; at += 3) {
    const first = bytes[at] ?? 0;
    const second = bytes[at + 1];
    const third = bytes[at + 2];
    text += ALPHABET[first >> 2];
    text += ALPHABET[((first & 0x03) << 4) | ((second ?? 0) >> 4)];
    if (second === undefined) break;
    text += ALPHABET[((second & 0x0f) << 2) | ((third ?? 0) >> 6)];
    if (third === undefined) break;
    text += ALPHABET[third & 0x3f];
  }
  return text;
};

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

const concat = (...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

const head = (major: number, value: number): Uint8Array<ArrayBuffer> => {
  if (value < 24) return Uint8Array.of((major << 5) | value);
  if (value < 0x100) return Uint8Array.of((major << 5) | 24, value);
  return Uint8Array.of((major << 5) | 25, value >> 8, value & 0xff);
};

type CborItem = number | string | Uint8Array | ReadonlyMap<number | string, CborItem>;

const cbor = (item: CborItem): Uint8Array<ArrayBuffer> => {
  if (typeof item === 'number') return item < 0 ? head(1, -item - 1) : head(0, item);
  if (typeof item === 'string') return concat(head(3, utf8(item).length), utf8(item));
  if (item instanceof Uint8Array) return concat(head(2, item.length), item);
  const entries = [...item.entries()];
  return concat(
    head(5, entries.length),
    ...entries.map(([key, value]) => concat(cbor(key), cbor(value))),
  );
};

export interface PhoneAuthenticator {
  readonly credentialId: string;
  readonly registration: (input: {
    readonly challenge: string;
    readonly origin: string;
    readonly relyingPartyId: string;
    readonly flags?: number | undefined;
    readonly type?: string | undefined;
    readonly algorithm?: number | undefined;
  }) => Promise<PasskeyRegistration>;
  readonly assertion: (input: {
    readonly challenge: string;
    readonly origin: string;
    readonly relyingPartyId: string;
    readonly flags?: number | undefined;
    readonly type?: string | undefined;
    readonly signCount?: number | undefined;
  }) => Promise<PasskeyAssertion>;
}

const clientData = (input: {
  readonly type: string;
  readonly challenge: string;
  readonly origin: string;
}): Uint8Array<ArrayBuffer> => utf8(JSON.stringify({ ...input, crossOrigin: false }));

const authenticatorData = async (input: {
  readonly relyingPartyId: string;
  readonly flags: number;
  readonly signCount: number;
  readonly attested?: { readonly credentialId: Uint8Array; readonly coseKey: Uint8Array };
}): Promise<Uint8Array<ArrayBuffer>> => {
  const counter = new Uint8Array(4);
  new DataView(counter.buffer).setUint32(0, input.signCount, false);
  const start = concat(
    await sha256(utf8(input.relyingPartyId)),
    Uint8Array.of(input.flags),
    counter,
  );
  if (input.attested === undefined) return start;
  const length = new Uint8Array(2);
  new DataView(length.buffer).setUint16(0, input.attested.credentialId.length, false);
  return concat(
    start,
    new Uint8Array(16),
    length,
    input.attested.credentialId,
    input.attested.coseKey,
  );
};

const derSignature = async (
  key: Awaited<ReturnType<typeof crypto.subtle.importKey>>,
  signed: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array<ArrayBuffer>> => {
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, signed),
  );
  const integer = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
    let at = 0;
    while (at < bytes.length - 1 && bytes[at] === 0) at += 1;
    const trimmed = bytes.subarray(at);
    const body = (trimmed[0] ?? 0) >= 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
    return concat(Uint8Array.of(0x02, body.length), body);
  };
  const body = concat(integer(raw.subarray(0, 32)), integer(raw.subarray(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
};

export const newPhoneAuthenticator = async (
  options: { readonly label?: number } = {},
): Promise<PhoneAuthenticator> => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const coordinate = (text: string | undefined): Uint8Array<ArrayBuffer> => {
    const padded = (text ?? '').replaceAll('-', '+').replaceAll('_', '/');
    return Uint8Array.from(
      atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '=')),
      (character) => character.charCodeAt(0),
    );
  };
  const credentialIdBytes = Uint8Array.from(
    { length: 16 },
    (_, index) => index + 1 + (options.label ?? 0),
  );
  const credentialId = base64url(credentialIdBytes);
  let signCount = 0;
  return {
    credentialId,
    registration: async (input) => ({
      credentialId,
      clientDataJSON: base64url(
        clientData({
          type: input.type ?? 'webauthn.create',
          challenge: input.challenge,
          origin: input.origin,
        }),
      ),
      attestationObject: base64url(
        cbor(
          new Map<number | string, CborItem>([
            ['fmt', 'none'],
            ['attStmt', new Map<number | string, CborItem>()],
            [
              'authData',
              await authenticatorData({
                relyingPartyId: input.relyingPartyId,
                flags:
                  input.flags ??
                  USER_PRESENT_FLAG | USER_VERIFIED_FLAG | ATTESTED_CREDENTIAL_DATA_FLAG,
                signCount: 0,
                attested: {
                  credentialId: credentialIdBytes,
                  coseKey: cbor(
                    new Map<number | string, CborItem>([
                      [1, 2],
                      [3, input.algorithm ?? WEBAUTHN_ES256_ALGORITHM],
                      [-1, 1],
                      [-2, coordinate(jwk.x)],
                      [-3, coordinate(jwk.y)],
                    ]),
                  ),
                },
              }),
            ],
          ]),
        ),
      ),
    }),
    assertion: async (input) => {
      signCount += 1;
      const data = await authenticatorData({
        relyingPartyId: input.relyingPartyId,
        flags: input.flags ?? USER_PRESENT_FLAG | USER_VERIFIED_FLAG,
        signCount: input.signCount ?? signCount,
      });
      const json = clientData({
        type: input.type ?? 'webauthn.get',
        challenge: input.challenge,
        origin: input.origin,
      });
      return {
        credentialId,
        clientDataJSON: base64url(json),
        authenticatorData: base64url(data),
        signature: base64url(await derSignature(pair.privateKey, concat(data, await sha256(json)))),
      };
    },
  };
};
