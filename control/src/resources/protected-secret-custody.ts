import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { createSecureContext, type SecureContext } from 'node:tls';
import { ExecutionPostureSchema, parseJsonAnySpelling } from '../contracts/index.js';
import { z } from 'zod';
import {
  ProtectedSecretAlreadyExists,
  ProtectedSecretMissing,
  ProtectedSecretProvenanceMissing,
  ResourceUnavailable,
  UnsupportedKeyAlgorithm,
  type InstallationIdentityStaging,
  type MessagingCredentialCustody,
  type RelayCredentialCustody,
  type ProtectedBearerDestination,
  type ProtectedBearerEntry,
  type ProtectedBearerReadPort,
  type ProtectedHandlePurpose,
  type ProtectedPublicMaterial,
  type ProtectedSecretCustodyResource,
  type ProtectedSecretHandleCustody,
  type ProtectedSecretPurpose,
} from './index.js';
import { Effect, Semaphore } from 'effect';

type StoredProtectedKey =
  | {
      readonly purpose: 'installation-identity';
      readonly algorithm: 'ecdsa-p256';
      readonly privateKeyPem: string;
      readonly publicKeyPem: string;
      readonly installationStaging: InstallationIdentityStaging;
    }
  | {
      readonly purpose: 'evidence-signing';
      readonly algorithm: 'ed25519';
      readonly privateKeyPem: string;
      readonly publicKeyPem: string;
    };

type ParsedProtectedKey =
  | StoredProtectedKey
  | {
      readonly purpose: 'installation-identity';
      readonly algorithm: 'ecdsa-p256';
      readonly privateKeyPem: string;
      readonly publicKeyPem: string;
    };

export interface RelayStaticKeyCustody {
  readonly relayStaticKey: () => Effect.Effect<CryptoKey, ResourceUnavailable>;
}

export interface WebPushKey {
  readonly signingKey: CryptoKey;
  readonly publicKey: Uint8Array<ArrayBuffer>;
}

export interface WebPushKeyCustody {
  readonly webPushKey: () => Effect.Effect<WebPushKey, ResourceUnavailable>;
}

export interface ProtectedSecretCustodyAdapter
  extends
    ProtectedSecretCustodyResource,
    ProtectedSecretHandleCustody,
    ProtectedBearerReadPort,
    RelayStaticKeyCustody,
    WebPushKeyCustody {
  readonly installationIdentitySecureContext: (input: {
    readonly certificatePem: string;
  }) => Effect.Effect<SecureContext, ResourceUnavailable | ProtectedSecretMissing>;
}

export interface ProtectedSecretValueStore {
  readonly get: (secretRef: string) => Effect.Effect<string | null, ResourceUnavailable>;
  readonly set: (secretRef: string, value: string) => Effect.Effect<void, ResourceUnavailable>;
  readonly remove: (secretRef: string) => Effect.Effect<boolean, ResourceUnavailable>;
}

const secretReference = (purpose: ProtectedSecretPurpose): string =>
  `protected-secret-custody:${purpose}`;

const handleReference = (purpose: ProtectedHandlePurpose, handle: string): string =>
  `protected-secret-custody:${purpose}:${handle}`;

const handleIndexReference = (purpose: ProtectedHandlePurpose): string =>
  `protected-secret-custody:${purpose}:index`;

const handlePatterns: Readonly<Record<ProtectedHandlePurpose, RegExp>> = {
  'provider-credential': /^pcr_[0-9a-f]{32}$/u,
  'messaging-credential': /^mcr_[0-9a-f]{32}$/u,
  'relay-credential': /^rcr_[0-9a-f]{32}$/u,
};

const RELAY_STATIC_KEY_REFERENCE = 'protected-secret-custody:relay-static-key';
const WEB_PUSH_KEY_REFERENCE = 'protected-secret-custody:web-push-key';

interface StoredHandleKey {
  readonly purpose: ProtectedHandlePurpose;
  readonly algorithm: 'ecdsa-p256';
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
}

