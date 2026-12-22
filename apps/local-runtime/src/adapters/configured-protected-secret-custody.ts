import { createHash, timingSafeEqual } from 'node:crypto';
import { closeSync, readSync, realpathSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { Effect, Semaphore } from 'effect';
import type { Scope } from 'effect/Scope';
import { readCustodyRecord } from '@stendar/client-protocol/installation';
import { encryptedCustodyFilePath } from '@stendar/control/lifecycle';
import { ResourceUnavailable, Secret } from '@stendar/control/resources';
import {
  createStateFile,
  replaceStateFile,
  requireCreated,
  requireReplaced,
  type StateFileWrite,
} from '@stendar/control/resources/state-file';
import {
  decryptScryptAesGcmPayload,
  decryptWithPayloadKey,
  deriveEncryptedPayloadKey,
  EncryptedPayloadAuthenticationFailed,
  encryptScryptAesGcmPayload,
  encryptWithPayloadKey,
  newEncryptedPayloadSalt,
  parseEncryptedPayload,
  type ParsedEncryptedPayload,
} from './aes-gcm-payload-codec.js';
import {
  isSqliteLocked,
  openExclusiveSqliteOccupancy,
  ownerDirectoryMode,
  ownerFileMode,
} from './owner-restricted-sqlite.js';
import {
  createProtectedSecretCustodyResource,
  type ProtectedSecretCustodyAdapter,
  type ProtectedSecretValueStore,
} from '@stendar/control/resources/protected-secret-custody';

export {
  decryptScryptAesGcmPayload,
  deriveEncryptedPayloadKey,
  encryptScryptAesGcmPayload,
  encryptWithPayloadKey,
  newEncryptedPayloadSalt,
  parseEncryptedPayload,
};

interface Keytar {
  readonly getPassword: (service: string, account: string) => Promise<string | null>;
  readonly setPassword: (service: string, account: string, value: string) => Promise<void>;
  readonly deletePassword?: (service: string, account: string) => Promise<boolean>;
}

export type ConfiguredProtectedSecretCustody =
  | { readonly kind: 'keychain'; readonly custody: ProtectedSecretCustodyAdapter }
  | {
      readonly kind: 'encrypted-file';
      readonly custody: ProtectedSecretCustodyAdapter;
      readonly filePath: string;
      readonly matchesUnlockPassphrase: (candidate: Uint8Array) => Promise<boolean>;
    };

const defaultKeychainService = 'stendar-local-runtime';
const encryptedSecretOccupancySuffix = '.occupancy.sqlite';
const unlockPassphraseReadLimit = 65_536;

export class UnlockPassphraseRejected extends Error {
  constructor() {
    super('The unlock passphrase does not open the encrypted custody file');
    this.name = 'UnlockPassphraseRejected';
  }
}

export class CustodyFileMissing extends Error {
  constructor() {
    super('The encrypted custody file is missing');
    this.name = 'CustodyFileMissing';
  }
}

export class CustodyUnavailable extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CustodyUnavailable';
  }
}

export class EncryptedSecretFileOccupied extends Error {
  constructor(options: ErrorOptions) {
    super('encrypted secret file is already in use', options);
    this.name = 'EncryptedSecretFileOccupied';
  }
}

export type EncryptedCustodyKeyDerivation = typeof deriveEncryptedPayloadKey;

export const keychainUnavailableGuidance =
  'The OS keychain is unavailable; run stendar setup to record encrypted-file custody';

export const keychainCustodyService = (env: NodeJS.ProcessEnv): string => {
  const configured = env.STENDAR_LOCAL_RUNTIME_SECRET_SERVICE?.trim();
  return configured === undefined || configured === '' ? defaultKeychainService : configured;
};

export const installationCustodyScope = (stateDirectory: string): string =>
  `installation-${createHash('sha256').update(realpathSync(stateDirectory)).digest('hex').slice(0, 32)}`;

const custodyFailure = (cause: unknown): ResourceUnavailable =>
  new ResourceUnavailable({ resource: 'protected-secret-custody', cause });

const unavailableCustody = (message: string, cause?: unknown): ResourceUnavailable =>
  custodyFailure(new CustodyUnavailable(message, { cause }));

