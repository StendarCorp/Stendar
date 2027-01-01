import { describe, expect, it } from 'vitest';
import { newAgentRemoteToken } from '@stendar/control/lifecycle';

import { scenarioDeclarationFailures } from '../src/runner.js';
import { productionScenarios } from '../src/scenarios/registry.js';
import { unparsed } from '../src/scenario-support.js';
import {
  cursorSeed,
  mcpSetupInvariants,
  mcpSetupResults,
  mcpSetupScenario,
  writtenLaunch,
  type McpSetupObservation,
} from '../src/scenarios/mcp-setup.js';

const launcher = '/tmp/scratch/mcp-setup-home/.local/bin/stendar-mcp-stdio';
const cursorFile = '/tmp/scratch/mcp-setup-home/.cursor/mcp.json';
const credentialFile = '/tmp/scratch/config/agent-credentials/cursor.credential';
const credentialId = `ncr_${'1'.repeat(32)}`;
const secret = `stendar_credential_${credentialId}_${'S'.repeat(43)}`;

const writtenCursor = (
  command: string = launcher,
  args: readonly string[] = ['--credential', 'cursor'],
) =>
  `${JSON.stringify(
    { mcpServers: { ...cursorSeed.mcpServers, stendar: { command, args } } },
    null,
    2,
  )}\n`;

const seededCursor = `${JSON.stringify(cursorSeed, null, 2)}\n`;

const setupStdout = (clientConfig: unknown, attendance = 'watched') =>
  JSON.stringify({
    kind: 'mcp-client-set-up',
    credentialId,
    credentialFile,
    scopes:
      attendance === 'watched'
        ? ['actions:approve-on-card', 'actions:propose']
        : ['actions:propose'],
    attendance,
    cardApprovals:
      attendance === 'watched'
        ? { state: 'off', approvals: { kind: 'off' }, version: 0 }
        : { state: 'not_eligible' },
    offHostRoute: 'not-checked',
    clientConfig,
    entries: [],
  });

const cardsWarning =
  "Warning: card approvals turn on for cursor. Whoever holds its credential can then approve, on an approval card in the agent's app, any trade it proposes, because no card cap applies, with no end time, until you turn card approvals off.";
const cardsResult = `Card approvals are off for cursor, so a card answer from its app decides nothing. To turn them on, run: stendar credential card-approvals ${credentialId} --on`;

const added = {
  kind: 'written',
  change: 'added',
  via: { kind: 'file', file: cursorFile, backup: `${cursorFile}.stendar-backup` },
};

const unchanged = { kind: 'written', change: 'unchanged', via: { kind: 'file', file: cursorFile } };

const presentCredentialFile = {
  kind: 'present',
  fileMode: 0o100600,
  regularFile: true,
  directoryMode: 0o40700,
  secret,
} as const;

const passing: McpSetupObservation = {
  setup: {
    status: 0,
    stdout: setupStdout(added),
    stderr: `Wrote the credential for cursor to ${credentialFile}.\n${cardsResult}\n`,
  },
  secondSetup: { status: 0, stdout: setupStdout(unchanged), stderr: '' },
  expectedCredentialFile: credentialFile,
  expectedLauncher: launcher,
  cursor: {
    file: cursorFile,
    seeded: seededCursor,
    afterSetup: writtenCursor(),
    backup: seededCursor,
    afterSecondSetup: writtenCursor(),
    afterPrintOnly: writtenCursor(),
  },
  credentialFile: presentCredentialFile,
  firstCall: {
    name: 'stendar_capabilities',
    arguments: {},
    isError: false,
    structuredContent: {
      outcome: 'succeeded',
      result: { principal: { principalId: 'prn_agent', principalKind: 'agent' } },
    },
    text: '{}',
    textBytes: 2,
  },
  statusReads: {
    unscopedStatus: {
      status: 2,
      stdout:
        'The agent credential cursor lacks the scope messaging:read. Run stendar mcp setup to write it again.\n',
      stderr: '',
    },
    scopedSetup: {
      status: 0,
      stdout: setupStdout({ kind: 'printed', reason: 'print-only' }),
      stderr: '',
    },
    relayStatus: {
      status: 0,
      stdout: JSON.stringify({ kind: 'status', relay: { state: 'disabled' }, phones: [] }),
      stderr: '',
    },
    messagingStatus: {
      status: 0,
      stdout: JSON.stringify({ kind: 'channels', channels: [] }),
      stderr: '',
    },
    relayDisable: { status: 1, stdout: '', stderr: 'error: unknown option.\n' },
  },
  printed: ['{}', 'no secret here'],
};