type StoredHandleEntry =
  | { readonly kind: 'signing_key'; readonly key: StoredHandleKey }
  | { readonly kind: 'opaque_bearer'; readonly entry: ProtectedBearerEntry };

const BEARER_HANDLE_CANNOT_SIGN =
  'protected secret handle names an opaque bearer entry, not a signing key';
const SIGNING_KEY_HANDLE_IS_NOT_BEARER =
  'protected secret handle names a signing key, not an opaque bearer entry';

const custodyFailure = (cause: unknown): ResourceUnavailable =>
  new ResourceUnavailable({
    resource: 'protected-secret-custody',
    cause,
  });

const publicKeyFingerprint = (publicKeyPem: string): string =>
  createHash('sha256')
    .update(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }))
    .digest('hex');

const publicMaterial = (key: ParsedProtectedKey): ProtectedPublicMaterial => {
  const shared = {
    publicKeyPem: key.publicKeyPem,
    fingerprint: publicKeyFingerprint(key.publicKeyPem),
  };
  if (key.purpose === 'installation-identity' && !('installationStaging' in key)) {
    throw new ProtectedSecretProvenanceMissing({ purpose: key.purpose });
  }
  return key.purpose === 'installation-identity'
    ? {
        purpose: key.purpose,
        algorithm: key.algorithm,
        installationStaging: key.installationStaging,
        ...shared,
      }
    : {
        purpose: key.purpose,
        algorithm: key.algorithm,
        ...shared,
      };
};

const isInstallationStaging = (
  value: unknown,
): value is { readonly installationId: string; readonly stagingId: string } =>
  typeof value === 'object' &&
  value !== null &&
  'installationId' in value &&
  typeof value.installationId === 'string' &&
  'stagingId' in value &&
  typeof value.stagingId === 'string';

const parseStoredKey = (value: string): ParsedProtectedKey => {
  const parsed = parseJsonAnySpelling(value);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    !('purpose' in parsed) ||
    !('algorithm' in parsed) ||
    !('privateKeyPem' in parsed) ||
    !('publicKeyPem' in parsed) ||
    (parsed.purpose !== 'installation-identity' && parsed.purpose !== 'evidence-signing') ||
    (parsed.algorithm !== 'ecdsa-p256' && parsed.algorithm !== 'ed25519') ||
    typeof parsed.privateKeyPem !== 'string' ||
    typeof parsed.publicKeyPem !== 'string' ||
    ('installationStaging' in parsed &&
      (typeof parsed.installationStaging !== 'object' ||
        parsed.installationStaging === null ||
        !('installationId' in parsed.installationStaging) ||
        typeof parsed.installationStaging.installationId !== 'string' ||
        parsed.installationStaging.installationId.length === 0 ||
        !('stagingId' in parsed.installationStaging) ||
        typeof parsed.installationStaging.stagingId !== 'string' ||
        parsed.installationStaging.stagingId.length === 0))
  ) {
    throw new Error('protected secret custody record is malformed');
  }
  const privateKey = createPrivateKey(parsed.privateKeyPem);
  const expectedPublicKey = createPublicKey(privateKey)
    .export({ type: 'spki', format: 'pem' })
    .toString();
  if (expectedPublicKey !== parsed.publicKeyPem) {
    throw new Error('protected secret custody key pair does not match');
  }
  const parsedInstallationStaging =
    'installationStaging' in parsed && isInstallationStaging(parsed.installationStaging)
      ? parsed.installationStaging
      : undefined;
  const installationStaging =
    parsedInstallationStaging === undefined
      ? undefined
      : {
          installationId: parsedInstallationStaging.installationId,
          stagingId: parsedInstallationStaging.stagingId,
        };
  if (
    (parsed.purpose === 'installation-identity' && parsed.algorithm !== 'ecdsa-p256') ||
    (parsed.purpose === 'evidence-signing' &&
      (parsed.algorithm !== 'ed25519' || installationStaging !== undefined))
  ) {
    throw new Error('protected secret custody purpose metadata does not match key algorithm');
  }
  return parsed.purpose === 'installation-identity' && installationStaging !== undefined
    ? {
        purpose: parsed.purpose,
        algorithm: 'ecdsa-p256',
        privateKeyPem: parsed.privateKeyPem,
        publicKeyPem: parsed.publicKeyPem,
        installationStaging,
      }
    : parsed.purpose === 'installation-identity'
      ? {
          purpose: parsed.purpose,
          algorithm: 'ecdsa-p256',
          privateKeyPem: parsed.privateKeyPem,
          publicKeyPem: parsed.publicKeyPem,
        }
      : {
          purpose: parsed.purpose,
          algorithm: 'ed25519',
          privateKeyPem: parsed.privateKeyPem,
          publicKeyPem: parsed.publicKeyPem,
        };
};