const unlockFailure = (cause: unknown): ResourceUnavailable =>
  cause instanceof UnlockPassphraseRejected ||
  cause instanceof CustodyFileMissing ||
  cause instanceof CustodyUnavailable
    ? custodyFailure(cause)
    : unavailableCustody('Encrypted protected custody could not be unlocked', cause);

const closeUnlockDescriptor = (descriptor: number): void => {
  try {
    closeSync(descriptor);
  } catch (cause) {
    if (!(cause instanceof Error && 'code' in cause && cause.code === 'EBADF')) throw cause;
  }
};

const passphraseFrom = (descriptor: number): Secret | undefined => {
  const buffer = Buffer.alloc(unlockPassphraseReadLimit + 1);
  let length = 0;
  try {
    for (;;) {
      const read = readSync(descriptor, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > unlockPassphraseReadLimit)
        throw new RangeError(
          `The unlock passphrase is longer than ${String(unlockPassphraseReadLimit)} bytes`,
        );
    }
    return length === 0 ? undefined : Secret.adopt(Uint8Array.from(buffer.subarray(0, length)));
  } finally {
    buffer.fill(0);
  }
};

const readUnlockPassphrase = (descriptor: number): Secret | undefined => {
  let secret: Secret | undefined;
  try {
    secret = passphraseFrom(descriptor);
  } catch (cause) {
    closeUnlockDescriptor(descriptor);
    throw cause;
  }
  try {
    closeUnlockDescriptor(descriptor);
  } catch (cause) {
    secret?.wipe();
    throw cause;
  }
  return secret;
};

type UnlockPassphrase =
  | { readonly kind: 'given'; readonly secret: Secret }
  | { readonly kind: 'not-given' }
  | { readonly kind: 'unreadable'; readonly cause: unknown };

const notGiven: UnlockPassphrase = { kind: 'not-given' };

const unlockPassphraseFrom = (descriptor: number | undefined): UnlockPassphrase => {
  if (descriptor === undefined) return notGiven;
  try {
    const secret = readUnlockPassphrase(descriptor);
    return secret === undefined ? notGiven : { kind: 'given', secret };
  } catch (cause) {
    return { kind: 'unreadable', cause };
  }
};

const unreadableCustody = (cause?: unknown): CustodyUnavailable =>
  new CustodyUnavailable('Encrypted protected custody is unreadable', { cause });

const isKeytar = (value: unknown): value is Keytar =>
  typeof value === 'object' &&
  value !== null &&
  'getPassword' in value &&
  typeof value.getPassword === 'function' &&
  'setPassword' in value &&
  typeof value.setPassword === 'function';

const parseSecretValues = (plaintext: string): Record<string, string> => {
  const values: unknown = JSON.parse(plaintext);
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    throw unreadableCustody();
  }
  return Object.fromEntries(
    Object.entries(values).map(([key, value]) => {
      if (typeof value !== 'string') throw unreadableCustody();
      return [key, value];
    }),
  );
};

const scopedReference = (scope: string, secretRef: string): string => `${scope}/${secretRef}`;

const keychainStore = (
  keytar: Keytar,
  service: string,
  scope: string,
): ProtectedSecretValueStore => ({
  get: (secretRef) =>
    Effect.tryPromise({
      try: () => keytar.getPassword(service, scopedReference(scope, secretRef)),
      catch: custodyFailure,
    }),
  set: (secretRef, value) =>
    Effect.tryPromise({
      try: () => keytar.setPassword(service, scopedReference(scope, secretRef), value),
      catch: custodyFailure,
    }),
  remove: (secretRef) => {
    if (typeof keytar.deletePassword !== 'function') {
      return Effect.fail(
        custodyFailure(new Error('The OS keychain cannot delete protected secrets')),
      );
    }
    const deletePassword = keytar.deletePassword.bind(keytar);
    return Effect.tryPromise({
      try: () => deletePassword(service, scopedReference(scope, secretRef)),
      catch: custodyFailure,
    });
  },
});

interface EncryptedCustodyKey {
  readonly key: Buffer;
  readonly salt: Buffer;
}

type EncryptedCustodyFile =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly payload: ParsedEncryptedPayload };

