import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Effect, Exit, Scope } from 'effect';
import { describe, expect, it, onTestFinished } from 'vitest';
import { acquireEncryptedSecretFileOccupancy } from '../../src/adapters/configured-protected-secret-custody.js';
import {
  createProtectedSecretCustodyResource,
  type ProtectedSecretValueStore,
} from '@stendar/control/resources/protected-secret-custody';
import { encodeInstallationCertificate } from '../../src/adapters/installation-certificate.js';
import { matching } from '../../../../tests/matchers.js';

const createStore = (): ProtectedSecretValueStore & {
  readonly values: Map<string, string>;
} => {
  const values = new Map<string, string>();
  return {
    values,
    get: (secretRef) => Effect.succeed(values.get(secretRef) ?? null),
    set: (secretRef, value) =>
      Effect.sync(() => {
        values.set(secretRef, value);
      }),
    remove: (secretRef) => Effect.sync(() => values.delete(secretRef)),
  };
};

const installationIdentityRecord = 'protected-secret-custody:installation-identity';

const generatedInstallationIdentity = async () => {
  const store = createStore();
  const resource = createProtectedSecretCustodyResource(store);
  const key = await Effect.runPromise(
    resource.generate({
      purpose: 'installation-identity',
      rotation: 'forbid',
      installationStaging: { installationId: 'installation-123', stagingId: 'staging-1' },
    }),
  );
  const certificateDer = await encodeInstallationCertificate({
    installationId: 'installation-123',
    publicKeyPem: key.publicKeyPem,
    notBefore: new Date('2026-09-21T12:00:00.000Z'),
    serial: Uint8Array.from([1, 2, 3, 4]),
    sign: (payload) =>
      Effect.runPromise(resource.sign({ purpose: 'installation-identity', payload })),
  });
  return {
    store,
    resource,
    certificatePem: `-----BEGIN CERTIFICATE-----\n${Buffer.from(certificateDer)
      .toString('base64')
      .match(/.{1,64}/gu)!
      .join('\n')}\n-----END CERTIFICATE-----\n`,
  };
};

