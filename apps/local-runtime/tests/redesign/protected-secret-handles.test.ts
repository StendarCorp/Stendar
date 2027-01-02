import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify,
  type KeyObject,
} from 'node:crypto';
import { Cause, Effect, Exit, Fiber, Schema } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configuredProtectedSecretCustody,
  decryptScryptAesGcmPayload,
  deriveEncryptedPayloadKey,
  encryptedFileProtectedSecretCustody,
  encryptWithPayloadKey,
  newEncryptedPayloadSalt,
  parseEncryptedPayload,
} from '../../src/adapters/configured-protected-secret-custody.js';
import {
  createProtectedSecretCustodyResource,
  messagingCredentialCustody,
  relayCredentialCustody,
  type ProtectedSecretCustodyAdapter,
  type ProtectedSecretValueStore,
} from '@stendar/control/resources/protected-secret-custody';
import {
  ProtectedSecretAlreadyExists,
  ProtectedSecretMissing,
  ResourceUnavailable,
  Secret,
  UnsupportedKeyAlgorithm,
} from '@stendar/control/resources';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const installationScope = 'installation-handles';
const passphrase = 'handle-custody-passphrase';
const keychainService = 'stendar-handle-fixture';

interface Backend {
  readonly custody: ProtectedSecretCustodyAdapter;
  readonly read: (account: string) => Promise<string | null>;
  readonly write: (account: string, value: string) => Promise<void>;
  readonly nextWriteBegins: () => Promise<void>;
}

interface KeychainCall {
  readonly kind: 'get' | 'set' | 'delete';
  readonly account: string;
}

const decodeStoredValues = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.String));

const temporaryDirectory = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-handle-custody-'));
  directories.push(directory);
  return directory;
};

const encryptedFileBackend = async (): Promise<Backend> => {
  const configured = encryptedFileProtectedSecretCustody({
    filePath: path.join(temporaryDirectory(), 'secrets.enc.json'),
    passphrase: Secret.fromText(passphrase),
    installationScope,
  });
  if (configured.kind !== 'encrypted-file') throw new Error('expected encrypted-file custody');
  const { filePath } = configured;
  const readValues = async (): Promise<Readonly<Record<string, string>>> =>
    fs.existsSync(filePath)
      ? decodeStoredValues(
          JSON.parse(
            (
              await decryptScryptAesGcmPayload({
                passphrase: Secret.fromText(passphrase),
                payload: JSON.parse(fs.readFileSync(filePath, 'utf8')),
              })
            ).toString('utf8'),
          ),
        )
      : {};
  return {
    custody: configured.custody,
    read: async (account) => (await readValues())[account] ?? null,
    write: async (account, value) => {
      const values = { ...(await readValues()), [account]: value };
      const salt = fs.existsSync(filePath)
        ? parseEncryptedPayload(JSON.parse(fs.readFileSync(filePath, 'utf8'))).salt
        : newEncryptedPayloadSalt();
      const key = await deriveEncryptedPayloadKey({
        passphrase: Buffer.from(passphrase, 'utf8'),
        salt,
      });
      const payload = encryptWithPayloadKey({ key, salt, plaintext: JSON.stringify(values) });
      key.fill(0);
      fs.writeFileSync(filePath, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
    },
    nextWriteBegins: async () => {
      let files: readonly string[] = [];
      while (files.length < 2) files = await fs.promises.readdir(path.dirname(filePath));
    },
  };
};

const recordingKeychain = (options: { readonly deletePassword: boolean }) => {
  const values = new Map<string, string>();
  const calls: KeychainCall[] = [];
  const writes = new EventEmitter();
  const beginWrite = async (): Promise<void> => {
    writes.emit('begin');
    await fs.promises.stat(os.tmpdir());
  };
  const keychain = {
    getPassword: async (service: string, account: string) => {
      calls.push({ kind: 'get', account });
      return values.get(`${service}\0${account}`) ?? null;
    },
    setPassword: async (service: string, account: string, value: string) => {
      calls.push({ kind: 'set', account });
      await beginWrite();
      values.set(`${service}\0${account}`, value);
    },
  };
  return {
    values,
    calls,
    writes,
    module: options.deletePassword
      ? {
          ...keychain,
          deletePassword: async (service: string, account: string) => {
            calls.push({ kind: 'delete', account });
            await beginWrite();
            return values.delete(`${service}\0${account}`);
          },
        }
      : keychain,
  };
};

const keychainConfigDirectory = (): string => {
  const directory = temporaryDirectory();
  fs.writeFileSync(
    path.join(directory, 'custody.json'),
    JSON.stringify({ version: 'custody.v1', mode: 'keychain' }),
  );
  return directory;
};

const keychainBackend = async (
  options: { readonly deletePassword: boolean } = { deletePassword: true },
): Promise<Backend & { readonly keychainCalls: () => readonly KeychainCall[] }> => {
  const keychain = recordingKeychain(options);
  const configured = await Effect.runPromise(
    configuredProtectedSecretCustody({
      env: { STENDAR_LOCAL_RUNTIME_SECRET_SERVICE: keychainService },
      configDirectory: keychainConfigDirectory(),
      stateDirectory: temporaryDirectory(),
      unlockPassphraseDescriptor: undefined,
      installationScope,
      loadKeychain: async () => ({ default: keychain.module }),
    }),
  );
  if (configured.kind !== 'keychain') throw new Error('expected keychain custody');
  return {
    custody: configured.custody,
    read: async (account) => keychain.values.get(`${keychainService}\0${account}`) ?? null,
    write: async (account, value) => {
      keychain.values.set(`${keychainService}\0${account}`, value);
    },
    nextWriteBegins: async () => {
      await once(keychain.writes, 'begin');
    },
    keychainCalls: () => [...keychain.calls],
  };
};

const backends = [
  { name: 'encrypted-file', open: encryptedFileBackend },
  { name: 'keychain', open: () => keychainBackend() },
] as const;

const handle = (digit: string): string => `pcr_${digit.repeat(32)}`;

const p256KeyPair = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });

const sec1Pem = (privateKey: KeyObject): string =>
  privateKey.export({ type: 'sec1', format: 'pem' }).toString();