const readEncryptedCustodyFile = async (filePath: string): Promise<EncryptedCustodyFile> => {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (cause) {
    if (cause instanceof Error && 'code' in cause && cause.code === 'ENOENT') {
      return { kind: 'absent' };
    }
    throw cause;
  }
  try {
    return { kind: 'present', payload: parseEncryptedPayload(JSON.parse(raw)) };
  } catch (cause) {
    throw unreadableCustody(cause);
  }
};

const decryptSecretValues = (
  custodyKey: EncryptedCustodyKey,
  payload: ParsedEncryptedPayload,
): Record<string, string> => {
  if (!payload.salt.equals(custodyKey.salt)) throw unreadableCustody();
  let plaintext: Buffer;
  try {
    plaintext = decryptWithPayloadKey({ key: custodyKey.key, payload });
  } catch (cause) {
    throw unreadableCustody(cause);
  }
  try {
    return parseSecretValues(plaintext.toString('utf8'));
  } catch (cause) {
    throw unreadableCustody(cause);
  } finally {
    plaintext.fill(0);
  }
};

const encryptedPayloadFile = async (
  filePath: string,
  custodyKey: EncryptedCustodyKey,
  values: Record<string, string>,
): Promise<StateFileWrite> => {
  await mkdir(path.dirname(filePath), { recursive: true, mode: ownerDirectoryMode });
  const payload = encryptWithPayloadKey({
    key: custodyKey.key,
    salt: custodyKey.salt,
    plaintext: JSON.stringify(values),
  });
  return { path: filePath, contents: `${JSON.stringify(payload)}\n`, mode: ownerFileMode };
};

const createEmptyCustodyFile = async (
  filePath: string,
  custodyKey: EncryptedCustodyKey,
): Promise<'created' | 'exists'> => {
  return requireCreated(
    await createStateFile(await encryptedPayloadFile(filePath, custodyKey, {})),
  );
};

const verifiedCustodyKey = (key: Buffer, payload: ParsedEncryptedPayload): EncryptedCustodyKey => {
  try {
    decryptWithPayloadKey({ key, payload }).fill(0);
  } catch (cause) {
    key.fill(0);
    if (cause instanceof EncryptedPayloadAuthenticationFailed) {
      throw new UnlockPassphraseRejected();
    }
    throw unreadableCustody(cause);
  }
  return { key, salt: payload.salt };
};

const unlockEncryptedCustody = async (input: {
  readonly filePath: string;
  readonly passphrase: Uint8Array;
  readonly deriveKey: EncryptedCustodyKeyDerivation;
  readonly fileExpected: boolean;
}): Promise<EncryptedCustodyKey> => {
  const file = await readEncryptedCustodyFile(input.filePath);
  if (file.kind === 'present') {
    const key = await input.deriveKey({ passphrase: input.passphrase, salt: file.payload.salt });
    return verifiedCustodyKey(key, file.payload);
  }
  if (input.fileExpected) throw new CustodyFileMissing();
  const salt = newEncryptedPayloadSalt();
  const created = { key: await input.deriveKey({ passphrase: input.passphrase, salt }), salt };
  let first: 'created' | 'exists';
  try {
    first = await createEmptyCustodyFile(input.filePath, created);
  } catch (cause) {
    created.key.fill(0);
    throw cause;
  }
  if (first === 'created') return created;
  created.key.fill(0);
  const existing = await readEncryptedCustodyFile(input.filePath);
  if (existing.kind === 'absent') throw unreadableCustody();
  const key = await input.deriveKey({ passphrase: input.passphrase, salt: existing.payload.salt });
  return verifiedCustodyKey(key, existing.payload);
};

const readSecretValues = async (
  filePath: string,
  custodyKey: EncryptedCustodyKey,
): Promise<Record<string, string>> => {
  const file = await readEncryptedCustodyFile(filePath);
  return file.kind === 'absent' ? {} : decryptSecretValues(custodyKey, file.payload);
};

const writeSecretValues = async (
  filePath: string,
  custodyKey: EncryptedCustodyKey,
  values: Record<string, string>,
): Promise<void> => {
  requireReplaced(await replaceStateFile(await encryptedPayloadFile(filePath, custodyKey, values)));
};