describe('protected secret custody resource', () => {
  it('reacquires encrypted secret occupancy after abrupt process release', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-secret-crash-'));
    try {
      const secretFilePath = path.join(directory, 'secrets.enc.json');
      const adapterUrl = new URL(
        '../../src/adapters/configured-protected-secret-custody.ts',
        import.meta.url,
      ).href;
      const child = spawn(
        process.execPath,
        [
          '--import',
          'tsx',
          '--input-type=module',
          '--eval',
          `
            import { Effect, Scope } from 'effect';
            import { acquireEncryptedSecretFileOccupancy } from ${JSON.stringify(adapterUrl)};
            const scope = await Effect.runPromise(Scope.make());
            await Effect.runPromise(
              acquireEncryptedSecretFileOccupancy({
                secretFilePath: ${JSON.stringify(secretFilePath)},
                busyTimeoutMs: 25,
              }).pipe(Effect.provideService(Scope.Scope, scope)),
            );
            process.stdout.write('held\\n');
            setInterval(() => {}, 1000);
          `,
        ],
        { cwd: path.dirname(new URL(import.meta.url).pathname), stdio: ['ignore', 'pipe', 'pipe'] },
      );
      onTestFinished(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      });
      await new Promise<void>((resolve, reject) => {
        let output = '';
        child.stdout?.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
          if (output.includes('held')) {
            resolve();
          }
        });
        child.once('error', reject);
        child.once('exit', (code) => {
          reject(new Error(`child exited before holding occupancy: ${String(code)}`));
        });
      });
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });

      await expect(
        Effect.runPromise(
          Effect.scoped(
            acquireEncryptedSecretFileOccupancy({
              secretFilePath,
              busyTimeoutMs: 25,
            }),
          ),
        ),
      ).resolves.toEqual({
        databasePath: `${secretFilePath}.occupancy.sqlite`,
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 120_000);

  it('rejects symlinked encrypted secret occupancy paths before open', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-secret-symlink-'));
    try {
      const secretFilePath = path.join(directory, 'secrets.enc.json');
      const outside = path.join(directory, 'outside.sqlite');
      fs.writeFileSync(outside, 'outside');
      fs.symlinkSync(outside, `${secretFilePath}.occupancy.sqlite`);

      await expect(
        Effect.runPromise(
          Effect.scoped(
            acquireEncryptedSecretFileOccupancy({
              secretFilePath,
              busyTimeoutMs: 25,
            }),
          ),
        ),
      ).rejects.toMatchObject({
        _tag: 'ResourceUnavailable',
        resource: 'protected-secret-custody',
      });
      expect(fs.readFileSync(outside, 'utf8')).toBe('outside');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('holds one encrypted secret file exclusively and releases it with scope', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-secret-occupancy-'));
    try {
      const secretFilePath = path.join(directory, 'secrets.enc.json');
      const firstScope = await Effect.runPromise(Scope.make());
      await Effect.runPromise(
        acquireEncryptedSecretFileOccupancy({
          secretFilePath,
          busyTimeoutMs: 25,
        }).pipe(Effect.provideService(Scope.Scope, firstScope)),
      );
      await expect(
        Effect.runPromise(
          Effect.scoped(
            acquireEncryptedSecretFileOccupancy({
              secretFilePath,
              busyTimeoutMs: 25,
            }),
          ),
        ),
      ).rejects.toMatchObject({
        _tag: 'ResourceUnavailable',
        resource: 'protected-secret-custody',
      });
      await Effect.runPromise(Scope.close(firstScope, Exit.void));
      await expect(
        Effect.runPromise(
          Effect.scoped(
            acquireEncryptedSecretFileOccupancy({
              secretFilePath,
              busyTimeoutMs: 25,
            }),
          ),
        ),
      ).resolves.toEqual({
        databasePath: `${secretFilePath}.occupancy.sqlite`,
      });
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('leaves the mode of a user-chosen encrypted secret directory unchanged', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-secret-directory-'));
    try {
      fs.chmodSync(directory, 0o750);

      await Effect.runPromise(
        Effect.scoped(
          acquireEncryptedSecretFileOccupancy({
            secretFilePath: path.join(directory, 'secrets.enc.json'),
            busyTimeoutMs: 25,
          }),
        ),
      );

      expect(fs.statSync(directory).mode & 0o777).toBe(0o750);
      expect(
        fs.statSync(path.join(directory, 'secrets.enc.json.occupancy.sqlite')).mode & 0o777,
      ).toBe(0o600);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses a user-chosen encrypted secret directory that other users can write', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-secret-directory-'));
    try {
      fs.chmodSync(directory, 0o777);

      await expect(
        Effect.runPromise(
          Effect.scoped(
            acquireEncryptedSecretFileOccupancy({
              secretFilePath: path.join(directory, 'secrets.enc.json'),
              busyTimeoutMs: 25,
            }),
          ),
        ),
      ).rejects.toMatchObject({
        _tag: 'ResourceUnavailable',
        resource: 'protected-secret-custody',
        cause: matching.objectContaining({
          message: matching.stringContaining('is writable by other users'),
        }),
      });
      expect(fs.statSync(directory).mode & 0o777).toBe(0o777);
      expect(fs.existsSync(path.join(directory, 'secrets.enc.json.occupancy.sqlite'))).toBe(false);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('refuses an installation identity secure context for a record whose private key does not match its public key', async () => {
    const installation = await generatedInstallationIdentity();
    const other = await generatedInstallationIdentity();
    const stored: unknown = JSON.parse(installation.store.values.get(installationIdentityRecord)!);
    if (typeof stored !== 'object' || stored === null) throw new Error('expected a custody record');
    const foreign = await Effect.runPromise(
      other.resource.exportPublicMaterial('installation-identity'),
    );
    installation.store.values.set(
      installationIdentityRecord,
      JSON.stringify({ ...stored, publicKeyPem: foreign.publicKeyPem }),
    );

    await expect(
      Effect.runPromise(
        installation.resource.installationIdentitySecureContext({
          certificatePem: installation.certificatePem,
        }),
      ),
    ).rejects.toMatchObject({
      _tag: 'ResourceUnavailable',
      resource: 'protected-secret-custody',
      cause: { message: 'protected secret custody key pair does not match' },
    });
  });

  it('refuses an installation identity secure context for a certificate that does not carry the custody key', async () => {
    const installation = await generatedInstallationIdentity();
    const other = await generatedInstallationIdentity();

    await expect(
      Effect.runPromise(
        installation.resource.installationIdentitySecureContext({
          certificatePem: other.certificatePem,
        }),
      ),
    ).rejects.toMatchObject({
      _tag: 'ResourceUnavailable',
      resource: 'protected-secret-custody',
      cause: { code: 'ERR_OSSL_X509_KEY_VALUES_MISMATCH' },
    });
  });
});
