import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CipherFailure,
  CipherState,
  DHLEN,
  keyPairFromPrivateKey,
  startInitiator,
  startResponder,
  webCryptoDh,
  type DhFunctions,
  type HandshakeStart,
  type KeyPair,
} from '../src/noise.js';
import { matching } from '../../../tests/matchers.js';

const bytes = (hex: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));

const hex = (value: Uint8Array): string =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');

const pkcs8X25519Prefix = bytes('302e020100300506032b656e04220420');

const importFixedKey = async (privateKeyHex: string): Promise<KeyPair> =>
  keyPairFromPrivateKey(
    await globalThis.crypto.subtle.importKey(
      'pkcs8',
      Uint8Array.from([...pkcs8X25519Prefix, ...bytes(privateKeyHex)]),
      { name: 'X25519' },
      false,
      ['deriveBits'],
    ),
  );

const fixture: unknown = JSON.parse(
  readFileSync(
    new URL('fixtures/cacophony-noise-xx-25519-aesgcm-sha256.json', import.meta.url),
    'utf8',
  ),
);

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

const text = (record: unknown, name: string): string => {
  const value = isRecord(record) ? record[name] : undefined;
  if (typeof value !== 'string') throw new Error(`the fixture has no ${name} string`);
  return value;
};

const list = (record: unknown, name: string): readonly unknown[] => {
  const value = isRecord(record) ? record[name] : undefined;
  if (!Array.isArray(value)) throw new Error(`the fixture has no ${name} list`);
  return value;
};

const [vectorEntry] = list(fixture, 'vectors');
const vector = {
  initPrologue: text(vectorEntry, 'init_prologue'),
  initStatic: text(vectorEntry, 'init_static'),
  initEphemeral: text(vectorEntry, 'init_ephemeral'),
  respPrologue: text(vectorEntry, 'resp_prologue'),
  respStatic: text(vectorEntry, 'resp_static'),
  respEphemeral: text(vectorEntry, 'resp_ephemeral'),
  handshakeHash: text(vectorEntry, 'handshake_hash'),
  messages: list(vectorEntry, 'messages'),
};

const message = (index: number): { readonly payload: string; readonly ciphertext: string } => {
  const entry = vector.messages[index];
  if (entry === undefined) throw new Error(`the vector has no message ${String(index)}`);
  return { payload: text(entry, 'payload'), ciphertext: text(entry, 'ciphertext') };
};

const replayHandshake = async () => {
  const initiatorEphemeral = await importFixedKey(vector.initEphemeral);
  const responderEphemeral = await importFixedKey(vector.respEphemeral);
  const initiator = await startInitiator(
    {
      prologue: bytes(vector.initPrologue),
      s: await importFixedKey(vector.initStatic),
      dh: { ...webCryptoDh, generateKeyPair: () => Promise.resolve(initiatorEphemeral) },
    },
    bytes(message(0).payload),
  );
  const responder = await startResponder(
    {
      prologue: bytes(vector.respPrologue),
      s: await importFixedKey(vector.respStatic),
      dh: { ...webCryptoDh, generateKeyPair: () => Promise.resolve(responderEphemeral) },
    },
    initiator.message,
  );
  const response = await responder.writeResponse(bytes(message(1).payload));
  const initiatorRead = await initiator.readResponse(response.message);
  const completion = await initiatorRead.writeCompletion(bytes(message(2).payload));
  const responderFinished = await response.readCompletion(completion.message);
  return {
    written: [initiator.message, response.message, completion.message].map(hex),
    read: [responder.payload, initiatorRead.payload, responderFinished.payload].map(hex),
    initiator: completion,
    responder: responderFinished,
  };
};

