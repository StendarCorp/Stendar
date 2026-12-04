import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE } from '@stendar/control/authority/control-changes';
import {
  executeCuratedCommand,
  type CuratedCommand,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { registerEmergencyCommands } from '../src/integration/curated-emergency.js';
import { registerStandingAuthorizationsCommands } from '../src/integration/curated-standing-authorizations.js';
import type { CuratedBinder } from '../src/integration/curated-support.js';
import { matching } from '../../../tests/matchers.js';

const requestId = `ccr_${'c'.repeat(32)}`;
const revisionDigest = 'c'.repeat(64);

const grantDocument = {
  subject: { principalKind: 'agent', principalId: 'agent-7' },
  workspaceId: 'ws-main',
  effectType: 'exchange',
  accounts: { kind: 'list', values: ['acct-1'] },
  instruments: { kind: 'any' },
  sides: { kind: 'any' },
  executionPostures: { kind: 'any' },
  executionBindings: { kind: 'any' },
  perActionNotional: { kind: 'bounded', amount: '250' },
  rollingNotional: { kind: 'bounded', amount: '1000', windowMilliseconds: 86_400_000 },
  rollingCount: { kind: 'bounded', count: 5, windowMilliseconds: 86_400_000 },
  expiry: { kind: 'at', expiresAt: '2026-12-31T00:00:00.000Z' },
  composition: { kind: 'standalone_only' },
  uncertainty: { kind: 'none' },
};

const documentFile = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-same-terms-'));
  const path = join(directory, 'grant.json');
  writeFileSync(path, JSON.stringify(grantDocument));
  return path;
};

const capture = () => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        value += String(chunk);
        done();
      },
    }),
    value: () => value,
  };
};

const connection = (invoke: CuratedConnection['invoke']): CuratedConnection => ({
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('a create-and-accept command never uses the fresh challenge path');
  },
  decisionSignature: () => 'decision-signature',
  lastRequestId: () => undefined,
  sessionProof: (methodId, _payload, proofRequestId) => ({
    runtimeInstanceId: 'runtime-1',
    sessionId: 'session-1',
    use: { kind: 'method', methodId },
    payloadDigest: 'a'.repeat(64),
    requestId: proofRequestId,
    clientTimestamp: '2026-10-12T12:00:30.000Z',
    signature: 'proof-signature',
  }),
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
});

const createdRequest = (sameTerms: unknown) => ({
  kind: 'accepted',
  sameTerms,
  request: {
    id: requestId,
    state: 'pending',
    recordVersion: 1,
    revisionDigest,
    decisionEpoch: 1,
    assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
  },
});

const decisionBegun = {
  kind: 'begun',
  challengeId: 'challenge-1',
  challenge: 'Y2hhbGxlbmdl',
  prompt: {
    kind: 'decision-prompt',
    requestVersion: 1,
    revisionDigest,
    route: { assignmentVersion: 1 },
  },
};

const staleAcceptance = {
  kind: 'action_stale',
  request: { id: requestId, state: 'pending', recordVersion: 1, revisionDigest },
};

const world = (sameTerms: unknown, withdrawal: unknown) => {
  const operations: string[] = [];
  const invoke = vi.fn(async (operationId: string) => {
    operations.push(operationId);
    if (operationId === 'authority.control-change.create') return createdRequest(sameTerms);
    if (operationId === 'authority.control-change.withdraw') return withdrawal;
    if (operationId === 'authority.decision.begin') return decisionBegun;
    if (operationId === 'authority.decision.accept') return staleAcceptance;
    throw new Error(`unexpected operation ${operationId}`);
  });
  return { operations, client: connection(invoke) };
};

type RegisterCommands = (program: Command, bind: CuratedBinder<CuratedCommand>) => void;

const run = async (
  register: RegisterCommands,
  argv: readonly string[],
  client: CuratedConnection,
) => {
  const stdout = capture();
  const stderr = capture();
  const value: CuratedRuntime = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    connect: () => client,
    writeDescriptor: () => undefined,
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number } = {};
  register(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.exitCode = await executeCuratedCommand(prepared.command, value);
    });
  });
  await program.parseAsync([...argv], { from: 'user' });
  return { stdout: stdout.value(), stderr: stderr.value(), ...outcome };
};

type RefusedGrantKind = {
  [Kind in keyof typeof CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE]: (typeof CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE)[Kind] extends true
    ? Kind
    : never;
}[keyof typeof CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE];

interface CreateAndAcceptCommand {
  readonly register: RegisterCommands;
  readonly argv: () => readonly string[];
  readonly activeGrantId: string;
  readonly noun: string;
}

const createAndAcceptCommands: Readonly<Record<RefusedGrantKind, CreateAndAcceptCommand>> = {
  create_standing_authorization: {
    register: registerStandingAuthorizationsCommands,
    argv: () => ['standing-authorizations', 'request', '--file', documentFile()],
    activeGrantId: `sta_${'b'.repeat(32)}`,
    noun: 'standing authorization',
  },
  grant_emergency_authority: {
    register: registerEmergencyCommands,
    argv: () => ['emergency', 'authority', '--capability', 'stop', '--scope', 'global'],
    activeGrantId: `emg_${'d'.repeat(32)}`,
    noun: 'emergency grant',
  },
};

const withdrawn = {
  kind: 'requester_withdrawn',
  request: { id: requestId, state: 'requester_withdrawn', recordVersion: 2, revisionDigest },
};

describe.each(Object.entries(createAndAcceptCommands))(
  'a create-and-accept command for %s',
  (_kind, command) => {
    it('withdraws the request it created, names the active grant, and never begins a decision when a grant with the same terms is active', async () => {
      const refusing = world(
        { active: [command.activeGrantId], pending: [], refusesWhileActive: true },
        withdrawn,
      );

      const result = await run(command.register, command.argv(), refusing.client);

      expect(result.exitCode).toBe(2);
      expect(refusing.operations).toEqual([
        'authority.control-change.create',
        'authority.control-change.withdraw',
      ]);
      expect(JSON.parse(result.stdout)).toEqual(
        matching.objectContaining({
          result: {
            kind: 'requests-decide-declined',
            requestId,
            sameTermsActive: [command.activeGrantId],
          },
        }),
      );
      expect(result.stderr).toContain(
        `An active ${command.noun} already has these terms: "${command.activeGrantId}".`,
      );
      expect(result.stderr).toContain('Stendar withdrew the request it created.');
    });

    it('tells the human to reject the request it created when the withdrawal does not take', async () => {
      const refusing = world(
        { active: [command.activeGrantId], pending: [], refusesWhileActive: true },
        { kind: 'forbidden' },
      );

      const result = await run(command.register, command.argv(), refusing.client);

      expect(result.exitCode).toBe(2);
      expect(refusing.operations).toEqual([
        'authority.control-change.create',
        'authority.control-change.withdraw',
      ]);
      expect(result.stderr).toContain(
        `Reject the request Stendar created with: stendar requests decide ${requestId} --reject`,
      );
    });
  },
);