const generateStoredKey = (
  purpose: ProtectedSecretPurpose,
  installationStaging?: InstallationIdentityStaging,
): StoredProtectedKey => {
  const pair =
    purpose === 'installation-identity'
      ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      : generateKeyPairSync('ed25519');
  const keys = {
    privateKeyPem: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKeyPem: pair.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
  };
  return purpose === 'installation-identity'
    ? {
        purpose,
        algorithm: 'ecdsa-p256',
        installationStaging: installationStaging!,
        ...keys,
      }
    : {
        purpose,
        algorithm: 'ed25519',
        ...keys,
      };
};

const malformedRecord = (): ResourceUnavailable =>
  custodyFailure(new Error('protected secret custody record is malformed'));

const parseJson = (value: string): Effect.Effect<unknown, ResourceUnavailable> =>
  Effect.try({ try: () => parseJsonAnySpelling(value), catch: malformedRecord });

const parseHandleIndex = (
  purpose: ProtectedHandlePurpose,
  value: string | null,
): Effect.Effect<string[], ResourceUnavailable> =>
  value === null
    ? Effect.succeed([])
    : Effect.flatMap(parseJson(value), (parsed) =>
        typeof parsed === 'object' &&
        parsed !== null &&
        'handles' in parsed &&
        Array.isArray(parsed.handles) &&
        parsed.handles.every(
          (handle): handle is string =>
            typeof handle === 'string' && handlePatterns[purpose].test(handle),
        )
          ? Effect.succeed(parsed.handles)
          : Effect.fail(malformedRecord()),
      );

const BearerDestinationSchema = z.union([
  z.object({ kind: z.literal('telegram') }),
  z.object({ kind: z.literal('relay') }),
  z.object({
    kind: z.literal('connector_rail'),
    connectorId: z.string(),
    rail: ExecutionPostureSchema,
    slot: z.string(),
  }),
]) satisfies z.ZodType<ProtectedBearerDestination>;

const parseHandleEntry = (
  purpose: ProtectedHandlePurpose,
  value: string,
): Effect.Effect<StoredHandleEntry, ResourceUnavailable> =>
  Effect.flatMap(
    parseJson(value),
    (parsed): Effect.Effect<StoredHandleEntry, ResourceUnavailable> => {
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        !('purpose' in parsed) ||
        parsed.purpose !== purpose
      ) {
        return Effect.fail(malformedRecord());
      }
      if ('kind' in parsed) {
        const destination = BearerDestinationSchema.safeParse(
          'destination' in parsed ? parsed.destination : undefined,
        );
        return parsed.kind === 'opaque_bearer' &&
          'value' in parsed &&
          typeof parsed.value === 'string' &&
          destination.success
          ? Effect.succeed({
              kind: 'opaque_bearer',
              entry: { kind: 'opaque_bearer', value: parsed.value, destination: destination.data },
            })
          : Effect.fail(malformedRecord());
      }
      return 'algorithm' in parsed &&
        parsed.algorithm === 'ecdsa-p256' &&
        'privateKeyPem' in parsed &&
        typeof parsed.privateKeyPem === 'string' &&
        'publicKeyPem' in parsed &&
        typeof parsed.publicKeyPem === 'string'
        ? Effect.succeed({
            kind: 'signing_key',
            key: {
              purpose,
              algorithm: 'ecdsa-p256',
              privateKeyPem: parsed.privateKeyPem,
              publicKeyPem: parsed.publicKeyPem,
            },
          })
        : Effect.fail(malformedRecord());
    },
  );

