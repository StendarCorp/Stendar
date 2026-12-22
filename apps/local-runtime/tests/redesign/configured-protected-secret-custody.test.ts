import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { recordEncryptedFileCustody } from '@stendar/client-protocol/installation';
import { ResourceUnavailable, Secret } from '@stendar/control/resources';
import { Cause, Effect, Exit, Fiber, Schema } from 'effect';
import { afterEach, describe, expect, inject, it } from 'vitest';
import {
  configuredProtectedSecretCustody,
  CustodyFileMissing,
  CustodyUnavailable,
  deriveEncryptedPayloadKey,
  encryptedFileProtectedSecretCustody,
  encryptWithPayloadKey,
  installationCustodyScope,
  keychainUnavailableGuidance,
  UnlockDescriptorRefused,
  UnlockPassphraseRejected,
  type ConfiguredProtectedSecretCustody,
  type EncryptedCustodyKeyDerivation,
  type UnlockPassphraseSource,
} from '../../src/adapters/configured-protected-secret-custody.js';
import {
  claimHandedOverDescriptors,
  readOpenedFile,
} from '@stendar/control/resources/caller-descriptors';
import type { IsolatedHome } from '../../../../tests/isolated-home.js';
import { matching } from '../../../../tests/matchers.js';

const directories: string[] = [];

const temporaryDirectory = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-configured-custody-'));
  directories.push(directory);
  return directory;
};

const recordedConfigDirectory = (): string => {
  const configDirectory = temporaryDirectory();
  recordEncryptedFileCustody(configDirectory);
  return configDirectory;
};

const recordMode = (mode: string): string => {
  const configDirectory = temporaryDirectory();
  fs.writeFileSync(
    path.join(configDirectory, 'custody.json'),
    JSON.stringify({ version: 'custody.v1', mode }),
  );
  return configDirectory;
};

const unlockDescriptor = (contents: string | Buffer): number => {
  const file = path.join(temporaryDirectory(), 'unlock');
  fs.writeFileSync(file, contents, { mode: 0o600 });
  return fs.openSync(file, 'r');
};

const handedOver = (descriptor: number | undefined): UnlockPassphraseSource | undefined =>
  descriptor === undefined ? undefined : { descriptor, read: readOpenedFile };

const descriptorIsOpen = (descriptor: number): boolean => {
  try {
    fs.fstatSync(descriptor);
    return true;
  } catch {
    return false;
  }
};

const installationScope = 'installation-fixture';

const configuring = (
  passphrase: string,
  configDirectory: string,
  input: {
    readonly scope?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stateDirectory?: string;
    readonly deriveKey?: EncryptedCustodyKeyDerivation;
  } = {},
) =>
  configuredProtectedSecretCustody({
    env: input.env ?? {},
    configDirectory,
    stateDirectory: input.stateDirectory ?? temporaryDirectory(),
    unlockPassphrase: handedOver(unlockDescriptor(passphrase)),
    installationScope: input.scope ?? installationScope,
    ...(input.deriveKey === undefined ? {} : { deriveKey: input.deriveKey }),
  });

const configure = (
  passphrase: string,
  configDirectory: string,
  input: {
    readonly scope?: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly stateDirectory?: string;
    readonly deriveKey?: EncryptedCustodyKeyDerivation;
  } = {},
) => Effect.runPromise(configuring(passphrase, configDirectory, input));

const countingDerivation = () => {
  const passphrases: string[] = [];
  const deriveKey: EncryptedCustodyKeyDerivation = (input) => {
    passphrases.push(Buffer.from(input.passphrase).toString('utf8'));
    return deriveEncryptedPayloadKey(input);
  };
  return { passphrases, deriveKey };
};

const decodePayload = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));

const readPayload = (filePath: string): Readonly<Record<string, unknown>> =>
  decodePayload(JSON.parse(fs.readFileSync(filePath, 'utf8')));

const unlockRejected = {
  resource: 'protected-secret-custody',
  cause: matching.any(UnlockPassphraseRejected),
};