const pkcs8Pem = (privateKey: KeyObject): string =>
  privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

const malformedPem = (): string =>
  sec1Pem(p256KeyPair().privateKey)
    .split('\n')
    .map((line) => (line.startsWith('-----') || line === '' ? line : 'AAAA'))
    .join('\n');

const unsupportedKeys = [
  {
    detected: 'ed25519',
    privateKeyPem: () => pkcs8Pem(generateKeyPairSync('ed25519').privateKey),
  },
  {
    detected: 'rsa',
    privateKeyPem: () => pkcs8Pem(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey),
  },
  {
    detected: 'ec-other-curve',
    privateKeyPem: () => sec1Pem(generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey),
  },
  { detected: 'unrecognized', privateKeyPem: malformedPem },
] as const;

const uppercaseHandle = `pcr_${'A'.repeat(32)}`;

const malformedHandles = [
  uppercaseHandle,
  `pcr_${'a'.repeat(31)}`,
  'pcr_index',
  `pcr_${'a'.repeat(32)}/../protected-secret-custody:installation-identity`,
];

const entryAccount = (value: string): string =>
  `${installationScope}/protected-secret-custody:provider-credential:${value}`;

const indexAccount = `${installationScope}/protected-secret-custody:provider-credential:index`;

const m2Accounts = [
  `${installationScope}/protected-secret-custody:installation-identity`,
  `${installationScope}/protected-secret-custody:evidence-signing`,
];

const legacyAccount = 'connector:installation-legacy:0123456789abcdef';

const payload = new TextEncoder().encode('coinbase-jwt-signing-input');

const importKey = (custody: ProtectedSecretCustodyAdapter, value: string, privateKeyPem: string) =>
  custody.importSigningKey({ purpose: 'provider-credential', handle: value, privateKeyPem });

const signWith = (
  custody: ProtectedSecretCustodyAdapter,
  value: string,
  encoding: 'ieee-p1363' | 'der' = 'ieee-p1363',
) => custody.signWithHandle({ purpose: 'provider-credential', handle: value, payload, encoding });

const deleteKey = (custody: ProtectedSecretCustodyAdapter, value: string) =>
  custody.deleteHandle({ purpose: 'provider-credential', handle: value });

const listKeys = (custody: ProtectedSecretCustodyAdapter) =>
  custody.listHandles({ purpose: 'provider-credential' });

const signs = (custody: ProtectedSecretCustodyAdapter, value: string): Promise<boolean> =>
  Effect.runPromiseExit(signWith(custody, value)).then(Exit.isSuccess);

const importKeys = (custody: ProtectedSecretCustodyAdapter, handles: readonly string[]) =>
  Effect.runPromise(
    Effect.forEach(handles, (value) =>
      importKey(custody, value, pkcs8Pem(p256KeyPair().privateKey)),
    ),
  );

const typedFailure = async (effect: Effect.Effect<unknown, unknown>): Promise<unknown> => {
  const exit = await Effect.runPromiseExit(effect);
  if (!Exit.isFailure(exit) || !Cause.hasFails(exit.cause)) {
    throw new Error('expected handle custody to fail with a typed failure');
  }
  return Cause.squash(exit.cause);
};

const defect = async (effect: Effect.Effect<unknown, unknown>): Promise<unknown> => {
  const exit = await Effect.runPromiseExit(effect);
  if (!Exit.isFailure(exit) || !Cause.hasDies(exit.cause)) {
    throw new Error('expected handle custody to die with a defect');
  }
  return Cause.squash(exit.cause);
};

const expectNoPrivateMaterial = (value: unknown, privateKeyPem: string): void => {
  const rendered = inspect(value, { depth: null, showHidden: true });
  expect(rendered).not.toContain('PRIVATE KEY');
  expect(rendered).not.toContain(privateKeyPem.split('\n')[1]);
};

const generateM2Keys = (custody: ProtectedSecretCustodyAdapter) =>
  Effect.runPromise(
    Effect.all([
      custody.generate({
        purpose: 'installation-identity',
        rotation: 'forbid',
        installationStaging: { installationId: 'installation-123', stagingId: 'staging-1' },
      }),
      custody.generate({ purpose: 'evidence-signing', rotation: 'forbid' }),
    ]),
  );

const handleOperations = (custody: ProtectedSecretCustodyAdapter) =>
  [
    () => importKeys(custody, [handle('3'), handle('7'), handle('b')]),
    () =>
      Effect.runPromiseExit(importKey(custody, handle('3'), pkcs8Pem(p256KeyPair().privateKey))),
    () => Effect.runPromise(signWith(custody, handle('7'), 'der')),
    () => Effect.runPromise(deleteKey(custody, handle('3'))),
    () => Effect.runPromise(deleteKey(custody, handle('3'))),
    () => Effect.runPromise(listKeys(custody)),
  ] as const;

const runHandleOperations = async (custody: ProtectedSecretCustodyAdapter): Promise<void> => {
  for (const operation of handleOperations(custody)) await operation();
};

const jupiterDestination = {
  kind: 'connector_rail',
  connectorId: 'solana-jupiter',
  rail: 'live_rail',
  slot: 'jupiter_api_key',
} as const;

const bearerValue = (): string => `bearer-${randomBytes(16).toString('hex')}`;

const importBearer = (custody: ProtectedSecretCustodyAdapter, value: string, bearer: string) =>
  custody.importBearer({
    purpose: 'provider-credential',
    handle: value,
    value: bearer,
    destination: jupiterDestination,
  });

const readBearer = (custody: ProtectedSecretCustodyAdapter, value: string) =>
  custody.readBearer({ purpose: 'provider-credential', handle: value });

const expectNoBearerValue = (value: unknown, bearer: string): void => {
  expect(inspect(value, { depth: null, showHidden: true })).not.toContain(bearer);
};

const messagingHandle = (digit: string): string => `mcr_${digit.repeat(32)}`;

const telegramDestination = { kind: 'telegram' } as const;

const messagingEntryAccount = (value: string): string =>
  `${installationScope}/protected-secret-custody:messaging-credential:${value}`;