const detectedKeyAlgorithm = (privateKey: KeyObject): UnsupportedKeyAlgorithm['detected'] => {
  switch (privateKey.asymmetricKeyType) {
    case 'ed25519':
      return 'ed25519';
    case 'rsa':
    case 'rsa-pss':
      return 'rsa';
    case 'ec':
      return 'ec-other-curve';
    case undefined:
    case 'dh':
    case 'dsa':
    case 'ed448':
    case 'ml-dsa-44':
    case 'ml-dsa-65':
    case 'ml-dsa-87':
    case 'ml-kem-1024':
    case 'ml-kem-512':
    case 'ml-kem-768':
    case 'slh-dsa-sha2-128f':
    case 'slh-dsa-sha2-128s':
    case 'slh-dsa-sha2-192f':
    case 'slh-dsa-sha2-192s':
    case 'slh-dsa-sha2-256f':
    case 'slh-dsa-sha2-256s':
    case 'slh-dsa-shake-128f':
    case 'slh-dsa-shake-128s':
    case 'slh-dsa-shake-192f':
    case 'slh-dsa-shake-192s':
    case 'slh-dsa-shake-256f':
    case 'slh-dsa-shake-256s':
    case 'x25519':
    case 'x448':
    default:
      return 'unrecognized';
  }
};

const importedKey = (
  purpose: ProtectedHandlePurpose,
  privateKeyPem: string,
): Effect.Effect<StoredHandleKey, UnsupportedKeyAlgorithm> =>
  Effect.flatMap(
    Effect.try({
      try: () => createPrivateKey(privateKeyPem),
      catch: () => new UnsupportedKeyAlgorithm({ detected: 'unrecognized' }),
    }),
    (privateKey) =>
      privateKey.asymmetricKeyType === 'ec' &&
      privateKey.asymmetricKeyDetails?.namedCurve === 'prime256v1'
        ? Effect.succeed({
            purpose,
            algorithm: 'ecdsa-p256',
            privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
            publicKeyPem: createPublicKey(privateKey)
              .export({ type: 'spki', format: 'pem' })
              .toString(),
          })
        : Effect.fail(new UnsupportedKeyAlgorithm({ detected: detectedKeyAlgorithm(privateKey) })),
  );

const validHandle = (purpose: ProtectedHandlePurpose, handle: string): Effect.Effect<void> =>
  handlePatterns[purpose].test(handle)
    ? Effect.void
    : Effect.die(new Error('protected secret handle is malformed'));

const signatureAlgorithm = (key: ParsedProtectedKey): 'sha256' | null =>
  key.algorithm === 'ecdsa-p256' ? 'sha256' : null;

const newRelayStaticKeyRecord = (): string => {
  const { privateKey } = generateKeyPairSync('x25519');
  return JSON.stringify({
    purpose: 'relay-static-key',
    algorithm: 'x25519',
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
};

const importRelayStaticKey = async (privateKeyPem: string): Promise<CryptoKey> => {
  const privateKey = createPrivateKey(privateKeyPem);
  if (privateKey.asymmetricKeyType !== 'x25519') {
    throw new Error('the relay static key is not an X25519 key');
  }
  return crypto.subtle.importKey(
    'pkcs8',
    privateKey.export({ type: 'pkcs8', format: 'der' }),
    { name: 'X25519' },
    false,
    ['deriveBits'],
  );
};

const relayStaticPrivateKey = (record: string): Effect.Effect<CryptoKey, ResourceUnavailable> =>
  Effect.flatMap(parseJson(record), (parsed) => {
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('purpose' in parsed) ||
      parsed.purpose !== 'relay-static-key' ||
      !('algorithm' in parsed) ||
      parsed.algorithm !== 'x25519' ||
      !('privateKeyPem' in parsed) ||
      typeof parsed.privateKeyPem !== 'string'
    ) {
      return Effect.fail(malformedRecord());
    }
    const { privateKeyPem } = parsed;
    return Effect.tryPromise({
      try: () => importRelayStaticKey(privateKeyPem),
      catch: custodyFailure,
    });
  });

const newWebPushKeyRecord = (): string => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return JSON.stringify({
    purpose: 'web-push-key',
    algorithm: 'ecdsa-p256',
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  });
};

