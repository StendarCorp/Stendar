import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  calculateGenerator,
  generatorString,
  intermediateKey,
  prependLen,
  sampleShare,
  sharedSecret,
} from '../src/cpace.js';
import {
  keyPairFromPrivateKey,
  webCryptoDh,
  type DhFunctions,
  type KeyPair,
} from '../src/noise.js';

const bytes = (hex: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(hex.match(/../gu) ?? [], (pair) => Number.parseInt(pair, 16));

const hex = (value: Uint8Array): string =>
  Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null;

const text = (record: unknown, name: string): string => {
  const value = isRecord(record) ? record[name] : undefined;
  if (typeof value !== 'string') throw new Error(`the fixture has no ${name} string`);
  return value;
};

const fixture: unknown = JSON.parse(
  readFileSync(new URL('fixtures/cpace-x25519-sha512.json', import.meta.url), 'utf8'),
);
const lowOrder: unknown = isRecord(fixture) ? fixture.lowOrder : undefined;
const lowOrderPoints = isRecord(lowOrder) && Array.isArray(lowOrder.points) ? lowOrder.points : [];
const inputs = {
  prs: bytes(text(fixture, 'prs')),
  ci: bytes(text(fixture, 'ci')),
  sid: bytes(text(fixture, 'sid')),
};

const pkcs8X25519Prefix = bytes('302e020100300506032b656e04220420');

const fixedScalar = async (scalarHex: string): Promise<KeyPair> =>
  keyPairFromPrivateKey(
    await globalThis.crypto.subtle.importKey(
      'pkcs8',
      Uint8Array.from([...pkcs8X25519Prefix, ...bytes(scalarHex)]),
      { name: 'X25519' },
      false,
      ['deriveBits'],
    ),
  );

const withScalar = async (scalarHex: string): Promise<DhFunctions> => {
  const keyPair = await fixedScalar(scalarHex);
  return { ...webCryptoDh, generateKeyPair: () => Promise.resolve(keyPair) };
};

describe('CPace on X25519 with SHA-512, against the draft test vectors', () => {
  it('length-prefixes with LEB128, using two bytes from a length of 128', () => {
    expect([
      hex(prependLen(new Uint8Array(0))),
      hex(prependLen(new TextEncoder().encode('1234'))),
      hex(prependLen(new Uint8Array(128)).slice(0, 3)),
    ]).toEqual(['00', '0431323334', '800100']);
  });

  it('builds the padded generator string and maps it to the vector generator', async () => {
    expect([hex(generatorString(inputs)), hex(await calculateGenerator(inputs))]).toEqual([
      text(fixture, 'generatorString'),
      text(fixture, 'generator'),
    ]);
  });

  it('derives both shares, one shared point and the initiator-responder ISK', async () => {
    const generator = await calculateGenerator(inputs);
    const dhA = await withScalar(text(fixture, 'ya'));
    const dhB = await withScalar(text(fixture, 'yb'));
    const a = await sampleShare(dhA, generator);
    const b = await sampleShare(dhB, generator);
    const kA = await sharedSecret({ dh: dhA, scalar: a.scalar, peerShare: b.share });
    const kB = await sharedSecret({ dh: dhB, scalar: b.scalar, peerShare: a.share });
    if (kA.kind !== 'shared' || kB.kind !== 'shared') throw new Error('a share was refused');
    const isk = await intermediateKey({
      sid: inputs.sid,
      k: kA.k,
      ya: a.share,
      ada: bytes(text(fixture, 'ada')),
      yb: b.share,
      adb: bytes(text(fixture, 'adb')),
    });

    expect([hex(a.share), hex(b.share), hex(kA.k), hex(kB.k), hex(isk)]).toEqual([
      text(fixture, 'Ya'),
      text(fixture, 'Yb'),
      text(fixture, 'k'),
      text(fixture, 'k'),
      text(fixture, 'isk'),
    ]);
  });

  it('refuses every low-order share the draft lists and multiplies the others as it gives', async () => {
    const dh = await withScalar(lowOrder === undefined ? '' : text(lowOrder, 'scalar'));
    const { privateKey } = await dh.generateKeyPair();
    const results = await Promise.all(
      lowOrderPoints.map(async (point: unknown) => {
        const shared = await sharedSecret({
          dh,
          scalar: privateKey,
          peerShare: bytes(text(point, 'u')),
        });
        return shared.kind === 'shared' ? hex(shared.k) : shared.kind;
      }),
    );
    const zero = '00'.repeat(32);

    expect(lowOrderPoints.length).toBe(12);
    expect(results).toEqual(
      lowOrderPoints.map((point: unknown) =>
        text(point, 'result') === zero ? 'invalid-share' : text(point, 'result'),
      ),
    );
  });

  it('refuses a share that is not 32 bytes', async () => {
    const { privateKey } = await webCryptoDh.generateKeyPair();

    expect(
      await sharedSecret({ dh: webCryptoDh, scalar: privateKey, peerShare: new Uint8Array(31) }),
    ).toEqual({ kind: 'invalid-share' });
  });
});