const recordingKeychain = () => {
  const values = new Map<string, string>();
  const calls: string[] = [];
  return {
    calls,
    module: {
      default: {
        getPassword: async (service: string, account: string) => {
          calls.push(`get ${service} ${account}`);
          return values.get(`${service}\0${account}`) ?? null;
        },
        setPassword: async (service: string, account: string, value: string) => {
          calls.push(`set ${service} ${account}`);
          values.set(`${service}\0${account}`, value);
        },
        deletePassword: async (service: string, account: string) => {
          calls.push(`delete ${service} ${account}`);
          return values.delete(`${service}\0${account}`);
        },
      },
    },
  };
};

const installationStaging = { installationId: 'installation-123', stagingId: 'staging-1' };

const generateInstallationIdentity = (configured: ConfiguredProtectedSecretCustody) =>
  Effect.runPromise(
    configured.custody.generate({
      purpose: 'installation-identity',
      rotation: 'forbid',
      installationStaging,
    }),
  );

const encryptedFile = (
  configured: ConfiguredProtectedSecretCustody,
): Extract<ConfiguredProtectedSecretCustody, { readonly kind: 'encrypted-file' }> => {
  if (configured.kind !== 'encrypted-file') {
    throw new Error('expected encrypted-file custody');
  }
  return configured;
};

const typedFailure = async (effect: Effect.Effect<unknown, unknown>): Promise<unknown> => {
  const exit = await Effect.runPromiseExit(effect);
  if (!Exit.isFailure(exit) || !Cause.hasFails(exit.cause)) {
    throw new Error('expected protected custody to fail with a typed failure');
  }
  return Cause.squash(exit.cause);
};

