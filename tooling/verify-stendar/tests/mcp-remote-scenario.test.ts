import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { scenarioDeclarationFailures } from '../src/runner.js';
import {
  mcpRemoteInvariants,
  mcpRemoteResults,
  mcpRemoteScenario,
  printedTokens,
  type McpRemoteObservation,
} from '../src/scenarios/mcp-remote.js';
import { productionScenarios } from '../src/scenarios/registry.js';

const firstToken = `stendar_mcp_${'A'.repeat(43)}`;
const secondToken = `stendar_mcp_${'B'.repeat(43)}`;

const record = (token: string) => {
  const createdAt = Date.now();
  return JSON.stringify({
    version: 1,
    sha256: createHash('sha256').update(token, 'utf8').digest('hex'),
    createdAt: new Date(createdAt).toISOString(),
    expiresAt: new Date(createdAt + 90 * 24 * 60 * 60 * 1000).toISOString(),
  });
};

const printed = (token: string, kind: string) => `${token}\n${JSON.stringify({ kind })}\n`;

const reached = {
  outcome: 'succeeded',
  result: { principal: { principalId: 'prn_agent', principalKind: 'agent' } },
};

const presentTokenFile = {
  kind: 'present',
  fileMode: 0o100600,
  regularFile: true,
  directoryMode: 0o40700,
  contents: record(firstToken),
} as const;

const unit = [
  '[Service]',
  'Environment=STENDAR_LOCAL_RUNTIME_CONFIG_DIR=/run/config',
  'ExecStart=/home/v/.local/bin/stendar-mcp-http --credential grok-bot --allowed-host agent.example.com',
  '',
].join('\n');

const doctorResult = (parts: readonly object[]) => ({
  kind: 'doctor',
  parts: [{ kind: 'daemon', cause: 'running' }, ...parts],
});

const doctorReport = (parts: readonly object[]) => JSON.stringify(doctorResult(parts));

const activeRow = {
  kind: 'remote_token',
  cause: 'remote_token_active',
  subjectLabel: `grok-bot: token until 2027-02-21, credential ncr_${'1'.repeat(32)} until 2027-02-21`,
};

const cardsOffRow = {
  kind: 'agent_card_approvals',
  cause: 'agent_card_approvals_off',
  subjectLabel: 'grok-bot: card approvals off',
};

const cardsOffLine = `Card approvals are off for grok-bot, so a card answer from its app decides nothing. To turn them on, run: stendar credential card-approvals ncr_${'1'.repeat(32)} --on\n`;

const passing: McpRemoteObservation = {
  add: {
    status: 0,
    stdout: printed(firstToken, 'mcp-remote-added'),
    stderr: `Wrote the unit. Stendar starts nothing itself.\n${cardsOffLine}`,
  },
  rotate: { status: 0, stdout: printed(secondToken, 'mcp-remote-rotated'), stderr: '' },
  revoke: {
    status: 0,
    stdout: JSON.stringify({ kind: 'mcp-remote-revoked' }),
    stderr: 'The unit still starts stendar-mcp-http for grok-bot.\n',
  },
  tokenFile: presentTokenFile,
  firstCall: reached,
  afterRotate: { oldStatus: 401, newCall: reached },
  afterRevoke: { status: 401, tokenFilePresent: false, credentialFilePresent: false },
  serverLog: 'stendar-mcp-http listening on http://127.0.0.1:40000/mcp\n',
  serviceUnit: unit,
  doctor: { status: 0, stdout: doctorReport([activeRow, cardsOffRow]), stderr: '' },
};

const failedIds = (observed: McpRemoteObservation) =>
  mcpRemoteResults(observed)
    .filter((result) => result.status === 'failed')
    .map((result) => result.id);