const failedIds = (observed: McpSetupObservation) =>
  mcpSetupResults(observed)
    .filter((result) => result.status === 'failed')
    .map((result) => result.id);

describe('mcp-setup verifier scenario', () => {
  it('runs only on an installed build on the production entry and is registered with valid declarations', () => {
    expect(mcpSetupScenario.applicability.build).toBe('installed');
    expect(productionScenarios).toContain(mcpSetupScenario);
    expect(scenarioDeclarationFailures([mcpSetupScenario])).toEqual([]);
    expect(mcpSetupScenario.invariantIds).toEqual([...mcpSetupInvariants]);
  });

  it('passes every invariant when setup writes an owner-only credential, adds the Cursor entry that reaches the daemon, and a second run changes nothing', () => {
    expect(failedIds(passing)).toEqual([]);
  });

  it('fails the file invariant when the credential file or its directory grants group or other access', () => {
    expect(
      failedIds({
        ...passing,
        credentialFile: { ...presentCredentialFile, fileMode: 0o100644 },
      }),
    ).toEqual(['mcp-setup-owner-only-credential-file']);
    expect(
      failedIds({
        ...passing,
        credentialFile: { ...presentCredentialFile, directoryMode: 0o40755 },
      }),
    ).toEqual(['mcp-setup-owner-only-credential-file']);
  });

  it('fails the file invariant when the credential file holds a remote agent token instead of an agent credential secret', () => {
    expect(
      failedIds({
        ...passing,
        credentialFile: { ...presentCredentialFile, secret: newAgentRemoteToken() },
      }),
    ).toEqual(['mcp-setup-owner-only-credential-file']);
  });

  it('fails every invariant that needs the first write when setup wrote nothing', () => {
    expect(
      failedIds({
        ...passing,
        setup: { status: 2, stdout: '', stderr: '' },
        cursor: { ...passing.cursor, afterSetup: seededCursor, backup: undefined },
        credentialFile: { kind: 'absent' },
        firstCall: undefined,
      }),
    ).toEqual([
      'mcp-setup-owner-only-credential-file',
      'mcp-setup-cursor-entry-written',
      'mcp-setup-written-entry-reaches-daemon',
      'mcp-setup-second-run-unchanged',
      'mcp-setup-watched-card-scope',
      'mcp-setup-card-approvals-default-off',
    ]);
  });

  it('fails only the card approvals invariant when setup turns card approvals on, or does not name the command that turns them on', () => {
    expect(
      failedIds({
        ...passing,
        setup: {
          ...passing.setup,
          stdout: passing.setup.stdout.replaceAll('"off"', '"on"'),
          stderr: `${cardsWarning}\n${cardsResult}\n`,
        },
      }),
    ).toEqual(['mcp-setup-card-approvals-default-off']);
    expect(
      failedIds({
        ...passing,
        setup: {
          ...passing.setup,
          stderr: passing.setup.stderr.replace(credentialId, `ncr_${'2'.repeat(32)}`),
        },
      }),
    ).toEqual(['mcp-setup-card-approvals-default-off']);
  });

  it('fails the Cursor entry invariant when the write drops another server or keeps no copy of the old file', () => {
    const dropped = `${JSON.stringify(
      { mcpServers: { stendar: { command: launcher, args: ['--credential', 'cursor'] } } },
      null,
      2,
    )}\n`;
    expect(
      failedIds({
        ...passing,
        cursor: {
          ...passing.cursor,
          afterSetup: dropped,
          afterSecondSetup: dropped,
          afterPrintOnly: dropped,
        },
      }),
    ).toEqual(['mcp-setup-cursor-entry-written']);
    expect(failedIds({ ...passing, cursor: { ...passing.cursor, backup: undefined } })).toEqual([
      'mcp-setup-cursor-entry-written',
    ]);
  });

  it('fails the second run invariant when a second setup or a --print-only setup changes the file', () => {
    const moved = writtenCursor('/elsewhere/stendar-mcp-stdio');
    expect(
      failedIds({
        ...passing,
        secondSetup: { ...passing.secondSetup, stdout: setupStdout(added) },
        cursor: { ...passing.cursor, afterSecondSetup: moved },
      }),
    ).toEqual(['mcp-setup-second-run-unchanged']);
    expect(failedIds({ ...passing, cursor: { ...passing.cursor, afterPrintOnly: moved } })).toEqual(
      ['mcp-setup-second-run-unchanged'],
    );
  });

  it('fails the card scope and card approvals invariants when setup on a same-user install reports an unattended client without the card scope', () => {
    expect(
      failedIds({
        ...passing,
        setup: { ...passing.setup, stdout: setupStdout(added, 'unattended') },
      }),
    ).toEqual(['mcp-setup-watched-card-scope', 'mcp-setup-card-approvals-default-off']);
  });

  it('fails the launch invariant when the written entry starts another path or the first call does not authenticate as the agent', () => {
    expect(
      failedIds({
        ...passing,
        expectedLauncher: '/usr/bin/stendar-mcp-stdio',
      }),
    ).toEqual(['mcp-setup-cursor-entry-written', 'mcp-setup-written-entry-reaches-daemon']);
    expect(
      failedIds({
        ...passing,
        firstCall: passing.firstCall && {
          ...passing.firstCall,
          isError: true,
          structuredContent: { outcome: 'blocked' },
        },
      }),
    ).toEqual(['mcp-setup-written-entry-reaches-daemon']);
  });

  it('reads the launch from the stendar entry of the written file and nothing from a file without one', () => {
    expect(writtenLaunch(writtenCursor('/opt/a b/stendar-mcp-stdio'))).toEqual({
      command: '/opt/a b/stendar-mcp-stdio',
      args: ['--credential', 'cursor'],
    });
    expect(writtenLaunch(seededCursor)).toBe(unparsed);
    expect(writtenLaunch('{"mcpServers": ')).toBe(unparsed);
    expect(writtenLaunch(undefined)).toBe(unparsed);
  });

  it.each([
    [
      'a credential without messaging:read reads the relay status',
      {
        unscopedStatus: {
          status: 0,
          stdout: JSON.stringify({ kind: 'status', relay: { state: 'disabled' }, phones: [] }),
          stderr: '',
        },
      },
    ],
    [
      'a credential with messaging:read cannot read the channels',
      { messagingStatus: { status: 2, stdout: 'terminal-required\n', stderr: '' } },
    ],
    [
      'an agent credential reaches relay disable',
      {
        relayDisable: {
          status: 0,
          stdout: JSON.stringify({ kind: 'disabled' }),
          stderr: '',
        },
      },
    ],
  ])('fails the status read invariant when %s', (_case, reads) => {
    expect(failedIds({ ...passing, statusReads: { ...passing.statusReads, ...reads } })).toEqual([
      'mcp-setup-agent-reads-status-only',
    ]);
  });

  it('fails the secret invariant when any output or evidence carries the credential secret', () => {
    expect(failedIds({ ...passing, printed: ['{}', `leaked ${secret}`] })).toEqual([
      'mcp-setup-no-credential-secret',
    ]);
  });
});