const custodyUnavailable = (message: string) => ({
  resource: 'protected-secret-custody',
  cause: matching.objectContaining({ message }),
});

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('configured protected secret custody', () => {
  it('round-trips encrypted-file custody keys without writing plaintext to disk', async () => {
    const configDirectory = recordedConfigDirectory();
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory),
    );

    const generated = await Effect.runPromise(
      configured.custody.generate({ purpose: 'evidence-signing', rotation: 'forbid' }),
    );

    const reopened = await configure('configured-custody-passphrase', configDirectory);
    await expect(
      Effect.runPromise(reopened.custody.exportPublicMaterial('evidence-signing')),
    ).resolves.toEqual(generated);
    await expect(
      Effect.runPromise(reopened.custody.exportPublicMaterial('installation-identity')),
    ).rejects.toMatchObject({ _tag: 'ProtectedSecretMissing' });
    expect(configured.filePath).toBe(path.join(configDirectory, 'secrets.enc.json'));
    const written = fs.readFileSync(configured.filePath, 'utf8');
    expect(written).not.toContain('PRIVATE KEY');
    expect(written).not.toContain('PUBLIC KEY');
  });

  it('keeps every key when concurrent generations share one encrypted custody store', async () => {
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', recordedConfigDirectory()),
    );

    const [installation, evidence] = await Effect.runPromise(
      Effect.all(
        [
          configured.custody.generate({
            purpose: 'installation-identity',
            rotation: 'forbid',
            installationStaging,
          }),
          configured.custody.generate({ purpose: 'evidence-signing', rotation: 'forbid' }),
        ],
        { concurrency: 'unbounded' },
      ),
    );

    await expect(
      Effect.runPromise(
        Effect.all([
          configured.custody.exportPublicMaterial('installation-identity'),
          configured.custody.exportPublicMaterial('evidence-signing'),
        ]),
      ),
    ).resolves.toEqual([installation, evidence]);
  });

  it('writes the encrypted custody file with owner-only permissions', async () => {
    const configDirectory = recordedConfigDirectory();
    const secretFilePath = path.join(configDirectory, 'custody', 'protected.enc.json');
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory, {
        env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: secretFilePath },
      }),
    );

    await generateInstallationIdentity(configured);

    expect(configured.filePath).toBe(secretFilePath);
    expect(fs.statSync(secretFilePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(secretFilePath)).mode & 0o777).toBe(0o700);
  });

  it('resolves a relative secret file override against the real state directory, not the working directory', async () => {
    const configDirectory = recordedConfigDirectory();
    const realState = path.join(temporaryDirectory(), 'state');
    fs.mkdirSync(realState);
    const linkedState = path.join(temporaryDirectory(), 'linked-state');
    fs.symlinkSync(realState, linkedState);

    const configured = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory, {
        env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join('..', 'beside-state.enc.json') },
        stateDirectory: linkedState,
      }),
    );

    expect(configured.filePath).toBe(
      path.join(path.dirname(fs.realpathSync.native(realState)), 'beside-state.enc.json'),
    );
  });

  it('rejects a wrong unlock passphrase at start with a typed failure', async () => {
    const configDirectory = recordedConfigDirectory();
    const configured = await configure('configured-custody-passphrase', configDirectory);
    await generateInstallationIdentity(configured);

    const failure = await typedFailure(configuring('a-different-passphrase', configDirectory));

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(failure).toMatchObject(unlockRejected);
  });

  it('records the scrypt profile of the passphrase verifier and the salt in the encrypted file', async () => {
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', recordedConfigDirectory()),
    );

    await generateInstallationIdentity(configured);

    const payload = readPayload(configured.filePath);
    expect(payload.kdf).toEqual({ name: 'scrypt', N: 131_072, r: 8, p: 1 });
    expect(Buffer.from(String(payload.salt), 'base64').byteLength).toBe(16);
    expect(Object.keys(payload).sort()).toEqual(
      ['authTag', 'ciphertext', 'iv', 'kdf', 'salt', 'version'].sort(),
    );
  });

  it('derives the key once per start and keeps the file salt with a fresh IV on every write', async () => {
    const configDirectory = recordedConfigDirectory();
    const first = countingDerivation();
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory, {
        deriveKey: first.deriveKey,
      }),
    );
    await generateInstallationIdentity(configured);
    const created = readPayload(configured.filePath);
    await Effect.runPromise(
      configured.custody.generate({ purpose: 'evidence-signing', rotation: 'forbid' }),
    );
    const rewritten = readPayload(configured.filePath);
    await Effect.runPromise(configured.custody.exportPublicMaterial('evidence-signing'));
    expect(first.passphrases).toEqual(['configured-custody-passphrase']);

    const second = countingDerivation();
    const restarted = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory, {
        deriveKey: second.deriveKey,
      }),
    );
    await Effect.runPromise(
      restarted.custody.generate({ purpose: 'evidence-signing', rotation: 'replace' }),
    );
    const afterRestart = readPayload(restarted.filePath);
    await Effect.runPromise(restarted.custody.exportPublicMaterial('installation-identity'));
    expect(second.passphrases).toEqual(['configured-custody-passphrase']);

    expect(rewritten.salt).toBe(created.salt);
    expect(afterRestart.salt).toBe(created.salt);
    expect(new Set([created.iv, rewritten.iv, afterRestart.iv]).size).toBe(3);
  });

  it.each([
    {
      name: 'a raised scrypt cost',
      kdf: { name: 'scrypt', N: 1_073_741_824, r: 8, p: 1 },
    },
    { name: 'a lowered scrypt cost', kdf: { name: 'scrypt', N: 16_384, r: 8, p: 1 } },
    { name: 'another key derivation', kdf: { name: 'pbkdf2', N: 131_072, r: 8, p: 1 } },
    { name: 'extra KDF fields', kdf: { name: 'scrypt', N: 131_072, r: 8, p: 1, maxmem: 1 } },
    { name: 'no KDF record', kdf: undefined },
  ])('refuses an encrypted file that records $name without deriving a key', async ({ kdf }) => {
    const configDirectory = recordedConfigDirectory();
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory),
    );
    await generateInstallationIdentity(configured);
    const { kdf: _recorded, ...rest } = readPayload(configured.filePath);
    fs.writeFileSync(
      configured.filePath,
      JSON.stringify(kdf === undefined ? rest : { ...rest, kdf }),
    );
    const counted = countingDerivation();

    const failure = await typedFailure(
      configuring('configured-custody-passphrase', configDirectory, {
        deriveKey: counted.deriveKey,
      }),
    );

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(failure).toMatchObject(custodyUnavailable('Encrypted protected custody is unreadable'));
    expect(counted.passphrases).toEqual([]);
  });

  it('refuses a custody file that another writer replaced with a different salt after start', async () => {
    const configDirectory = recordedConfigDirectory();
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory),
    );
    await generateInstallationIdentity(configured);
    const payload = readPayload(configured.filePath);
    fs.writeFileSync(
      configured.filePath,
      JSON.stringify({ ...payload, salt: Buffer.alloc(16, 7).toString('base64') }),
    );

    const failure = await typedFailure(
      configured.custody.exportPublicMaterial('installation-identity'),
    );

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(failure).toMatchObject(custodyUnavailable('Encrypted protected custody is unreadable'));
  });

  it('adopts the salt of a custody file that a concurrent first start created while this start derived its key', async () => {
    const configDirectory = recordedConfigDirectory();
    const filePath = path.join(configDirectory, 'secrets.enc.json');
    const winnerSalt = Buffer.alloc(16, 9);
    const salts: string[] = [];
    const deriveKey: EncryptedCustodyKeyDerivation = async (input) => {
      salts.push(Buffer.from(input.salt).toString('base64'));
      if (salts.length === 1) {
        const winnerKey = await deriveEncryptedPayloadKey({
          passphrase: input.passphrase,
          salt: winnerSalt,
        });
        const winner = encryptWithPayloadKey({ key: winnerKey, salt: winnerSalt, plaintext: '{}' });
        fs.writeFileSync(filePath, `${JSON.stringify(winner)}\n`, { mode: 0o600 });
      }
      return deriveEncryptedPayloadKey(input);
    };

    const configured = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory, { deriveKey }),
    );
    await generateInstallationIdentity(configured);

    expect(salts).toHaveLength(2);
    expect(salts[1]).toBe(winnerSalt.toString('base64'));
    expect(readPayload(filePath).salt).toBe(winnerSalt.toString('base64'));
  });

  it('unlocks lazily configured custody again after its first unlock failed', async () => {
    const filePath = path.join(temporaryDirectory(), 'secrets.enc.json');
    fs.writeFileSync(filePath, '{');
    const configured = encryptedFileProtectedSecretCustody({
      filePath,
      passphrase: Secret.fromText('configured-custody-passphrase'),
      installationScope,
    });

    const failure = await typedFailure(
      configured.custody.exportPublicMaterial('installation-identity'),
    );
    expect(failure).toBeInstanceOf(ResourceUnavailable);
    fs.rmSync(filePath);
    await generateInstallationIdentity(configured);

    expect(readPayload(filePath)).toMatchObject({ version: 1 });
  });

  it('reports custody unavailable when the encrypted file is not a custody payload', async () => {
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', recordedConfigDirectory()),
    );
    fs.writeFileSync(configured.filePath, JSON.stringify({ version: '1', salt: 7 }));

    const failure = await typedFailure(configured.custody.exportPublicMaterial('evidence-signing'));

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(failure).toMatchObject(custodyUnavailable('Encrypted protected custody is unreadable'));
  });

  it('isolates installations that share one encrypted custody file', async () => {
    const configDirectory = recordedConfigDirectory();
    const first = await configure('configured-custody-passphrase', configDirectory, {
      scope: 'installation-first',
    });
    const second = await configure('configured-custody-passphrase', configDirectory, {
      scope: 'installation-second',
    });

    const firstKey = await generateInstallationIdentity(first);

    await expect(
      Effect.runPromise(second.custody.exportPublicMaterial('installation-identity')),
    ).rejects.toMatchObject({ _tag: 'ProtectedSecretMissing' });
    const secondKey = await generateInstallationIdentity(second);
    expect(secondKey.fingerprint).not.toBe(firstKey.fingerprint);
    await expect(
      Effect.runPromise(first.custody.exportPublicMaterial('installation-identity')),
    ).resolves.toEqual(firstKey);
  });

  it('stores keychain custody under the configured service and an installation-scoped account when the configuration records keychain custody', async () => {
    const keychain = recordingKeychain();
    const configured = await Effect.runPromise(
      configuredProtectedSecretCustody({
        env: { STENDAR_LOCAL_RUNTIME_SECRET_SERVICE: 'stendar-fixture-service' },
        configDirectory: recordMode('keychain'),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: undefined,
        installationScope: 'installation-keychain',
        loadKeychain: async () => keychain.module,
      }),
    );

    const generated = await generateInstallationIdentity(configured);

    expect(configured.kind).toBe('keychain');
    await expect(
      Effect.runPromise(configured.custody.exportPublicMaterial('installation-identity')),
    ).resolves.toEqual(generated);
    expect(new Set(keychain.calls.map((call) => call.slice(call.indexOf(' ') + 1)))).toEqual(
      new Set([
        'stendar-fixture-service installation-keychain/protected-secret-custody:installation-identity',
      ]),
    );
  });

  it('files the keychain entries of a test run under the run service, never under the service of the installed runtime', async () => {
    const keychain = recordingKeychain();
    const home: IsolatedHome = inject('isolatedHome');
    const configured = await Effect.runPromise(
      configuredProtectedSecretCustody({
        env: process.env,
        configDirectory: recordMode('keychain'),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: undefined,
        installationScope: 'installation-keychain',
        loadKeychain: async () => keychain.module,
      }),
    );

    await generateInstallationIdentity(configured);

    const services = new Set(keychain.calls.map((call) => call.split(' ')[1]));
    expect(services).toEqual(new Set([home.keychainService]));
    expect(services.has('stendar-local-runtime')).toBe(false);
  });

  it('fails closed with the setup guidance when the configuration records keychain custody and the OS keychain cannot load', async () => {
    const failure = await typedFailure(
      configuredProtectedSecretCustody({
        env: {},
        configDirectory: recordMode('keychain'),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: undefined,
        installationScope,
        loadKeychain: async () => {
          throw new Error('libsecret-1.so.0: cannot open shared object file');
        },
      }),
    );

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(failure).toMatchObject(custodyUnavailable(keychainUnavailableGuidance));
  });

  it('keeps the passphrase intact for a key derivation that outlives an interrupted start, then wipes it', async () => {
    const entered = Promise.withResolvers<Uint8Array>();
    const gate = Promise.withResolvers<void>();
    const derived = Promise.withResolvers<string>();
    const starting = Effect.runFork(
      configuring('outlives-the-start', recordedConfigDirectory(), {
        deriveKey: async ({ passphrase }) => {
          entered.resolve(passphrase);
          await gate.promise;
          derived.resolve(Buffer.from(passphrase).toString('utf8'));
          throw new Error('derivation abandoned');
        },
      }),
    );
    const lent = await entered.promise;

    await Effect.runPromise(Fiber.interrupt(starting));
    gate.resolve();

    await expect(derived.promise).resolves.toBe('outlives-the-start');
    await expect.poll(() => lent.every((byte) => byte === 0)).toBe(true);
  });

  it('starts keychain custody without touching a descriptor its launcher did not open, and refuses it for encrypted custody', async () => {
    const read = claimHandedOverDescriptors();
    const descriptor = unlockDescriptor('belongs-to-something-else');
    const unlockPassphrase = { descriptor, read };
    const keychain = recordingKeychain();
    try {
      const configured = await Effect.runPromise(
        configuredProtectedSecretCustody({
          env: {},
          configDirectory: recordMode('keychain'),
          stateDirectory: temporaryDirectory(),
          unlockPassphrase,
          installationScope,
          loadKeychain: async () => keychain.module,
        }),
      );
      const failure = await typedFailure(
        configuredProtectedSecretCustody({
          env: {},
          configDirectory: recordedConfigDirectory(),
          stateDirectory: temporaryDirectory(),
          unlockPassphrase,
          installationScope,
        }),
      );

      expect(configured.kind).toBe('keychain');
      expect(failure).toMatchObject({ cause: matching.any(UnlockDescriptorRefused) });
      expect(fs.readFileSync(descriptor, 'utf8')).toBe('belongs-to-something-else');
    } finally {
      fs.closeSync(descriptor);
    }
  });

  it('derives one installation scope for a state directory reached through a symlink', () => {
    const root = temporaryDirectory();
    const stateDirectory = path.join(root, 'state');
    const linkedStateDirectory = path.join(root, 'linked-state');
    const otherStateDirectory = path.join(root, 'other-state');
    fs.mkdirSync(stateDirectory);
    fs.mkdirSync(otherStateDirectory);
    fs.symlinkSync(stateDirectory, linkedStateDirectory);

    expect(installationCustodyScope(linkedStateDirectory)).toBe(
      installationCustodyScope(stateDirectory),
    );
    expect(installationCustodyScope(otherStateDirectory)).not.toBe(
      installationCustodyScope(stateDirectory),
    );
  });

  it('reads the custody mode from the configuration and the unlock passphrase from the descriptor, ignoring the custody environment variables', async () => {
    const configDirectory = recordedConfigDirectory();
    const environment = {
      STENDAR_LOCAL_RUNTIME_SECRET_STORE: 'keychain',
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE: 'environment-custody-passphrase',
    };
    const configured = encryptedFile(
      await configure('descriptor-unlock-passphrase', configDirectory, { env: environment }),
    );
    const generated = await generateInstallationIdentity(configured);

    const reopened = await configure('descriptor-unlock-passphrase', configDirectory);

    await expect(
      Effect.runPromise(reopened.custody.exportPublicMaterial('installation-identity')),
    ).resolves.toEqual(generated);
    expect(
      await typedFailure(configuring('environment-custody-passphrase', configDirectory)),
    ).toMatchObject(unlockRejected);
  });

  it('reads the unlock passphrase descriptor once and closes it', async () => {
    const descriptor = unlockDescriptor('descriptor-unlock-passphrase');

    const configured = await Effect.runPromise(
      configuredProtectedSecretCustody({
        env: {},
        configDirectory: recordedConfigDirectory(),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: handedOver(descriptor),
        installationScope,
      }),
    );

    expect(configured.kind).toBe('encrypted-file');
    expect(descriptorIsOpen(descriptor)).toBe(false);
  });

  it('refuses a missing encrypted file as missing, and creates none, when custody is expected to hold keys already', async () => {
    const configDirectory = recordedConfigDirectory();
    const filePath = path.join(configDirectory, 'secrets.enc.json');

    const failure = await typedFailure(
      configuredProtectedSecretCustody({
        env: {},
        configDirectory,
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: handedOver(unlockDescriptor('descriptor-unlock-passphrase')),
        installationScope,
        encryptedFileExpected: true,
      }),
    );

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(failure).toMatchObject({ cause: matching.any(CustodyFileMissing) });
    expect(fs.existsSync(filePath)).toBe(false);
  });

  it('types an absent custody record as unavailable custody', async () => {
    const failure = await typedFailure(
      configuredProtectedSecretCustody({
        env: {},
        configDirectory: temporaryDirectory(),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: handedOver(unlockDescriptor('descriptor-unlock-passphrase')),
        installationScope,
      }),
    );

    expect(failure).toMatchObject({ cause: matching.any(CustodyUnavailable) });
  });

  it.each([
    {
      name: 'no custody record',
      configDirectory: () => temporaryDirectory(),
      message: 'Protected custody is not recorded; run stendar setup',
    },
    {
      name: 'an unreadable custody record',
      configDirectory: () => recordMode('Not A Mode'),
      message: 'Protected custody record is unreadable; run stendar setup',
    },
    {
      name: 'a custody record that names an unsupported mode',
      configDirectory: () => recordMode('plaintext'),
      message: 'Unsupported protected custody mode "plaintext"',
    },
  ])(
    'fails closed and closes the unlock descriptor for $name',
    async ({ configDirectory, message }) => {
      const descriptor = unlockDescriptor('descriptor-unlock-passphrase');

      const failure = await typedFailure(
        configuredProtectedSecretCustody({
          env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE: 'encrypted-file' },
          configDirectory: configDirectory(),
          stateDirectory: temporaryDirectory(),
          unlockPassphrase: handedOver(descriptor),
          installationScope,
        }),
      );

      expect(failure).toBeInstanceOf(ResourceUnavailable);
      expect(failure).toMatchObject(custodyUnavailable(message));
      expect(descriptorIsOpen(descriptor)).toBe(false);
    },
  );

  it('configures keychain custody, which needs no passphrase, when the unlock descriptor cannot be read', async () => {
    const descriptor = unlockDescriptor('descriptor-unlock-passphrase');
    fs.closeSync(descriptor);

    const configured = await Effect.runPromise(
      configuredProtectedSecretCustody({
        env: {},
        configDirectory: recordMode('keychain'),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: handedOver(descriptor),
        installationScope,
        loadKeychain: async () => recordingKeychain().module,
      }),
    );

    expect(configured.kind).toBe('keychain');
  });

  it('refuses encrypted-file custody as unable to read the passphrase when the unlock descriptor cannot be read', async () => {
    const descriptor = unlockDescriptor('descriptor-unlock-passphrase');
    fs.closeSync(descriptor);

    const failure = await typedFailure(
      configuredProtectedSecretCustody({
        env: {},
        configDirectory: recordedConfigDirectory(),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: handedOver(descriptor),
        installationScope,
      }),
    );

    expect(failure).toMatchObject(custodyUnavailable('The unlock passphrase could not be read'));
  });

  it('closes the unlock descriptor when the configuration records keychain custody', async () => {
    const descriptor = unlockDescriptor('descriptor-unlock-passphrase');

    await typedFailure(
      configuredProtectedSecretCustody({
        env: {},
        configDirectory: recordMode('keychain'),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: handedOver(descriptor),
        installationScope,
        loadKeychain: async () => {
          throw new Error('keytar is not in the release');
        },
      }),
    );

    expect(descriptorIsOpen(descriptor)).toBe(false);
  });

  it.each([
    {
      name: 'no unlock descriptor, even with the old passphrase variable set',
      descriptor: () => undefined,
    },
    { name: 'an empty unlock descriptor', descriptor: () => unlockDescriptor('') },
  ])('rejects encrypted-file custody given $name', async ({ descriptor }) => {
    const failure = await typedFailure(
      configuredProtectedSecretCustody({
        env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE_PASSPHRASE: 'environment-custody-passphrase' },
        configDirectory: recordedConfigDirectory(),
        stateDirectory: temporaryDirectory(),
        unlockPassphrase: handedOver(descriptor()),
        installationScope,
      }),
    );

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(failure).toMatchObject(
      custodyUnavailable('Encrypted protected custody requires the unlock passphrase'),
    );
  });

  it.each([
    {
      name: 'an unlock descriptor larger than the read bound',
      descriptor: () => unlockDescriptor(Buffer.alloc(65_537, 0x61)),
    },
    {
      name: 'an unlock descriptor that is not open',
      descriptor: () => {
        const descriptor = unlockDescriptor('descriptor-unlock-passphrase');
        fs.closeSync(descriptor);
        return descriptor;
      },
    },
  ])(
    'reports an unreadable passphrase rather than a missing one given $name',
    async ({ descriptor }) => {
      const failure = await typedFailure(
        configuredProtectedSecretCustody({
          env: {},
          configDirectory: recordedConfigDirectory(),
          stateDirectory: temporaryDirectory(),
          unlockPassphrase: handedOver(descriptor()),
          installationScope,
        }),
      );

      expect(failure).toBeInstanceOf(ResourceUnavailable);
      expect(failure).toMatchObject(custodyUnavailable('The unlock passphrase could not be read'));
    },
  );
});

