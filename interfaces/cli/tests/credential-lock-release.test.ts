import { Writable } from 'node:stream';
import { agentCredentialFile, parseAgentCredentialName } from '@stendar/control/lifecycle';
import { TerminationReceived } from '@stendar/control/resources/termination';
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

describe('a credential command whose credential file lock cannot be released', () => {
  it('keeps the exit code of its finished work and names on stderr the lock file that may remain', async () => {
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
      close: async () => {
        throw new Error('EIO: i/o error, close');
      },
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
      'Releasing the credential file lock failed: EIO: i/o error, close. The lock file may remain at /home/desk/.config/agent-credentials/.desk.credential.lock. A later stendar mcp command takes it over once this process exits, if it can remove the file. If one reports that another is running, remove that file after confirming none is.\n',
    );
  });

  it('passes a stop that arrives while the lock is released on to the command instead of warning about the lock', async () => {
    const name = parseAgentCredentialName('desk');
    if (name === undefined) throw new Error('expected a credential name');
    let stderr = '';
    const runtime = {
      stdout: sink(() => undefined),
      stderr: sink((chunk) => {
        stderr += chunk;
      }),
    };
    const stopped = new TerminationReceived('SIGINT');
    const store: CredentialStore = {
      open: async () => ({ kind: 'ready', previous: { kind: 'absent' } }),
      write: async () => ({ kind: 'unwritable', message: 'not used' }),
      close: async () => {
        throw stopped;
      },
    };

    const outcome = Effect.runPromise(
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

    await expect(outcome).rejects.toBe(stopped);
    expect(stderr).toBe('');
  });
});
