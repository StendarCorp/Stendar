import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { hasExactly } from '@stendar/client-protocol/installation';
import type { Secret } from '@stendar/control/resources';
import {
  PASSPHRASE_SCRYPT_PROFILE_ID,
  passphraseDerivationProfiles,
} from '@stendar/control/resources';

export const ENCRYPTED_SECRET_STORE_VERSION = 1;
export const AES_256_GCM_CIPHER = 'aes-256-gcm';
export const AES_256_GCM_KEY_LENGTH_BYTES = 32;
export const AES_256_GCM_IV_LENGTH_BYTES = 12;
export const AES_256_GCM_AUTH_TAG_LENGTH_BYTES = 16;
export const AES_256_GCM_SALT_LENGTH_BYTES = 16;

export interface ScryptKeyDerivationRecord {
  readonly name: 'scrypt';
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

export interface Aes256GcmEncryptedPayload {
  readonly version: number;
  readonly kdf: ScryptKeyDerivationRecord;
  readonly salt: string;
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
}

const verifierProfile = (() => {
  const profile = passphraseDerivationProfiles.get(PASSPHRASE_SCRYPT_PROFILE_ID);
  if (profile === undefined) throw new Error('The passphrase verifier profile is missing');
  return profile;
})();

export const ENCRYPTED_SECRET_STORE_KDF: ScryptKeyDerivationRecord = {
  name: 'scrypt',
  N: verifierProfile.cost,
  r: verifierProfile.blockSize,
  p: verifierProfile.parallelization,
};

export class UnreadableEncryptedPayload extends Error {
  constructor(options?: ErrorOptions) {
    super('Encrypted payload is unreadable', options);
    this.name = 'UnreadableEncryptedPayload';
  }
}

export class EncryptedPayloadAuthenticationFailed extends Error {
  constructor(options?: ErrorOptions) {
    super('Encrypted payload did not authenticate', options);
    this.name = 'EncryptedPayloadAuthenticationFailed';
  }
}

const isRecordedProfile = (value: unknown): value is ScryptKeyDerivationRecord =>
  hasExactly(value, ['name', 'N', 'r', 'p']) &&
  value.name === ENCRYPTED_SECRET_STORE_KDF.name &&
  value.N === ENCRYPTED_SECRET_STORE_KDF.N &&
  value.r === ENCRYPTED_SECRET_STORE_KDF.r &&
  value.p === ENCRYPTED_SECRET_STORE_KDF.p;

const base64Pattern = /^[A-Za-z0-9+/]*={0,2}$/u;

const decodedLength = (value: unknown, length: number | undefined): Buffer | undefined => {
  if (typeof value !== 'string' || !base64Pattern.test(value)) return undefined;
  const decoded = Buffer.from(value, 'base64');
  if (decoded.toString('base64') !== value) return undefined;
  return length === undefined || decoded.byteLength === length ? decoded : undefined;
};

export interface ParsedEncryptedPayload {
  readonly salt: Buffer;
  readonly iv: Buffer;
  readonly authTag: Buffer;
  readonly ciphertext: Buffer;
}

export const parseEncryptedPayload = (value: unknown): ParsedEncryptedPayload => {
  if (
    !hasExactly(value, ['version', 'kdf', 'salt', 'iv', 'authTag', 'ciphertext']) ||
    value.version !== ENCRYPTED_SECRET_STORE_VERSION ||
    !isRecordedProfile(value.kdf)
  ) {
    throw new UnreadableEncryptedPayload();
  }
  const salt = decodedLength(value.salt, AES_256_GCM_SALT_LENGTH_BYTES);
  const iv = decodedLength(value.iv, AES_256_GCM_IV_LENGTH_BYTES);
  const authTag = decodedLength(value.authTag, AES_256_GCM_AUTH_TAG_LENGTH_BYTES);
  const ciphertext = decodedLength(value.ciphertext, undefined);
  if (salt === undefined || iv === undefined || authTag === undefined || ciphertext === undefined) {
    throw new UnreadableEncryptedPayload();
  }
  return { salt, iv, authTag, ciphertext };
};

export const deriveEncryptedPayloadKey = (input: {
  readonly passphrase: Uint8Array;
  readonly salt: Uint8Array;
}): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(
      input.passphrase,
      input.salt,
      AES_256_GCM_KEY_LENGTH_BYTES,
      {
        N: verifierProfile.cost,
        r: verifierProfile.blockSize,
        p: verifierProfile.parallelization,
        maxmem: verifierProfile.maximumMemoryBytes,
      },
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(derivedKey);
      },
    );
  });

const requireKey = (key: Uint8Array): Buffer => {
  if (key.byteLength !== AES_256_GCM_KEY_LENGTH_BYTES) throw new UnreadableEncryptedPayload();
  return Buffer.from(key.buffer, key.byteOffset, key.byteLength);
};

export const newEncryptedPayloadSalt = (): Buffer => randomBytes(AES_256_GCM_SALT_LENGTH_BYTES);

export const encryptWithPayloadKey = (input: {
  readonly key: Uint8Array;
  readonly salt: Uint8Array;
  readonly plaintext: string | Uint8Array;
}): Aes256GcmEncryptedPayload => {
  if (input.salt.byteLength !== AES_256_GCM_SALT_LENGTH_BYTES) {
    throw new UnreadableEncryptedPayload();
  }
  const iv = randomBytes(AES_256_GCM_IV_LENGTH_BYTES);
  const cipher = createCipheriv(AES_256_GCM_CIPHER, requireKey(input.key), iv);
  const plaintext =
    typeof input.plaintext === 'string'
      ? Buffer.from(input.plaintext, 'utf8')
      : Buffer.from(input.plaintext);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    version: ENCRYPTED_SECRET_STORE_VERSION,
    kdf: ENCRYPTED_SECRET_STORE_KDF,
    salt: Buffer.from(input.salt).toString('base64'),
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
};

export const decryptWithPayloadKey = (input: {
  readonly key: Uint8Array;
  readonly payload: ParsedEncryptedPayload;
}): Buffer => {
  const decipher = createDecipheriv(AES_256_GCM_CIPHER, requireKey(input.key), input.payload.iv, {
    authTagLength: AES_256_GCM_AUTH_TAG_LENGTH_BYTES,
  });
  decipher.setAuthTag(input.payload.authTag);
  try {
    return Buffer.concat([decipher.update(input.payload.ciphertext), decipher.final()]);
  } catch (cause) {
    throw new EncryptedPayloadAuthenticationFailed({ cause });
  }
};

export const encryptScryptAesGcmPayload = async (input: {
  readonly passphrase: Secret;
  readonly plaintext: string | Uint8Array;
}): Promise<Aes256GcmEncryptedPayload> => {
  const salt = newEncryptedPayloadSalt();
  const key = await input.passphrase.revealBytes((passphrase) =>
    deriveEncryptedPayloadKey({ passphrase, salt }),
  );
  try {
    return encryptWithPayloadKey({ key, salt, plaintext: input.plaintext });
  } finally {
    key.fill(0);
  }
};

export const decryptScryptAesGcmPayload = async (input: {
  readonly passphrase: Secret;
  readonly payload: unknown;
}): Promise<Buffer> => {
  const payload = parseEncryptedPayload(input.payload);
  const key = await input.passphrase.revealBytes((passphrase) =>
    deriveEncryptedPayloadKey({ passphrase, salt: payload.salt }),
  );
  try {
    return decryptWithPayloadKey({ key, payload });
  } finally {
    key.fill(0);
  }
};
