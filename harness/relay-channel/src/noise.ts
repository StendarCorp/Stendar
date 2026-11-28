export type Bytes = Uint8Array<ArrayBuffer>;

export interface KeyPair {
  readonly privateKey: CryptoKey;
  readonly publicKey: Bytes;
}

export interface DhFunctions {
  readonly generateKeyPair: () => Promise<KeyPair>;
  readonly dh: (privateKey: CryptoKey, publicKey: Bytes) => Promise<Bytes>;
}

export type CipherFailureReason = 'authentication-failed' | 'nonce-exhausted';

export class CipherFailure extends Error {
  readonly reason: CipherFailureReason;

  constructor(reason: CipherFailureReason, options?: ErrorOptions) {
    super(reason, options);
    this.name = 'CipherFailure';
    this.reason = reason;
  }
}

export type HandshakeMessageFailureReason = 'invalid-public-key' | 'malformed-message';

export class HandshakeMessageFailure extends Error {
  readonly reason: HandshakeMessageFailureReason;

  constructor(reason: HandshakeMessageFailureReason, options?: ErrorOptions) {
    super(reason, options);
    this.name = 'HandshakeMessageFailure';
    this.reason = reason;
  }
}

export const DHLEN = 32;
export const TAGLEN = 16;

const HASHLEN = 32;
const PROTOCOL_NAME = 'Noise_XX_25519_AESGCM_SHA256';
const MAX_NONCE = 2n ** 64n - 1n;
const X25519 = { name: 'X25519' } as const;
const X25519_BASE_POINT = Uint8Array.of(9, ...new Uint8Array(31));

const subtle = (): SubtleCrypto => {
  const platform: Partial<Crypto> | undefined = globalThis.crypto;
  const found = platform?.subtle;
  if (found === undefined) {
    throw new Error(
      'The relay channel needs WebCrypto through crypto.subtle, which a browser offers only in a secure context, such as a page served over HTTPS or from localhost.',
    );
  }
  return found;
};

export const concat = (...parts: readonly Uint8Array[]): Bytes => {
  const joined = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.length;
  }
  return joined;
};

type HashName = 'SHA-256' | 'SHA-512';

const digest =
  (hash: HashName) =>
  async (data: Bytes): Promise<Bytes> =>
    new Uint8Array(await subtle().digest(hash, data));

export const sha256 = digest('SHA-256');
export const sha512 = digest('SHA-512');

const hmacKey = (hash: HashName, key: Bytes, usage: 'sign' | 'verify'): Promise<CryptoKey> =>
  subtle().importKey('raw', key, { name: 'HMAC', hash }, false, [usage]);

const hmac =
  (hash: HashName) =>
  async (input: { readonly key: Bytes; readonly data: Bytes }): Promise<Bytes> =>
    new Uint8Array(await subtle().sign('HMAC', await hmacKey(hash, input.key, 'sign'), input.data));

export const hmacSha256 = hmac('SHA-256');
export const hmacSha512 = hmac('SHA-512');

export const verifyHmacSha512 = async (input: {
  readonly key: Bytes;
  readonly data: Bytes;
  readonly tag: Bytes;
}): Promise<boolean> =>
  subtle().verify('HMAC', await hmacKey('SHA-512', input.key, 'verify'), input.tag, input.data);

const hkdf = async (input: {
  readonly chainingKey: Bytes;
  readonly inputKeyMaterial: Bytes;
}): Promise<readonly [Bytes, Bytes]> => {
  const tempKey = await hmacSha256({ key: input.chainingKey, data: input.inputKeyMaterial });
  const output1 = await hmacSha256({ key: tempKey, data: Uint8Array.of(0x01) });
  const output2 = await hmacSha256({ key: tempKey, data: concat(output1, Uint8Array.of(0x02)) });
  return [output1, output2];
};

const isOperationError = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'OperationError';

const isDataError = (error: unknown): boolean =>
  error instanceof DOMException && error.name === 'DataError';

const x25519 = async (privateKey: CryptoKey, publicKey: Bytes): Promise<Bytes> => {
  try {
    const remote = await subtle().importKey('raw', publicKey, X25519, true, []);
    return new Uint8Array(
      await subtle().deriveBits({ name: 'X25519', public: remote }, privateKey, DHLEN * 8),
    );
  } catch (cause) {
    if (isOperationError(cause) || isDataError(cause)) {
      throw new HandshakeMessageFailure('invalid-public-key', { cause });
    }
    throw cause;
  }
};

export const keyPairFromPrivateKey = async (privateKey: CryptoKey): Promise<KeyPair> => {
  if (
    privateKey.type !== 'private' ||
    privateKey.extractable ||
    privateKey.algorithm.name !== X25519.name ||
    !privateKey.usages.includes('deriveBits')
  ) {
    throw new TypeError('A non-extractable X25519 private key that allows deriveBits is required.');
  }
  return { privateKey, publicKey: await x25519(privateKey, X25519_BASE_POINT) };
};

