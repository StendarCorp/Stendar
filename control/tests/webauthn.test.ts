import { describe, expect, it } from 'vitest';
import { verifyWebAuthnAssertion, verifyWebAuthnRegistration } from '@stendar/control/contracts';
import { WEBAUTHN_ES256_ALGORITHM } from '@stendar/control/contracts/paired-phone';

const origin = 'https://relay.example.test';
const otherOrigin = 'https://relay.other.test';

const base64url = (bytes: Uint8Array): string => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let text = '';
  for (let at = 0; at < bytes.length; at += 3) {
    const first = bytes[at] ?? 0;
    const second = bytes[at + 1];
    const third = bytes[at + 2];
    text += alphabet[first >> 2];
    text += alphabet[((first & 0x03) << 4) | ((second ?? 0) >> 4)];
    if (second === undefined) break;
    text += alphabet[((second & 0x0f) << 2) | ((third ?? 0) >> 6)];
    if (third === undefined) break;
    text += alphabet[third & 0x3f];
  }
  return text;
};

const utf8 = (text: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(text);

const fromBase64url = (text: string): Uint8Array =>
  Uint8Array.from(
    atob(
      text
        .replaceAll('-', '+')
        .replaceAll('_', '/')
        .padEnd(Math.ceil(text.length / 4) * 4, '='),
    ),
    (character) => character.charCodeAt(0),
  );

const concat = (...parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const joined = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    joined.set(part, at);
    at += part.length;
  }
  return joined;
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

const cborHead = (major: number, value: number): Uint8Array => {
  if (value < 24) return Uint8Array.of((major << 5) | value);
  if (value < 0x100) return Uint8Array.of((major << 5) | 24, value);
  if (value < 0x10000) return Uint8Array.of((major << 5) | 25, value >> 8, value & 0xff);
  return Uint8Array.of(
    (major << 5) | 26,
    (value >>> 24) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 8) & 0xff,
    value & 0xff,
  );
};

type CborItem = number | string | Uint8Array | ReadonlyMap<number | string, CborItem>;

const cbor = (item: CborItem): Uint8Array => {
  if (typeof item === 'number') {
    return item < 0 ? cborHead(1, -item - 1) : cborHead(0, item);
  }
  if (typeof item === 'string') return concat(cborHead(3, utf8(item).length), utf8(item));
  if (item instanceof Uint8Array) return concat(cborHead(2, item.length), item);
  const entries = [...item.entries()];
  return concat(
    cborHead(5, entries.length),
    ...entries.map(([key, value]) => concat(cbor(key), cbor(value))),
  );
};

const coseKeyOf = (input: {
  readonly keyType?: number;
  readonly algorithm?: number;
  readonly curve?: number;
  readonly x: Uint8Array;
  readonly y: Uint8Array;
}): Uint8Array =>
  cbor(
    new Map<number | string, CborItem>([
      [1, input.keyType ?? 2],
      [3, input.algorithm ?? WEBAUTHN_ES256_ALGORITHM],
      [-1, input.curve ?? 1],
      [-2, input.x],
      [-3, input.y],
    ]),
  );

const coseKey = (
  point: { readonly x: Uint8Array; readonly y: Uint8Array },
  algorithm = WEBAUTHN_ES256_ALGORITHM,
): Uint8Array => coseKeyOf({ ...point, algorithm });

const USER_PRESENT = 0x01;
const USER_VERIFIED = 0x04;
const ATTESTED_CREDENTIAL_DATA = 0x40;

const authenticatorData = async (input: {
  readonly rpId: string;
  readonly flags: number;
  readonly signCount: number;
  readonly attested?: { readonly credentialId: Uint8Array; readonly coseKey: Uint8Array };
  readonly trailing?: Uint8Array;
}): Promise<Uint8Array> => {
  const counter = new Uint8Array(4);
  new DataView(counter.buffer).setUint32(0, input.signCount, false);
  const head = concat(await sha256(utf8(input.rpId)), Uint8Array.of(input.flags), counter);
  if (input.attested === undefined) return head;
  const length = new Uint8Array(2);
  new DataView(length.buffer).setUint16(0, input.attested.credentialId.length, false);
  return concat(
    head,
    new Uint8Array(16),
    length,
    input.attested.credentialId,
    input.attested.coseKey,
    input.trailing ?? new Uint8Array(0),
  );
};

