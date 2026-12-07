import { describe, expect, it } from 'vitest';
import { newAgentRemoteToken } from '@stendar/control/lifecycle';

import { scenarioDeclarationFailures } from '../src/runner.js';
import { productionScenarios } from '../src/scenarios/registry.js';
import {
  mcpSetupInvariants,
  mcpSetupResults,
  mcpSetupScenario,
  printedLinuxLaunch,
  type McpSetupObservation,
} from '../src/scenarios/mcp-setup.js';

const launcher = '/tmp/release-home/.local/bin/stendar-mcp-stdio';
const credentialFile = '/tmp/scratch/config/agent-credentials/claude-code.credential';
const secret = `stendar_credential_ncr_${'1'.repeat(32)}_${'S'.repeat(43)}`;

const setupStdout = (command: string, attendance = 'watched') =>
  JSON.stringify({
    kind: 'mcp-client-set-up',
    credentialFile,
    scopes:
      attendance === 'watched'
        ? ['actions:approve-on-card', 'actions:propose']
        : ['actions:propose'],
    attendance,
    cardApprovals:
      attendance === 'watched'
        ? {
            state: 'on',
            approvals: { kind: 'on', cap: { kind: 'none' }, endsAt: null },
            version: 1,
          }
        : { state: 'not_eligible' },
    offHostRoute: 'not-checked',
    entries: [{ form: 'linux', format: 'command', text: command }],
  });

const cardsWarning =
  "Warning: card approvals turn on for claude-code. Whoever holds its credential can then approve, on an approval card in the agent's app, any trade it proposes, because no card cap applies, with no end time, until you turn card approvals off. Stendar records that answer as your approval.";
const cardsResult = 'Card approvals for claude-code: card approvals on, no agent cap, no end time.';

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
    stdout: setupStdout(
      `claude mcp add --scope user stendar -- ${launcher} --credential claude-code`,
    ),
    stderr: `${cardsWarning}\nWrote the credential for claude-code to ${credentialFile}.\n${cardsResult}\n`,
  },
  expectedCredentialFile: credentialFile,
  expectedLauncher: launcher,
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
        'The agent credential claude-code lacks the scope messaging:read. Run stendar mcp setup to write it again.\n',
      stderr: '',
    },
    scopedSetup: { status: 0, stdout: '{}', stderr: '' },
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

  it('passes every invariant when setup writes an owner-only file and the printed Linux command reaches the daemon as the agent', () => {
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

  it('fails the file, launch and card scope invariants when setup wrote no file and printed nothing', () => {
    expect(
      failedIds({
        ...passing,
        setup: { status: 2, stdout: '', stderr: '' },
        credentialFile: { kind: 'absent' },
        firstCall: undefined,
      }),
    ).toEqual([
      'mcp-setup-owner-only-credential-file',
      'mcp-setup-printed-command-reaches-daemon',
      'mcp-setup-watched-card-scope',
      'mcp-setup-card-approvals-on-after-warning',
    ]);
  });

  it('fails only the card approvals invariant when the warning prints after the setting turns on, or the setting stays off', () => {
    expect(
      failedIds({
        ...passing,
        setup: {
          ...passing.setup,
          stderr: `${cardsResult}\n${cardsWarning}\n`,
        },
      }),
    ).toEqual(['mcp-setup-card-approvals-on-after-warning']);
    expect(
      failedIds({
        ...passing,
        setup: {
          ...passing.setup,
          stdout: passing.setup.stdout.replace('"state":"on"', '"state":"off"'),
        },
      }),
    ).toEqual(['mcp-setup-card-approvals-on-after-warning']);
  });

  it('fails the card scope and card approvals invariants when setup on a same-user install reports an unattended client without the card scope', () => {
    expect(
      failedIds({
        ...passing,
        setup: {
          ...passing.setup,
          stdout: setupStdout(
            `claude mcp add --scope user stendar -- ${launcher} --credential claude-code`,
            'unattended',
          ),
        },
      }),
    ).toEqual(['mcp-setup-watched-card-scope', 'mcp-setup-card-approvals-on-after-warning']);
  });

  it('fails the launch invariant when the printed command starts another path or the first call does not authenticate as the agent', () => {
    expect(
      failedIds({
        ...passing,
        setup: {
          ...passing.setup,
          stdout: setupStdout(
            'claude mcp add --scope user stendar -- /usr/bin/stendar-mcp-stdio --credential claude-code',
          ),
        },
      }),
    ).toEqual(['mcp-setup-printed-command-reaches-daemon']);
    expect(
      failedIds({
        ...passing,
        firstCall: passing.firstCall && {
          ...passing.firstCall,
          isError: true,
          structuredContent: { outcome: 'blocked' },
        },
      }),
    ).toEqual(['mcp-setup-printed-command-reaches-daemon']);
  });

  it('reads the printed Linux command as shell words when the launcher path needs quoting', () => {
    const quotedHome = "/home/ada's work/$literal/.local/bin/stendar-mcp-stdio";
    expect(
      printedLinuxLaunch(
        setupStdout(
          `claude mcp add --scope user stendar -- '/home/ada'\\''s work/$literal/.local/bin/stendar-mcp-stdio' --credential claude-code`,
        ),
      ),
    ).toEqual({ command: quotedHome, args: ['--credential', 'claude-code'] });
    expect(
      printedLinuxLaunch(
        setupStdout(
          'claude mcp add --scope user stendar -- "/opt/a b/stendar-mcp-stdio" --credential\\ name claude-code',
        ),
      ),
    ).toEqual({
      command: '/opt/a b/stendar-mcp-stdio',
      args: ['--credential name', 'claude-code'],
    });
    expect(
      failedIds({
        ...passing,
        expectedLauncher: quotedHome,
        setup: {
          ...passing.setup,
          stdout: setupStdout(
            `claude mcp add --scope user stendar -- '/home/ada'\\''s work/$literal/.local/bin/stendar-mcp-stdio' --credential claude-code`,
          ),
        },
      }),
    ).toEqual([]);
  });

  it.each([
    [
      'an unterminated quote',
      "claude mcp add --scope user stendar -- '/opt/stendar-mcp-stdio --credential claude-code",
    ],
    [
      'an unquoted expansion',
      'claude mcp add --scope user stendar -- $HOME/stendar-mcp-stdio --credential claude-code',
    ],
    [
      'a command separator',
      'claude mcp add --scope user stendar -- /opt/stendar-mcp-stdio; --credential claude-code',
    ],
  ])('reads no launch from a printed command with %s', (_case, command) => {
    expect(printedLinuxLaunch(setupStdout(command))).toBeUndefined();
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