const importWebPushKey = async (privateKeyPem: string): Promise<WebPushKey> => {
  const privateKey = createPrivateKey(privateKeyPem);
  if (
    privateKey.asymmetricKeyType !== 'ec' ||
    privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1'
  ) {
    throw new Error('the web push key is not a P-256 key');
  }
  const signingKey = await crypto.subtle.importKey(
    'pkcs8',
    privateKey.export({ type: 'pkcs8', format: 'der' }),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
  const exported = await crypto.subtle.exportKey(
    'raw',
    await crypto.subtle.importKey('spki', publicKey, { name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'verify',
    ]),
  );
  return { signingKey, publicKey: new Uint8Array(exported) };
};

const webPushKeyOf = (record: string): Effect.Effect<WebPushKey, ResourceUnavailable> =>
  Effect.flatMap(parseJson(record), (parsed) => {
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      !('purpose' in parsed) ||
      parsed.purpose !== 'web-push-key' ||
      !('algorithm' in parsed) ||
      parsed.algorithm !== 'ecdsa-p256' ||
      !('privateKeyPem' in parsed) ||
      typeof parsed.privateKeyPem !== 'string'
    ) {
      return Effect.fail(malformedRecord());
    }
    const { privateKeyPem } = parsed;
    return Effect.tryPromise({
      try: () => importWebPushKey(privateKeyPem),
      catch: custodyFailure,
    });
  });