const messagingIndexAccount = `${installationScope}/protected-secret-custody:messaging-credential:index`;

const importMessagingBearer = (
  custody: ProtectedSecretCustodyAdapter,
  value: string,
  bearer: string,
) =>
  custody.importBearer({
    purpose: 'messaging-credential',
    handle: value,
    value: bearer,
    destination: telegramDestination,
  });

const readMessagingBearer = (custody: ProtectedSecretCustodyAdapter, value: string) =>
  custody.readBearer({ purpose: 'messaging-credential', handle: value });

const listMessagingHandles = (custody: ProtectedSecretCustodyAdapter) =>
  custody.listHandles({ purpose: 'messaging-credential' });

describe.each(backends)('protected secret handle custody over $name', ({ open }) => {
  it.each([
    { form: 'SEC1', pem: sec1Pem },
    { form: 'PKCS #8', pem: pkcs8Pem },
  ])(
    'signs with an imported $form P-256 key in the requested encoding, verifiable with the generated public key',
    async ({ pem }) => {
      const backend = await open();
      const pair = p256KeyPair();

      const imported = await Effect.runPromise(
        importKey(backend.custody, handle('a'), pem(pair.privateKey)),
      );
      const [p1363, der] = await Effect.runPromise(
        Effect.all([
          signWith(backend.custody, handle('a'), 'ieee-p1363'),
          signWith(backend.custody, handle('a'), 'der'),
        ]),
      );

      expect(imported).toEqual({
        handle: handle('a'),
        algorithm: 'ecdsa-p256',
        publicKeyFingerprint: createHash('sha256')
          .update(pair.publicKey.export({ type: 'spki', format: 'der' }))
          .digest('hex'),
      });
      expect(p1363).toHaveLength(64);
      expect(
        verify('sha256', payload, { key: pair.publicKey, dsaEncoding: 'ieee-p1363' }, p1363),
      ).toBe(true);
      expect(verify('sha256', payload, { key: pair.publicKey, dsaEncoding: 'der' }, der)).toBe(
        true,
      );
    },
  );

  it.each(unsupportedKeys)(
    'refuses a key detected as $detected with UnsupportedKeyAlgorithm and stores nothing',
    async ({ detected, privateKeyPem }) => {
      const backend = await open();

      const failure = await typedFailure(importKey(backend.custody, handle('b'), privateKeyPem()));

      expect(failure).toBeInstanceOf(UnsupportedKeyAlgorithm);
      expect(failure).toMatchObject({ detected });
      await expect(backend.read(entryAccount(handle('b')))).resolves.toBeNull();
      await expect(backend.read(indexAccount)).resolves.toBeNull();
    },
  );

  it('refuses a second import under the same handle and keeps the first key signing', async () => {
    const backend = await open();
    const first = p256KeyPair();
    await Effect.runPromise(importKey(backend.custody, handle('c'), sec1Pem(first.privateKey)));

    const failure = await typedFailure(
      importKey(backend.custody, handle('c'), pkcs8Pem(p256KeyPair().privateKey)),
    );
    const signature = await Effect.runPromise(signWith(backend.custody, handle('c')));

    expect(failure).toBeInstanceOf(ProtectedSecretAlreadyExists);
    expect(failure).toMatchObject({ purpose: 'provider-credential', handle: handle('c') });
    expect(
      verify('sha256', payload, { key: first.publicKey, dsaEncoding: 'ieee-p1363' }, signature),
    ).toBe(true);
  });

  it('lists exactly the imported provider-credential handles in sorted order, never an M2 key', async () => {
    const backend = await open();
    await generateM2Keys(backend.custody);
    await importKeys(backend.custody, [handle('f'), handle('1'), handle('9')]);

    await expect(Effect.runPromise(listKeys(backend.custody))).resolves.toEqual([
      handle('1'),
      handle('9'),
      handle('f'),
    ]);
  });

  it('deletes an imported handle so it no longer signs or lists, and a repeated delete reports nothing deleted', async () => {
    const backend = await open();
    await importKeys(backend.custody, [handle('d'), handle('e')]);

    const first = await Effect.runPromise(deleteKey(backend.custody, handle('d')));
    const failure = await typedFailure(signWith(backend.custody, handle('d')));
    const listed = await Effect.runPromise(listKeys(backend.custody));
    const second = await Effect.runPromise(deleteKey(backend.custody, handle('d')));

    expect(first).toEqual({ deleted: true });
    expect(failure).toBeInstanceOf(ProtectedSecretMissing);
    expect(failure).toMatchObject({ purpose: 'provider-credential', handle: handle('d') });
    expect(listed).toEqual([handle('e')]);
    expect(second).toEqual({ deleted: false });
    await expect(backend.read(entryAccount(handle('d')))).resolves.toBeNull();
  });

  it('prunes an index entry whose stored key is missing when listing handles', async () => {
    const backend = await open();
    await importKeys(backend.custody, [handle('a')]);
    await backend.write(indexAccount, JSON.stringify({ handles: [handle('5'), handle('a')] }));

    const listed = await Effect.runPromise(listKeys(backend.custody));
    const index: unknown = JSON.parse((await backend.read(indexAccount)) ?? 'null');

    expect(listed).toEqual([handle('a')]);
    expect(index).toEqual({ handles: [handle('a')] });
  }, 120_000);

  it('leaves the M2 installation-identity and evidence-signing keys byte-identical and behaving as before', async () => {
    const backend = await open();
    const [installation, evidence] = await generateM2Keys(backend.custody);
    const before = await Promise.all(m2Accounts.map(backend.read));

    await runHandleOperations(backend.custody);

    const after = await Promise.all(m2Accounts.map(backend.read));
    const [installationSignature, evidenceSignature] = await Effect.runPromise(
      Effect.all([
        backend.custody.sign({ purpose: 'installation-identity', payload }),
        backend.custody.sign({ purpose: 'evidence-signing', payload }),
      ]),
    );
    expect(before.every((value) => value !== null)).toBe(true);
    expect(after).toEqual(before);
    await expect(Effect.runPromise(backend.custody.listPurposes())).resolves.toEqual([
      'installation-identity',
      'evidence-signing',
    ]);
    await expect(
      Effect.runPromise(
        Effect.all([
          backend.custody.exportPublicMaterial('installation-identity'),
          backend.custody.exportPublicMaterial('evidence-signing'),
        ]),
      ),
    ).resolves.toEqual([installation, evidence]);
    expect(
      verify('sha256', payload, createPublicKey(installation.publicKeyPem), installationSignature),
    ).toBe(true);
    expect(verify(null, payload, createPublicKey(evidence.publicKeyPem), evidenceSignature)).toBe(
      true,
    );
  }, 120_000);

  it('keeps a legacy connector secret in the same backend unchanged and unlisted after every handle operation', async () => {
    const backend = await open();
    await backend.write(legacyAccount, 'legacy-provider-secret');

    for (const operation of handleOperations(backend.custody)) {
      await operation();
      await expect(backend.read(legacyAccount)).resolves.toBe('legacy-provider-secret');
      await expect(Effect.runPromise(listKeys(backend.custody))).resolves.not.toContain(
        legacyAccount,
      );
    }

    await expect(Effect.runPromise(listKeys(backend.custody))).resolves.toEqual([
      handle('7'),
      handle('b'),
    ]);
  }, 120_000);

  it('returns no private key material from any operation result, failure, or defect', async () => {
    const backend = await open();
    const privateKeyPem = sec1Pem(p256KeyPair().privateKey);
    await backend.write(entryAccount(handle('9')), 'PRIVATE KEY');

    const imported = await Effect.runPromise(
      importKey(backend.custody, handle('8'), privateKeyPem),
    );
    const duplicate = await typedFailure(importKey(backend.custody, handle('8'), privateKeyPem));
    const unsupported = await Promise.all(
      unsupportedKeys.map(({ privateKeyPem: unsupportedPem }) =>
        typedFailure(importKey(backend.custody, handle('6'), unsupportedPem())),
      ),
    );
    const corruptedEntry = await typedFailure(signWith(backend.custody, handle('9')));
    const signature = await Effect.runPromise(signWith(backend.custody, handle('8'), 'der'));
    const listed = await Effect.runPromise(listKeys(backend.custody));
    const deleted = await Effect.runPromise(deleteKey(backend.custody, handle('8')));
    const missing = await typedFailure(signWith(backend.custody, handle('8'), 'der'));
    const malformedHandle = await defect(
      importKey(backend.custody, uppercaseHandle, privateKeyPem),
    );

    expect(corruptedEntry).toBeInstanceOf(ResourceUnavailable);
    for (const value of [
      imported,
      duplicate,
      ...unsupported,
      corruptedEntry,
      signature,
      listed,
      deleted,
      missing,
      malformedHandle,
    ]) {
      expectNoPrivateMaterial(value, privateKeyPem);
    }
  });

  it('stores an opaque bearer entry under a pcr handle as its kind, value, and bound destination, lists it beside signing keys, and returns the value only through readBearer', async () => {
    const backend = await open();
    const bearer = bearerValue();
    await importKeys(backend.custody, [handle('2')]);

    const imported = await Effect.runPromise(importBearer(backend.custody, handle('4'), bearer));
    const listed = await Effect.runPromise(listKeys(backend.custody));
    const entry = await Effect.runPromise(readBearer(backend.custody, handle('4')));
    const stored: unknown = JSON.parse((await backend.read(entryAccount(handle('4')))) ?? 'null');

    expect(imported).toEqual({ handle: handle('4'), destination: jupiterDestination });
    expect(listed).toEqual([handle('2'), handle('4')]);
    expect(entry).toEqual({
      kind: 'opaque_bearer',
      value: bearer,
      destination: jupiterDestination,
    });
    expect(stored).toMatchObject({
      kind: 'opaque_bearer',
      value: bearer,
      destination: jupiterDestination,
    });
  });

  it('stores a bearer value exactly as given, without trimming or rejecting characters a header could not carry', async () => {
    const backend = await open();
    const bearer = ` ${bearerValue()}\r\nx-injected: yes `;

    await Effect.runPromise(importBearer(backend.custody, handle('4'), bearer));

    await expect(
      Effect.runPromise(readBearer(backend.custody, handle('4'))),
    ).resolves.toMatchObject({
      value: bearer,
    });
  });

  it('refuses a second import under a handle that holds a bearer entry or a signing key, and keeps the first entry', async () => {
    const backend = await open();
    const bearer = bearerValue();
    await Effect.runPromise(importBearer(backend.custody, handle('4'), bearer));
    await importKeys(backend.custody, [handle('5')]);

    const overBearer = await typedFailure(
      importBearer(backend.custody, handle('4'), bearerValue()),
    );
    const keyOverBearer = await typedFailure(
      importKey(backend.custody, handle('4'), pkcs8Pem(p256KeyPair().privateKey)),
    );
    const bearerOverKey = await typedFailure(importBearer(backend.custody, handle('5'), bearer));

    for (const [failure, value] of [
      [overBearer, handle('4')],
      [keyOverBearer, handle('4')],
      [bearerOverKey, handle('5')],
    ] as const) {
      expect(failure).toBeInstanceOf(ProtectedSecretAlreadyExists);
      expect(failure).toMatchObject({ purpose: 'provider-credential', handle: value });
    }
    await expect(
      Effect.runPromise(readBearer(backend.custody, handle('4'))),
    ).resolves.toMatchObject({
      value: bearer,
    });
    await expect(signs(backend.custody, handle('5'))).resolves.toBe(true);
  });

  it('refuses to sign with a bearer handle as a defect whose message is fixed and holds no bearer value', async () => {
    const backend = await open();
    const bearer = bearerValue();
    await Effect.runPromise(importBearer(backend.custody, handle('4'), bearer));

    const refused = await defect(signWith(backend.custody, handle('4'), 'der'));

    expect(refused).toBeInstanceOf(Error);
    expect(refused).toMatchObject({
      message: 'protected secret handle names an opaque bearer entry, not a signing key',
    });
    expectNoBearerValue(refused, bearer);
  });

  it('refuses to read a signing-key handle as a bearer as a defect whose message is fixed and holds no private material', async () => {
    const backend = await open();
    const privateKeyPem = pkcs8Pem(p256KeyPair().privateKey);
    await Effect.runPromise(importKey(backend.custody, handle('5'), privateKeyPem));

    const refused = await defect(readBearer(backend.custody, handle('5')));

    expect(refused).toBeInstanceOf(Error);
    expect(refused).toMatchObject({
      message: 'protected secret handle names a signing key, not an opaque bearer entry',
    });
    expectNoPrivateMaterial(refused, privateKeyPem);
  });

  it('reports a bearer handle that was never imported or was deleted as missing, and no longer lists the deleted one', async () => {
    const backend = await open();
    await Effect.runPromise(importBearer(backend.custody, handle('4'), bearerValue()));

    const deleted = await Effect.runPromise(deleteKey(backend.custody, handle('4')));
    const afterDelete = await typedFailure(readBearer(backend.custody, handle('4')));
    const neverImported = await typedFailure(readBearer(backend.custody, handle('6')));

    expect(deleted).toEqual({ deleted: true });
    for (const [failure, value] of [
      [afterDelete, handle('4')],
      [neverImported, handle('6')],
    ] as const) {
      expect(failure).toBeInstanceOf(ProtectedSecretMissing);
      expect(failure).toMatchObject({ purpose: 'provider-credential', handle: value });
    }
    await expect(Effect.runPromise(listKeys(backend.custody))).resolves.toEqual([]);
    await expect(backend.read(entryAccount(handle('4')))).resolves.toBeNull();
  });

  it('reports custody unavailable for a stored bearer record without a bound destination and returns no value', async () => {
    const backend = await open();
    const bearer = bearerValue();
    await backend.write(
      entryAccount(handle('4')),
      JSON.stringify({ purpose: 'provider-credential', kind: 'opaque_bearer', value: bearer }),
    );

    const failure = await typedFailure(readBearer(backend.custody, handle('4')));

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expectNoBearerValue(failure, bearer);
  });

  it('returns the bearer value from no operation result, failure, or defect other than readBearer', async () => {
    const backend = await open();
    const bearer = bearerValue();

    const imported = await Effect.runPromise(importBearer(backend.custody, handle('4'), bearer));
    const duplicate = await typedFailure(importBearer(backend.custody, handle('4'), bearer));
    const signDefect = await defect(signWith(backend.custody, handle('4')));
    const listed = await Effect.runPromise(listKeys(backend.custody));
    const deleted = await Effect.runPromise(deleteKey(backend.custody, handle('4')));
    const missing = await typedFailure(readBearer(backend.custody, handle('4')));
    const malformedHandle = await defect(importBearer(backend.custody, uppercaseHandle, bearer));

    expect(imported).toEqual({ handle: handle('4'), destination: jupiterDestination });
    expect(duplicate).toBeInstanceOf(ProtectedSecretAlreadyExists);
    expect(missing).toBeInstanceOf(ProtectedSecretMissing);
    for (const value of [
      imported,
      duplicate,
      signDefect,
      listed,
      deleted,
      missing,
      malformedHandle,
    ]) {
      expectNoBearerValue(value, bearer);
    }
  });

  it('stores a telegram-bound bearer under an mcr handle at its messaging-credential reference and returns it through readBearer under that purpose', async () => {
    const backend = await open();
    const bearer = bearerValue();

    const imported = await Effect.runPromise(
      importMessagingBearer(backend.custody, messagingHandle('4'), bearer),
    );
    const entry = await Effect.runPromise(
      readMessagingBearer(backend.custody, messagingHandle('4')),
    );
    const stored: unknown = JSON.parse(
      (await backend.read(messagingEntryAccount(messagingHandle('4')))) ?? 'null',
    );
    const index: unknown = JSON.parse((await backend.read(messagingIndexAccount)) ?? 'null');

    expect(imported).toEqual({ handle: messagingHandle('4'), destination: telegramDestination });
    expect(entry).toEqual({
      kind: 'opaque_bearer',
      value: bearer,
      destination: telegramDestination,
    });
    expect(stored).toEqual({
      purpose: 'messaging-credential',
      kind: 'opaque_bearer',
      value: bearer,
      destination: telegramDestination,
    });
    expect(index).toEqual({ handles: [messagingHandle('4')] });
    await expect(backend.read(indexAccount)).resolves.toBeNull();
  }, 120_000);

  it('lists and deletes each purpose only under that purpose, so listHandles for one purpose never returns another purpose entry', async () => {
    const backend = await open();
    const providerBearer = bearerValue();
    await Effect.runPromise(importBearer(backend.custody, handle('4'), providerBearer));
    await importKeys(backend.custody, [handle('5')]);
    await Effect.runPromise(
      importMessagingBearer(backend.custody, messagingHandle('4'), bearerValue()),
    );
    await Effect.runPromise(
      importMessagingBearer(backend.custody, messagingHandle('7'), bearerValue()),
    );

    const providerBefore = await Effect.runPromise(listKeys(backend.custody));
    const messagingBefore = await Effect.runPromise(listMessagingHandles(backend.custody));
    const deleted = await Effect.runPromise(
      backend.custody.deleteHandle({
        purpose: 'messaging-credential',
        handle: messagingHandle('4'),
      }),
    );
    const providerAfter = await Effect.runPromise(listKeys(backend.custody));
    const messagingAfter = await Effect.runPromise(listMessagingHandles(backend.custody));

    expect(providerBefore).toEqual([handle('4'), handle('5')]);
    expect(messagingBefore).toEqual([messagingHandle('4'), messagingHandle('7')]);
    expect(deleted).toEqual({ deleted: true });
    expect(providerAfter).toEqual([handle('4'), handle('5')]);
    expect(messagingAfter).toEqual([messagingHandle('7')]);
    await expect(
      Effect.runPromise(readBearer(backend.custody, handle('4'))),
    ).resolves.toMatchObject({ value: providerBearer });
    await expect(signs(backend.custody, handle('5'))).resolves.toBe(true);
  });

  it('treats a handle whose prefix belongs to the other purpose as a defect and stores nothing under either purpose', async () => {
    const backend = await open();

    await defect(importMessagingBearer(backend.custody, handle('4'), bearerValue()));
    await defect(importBearer(backend.custody, messagingHandle('4'), bearerValue()));
    await defect(readMessagingBearer(backend.custody, handle('4')));
    await defect(readBearer(backend.custody, messagingHandle('4')));

    await expect(backend.read(indexAccount)).resolves.toBeNull();
    await expect(backend.read(messagingIndexAccount)).resolves.toBeNull();
    await expect(backend.read(entryAccount(messagingHandle('4')))).resolves.toBeNull();
    await expect(backend.read(messagingEntryAccount(handle('4')))).resolves.toBeNull();
  });

  it('prunes a messaging-credential index entry whose stored entry is missing and leaves the provider-credential index untouched', async () => {
    const backend = await open();
    await importKeys(backend.custody, [handle('a')]);
    await Effect.runPromise(
      importMessagingBearer(backend.custody, messagingHandle('a'), bearerValue()),
    );
    await backend.write(
      messagingIndexAccount,
      JSON.stringify({ handles: [messagingHandle('5'), messagingHandle('a')] }),
    );
    const providerIndex = await backend.read(indexAccount);

    const listed = await Effect.runPromise(listMessagingHandles(backend.custody));
    const index: unknown = JSON.parse((await backend.read(messagingIndexAccount)) ?? 'null');

    expect(listed).toEqual([messagingHandle('a')]);
    expect(index).toEqual({ handles: [messagingHandle('a')] });
    await expect(backend.read(indexAccount)).resolves.toBe(providerIndex);
  }, 120_000);

  it('reports custody unavailable for a stored messaging bearer whose destination is not telegram or a connector rail, and returns no value', async () => {
    const backend = await open();
    const bearer = bearerValue();
    await backend.write(
      messagingEntryAccount(messagingHandle('4')),
      JSON.stringify({
        purpose: 'messaging-credential',
        kind: 'opaque_bearer',
        value: bearer,
        destination: { kind: 'discord' },
      }),
    );

    const failure = await typedFailure(readMessagingBearer(backend.custody, messagingHandle('4')));

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expectNoBearerValue(failure, bearer);
  });

  it.each(malformedHandles)(
    'treats the malformed handle %s as a defect for a bearer import or read and stores nothing',
    async (malformed) => {
      const backend = await open();

      await defect(importBearer(backend.custody, malformed, bearerValue()));
      await defect(readBearer(backend.custody, malformed));

      await expect(backend.read(indexAccount)).resolves.toBeNull();
      await expect(backend.read(entryAccount(malformed))).resolves.toBeNull();
    },
  );

  it.each(malformedHandles)(
    'treats the malformed handle %s as a defect and stores nothing',
    async (malformed) => {
      const backend = await open();

      await defect(importKey(backend.custody, malformed, pkcs8Pem(p256KeyPair().privateKey)));
      await defect(signWith(backend.custody, malformed, 'der'));
      await defect(deleteKey(backend.custody, malformed));

      await expect(backend.read(indexAccount)).resolves.toBeNull();
      await expect(Promise.all(m2Accounts.map(backend.read))).resolves.toEqual([null, null]);
    },
  );
});