const clientData = (input: {
  readonly type: string;
  readonly challenge: string;
  readonly origin: string;
  readonly crossOrigin?: boolean;
}): Uint8Array<ArrayBuffer> =>
  utf8(JSON.stringify({ ...input, crossOrigin: input.crossOrigin ?? false }));

type SubtleKey = Awaited<ReturnType<typeof crypto.subtle.importKey>>;

interface KeyPair {
  readonly privateKey: SubtleKey;
  readonly point: { readonly x: Uint8Array; readonly y: Uint8Array };
  readonly subjectPublicKeyInfo: string;
}

const newKeyPair = async (): Promise<KeyPair> => {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
    'sign',
    'verify',
  ]);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  const coordinate = (text: string | undefined): Uint8Array => {
    const padded = (text ?? '').replaceAll('-', '+').replaceAll('_', '/');
    return Uint8Array.from(
      atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, '=')),
      (character) => character.charCodeAt(0),
    );
  };
  return {
    privateKey: pair.privateKey,
    point: { x: coordinate(jwk.x), y: coordinate(jwk.y) },
    subjectPublicKeyInfo: base64url(
      new Uint8Array(await crypto.subtle.exportKey('spki', pair.publicKey)),
    ),
  };
};

const derSignature = async (
  key: SubtleKey,
  signed: Uint8Array<ArrayBuffer>,
): Promise<Uint8Array> => {
  const raw = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, signed),
  );
  const integer = (bytes: Uint8Array): Uint8Array => {
    let at = 0;
    while (at < bytes.length - 1 && bytes[at] === 0) at += 1;
    const trimmed = bytes.subarray(at);
    const body = (trimmed[0] ?? 0) >= 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
    return concat(Uint8Array.of(0x02, body.length), body);
  };
  const body = concat(integer(raw.subarray(0, 32)), integer(raw.subarray(32)));
  return concat(Uint8Array.of(0x30, body.length), body);
};

const nestedArrays = (depth: number): Uint8Array =>
  concat(
    Uint8Array.from({ length: depth }, () => 0x81),
    Uint8Array.of(0x01),
  );

const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

const derIntegers = (der: Uint8Array): readonly Uint8Array[] => {
  const values: Uint8Array[] = [];
  let at = 2;
  while (at < der.length) {
    const length = der[at + 1] ?? 0;
    values.push(der.subarray(at + 2, at + 2 + length));
    at += 2 + length;
  }
  return values;
};

const derInteger = (value: Uint8Array): Uint8Array =>
  concat(Uint8Array.of(0x02, value.length), value);

const withIntegers = (left: Uint8Array, right: Uint8Array): Uint8Array => {
  const body = concat(derInteger(left), derInteger(right));
  return concat(Uint8Array.of(0x30, body.length), body);
};

const reencoded = (der: Uint8Array, lengthByte: number): Uint8Array =>
  concat(Uint8Array.of(0x30, lengthByte, der.length - 2), der.subarray(2));

const unsigned = (value: Uint8Array): Uint8Array => {
  let at = 0;
  while (at < value.length - 1 && value[at] === 0) at += 1;
  const trimmed = value.subarray(at);
  return (trimmed[0] ?? 0) >= 0x80 ? concat(Uint8Array.of(0), trimmed) : trimmed;
};

const withFlippedS = (der: Uint8Array): Uint8Array => {
  const [r, s] = derIntegers(der);
  const value = (s ?? new Uint8Array(0)).reduce((acc, byte) => (acc << 8n) | BigInt(byte), 0n);
  let flipped = P256_ORDER - value;
  const bytes = new Uint8Array(32);
  for (let at = 31; at >= 0; at -= 1) {
    bytes[at] = Number(flipped & 0xffn);
    flipped >>= 8n;
  }
  return withIntegers(unsigned(r ?? new Uint8Array(0)), unsigned(bytes));
};

const challengeBytes = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const otherChallengeBytes = Uint8Array.from({ length: 32 }, (_, index) => index + 101);
const challenge = base64url(challengeBytes);
const credentialIdBytes = Uint8Array.from({ length: 16 }, (_, index) => index + 200);
const credentialId = base64url(credentialIdBytes);

