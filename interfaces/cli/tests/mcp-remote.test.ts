import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  agentCredentialFile,
  agentRemoteTokenFile,
  checkAgentRemoteToken,
  parseAgentCredentialName,
  parseAgentRemoteTokenRecord,
} from '@stendar/control/lifecycle';
import { Command } from 'commander';
import { nodeStateFileSystem, type StateFileSystem } from '@stendar/control/resources/state-file';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  addCommandWords,
  registerMcpRemoteCommands,
  runMcpRemoteCommand,
  type McpRemoteCommand,
} from '../src/integration/mcp-remote.js';
import { agentClientDefaultScopes } from '../src/integration/agent-credential-issuance.js';
import {
  localRemoteStore,
  type RemoteCredentialStore,
} from '../src/integration/credential-store.js';
import { readFailure } from '../src/integration/execute.js';
import type { AgentAccount, AgentAccounts } from '../src/integration/agent-account.js';
import { noRemoteServerOptions, serviceDirectory } from '../src/integration/remote-service.js';
import { DecimalSchema } from '@stendar/control/contracts';
import {
  capture,
  cardEntry,
  credentialId,
  daemonAgentCredentials,
  fakeDaemon,
  fakeDaemonNow,
  newId,
  secretFor,
  type FakeDaemon,
} from './mcp-fake-daemon.js';
import {
  lostAnswers,
  lostAnswerStatement,
  outcomeUnknownAt,
  timedOutAnswer,
} from './outcome-unknown.js';

const now = Date.parse('2026-11-23T12:00:00.000Z');
const dayMilliseconds = 86_400_000;
const launcher = '/home/ada/.local/bin/stendar-mcp-http';
const tokenPattern = /stendar_mcp_[A-Za-z0-9_-]{43}/gu;
const remoteName = parseAgentCredentialName('grok-bot');
if (remoteName === undefined) throw new Error('fixture credential name is invalid');
const name = remoteName;

let configDirectory: string;

beforeEach(async () => {
  configDirectory = await mkdtemp(join(tmpdir(), 'stendar-mcp-remote-'));
});

afterEach(async () => {
  await rm(configDirectory, { recursive: true, force: true });
});

const target = () => ({
  name,
  holder: { kind: 'own-account' as const, configDirectory },
});

const files = () => ({
  credentialFile: agentCredentialFile({ configDirectory, name }),
  tokenFile: agentRemoteTokenFile({ configDirectory, name }),
});

const add = (
  overrides: Partial<Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-add' }>> = {},
): McpRemoteCommand => ({
  kind: 'mcp-remote-add',
  ...target(),
  scopes: agentClientDefaultScopes,
  scopesRequested: false,
  cardApprovals: { kind: 'not-given' },
  onAgentComputer: false,
  lifetimeMilliseconds: 30 * dayMilliseconds,
  launcher,
  secretOutput: { kind: 'descriptor', fd: 9 },
  server: noRemoteServerOptions,
  service: undefined,
  serviceEnvironment: {},
  ...overrides,
});

const rotate = (lifetimeMilliseconds = 30 * dayMilliseconds): McpRemoteCommand => ({
  kind: 'mcp-remote-rotate',
  ...target(),
  lifetimeMilliseconds,
  launcher,
  secretOutput: { kind: 'descriptor', fd: 9 },
});

interface RunOptions {
  readonly fileSystem?: StateFileSystem;
  readonly accounts?: AgentAccounts;
  readonly home?: string;
  readonly serviceFiles?: Map<string, string>;
  readonly overStore?: (store: RemoteCredentialStore) => RemoteCredentialStore;
}

const run = async (
  command: McpRemoteCommand,
  daemon: FakeDaemon = fakeDaemon(),
  options: RunOptions = {},
) => {
  const stdout = capture();
  const stderr = capture();
  const descriptors: { fd: number; text: string }[] = [];
  const serviceFiles = options.serviceFiles ?? new Map<string, string>();
  const exitCode = await Effect.runPromise(
    runMcpRemoteCommand(
      command,
      {
        stdout: stdout.stream,
        stderr: stderr.stream,
        connection: daemon.connection,
        now: () => now,
        remoteStore: (remote) => {
          const store = localRemoteStore(
            remote.credentialFile,
            remote.tokenFile,
            options.fileSystem ?? nodeStateFileSystem,
          );
          return options.overStore?.(store) ?? store;
        },
        ...(options.accounts === undefined ? {} : { accounts: options.accounts }),
        writeDescriptor: (fd, value) => {
          descriptors.push({ fd, text: value });
        },
        writeServiceFile: (file, contents) => {
          serviceFiles.set(file, contents);
        },
        serviceFileExists: (file) => serviceFiles.has(file),
        serviceFilesIn: (host) =>
          [...serviceFiles]
            .filter(([file]) => path.posix.dirname(file) === serviceDirectory(host))
            .map(([file, contents]) => ({ path: file, contents })),
      },
      options.home ?? '/home/ada',
    ),
  );
  const shown = descriptors.map((entry) => entry.text.trim());
  const result: unknown = JSON.parse(stdout.value().trim().split('\n').at(-1) ?? 'null');
  return {
    exitCode,
    result,
    stdout: stdout.value(),
    stderr: stderr.value(),
    shown,
    daemon,
    serviceFiles,
  };
};

const tokenRecord = () => {
  const parsed = parseAgentRemoteTokenRecord(readFileSync(files().tokenFile.path, 'utf8'));
  if (parsed.kind === 'malformed') throw new Error('expected a readable token record');
  return parsed.record;
};

const accepts = (token: string | undefined) =>
  token !== undefined &&
  checkAgentRemoteToken({ record: tokenRecord(), presented: token, now: new Date(now) }) ===
    'accepted';

const activeCredential = (id: string, expiresAt = '2026-12-23T12:00:00.000Z') => ({
  kind: 'credentials',
  credentials: [
    {
      id,
      principalId: `nhp_${'4'.repeat(32)}`,
      scopes: ['actions:read', 'audit:read'],
      expiresAt,
      issuedAt: '2026-11-23T12:00:00.000Z',
      revocationVersion: 1,
      revoked: false,
    },
  ],
});

const writeCredential = (id: string) => {
  mkdirSync(join(configDirectory, 'agent-credentials'), { recursive: true, mode: 0o700 });
  writeFileSync(files().credentialFile.path, `${secretFor(id)}\n`, { mode: 0o600 });
};

const ioFailure = 'EIO: i/o error, write';
const throwingIo = () => Promise.reject(new Error(ioFailure));

const weekLong = { lifetimeMilliseconds: 7 * dayMilliseconds };
const rotateForAWeek = 'stendar mcp remote rotate grok-bot --expires-in 7d';

const unsyncedRemoval = (store: RemoteCredentialStore): RemoteCredentialStore => ({
  ...store,
  removeFile: async (file) => {
    const removal = await store.removeFile(file);
    return removal.kind === 'removed'
      ? { ...removal, directorySync: { kind: 'failed', code: 'EIO' } }
      : removal;
  },
});

const readdWhoseTokenWriteThrows = async (
  removing: (store: RemoteCredentialStore) => RemoteCredentialStore = (store) => store,
) => {
  const first = await run(add());
  const reissuedId = credentialId('9');
  const again = await run(
    add(weekLong),
    fakeDaemon({
      ...daemonAgentCredentials([{ id: newId, name: 'grok-bot' }]),
      issued: [reissuedId],
    }),
    { overStore: (store) => removing({ ...store, replaceToken: throwingIo }) },
  ).catch(() => undefined);
  return { oldToken: first.shown[0], reissuedId, again };
};