const recordingDerivation = () => {
  const passphrases: Uint8Array[] = [];
  const keys: Buffer[] = [];
  const deriveKey: EncryptedCustodyKeyDerivation = async (input) => {
    passphrases.push(input.passphrase);
    const key = await deriveEncryptedPayloadKey(input);
    keys.push(key);
    return key;
  };
  return { passphrases, keys, deriveKey };
};

const allZero = (bytes: Uint8Array): boolean =>
  bytes.byteLength > 0 && bytes.every((byte) => byte === 0);

describe('unlock passphrase lifetime at start', () => {
  it('wipes the unlock passphrase it read when a first start creates the custody file', async () => {
    const recorded = recordingDerivation();

    await configure('configured-custody-passphrase', recordedConfigDirectory(), {
      deriveKey: recorded.deriveKey,
    });

    expect(recorded.passphrases).toHaveLength(1);
    expect(recorded.passphrases.every(allZero)).toBe(true);
    expect(recorded.keys.some(allZero)).toBe(false);
  });

  it('wipes the unlock passphrase it read when a restart opens the custody file', async () => {
    const configDirectory = recordedConfigDirectory();
    await generateInstallationIdentity(
      await configure('configured-custody-passphrase', configDirectory),
    );
    const recorded = recordingDerivation();

    await configure('configured-custody-passphrase', configDirectory, {
      deriveKey: recorded.deriveKey,
    });

    expect(recorded.passphrases).toHaveLength(1);
    expect(recorded.passphrases.every(allZero)).toBe(true);
  });

  it('wipes the unlock passphrase and the derived key when the custody file rejects the unlock passphrase', async () => {
    const configDirectory = recordedConfigDirectory();
    await generateInstallationIdentity(
      await configure('configured-custody-passphrase', configDirectory),
    );
    const recorded = recordingDerivation();

    const failure = await typedFailure(
      configuring('a-different-passphrase', configDirectory, { deriveKey: recorded.deriveKey }),
    );

    expect(failure).toMatchObject(unlockRejected);
    expect(recorded.passphrases).toHaveLength(1);
    expect(recorded.passphrases.every(allZero)).toBe(true);
    expect(recorded.keys.every(allZero)).toBe(true);
  });

  it('wipes the derived key and the unlock passphrase when the first create fails for a reason other than an existing file', async () => {
    const configDirectory = recordedConfigDirectory();
    const blocked = path.join(temporaryDirectory(), 'blocked');
    const filePath = path.join(blocked, 'secrets.enc.json');
    const recorded = recordingDerivation();
    const deriveKey: EncryptedCustodyKeyDerivation = async (input) => {
      const key = await recorded.deriveKey(input);
      fs.writeFileSync(blocked, 'not a directory');
      return key;
    };

    const failure = await typedFailure(
      configuring('configured-custody-passphrase', configDirectory, {
        env: { STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: filePath },
        deriveKey,
      }),
    );

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(recorded.keys).toHaveLength(1);
    expect(recorded.keys.every(allZero)).toBe(true);
    expect(recorded.passphrases.every(allZero)).toBe(true);
  });
});

