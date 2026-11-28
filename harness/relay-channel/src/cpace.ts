import { decodeUCoordinate, encodeUCoordinate, mapToCurve25519 } from './elligator2.js';
import {
  concat,
  HandshakeMessageFailure,
  nonZeroDh,
  sha512,
  type Bytes,
  type DhFunctions,
} from './noise.js';

const encoder = new TextEncoder();
const DSI = encoder.encode('CPace255');
const ISK_DSI = concat(DSI, encoder.encode('_ISK'));
const HASH_BLOCK_BYTES = 128;
const FIELD_BYTES = 32;

export const prependLen = (data: Uint8Array): Bytes => {
  const length: number[] = [];
  let remaining = data.length;
  do {
    const low = remaining & 0x7f;
    remaining >>>= 7;
    length.push(remaining === 0 ? low : low | 0x80);
  } while (remaining > 0);
  return concat(Uint8Array.from(length), data);
};

export const lvCat = (...parts: readonly Uint8Array[]): Bytes => concat(...parts.map(prependLen));

export interface CpaceInputs {
  readonly prs: Uint8Array;
  readonly ci: Uint8Array;
  readonly sid: Uint8Array;
}

export const generatorString = (inputs: CpaceInputs): Bytes => {
  const padding = Math.max(
    0,
    HASH_BLOCK_BYTES - 1 - prependLen(inputs.prs).length - prependLen(DSI).length,
  );
  return lvCat(DSI, inputs.prs, new Uint8Array(padding), inputs.ci, inputs.sid);
};

export const calculateGenerator = async (inputs: CpaceInputs): Promise<Bytes> => {
  const hashed = (await sha512(generatorString(inputs))).slice(0, FIELD_BYTES);
  return encodeUCoordinate(mapToCurve25519(decodeUCoordinate(hashed)));
};

export interface CpaceShare {
  readonly scalar: CryptoKey;
  readonly share: Bytes;
}

export const sampleShare = async (dh: DhFunctions, generator: Bytes): Promise<CpaceShare> => {
  const { privateKey } = await dh.generateKeyPair();
  return { scalar: privateKey, share: await dh.dh(privateKey, generator) };
};

export type SharedSecret =
  | { readonly kind: 'shared'; readonly k: Bytes }
  | { readonly kind: 'invalid-share' };

export const sharedSecret = async (input: {
  readonly dh: DhFunctions;
  readonly scalar: CryptoKey;
  readonly peerShare: Uint8Array;
}): Promise<SharedSecret> => {
  if (input.peerShare.length !== FIELD_BYTES) return { kind: 'invalid-share' };
  try {
    const k = await nonZeroDh(input.dh, {
      privateKey: input.scalar,
      publicKey: Uint8Array.from(input.peerShare),
    });
    return { kind: 'shared', k };
  } catch (cause) {
    if (cause instanceof HandshakeMessageFailure) return { kind: 'invalid-share' };
    throw cause;
  }
};

export const intermediateKey = (input: {
  readonly sid: Uint8Array;
  readonly k: Uint8Array;
  readonly ya: Uint8Array;
  readonly ada: Uint8Array;
  readonly yb: Uint8Array;
  readonly adb: Uint8Array;
}): Promise<Bytes> =>
  sha512(
    concat(
      lvCat(ISK_DSI, input.sid, input.k),
      lvCat(input.ya, input.ada),
      lvCat(input.yb, input.adb),
    ),
  );
