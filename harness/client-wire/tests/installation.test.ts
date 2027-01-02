import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ClientProtocolError } from '@stendar/client-protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { connectInstallation } from '../src/index.js';

const temporaryDirectories: string[] = [];
const servers: Server[] = [];

const temporaryDirectory = async (): Promise<string> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'stendar-connector-'));
  temporaryDirectories.push(directory);
  return directory;
};

const countingSocket = async (socketPath: string): Promise<{ readonly connections: number }> => {
  await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const observed = { connections: 0 };
  const server = createServer((socket) => {
    observed.connections += 1;
    socket.destroy();
  });
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  return observed;
};

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    ),
  );
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

describe('installation connector', () => {
  it.each(['STENDAR_LOCAL_RUNTIME_CONFIG_DIR', 'STENDAR_LOCAL_RUNTIME_STATE_DIR'])(
    'returns invalid-override and no client for a relative %s override',
    (variable) => {
      expect(
        connectInstallation({
          platform: 'linux',
          env: { HOME: '/home/ada', [variable]: 'relative/stendar' },
        }),
      ).toEqual({ kind: 'invalid-override' });
    },
  );

  it.each([
    {
      name: 'missing',
      contents: undefined,
      cause: { _tag: 'ResourceUnavailable', resource: 'trust-record' },
    },
    {
      name: 'malformed',
      contents: 'not-json',
      cause: { _tag: 'InvalidTrustRecord', reason: 'malformed-record' },
    },
    {
      name: 'without a valid generation',
      contents: JSON.stringify({
        certificatePem: 'unread',
        generation: 0,
        publicKeyFingerprint: 'unread',
      }),
      cause: { _tag: 'InvalidTrustRecord', reason: 'missing-generation' },
    },
  ])(
    'fails with installation trust unavailable and never dials the socket when the overridden trust record is $name',
    async ({ contents, cause }) => {
      const root = await temporaryDirectory();
      const configDirectory = path.join(root, 'config');
      const stateDirectory = path.join(root, 'state');
      await mkdir(configDirectory, { mode: 0o700 });
      if (contents !== undefined) {
        await writeFile(path.join(configDirectory, 'installation-trust.json'), contents);
      }
      const socket = await countingSocket(path.join(stateDirectory, 'ipc', 'runtime.sock'));

      const connection = connectInstallation({
        platform: 'linux',
        env: {
          HOME: path.join(root, 'home'),
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
          STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
        },
        credential: { kind: 'non-human-credential', secret: 'fixture-token' },
      });
      if (connection.kind !== 'connected') throw new Error('absolute overrides were rejected');
      const failure = await connection.client.capabilities().catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(ClientProtocolError);
      expect(failure).toMatchObject({ code: 'INSTALLATION_TRUST_UNAVAILABLE', cause });
      expect(socket.connections).toBe(0);
    },
  );
});