describe('unlock passphrase comparison', () => {
  const bytes = (text: string): Buffer => Buffer.from(text, 'utf8');

  it('matches only the unlock passphrase, after a first start and after a restart', async () => {
    const configDirectory = recordedConfigDirectory();
    const first = encryptedFile(await configure('configured-custody-passphrase', configDirectory));
    await generateInstallationIdentity(first);
    const restarted = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory),
    );

    for (const configured of [first, restarted]) {
      await expect(
        configured.matchesUnlockPassphrase(bytes('configured-custody-passphrase')),
      ).resolves.toBe(true);
      await expect(
        configured.matchesUnlockPassphrase(bytes('configured-custody-passphrase!')),
      ).resolves.toBe(false);
      await expect(configured.matchesUnlockPassphrase(bytes(''))).resolves.toBe(false);
    }
  });

  it('derives each comparison with the custody salt and wipes the key it derived, keeping the custody key', async () => {
    const configDirectory = recordedConfigDirectory();
    const recorded = recordingDerivation();
    const salts: string[] = [];
    const deriveKey: EncryptedCustodyKeyDerivation = (input) => {
      salts.push(Buffer.from(input.salt).toString('base64'));
      return recorded.deriveKey(input);
    };
    const configured = encryptedFile(
      await configure('configured-custody-passphrase', configDirectory, { deriveKey }),
    );
    await generateInstallationIdentity(configured);

    await configured.matchesUnlockPassphrase(bytes('configured-custody-passphrase'));
    await configured.matchesUnlockPassphrase(bytes('another-candidate-passphrase'));

    expect(new Set(salts)).toEqual(new Set([String(readPayload(configured.filePath).salt)]));
    expect(recorded.keys).toHaveLength(3);
    expect(allZero(recorded.keys[0]!)).toBe(false);
    expect(recorded.keys.slice(1).every(allZero)).toBe(true);
    await expect(
      Effect.runPromise(configured.custody.exportPublicMaterial('installation-identity')),
    ).resolves.toMatchObject({ purpose: 'installation-identity' });
  });

  it('compares lazily configured custody against the passphrase it was given', async () => {
    const filePath = path.join(temporaryDirectory(), 'secrets.enc.json');
    const configured = encryptedFileProtectedSecretCustody({
      filePath,
      passphrase: Secret.fromText('configured-custody-passphrase'),
      installationScope,
    });
    await generateInstallationIdentity(configured);

    await expect(
      configured.matchesUnlockPassphrase(bytes('configured-custody-passphrase')),
    ).resolves.toBe(true);
    await expect(configured.matchesUnlockPassphrase(bytes('another-passphrase'))).resolves.toBe(
      false,
    );
  });
});