const registrationOf = async (input: {
  readonly key: KeyPair;
  readonly challenge?: string;
  readonly origin?: string;
  readonly type?: string;
  readonly crossOrigin?: boolean;
  readonly rpId?: string;
  readonly flags?: number;
  readonly signCount?: number;
  readonly algorithm?: number;
  readonly format?: string;
  readonly credentialId?: string;
  readonly attestedCredentialId?: Uint8Array;
  readonly coseKey?: Uint8Array;
  readonly trailing?: Uint8Array;
}) => ({
  credentialId: input.credentialId ?? credentialId,
  clientDataJSON: base64url(
    clientData({
      type: input.type ?? 'webauthn.create',
      challenge: input.challenge ?? challenge,
      origin: input.origin ?? origin,
      ...(input.crossOrigin === undefined ? {} : { crossOrigin: input.crossOrigin }),
    }),
  ),
  attestationObject: base64url(
    cbor(
      new Map<number | string, CborItem>([
        ['fmt', input.format ?? 'none'],
        ['attStmt', new Map<number | string, CborItem>()],
        [
          'authData',
          await authenticatorData({
            rpId: input.rpId ?? 'relay.example.test',
            flags: input.flags ?? USER_PRESENT | USER_VERIFIED | ATTESTED_CREDENTIAL_DATA,
            signCount: input.signCount ?? 0,
            attested: {
              credentialId: input.attestedCredentialId ?? credentialIdBytes,
              coseKey:
                input.coseKey ??
                coseKey(input.key.point, input.algorithm ?? WEBAUTHN_ES256_ALGORITHM),
            },
            ...(input.trailing === undefined ? {} : { trailing: input.trailing }),
          }),
        ],
      ]),
    ),
  ),
});

const registeredCredential = async (key: KeyPair) => {
  const checked = await verifyWebAuthnRegistration({
    registration: await registrationOf({ key }),
    expectedChallenge: challenge,
    expectedOrigin: origin,
  });
  if (checked.kind !== 'verified') throw new Error(`registration ${checked.reason}`);
  return checked.credential;
};

const assertionOf = async (input: {
  readonly key: KeyPair;
  readonly challenge?: string;
  readonly origin?: string;
  readonly type?: string;
  readonly crossOrigin?: boolean;
  readonly rpId?: string;
  readonly flags?: number;
  readonly signCount?: number;
  readonly signWith?: KeyPair;
}) => {
  const data = await authenticatorData({
    rpId: input.rpId ?? 'relay.example.test',
    flags: input.flags ?? USER_PRESENT | USER_VERIFIED,
    signCount: input.signCount ?? 1,
  });
  const json = clientData({
    type: input.type ?? 'webauthn.get',
    challenge: input.challenge ?? challenge,
    origin: input.origin ?? origin,
    ...(input.crossOrigin === undefined ? {} : { crossOrigin: input.crossOrigin }),
  });
  const signature = await derSignature(
    (input.signWith ?? input.key).privateKey,
    concat(data, await sha256(json)),
  );
  return {
    credentialId,
    clientDataJSON: base64url(json),
    authenticatorData: base64url(data),
    signature: base64url(signature),
  };
};

