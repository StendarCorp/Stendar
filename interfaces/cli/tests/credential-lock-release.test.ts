import { fstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { agentCredentialFile, parseAgentCredentialName } from '@stendar/control/lifecycle';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { withCredentialStore } from '../src/integration/agent-credential-issuance.js';
import {
  localCredentialStore,
  setupLockPath,
  type CredentialStore,
} from '../src/integration/credential-store.js';
import { nodeStateFileSystem } from '@stendar/control/resources/state-file';

const sink = (append: (chunk: string) => void) =>
  new Writable({
    write(chunk, _encoding, callback) {
      append(String(chunk));
      callback();
    },
  });

const deskName = parseAgentCredentialName('desk');
if (deskName === undefined) throw new Error('expected a credential name');
const name = deskName;

const failedReleases: readonly (readonly [string, CredentialStore['close'], string])[] = [
  [
    'its release rejects',
    async () => {
      throw new Error('EIO: i/o error, close');
    },
    'EIO: i/o error, close',
  ],
  [
    'its release reports a failure',
    async () => ({ kind: 'failed', detail: 'is a directory, not a regular file' }),
    'is a directory, not a regular file',
  ],
];

const directoryDescriptors = (directory: string): readonly number[] => {
  const { dev, ino } = statSync(directory);
  return readdirSync('/dev/fd')
    .map(Number)
    .filter((descriptor) => {
      try {
        const opened = fstatSync(descriptor);
        return opened.dev === dev && opened.ino === ino;
      } catch {
        return false;
      }
    });
};

describe('a credential command whose credential file lock cannot be released', () => {
  it('closes the credential directory when the lock file it would release has been replaced', async () => {
    const configDirectory = mkdtempSync(path.join(tmpdir(), 'stendar-credential-lock-'));
    try {
      const file = agentCredentialFile({ configDirectory, name });
      const store = localCredentialStore(file, nodeStateFileSystem);
      expect(await store.open()).toMatchObject({ kind: 'ready' });
      expect(directoryDescriptors(file.directory)).toHaveLength(1);
      rmSync(setupLockPath(file));
      mkdirSync(setupLockPath(file));

      const released = await store.close();

      expect(released).toEqual({ kind: 'failed', detail: 'is a directory, not a regular file' });
      expect(directoryDescriptors(file.directory)).toEqual([]);
    } finally {
      rmSync(configDirectory, { recursive: true, force: true });
    }
  });

  it.each(failedReleases)(
    'keeps the exit code of its finished work and names on stderr the lock file that may remain when %s',
    async (_description, close, detail) => {
      let stderr = '';
      const runtime = {
        stdout: sink(() => undefined),
        stderr: sink((chunk) => {
          stderr += chunk;
        }),
      };
      const store: CredentialStore = {
        open: async () => ({ kind: 'ready', previous: { kind: 'absent' } }),
        write: async () => ({ kind: 'unwritable', message: 'not used' }),
        close,
      };

      const code = await Effect.runPromise(
        withCredentialStore(
          {
            name,
            credentialFile: agentCredentialFile({ configDirectory: '/home/desk/.config', name }),
            unchanged: 'The credential file is unchanged.',
          },
          runtime,
          () => store,
          () => Effect.succeed(0),
        ),
      );

      expect(code).toBe(0);
      expect(stderr).toBe(
        `Releasing the credential file lock failed: ${detail}. The lock file may remain at /home/desk/.config/agent-credentials/.desk.credential.lock. A later stendar mcp command takes it over once this process exits, if it can remove the file. If one reports that another is running, remove that file after confirming none is.\n`,
      );
    },
  );
});
