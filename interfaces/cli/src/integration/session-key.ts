import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { Effect } from 'effect';

export interface ProcessSessionKey {
  readonly publicKey: Uint8Array;
  readonly sign: (message: Uint8Array) => Uint8Array;
  readonly privateMaterialCleared: () => boolean;
}

interface HeldSessionKey extends ProcessSessionKey {
  readonly release: () => void;
}

const holdKey = (): HeldSessionKey => {
  const pair = generateKeyPairSync('ed25519');
  const exported = pair.privateKey.export({ format: 'der', type: 'pkcs8' });
  const material = Buffer.from(exported);
  const signingKey: KeyObject = createPrivateKey({
    key: material,
    format: 'der',
    type: 'pkcs8',
  });
  let cleared = false;
  const clear = (): void => {
    material.fill(0);
    cleared = true;
  };
  process.on('exit', clear);
  const publicDer = Buffer.from(pair.publicKey.export({ format: 'der', type: 'spki' }));
  const publicKey = Uint8Array.from(publicDer.subarray(publicDer.byteLength - 32));
  return {
    publicKey,
    sign: (message) => {
      if (cleared) throw new Error('session key released');
      return Uint8Array.from(sign(null, Buffer.from(message), signingKey));
    },
    privateMaterialCleared: () => cleared,
    release: () => {
      process.removeListener('exit', clear);
      clear();
    },
  };
};

const holdImportedKey = (pkcs8: Uint8Array): HeldSessionKey => {
  const material = Buffer.from(pkcs8);
  const signingKey = createPrivateKey({ key: material, format: 'der', type: 'pkcs8' });
  const publicDer = Buffer.from(
    createPublicKey(signingKey).export({ format: 'der', type: 'spki' }),
  );
  let cleared = false;
  return {
    publicKey: Uint8Array.from(publicDer.subarray(publicDer.byteLength - 32)),
    sign: (message) => {
      if (cleared) throw new Error('session key released');
      return Uint8Array.from(sign(null, Buffer.from(message), signingKey));
    },
    privateMaterialCleared: () => cleared,
    release: () => {
      material.fill(0);
      cleared = true;
    },
  };
};

export const generateProcessSessionKeyPkcs8 = (): Uint8Array =>
  Uint8Array.from(
    generateKeyPairSync('ed25519').privateKey.export({ format: 'der', type: 'pkcs8' }),
  );

export const withProcessSessionKeyPkcs8 = <A, E>(
  pkcs8: Uint8Array,
  use: (key: ProcessSessionKey) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(() => holdImportedKey(pkcs8)),
    (key) => use(key),
    (key) => Effect.sync(() => key.release()),
  );

export const withProcessSessionKey = <A, E>(
  use: (key: ProcessSessionKey) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.acquireUseRelease(
    Effect.sync(holdKey),
    (key) => use(key),
    (key) => Effect.sync(() => key.release()),
  );