const encryptedStore = (
  filePath: string,
  custodyKey: () => Promise<EncryptedCustodyKey>,
  scope: string,
): ProtectedSecretValueStore => {
  const filePermit = Semaphore.makeUnsafe(1);
  return {
    get: (secretRef) =>
      filePermit.withPermit(
        Effect.tryPromise({
          try: async () =>
            (await readSecretValues(filePath, await custodyKey()))[
              scopedReference(scope, secretRef)
            ] ?? null,
          catch: custodyFailure,
        }),
      ),
    set: (secretRef, value) =>
      filePermit.withPermit(
        Effect.tryPromise({
          try: async () => {
            const key = await custodyKey();
            const values = await readSecretValues(filePath, key);
            values[scopedReference(scope, secretRef)] = value;
            await writeSecretValues(filePath, key, values);
          },
          catch: custodyFailure,
        }),
      ),
    remove: (secretRef) =>
      filePermit.withPermit(
        Effect.tryPromise({
          try: async () => {
            const key = await custodyKey();
            const values = await readSecretValues(filePath, key);
            const reference = scopedReference(scope, secretRef);
            if (!Object.hasOwn(values, reference)) return false;
            delete values[reference];
            await writeSecretValues(filePath, key, values);
            return true;
          },
          catch: custodyFailure,
        }),
      ),
  };
};

const matchesCustodyKey = async (input: {
  readonly custodyKey: EncryptedCustodyKey;
  readonly candidate: Uint8Array;
  readonly deriveKey: EncryptedCustodyKeyDerivation;
}): Promise<boolean> => {
  const derived = await input.deriveKey({
    passphrase: input.candidate,
    salt: input.custodyKey.salt,
  });
  try {
    return (
      derived.byteLength === input.custodyKey.key.byteLength &&
      timingSafeEqual(derived, input.custodyKey.key)
    );
  } finally {
    derived.fill(0);
  }
};

const encryptedFileCustody = (input: {
  readonly filePath: string;
  readonly installationScope: string;
  readonly custodyKey: () => Promise<EncryptedCustodyKey>;
  readonly deriveKey: EncryptedCustodyKeyDerivation;
}): Extract<ConfiguredProtectedSecretCustody, { readonly kind: 'encrypted-file' }> => ({
  kind: 'encrypted-file',
  custody: createProtectedSecretCustodyResource(
    encryptedStore(input.filePath, input.custodyKey, input.installationScope),
  ),
  filePath: input.filePath,
  matchesUnlockPassphrase: async (candidate) =>
    matchesCustodyKey({
      custodyKey: await input.custodyKey(),
      candidate,
      deriveKey: input.deriveKey,
    }),
});

export const acquireEncryptedSecretFileOccupancy = (input: {
  readonly secretFilePath: string;
  readonly busyTimeoutMs: number;
}): Effect.Effect<{ readonly databasePath: string }, ResourceUnavailable, Scope> =>
  Effect.acquireRelease(
    Effect.try({
      try: () => {
        const databasePath = `${input.secretFilePath}${encryptedSecretOccupancySuffix}`;
        const { database } = openExclusiveSqliteOccupancy({
          databasePath,
          directoryLabel: 'encrypted secret directory',
          directoryOwnership: 'user-chosen',
          tableName: 'stendar_encrypted_secret_occupancy',
          busyTimeoutMs: input.busyTimeoutMs,
        });
        return { databasePath, database };
      },
      catch: (cause) =>
        isSqliteLocked(cause)
          ? custodyFailure(new EncryptedSecretFileOccupied({ cause }))
          : unavailableCustody(
              cause instanceof Error
                ? cause.message
                : 'The encrypted secret file occupancy is unavailable',
              cause,
            ),
    }),
    ({ database }) =>
      Effect.sync(() => {
        if (database.open) database.close();
      }),
  ).pipe(Effect.map(({ databasePath }) => ({ databasePath })));