describe('protected secret handle custody over the keychain', () => {
  it('calls the keychain only for provider-credential references while handles change', async () => {
    const backend = await keychainBackend();
    await backend.write(legacyAccount, 'legacy-provider-secret');

    await runHandleOperations(backend.custody);

    expect(
      backend
        .keychainCalls()
        .filter(
          ({ account }) =>
            !account.startsWith(
              `${installationScope}/protected-secret-custody:provider-credential:`,
            ),
        ),
    ).toEqual([]);
  });

  it('makes no keychain call for a malformed handle', async () => {
    const backend = await keychainBackend();

    for (const malformed of malformedHandles) {
      await defect(importKey(backend.custody, malformed, pkcs8Pem(p256KeyPair().privateKey)));
      await defect(signWith(backend.custody, malformed));
      await defect(deleteKey(backend.custody, malformed));
    }

    expect(backend.keychainCalls()).toEqual([]);
  });

  it('reports custody unavailable for a delete when the loaded keychain cannot delete, while M2 keys and imports keep working', async () => {
    const backend = await keychainBackend({ deletePassword: false });
    const [installation] = await generateM2Keys(backend.custody);
    const privateKeyPem = pkcs8Pem(p256KeyPair().privateKey);
    await Effect.runPromise(importKey(backend.custody, handle('a'), privateKeyPem));

    const failure = await typedFailure(deleteKey(backend.custody, handle('a')));

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expectNoPrivateMaterial(failure, privateKeyPem);
    await expect(
      Effect.runPromise(backend.custody.exportPublicMaterial('installation-identity')),
    ).resolves.toEqual(installation);
    await expect(Effect.runPromise(listKeys(backend.custody))).resolves.toEqual([handle('a')]);
    await expect(signs(backend.custody, handle('a'))).resolves.toBe(true);
  });
});