export const createProtectedSecretCustodyResource = (
  store: ProtectedSecretValueStore,
): ProtectedSecretCustodyAdapter => {
  const generationPermit = Semaphore.makeUnsafe(1);
  const handlePermit = Semaphore.makeUnsafe(1);
  const storedKey = <Key>(input: {
    readonly reference: string;
    readonly create: () => string;
    readonly open: (record: string) => Effect.Effect<Key, ResourceUnavailable>;
  }): (() => Effect.Effect<Key, ResourceUnavailable>) => {
    const permit = Semaphore.makeUnsafe(1);
    return () =>
      permit.withPermit(
        Effect.gen(function* () {
          const existing = yield* store.get(input.reference);
          if (existing !== null) return yield* input.open(existing);
          const record = yield* Effect.try({ try: input.create, catch: custodyFailure });
          yield* store.set(input.reference, record);
          return yield* input.open(record);
        }),
      );
  };
  const readHandleIndex = (purpose: ProtectedHandlePurpose) =>
    Effect.flatMap(store.get(handleIndexReference(purpose)), (value) =>
      parseHandleIndex(purpose, value),
    );
  const writeHandleIndex = (purpose: ProtectedHandlePurpose, handles: readonly string[]) =>
    store.set(handleIndexReference(purpose), JSON.stringify({ handles: [...handles].sort() }));
  const storeNewHandleEntry = (purpose: ProtectedHandlePurpose, handle: string, entry: string) =>
    Effect.gen(function* () {
      if ((yield* store.get(handleReference(purpose, handle))) !== null) {
        return yield* Effect.fail(new ProtectedSecretAlreadyExists({ purpose, handle }));
      }
      const handles = yield* readHandleIndex(purpose);
      yield* writeHandleIndex(purpose, [...new Set([...handles, handle])]);
      yield* store.set(handleReference(purpose, handle), entry);
    });
  const load = (
    purpose: ProtectedSecretPurpose,
  ): Effect.Effect<ParsedProtectedKey, ResourceUnavailable | ProtectedSecretMissing> =>
    Effect.gen(function* () {
      const value = yield* store.get(secretReference(purpose));
      if (value === null) {
        return yield* Effect.fail(new ProtectedSecretMissing({ purpose }));
      }
      return yield* Effect.try({
        try: () => parseStoredKey(value),
        catch: custodyFailure,
      });
    });

  const withPrivateKey = <A>(
    purpose: ProtectedSecretPurpose,
    operation: (key: ParsedProtectedKey, privateKey: KeyObject) => A,
  ) =>
    Effect.flatMap(load(purpose), (key) =>
      Effect.try({
        try: () => operation(key, createPrivateKey(key.privateKeyPem)),
        catch: custodyFailure,
      }),
    );

  return {
    generate: (input) =>
      generationPermit.withPermit(
        Effect.gen(function* () {
          const { purpose, rotation } = input;
          const existing = yield* store.get(secretReference(purpose));
          if (existing !== null && rotation === 'forbid') {
            return yield* Effect.fail(new ProtectedSecretAlreadyExists({ purpose }));
          }
          const key = yield* Effect.try({
            try: () =>
              generateStoredKey(
                purpose,
                purpose === 'installation-identity' ? input.installationStaging : undefined,
              ),
            catch: custodyFailure,
          });
          yield* store.set(secretReference(purpose), JSON.stringify(key));
          return publicMaterial(key);
        }),
      ),
    sign: ({ purpose, payload }) =>
      withPrivateKey(
        purpose,
        (key, privateKey) => new Uint8Array(sign(signatureAlgorithm(key), payload, privateKey)),
      ),
    verify: ({ purpose, payload, signature }) =>
      Effect.flatMap(load(purpose), (key) =>
        Effect.try({
          try: () =>
            verify(signatureAlgorithm(key), payload, createPublicKey(key.publicKeyPem), signature),
          catch: custodyFailure,
        }),
      ),
    listPurposes: () =>
      Effect.map(
        Effect.forEach(['installation-identity', 'evidence-signing'] as const, (purpose) =>
          Effect.map(store.get(secretReference(purpose)), (value) =>
            value === null ? null : purpose,
          ),
        ),
        (purposes) => purposes.filter((purpose) => purpose !== null),
      ),
    exportPublicMaterial: (purpose) =>
      Effect.flatMap(load(purpose), (key) =>
        Effect.try({
          try: () => publicMaterial(key),
          catch: (cause) =>
            cause instanceof ProtectedSecretProvenanceMissing ? cause : custodyFailure(cause),
        }),
      ),
    installationIdentitySecureContext: ({ certificatePem }) =>
      Effect.flatMap(load('installation-identity'), (key) =>
        Effect.try({
          try: () => createSecureContext({ cert: certificatePem, key: key.privateKeyPem }),
          catch: custodyFailure,
        }),
      ),
    importBearer: ({ purpose, handle, value, destination }) =>
      Effect.andThen(
        validHandle(purpose, handle),
        handlePermit.withPermit(
          Effect.as(
            storeNewHandleEntry(
              purpose,
              handle,
              JSON.stringify({ purpose, kind: 'opaque_bearer', value, destination }),
            ),
            { handle, destination },
          ),
        ),
      ),
    readBearer: ({ purpose, handle }) =>
      Effect.andThen(
        validHandle(purpose, handle),
        handlePermit.withPermit(
          Effect.gen(function* () {
            const value = yield* store.get(handleReference(purpose, handle));
            if (value === null) {
              return yield* Effect.fail(new ProtectedSecretMissing({ purpose, handle }));
            }
            const stored = yield* parseHandleEntry(purpose, value);
            return stored.kind === 'opaque_bearer'
              ? stored.entry
              : yield* Effect.die(new Error(SIGNING_KEY_HANDLE_IS_NOT_BEARER));
          }),
        ),
      ),
    importSigningKey: ({ purpose, handle, privateKeyPem }) =>
      Effect.gen(function* () {
        yield* validHandle(purpose, handle);
        const key = yield* importedKey(purpose, privateKeyPem);
        return yield* handlePermit.withPermit(
          Effect.as(storeNewHandleEntry(purpose, handle, JSON.stringify(key)), {
            handle,
            algorithm: key.algorithm,
            publicKeyFingerprint: publicKeyFingerprint(key.publicKeyPem),
          }),
        );
      }),
    signWithHandle: ({ purpose, handle, payload, encoding }) =>
      Effect.andThen(
        validHandle(purpose, handle),
        handlePermit.withPermit(
          Effect.gen(function* () {
            const value = yield* store.get(handleReference(purpose, handle));
            if (value === null) {
              return yield* Effect.fail(new ProtectedSecretMissing({ purpose, handle }));
            }
            const stored = yield* parseHandleEntry(purpose, value);
            if (stored.kind === 'opaque_bearer') {
              return yield* Effect.die(new Error(BEARER_HANDLE_CANNOT_SIGN));
            }
            return yield* Effect.try({
              try: () =>
                new Uint8Array(
                  sign('sha256', payload, {
                    key: createPrivateKey(stored.key.privateKeyPem),
                    dsaEncoding: encoding,
                  }),
                ),
              catch: custodyFailure,
            });
          }),
        ),
      ),
    deleteHandle: ({ purpose, handle }) =>
      Effect.andThen(
        validHandle(purpose, handle),
        handlePermit.withPermit(
          Effect.gen(function* () {
            const deleted = yield* store.remove(handleReference(purpose, handle));
            const handles = yield* readHandleIndex(purpose);
            if (handles.includes(handle)) {
              yield* writeHandleIndex(
                purpose,
                handles.filter((listed) => listed !== handle),
              );
            }
            return { deleted };
          }),
        ),
      ),
    relayStaticKey: storedKey({
      reference: RELAY_STATIC_KEY_REFERENCE,
      create: newRelayStaticKeyRecord,
      open: relayStaticPrivateKey,
    }),
    webPushKey: storedKey({
      reference: WEB_PUSH_KEY_REFERENCE,
      create: newWebPushKeyRecord,
      open: webPushKeyOf,
    }),
    listHandles: ({ purpose }) =>
      handlePermit.withPermit(
        Effect.gen(function* () {
          const handles = yield* readHandleIndex(purpose);
          const stored = yield* Effect.filter(handles, (handle) =>
            Effect.map(store.get(handleReference(purpose, handle)), (value) => value !== null),
          );
          if (stored.length !== handles.length) {
            yield* writeHandleIndex(purpose, stored);
          }
          return [...stored].sort();
        }),
      ),
  };
};

export const messagingCredentialCustody = (
  custody: ProtectedSecretHandleCustody,
): MessagingCredentialCustody => {
  const purpose = 'messaging-credential';
  return {
    importBearer: ({ handle, value, destination }) =>
      custody.importBearer({ purpose, handle, value, destination }),
    deleteHandle: ({ handle }) => custody.deleteHandle({ purpose, handle }),
    listHandles: () => custody.listHandles({ purpose }),
  };
};

export const relayCredentialCustody = (
  custody: ProtectedSecretHandleCustody & ProtectedBearerReadPort,
): RelayCredentialCustody => {
  const purpose = 'relay-credential';
  return {
    importBearer: ({ handle, value, destination }) =>
      custody.importBearer({ purpose, handle, value, destination }),
    readBearer: ({ handle }) => custody.readBearer({ purpose, handle }),
    deleteHandle: ({ handle }) => custody.deleteHandle({ purpose, handle }),
    listHandles: () => custody.listHandles({ purpose }),
  };
};