export const encryptedFileProtectedSecretCustody = (input: {
  readonly filePath: string;
  readonly passphrase: Secret;
  readonly installationScope: string;
}): Extract<ConfiguredProtectedSecretCustody, { readonly kind: 'encrypted-file' }> => {
  let unlocked: Promise<EncryptedCustodyKey> | undefined;
  const custodyKey = (): Promise<EncryptedCustodyKey> => {
    unlocked ??= input.passphrase
      .revealBytes((passphrase) =>
        unlockEncryptedCustody({
          filePath: input.filePath,
          passphrase,
          deriveKey: deriveEncryptedPayloadKey,
          fileExpected: false,
        }),
      )
      .catch((cause: unknown) => {
        unlocked = undefined;
        throw cause;
      });
    return unlocked;
  };
  return encryptedFileCustody({
    filePath: input.filePath,
    installationScope: input.installationScope,
    custodyKey,
    deriveKey: deriveEncryptedPayloadKey,
  });
};

export const configuredProtectedSecretCustody = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly configDirectory: string;
  readonly stateDirectory: string;
  readonly unlockPassphraseDescriptor: number | undefined;
  readonly installationScope: string;
  readonly loadKeychain?: () => Promise<unknown>;
  readonly deriveKey?: EncryptedCustodyKeyDerivation;
  readonly encryptedFileExpected?: boolean;
}): Effect.Effect<ConfiguredProtectedSecretCustody, ResourceUnavailable> =>
  Effect.acquireUseRelease(
    Effect.sync(() => unlockPassphraseFrom(input.unlockPassphraseDescriptor)),
    (unlock) =>
      Effect.gen(function* () {
        const recorded = readCustodyRecord(input.configDirectory);
        if (recorded.kind === 'absent') {
          return yield* Effect.fail(
            unavailableCustody('Protected custody is not recorded; run stendar setup'),
          );
        }
        if (recorded.kind === 'unreadable') {
          return yield* Effect.fail(
            unavailableCustody('Protected custody record is unreadable; run stendar setup'),
          );
        }
        if (recorded.mode === 'encrypted-file') {
          if (unlock.kind === 'unreadable') {
            return yield* Effect.fail(
              unavailableCustody('The unlock passphrase could not be read', unlock.cause),
            );
          }
          if (unlock.kind === 'not-given') {
            return yield* Effect.fail(
              unavailableCustody('Encrypted protected custody requires the unlock passphrase'),
            );
          }
          const passphrase = unlock.secret;
          const realStateDirectory = yield* Effect.try({
            try: () => realpathSync.native(input.stateDirectory),
            catch: (cause) =>
              unavailableCustody('The state directory could not be resolved', cause),
          });
          const filePath = encryptedCustodyFilePath({
            env: input.env,
            configDirectory: input.configDirectory,
            realStateDirectory,
          });
          const deriveKey = input.deriveKey ?? deriveEncryptedPayloadKey;
          const custodyKey = yield* Effect.tryPromise({
            try: () =>
              passphrase.revealBytes((bytes) =>
                unlockEncryptedCustody({
                  filePath,
                  passphrase: bytes,
                  deriveKey,
                  fileExpected: input.encryptedFileExpected === true,
                }),
              ),
            catch: unlockFailure,
          });
          return encryptedFileCustody({
            filePath,
            installationScope: input.installationScope,
            custodyKey: () => Promise.resolve(custodyKey),
            deriveKey,
          });
        }
        if (recorded.mode !== 'keychain') {
          return yield* Effect.fail(
            unavailableCustody(`Unsupported protected custody mode "${recorded.mode}"`),
          );
        }
        const loadKeychain = input.loadKeychain ?? (() => import('keytar'));
        const loaded: unknown = yield* Effect.tryPromise({
          try: loadKeychain,
          catch: (cause) => unavailableCustody(keychainUnavailableGuidance, cause),
        });
        const keytar =
          typeof loaded === 'object' && loaded !== null && 'default' in loaded
            ? loaded.default
            : loaded;
        if (!isKeytar(keytar)) {
          return yield* Effect.fail(unavailableCustody(keychainUnavailableGuidance));
        }
        return {
          kind: 'keychain',
          custody: createProtectedSecretCustodyResource(
            keychainStore(keytar, keychainCustodyService(input.env), input.installationScope),
          ),
        } satisfies ConfiguredProtectedSecretCustody;
      }),
    (unlock) =>
      Effect.sync(() => {
        if (unlock.kind === 'given') unlock.secret.wipe();
      }),
  );