describe('verifying a WebAuthn registration against the challenge Stendar issued', () => {
  it('returns the credential public key, algorithm and signature counter when the client data carries the issued challenge, the recorded origin and type webauthn.create and the authenticator reported user verification', async () => {
    const key = await newKeyPair();
    const checked = await verifyWebAuthnRegistration({
      registration: await registrationOf({ key, signCount: 7 }),
      expectedChallenge: challenge,
      expectedOrigin: origin,
    });

    expect(checked).toEqual({
      kind: 'verified',
      credential: {
        credentialId,
        publicKey: key.subjectPublicKeyInfo,
        algorithm: WEBAUTHN_ES256_ALGORITHM,
        signCount: 7,
      },
    });
  });

  it('produces a public key that verifies a later assertion from the same authenticator', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);

    await expect(
      verifyWebAuthnAssertion({
        assertion: await assertionOf({ key }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'verified', signCount: 1 });
  });

  it.each([
    ['another origin', { origin: otherOrigin }, 'origin_mismatch'],
    [
      'a challenge Stendar did not issue',
      { challenge: base64url(otherChallengeBytes) },
      'challenge_mismatch',
    ],
    [
      'a cleared user-verified flag',
      { flags: USER_PRESENT | ATTESTED_CREDENTIAL_DATA },
      'user_not_verified',
    ],
    ['a relying party hash of another host', { rpId: 'relay.other.test' }, 'rp_id_mismatch'],
    ['the assertion client data type', { type: 'webauthn.get' }, 'type_mismatch'],
    ['an algorithm other than ES256', { algorithm: -257 }, 'algorithm_unsupported'],
    ['no attested credential data', { flags: USER_PRESENT | USER_VERIFIED }, 'malformed'],
    [
      'a cleared user-present flag',
      { flags: USER_VERIFIED | ATTESTED_CREDENTIAL_DATA },
      'user_not_present',
    ],
    ['client data that reports a cross-origin ceremony', { crossOrigin: true }, 'origin_mismatch'],
    ['an attestation statement Stendar does not check', { format: 'packed' }, 'malformed'],
    [
      'a credential identifier the authenticator did not attest',
      { credentialId: base64url(Uint8Array.of(1, 2, 3)) },
      'credential_mismatch',
    ],
    [
      'a key type other than an elliptic curve pair',
      { coseKey: coseKeyOf({ keyType: 3, x: new Uint8Array(32), y: new Uint8Array(32) }) },
      'algorithm_unsupported',
    ],
    [
      'a curve other than P-256',
      { coseKey: coseKeyOf({ curve: 2, x: new Uint8Array(32), y: new Uint8Array(32) }) },
      'algorithm_unsupported',
    ],
    [
      'a coordinate that is not 32 bytes',
      { coseKey: coseKeyOf({ x: new Uint8Array(31), y: new Uint8Array(32) }) },
      'malformed',
    ],
    [
      'a point that is not on the curve',
      {
        coseKey: coseKeyOf({
          x: new Uint8Array(32).fill(1),
          y: new Uint8Array(32).fill(2),
        }),
      },
      'malformed',
    ],
    [
      'bytes after the credential public key and no extension data',
      { trailing: Uint8Array.of(0) },
      'malformed',
    ],
  ])('refuses an attestation with %s', async (_description, overrides, reason) => {
    const key = await newKeyPair();

    await expect(
      verifyWebAuthnRegistration({
        registration: await registrationOf({ key, ...overrides }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason });
  });

  it.each([
    ['a map length that is not the shortest form', concat(Uint8Array.of(0xb8, 0x01), utf8('x'))],
    ['bytes after the top-level item', concat(cbor(new Map()), Uint8Array.of(0))],
    ['an item nested deeper than the reader follows', nestedArrays(10)],
    ['a tagged item', Uint8Array.of(0xc0, 0x01)],
    ['a floating-point item', Uint8Array.of(0xfb, 0, 0, 0, 0, 0, 0, 0, 0)],
  ])('refuses an attestation object with %s', async (_description, attestation) => {
    await expect(
      verifyWebAuthnRegistration({
        registration: {
          credentialId,
          clientDataJSON: base64url(clientData({ type: 'webauthn.create', challenge, origin })),
          attestationObject: base64url(attestation),
        },
        expectedChallenge: challenge,
        expectedOrigin: origin,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'malformed' });
  });

  it('refuses an attestation object that is not readable as the registration structure', async () => {
    await expect(
      verifyWebAuthnRegistration({
        registration: {
          credentialId,
          clientDataJSON: base64url(clientData({ type: 'webauthn.create', challenge, origin })),
          attestationObject: base64url(utf8('not cbor at all')),
        },
        expectedChallenge: challenge,
        expectedOrigin: origin,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'malformed' });
  });
});

describe('verifying a WebAuthn assertion against the stored credential', () => {
  it('accepts a signature the stored public key made over the authenticator data and the client data hash', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);

    await expect(
      verifyWebAuthnAssertion({
        assertion: await assertionOf({ key, signCount: 12 }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'verified', signCount: 12 });
  });

  it('accepts a counter that stays at zero, which says the authenticator keeps no counter', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);

    await expect(
      verifyWebAuthnAssertion({
        assertion: await assertionOf({ key, signCount: 0 }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential: { ...credential, signCount: 0 },
      }),
    ).resolves.toEqual({ kind: 'verified', signCount: 0 });
  });

  it('refuses a signature another key made', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);

    await expect(
      verifyWebAuthnAssertion({
        assertion: await assertionOf({ key, signWith: await newKeyPair() }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'signature_invalid' });
  });

  it.each([
    ['another challenge', { challenge: base64url(otherChallengeBytes) }, 'challenge_mismatch'],
    ['another origin', { origin: otherOrigin }, 'origin_mismatch'],
    ['a relying party hash of another host', { rpId: 'relay.other.test' }, 'rp_id_mismatch'],
    ['a cleared user-verified flag', { flags: USER_PRESENT }, 'user_not_verified'],
    ['a cleared user-present flag', { flags: USER_VERIFIED }, 'user_not_present'],
    ['client data that reports a cross-origin ceremony', { crossOrigin: true }, 'origin_mismatch'],
    ['the registration client data type', { type: 'webauthn.create' }, 'type_mismatch'],
  ])('refuses an assertion with %s', async (_description, overrides, reason) => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);

    await expect(
      verifyWebAuthnAssertion({
        assertion: await assertionOf({ key, ...overrides }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason });
  });

  it('refuses an assertion whose signature counter does not pass the stored counter', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);

    await expect(
      verifyWebAuthnAssertion({
        assertion: await assertionOf({ key, signCount: 4 }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential: { ...credential, signCount: 4 },
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'counter_not_increasing' });
  });

  it('refuses an assertion whose credential identifier is not the stored one', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);
    const assertion = await assertionOf({ key });

    await expect(
      verifyWebAuthnAssertion({
        assertion: { ...assertion, credentialId: base64url(Uint8Array.of(9, 9, 9)) },
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'credential_mismatch' });
  });

  it.each([
    ['a long-form sequence length', (der: Uint8Array) => reencoded(der, 0x81)],
    ['a zero-length integer', () => Uint8Array.of(0x30, 0x04, 0x02, 0x00, 0x02, 0x00)],
    [
      'an integer longer than a P-256 coordinate',
      (der: Uint8Array) =>
        withIntegers(derIntegers(der)[0] ?? new Uint8Array(0), new Uint8Array(34)),
    ],
    [
      'a leading zero the shortest form does not need',
      (der: Uint8Array) =>
        withIntegers(
          concat(Uint8Array.of(0), derIntegers(der)[0] ?? new Uint8Array(0)),
          derIntegers(der)[1] ?? new Uint8Array(0),
        ),
    ],
    ['bytes after the sequence', (der: Uint8Array) => concat(der, Uint8Array.of(0))],
    [
      'an r of zero',
      (der: Uint8Array) => withIntegers(Uint8Array.of(0), derIntegers(der)[1] ?? new Uint8Array(0)),
    ],
    [
      'an s of zero',
      (der: Uint8Array) => withIntegers(derIntegers(der)[0] ?? new Uint8Array(0), Uint8Array.of(0)),
    ],
  ])('refuses an assertion whose signature carries %s', async (_description, mutate) => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);
    const assertion = await assertionOf({ key });

    await expect(
      verifyWebAuthnAssertion({
        assertion: {
          ...assertion,
          signature: base64url(mutate(fromBase64url(assertion.signature))),
        },
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'signature_invalid' });
  });

  it('accepts either signature of the pair the authenticator could have sent, which names nothing on its own', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);
    const assertion = await assertionOf({ key });

    await expect(
      verifyWebAuthnAssertion({
        assertion: {
          ...assertion,
          signature: base64url(withFlippedS(fromBase64url(assertion.signature))),
        },
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'verified', signCount: 1 });
  });

  it('refuses an assertion whose stored public key is not a key this runtime can import', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);

    await expect(
      verifyWebAuthnAssertion({
        assertion: await assertionOf({ key }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential: { ...credential, publicKey: base64url(Uint8Array.of(1, 2, 3)) },
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'malformed' });
  });

  it('refuses an assertion whose counter dropped to zero after a counting authenticator', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);

    await expect(
      verifyWebAuthnAssertion({
        assertion: await assertionOf({ key, signCount: 0 }),
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential: { ...credential, signCount: 5 },
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'counter_not_increasing' });
  });

  it('refuses an assertion whose authenticator data changed after it was signed', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);
    const assertion = await assertionOf({ key });
    const tampered = fromBase64url(assertion.authenticatorData);
    tampered[tampered.length - 1] = (tampered[tampered.length - 1] ?? 0) ^ 0x01;

    await expect(
      verifyWebAuthnAssertion({
        assertion: { ...assertion, authenticatorData: base64url(tampered) },
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'signature_invalid' });
  });

  it('refuses client data respelled with the same fields, which the signature covers as bytes', async () => {
    const key = await newKeyPair();
    const credential = await registeredCredential(key);
    const assertion = await assertionOf({ key });
    const respelled = utf8(
      JSON.stringify({ challenge, crossOrigin: false, origin, type: 'webauthn.get' }),
    );

    await expect(
      verifyWebAuthnAssertion({
        assertion: { ...assertion, clientDataJSON: base64url(respelled) },
        expectedChallenge: challenge,
        expectedOrigin: origin,
        credential,
      }),
    ).resolves.toEqual({ kind: 'rejected', reason: 'signature_invalid' });
  });
});