const faultingStore = (fault: {
  readonly operation: 'set' | 'remove';
  readonly secretRef: string;
}): ProtectedSecretValueStore & { readonly arm: () => void } => {
  const values = new Map<string, string>();
  let armed = false;
  const injected = (operation: 'set' | 'remove', secretRef: string): boolean => {
    if (!armed || operation !== fault.operation || secretRef !== fault.secretRef) return false;
    armed = false;
    return true;
  };
  const unavailable = () =>
    new ResourceUnavailable({
      resource: 'protected-secret-custody',
      cause: new Error('injected custody store fault'),
    });
  return {
    arm: () => {
      armed = true;
    },
    get: (secretRef) => Effect.succeed(values.get(secretRef) ?? null),
    set: (secretRef, value) =>
      Effect.suspend(() =>
        injected('set', secretRef)
          ? Effect.fail(unavailable())
          : Effect.sync(() => {
              values.set(secretRef, value);
            }),
      ),
    remove: (secretRef) =>
      Effect.suspend(() =>
        injected('remove', secretRef)
          ? Effect.fail(unavailable())
          : Effect.sync(() => values.delete(secretRef)),
      ),
  };
};

const entryReference = (value: string): string =>
  `protected-secret-custody:provider-credential:${value}`;

const indexReference = 'protected-secret-custody:provider-credential:index';

