import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createFilesystemInstallationTrustPublisher,
  mirrorClientRecord,
} from '../../src/adapters/installation-trust-publisher.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('filesystem installation trust publisher', () => {
  it('publishes the staged trust record atomically as owner-writable and client-readable', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'stendar-installation-trust-'));
    directories.push(directory);
    await mkdir(path.join(directory, 'config'));
    const recordPath = path.join(directory, 'config', 'installation-trust.json');
    const publisher = createFilesystemInstallationTrustPublisher(recordPath);
    const record = {
      certificatePem: 'certificate',
      generation: 3,
      publicKeyFingerprint: 'ab'.repeat(32),
    };

    await Effect.runPromise(publisher.stage(record));
    await expect(readFile(recordPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    const previousUmask = process.umask(0o077);
    try {
      await Effect.runPromise(publisher.publish());
    } finally {
      process.umask(previousUmask);
    }

    expect(JSON.parse(await readFile(recordPath, 'utf8'))).toEqual(record);
    expect((await stat(recordPath)).mode & 0o777).toBe(0o644);
    expect((await stat(path.dirname(recordPath))).mode & 0o777).toBe(0o700);
  });

  it('refuses a linked parent directory and leaves its target as it is', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'stendar-installation-trust-'));
    directories.push(directory);
    const elsewhere = path.join(directory, 'elsewhere');
    await mkdir(elsewhere);
    await chmod(elsewhere, 0o755);
    await symlink(elsewhere, path.join(directory, 'config'));
    const publisher = createFilesystemInstallationTrustPublisher(
      path.join(directory, 'config', 'installation-trust.json'),
    );

    const staged = await Effect.runPromiseExit(
      publisher.stage({
        certificatePem: 'certificate',
        generation: 3,
        publicKeyFingerprint: 'ab'.repeat(32),
      }),
    );

    expect(staged._tag).toBe('Failure');
    expect((await stat(elsewhere)).mode & 0o777).toBe(0o755);
  });
});

describe('client record mirror', () => {
  const record = {
    certificatePem: 'certificate',
    generation: 4,
    publicKeyFingerprint: 'cd'.repeat(32),
  };

  const mirrorDirectory = async (mode: number): Promise<string> => {
    const directory = await mkdtemp(path.join(tmpdir(), 'stendar-installation-mirror-'));
    directories.push(directory);
    const runtime = path.join(directory, 'run');
    await mkdir(runtime);
    await chmod(runtime, mode);
    return runtime;
  };

  it('writes a client-readable copy of the record into a runtime directory the service owns', async () => {
    const runtime = await mirrorDirectory(0o750);
    const mirrorPath = path.join(runtime, 'installation-trust.json');

    await Effect.runPromise(
      mirrorClientRecord({ text: `${JSON.stringify(record)}\n`, path: mirrorPath }),
    );

    expect(JSON.parse(await readFile(mirrorPath, 'utf8'))).toEqual(record);
    expect((await stat(mirrorPath)).mode & 0o777).toBe(0o644);
  });

  it('refuses a runtime directory that its group can write', async () => {
    const runtime = await mirrorDirectory(0o770);
    const mirrorPath = path.join(runtime, 'installation-trust.json');

    const exit = await Effect.runPromiseExit(
      mirrorClientRecord({ text: `${JSON.stringify(record)}\n`, path: mirrorPath }),
    );

    expect(exit._tag).toBe('Failure');
    await expect(readFile(mirrorPath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