describe('stendar mcp remote add', () => {
  it('names the credential it was issued when the write of the credential file throws', async () => {
    const thrown = await run(add(), fakeDaemon(), {
      overStore: (store) => ({ ...store, write: throwingIo }),
    }).then(
      () => undefined,
      (cause: unknown) => readFailure(cause),
    );

    expect(thrown?.failure).toMatchObject({
      message: `Writing the credential file failed: ${ioFailure}`,
    });
    expect(thrown?.told('')).toContain(`stendar credential revoke ${newId}`);
  });

  it('retires the old token and names the new credential when the write of the remote token file throws', async () => {
    const { oldToken, reissuedId, again } = await readdWhoseTokenWriteThrows();

    expect(again).toMatchObject({ exitCode: 3, shown: [] });
    expect(oldToken).toBeDefined();
    expect(existsSync(files().tokenFile.path)).toBe(false);
    expect(again?.stderr).toContain(ioFailure);
    expect(again?.stderr).toContain(
      `The credential ${reissuedId} is in ${files().credentialFile.path}, but no remote token works for it. Write one with: ${rotateForAWeek}\n`,
    );
    const told = `${again?.stdout}${again?.stderr}`;
    expect(told.match(tokenPattern)).toBeNull();
    expect(told).not.toContain(secretFor(reissuedId));
  });

  it.each([
    {
      how: 'answers that it failed',
      removeFile: () => Promise.resolve({ kind: 'failed', code: 'EPERM' }),
      reason: 'EPERM',
    },
    {
      how: 'throws',
      removeFile: () => Promise.reject(new Error('EACCES: permission denied, unlink')),
      reason: 'EACCES: permission denied, unlink',
    },
  ] satisfies readonly (Pick<RemoteCredentialStore, 'removeFile'> & {
    readonly how: string;
    readonly reason: string;
  })[])(
    'says it could not confirm that the old token is gone when the token write throws and its removal $how',
    async ({ removeFile, reason }) => {
      const { oldToken, reissuedId, again } = await readdWhoseTokenWriteThrows((store) => ({
        ...store,
        removeFile,
      }));

      expect(again).toMatchObject({ exitCode: 3, shown: [] });
      expect(accepts(oldToken)).toBe(true);
      expect(again?.stderr).toContain(ioFailure);
      expect(again?.stderr).toContain(reason);
      expect(again?.stderr).toContain(`The credential ${reissuedId} is in`);
      expect(again?.stderr).toContain(`could not confirm that the old token file is gone`);
      expect(again?.stderr).toContain('the old token may still work with the new credential');
      expect(again?.stderr).toContain(`yourself, then run: ${rotateForAWeek}\n`);
      const told = `${again?.stdout}${again?.stderr}`;
      expect(told.match(tokenPattern)).toBeNull();
      expect(told).not.toContain(secretFor(reissuedId));
    },
  );

  it('says the old token may come back when its file was removed but the removal could not be synced', async () => {
    const { reissuedId, again } = await readdWhoseTokenWriteThrows(unsyncedRemoval);

    expect(again).toMatchObject({ exitCode: 3, shown: [] });
    expect(existsSync(files().tokenFile.path)).toBe(false);
    expect(again?.stderr).toContain(`The credential ${reissuedId} is in`);
    expect(again?.stderr).toContain('its directory could not be synced to disk (EIO)');
    expect(again?.stderr).toContain('the old token may work again, with the new credential');
    expect(again?.stderr).toContain(`Replace it now with: ${rotateForAWeek}\n`);
    expect(again?.stderr).not.toContain('no remote token works for it');
  });

  it('keeps the requested lifetime in the command it names when the new token could not be synced', async () => {
    const unsynced = await run(add(weekLong), fakeDaemon(), {
      overStore: (store) => ({
        ...store,
        replaceToken: async (contents) => {
          await store.replaceToken(contents);
          return { kind: 'replaced', directorySync: { kind: 'failed', code: 'EIO' } };
        },
      }),
    });

    expect(unsynced.exitCode).toBe(3);
    expect(unsynced.stderr).toContain(`Run ${rotateForAWeek} before then.`);
    expect(unsynced.stderr).toContain(
      `If the system restarts before the disk catches up, this token may be gone and an older one may work again. Replace it then with: ${rotateForAWeek}\n`,
    );
  });

  it('retires the old token when it re-adds a name and cannot write the new token', async () => {
    const first = await run(add());
    const [oldToken] = first.shown;
    const failingTokenRename: StateFileSystem = {
      ...nodeStateFileSystem,
      renameSync: (from, to) => {
        if (to === files().tokenFile.path)
          throw Object.assign(new Error('full'), { code: 'ENOSPC' });
        nodeStateFileSystem.renameSync(from, to);
      },
    };

    const again = await run(
      add(),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: newId, name: 'grok-bot' }]),
        issued: [credentialId('9')],
        revoke: () => ({ kind: 'failed' }),
      }),
      { fileSystem: failingTokenRename },
    );

    expect(again.exitCode).toBe(3);
    expect(again.shown).toEqual([]);
    expect(existsSync(files().tokenFile.path)).toBe(false);
    expect(oldToken).toBeDefined();
    expect(again.stderr).toContain('no remote token works for it');
    expect(again.stderr).toContain('could not be revoked');
  });

  it('issues a credential and writes an owner-only token file whose digest matches the token it shows once', async () => {
    const { exitCode, result, stdout, stderr, shown, daemon } = await run(add());

    expect(exitCode).toBe(0);
    expect(shown).toHaveLength(1);
    const [token] = shown;
    expect(accepts(token)).toBe(true);
    expect(statSync(files().tokenFile.path).mode & 0o777).toBe(0o600);
    expect(statSync(files().tokenFile.directory).mode & 0o777).toBe(0o700);
    expect(readFileSync(files().credentialFile.path, 'utf8')).toBe(`${secretFor(newId)}\n`);
    expect(tokenRecord().expiresAt).toBe('2026-12-23T12:00:00.000Z');
    expect(
      daemon.invoked.find(({ operationId }) => operationId === 'authority.control-change.create')
        ?.input,
    ).toMatchObject({
      proposal: { expiresAt: '2027-02-21T12:00:00.000Z' },
    });
    expect(result).toMatchObject({
      kind: 'mcp-remote-added',
      expiresAt: '2026-12-23T12:00:00.000Z',
      credentialExpiresAt: '2027-02-21T12:00:00.000Z',
      name: 'grok-bot',
      credentialId: newId,
      tokenFile: files().tokenFile.path,
      server: { command: launcher, args: ['--credential', 'grok-bot'] },
      url: 'http://127.0.0.1:7341/mcp',
    });
    expect(`${stdout}${stderr}`.match(tokenPattern)).toBeNull();
    expect(stderr).toContain(`${launcher} --credential grok-bot`);
    expect(
      daemon.invoked.find((call) => call.operationId === 'authority.control-change.create'),
    ).toMatchObject({
      input: {
        proposal: { kind: 'issue_credential', principalKind: 'agent', displayName: 'grok-bot' },
      },
    });
  });

  it('shows the token on stderr when stderr is a terminal and no descriptor is named', async () => {
    const { exitCode, stderr, shown } = await run(add({ secretOutput: { kind: 'terminal' } }));

    expect(exitCode).toBe(0);
    expect(shown).toEqual([]);
    const printed = stderr.match(tokenPattern) ?? [];
    expect(printed).toHaveLength(1);
    expect(accepts(printed[0])).toBe(true);
  });

  it('issues nothing when it has nowhere safe to show the token', async () => {
    const { exitCode, result, daemon } = await run(add({ secretOutput: { kind: 'unavailable' } }));

    expect(exitCode).toBe(2);
    expect(result).toMatchObject({ kind: 'command-failed', code: 'SECRET_OUTPUT_UNAVAILABLE' });
    expect(daemon.invoked).toEqual([]);
    expect(existsSync(files().tokenFile.directory)).toBe(false);
  });
});