describe('protected secret handle custody after a store failure', () => {
  it.each([
    { failedWrite: 'key entry', secretRef: entryReference(handle('a')) },
    { failedWrite: 'handle index', secretRef: indexReference },
  ])(
    'leaves no usable or listed handle when the $failedWrite write of an import fails, and the handle imports again',
    async ({ secretRef }) => {
      const store = faultingStore({ operation: 'set', secretRef });
      const custody = createProtectedSecretCustodyResource(store);
      store.arm();

      const failure = await typedFailure(
        importKey(custody, handle('a'), pkcs8Pem(p256KeyPair().privateKey)),
      );
      const listed = await Effect.runPromise(listKeys(custody));
      const signedAfterFailure = await signs(custody, handle('a'));
      await importKeys(custody, [handle('a')]);

      expect(failure).toBeInstanceOf(ResourceUnavailable);
      expect(listed).toEqual([]);
      expect(signedAfterFailure).toBe(false);
      await expect(Effect.runPromise(listKeys(custody))).resolves.toEqual([handle('a')]);
      await expect(signs(custody, handle('a'))).resolves.toBe(true);
    },
  );

  it('keeps a handle listed and signing when removing its key fails', async () => {
    const store = faultingStore({ operation: 'remove', secretRef: entryReference(handle('a')) });
    const custody = createProtectedSecretCustodyResource(store);
    await importKeys(custody, [handle('a')]);
    store.arm();

    const failure = await typedFailure(deleteKey(custody, handle('a')));

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    await expect(Effect.runPromise(listKeys(custody))).resolves.toEqual([handle('a')]);
    await expect(signs(custody, handle('a'))).resolves.toBe(true);
  });

  it('stops signing with a deleted handle and prunes it from the next listing when the index write fails', async () => {
    const store = faultingStore({ operation: 'set', secretRef: indexReference });
    const custody = createProtectedSecretCustodyResource(store);
    await importKeys(custody, [handle('a'), handle('b')]);
    store.arm();

    const failure = await typedFailure(deleteKey(custody, handle('a')));

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    await expect(signs(custody, handle('a'))).resolves.toBe(false);
    await expect(Effect.runPromise(listKeys(custody))).resolves.toEqual([handle('b')]);
    await expect(Effect.runPromise(deleteKey(custody, handle('a')))).resolves.toEqual({
      deleted: false,
    });
  });
});