describe('Noise_XX_25519_AESGCM_SHA256 against the cacophony test vector', () => {
  it('writes every handshake message byte for byte, reads back every payload, and ends with the published handshake hash on both sides', async () => {
    const run = await replayHandshake();

    expect(run.written).toEqual([0, 1, 2].map((index) => message(index).ciphertext));
    expect(run.read).toEqual([0, 1, 2].map((index) => message(index).payload));
    expect(hex(run.initiator.handshakeHash)).toBe(vector.handshakeHash);
    expect(hex(run.responder.handshakeHash)).toBe(vector.handshakeHash);
  });

  it('encrypts and decrypts the transport messages, which alternate from the responder, with the cipher states that Split returns', async () => {
    const run = await replayHandshake();
    const empty = new Uint8Array(0);
    const initiator = run.initiator.ciphers;
    const responder = run.responder.ciphers;
    const directions = [
      { send: responder.send, receive: initiator.receive },
      { send: initiator.send, receive: responder.receive },
      { send: responder.send, receive: initiator.receive },
    ];
    const results: { readonly ciphertext: string; readonly payload: string }[] = [];
    for (const [offset, direction] of directions.entries()) {
      const expected = message(3 + offset);
      const ciphertext = await direction.send.encryptWithAd({
        ad: empty,
        plaintext: bytes(expected.payload),
      });
      const payload = await direction.receive.decryptWithAd({ ad: empty, ciphertext });
      results.push({ ciphertext: hex(ciphertext), payload: hex(payload) });
    }

    expect(results).toEqual([3, 4, 5].map((index) => message(index)));
  });
});

describe('a Noise cipher state at the top of the nonce range', () => {
  const key = bytes('0f'.repeat(32));
  const ad = bytes('a1a2');
  const plaintext = bytes('0102030405');
  const lastUsableNonce = 2n ** 64n - 2n;

  const independentAesGcm = async (iv: Uint8Array<ArrayBuffer>): Promise<string> => {
    const aesKey = await globalThis.crypto.subtle.importKey('raw', key, 'AES-GCM', false, [
      'encrypt',
    ]);
    return hex(
      new Uint8Array(
        await globalThis.crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: ad, tagLength: 128 },
          aesKey,
          plaintext,
        ),
      ),
    );
  };

  it('encrypts with nonce 2^64-2 as 32 zero bits then the big-endian counter, then refuses to encrypt again', async () => {
    const cipher = await CipherState.create(key);
    cipher.setNonce(lastUsableNonce);

    const ciphertext = await cipher.encryptWithAd({ ad, plaintext });

    expect(hex(ciphertext)).toBe(await independentAesGcm(bytes('00000000fffffffffffffffe')));
    await expect(cipher.encryptWithAd({ ad, plaintext })).rejects.toThrow(
      matching.objectContaining({ reason: 'nonce-exhausted' }),
    );
  });

  it('decrypts with nonce 2^64-2, then refuses to decrypt with the reserved nonce 2^64-1', async () => {
    const sender = await CipherState.create(key);
    const receiver = await CipherState.create(key);
    sender.setNonce(lastUsableNonce);
    receiver.setNonce(lastUsableNonce);
    const ciphertext = await sender.encryptWithAd({ ad, plaintext });

    expect(hex(await receiver.decryptWithAd({ ad, ciphertext }))).toBe(hex(plaintext));
    await expect(receiver.decryptWithAd({ ad, ciphertext })).rejects.toThrow(CipherFailure);
    await expect(receiver.decryptWithAd({ ad, ciphertext })).rejects.toThrow(
      matching.objectContaining({ reason: 'nonce-exhausted' }),
    );
  });
});

describe('an X25519 result of all zeros, which a runtime that accepts low-order points returns', () => {
  const allZeros: DhFunctions = {
    ...webCryptoDh,
    dh: () => Promise.resolve(new Uint8Array(DHLEN)),
  };
  const empty = new Uint8Array(0);
  const start = async (dh: DhFunctions): Promise<HandshakeStart> => ({
    prologue: empty,
    s: await webCryptoDh.generateKeyPair(),
    dh,
  });
  const invalidPublicKey = matching.objectContaining({ reason: 'invalid-public-key' });

  it('fails the initiator reading the response with invalid-public-key', async () => {
    const initiator = await startInitiator(await start(allZeros), empty);
    const responder = await startResponder(await start(webCryptoDh), initiator.message);
    const response = await responder.writeResponse(empty);

    await expect(initiator.readResponse(response.message)).rejects.toThrow(invalidPublicKey);
  });

  it('fails the responder writing the response with invalid-public-key', async () => {
    const initiator = await startInitiator(await start(webCryptoDh), empty);
    const responder = await startResponder(await start(allZeros), initiator.message);

    await expect(responder.writeResponse(empty)).rejects.toThrow(invalidPublicKey);
  });
});