describe('mcp-remote verifier scenario', () => {
  it('is registered with valid declarations', () => {
    expect(productionScenarios).toContain(mcpRemoteScenario);
    expect(scenarioDeclarationFailures([mcpRemoteScenario])).toEqual([]);
  });

  it('names the failure cause when a probe could not reach the server', () => {
    const [, , rotated] = mcpRemoteResults({
      ...passing,
      afterRotate: {
        oldStatus: { error: 'TypeError: fetch failed' },
        newCall: { error: 'refused' },
      },
    });

    expect(rotated?.status).toBe('failed');
    expect(JSON.stringify(rotated)).toContain('fetch failed');
    expect(JSON.stringify(rotated)).toContain('refused');
  });

  it('passes every invariant when the token file is owner-only, holds the digest, and rotate and revoke cut the old token', () => {
    expect(failedIds(passing)).toEqual([]);
  });

  it('reads only whole token lines from the output', () => {
    expect(printedTokens(`${firstToken}\nnot ${secondToken}\n`)).toEqual([firstToken]);
  });

  it('fails the file invariant when the file grants other access, holds the token, or holds a digest of another token', () => {
    expect(
      failedIds({ ...passing, tokenFile: { ...presentTokenFile, fileMode: 0o100644 } }),
    ).toEqual(['mcp-remote-owner-only-token-file']);
    expect(
      failedIds({ ...passing, tokenFile: { ...presentTokenFile, directoryMode: 0o40755 } }),
    ).toEqual(['mcp-remote-owner-only-token-file']);
    expect(
      failedIds({ ...passing, tokenFile: { ...presentTokenFile, contents: firstToken } }),
    ).toEqual(['mcp-remote-owner-only-token-file']);
    expect(
      failedIds({ ...passing, tokenFile: { ...presentTokenFile, contents: record(secondToken) } }),
    ).toEqual(['mcp-remote-owner-only-token-file']);
    expect(
      failedIds({
        ...passing,
        add: { ...passing.add, stderr: `${passing.add.stderr}${firstToken}` },
      }),
    ).toEqual(['mcp-remote-owner-only-token-file']);
  });

  it('fails the reach invariant when the first call does not reach the daemon as the agent', () => {
    expect(failedIds({ ...passing, firstCall: { outcome: 'blocked' } })).toEqual([
      'mcp-remote-token-reaches-daemon',
    ]);
  });

  it('fails the rotate invariant when the old token still works or rotate shows the old token', () => {
    expect(
      failedIds({ ...passing, afterRotate: { ...passing.afterRotate, oldStatus: 200 } }),
    ).toEqual(['mcp-remote-rotate-replaces-token']);
    expect(
      failedIds({
        ...passing,
        rotate: { status: 0, stdout: printed(firstToken, 'mcp-remote-rotated'), stderr: '' },
      }),
    ).toEqual(['mcp-remote-rotate-replaces-token']);
  });

  it('fails the revoke invariant when the token still works, a file is left, or the server logged a token', () => {
    expect(failedIds({ ...passing, afterRevoke: { ...passing.afterRevoke, status: 200 } })).toEqual(
      ['mcp-remote-revoke-cuts-access'],
    );
    expect(
      failedIds({
        ...passing,
        afterRevoke: { ...passing.afterRevoke, credentialFilePresent: true },
      }),
    ).toEqual(['mcp-remote-revoke-cuts-access']);
    expect(
      failedIds({ ...passing, serverLog: `${passing.serverLog}Authorization ${secondToken}` }),
    ).toEqual(['mcp-remote-revoke-cuts-access']);
  });

  it('fails the service invariant when the unit starts another command, holds a secret, or revoke names no unit', () => {
    expect(failedIds({ ...passing, serviceUnit: undefined })).toEqual([
      'mcp-remote-service-unit-starts-server',
    ]);
    expect(failedIds({ ...passing, serviceUnit: unit.replace('grok-bot', 'other-bot') })).toEqual([
      'mcp-remote-service-unit-starts-server',
    ]);
    expect(failedIds({ ...passing, serviceUnit: `${unit}Environment=T=${firstToken}\n` })).toEqual([
      'mcp-remote-service-unit-starts-server',
    ]);
    expect(failedIds({ ...passing, revoke: { status: 0, stdout: '{}', stderr: '' } })).toEqual([
      'mcp-remote-service-unit-starts-server',
    ]);
  });

  it('fails the doctor invariant unless doctor lists the token as active with its credential', () => {
    expect(
      failedIds({
        ...passing,
        doctor: { status: 0, stdout: doctorReport([cardsOffRow]), stderr: '' },
      }),
    ).toEqual(['mcp-remote-doctor-lists-token']);
    expect(
      failedIds({
        ...passing,
        doctor: {
          status: 0,
          stdout: doctorReport([
            {
              ...activeRow,
              subjectLabel: 'grok-bot: token until 2027-02-21, credential not checked',
            },
            cardsOffRow,
          ]),
          stderr: '',
        },
      }),
    ).toEqual(['mcp-remote-doctor-lists-token']);
    expect(
      failedIds({
        ...passing,
        doctor: {
          status: 5,
          stdout: JSON.stringify({
            requestId: 'req',
            result: doctorResult([activeRow, cardsOffRow]),
          }),
          stderr: '',
        },
      }),
    ).toEqual([]);
  });

  it('fails only the card approvals invariant when add leaves card approvals on or doctor shows them on', () => {
    expect(
      failedIds({
        ...passing,
        add: { ...passing.add, stderr: 'Wrote the unit. Stendar starts nothing itself.\n' },
      }),
    ).toEqual(['mcp-remote-card-approvals-default-off']);
    expect(
      failedIds({
        ...passing,
        doctor: {
          status: 0,
          stdout: doctorReport([
            activeRow,
            {
              ...cardsOffRow,
              cause: 'agent_card_approvals_on',
              subjectLabel: 'grok-bot: card approvals on, no agent cap, no end time',
            },
          ]),
          stderr: '',
        },
      }),
    ).toEqual(['mcp-remote-card-approvals-default-off']);
  });

  it('fails every invariant after add when add wrote nothing and nothing later ran', () => {
    expect(
      failedIds({
        ...passing,
        add: { status: 2, stdout: '', stderr: '' },
        rotate: undefined,
        revoke: undefined,
        tokenFile: { kind: 'absent' },
        firstCall: undefined,
        afterRotate: { oldStatus: undefined, newCall: undefined },
        afterRevoke: { status: undefined, tokenFilePresent: false, credentialFilePresent: false },
        serviceUnit: undefined,
        doctor: undefined,
      }),
    ).toEqual([...mcpRemoteInvariants]);
  });
});