describe('messaging credential custody view', () => {
  it('imports a bearer bound to telegram under messaging-credential, lists only messaging-credential handles, and deletes only its own entry', async () => {
    const backend = await encryptedFileBackend();
    const providerBearer = bearerValue();
    const messagingBearer = bearerValue();
    await Effect.runPromise(importBearer(backend.custody, handle('4'), providerBearer));
    const view = messagingCredentialCustody(backend.custody);

    const imported = await Effect.runPromise(
      view.importBearer({
        handle: messagingHandle('4'),
        value: messagingBearer,
        destination: telegramDestination,
      }),
    );
    const listed = await Effect.runPromise(view.listHandles());
    const stored = await Effect.runPromise(
      readMessagingBearer(backend.custody, messagingHandle('4')),
    );
    const deleted = await Effect.runPromise(view.deleteHandle({ handle: messagingHandle('4') }));
    const listedAfterDelete = await Effect.runPromise(view.listHandles());

    expect(imported).toEqual({ handle: messagingHandle('4'), destination: telegramDestination });
    expect(listed).toEqual([messagingHandle('4')]);
    expect(stored).toEqual({
      kind: 'opaque_bearer',
      value: messagingBearer,
      destination: telegramDestination,
    });
    expect(deleted).toEqual({ deleted: true });
    expect(listedAfterDelete).toEqual([]);
    await expect(backend.read(messagingEntryAccount(messagingHandle('4')))).resolves.toBeNull();
    await expect(Effect.runPromise(listKeys(backend.custody))).resolves.toEqual([handle('4')]);
    await expect(
      Effect.runPromise(readBearer(backend.custody, handle('4'))),
    ).resolves.toMatchObject({ value: providerBearer });
  });

  it('treats a provider-credential handle as a defect for every view operation and touches no provider entry', async () => {
    const backend = await encryptedFileBackend();
    const providerBearer = bearerValue();
    await Effect.runPromise(importBearer(backend.custody, handle('4'), providerBearer));
    const view = messagingCredentialCustody(backend.custody);

    await defect(
      view.importBearer({
        handle: handle('5'),
        value: bearerValue(),
        destination: telegramDestination,
      }),
    );
    await defect(view.deleteHandle({ handle: handle('4') }));

    await expect(backend.read(messagingIndexAccount)).resolves.toBeNull();
    await expect(Effect.runPromise(listKeys(backend.custody))).resolves.toEqual([handle('4')]);
    await expect(
      Effect.runPromise(readBearer(backend.custody, handle('4'))),
    ).resolves.toMatchObject({ value: providerBearer });
  });

  it.each([
    {
      failedWrite: 'entry',
      secretRef: `protected-secret-custody:messaging-credential:${messagingHandle('a')}`,
    },
    { failedWrite: 'index', secretRef: 'protected-secret-custody:messaging-credential:index' },
  ])(
    'leaves no listed handle when the $failedWrite write of a view import fails, and the handle imports again',
    async ({ secretRef }) => {
      const store = faultingStore({ operation: 'set', secretRef });
      const view = messagingCredentialCustody(createProtectedSecretCustodyResource(store));
      const bearer = bearerValue();
      store.arm();

      const failure = await typedFailure(
        view.importBearer({
          handle: messagingHandle('a'),
          value: bearer,
          destination: telegramDestination,
        }),
      );
      const listed = await Effect.runPromise(view.listHandles());
      const retried = await Effect.runPromise(
        view.importBearer({
          handle: messagingHandle('a'),
          value: bearer,
          destination: telegramDestination,
        }),
      );

      expect(failure).toBeInstanceOf(ResourceUnavailable);
      expectNoBearerValue(failure, bearer);
      expect(listed).toEqual([]);
      expect(retried).toEqual({ handle: messagingHandle('a'), destination: telegramDestination });
      await expect(Effect.runPromise(view.listHandles())).resolves.toEqual([messagingHandle('a')]);
    },
  );

  it('keeps a messaging handle listed when removing its entry through the view fails', async () => {
    const store = faultingStore({
      operation: 'remove',
      secretRef: `protected-secret-custody:messaging-credential:${messagingHandle('a')}`,
    });
    const view = messagingCredentialCustody(createProtectedSecretCustodyResource(store));
    await Effect.runPromise(
      view.importBearer({
        handle: messagingHandle('a'),
        value: bearerValue(),
        destination: telegramDestination,
      }),
    );
    store.arm();

    const failure = await typedFailure(view.deleteHandle({ handle: messagingHandle('a') }));

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    await expect(Effect.runPromise(view.listHandles())).resolves.toEqual([messagingHandle('a')]);
  });
});