describe('stendar mcp remote add card approvals', () => {
  const cardSets = (daemon: FakeDaemon): readonly unknown[] =>
    daemon.invoked
      .filter((call) => call.operationId === 'authority.agent-card-approvals.set')
      .map((call) => call.input);

  it('leaves card approvals off by default and prints the command that turns them on', async () => {
    const added = await run(add());

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([]);
    expect(added.result).toMatchObject({
      kind: 'mcp-remote-added',
      scopes: agentClientDefaultScopes,
      cardApprovals: { state: 'off', approvals: { kind: 'off' }, version: 0 },
    });
    expect(added.stderr).toContain(
      `Card approvals are off for grok-bot, so a card answer from its app decides nothing. To turn them on, run: stendar credential card-approvals ${newId} --on`,
    );
  });

  it('exits 6 for the lost card answer rather than 3 for the token file it could not write, when both fail', async () => {
    const failingTokenRename: StateFileSystem = {
      ...nodeStateFileSystem,
      renameSync: (from, to) => {
        if (to === files().tokenFile.path)
          throw Object.assign(new Error('full'), { code: 'ENOSPC' });
        nodeStateFileSystem.renameSync(from, to);
      },
    };

    const added = await run(
      add({
        cardApprovals: {
          kind: 'given',
          request: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
        },
      }),
      fakeDaemon({
        failAt: {
          operationId: 'authority.agent-card-approvals.set',
          failure: (operationId, identity) =>
            outcomeUnknownAt(timedOutAnswer, operationId, identity, true),
        },
      }),
      { fileSystem: failingTokenRename },
    );

    expect(added.exitCode, added.stderr).toBe(6);
    expect(added.stderr).toContain('no remote token works for it');
    expect(added.stderr).toContain(
      'Stendar could not tell whether card approvals turned on for grok-bot.',
    );
  });

  it('reports card approvals as not checked when it leaves them off and cannot read their stored setting', async () => {
    const added = await run(add(), fakeDaemon({ agentCards: () => ({ kind: 'refused' }) }));

    expect(added.exitCode, added.stderr).toBe(0);
    expect(added.result).toMatchObject({ cardApprovals: { state: 'not_checked' } });
  });

  it("says on the agent's own computer that card approvals are not available for a credential without the card scope, and why", async () => {
    const added = await run(
      add({
        onAgentComputer: true,
        scopes: agentClientDefaultScopes.filter((scope) => scope !== 'actions:approve-on-card'),
      }),
    );

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([]);
    expect(added.result).toMatchObject({ cardApprovals: { state: 'not_eligible' } });
    expect(added.stderr).toContain(
      "Card approvals are not available for grok-bot on the agent's own computer, because an agent on this computer can read grok-bot's credential and answer its approval cards itself. Its credential has no actions:approve-on-card scope, so a card answer from its app decides nothing. A proposal that needs your decision waits for you in stendar proposals decide or on Telegram.",
    );
  });

  it('turns card approvals on with the cap and end time --allow-card-approvals names, after a warning naming the lower cap that applies', async () => {
    const added = await run(
      add({
        cardApprovals: {
          kind: 'given',
          request: {
            kind: 'on',
            cap: { kind: 'bounded', amount: DecimalSchema.parse('50') },
            duration: { kind: 'milliseconds', milliseconds: 8 * 3_600_000 },
          },
        },
      }),
      fakeDaemon({
        cardCap: () => ({
          kind: 'cap',
          setting: { kind: 'set', cap: { kind: 'bounded', amount: '250' }, version: 1 },
        }),
      }),
    );
    const warning =
      "Warning: card approvals turn on for grok-bot. Whoever holds its credential can then approve, on an approval card in the agent's app, any trade it proposes with a worst-case notional up to 50, for 8h. Stendar records that answer as your approval.";

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '50' },
          duration: { kind: 'milliseconds', milliseconds: 8 * 3_600_000 },
        },
        expectedVersion: 0,
      },
    ]);
    expect(added.result).toMatchObject({
      cardApprovals: {
        state: 'on',
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '50' },
          endsAt: new Date(fakeDaemonNow + 8 * 3_600_000).toISOString(),
        },
        version: 1,
      },
    });
    expect(added.stderr.indexOf(warning)).toBeGreaterThan(-1);
    expect(added.stderr.indexOf(warning)).toBeLessThan(
      added.stderr.indexOf('Card approvals for grok-bot: card approvals on'),
    );
  });
});

describe('stendar mcp remote add card approvals over a credential it replaces', () => {
  const cardSets = (daemon: FakeDaemon): readonly unknown[] =>
    daemon.invoked
      .filter((call) => call.operationId === 'authority.agent-card-approvals.set')
      .map((call) => call.input);

  const endsAt = '2026-11-28T12:00:00.000Z';
  const oldId = credentialId('2');
  const otherId = credentialId('3');

  const revokeInputs = (daemon: FakeDaemon): readonly unknown[] =>
    daemon.invoked
      .filter((call) => call.operationId === 'identity.credential.revoke')
      .map((call) => call.input);

  const replacing = (approvals: unknown, state: string) => {
    writeCredential(oldId);
    return fakeDaemon({
      ...daemonAgentCredentials([{ id: oldId, name: 'grok-bot' }]),
      previousCards: { agents: [cardEntry(oldId, approvals, state)] },
    });
  };

  it('carries the agent cap and the same end time over when no card flag is given', async () => {
    const added = await run(
      add(),
      replacing({ kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt }, 'on'),
    );

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '100' },
          duration: { kind: 'until', endsAt },
        },
        expectedVersion: 0,
        carriedFrom: [{ credentialId: oldId, version: 3 }],
      },
    ]);
    expect(added.stderr).toContain(
      `Card approvals for grok-bot: card approvals on, agent cap 100 per card, until ${endsAt}, carried over from the credential this one replaces.`,
    );
  });

  it('keeps card approvals off when the replaced credential had them ended', async () => {
    const added = await run(
      add(),
      replacing({ kind: 'on', cap: { kind: 'none' }, endsAt: '2026-11-14T12:00:00.000Z' }, 'ended'),
    );

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([]);
    expect(added.stderr).toContain(
      'Card approvals stay off for grok-bot, because the setting carried over from the credential this one replaces ended at 2026-11-14T12:00:00.000Z.',
    );
  });

  it('finds the credential a re-add replaces from the daemon when the credential file is gone, carries its cap and end time, and revokes it', async () => {
    const added = await run(
      add(),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'grok-bot' }]),
        previousCards: {
          agents: [
            cardEntry(oldId, { kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt }, 'on'),
          ],
        },
      }),
    );

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '100' },
          duration: { kind: 'until', endsAt },
        },
        expectedVersion: 0,
        carriedFrom: [{ credentialId: oldId, version: 3 }],
      },
    ]);
    expect(revokeInputs(added.daemon)).toEqual([{ credentialId: oldId }]);
    expect(added.result).toMatchObject({
      previousCredential: { kind: 'none' },
      replacedCredentials: [{ kind: 'revoked', credentialId: oldId }],
    });
  });

  it('keeps card approvals off when one of two credentials it replaces had them off, and revokes both', async () => {
    writeCredential(oldId);
    const added = await run(
      add(),
      fakeDaemon({
        ...daemonAgentCredentials([
          { id: oldId, name: 'grok-bot' },
          { id: otherId, name: 'grok-bot' },
        ]),
        previousCards: {
          agents: [
            cardEntry(oldId, { kind: 'on', cap: { kind: 'none' }, endsAt: null }, 'on'),
            cardEntry(otherId, { kind: 'off' }, 'off'),
          ],
        },
      }),
    );

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([]);
    expect(revokeInputs(added.daemon)).toEqual([
      { credentialId: oldId },
      { credentialId: otherId },
    ]);
    expect(added.stderr).toContain(
      'Card approvals stay off for grok-bot, as they were for a credential this one replaces.',
    );
  });

  it('keeps card approvals off and exits 0 when the daemon answers that the carried end time has passed', async () => {
    const added = await run(
      add(),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'grok-bot' }]),
        previousCards: {
          agents: [cardEntry(oldId, { kind: 'on', cap: { kind: 'none' }, endsAt }, 'on')],
        },
        cardSet: () => ({ kind: 'end_time_out_of_range' }),
      }),
    );

    expect(added.exitCode, added.stderr).toBe(0);
    expect(added.result).toMatchObject({
      cardApprovals: { state: 'off', approvals: { kind: 'off' }, version: 0 },
    });
    expect(added.stderr).toContain(
      `Card approvals stay off for grok-bot, because the setting carried over from the credential this one replaces ended at ${endsAt}.`,
    );
  });

  it('names the carried cap and the time left until the carried end in the command it gives when the carry fails', async () => {
    const added = await run(
      add(),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'grok-bot' }]),
        previousCards: {
          agents: [
            cardEntry(oldId, { kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt }, 'on'),
          ],
        },
        cardSet: () => ({ kind: 'not_eligible' }),
      }),
    );

    expect(added.exitCode).toBe(3);
    expect(added.stderr).toContain(
      `Turn them on until ${endsAt}, the end time carried over, with: stendar credential card-approvals ${newId} --on --cap 100 --for 5d`,
    );
  });

  it('turns card approvals on with the flags given, whatever the replaced credential had', async () => {
    const added = await run(
      add({
        cardApprovals: {
          kind: 'given',
          request: {
            kind: 'on',
            cap: { kind: 'bounded', amount: DecimalSchema.parse('50') },
            duration: { kind: 'no_end' },
          },
        },
      }),
      replacing({ kind: 'off' }, 'off'),
    );

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '50' },
          duration: { kind: 'no_end' },
        },
        expectedVersion: 0,
      },
    ]);
  });
});

