import { Writable } from 'node:stream';
import { agentCredentialFile, parseAgentCredentialName } from '@stendar/control/lifecycle';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { withCredentialStore } from '../src/integration/agent-credential-issuance.js';
import type { CredentialStore } from '../src/integration/credential-store.js';

const sink = (append: (chunk: string) => void) =>
  new Writable({
    write(chunk, _encoding, callback) {
      append(String(chunk));
      callback();
    },
  });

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

describe('a credential command whose credential file lock cannot be released', () => {
  it.each(failedReleases)(
    'keeps the exit code of its finished work and names on stderr the lock file that may remain when %s',
    async (_description, close, detail) => {
      const name = parseAgentCredentialName('desk');
      if (name === undefined) throw new Error('expected a credential name');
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