describe('relay custody', () => {
  const relayHandle = (digit: string): string => `rcr_${digit.repeat(32)}`;
  const relayDestination = { kind: 'relay' } as const;
  const sharedBits = async (privateKey: CryptoKey, peer: CryptoKey): Promise<string> =>
    Buffer.from(
      await crypto.subtle.deriveBits({ name: 'X25519', public: peer }, privateKey, 256),
    ).toString('hex');

  it.each(backends)(
    'holds a relay token under an rcr handle at its relay-credential reference, apart from every other purpose, over $name',
    async ({ open }) => {
      const backend = await open();
      const view = relayCredentialCustody(backend.custody);
      const token = bearerValue();

      await Effect.runPromise(
        view.importBearer({
          handle: relayHandle('1'),
          value: token,
          destination: relayDestination,
        }),
      );

      await expect(
        Effect.runPromise(view.readBearer({ handle: relayHandle('1') })),
      ).resolves.toEqual({ kind: 'opaque_bearer', value: token, destination: relayDestination });
      await expect(Effect.runPromise(view.listHandles())).resolves.toEqual([relayHandle('1')]);
      await expect(
        Effect.runPromise(messagingCredentialCustody(backend.custody).listHandles()),
      ).resolves.toEqual([]);
      await expect(
        backend.read(
          `${installationScope}/protected-secret-custody:relay-credential:${relayHandle('1')}`,
        ),
      ).resolves.toContain(token);
      await expect(
        Effect.runPromise(view.deleteHandle({ handle: relayHandle('1') })),
      ).resolves.toEqual({ deleted: true });
      await expect(Effect.runPromise(view.listHandles())).resolves.toEqual([]);
    },
  );

  it.each(backends)(
    'creates the web push key once, stores it at its own reference, and signs with a non-extractable P-256 key whose public key it returns each time, over $name',
    async ({ open }) => {
      const backend = await open();
      const reference = `${installationScope}/protected-secret-custody:web-push-key`;
      await expect(backend.read(reference)).resolves.toBeNull();

      const first = await Effect.runPromise(backend.custody.webPushKey());
      const stored = await backend.read(reference);
      const second = await Effect.runPromise(backend.custody.webPushKey());
      const payload = new TextEncoder().encode('header.claims');
      const signature = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        second.signingKey,
        payload,
      );
      const verifier = await crypto.subtle.importKey(
        'raw',
        first.publicKey,
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify'],
      );

      expect(stored).not.toBeNull();
      expect(await backend.read(reference)).toBe(stored);
      expect(first.signingKey.extractable).toBe(false);
      expect(first.signingKey.usages).toEqual(['sign']);
      expect(first.publicKey).toHaveLength(65);
      expect(first.publicKey[0]).toBe(4);
      expect(Buffer.from(second.publicKey).equals(Buffer.from(first.publicKey))).toBe(true);
      await expect(
        crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, verifier, signature, payload),
      ).resolves.toBe(true);
    },
  );

  it.each(backends)(
    'creates the relay static key once, stores it at its own reference, and loads it as a non-extractable X25519 key with the same secret each time, over $name',
    async ({ open }) => {
      const backend = await open();
      await expect(
        backend.read(`${installationScope}/protected-secret-custody:relay-static-key`),
      ).resolves.toBeNull();
      const peer = await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits']);

      const first = await Effect.runPromise(backend.custody.relayStaticKey());
      const stored = await backend.read(
        `${installationScope}/protected-secret-custody:relay-static-key`,
      );
      const second = await Effect.runPromise(backend.custody.relayStaticKey());

      expect(stored).not.toBeNull();
      expect(first.extractable).toBe(false);
      expect(first.algorithm.name).toBe('X25519');
      expect(first.usages).toEqual(['deriveBits']);
      expect(
        await backend.read(`${installationScope}/protected-secret-custody:relay-static-key`),
      ).toBe(stored);
      expect(await sharedBits(second, peer.publicKey)).toBe(
        await sharedBits(first, peer.publicKey),
      );
    },
  );
});

describe.each(backends)('an interrupted change of a handle over $name', ({ open }) => {
  it('has written the index entry of an import when the interruption returns', async () => {
    const backend = await open();
    await importKeys(backend.custody, [handle('a')]);
    const begun = backend.nextWriteBegins();
    const importing = Effect.runFork(importBearer(backend.custody, handle('b'), bearerValue()));
    await begun;

    await Effect.runPromise(Fiber.interrupt(importing));

    expect(await backend.read(indexAccount)).toContain(handle('b'));
  });

  it('has removed a handle when the interruption returns', async () => {
    const backend = await open();
    await importKeys(backend.custody, [handle('a')]);
    const begun = backend.nextWriteBegins();
    const removing = Effect.runFork(deleteKey(backend.custody, handle('a')));
    await begun;

    await Effect.runPromise(Fiber.interrupt(removing));

    expect(await backend.read(entryAccount(handle('a')))).toBeNull();
  });
});