describe('stendar mcp remote add over the credentials the daemon lists under the name', () => {
  const oldId = credentialId('2');

  const cardSets = (daemon: FakeDaemon): readonly unknown[] =>
    daemon.invoked
      .filter((call) => call.operationId === 'authority.agent-card-approvals.set')
      .map((call) => call.input);

  const revokeInputs = (daemon: FakeDaemon): readonly unknown[] =>
    daemon.invoked
      .filter((call) => call.operationId === 'identity.credential.revoke')
      .map((call) => call.input);

  const withoutCardScope = agentClientDefaultScopes.filter(
    (scope) => scope !== 'actions:approve-on-card',
  );

  it('keeps card approvals off and names the command that turns them on when every credential the daemon lists under the name is revoked', async () => {
    const added = await run(
      add(),
      fakeDaemon(daemonAgentCredentials([{ id: oldId, name: 'grok-bot', revoked: true }])),
    );

    expect(added.exitCode, added.stderr).toBe(0);
    expect(cardSets(added.daemon)).toEqual([]);
    expect(revokeInputs(added.daemon)).toEqual([]);
    expect(added.stderr).toContain(
      `Card approvals stay off for grok-bot, because every credential the daemon lists under that name is revoked, so Stendar carried no setting over. To turn them on, run: stendar credential card-approvals ${newId} --on`,
    );
  });

  it('neither revokes nor carries from the credential the file names when the daemon lists it under another name, and exits 3', async () => {
    writeCredential(oldId);
    const added = await run(
      add(),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'other-bot' }]),
        previousCards: {
          agents: [cardEntry(oldId, { kind: 'on', cap: { kind: 'none' }, endsAt: null }, 'on')],
        },
      }),
    );

    expect(added.exitCode).toBe(3);
    expect(revokeInputs(added.daemon)).toEqual([]);
    expect(cardSets(added.daemon)).toEqual([]);
    expect(added.result).toMatchObject({
      previousCredential: { kind: 'not-bound', credentialId: oldId, binding: 'other-agent' },
    });
    expect(added.stderr).toContain(
      `${files().credentialFile.path} named the credential ${oldId}, which the daemon lists for another agent name or account, so Stendar neither revoked it nor carried its card setting over.`,
    );
  });

  const lookups = [
    { answer: 'refused', scopes: 'card' },
    { answer: 'lost', scopes: 'card' },
    { answer: 'refused', scopes: 'no card' },
    { answer: 'lost', scopes: 'no card' },
  ] as const;

  it.each(lookups)(
    'revokes nothing, turns no card approvals on, says the credentials under the name may be left unrevoked and exits 3 when the credential list answer is $answer for a credential with $scopes scope',
    async (lookup) => {
      const added = await run(
        add({
          ...(lookup.scopes === 'card'
            ? {
                cardApprovals: {
                  kind: 'given',
                  request: {
                    kind: 'on',
                    cap: { kind: 'bounded', amount: DecimalSchema.parse('50') },
                    duration: { kind: 'no_end' },
                  },
                },
              }
            : { scopes: withoutCardScope, scopesRequested: true }),
        }),
        fakeDaemon({
          ...daemonAgentCredentials([{ id: oldId, name: 'grok-bot' }]),
          ...(lookup.answer === 'lost'
            ? {
                failAt: {
                  operationId: 'identity.credentials.list',
                  failure: (operationId, identity) =>
                    outcomeUnknownAt(timedOutAnswer, operationId, identity, false),
                },
              }
            : { credentials: () => ({ kind: 'refused' }) }),
        }),
      );

      expect(added.exitCode).toBe(3);
      expect(revokeInputs(added.daemon)).toEqual([]);
      expect(cardSets(added.daemon)).toEqual([]);
      expect(added.stderr).toContain(
        'Stendar could not list the credentials under the name grok-bot, so it may have left some of them unrevoked. Check them with: stendar credential list, and revoke each one this credential replaces with: stendar credential revoke <credential id>',
      );
      if (lookup.scopes === 'card') {
        expect(added.stderr).toContain(
          `Card approvals stay off for grok-bot, because Stendar could not read from the daemon which credentials this one replaces, so it carried no setting over. To turn them on, run: stendar credential card-approvals ${newId} --on --cap 50`,
        );
      }
    },
  );
});

describe('stendar mcp remote rotate', () => {
  it('replaces the token, so the old one fails and the new one works, and keeps the credential', async () => {
    const added = await run(add());
    const [oldToken] = added.shown;
    const credentialBefore = readFileSync(files().credentialFile.path, 'utf8');

    const rotated = await run(rotate(), fakeDaemon({ credentials: () => activeCredential(newId) }));

    expect(rotated.exitCode).toBe(0);
    const [newToken] = rotated.shown;
    expect(newToken).not.toBe(oldToken);
    expect(accepts(oldToken)).toBe(false);
    expect(accepts(newToken)).toBe(true);
    expect(readFileSync(files().credentialFile.path, 'utf8')).toBe(credentialBefore);
    expect(rotated.result).toMatchObject({ kind: 'mcp-remote-rotated', credentialId: newId });
    expect(rotated.daemon.invoked.map((call) => call.operationId)).toEqual([
      'identity.credentials.list',
    ]);
  });

  it('names add, not rotate, when the new token expires with its credential', async () => {
    const added = await run(add({ lifetimeMilliseconds: 90 * dayMilliseconds }));

    expect(added.exitCode).toBe(0);
    expect(added.stderr).toContain(
      'when its credential does, and a rotated token cannot outlive its credential. Run stendar mcp remote add grok-bot --expires-in 90d before then',
    );
    expect(added.stderr).not.toContain('Run stendar mcp remote rotate');
  });

  it('never lets the new token outlive the credential', async () => {
    await run(add());

    const rotated = await run(
      rotate(30 * dayMilliseconds),
      fakeDaemon({ credentials: () => activeCredential(newId, '2026-11-25T12:00:00.000Z') }),
    );

    expect(tokenRecord().expiresAt).toBe('2026-11-25T12:00:00.000Z');
    expect(rotated.stderr).toContain(
      'It expires at 2026-11-25T12:00:00.000Z, when its credential does, and a rotated token cannot outlive its credential. Run stendar mcp remote add grok-bot again, with the flags you first gave it, before then for a new credential and token.',
    );
    expect(rotated.stderr).not.toContain('Run stendar mcp remote rotate');
  });

  it.each([
    ['revoked', { revoked: true }],
    ['expired', { expiresAt: '2026-11-23T11:00:00.000Z' }],
  ])('writes no token for a %s credential and keeps the old one', async (_case, change) => {
    const added = await run(add());
    const [oldToken] = added.shown;
    const listed = activeCredential(newId);

    const rotated = await run(
      rotate(),
      fakeDaemon({
        credentials: () => ({
          ...listed,
          credentials: listed.credentials.map((credential) => ({ ...credential, ...change })),
        }),
      }),
    );

    expect(rotated.exitCode).toBe(2);
    expect(rotated.stderr).toContain(
      'To issue a new one, run stendar mcp remote add grok-bot again, with the flags you first gave it.',
    );
    expect(rotated.result).toMatchObject({
      kind: 'command-failed',
      code: 'MCP_REMOTE_CREDENTIAL_INACTIVE',
    });
    expect(rotated.shown).toEqual([]);
    expect(accepts(oldToken)).toBe(true);
  });

  it('writes no token when no credential file exists', async () => {
    const rotated = await run(rotate(), fakeDaemon({ credentials: () => activeCredential(newId) }));

    expect(rotated.exitCode).toBe(2);
    expect(rotated.result).toMatchObject({ code: 'MCP_REMOTE_CREDENTIAL_INACTIVE' });
    expect(existsSync(files().tokenFile.path)).toBe(false);
  });
});