const generateKeyPair = async (): Promise<KeyPair> =>
  keyPairFromPrivateKey((await subtle().generateKey(X25519, false, ['deriveBits'])).privateKey);

export const webCryptoDh: DhFunctions = { generateKeyPair, dh: x25519 };

const aesGcmNonce = (nonce: bigint): Bytes => {
  const iv = new Uint8Array(12);
  new DataView(iv.buffer).setBigUint64(4, nonce, false);
  return iv;
};

export class CipherState {
  readonly #key: CryptoKey;
  #nonce = 0n;

  private constructor(key: CryptoKey) {
    this.#key = key;
  }

  static async create(key: Bytes): Promise<CipherState> {
    return new CipherState(
      await subtle().importKey('raw', key, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    );
  }

  setNonce(nonce: bigint): void {
    this.#nonce = nonce;
  }

  async encryptWithAd(input: { readonly ad: Bytes; readonly plaintext: Bytes }): Promise<Bytes> {
    const nonce = this.#usableNonce();
    this.#nonce = nonce + 1n;
    return new Uint8Array(
      await subtle().encrypt(
        {
          name: 'AES-GCM',
          iv: aesGcmNonce(nonce),
          additionalData: input.ad,
          tagLength: TAGLEN * 8,
        },
        this.#key,
        input.plaintext,
      ),
    );
  }

  async decryptWithAd(input: { readonly ad: Bytes; readonly ciphertext: Bytes }): Promise<Bytes> {
    const nonce = this.#usableNonce();
    let plaintext: ArrayBuffer;
    try {
      plaintext = await subtle().decrypt(
        {
          name: 'AES-GCM',
          iv: aesGcmNonce(nonce),
          additionalData: input.ad,
          tagLength: TAGLEN * 8,
        },
        this.#key,
        input.ciphertext,
      );
    } catch (cause) {
      if (isOperationError(cause)) throw new CipherFailure('authentication-failed', { cause });
      throw cause;
    }
    this.#nonce = nonce + 1n;
    return new Uint8Array(plaintext);
  }

  #usableNonce(): bigint {
    if (this.#nonce >= MAX_NONCE) throw new CipherFailure('nonce-exhausted');
    return this.#nonce;
  }
}

class SymmetricState {
  #cipher: CipherState | undefined = undefined;
  #chainingKey: Bytes;
  #hash: Bytes;

  private constructor(protocolHash: Bytes) {
    this.#hash = protocolHash;
    this.#chainingKey = protocolHash;
  }

  static async initialize(prologue: Bytes): Promise<SymmetricState> {
    const name = new TextEncoder().encode(PROTOCOL_NAME);
    const state = new SymmetricState(concat(name, new Uint8Array(HASHLEN - name.length)));
    await state.mixHash(prologue);
    return state;
  }

  get handshakeHash(): Bytes {
    return this.#hash.slice();
  }

  async mixKey(inputKeyMaterial: Bytes): Promise<void> {
    const [chainingKey, tempKey] = await hkdf({
      chainingKey: this.#chainingKey,
      inputKeyMaterial,
    });
    this.#chainingKey = chainingKey;
    this.#cipher = await CipherState.create(tempKey);
  }

  async mixHash(data: Bytes): Promise<void> {
    this.#hash = await sha256(concat(this.#hash, data));
  }

  async encryptAndHash(plaintext: Bytes): Promise<Bytes> {
    const ciphertext =
      this.#cipher === undefined
        ? plaintext
        : await this.#cipher.encryptWithAd({ ad: this.#hash, plaintext });
    await this.mixHash(ciphertext);
    return ciphertext;
  }

  async decryptAndHash(ciphertext: Bytes): Promise<Bytes> {
    const plaintext =
      this.#cipher === undefined
        ? ciphertext
        : await this.#cipher.decryptWithAd({ ad: this.#hash, ciphertext });
    await this.mixHash(ciphertext);
    return plaintext;
  }

