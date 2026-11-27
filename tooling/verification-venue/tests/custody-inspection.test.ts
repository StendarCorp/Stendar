import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ResourceUnavailable, Secret } from '@stendar/control/resources';
import { Cause, Effect, Exit } from 'effect';
import {
  acquireEncryptedSecretFileOccupancy,
  acquireSqliteStateDirectoryOccupancy,
  encryptedFileProtectedSecretCustody,
  installationCustodyScope,
} from 'local-runtime/composition';
import { afterEach, describe, expect, it } from 'vitest';
import { listVerificationCustodyHandles } from '../src/index.js';

const passphrase = 'custody inspection test passphrase';
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const stateDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'verification-custody-'));
  directories.push(directory);
  return directory;
};

const secretFile = (state: string): string => path.join(state, 'secrets.enc.json');

const providerHandle = (): string => `pcr_${randomBytes(16).toString('hex')}`;

const daemonCustody = async (state: string, custodyPassphrase = passphrase) =>
  encryptedFileProtectedSecretCustody({
    filePath: secretFile(state),
    passphrase: Secret.fromText(custodyPassphrase),
    installationScope: installationCustodyScope(state),
  }).custody;

const importProviderKey = async (state: string, handle: string): Promise<void> => {
  const custody = await daemonCustody(state);
  const privateKeyPem = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .privateKey.export({ format: 'pem', type: 'pkcs8' })
    .toString();
  await Effect.runPromise(
    custody.importSigningKey({ purpose: 'provider-credential', handle, privateKeyPem }),
  );
};

const holdOccupancy = (state: string, use: () => Promise<unknown>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        acquireEncryptedSecretFileOccupancy({
          secretFilePath: secretFile(state),
          busyTimeoutMs: 0,
        }),
        () => Effect.promise(use),
      ),
    ),
  );

const holdStateOccupancy = (state: string, use: () => Promise<unknown>) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        acquireSqliteStateDirectoryOccupancy({ stateDirectory: state, busyTimeoutMs: 0 }),
        () => Effect.promise(use),
      ),
    ),
  );

const failureOf = async (state: string, custodyPassphrase = passphrase) => {
  const exit = await Effect.runPromiseExit(
    listVerificationCustodyHandles({
      stateDirectory: state,
      passphrase: Secret.fromText(custodyPassphrase),
    }),
  );
  return Exit.isFailure(exit) && Cause.hasFails(exit.cause) ? Cause.squash(exit.cause) : undefined;
};

describe('listVerificationCustodyHandles', () => {
  it('lists exactly the provider-credential handle imported into the encrypted custody file of the state directory, and no messaging-credential handle', async () => {
    const state = stateDirectory();
    const handle = providerHandle();
    await importProviderKey(state, handle);
    const custody = await daemonCustody(state);
    await Effect.runPromise(
      custody.importBearer({
        purpose: 'messaging-credential',
        handle: `mcr_${randomBytes(16).toString('hex')}`,
        value: 'messaging bearer for the inspection test',
        destination: { kind: 'telegram' },
      }),
    );

    const listed = await Effect.runPromise(
      listVerificationCustodyHandles({
        stateDirectory: state,
        passphrase: Secret.fromText(passphrase),
      }),
    );

    expect(listed).toEqual([handle]);
  });

  it('lists no handle once custody deletes the only provider-credential handle', async () => {
    const state = stateDirectory();
    const handle = providerHandle();
    await importProviderKey(state, handle);
    const custody = await daemonCustody(state);
    await Effect.runPromise(custody.deleteHandle({ purpose: 'provider-credential', handle }));

    const listed = await Effect.runPromise(
      listVerificationCustodyHandles({
        stateDirectory: state,
        passphrase: Secret.fromText(passphrase),
      }),
    );

    expect(listed).toEqual([]);
  });

  it('fails as unavailable custody while a daemon holds the custody occupancy lock, and lists the handle once the lock is released', async () => {
    const state = stateDirectory();
    const handle = providerHandle();
    await importProviderKey(state, handle);

    const whileHeld = await holdOccupancy(state, () => failureOf(state));
    const afterRelease = await Effect.runPromise(
      listVerificationCustodyHandles({
        stateDirectory: state,
        passphrase: Secret.fromText(passphrase),
      }),
    );

    expect(whileHeld).toBeInstanceOf(ResourceUnavailable);
    expect(afterRelease).toEqual([handle]);
  });

  it('refuses custody inspection while the daemon state directory is occupied before custody opens, and lists once the state claim is released', async () => {
    const state = stateDirectory();
    const handle = providerHandle();
    await importProviderKey(state, handle);

    const whileHeld = await holdStateOccupancy(state, () => failureOf(state));
    const afterRelease = await Effect.runPromise(
      listVerificationCustodyHandles({
        stateDirectory: state,
        passphrase: Secret.fromText(passphrase),
      }),
    );

    expect(whileHeld).toBeInstanceOf(ResourceUnavailable);
    expect(afterRelease).toEqual([handle]);
  });

  it('releases the state and custody occupancy locks after it lists, so a daemon can start on the same state', async () => {
    const state = stateDirectory();
    await importProviderKey(state, providerHandle());
    await Effect.runPromise(
      listVerificationCustodyHandles({
        stateDirectory: state,
        passphrase: Secret.fromText(passphrase),
      }),
    );

    const acquired = await holdOccupancy(state, async () => 'acquired');
    const stateAcquired = await holdStateOccupancy(state, async () => 'acquired');

    expect(acquired).toBe('acquired');
    expect(stateAcquired).toBe('acquired');
  });

  it('fails as unavailable custody for a wrong passphrase and still releases both occupancy locks', async () => {
    const state = stateDirectory();
    await importProviderKey(state, providerHandle());

    const failure = await failureOf(state, 'not the custody passphrase');
    const acquired = await holdOccupancy(state, async () => 'acquired');
    const stateAcquired = await holdStateOccupancy(state, async () => 'acquired');

    expect(failure).toBeInstanceOf(ResourceUnavailable);
    expect(acquired).toBe('acquired');
    expect(stateAcquired).toBe('acquired');
  });
});