describe('stendar mcp remote revoke', () => {
  it('deletes the token, revokes the credential at the daemon and removes its file', async () => {
    await run(add());

    const revoked = await run({ kind: 'mcp-remote-revoke', ...target() });

    expect(revoked.exitCode).toBe(0);
    expect(existsSync(files().tokenFile.path)).toBe(false);
    expect(existsSync(files().credentialFile.path)).toBe(false);
    expect(revoked.daemon.invoked).toEqual([
      { operationId: 'identity.credential.revoke', input: { credentialId: newId } },
    ]);
    expect(revoked.result).toMatchObject({
      kind: 'mcp-remote-revoked',
      token: 'removed',
      credential: { kind: 'revoked', credentialId: newId },
    });
  });

  it('says the token file may come back when its removal could not be synced', async () => {
    await run(add());

    const revoked = await run({ kind: 'mcp-remote-revoke', ...target() }, fakeDaemon(), {
      overStore: unsyncedRemoval,
    });

    expect(revoked.exitCode).toBe(0);
    expect(revoked.result).toMatchObject({
      token: 'removed',
      tokenDirectorySync: { kind: 'failed', code: 'EIO' },
      credential: { kind: 'revoked', credentialId: newId },
    });
    expect(revoked.stderr).toContain(
      `${files().tokenFile.path} was removed, but its directory could not be synced to disk (EIO). If the system restarts before the disk catches up, the file may come back. Remove it again if it does.`,
    );
  });

  it('still deletes the token when the daemon refuses to revoke, and names the credential to revoke', async () => {
    writeCredential(newId);
    await run(rotate(), fakeDaemon({ credentials: () => activeCredential(newId) }));

    const revoked = await run(
      { kind: 'mcp-remote-revoke', ...target() },
      fakeDaemon({ revoke: () => ({ kind: 'rejected', reason: 'forbidden' }) }),
    );

    expect(revoked.exitCode).toBe(3);
    expect(existsSync(files().tokenFile.path)).toBe(false);
    expect(existsSync(files().credentialFile.path)).toBe(true);
    expect(revoked.stderr).toContain(`stendar credential revoke ${newId}`);
  });
});

describe('stendar mcp remote revoke after a lost answer', () => {
  it.each(lostAnswers)(
    'removes the token, reports the revoke as one that may still complete, names the credential check, and exits 6 when the revoke answer is a $status $code',
    async (answer) => {
      writeCredential(newId);
      const daemon = fakeDaemon({
        failAt: {
          operationId: 'identity.credential.revoke',
          failure: (operationId) => outcomeUnknownAt(answer, operationId, undefined, false),
        },
      });

      const revoked = await run({ kind: 'mcp-remote-revoke', ...target() }, daemon);

      expect(revoked.exitCode).toBe(6);
      expect(existsSync(files().tokenFile.path)).toBe(false);
      expect(existsSync(files().credentialFile.path)).toBe(true);
      expect(revoked.result).toMatchObject({
        credential: { kind: 'revoke-unknown', credentialId: newId },
      });
      expect(revoked.stderr).toContain(
        `${lostAnswerStatement(answer, 'identity.credential.revoke')} If stendar credential list still lists ${newId}, revoke it with: stendar credential revoke ${newId}.`,
      );
    },
  );
});

describe('stendar mcp remote list', () => {
  it('lists each remote token with its expiry and its credential scopes, and never a token', async () => {
    const added = await run(add());

    const listed = await run(
      { kind: 'mcp-remote-list', holder: target().holder },
      fakeDaemon({ credentials: () => activeCredential(newId) }),
    );

    expect(listed.exitCode).toBe(0);
    expect(listed.result).toEqual({
      kind: 'mcp-remotes',
      remotes: [
        {
          name: 'grok-bot',
          tokenFile: files().tokenFile.path,
          token: {
            state: 'active',
            createdAt: '2026-11-23T12:00:00.000Z',
            expiresAt: '2026-12-23T12:00:00.000Z',
          },
          credential: {
            state: 'active',
            credentialId: newId,
            expiresAt: '2026-12-23T12:00:00.000Z',
            scopes: ['actions:read', 'audit:read'],
            cardApprovals: { state: 'not_eligible' },
          },
        },
      ],
    });
    expect(listed.stdout).not.toContain(added.shown[0] ?? 'missing');
  });

  it('reports the token as the server sees it when the credential directory is open to others', async () => {
    await run(add());
    chmodSync(files().tokenFile.directory, 0o755);

    const listed = await run(
      { kind: 'mcp-remote-list', holder: target().holder },
      fakeDaemon({ credentials: () => activeCredential(newId) }),
    );

    expect(listed.result).toMatchObject({
      remotes: [{ name: 'grok-bot', token: { state: 'unreadable', reason: 'not_owner_only' } }],
    });
  });

  it("shows each remote agent's card approval setting, its cap and its end time", async () => {
    await run(add());
    const scoped = activeCredential(newId);
    const listed = await run(
      { kind: 'mcp-remote-list', holder: target().holder },
      fakeDaemon({
        credentials: () => ({
          ...scoped,
          credentials: scoped.credentials.map((credential) => ({
            ...credential,
            scopes: ['actions:approve-on-card', 'actions:read'],
          })),
        }),
        agentCards: () => ({
          kind: 'listed',
          agents: [
            {
              credentialId: newId,
              displayName: 'grok-bot',
              approvals: {
                kind: 'on',
                cap: { kind: 'bounded', amount: '50' },
                endsAt: '2026-11-24T12:00:00.000Z',
              },
              version: 2,
              state: 'on',
            },
          ],
          expired: [],
        }),
      }),
    );

    expect(listed.result).toMatchObject({
      remotes: [
        {
          name: 'grok-bot',
          credential: {
            cardApprovals: {
              state: 'on',
              approvals: {
                kind: 'on',
                cap: { kind: 'bounded', amount: '50' },
                endsAt: '2026-11-24T12:00:00.000Z',
              },
              version: 2,
            },
          },
        },
      ],
    });
  });

  it('lists nothing before any remote agent is added', async () => {
    const listed = await run({ kind: 'mcp-remote-list', holder: target().holder });

    expect(listed.result).toEqual({ kind: 'mcp-remotes', remotes: [] });
  });
});

describe('the credential store a remote command holds', () => {
  it('refuses a token file that does not sit beside the credential it locks', () => {
    const elsewhere = agentRemoteTokenFile({
      configDirectory: join(configDirectory, 'other'),
      name,
    });

    expect(() => localRemoteStore(files().credentialFile, elsewhere, nodeStateFileSystem)).toThrow(
      'the remote token file must sit beside its credential file',
    );
  });
});