  async split(): Promise<readonly [CipherState, CipherState]> {
    const [firstKey, secondKey] = await hkdf({
      chainingKey: this.#chainingKey,
      inputKeyMaterial: new Uint8Array(0),
    });
    return [await CipherState.create(firstKey), await CipherState.create(secondKey)];
  }
}

export const nonZeroDh = async (
  dh: DhFunctions,
  keys: { readonly privateKey: CryptoKey; readonly publicKey: Bytes },
): Promise<Bytes> => {
  const shared = await dh.dh(keys.privateKey, keys.publicKey);
  if (shared.reduce((anyBits, byte) => anyBits | byte, 0) === 0) {
    throw new HandshakeMessageFailure('invalid-public-key');
  }
  return shared;
};

const mixDh = async (
  symmetric: SymmetricState,
  dh: DhFunctions,
  keys: { readonly privateKey: CryptoKey; readonly publicKey: Bytes },
): Promise<void> => {
  await symmetric.mixKey(await nonZeroDh(dh, keys));
};

const messageReader = (message: Bytes) => {
  let offset = 0;
  return {
    take: (length: number): Bytes => {
      if (message.length - offset < length) throw new HandshakeMessageFailure('malformed-message');
      offset += length;
      return message.slice(offset - length, offset);
    },
    rest: (): Bytes => message.slice(offset),
  };
};

export interface HandshakeStart {
  readonly prologue: Bytes;
  readonly s: KeyPair;
  readonly dh: DhFunctions;
}

export interface TransportCiphers {
  readonly send: CipherState;
  readonly receive: CipherState;
}

export interface FinishedHandshake {
  readonly handshakeHash: Bytes;
  readonly ciphers: TransportCiphers;
}

export interface InitiatorAwaitingResponse {
  readonly message: Bytes;
  readonly readResponse: (message: Bytes) => Promise<InitiatorReadResponse>;
}

export interface InitiatorReadResponse {
  readonly payload: Bytes;
  readonly remoteStaticKey: Bytes;
  readonly writeCompletion: (
    payload: Bytes,
  ) => Promise<FinishedHandshake & { readonly message: Bytes }>;
}

export const startInitiator = async (
  start: HandshakeStart,
  payload: Bytes,
): Promise<InitiatorAwaitingResponse> => {
  const symmetric = await SymmetricState.initialize(start.prologue);
  const e = await start.dh.generateKeyPair();
  await symmetric.mixHash(e.publicKey);
  const message = concat(e.publicKey, await symmetric.encryptAndHash(payload));
  return {
    message,
    readResponse: async (response) => {
      const reader = messageReader(response);
      const re = reader.take(DHLEN);
      await symmetric.mixHash(re);
      await mixDh(symmetric, start.dh, { privateKey: e.privateKey, publicKey: re });
      const rs = await symmetric.decryptAndHash(reader.take(DHLEN + TAGLEN));
      await mixDh(symmetric, start.dh, { privateKey: e.privateKey, publicKey: rs });
      return {
        payload: await symmetric.decryptAndHash(reader.rest()),
        remoteStaticKey: rs,
        writeCompletion: async (completionPayload) => {
          const encryptedStatic = await symmetric.encryptAndHash(start.s.publicKey);
          await mixDh(symmetric, start.dh, { privateKey: start.s.privateKey, publicKey: re });
          const encryptedPayload = await symmetric.encryptAndHash(completionPayload);
          const [initiatorToResponder, responderToInitiator] = await symmetric.split();
          return {
            message: concat(encryptedStatic, encryptedPayload),
            handshakeHash: symmetric.handshakeHash,
            ciphers: { send: initiatorToResponder, receive: responderToInitiator },
          };
        },
      };
    },
  };
};

export interface ResponderReadInitiation {
  readonly payload: Bytes;
  readonly writeResponse: (payload: Bytes) => Promise<ResponderAwaitingCompletion>;
}

export interface ResponderAwaitingCompletion {
  readonly message: Bytes;
  readonly readCompletion: (message: Bytes) => Promise<
    FinishedHandshake & {
      readonly payload: Bytes;
      readonly remoteStaticKey: Bytes;
    }
  >;
}

export const startResponder = async (
  start: HandshakeStart,
  initiation: Bytes,
): Promise<ResponderReadInitiation> => {
  const symmetric = await SymmetricState.initialize(start.prologue);
  const reader = messageReader(initiation);
  const re = reader.take(DHLEN);
  await symmetric.mixHash(re);
  return {
    payload: await symmetric.decryptAndHash(reader.rest()),
    writeResponse: async (responsePayload) => {
      const e = await start.dh.generateKeyPair();
      await symmetric.mixHash(e.publicKey);
      await mixDh(symmetric, start.dh, { privateKey: e.privateKey, publicKey: re });
      const encryptedStatic = await symmetric.encryptAndHash(start.s.publicKey);
      await mixDh(symmetric, start.dh, { privateKey: start.s.privateKey, publicKey: re });
      const encryptedPayload = await symmetric.encryptAndHash(responsePayload);
      return {
        message: concat(e.publicKey, encryptedStatic, encryptedPayload),
        readCompletion: async (completion) => {
          const completionReader = messageReader(completion);
          const rs = await symmetric.decryptAndHash(completionReader.take(DHLEN + TAGLEN));
          await mixDh(symmetric, start.dh, { privateKey: e.privateKey, publicKey: rs });
          const payload = await symmetric.decryptAndHash(completionReader.rest());
          const [initiatorToResponder, responderToInitiator] = await symmetric.split();
          return {
            payload,
            remoteStaticKey: rs,
            handshakeHash: symmetric.handshakeHash,
            ciphers: { send: responderToInitiator, receive: initiatorToResponder },
          };
        },
      };
    },
  };
};