describe('stendar mcp remote arguments', () => {
  const parse = async (
    argv: readonly string[],
    options: { systemInstallation?: boolean; env?: NodeJS.ProcessEnv } = {},
  ) => {
    const program = new Command();
    program.exitOverride();
    const prepared: { command?: McpRemoteCommand; error?: string } = {};
    registerMcpRemoteCommands(
      program.command('mcp'),
      (command, prepare) => {
        command.action((...args: unknown[]) => {
          try {
            prepared.command = prepare(...args).command;
          } catch (cause) {
            prepared.error = cause instanceof Error ? cause.message : String(cause);
          }
        });
      },
      {
        env: options.env ?? {
          HOME: '/home/ada',
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg',
          STENDAR_LOCAL_RUNTIME_STATE_DIR: '/state',
        },
        platform: 'linux',
        stderr: new PassThrough(),
        systemInstallation: () => options.systemInstallation ?? false,
      },
    );
    await program.parseAsync(['mcp', 'remote', ...argv], { from: 'user' });
    return prepared;
  };

  it('refuses in a source checkout when the token would go to the dev folder that the installed release it runs never reads', async () => {
    const { command, error } = await parse(['add', 'grok-bot', '--output-fd', '2'], {
      env: { HOME: '/home/ada' },
    });

    expect(command).toBeUndefined();
    expect(error).toBe(
      'stendar mcp remote from a source checkout would use /home/ada/.config/stendar-dev and /home/ada/.local/state/stendar-dev, but the installed release that it sets up to run uses /home/ada/.config/stendar and /home/ada/.local/state/stendar. Run stendar mcp remote from the installed release. Nothing was changed.',
    );
  });

  it('gives a remote agent the card scope by default with card approvals off, and turns them on only with --allow-card-approvals', async () => {
    const added = await parse(['add', 'grok-bot', '--output-fd', '2']);
    const allowed = await parse([
      'add',
      'grok-bot',
      '--output-fd',
      '2',
      '--allow-card-approvals',
      '--card-cap',
      '50',
      '--card-for',
      '8h',
    ]);

    expect(added.command).toMatchObject({
      scopes: agentClientDefaultScopes,
      scopesRequested: false,
      cardApprovals: { kind: 'not-given' },
    });
    expect(allowed.command).toMatchObject({
      scopes: agentClientDefaultScopes,
      cardApprovals: {
        kind: 'given',
        request: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '50' },
          duration: { kind: 'milliseconds', milliseconds: 8 * 3_600_000 },
        },
      },
    });
  });

  it('refuses a card cap or end without --allow-card-approvals, and --allow-card-approvals without the card scope, before anything runs', async () => {
    const capAlone = await parse(['add', 'grok-bot', '--output-fd', '2', '--card-cap', '50']);
    const noScope = await parse([
      'add',
      'grok-bot',
      '--output-fd',
      '2',
      '--scope',
      'actions:read',
      '--allow-card-approvals',
    ]);

    expect(capAlone).toEqual({
      error: '--card-cap and --card-for go with --allow-card-approvals.',
    });
    expect(noScope).toEqual({
      error:
        "--allow-card-approvals needs actions:approve-on-card in the credential's scopes. Leave --scope out, or name actions:approve-on-card in it.",
    });
  });

  it("refuses --allow-card-approvals on the agent's own computer when the scopes lack the card scope, and says why remote add leaves that scope out there", async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-mcp-remote-agent-computer-'));
    try {
      const config = join(root, 'config');
      mkdirSync(config, { mode: 0o700 });
      writeFileSync(
        join(config, 'install-profile.json'),
        `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: '/home/box/stendar/state' })}\n`,
      );

      const { command, error } = await parse(
        ['add', 'grok-bot', '--output-fd', '2', '--allow-card-approvals'],
        {
          env: {
            HOME: '/home/box',
            STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
            STENDAR_LOCAL_RUNTIME_STATE_DIR: '/home/box/state',
          },
        },
      );

      expect(command).toBeUndefined();
      expect(error).toBe(
        "--allow-card-approvals needs actions:approve-on-card in the credential's scopes. On the agent's own computer, remote add leaves that scope out by default, because an agent on this computer can read the remote agent's credential and answer its approval cards itself. Leave --allow-card-approvals out, or name every scope the agent needs in --scope, actions:approve-on-card among them.",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('asks for --for-user on a system install before anything runs', async () => {
    for (const [verb, argv] of [
      ['add <name>', ['add', 'grok-bot', '--output-fd', '2']],
      ['rotate <name>', ['rotate', 'grok-bot', '--output-fd', '2']],
      ['revoke <name>', ['revoke', 'grok-bot']],
      ['list', ['list']],
    ] as const) {
      const { command, error } = await parse(argv, { systemInstallation: true });

      expect(command).toBeUndefined();
      expect(error).toBe(
        `On a system install, run sudo stendar mcp remote ${verb} --for-user <account>, naming the account stendar-mcp-http runs as, so its credential and token go to that account. Nothing was changed.`,
      );
    }
  });

  it('names the agent account and the system stendar-mcp-http on a system install', async () => {
    const { command } = await parse(
      ['add', 'grok-bot', '--output-fd', '2', '--for-user', 'grok', '--service'],
      { systemInstallation: true },
    );

    expect(command).toMatchObject({
      holder: { kind: 'named-account', request: { name: 'grok', acceptPrivileged: false } },
      launcher: '/usr/local/bin/stendar-mcp-http',
      service: 'systemd',
      serviceEnvironment: {},
    });
  });

  it('suggests an add command that keeps every flag the user gave', async () => {
    const argv = [
      'add',
      'grok-bot',
      '--for-user',
      'grok',
      '--accept-privileged-account',
      '--scope',
      'actions:read',
      'actions:approve-on-card',
      '--expires-in',
      '10d',
      '--port',
      '7342',
      '--allowed-host',
      'agent.example.com',
      '--tailscale-login',
      'ada@example.com',
      '--allow-card-approvals',
      '--card-cap',
      '25.5',
      '--card-for',
      '2d',
      '--output-fd',
      '2',
    ];
    const { command } = await parse(argv, { systemInstallation: true });
    if (command?.kind !== 'mcp-remote-add') throw new Error('add did not parse');

    const again = await parse([...addCommandWords(command, true), '--output-fd', '2'], {
      systemInstallation: true,
    });
    const same = await parse([...addCommandWords(command, false), '--output-fd', '2'], {
      systemInstallation: true,
    });

    expect(again.command).toEqual({ ...command, service: 'systemd' });
    expect(same.command).toEqual(command);
  });

  it('refuses --for-user on a per-user install', async () => {
    const { command, error } = await parse(['list', '--for-user', 'grok']);

    expect(command).toBeUndefined();
    expect(error).toBe(
      '--for-user and --accept-privileged-account need a system install. Nothing was changed.',
    );
  });

  it('checks the tunnel host and the second lock before anything runs', async () => {
    const { command } = await parse([
      'add',
      'grok-bot',
      '--output-fd',
      '2',
      '--allowed-host',
      'Agent.Example.com',
      '--tailscale-login',
      'ada@example.com',
    ]);
    const both = await parse([
      'add',
      'grok-bot',
      '--cloudflare-access',
      'team/aud',
      '--tailscale-login',
      'ada@example.com',
    ]);

    expect(command).toMatchObject({
      server: {
        allowedHosts: ['agent.example.com'],
        secondLock: { kind: 'tailscale-login', logins: ['ada@example.com'] },
      },
      serviceEnvironment: { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg' },
    });
    expect(both.error).toContain('Pick one second lock');
    expect((await parse(['add', 'grok-bot', '--allowed-host', 'a b'])).error).toContain(
      '--allowed-host a b is not a host name',
    );
    expect(
      (await parse(['add', 'grok-bot', '--output-fd', '2', '--port', '7342'])).command,
    ).toMatchObject({
      server: { port: 7342 },
    });
    for (const port of ['80', '65536', '7342x', '-1']) {
      expect((await parse(['add', 'grok-bot', '--port', port])).error).toBe(
        '--port must be a port from 1024 to 65535, such as 7342.',
      );
    }
  });

  it('gives add and rotate a 30-day token by default and the home stendar-mcp-http link', async () => {
    const added = await parse(['add', 'grok-bot', '--output-fd', '2']);
    const rotated = await parse(['rotate', 'grok-bot', '--output-fd', '2']);

    expect(added.command).toMatchObject({
      kind: 'mcp-remote-add',
      lifetimeMilliseconds: 30 * dayMilliseconds,
      launcher: '/home/ada/.local/bin/stendar-mcp-http',
      secretOutput: { kind: 'descriptor', fd: 2 },
    });
    expect(rotated.command).toMatchObject({
      kind: 'mcp-remote-rotate',
      lifetimeMilliseconds: 30 * dayMilliseconds,
    });
  });

  it('refuses an --output-fd that is not open for writing before anything runs', async () => {
    for (const verb of ['add', 'rotate']) {
      const { command, error } = await parse([verb, 'grok-bot', '--output-fd', '987']);

      expect(command).toBeUndefined();
      expect(error).toBe(
        '--output-fd 987 is not an open descriptor Stendar can write to. Nothing was changed.',
      );
    }
  });

  it('takes a token lifetime up to the 90-day credential lifetime', async () => {
    expect((await parse(['add', 'grok-bot', '--expires-in', '90d'])).command).toMatchObject({
      lifetimeMilliseconds: 90 * dayMilliseconds,
    });
    expect((await parse(['add', 'grok-bot', '--expires-in', '91d'])).error).toContain(
      '--expires-in',
    );
  });
});

describe('stendar mcp remote add --service', () => {
  it('writes a user unit that starts the server with its tunnel options and starts nothing itself', async () => {
    const added = await run(
      add({
        service: 'systemd',
        server: {
          port: undefined,
          allowedHosts: ['agent.example.com'],
          secondLock: { kind: 'cloudflare-access', target: 'team/aud' },
        },
        serviceEnvironment: { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg' },
      }),
    );

    const unit = '/home/ada/.config/systemd/user/stendar-mcp-http-grok-bot.service';
    expect(added.exitCode).toBe(0);
    expect(added.serviceFiles.get(unit)).toContain(
      `ExecStart=${launcher} --credential grok-bot --allowed-host agent.example.com --cloudflare-access team/aud`,
    );
    expect(added.serviceFiles.get(unit)).toContain(
      'Environment=STENDAR_LOCAL_RUNTIME_CONFIG_DIR=/cfg',
    );
    expect(added.result).toMatchObject({
      service: {
        path: unit,
        stop: 'systemctl --user disable --now stendar-mcp-http-grok-bot.service',
      },
    });
    expect(added.stderr).toContain(`Wrote ${unit}. Stendar starts nothing itself.`);
    expect(added.daemon.invoked.map((call) => call.operationId)).not.toContain('service.start');
  });

  it('refuses a service word with a control character before it issues anything', async () => {
    const added = await run(
      add({
        service: 'systemd',
        serviceEnvironment: { STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg\nExecStartPre=/bin/sh' },
      }),
    );

    expect(added.exitCode).toBe(2);
    expect(added.result).toEqual({
      kind: 'command-failed',
      code: 'MCP_REMOTE_SERVICE_UNWRITABLE',
    });
    expect(added.daemon.invoked).toEqual([]);
    expect(added.serviceFiles.size).toBe(0);
    expect(existsSync(files().credentialFile.path)).toBe(false);
  });

  it('refuses a second service on the port another remote serves, before it issues anything', async () => {
    const first = await run(add({ service: 'systemd' }));
    const webAgent = parseAgentCredentialName('web-agent');
    if (webAgent === undefined) throw new Error('fixture name is invalid');

    const second = await run(add({ name: webAgent, service: 'systemd' }), fakeDaemon(), {
      serviceFiles: first.serviceFiles,
    });

    expect(second.exitCode).toBe(2);
    expect(second.result).toEqual({
      kind: 'command-failed',
      code: 'MCP_REMOTE_PORT_IN_USE',
      port: 7341,
      serviceFile: '/home/ada/.config/systemd/user/stendar-mcp-http-grok-bot.service',
    });
    expect(second.daemon.invoked).toEqual([]);
    expect(second.stderr).toContain('--port 7342');
  });

  it('serves a second remote on the port --port names, and replaces its own unit on a re-add', async () => {
    const first = await run(add({ service: 'systemd' }));
    const webAgent = parseAgentCredentialName('web-agent');
    if (webAgent === undefined) throw new Error('fixture name is invalid');

    const second = await run(
      add({
        name: webAgent,
        service: 'systemd',
        server: { ...noRemoteServerOptions, port: 7342 },
      }),
      fakeDaemon(),
      { serviceFiles: first.serviceFiles },
    );
    const again = await run(add({ service: 'systemd' }), fakeDaemon(), {
      serviceFiles: second.serviceFiles,
    });

    expect(second.exitCode, second.stderr).toBe(0);
    expect(
      second.serviceFiles.get('/home/ada/.config/systemd/user/stendar-mcp-http-web-agent.service'),
    ).toContain('--credential web-agent --listen 127.0.0.1:7342');
    expect(second.result).toMatchObject({ url: 'http://127.0.0.1:7342/mcp' });
    expect(second.stderr).toContain('It listens on http://127.0.0.1:7342/mcp.');
    expect(again.exitCode, again.stderr).toBe(0);
  });

  it('reports a unit it could not write and still leaves a working token', async () => {
    const stdout = capture();
    const stderr = capture();
    const daemon = fakeDaemon();
    const exitCode = await Effect.runPromise(
      runMcpRemoteCommand(
        add({ service: 'launchd' }),
        {
          stdout: stdout.stream,
          stderr: stderr.stream,
          connection: daemon.connection,
          now: () => now,
          remoteStore: (remote) =>
            localRemoteStore(remote.credentialFile, remote.tokenFile, nodeStateFileSystem),
          writeDescriptor: () => {},
          writeServiceFile: () => {
            throw Object.assign(new Error('denied'), { code: 'EACCES' });
          },
        },
        '/Users/ada',
      ),
    );

    expect(exitCode).toBe(3);
    expect(stderr.value()).toContain(
      '/Users/ada/Library/LaunchAgents/com.stendar.mcp-http.grok-bot.plist could not be written (EACCES)',
    );
    expect(existsSync(files().tokenFile.path)).toBe(true);
  });

  it('exits 6 for the lost card answer rather than 3 for the unit it could not write, when both fail', async () => {
    const stdout = capture();
    const stderr = capture();
    const daemon = fakeDaemon({
      failAt: {
        operationId: 'authority.agent-card-approvals.set',
        failure: (operationId, identity) =>
          outcomeUnknownAt(timedOutAnswer, operationId, identity, true),
      },
    });
    const exitCode = await Effect.runPromise(
      runMcpRemoteCommand(
        add({
          service: 'launchd',
          cardApprovals: {
            kind: 'given',
            request: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
          },
        }),
        {
          stdout: stdout.stream,
          stderr: stderr.stream,
          connection: daemon.connection,
          now: () => now,
          remoteStore: (remote) =>
            localRemoteStore(remote.credentialFile, remote.tokenFile, nodeStateFileSystem),
          writeDescriptor: () => {},
          writeServiceFile: () => {
            throw Object.assign(new Error('denied'), { code: 'EACCES' });
          },
        },
        '/Users/ada',
      ),
    );

    expect(exitCode, stderr.value()).toBe(6);
    expect(stderr.value()).toContain('could not be written (EACCES)');
    expect(stderr.value()).toContain(
      'Stendar could not tell whether card approvals turned on for grok-bot.',
    );
  });

  it('names the unit that still starts the server when the remote agent is revoked', async () => {
    const added = await run(add({ service: 'systemd' }));

    const revoked = await run({ kind: 'mcp-remote-revoke', ...target() }, fakeDaemon(), {
      serviceFiles: added.serviceFiles,
    });

    expect(revoked.stderr).toContain(
      '/home/ada/.config/systemd/user/stendar-mcp-http-grok-bot.service still starts stendar-mcp-http for grok-bot.',
    );
  });
});

describe('stendar mcp remote add --for-user on a system install', () => {
  const agent = (overrides: Partial<AgentAccount> = {}): AgentAccount => ({
    uid: 4242,
    gid: 4242,
    home: configDirectory,
    groups: [],
    serviceUid: 999,
    ...overrides,
  });

  const accountsOf = (account: AgentAccount): AgentAccounts & { added: string[] } => {
    const added: string[] = [];
    return {
      added,
      lookup: (lookedUp) => Promise.resolve(lookedUp === 'grok' ? account : undefined),
      addToClientGroup: (joined) => {
        added.push(joined);
        return Promise.resolve(true);
      },
    };
  };

  const forGrok = (
    overrides: Partial<Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-add' }>> = {},
  ) =>
    add({
      holder: { kind: 'named-account', request: { name: 'grok', acceptPrivileged: false } },
      launcher: '/usr/local/bin/stendar-mcp-http',
      ...overrides,
    });

  const agentFiles = () => {
    const agentConfig = join(configDirectory, '.config', 'stendar');
    return {
      credentialFile: agentCredentialFile({ configDirectory: agentConfig, name }),
      tokenFile: agentRemoteTokenFile({ configDirectory: agentConfig, name }),
    };
  };

  it("binds the credential to the agent's account and writes both files in the agent's home", async () => {
    const accounts = accountsOf(agent());

    const added = await run(
      forGrok({
        scopes: ['actions:read'],
        scopesRequested: true,
        server: {
          port: 7342,
          allowedHosts: ['agent.example.com'],
          secondLock: { kind: 'cloudflare-access', target: 'team/aud' },
        },
      }),
      fakeDaemon(),
      { accounts },
    );

    expect(added.exitCode).toBe(0);
    expect(accounts.added).toEqual(['grok']);
    expect(existsSync(agentFiles().tokenFile.path)).toBe(true);
    expect(readFileSync(agentFiles().credentialFile.path, 'utf8')).toBe(`${secretFor(newId)}\n`);
    expect(
      added.daemon.invoked.find((call) => call.operationId === 'authority.control-change.create'),
    ).toMatchObject({ input: { proposal: { osAccount: { uid: 4242, name: 'grok' } } } });
    expect(added.stderr).toContain(
      'Start the server as grok, the account that holds its credential:',
    );
    expect(added.stderr).toContain(
      'Run sudo stendar mcp remote rotate grok-bot --for-user grok before then.',
    );
    expect(added.stderr).toContain(
      'Or write a systemd unit that runs it as grok with: sudo stendar mcp remote add grok-bot --scope actions:read --port 7342 --allowed-host agent.example.com --cloudflare-access team/aud --service --for-user grok\n',
    );
  });

  it("writes a system unit that runs the server as the agent's account, never as stendar", async () => {
    const added = await run(forGrok({ service: 'systemd' }), fakeDaemon(), {
      accounts: accountsOf(agent()),
    });

    const unit = added.serviceFiles.get(
      '/etc/systemd/system/stendar-mcp-http-grok-bot_grok.service',
    );
    expect(added.exitCode).toBe(0);
    expect(unit).toContain('User=grok\n');
    expect(unit).not.toContain('User=stendar');
    expect(unit).toContain(`Environment=HOME=${configDirectory}`);
    expect(unit).toContain('ExecStart=/usr/local/bin/stendar-mcp-http --credential grok-bot');
    expect(added.result).toMatchObject({
      service: {
        start: [
          'sudo systemctl daemon-reload',
          'sudo systemctl enable stendar-mcp-http-grok-bot_grok.service',
          'sudo systemctl restart stendar-mcp-http-grok-bot_grok.service',
        ],
      },
    });
  });

  it.each([
    ['root', { uid: 0 }, 'ACCOUNT_ROOT'],
    ['the service account', { uid: 999 }, 'ACCOUNT_SERVICE'],
    ['a sudo member', { groups: ['sudo'] }, 'ACCOUNT_PRIVILEGED'],
  ])('issues nothing for %s', async (_case, overrides, code) => {
    const added = await run(forGrok(), fakeDaemon(), { accounts: accountsOf(agent(overrides)) });

    expect(added.exitCode).toBe(2);
    expect(added.result).toMatchObject({ kind: 'command-failed', code });
    expect(added.daemon.invoked).toEqual([]);
    expect(existsSync(agentFiles().tokenFile.directory)).toBe(false);
  });

  const revokeGrok = (): McpRemoteCommand => ({
    kind: 'mcp-remote-revoke',
    name,
    holder: { kind: 'named-account', request: { name: 'grok', acceptPrivileged: false } },
  });

  const writeAgentCredential = (id: string) => {
    mkdirSync(agentFiles().credentialFile.directory, { recursive: true, mode: 0o700 });
    writeFileSync(agentFiles().credentialFile.path, `${secretFor(id)}\n`, { mode: 0o600 });
  };

  it("revokes the credential the agent's file names only when the daemon binds it to that account", async () => {
    writeAgentCredential(newId);
    const listed = activeCredential(newId);
    const bound = {
      ...listed,
      credentials: listed.credentials.map((credential) => ({
        ...credential,
        osAccount: { uid: 4242, name: 'grok' },
      })),
    };

    const revoked = await run(revokeGrok(), fakeDaemon({ credentials: () => bound }), {
      accounts: accountsOf(agent()),
    });

    expect(revoked.exitCode).toBe(0);
    expect(revoked.daemon.invoked.map((call) => call.operationId)).toEqual([
      'identity.credentials.list',
      'identity.credential.revoke',
    ]);
  });

  const boundTo = (uid: number) => {
    const listed = activeCredential(newId);
    return {
      ...listed,
      credentials: listed.credentials.map((credential) => ({
        ...credential,
        osAccount: { uid, name: 'other' },
      })),
    };
  };

  it.each([
    [
      'bound to no account',
      () => activeCredential(newId),
      'other-account',
      'the daemon binds it to another account or to none',
    ],
    [
      'bound to another account',
      () => boundTo(9999),
      'other-account',
      'the daemon binds it to another account or to none',
    ],
    [
      'the daemon does not list',
      () => activeCredential(credentialId('9')),
      'unlisted',
      'the daemon does not list it',
    ],
    [
      'while the daemon refuses to list credentials',
      () => ({ kind: 'rejected', reason: 'forbidden' }),
      'list-unavailable',
      'the daemon did not answer the credential list',
    ],
  ])(
    "revokes nothing when the agent's file names a credential %s",
    async (_label, credentials, binding, why) => {
      writeAgentCredential(newId);

      const revoked = await run(revokeGrok(), fakeDaemon({ credentials }), {
        accounts: accountsOf(agent()),
      });

      expect(revoked.exitCode).toBe(3);
      expect(revoked.result).toMatchObject({
        credential: { kind: 'not-bound', credentialId: newId, binding },
      });
      expect(revoked.daemon.invoked.map((call) => call.operationId)).toEqual([
        'identity.credentials.list',
      ]);
      expect(existsSync(agentFiles().credentialFile.path)).toBe(true);
      expect(revoked.stderr).toContain(
        `which Stendar could not confirm is bound to the account grok (${why}), so it did not revoke it.`,
      );
      expect(revoked.stderr).toContain('There was no remote token for grok-bot.');
    },
  );
});
