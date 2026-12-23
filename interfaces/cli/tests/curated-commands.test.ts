import { closeSync, existsSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { DescribeResultSchema } from '@stendar/client-protocol';
import { Command } from 'commander';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { onceTheCommandReads } from './passphrase-terminal-harness.js';
import { descriptorSharesAny } from '@stendar/control/resources/caller-descriptors';
import {
  executeCuratedCommand,
  registerAuditCommands,
  registerCuratedCommands,
  withRecoverySecretCleanup,
  type CuratedCommand,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import {
  commandResultLine,
  output,
  record,
  unavailableDiscoveryResult,
} from '../src/integration/curated-support.js';
import type { NotPromise } from '../src/integration/execute.js';
import { failureEnvelope } from './failure-envelope.js';
import { runtimeRefusals } from './runtime-refusals.js';
import {
  checkWith,
  credentialReceiptCheck,
  decideCreatedRequest,
  failingAt,
  type NextStep,
  lostRequest,
  repeatedByDesign,
  outcomeUnknownCases,
  told,
} from './outcome-unknown.js';
import { markerGate, type MarkerGate } from '../src/integration/login-passphrase.js';
import { matching } from '../../../tests/matchers.js';
import { CONTROL_CHANGE_SAME_TERMS_OPERATION } from '@stendar/control/authority/control-changes';
import { controlChangeRequestContracts } from '@stendar/control/authority/operations';
import { identityRecoveryCodesReplaceContract } from '@stendar/control/identity/operations';
import {
  requestedByAgent,
  requestedByAgentRows,
  requestedByHuman,
  promptedBy,
  requestedByAgentRow,
  secretHeading,
  secretWrittenHeading,
} from './request-requester-fixture.js';

const requestIds = {
  first: `ccr_${'1'.repeat(32)}`,
  second: `ccr_${'2'.repeat(32)}`,
  third: `ccr_${'3'.repeat(32)}`,
  pending: `ccr_${'4'.repeat(32)}`,
  assigned: `ccr_${'5'.repeat(32)}`,
} as const;

const capture = (observe?: (written: string) => void) => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        value += String(chunk);
        observe?.(value);
        done();
      },
    }),
    value: () => value,
  };
};

const runtime = (connection: CuratedConnection) => {
  const stdout = capture();
  const stderr = capture();
  const descriptors = new Map<number, string>();
  const value: CuratedRuntime = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    connect: () => connection,
    writeDescriptor: (fd, text) => {
      descriptors.set(fd, `${descriptors.get(fd) ?? ''}${text}`);
    },
  };
  return { value, stdout, stderr, descriptors };
};

const pinnedRecoveryCodeSet = `rcs_${'c'.repeat(32)}`;

const acceptPrompt = 'Accept this request? Type yes to continue: ';

class RawCapableTerminal extends PassThrough {
  isRaw = false;

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    return this;
  }
}

const acceptingRuntime = (connection: CuratedConnection) => {
  const stdin = new RawCapableTerminal();
  let answered = false;
  const stdout = capture();
  const stderr = capture((written) => {
    if (answered || !written.endsWith(acceptPrompt)) return;
    answered = true;
    onceTheCommandReads(stdin, () => {
      stdin.write('yes\n');
    });
  });
  const descriptors = new Map<number, string>();
  const value: CuratedRuntime & {
    readonly input: {
      readonly stdin: RawCapableTerminal;
      readonly stdinIsTTY: true;
      readonly readFileDescriptor: () => Buffer;
      readonly env: NodeJS.ProcessEnv;
      readonly markerGate: MarkerGate;
    };
  } = {
    stdout: stdout.stream,
    stderr: Object.assign(stderr.stream, { isTTY: true }),
    connect: () => connection,
    writeDescriptor: (fd, text) => {
      descriptors.set(fd, `${descriptors.get(fd) ?? ''}${text}`);
    },
    input: {
      stdin,
      stdinIsTTY: true,
      readFileDescriptor: () => Buffer.alloc(0),
      env: {},
      markerGate: markerGate(),
    },
  };
  return { value, stdout, stderr, descriptors };
};

const previewing =
  (sameTerms: unknown, invoke: CuratedConnection['invoke']): CuratedConnection['invoke'] =>
  (...call) =>
    call[0] === CONTROL_CHANGE_SAME_TERMS_OPERATION
      ? Promise.resolve({ kind: 'previewed', sameTerms })
      : invoke(...call);

const connection = (
  invoke: CuratedConnection['invoke'],
  overrides: Partial<CuratedConnection> = {},
): CuratedConnection => ({
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke: previewing(null, invoke),
  beginFreshChallenge: async () => ({
    kind: 'challenge',
    challengeId: 'fresh-challenge',
    challenge: 'Y2hhbGxlbmdl',
  }),
  decisionSignature: () => 'decision-signature',
  lastRequestId: () => undefined,
  sessionProof: () => ({
    runtimeInstanceId: 'runtime-1',
    sessionId: 'session-1',
    use: { kind: 'method', methodId: 'identity.challenge.begin' },
    payloadDigest: 'a'.repeat(64),
    requestId: 'proof-request',
    clientTimestamp: '2026-09-26T00:00:00.000Z',
    signature: 'proof-signature',
  }),
  session: {
    humanId: 'human-1',
    sessionId: 'session-1',
    runtimeInstanceId: 'runtime-1',
  },
  ...overrides,
});

const assignedIssuanceInvoke = (
  invoked: string[],
  reveal: () => Promise<unknown>,
  outcome: 'accepted' | 'rejected' = 'accepted',
  answers: { readonly begin?: unknown; readonly decision?: unknown } = {},
) =>
  vi.fn(async (operationId: string) => {
    invoked.push(operationId);
    const digest = 'e'.repeat(64);
    if (operationId === 'authority.control-change.read') {
      return {
        kind: 'visible',
        request: {
          id: requestIds.assigned,
          recordVersion: 3,
          revisionDigest: digest,
          decisionEpoch: 1,
          requester: requestedByAgent,
          proposal: {
            kind: 'issue_credential',
            principalKind: 'agent',
            displayName: 'worker',
            scopes: ['audit:read'],
            expiresAt: '2026-12-16T14:00:00.000Z',
          },
          assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
        },
        prompt: null,
        sameTerms: null,
      };
    }
    if (operationId === 'authority.decision.begin') {
      if ('begin' in answers) return answers.begin;
      return {
        kind: 'begun',
        challengeId: 'challenge-assigned',
        challenge: 'Y2hhbGxlbmdl',
        materialVersions: { recordVersion: 3, assignmentVersion: 1 },
        prompt: { requestVersion: 3, revisionDigest: digest, route: { assignmentVersion: 1 } },
      };
    }
    if (
      operationId === 'authority.decision.accept' ||
      operationId === 'authority.decision.decline'
    ) {
      if ('decision' in answers) return answers.decision;
      return {
        kind: 'decided',
        outcome,
        credentialId: outcome === 'accepted' ? 'cred_assigned' : null,
      };
    }
    if (operationId === 'authority.issuance-secret.reveal') return reveal();
    return { kind: 'unknown' };
  });

const answeringSecondRead = (invoked: string[], read: unknown) => {
  const assigned = assignedIssuanceInvoke(invoked, async () => ({ kind: 'unknown' }));
  return vi.fn(async (operationId: string) => {
    if (operationId === 'authority.control-change.read' && invoked.includes(operationId)) {
      invoked.push(operationId);
      return read;
    }
    return assigned(operationId);
  });
};

const parseCurated = async (argv: readonly string[], env: NodeJS.ProcessEnv = {}) => {
  const connected = vi.fn();
  const output = capture();
  const errors = capture();
  let exitCode = 0;
  const program = new Command();
  program.exitOverride();
  registerCuratedCommands(program, {
    stdin: process.stdin,
    stdout: output.stream,
    stderr: errors.stream,
    env,
    platform: 'linux',
    stdinIsTTY: false,
    readFileDescriptor: () => Buffer.alloc(0),
    setExitCode: (code) => {
      exitCode = code;
    },
    exitCode: () => exitCode,
    ceremony: async () => {
      connected();
      throw new Error('must not connect');
    },
  });
  await program.parseAsync([...argv], { from: 'user' });
  return { exitCode, stdout: output.value(), stderr: errors.value(), connected };
};

describe('a command writes a value, never a promise, to stdout', () => {
  it('refuses a promise at compile time where a writer takes the value', () => {
    type Refused<T> = [T] extends [never] ? true : false;
    const refused: [
      Refused<NotPromise<Promise<number>>>,
      Refused<Parameters<typeof output<Promise<number>>>[1]>,
      Refused<Parameters<typeof commandResultLine<Promise<number>>>[0]['result']>,
      Refused<NotPromise<number>>,
    ] = [true, true, true, false];
    expect(refused).toEqual([true, true, true, false]);
  });
});

describe('curated command presentation', () => {
  it('registers the curated command tree without copied contract metadata', () => {
    const program = new Command();
    const result = runtime(connection(async () => ({ kind: 'unused' })));
    registerCuratedCommands(program, {
      stdin: process.stdin,
      stdout: result.stdout.stream,
      stderr: result.stderr.stream,
      env: {},
      platform: 'linux',
      stdinIsTTY: false,
      readFileDescriptor: () => Buffer.alloc(0),
      setExitCode: () => undefined,
      exitCode: () => 0,
    });

    expect(program.commands.map((entry) => entry.name())).toEqual([
      'credential',
      'requests',
      'routes',
      'recovery-codes',
      'recover',
      'audit',
      'owner',
      'doctor',
      'support-bundle',
      'daemon',
      'diagnostics',
      'actions',
      'restart-hold',
      'proposals',
      'emergency',
      'approval-settings',
      'messaging',
      'relay',
      'standing-authorizations',
      'policy',
      'books',
      'exchange',
      'capability-controls',
      'valuation',
      'connections',
      'mcp',
    ]);
    expect(
      program.commands
        .find((entry) => entry.name() === 'proposals')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['list', 'decide', 'review', 'retry-routing']);
    expect(
      program.commands
        .find((entry) => entry.name() === 'emergency')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['list', 'stop', 'resume', 'authority', 'revoke-authority', 'self-stop']);
    expect(
      program.commands
        .find((entry) => entry.name() === 'approval-settings')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['show', 'set', 'card-cap']);
    expect(
      program.commands
        .find((entry) => entry.name() === 'standing-authorizations')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['list', 'request', 'revoke']);
    expect(
      program.commands
        .find((entry) => entry.name() === 'policy')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['show', 'request']);
    expect(
      program.commands
        .find((entry) => entry.name() === 'books')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['orders', 'fills', 'acquisitions', 'fees', 'observations', 'balances']);
    expect(
      program.commands
        .find((entry) => entry.name() === 'exchange')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['plan', 'propose']);
    expect(
      program.commands
        .find((entry) => entry.name() === 'capability-controls')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['show', 'enable-live', 'request', 'narrow', 'disable']);
    const valuation = program.commands.find((entry) => entry.name() === 'valuation');
    expect(valuation?.commands.map((entry) => entry.name())).toEqual(['show', 'parity']);
    expect(
      valuation?.commands
        .find((entry) => entry.name() === 'parity')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['off', 'request-on']);
    expect(
      program.commands
        .find((entry) => entry.name() === 'credential')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['issue', 'list', 'revoke', 'card-approvals']);
    const routes = program.commands.find((entry) => entry.name() === 'routes');
    expect(routes?.commands.map((entry) => entry.name())).toEqual(['list', 'set', 'history']);
    expect(
      routes?.commands
        .find((entry) => entry.name() === 'set')
        ?.commands.map((entry) => entry.name()),
    ).toEqual(['global']);
  });

  it('credential issue reveals the secret only on stderr and emits a secret-free receipt', async () => {
    const secret = 'stendar_secret_fixture';
    const invoked: string[] = [];
    const client = connection(async (operationId) => {
      invoked.push(operationId);
      if (operationId === 'authority.control-change.create') {
        return {
          kind: 'accepted',
          sameTerms: null,
          request: {
            id: requestIds.first,
            recordVersion: 1,
            revisionDigest: 'a'.repeat(64),
            decisionEpoch: 1,
            requester: requestedByAgent,
            assignment: {
              version: 1,
              assignedHumanId: 'human-1',
              humanAuthorityEpoch: 2,
            },
          },
        };
      }
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-1',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion: 1, assignmentVersion: 1 },
          prompt: {
            kind: 'decision-prompt',
            requestVersion: 1,
            revisionDigest: 'a'.repeat(64),
            route: { assignmentVersion: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId: 'cred_1' };
      }
      return { kind: 'revealed', credentialId: 'cred_1', secret };
    });
    const result = runtime(client);

    const code = await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'agent',
        name: 'worker',
        scopes: ['account:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'terminal' },
      },
      result.value,
    );

    expect(code).toBe(0);
    expect(invoked).toEqual([
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
      'authority.issuance-secret.reveal',
    ]);
    expect(result.stderr.value()).toContain(secret);
    expect(result.stdout.value()).not.toContain(secret);
    expect(JSON.parse(result.stdout.value())).toMatchObject({
      kind: 'credential-issued',
      credentialId: 'cred_1',
    });
  });

  it('credential issue names each active credential with the same terms the preview reports and says it issues another', async () => {
    const activeCredential = `ncr_${'3'.repeat(32)}`;
    const issuing: CuratedConnection['invoke'] = async (operationId) => {
      if (operationId === 'authority.control-change.create') {
        return {
          kind: 'accepted',
          sameTerms: null,
          request: {
            id: requestIds.first,
            recordVersion: 1,
            revisionDigest: 'a'.repeat(64),
            decisionEpoch: 1,
            requester: requestedByAgent,
            assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
          },
        };
      }
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-1',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion: 1, assignmentVersion: 1 },
          prompt: {
            kind: 'decision-prompt',
            requestVersion: 1,
            revisionDigest: 'a'.repeat(64),
            route: { assignmentVersion: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId: 'cred_1' };
      }
      return { kind: 'revealed', credentialId: 'cred_1', secret: 'stendar_secret_fixture' };
    };
    const sameTerms = {
      active: [activeCredential],
      pending: [requestIds.pending],
      refusesWhileActive: false,
    };
    const result = runtime(connection(issuing, { invoke: previewing(sameTerms, issuing) }));

    const code = await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'agent',
        name: 'worker',
        scopes: ['account:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'terminal' },
      },
      result.value,
    );

    expect(code).toBe(0);
    expect(result.stderr.value()).toContain(
      `Already active with the same terms: credential "${activeCredential}"`,
    );
    expect(result.stderr.value()).toContain(
      `Also pending with the same terms: request "${requestIds.pending}"`,
    );
    expect(result.stderr.value()).toContain(
      'Accepting issues another credential with these terms.',
    );
  });

  it('credential issue prints a flagged-field rejection with its stable code and field path, names the field on stderr, and exits 2', async () => {
    const name = 'MarketDataSyncAgent2';
    const rejection = {
      kind: 'rejected',
      reason: 'invalid-request',
      fieldIssues: [
        {
          revision: 'field-issue.v1',
          kind: 'field-issue',
          path: ['proposal', 'displayName'],
          code: 'SECRET_MATERIAL_SHAPED',
          message: 'value looks like a credential, key, or recovery code',
        },
      ],
    };
    const invoked: string[] = [];
    const result = runtime(
      connection(async (operationId) => {
        invoked.push(operationId);
        return rejection;
      }),
    );

    const code = await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'agent',
        name,
        scopes: ['account:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'terminal' },
      },
      result.value,
    );

    expect(code).toBe(2);
    expect(invoked).toEqual(['authority.control-change.create']);
    expect(JSON.parse(result.stdout.value())).toEqual(failureEnvelope(rejection));
    expect(result.stderr.value()).toBe(
      'proposal.displayName: value looks like a credential, key, or recovery code\n',
    );
    expect(`${result.stdout.value()}${result.stderr.value()}`).not.toContain(name);
  });

  it('credential issue reports a rejection whose field issues do not parse as a malformed response', async () => {
    const result = runtime(
      connection(async () => ({
        kind: 'rejected',
        reason: 'invalid-request',
        fieldIssues: [{ path: 'proposal.displayName', code: 'SECRET_MATERIAL_SHAPED' }],
      })),
    );

    const code = await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'agent',
        name: 'MarketDataSyncAgent2',
        scopes: ['account:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'terminal' },
      },
      result.value,
    );

    expect(code).toBe(3);
    expect(JSON.parse(result.stdout.value())).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
    expect(result.stderr.value()).toBe('malformed runtime response\n');
  });

  it('credential issue writes the secret to the requested descriptor and no other channel', async () => {
    const secret = 'stendar_secret_descriptor';
    const client = connection(async (operationId) => {
      if (operationId === 'authority.control-change.create') {
        return {
          kind: 'accepted',
          sameTerms: null,
          request: {
            id: requestIds.second,
            recordVersion: 1,
            revisionDigest: 'b'.repeat(64),
            decisionEpoch: 1,
            requester: requestedByAgent,
            assignment: {
              version: 1,
              assignedHumanId: 'human-1',
              humanAuthorityEpoch: 1,
            },
          },
        };
      }
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-2',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion: 1, assignmentVersion: 1 },
          prompt: {
            requestVersion: 1,
            revisionDigest: 'b'.repeat(64),
            route: { assignmentVersion: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId: 'cred_2' };
      }
      return { kind: 'revealed', credentialId: 'cred_2', secret };
    });
    const result = runtime(client);

    await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'automation',
        name: 'nightly',
        scopes: ['audit:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'descriptor', fd: 7 },
      },
      result.value,
    );

    expect(result.descriptors.get(7)).toBe(`${secret}\n`);
    expect(result.stdout.value()).not.toContain(secret);
    expect(result.stderr.value()).not.toContain(secret);
  });

  const issuedThroughDescriptor = (reveal: unknown) =>
    connection(async (operationId) => {
      if (operationId === 'authority.control-change.create') {
        return {
          kind: 'accepted',
          sameTerms: null,
          request: {
            id: requestIds.second,
            recordVersion: 1,
            revisionDigest: 'b'.repeat(64),
            decisionEpoch: 1,
            requester: requestedByAgent,
            assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-2',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion: 1, assignmentVersion: 1 },
          prompt: {
            requestVersion: 1,
            revisionDigest: 'b'.repeat(64),
            route: { assignmentVersion: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId: 'cred_2' };
      }
      return reveal;
    });

  const issueThroughDescriptor = {
    kind: 'credential-issue',
    principalKind: 'automation',
    name: 'nightly',
    scopes: ['audit:read'],
    expiresIn: undefined,
    secretOutput: { kind: 'descriptor', fd: 7 },
  } as const;

  it('credential issue shows no secret and tells the human to revoke when the reveal answer names another credential', async () => {
    const secret = 'stendar_secret_other_credential';
    const result = runtime(
      issuedThroughDescriptor({ kind: 'revealed', credentialId: 'cred_other', secret }),
    );

    const code = await executeCuratedCommand(issueThroughDescriptor, result.value);

    expect(code).toBe(3);
    expect(result.descriptors.size).toBe(0);
    expect(JSON.parse(result.stdout.value())).toEqual({
      requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
      result: { kind: 'credential-reveal-failed', credentialId: 'cred_2' },
    });
    expect(result.stderr.value()).toBe(
      'The credential secret could not be shown. Revoke the credential with: stendar credential revoke cred_2\n',
    );
    expect(result.stdout.value()).not.toContain(secret);
  });

  it('credential issue prints no secret heading when the descriptor write fails', async () => {
    const secret = 'stendar_secret_unwritten';
    const result = runtime(
      issuedThroughDescriptor({ kind: 'revealed', credentialId: 'cred_2', secret }),
    );

    const code = await executeCuratedCommand(issueThroughDescriptor, {
      ...result.value,
      writeDescriptor: () => {
        throw new Error('EBADF');
      },
    });

    expect(code).toBe(3);
    expect(JSON.parse(result.stdout.value())).toEqual({
      requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
      result: { kind: 'credential-reveal-failed', credentialId: 'cred_2' },
    });
    expect(result.stderr.value()).toBe(
      'The credential secret could not be shown. Revoke the credential with: stendar credential revoke cred_2\n',
    );
  });

  it('credential issue reports pending with the exact route command when unassigned', async () => {
    const result = runtime(
      connection(async () => ({
        kind: 'accepted',
        sameTerms: null,
        request: { id: 'ccr_pending', state: 'pending', assignment: null },
      })),
    );

    await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'agent',
        name: 'worker',
        scopes: ['account:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'terminal' },
      },
      result.value,
    );

    expect(result.stderr.value()).toContain('stendar routes set global --primary self');
    expect(JSON.parse(result.stdout.value())).toEqual({
      kind: 'credential-issue-pending',
      requestId: 'ccr_pending',
    });
  });

  it('requests decide signs the server-bound challenge and exact material versions', async () => {
    const decisionSignature = vi.fn(() => 'signed');
    const invoke = vi.fn(async (operationId: string) => {
      if (operationId === 'authority.control-change.read') {
        return {
          kind: 'visible',
          request: {
            id: requestIds.third,
            recordVersion: 9,
            revisionDigest: 'c'.repeat(64),
            decisionEpoch: 1,
            requester: requestedByAgent,
            assignment: {
              version: 1,
              assignedHumanId: 'human-1',
              humanAuthorityEpoch: 1,
            },
            proposal: {
              kind: 'change_credential_scopes',
              credentialId: 'cred_assigned',
              scopes: ['audit:read'],
              expectedCredentialVersion: 1,
            },
          },
          prompt: null,
          sameTerms: null,
        };
      }
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-3',
          challenge: 'Y2hhbGxlbmdl',
          prompt: {
            revisionDigest: 'c'.repeat(64),
            requestVersion: 9,
            route: { assignmentVersion: 1 },
          },
        };
      }
      return { kind: 'decided', outcome: 'accepted', credentialId: null };
    });
    const result = acceptingRuntime(connection(invoke, { decisionSignature }));

    await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.third,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(decisionSignature).toHaveBeenCalledWith({
      challengeId: 'challenge-3',
      challenge: 'Y2hhbGxlbmdl',
      operation: 'authority.control-change.decide',
      materialVersions: matching.objectContaining({
        recordVersion: 9,
        assignmentVersion: 1,
        decisionEpoch: 1,
        authorityEpoch: 1,
      }),
    });
    expect(invoke).toHaveBeenLastCalledWith(
      'authority.decision.accept',
      matching.objectContaining({ signature: 'signed' }),
    );
  });

  const beginAnswers = [
    { kind: 'challenge_limit' },
    { kind: 'material_changed', request: { id: requestIds.third, recordVersion: 10 } },
    { kind: 'begun', challengeId: 'challenge-1' },
    { kind: 'decided', outcome: 'accepted', credentialId: null },
  ] as const;
  const beginExitCode = (answer: (typeof beginAnswers)[number]): number => {
    if (answer.kind === 'begun') return 3;
    const table = controlChangeRequestContracts.begin.resultOutcomes;
    const declared: Readonly<Record<string, string>> =
      table.kind === 'by-result-kind' ? table.outcomes : {};
    return declared[answer.kind] === 'succeeded' ? 0 : 2;
  };

  it.each(
    (['accepted', 'rejected'] as const).flatMap((outcome) =>
      beginAnswers.map((answer) => [outcome, answer.kind, answer] as const),
    ),
  )(
    'requests decide %s reports a begin answered %s with the exit the begin contract declares and decides nothing',
    async (outcome, kind, answer) => {
      const decisionSignature = vi.fn(() => 'signed');
      const invoke = vi.fn(async (operationId: string) => {
        if (operationId === 'authority.control-change.read') {
          return {
            kind: 'visible',
            request: {
              id: requestIds.third,
              recordVersion: 9,
              revisionDigest: 'c'.repeat(64),
              decisionEpoch: 1,
              requester: requestedByAgent,
              assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 1 },
              proposal: {
                kind: 'change_credential_scopes',
                credentialId: 'cred_assigned',
                scopes: ['audit:read'],
                expectedCredentialVersion: 1,
              },
            },
            prompt: null,
            sameTerms: null,
          };
        }
        if (operationId === 'authority.decision.begin') return answer;
        return { kind: 'decided', outcome, credentialId: null };
      });
      const result = acceptingRuntime(connection(invoke, { decisionSignature }));

      const exitCode = await executeCuratedCommand(
        {
          kind: 'requests-decide',
          requestId: requestIds.third,
          outcome,
          secretOutput: { kind: 'terminal' },
          confirmedNoLimit: new Set(),
        },
        result.value,
      );

      expect(exitCode).toBe(beginExitCode(answer));
      expect(JSON.parse(result.stdout.value())).toEqual({
        requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
        result:
          kind === 'begun'
            ? { kind: 'command-failed', code: 'MALFORMED_RESPONSE' }
            : { ...answer, kind },
      });
      expect(decisionSignature).not.toHaveBeenCalled();
      expect(invoke).toHaveBeenLastCalledWith('authority.decision.begin', matching.anything());
    },
  );

  it('requests decide assigns a declined-route pending issuance after routes set and reveals the parked secret once', async () => {
    const secret = 'stendar_secret_pending_complete';
    const digest = 'd'.repeat(64);
    let assignment: {
      readonly version: number;
      readonly assignedHumanId: string;
      readonly humanAuthorityEpoch: number;
    } | null = null;
    let recordVersion = 1;
    const invoked: string[] = [];
    const invoke = vi.fn(async (operationId: string) => {
      invoked.push(operationId);
      if (operationId === 'authority.control-change.create') {
        return {
          kind: 'accepted',
          sameTerms: null,
          request: {
            id: requestIds.pending,
            recordVersion,
            revisionDigest: digest,
            decisionEpoch: 1,
            requester: requestedByAgent,
            state: 'pending',
            proposal: {
              kind: 'issue_credential',
              principalKind: 'agent',
              displayName: 'worker',
              scopes: ['account:read'],
              expiresAt: '2026-12-16T14:00:00.000Z',
            },
            assignment,
          },
        };
      }
      if (operationId === 'authority.routes.list') {
        return { kind: 'listed', routes: [] };
      }
      if (operationId === 'authority.routes.replace') {
        return { kind: 'replaced', selectorKey: 'global', revision: 1 };
      }
      if (operationId === 'authority.control-change.read') {
        return {
          kind: 'visible',
          request: {
            id: requestIds.pending,
            recordVersion,
            revisionDigest: digest,
            decisionEpoch: 1,
            requester: requestedByAgent,
            state: 'pending',
            proposal: {
              kind: 'issue_credential',
              principalKind: 'agent',
              displayName: 'worker',
              scopes: ['account:read'],
              expiresAt: '2026-12-16T14:00:00.000Z',
            },
            assignment,
          },
          prompt: null,
          sameTerms: null,
        };
      }
      if (operationId === 'authority.routing.retry') {
        assignment = {
          version: 1,
          assignedHumanId: 'human-1',
          humanAuthorityEpoch: 1,
        };
        recordVersion = 2;
        return {
          kind: 'assigned',
          request: {
            id: requestIds.pending,
            recordVersion,
            revisionDigest: digest,
            decisionEpoch: 1,
            requester: requestedByAgent,
            proposal: {
              kind: 'issue_credential',
              principalKind: 'agent',
              displayName: 'worker',
              scopes: ['account:read'],
              expiresAt: '2026-12-16T14:00:00.000Z',
            },
            assignment,
          },
        };
      }
      if (operationId === 'authority.decision.begin') {
        if (assignment === null) return { kind: 'unknown' };
        return {
          kind: 'begun',
          challengeId: 'challenge-pending',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion, assignmentVersion: assignment.version },
          prompt: {
            requestVersion: recordVersion,
            revisionDigest: digest,
            route: { assignmentVersion: assignment.version },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId: 'cred_pending' };
      }
      if (operationId === 'authority.issuance-secret.reveal') {
        return { kind: 'revealed', credentialId: 'cred_pending', secret };
      }
      return { kind: 'unknown' };
    });
    const client = connection(invoke);

    const pending = runtime(client);
    await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'agent',
        name: 'worker',
        scopes: ['account:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'terminal' },
      },
      pending.value,
    );
    expect(JSON.parse(pending.stdout.value())).toEqual({
      kind: 'credential-issue-pending',
      requestId: requestIds.pending,
    });

    const routed = runtime(client);
    expect(await executeCuratedCommand({ kind: 'routes-set-global-self' }, routed.value)).toBe(0);

    const decided = acceptingRuntime(client);
    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.pending,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      decided.value,
    );

    expect(code).toBe(0);
    expect(invoked).toEqual([
      'authority.control-change.create',
      'authority.routes.list',
      'authority.routes.replace',
      'authority.control-change.read',
      'authority.routing.retry',
      'authority.control-change.read',
      'authority.decision.begin',
      'authority.decision.accept',
      'authority.issuance-secret.reveal',
    ]);
    expect(invoke).toHaveBeenCalledWith('authority.routing.retry', {
      requestId: requestIds.pending,
      expectedRecordVersion: 1,
      expectedRevisionDigest: digest,
    });
    expect(invoke).toHaveBeenCalledWith('authority.issuance-secret.reveal', {
      credentialId: 'cred_pending',
    });
    expect(decided.stderr.value()).toBe(
      [
        'Proposed credential',
        'Principal: agent',
        'Name: "worker"',
        'Scope: "account:read"',
        'Expiry: ends Wednesday, December 16, 2026 at 2:00:00 PM UTC (2026-12-16T14:00:00.000Z)',
        '',
        ...requestedByAgentRows,
        '',
        `${acceptPrompt}yes`,
        secretHeading('cred_pending'),
        secret,
        '',
      ].join('\n'),
    );
    expect(decided.stdout.value()).not.toContain(secret);
    expect(JSON.parse(decided.stdout.value())).toEqual({
      kind: 'decided',
      outcome: 'accepted',
      credentialId: 'cred_pending',
    });
  });

  it('requests decide --accept of an assigned issuance reveals the parked secret once and keeps JSON secret-free', async () => {
    const secret = 'stendar_secret_decide_reveal';
    const digest = 'e'.repeat(64);
    const invoked: string[] = [];
    const invoke = vi.fn(async (operationId: string) => {
      invoked.push(operationId);
      if (operationId === 'authority.control-change.read') {
        return {
          kind: 'visible',
          request: {
            id: requestIds.assigned,
            recordVersion: 3,
            revisionDigest: digest,
            decisionEpoch: 1,
            requester: requestedByAgent,
            proposal: {
              kind: 'issue_credential',
              principalKind: 'agent',
              displayName: 'worker',
              scopes: ['audit:read'],
              expiresAt: '2026-12-16T14:00:00.000Z',
            },
            assignment: {
              version: 1,
              assignedHumanId: 'human-1',
              humanAuthorityEpoch: 2,
            },
          },
          prompt: null,
          sameTerms: null,
        };
      }
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-assigned',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion: 3, assignmentVersion: 1 },
          prompt: {
            requestVersion: 3,
            revisionDigest: digest,
            route: { assignmentVersion: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId: 'cred_assigned' };
      }
      if (operationId === 'authority.issuance-secret.reveal') {
        return { kind: 'revealed', credentialId: 'cred_assigned', secret };
      }
      return { kind: 'unknown' };
    });
    const result = acceptingRuntime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(0);
    expect(invoked).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
      'authority.decision.begin',
      'authority.decision.accept',
      'authority.issuance-secret.reveal',
    ]);
    expect(invoke).toHaveBeenCalledWith('authority.issuance-secret.reveal', {
      credentialId: 'cred_assigned',
    });
    expect(result.stderr.value()).toBe(
      [
        'Proposed credential',
        'Principal: agent',
        'Name: "worker"',
        'Scope: "audit:read"',
        'Expiry: ends Wednesday, December 16, 2026 at 2:00:00 PM UTC (2026-12-16T14:00:00.000Z)',
        '',
        ...requestedByAgentRows,
        '',
        `${acceptPrompt}yes`,
        secretHeading('cred_assigned'),
        secret,
        '',
      ].join('\n'),
    );
    expect(result.stdout.value()).not.toContain(secret);
    expect(JSON.parse(result.stdout.value())).toEqual({
      kind: 'decided',
      outcome: 'accepted',
      credentialId: 'cred_assigned',
    });
  });

  const assignedIssuanceRead = (requester: unknown) => ({
    kind: 'visible',
    request: {
      id: requestIds.assigned,
      recordVersion: 3,
      revisionDigest: 'e'.repeat(64),
      decisionEpoch: 1,
      requester,
      proposal: {
        kind: 'issue_credential',
        principalKind: 'agent',
        displayName: 'worker',
        scopes: ['audit:read'],
        expiresAt: '2026-12-16T14:00:00.000Z',
      },
      assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
    },
    prompt: null,
    sameTerms: null,
  });

  const assignedIssuanceAccepting = (
    requester: unknown,
    invoked: string[],
    credentialId = 'cred_assigned',
  ) =>
    vi.fn(async (operationId: string) => {
      invoked.push(operationId);
      if (operationId === 'authority.control-change.read') return assignedIssuanceRead(requester);
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-assigned',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion: 3, assignmentVersion: 1 },
          prompt: {
            requestVersion: 3,
            revisionDigest: 'e'.repeat(64),
            route: { assignmentVersion: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId };
      }
      if (operationId === 'authority.issuance-secret.reveal') {
        return { kind: 'revealed', credentialId, secret: 'stendar_secret_named' };
      }
      return { kind: 'unknown' };
    });

  const agentIdRow = `Requester ID: ${requestedByAgent.principalId}`;
  const humanRequesterId = 'hum_9d2b7e4a1c6f30855e7a2b9c4d1f6e03';

  it.each([
    [
      'an agent with no registered name by its kind and ID',
      { ...requestedByAgent, displayName: undefined },
      ['Requested by: agent', agentIdRow],
    ],
    [
      'a human requester as a human',
      { ...requestedByHuman(humanRequesterId), displayName: 'Pat Doe' },
      ['Requested by: human "Pat Doe"', `Requester ID: ${humanRequesterId}`],
    ],
    [
      'a long name shortened on its row with the ID kept whole on the next',
      { ...requestedByAgent, displayName: `${'a'.repeat(100)}${'z'.repeat(100)}` },
      [`Requested by: agent "${'a'.repeat(26)}"..."${'z'.repeat(26)}"`, agentIdRow],
    ],
  ])('requests decide --accept names %s before asking', async (_case, requester, rows) => {
    const invoked: string[] = [];
    const result = acceptingRuntime(connection(assignedIssuanceAccepting(requester, invoked)));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(0);
    for (const row of rows) expect(row.length).toBeLessThanOrEqual(80);
    expect(result.stderr.value()).toBe(
      [
        'Proposed credential',
        'Principal: agent',
        'Name: "worker"',
        'Scope: "audit:read"',
        'Expiry: ends Wednesday, December 16, 2026 at 2:00:00 PM UTC (2026-12-16T14:00:00.000Z)',
        '',
        ...rows,
        '',
        `${acceptPrompt}yes`,
        secretHeading('cred_assigned'),
        'stendar_secret_named',
        '',
      ].join('\n'),
    );
  });

  it.each([
    ['is missing', undefined],
    ['has an unknown kind', { ...requestedByAgent, principalKind: 'robot' }],
    ['is a device', { ...requestedByAgent, principalKind: 'device' }],
    ['is a daemon', { ...requestedByAgent, principalKind: 'daemon' }],
    ['has a name of only spaces', { ...requestedByAgent, displayName: '   ' }],
    ['has no ID', { ...requestedByAgent, principalId: '' }],
    ['has a blank name', { ...requestedByAgent, displayName: '' }],
  ])(
    'requests decide --accept reports a malformed answer and decides nothing when the requester %s',
    async (_case, requester) => {
      const invoked: string[] = [];
      const result = acceptingRuntime(connection(assignedIssuanceAccepting(requester, invoked)));

      const code = await executeCuratedCommand(
        {
          kind: 'requests-decide',
          requestId: requestIds.assigned,
          outcome: 'accepted',
          secretOutput: { kind: 'terminal' },
          confirmedNoLimit: new Set(),
        },
        result.value,
      );

      expect(code).toBe(3);
      expect(JSON.parse(result.stdout.value())).toEqual(
        failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
      );
      expect(invoked).not.toContain('authority.decision.begin');
      expect(invoked).not.toContain('authority.decision.accept');
      expect(result.stderr.value()).not.toContain(acceptPrompt);
      expect(result.stderr.value()).not.toContain('stendar_secret_named');
    },
  );

  const promptedIssuanceAccepting = (
    read: { readonly prompt: unknown; readonly requestId?: string },
    invoked: string[],
  ) => {
    const accepting = assignedIssuanceAccepting(requestedByAgent, invoked);
    return vi.fn(async (operationId: string) => {
      if (operationId !== 'authority.control-change.read') return accepting(operationId);
      invoked.push(operationId);
      const visible = assignedIssuanceRead(requestedByAgent);
      return {
        ...visible,
        request: { ...visible.request, id: read.requestId ?? requestIds.assigned },
        prompt: read.prompt,
      };
    });
  };

  const decideAssignedAccept: Extract<CuratedCommand, { readonly kind: 'requests-decide' }> = {
    kind: 'requests-decide',
    requestId: requestIds.assigned,
    outcome: 'accepted',
    secretOutput: { kind: 'terminal' },
    confirmedNoLimit: new Set(),
  };

  it('requests decide --accept shows the requester when the decision prompt names the same requester and request', async () => {
    const invoked: string[] = [];
    const result = acceptingRuntime(
      connection(promptedIssuanceAccepting({ prompt: promptedBy(requestIds.assigned) }, invoked)),
    );

    const code = await executeCuratedCommand(decideAssignedAccept, result.value);

    expect(code).toBe(0);
    expect(result.stderr.value()).toContain(`${requestedByAgentRow}\n\n${acceptPrompt}yes\n`);
    expect(invoked).toContain('authority.decision.accept');
  });

  it.each([
    [
      'names another agent as the requester',
      { prompt: { requestId: requestIds.assigned, actor: { kind: 'agent', id: 'nhp_0000' } } },
    ],
    [
      'names the requester ID under another kind',
      {
        prompt: {
          requestId: requestIds.assigned,
          actor: { kind: 'automation', id: requestedByAgent.principalId },
        },
      },
    ],
    ['is for another request', { prompt: promptedBy(requestIds.pending) }],
    ['names no requester', { prompt: { requestId: requestIds.assigned } }],
    ['is not an object', { prompt: 'decision-prompt' }],
    [
      'is shown with a request whose ID is not the one asked for',
      { prompt: null, requestId: requestIds.pending },
    ],
  ])(
    'requests decide --accept reports a malformed answer and decides nothing when the decision prompt %s',
    async (_case, read) => {
      const invoked: string[] = [];
      const result = acceptingRuntime(connection(promptedIssuanceAccepting(read, invoked)));

      const code = await executeCuratedCommand(decideAssignedAccept, result.value);

      expect(code).toBe(3);
      expect(JSON.parse(result.stdout.value())).toEqual(
        failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
      );
      expect(invoked).toEqual(['authority.control-change.read', 'authority.control-change.read']);
      expect(result.stderr.value()).not.toContain('Requested by:');
      expect(result.stderr.value()).not.toContain(acceptPrompt);
    },
  );

  it('requests decide --accept shows no secret and tells the human to revoke when the reveal answer names another credential', async () => {
    const invoked: string[] = [];
    const accepting = assignedIssuanceAccepting(requestedByAgent, invoked);
    const result = acceptingRuntime(
      connection(async (operationId: string) =>
        operationId === 'authority.issuance-secret.reveal'
          ? { kind: 'revealed', credentialId: 'cred_other', secret: 'stendar_secret_named' }
          : accepting(operationId),
      ),
    );

    const code = await executeCuratedCommand(
      { ...decideAssignedAccept, secretOutput: { kind: 'descriptor', fd: 7 } },
      result.value,
    );

    expect(code).toBe(3);
    expect(result.descriptors.size).toBe(0);
    expect(JSON.parse(result.stdout.value())).toEqual({
      requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
      result: { kind: 'credential-reveal-failed', credentialId: 'cred_assigned' },
    });
    expect(result.stderr.value()).toContain(
      `${acceptPrompt}yes\nThe credential secret could not be shown. Revoke the credential with: stendar credential revoke cred_assigned\n`,
    );
    expect(result.stderr.value()).not.toContain('stendar_secret_named');
    expect(result.stdout.value()).not.toContain('stendar_secret_named');
  });

  it('requests decide --accept --output-fd labels the secret on stderr and writes only the secret to the descriptor', async () => {
    const invoked: string[] = [];
    const result = acceptingRuntime(
      connection(assignedIssuanceAccepting(requestedByAgent, invoked)),
    );

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'descriptor', fd: 7 },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(0);
    expect(result.descriptors.get(7)).toBe('stendar_secret_named\n');
    expect(result.stderr.value()).toContain(
      `${acceptPrompt}yes\n${secretWrittenHeading('cred_assigned', 7)}\n`,
    );
    expect(result.stderr.value()).not.toContain('stendar_secret_named');
    expect(result.stdout.value()).not.toContain('stendar_secret_named');
  });

  it('requests decide --accept escapes terminal control characters in the credential ID of the secret heading', async () => {
    const invoked: string[] = [];
    const result = acceptingRuntime(
      connection(assignedIssuanceAccepting(requestedByAgent, invoked, 'cred_\u001b[2J')),
    );

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'descriptor', fd: 7 },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(0);
    expect(result.descriptors.get(7)).toBe('stendar_secret_named\n');
    expect(result.stderr.value()).not.toContain('\u001b');
    expect(result.stderr.value()).toContain(
      `${acceptPrompt}yes\n${secretWrittenHeading('cred_\\u001b[2J', 7)}\n`,
    );
  });

  it('credential issue refuses before creating the request when the secret has no terminal or output descriptor', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unknown' }));
    const result = runtime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'agent',
        name: 'worker',
        scopes: ['audit:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'unavailable' },
      },
      result.value,
    );

    expect(code).toBe(2);
    expect(invoke).not.toHaveBeenCalled();
    expect(result.stderr.value()).toContain('--output-fd');
  });

  it('requests decide --accept of an unassigned issuance refuses before the routing retry when the secret has no terminal or output descriptor', async () => {
    const invoked: string[] = [];
    const invoke = vi.fn(async (operationId: string) => {
      invoked.push(operationId);
      return {
        kind: 'visible',
        request: {
          id: requestIds.pending,
          recordVersion: 1,
          revisionDigest: 'd'.repeat(64),
          decisionEpoch: 1,
          requester: requestedByAgent,
          proposal: { kind: 'issue_credential', principalKind: 'agent', scopes: ['audit:read'] },
          assignment: null,
        },
        prompt: null,
        sameTerms: null,
      };
    });
    const result = runtime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.pending,
        outcome: 'accepted',
        secretOutput: { kind: 'unavailable' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(2);
    expect(invoked).toEqual(['authority.control-change.read']);
    expect(result.stderr.value()).toContain('--output-fd');
  });

  it('requests decide --accept of an issuance decides nothing when its proposal changes on the second read', async () => {
    const invoked: string[] = [];
    const issuance = assignedIssuanceInvoke(invoked, async () => ({ kind: 'unknown' }));
    let reads = 0;
    const invoke = vi.fn(async (operationId: string) => {
      const answer = await issuance(operationId);
      if (operationId !== 'authority.control-change.read') return answer;
      reads += 1;
      if (reads === 1) return answer;
      const request = record(record(answer)?.request);
      return {
        ...record(answer),
        request: {
          ...request,
          proposal: { ...record(request?.proposal), scopes: ['audit:read', 'exchange:trade'] },
        },
      };
    });
    const result = runtime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(2);
    expect(result.stderr.value()).toContain(
      'The request changed after it was shown. Run the command again.',
    );
    expect(invoked).toEqual(['authority.control-change.read', 'authority.control-change.read']);
  });

  it('requests decide --reject of an issuance decides without a terminal or output descriptor', async () => {
    const invoked: string[] = [];
    const invoke = assignedIssuanceInvoke(invoked, async () => ({ kind: 'unknown' }), 'rejected');
    const result = runtime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'rejected',
        secretOutput: { kind: 'unavailable' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(0);
    expect(invoked).toContain('authority.decision.decline');
    expect(invoked).not.toContain('authority.decision.accept');
    expect(invoked).not.toContain('authority.issuance-secret.reveal');
  });

  it('requests decide --accept reports a malformed response and reveals nothing when the decided acceptance names no credential', async () => {
    const invoked: string[] = [];
    const invoke = assignedIssuanceInvoke(invoked, async () => ({ kind: 'unknown' }), 'accepted', {
      decision: { kind: 'decided', outcome: 'accepted', credentialId: null },
    });
    const result = acceptingRuntime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(3);
    expect(invoked).toContain('authority.decision.accept');
    expect(invoked).not.toContain('authority.issuance-secret.reveal');
  });

  it.each([
    ['a visible read without its request', { kind: 'visible', prompt: null, sameTerms: null }],
    ['a read without a kind', { request: { id: 'ccr_x' } }],
    ['a read with a kind the read contract does not declare', { kind: 'withdrawn' }],
    [
      'an unknown read with a field the read output does not allow',
      { kind: 'unknown', id: 'ccr_x' },
    ],
    [
      'an invocation rejection missing its required fields',
      { kind: 'invocation-rejected', code: 'INPUT_INVALID' },
    ],
  ])('requests decide reports a malformed response and decides nothing on %s', async (_, read) => {
    const invoked: string[] = [];
    const invoke = vi.fn(async (operationId: string) => {
      invoked.push(operationId);
      if (operationId === 'authority.control-change.read') return read;
      return { kind: 'unknown' };
    });
    const result = runtime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'rejected',
        secretOutput: { kind: 'unavailable' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(3);
    expect(invoked).toEqual(['authority.control-change.read']);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
  });

  it.each<readonly [string, unknown]>([
    ['a read the read contract calls refused', { kind: 'unknown' }],
    ...runtimeRefusals('authority.control-change.read'),
  ])(
    'requests decide prints %s at the first read, exits 2 and decides nothing',
    async (_, read) => {
      const invoked: string[] = [];
      const invoke = vi.fn(async (operationId: string) => {
        invoked.push(operationId);
        if (operationId === 'authority.control-change.read') return read;
        return { kind: 'unknown' };
      });
      const result = runtime(connection(invoke));

      const code = await executeCuratedCommand(
        {
          kind: 'requests-decide',
          requestId: requestIds.assigned,
          outcome: 'rejected',
          secretOutput: { kind: 'unavailable' },
          confirmedNoLimit: new Set(),
        },
        result.value,
      );

      expect(code).toBe(2);
      expect(invoked).toEqual(['authority.control-change.read']);
      expect(JSON.parse(result.stdout.value())).toEqual(failureEnvelope(read));
    },
  );

  it.each<readonly [string, unknown]>([
    ['a read the read contract calls refused', { kind: 'unknown' }],
    ...runtimeRefusals('authority.control-change.read'),
  ])(
    'requests decide prints %s at the second read, exits 2 and decides nothing',
    async (_, read) => {
      const invoked: string[] = [];
      const invoke = answeringSecondRead(invoked, read);
      const result = runtime(connection(invoke));

      const code = await executeCuratedCommand(
        {
          kind: 'requests-decide',
          requestId: requestIds.assigned,
          outcome: 'rejected',
          secretOutput: { kind: 'unavailable' },
          confirmedNoLimit: new Set(),
        },
        result.value,
      );

      expect(code).toBe(2);
      expect(invoked).toEqual(['authority.control-change.read', 'authority.control-change.read']);
      expect(JSON.parse(result.stdout.value())).toEqual(failureEnvelope(read));
    },
  );

  it.each([
    ['a visible read without its request', { kind: 'visible', prompt: null, sameTerms: null }],
    ['a read without a kind', { request: { id: 'ccr_x' } }],
    ['a read with a kind the read contract does not declare', { kind: 'withdrawn' }],
    [
      'an unknown read with a field the read output does not allow',
      { kind: 'unknown', id: 'ccr_x' },
    ],
    [
      'an invocation rejection missing its required fields',
      { kind: 'invocation-rejected', code: 'INPUT_INVALID' },
    ],
  ])(
    'requests decide reports a malformed response and decides nothing on %s at the second read',
    async (_, read) => {
      const invoked: string[] = [];
      const invoke = answeringSecondRead(invoked, read);
      const result = runtime(connection(invoke));

      const code = await executeCuratedCommand(
        {
          kind: 'requests-decide',
          requestId: requestIds.assigned,
          outcome: 'rejected',
          secretOutput: { kind: 'unavailable' },
          confirmedNoLimit: new Set(),
        },
        result.value,
      );

      expect(code).toBe(3);
      expect(invoked).toEqual(['authority.control-change.read', 'authority.control-change.read']);
      expect(JSON.parse(result.stdout.value())).toEqual(
        failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
      );
    },
  );

  it('requests decide --accept reveals nothing and exits 2 when begin answers decided, which the begin contract calls refused', async () => {
    const invoked: string[] = [];
    const answer = { kind: 'decided', outcome: 'accepted', credentialId: 'cred_assigned' };
    const invoke = assignedIssuanceInvoke(invoked, async () => ({ kind: 'unknown' }), 'accepted', {
      begin: answer,
    });
    const result = acceptingRuntime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(2);
    expect(invoked).not.toContain('authority.decision.accept');
    expect(invoked).not.toContain('authority.issuance-secret.reveal');
    expect(JSON.parse(result.stdout.value())).toEqual(failureEnvelope(answer));
  });

  it.each(['already_revealed', 'expired', 'unknown'])(
    'requests decide --accept prints the credential ID and its revoke command when the reveal returns %s',
    async (kind) => {
      const invoke = assignedIssuanceInvoke([], async () => ({ kind }));
      const result = acceptingRuntime(connection(invoke));

      const code = await executeCuratedCommand(
        {
          kind: 'requests-decide',
          requestId: requestIds.assigned,
          outcome: 'accepted',
          secretOutput: { kind: 'terminal' },
          confirmedNoLimit: new Set(),
        },
        result.value,
      );

      expect(code).toBe(3);
      expect(JSON.parse(result.stdout.value())).toEqual(
        failureEnvelope({ kind: 'credential-reveal-failed', credentialId: 'cred_assigned' }),
      );
      expect(result.stderr.value()).toContain('stendar credential revoke cred_assigned');
    },
  );

  it('credential issue prints the credential ID and its revoke command when the reveal returns expired', async () => {
    const invoke = vi.fn(async (operationId: string) => {
      if (operationId === 'authority.control-change.create') {
        return {
          kind: 'accepted',
          sameTerms: null,
          request: {
            id: requestIds.first,
            recordVersion: 1,
            revisionDigest: 'a'.repeat(64),
            decisionEpoch: 1,
            requester: requestedByAgent,
            assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
          },
        };
      }
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-1',
          challenge: 'Y2hhbGxlbmdl',
          prompt: {
            requestVersion: 1,
            revisionDigest: 'a'.repeat(64),
            route: { assignmentVersion: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId: 'cred_1' };
      }
      return { kind: 'expired' };
    });
    const result = runtime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'credential-issue',
        principalKind: 'agent',
        name: 'worker',
        scopes: ['audit:read'],
        expiresIn: undefined,
        secretOutput: { kind: 'terminal' },
      },
      result.value,
    );

    expect(code).toBe(3);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({ kind: 'credential-reveal-failed', credentialId: 'cred_1' }),
    );
    expect(result.stderr.value()).toContain('stendar credential revoke cred_1');
  });

  it('requests decide --accept prints the credential ID and its revoke command when the reveal request fails', async () => {
    const invoke = assignedIssuanceInvoke([], async () => {
      throw new Error('socket closed');
    });
    const result = acceptingRuntime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(3);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({ kind: 'credential-reveal-failed', credentialId: 'cred_assigned' }),
    );
    expect(result.stderr.value()).toContain('stendar credential revoke cred_assigned');
  });

  it('requests decide --accept prints the credential ID and its revoke command when the output descriptor cannot be written', async () => {
    const secret = 'stendar_secret_unwritable_descriptor';
    const invoke = assignedIssuanceInvoke([], async () => ({
      kind: 'revealed',
      credentialId: 'cred_assigned',
      secret,
    }));
    const result = acceptingRuntime(connection(invoke));
    const unwritable: CuratedRuntime = {
      ...result.value,
      writeDescriptor: () => {
        throw Object.assign(new Error('bad file descriptor'), { code: 'EBADF' });
      },
    };

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'descriptor', fd: 9 },
        confirmedNoLimit: new Set(),
      },
      unwritable,
    );

    expect(code).toBe(3);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({ kind: 'credential-reveal-failed', credentialId: 'cred_assigned' }),
    );
    expect(result.stderr.value()).toContain('stendar credential revoke cred_assigned');
    expect(`${result.stdout.value()}${result.stderr.value()}`).not.toContain(secret);
  });

  it('requests decide --accept of a scope change succeeds without requesting an issuance secret', async () => {
    const digest = 'f'.repeat(64);
    const invoked: string[] = [];
    const invoke = vi.fn(async (operationId: string) => {
      invoked.push(operationId);
      if (operationId === 'authority.control-change.read') {
        return {
          kind: 'visible',
          request: {
            id: requestIds.assigned,
            recordVersion: 4,
            revisionDigest: digest,
            decisionEpoch: 1,
            requester: requestedByAgent,
            proposal: {
              kind: 'change_credential_scopes',
              credentialId: 'cred_assigned',
              scopes: ['audit:read', 'audit:verify'],
              expectedCredentialVersion: 1,
            },
            assignment: {
              version: 1,
              assignedHumanId: 'human-1',
              humanAuthorityEpoch: 2,
            },
          },
          prompt: null,
          sameTerms: null,
        };
      }
      if (operationId === 'authority.decision.begin') {
        return {
          kind: 'begun',
          challengeId: 'challenge-scope-change',
          challenge: 'Y2hhbGxlbmdl',
          materialVersions: { recordVersion: 4, assignmentVersion: 1 },
          prompt: {
            requestVersion: 4,
            revisionDigest: digest,
            route: { assignmentVersion: 1 },
          },
        };
      }
      if (operationId === 'authority.decision.accept') {
        return { kind: 'decided', outcome: 'accepted', credentialId: 'cred_assigned' };
      }
      return { kind: 'unknown' };
    });
    const result = acceptingRuntime(connection(invoke));

    const code = await executeCuratedCommand(
      {
        kind: 'requests-decide',
        requestId: requestIds.assigned,
        outcome: 'accepted',
        secretOutput: { kind: 'terminal' },
        confirmedNoLimit: new Set(),
      },
      result.value,
    );

    expect(code).toBe(0);
    expect(invoked).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    expect(result.stderr.value()).toBe(
      [
        'Proposed credential scopes',
        'Credential: "cred_assigned"',
        'Scope: "audit:read"',
        'Scope: "audit:verify"',
        'The credential keeps only these scopes.',
        '',
        ...requestedByAgentRows,
        '',
        `${acceptPrompt}yes`,
        '',
      ].join('\n'),
    );
    expect(JSON.parse(result.stdout.value())).toEqual({
      kind: 'decided',
      outcome: 'accepted',
      credentialId: 'cred_assigned',
    });
  });

  it.each([
    { answer: { kind: 'issued', credentialId: `ncr_${'7'.repeat(32)}` } },
    { answer: { kind: 'pending' } },
    { answer: { kind: 'not-issued', state: 'rejected' } },
  ])(
    'reads the credential receipt of one request and prints a $answer.kind answer as it is, exiting 0',
    async ({ answer }) => {
      const invoked: { readonly operationId: string; readonly input: unknown }[] = [];
      const result = runtime(
        connection(async (operationId, input) => {
          invoked.push({ operationId, input });
          return answer;
        }),
      );

      const code = await executeCuratedCommand(
        { kind: 'requests-receipt', requestId: requestIds.first },
        result.value,
      );

      expect(code).toBe(0);
      expect(invoked).toEqual([
        {
          operationId: 'authority.control-change.credential-receipt',
          input: { requestId: requestIds.first },
        },
      ]);
      expect(JSON.parse(result.stdout.value())).toEqual(answer);
    },
  );

  it('prints an unknown credential receipt answer in the failure envelope and exits 2', async () => {
    const result = runtime(connection(async () => ({ kind: 'unknown' })));

    const code = await executeCuratedCommand(
      { kind: 'requests-receipt', requestId: requestIds.first },
      result.value,
    );

    expect(code).toBe(2);
    expect(JSON.parse(result.stdout.value())).toEqual(failureEnvelope({ kind: 'unknown' }));
  });

  it('rejects a malformed runtime response without printing embedded secret material', async () => {
    const secret = 'stendar_malformed_secret';
    const result = runtime(connection(async () => ({ secret })));

    const code = await executeCuratedCommand({ kind: 'credential-list' }, result.value);

    expect(code).toBe(3);
    expect(result.stdout.value()).not.toContain(secret);
    expect(result.stderr.value()).not.toContain(secret);
    expect(result.stderr.value()).toContain('malformed runtime response');
  });

  it('requires exactly one explicit decision outcome before connecting', async () => {
    const connected = vi.fn();
    const output = capture();
    const errors = capture();
    let exitCode = 0;
    const program = new Command();
    program.exitOverride();
    registerCuratedCommands(program, {
      stdin: process.stdin,
      stdout: output.stream,
      stderr: errors.stream,
      env: {},
      platform: 'linux',
      stdinIsTTY: false,
      readFileDescriptor: () => Buffer.alloc(0),
      setExitCode: (code) => {
        exitCode = code;
      },
      exitCode: () => exitCode,
      sessionKey: {
        publicKey: new Uint8Array(32),
        sign: () => new Uint8Array(64),
        privateMaterialCleared: () => false,
      },
      ceremony: async () => {
        connected();
        throw new Error('must not connect');
      },
    });

    await program.parseAsync(['requests', 'decide', 'ccr_1'], { from: 'user' });
    expect(exitCode).toBe(2);
    expect(errors.value()).toContain('exactly one');
    expect(JSON.parse(output.value())).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'REJECTED',
        message: 'Choose exactly one of --accept or --reject.',
      }),
    );
    expect(connected).not.toHaveBeenCalled();

    exitCode = 0;
    await program.parseAsync(['requests', 'decide', 'ccr_1', '--accept', '--reject'], {
      from: 'user',
    });
    expect(exitCode).toBe(2);
    expect(connected).not.toHaveBeenCalled();
  });

  it('rejects routes set global when --primary is not self', async () => {
    const output = capture();
    const errors = capture();
    let exitCode = 0;
    const program = new Command();
    program.exitOverride();
    registerCuratedCommands(program, {
      stdin: process.stdin,
      stdout: output.stream,
      stderr: errors.stream,
      env: {},
      platform: 'linux',
      stdinIsTTY: false,
      readFileDescriptor: () => Buffer.alloc(0),
      setExitCode: (code) => {
        exitCode = code;
      },
      exitCode: () => exitCode,
    });

    await program.parseAsync(['routes', 'set', 'global', '--primary', 'other'], { from: 'user' });
    expect(errors.value()).toContain('--primary must be self.');
    expect(exitCode).toBe(2);
  });

  it('routes set global --primary self fails without replacing the route when the runtime refuses the fresh challenge', async () => {
    const invoked: string[] = [];
    const result = runtime(
      connection(
        async (operationId) => {
          invoked.push(operationId);
          return { kind: 'listed', routes: [] };
        },
        { beginFreshChallenge: async () => ({ kind: 'rejected', reason: 'material' }) },
      ),
    );

    const code = await executeCuratedCommand({ kind: 'routes-set-global-self' }, result.value);

    expect(code).toBe(3);
    expect(invoked).toEqual(['authority.routes.list']);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'PROTOCOL_ERROR' }),
    );
  });

  it('prints a rejected operation result inside an envelope with the request ID of its runtime request and exits with rejection status', async () => {
    const result = runtime(
      connection(async () => ({ kind: 'rejected', reason: 'missing' }), {
        lastRequestId: () => 'invoke-revoke-request',
      }),
    );

    const code = await executeCuratedCommand(
      { kind: 'credential-revoke', credentialId: `ncr_${'a'.repeat(32)}` },
      result.value,
    );

    expect(code).toBe(2);
    expect(JSON.parse(result.stdout.value())).toEqual({
      requestId: 'invoke-revoke-request',
      result: { kind: 'rejected', reason: 'missing' },
    });
  });

  it('prints a failure before any runtime request inside an envelope with a generated request ID', async () => {
    const result = runtime(connection(async () => ({ kind: 'unknown' })));
    const unreachable: CuratedRuntime = {
      ...result.value,
      connect: () => Promise.reject(new Error('socket closed')),
    };

    const code = await executeCuratedCommand({ kind: 'credential-list' }, unreachable);

    expect(code).toBe(3);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'PROTOCOL_ERROR' }),
    );
  });

  it('rejects a curated command with exit 2 and an envelope when no human is enrolled', async () => {
    const home = await mkdtemp(join(tmpdir(), 'stendar-curated-unenrolled-'));
    let parsed: Awaited<ReturnType<typeof parseCurated>>;
    try {
      parsed = await parseCurated(['credential', 'list'], { HOME: home });
    } finally {
      await rm(home, { recursive: true, force: true });
    }

    expect(parsed.exitCode).toBe(2);
    expect(JSON.parse(parsed.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'REJECTED',
        message: 'enrolled human unavailable',
      }),
    );
  });

  it('requires the enrolled human session for mcp setup and writes no credential file without it', async () => {
    const home = await mkdtemp(join(tmpdir(), 'stendar-curated-mcp-setup-'));
    let parsed: Awaited<ReturnType<typeof parseCurated>>;
    let wroteFile: boolean;
    try {
      const config = join(home, '.config', 'stendar');
      parsed = await parseCurated(['mcp', 'setup', 'claude-code'], {
        HOME: home,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
        STENDAR_LOCAL_RUNTIME_STATE_DIR: join(home, 'state'),
      });
      wroteFile = existsSync(join(config, 'agent-credentials'));
    } finally {
      await rm(home, { recursive: true, force: true });
    }

    expect(parsed.exitCode).toBe(2);
    expect(JSON.parse(parsed.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'REJECTED',
        message: 'enrolled human unavailable',
      }),
    );
    expect(wroteFile).toBe(false);
  });

  it('prints the daemon stop failure for invalid installation paths inside an envelope', async () => {
    const parsed = await parseCurated(['daemon', 'stop'], { HOME: 'relative-home' });

    expect(parsed.exitCode).toBe(3);
    expect(JSON.parse(parsed.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'INVALID_INSTALLATION_PATHS' }),
    );
  });

  it.each([
    ['a control character', 'human\u0007x'],
    ['129 characters', `human_${'x'.repeat(123)}`],
  ] as const)(
    'refuses recover before it connects when the enrollment record holds a human ID with %s and no --human is given',
    async (_shape, humanId) => {
      const home = await mkdtemp(join(tmpdir(), 'stendar-curated-recover-rejected-human-'));
      let parsed: Awaited<ReturnType<typeof parseCurated>>;
      try {
        const config = join(home, '.config', 'stendar');
        await mkdir(config, { recursive: true });
        await writeFile(
          join(config, 'enrollment-receipt.json'),
          JSON.stringify({
            version: 'enrollment-client.v1',
            humanId,
            receipt: { kind: 'enrolled' },
          }),
        );
        parsed = await parseCurated(['recover', '--receipt'], { HOME: home });
      } finally {
        await rm(home, { recursive: true, force: true });
      }

      expect(parsed.exitCode).toBe(3);
      expect(parsed.stderr).toContain('Recovery requires an enrolled human and installation.');
      expect(parsed.connected).not.toHaveBeenCalled();
    },
  );

  it('prints a recover connection failure inside an envelope with the connection-failure exit code', async () => {
    const home = await mkdtemp(join(tmpdir(), 'stendar-curated-recover-'));
    let parsed: Awaited<ReturnType<typeof parseCurated>>;
    try {
      parsed = await parseCurated(['recover', '--receipt', '--human', 'human-1'], { HOME: home });
    } finally {
      await rm(home, { recursive: true, force: true });
    }

    expect(parsed.exitCode).toBe(4);
    expect(JSON.parse(parsed.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'INSTALLATION_TRUST_UNAVAILABLE',
        message: matching.stringContaining('INSTALLATION_TRUST_UNAVAILABLE'),
      }),
    );
  });

  it.each([
    ['credential', 'issue', '--kind', 'agent', '--name', 'worker', '--scope', 'audit:read'],
    ['requests', 'decide', requestIds.pending, '--accept'],
  ])(
    '%s %s rejects a malformed --output-fd with exit 2 before connecting',
    async (...argv: string[]) => {
      const parsed = await parseCurated([...argv, '--output-fd', 'three']);

      expect(parsed.exitCode).toBe(2);
      expect(parsed.stderr).toBe('--output-fd must be a file descriptor number.\n');
      expect(JSON.parse(parsed.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(parsed.connected).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['credential issue', '1'],
    ['credential issue', '2'],
    ['requests decide', '1'],
    ['requests decide', '2'],
  ])(
    '%s refuses --output-fd %s, which Stendar also prints to, with exit 2 before connecting',
    async (command, fd) => {
      const argv =
        command === 'credential issue'
          ? ['credential', 'issue', '--kind', 'agent', '--name', 'worker', '--scope', 'audit:read']
          : ['requests', 'decide', requestIds.pending, '--accept'];
      const parsed = await parseCurated([...argv, '--output-fd', fd]);

      expect(parsed.exitCode).toBe(2);
      expect(parsed.stderr).toBe(
        `--output-fd ${fd} writes to stdout or stderr, where Stendar prints its result and messages. Give a descriptor of its own, such as 3 with 3>secret-file. Nothing was changed.\n`,
      );
      expect(JSON.parse(parsed.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(parsed.connected).not.toHaveBeenCalled();
    },
  );

  it('treats an output descriptor as sharing a stream when it opens the same file as one of them, and not otherwise', async () => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-shared-descriptor-'));
    const first = openSync(join(root, 'shared'), 'w', 0o600);
    const again = openSync(join(root, 'shared'), 'a');
    const other = openSync(join(root, 'other'), 'w', 0o600);
    try {
      expect(descriptorSharesAny(again, [first])).toBe(true);
      expect(descriptorSharesAny(first, [first])).toBe(true);
      expect(descriptorSharesAny(other, [first])).toBe(false);
    } finally {
      for (const fd of [first, again, other]) closeSync(fd);
      await rm(root, { recursive: true, force: true });
    }
  });

  it('shows replacement recovery codes once without placing them in JSON output', async () => {
    const codes = Array.from({ length: 8 }, (_, index) => `ABCD-EFGH-JKMN-PQRS-TV${index}X`);
    const result = runtime(
      connection(async (operationId) => {
        if (operationId === 'identity.self.read') {
          return { kind: 'self', recoveryCodeSet: null };
        }
        return { kind: 'recovery-codes-replaced', count: 8, codes, version: 1 };
      }),
    );

    const code = await executeCuratedCommand({ kind: 'recovery-codes-replace' }, result.value);

    expect(code).toBe(0);
    expect(JSON.parse(result.stdout.value())).toEqual({
      kind: 'recovery-codes-replaced',
      count: 8,
      version: 1,
    });
    for (const recoveryCode of codes) {
      expect(result.stderr.value()).toContain(recoveryCode);
      expect(result.stdout.value()).not.toContain(recoveryCode);
    }
  });

  it('exits 0 or 2 for each replace kind as identity.recovery-codes.replace declares it', async () => {
    const codes = Array.from({ length: 8 }, (_, index) => `ABCD-EFGH-JKMN-PQRS-TV${index}X`);
    const answers: Readonly<Record<string, unknown>> = {
      'recovery-codes-replaced': { kind: 'recovery-codes-replaced', count: 8, codes, version: 2 },
      rejected: { kind: 'rejected', reason: 'challenge_expired' },
      authentication_required: { kind: 'authentication_required' },
    };
    const table = identityRecoveryCodesReplaceContract.resultOutcomes;
    const outcomes: Readonly<Record<string, string>> =
      table.kind === 'by-result-kind' ? table.outcomes : {};
    expect(Object.keys(outcomes).toSorted()).toEqual(Object.keys(answers).toSorted());
    for (const [kind, outcome] of Object.entries(outcomes)) {
      const result = runtime(
        connection(async (operationId) =>
          operationId === 'identity.self.read'
            ? { kind: 'self', recoveryCodeSet: null }
            : answers[kind],
        ),
      );
      const exitCode = await executeCuratedCommand(
        { kind: 'recovery-codes-replace' },
        result.value,
      );
      expect({ kind, exitCode }).toEqual({ kind, exitCode: outcome === 'succeeded' ? 0 : 2 });
    }
  });

  const recoveryCodeDaemon = (active: unknown) => {
    const invoked: { readonly operationId: string; readonly input: unknown }[] = [];
    const begun = vi.fn(async () => ({
      kind: 'challenge' as const,
      challengeId: 'fresh-challenge',
      challenge: 'Y2hhbGxlbmdl',
    }));
    const result = runtime(
      connection(
        async (operationId, input) => {
          invoked.push({ operationId, input });
          if (operationId === 'identity.self.read') {
            return { kind: 'self', recoveryCodeSet: active };
          }
          return { kind: 'invalidated', setId: pinnedRecoveryCodeSet, version: 2 };
        },
        { beginFreshChallenge: begun },
      ),
    );
    return { result, invoked, begun };
  };
  const activeSet = { setId: pinnedRecoveryCodeSet, version: 2, remainingCodeCount: 8 };

  it.each([
    { active: activeSet, stderr: '' },
    { active: null, stderr: 'No recovery-code set is active.\n' },
  ])(
    'recovery-codes show reads the active set ($active) without a challenge or a write',
    async ({ active, stderr }) => {
      const daemon = recoveryCodeDaemon(active);

      const code = await executeCuratedCommand(
        { kind: 'recovery-codes-show' },
        daemon.result.value,
      );

      expect(code).toBe(0);
      expect(JSON.parse(daemon.result.stdout.value())).toEqual({
        kind: 'recovery-code-set',
        active,
      });
      expect(daemon.result.stderr.value()).toBe(stderr);
      expect(daemon.invoked.map(({ operationId }) => operationId)).toEqual(['identity.self.read']);
      expect(daemon.begun).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      named: undefined,
      active: null,
      stderr:
        'No recovery-code set is active, so there is nothing to invalidate and nothing changed.\n',
    },
    {
      named: pinnedRecoveryCodeSet,
      active: null,
      stderr: `Recovery-code set ${pinnedRecoveryCodeSet} is not active, so it is already invalid and nothing changed. No recovery-code set is active.\n`,
    },
    {
      named: pinnedRecoveryCodeSet,
      active: { setId: `rcs_${'d'.repeat(32)}`, version: 3, remainingCodeCount: 8 },
      stderr: `Recovery-code set ${pinnedRecoveryCodeSet} is not active, so it is already invalid and nothing changed. Set rcs_${'d'.repeat(32)} is active.\n`,
    },
  ])(
    'recovery-codes invalidate with --set $named while the active set is $active says the set is not active, invalidates nothing and exits 2',
    async ({ named, active, stderr }) => {
      const daemon = recoveryCodeDaemon(active);

      const code = await executeCuratedCommand(
        { kind: 'recovery-codes-invalidate', setId: named },
        daemon.result.value,
      );

      expect(code).toBe(2);
      expect(JSON.parse(daemon.result.stdout.value())).toMatchObject({
        result: { kind: 'not-active', setId: named ?? null, activeSetId: active?.setId ?? null },
      });
      expect(daemon.result.stderr.value()).toBe(stderr);
      expect(daemon.invoked.map(({ operationId }) => operationId)).toEqual(['identity.self.read']);
      expect(daemon.begun).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, pinnedRecoveryCodeSet])(
    'recovery-codes invalidate with --set %s invalidates the active set pinned to its ID and version',
    async (named) => {
      const daemon = recoveryCodeDaemon(activeSet);

      const code = await executeCuratedCommand(
        { kind: 'recovery-codes-invalidate', setId: named },
        daemon.result.value,
      );

      expect(code).toBe(0);
      expect(daemon.begun).toHaveBeenCalledTimes(1);
      expect(daemon.invoked.at(-1)).toEqual({
        operationId: 'identity.recovery-codes.invalidate',
        input: {
          setId: pinnedRecoveryCodeSet,
          version: 2,
          challengeId: 'fresh-challenge',
          signature: matching.any(String),
        },
      });
    },
  );

  it.each(['', ' ', 'not-a-set', `rcs_${'C'.repeat(32)}`, `rcs_${'c'.repeat(31)}`])(
    'recovery-codes invalidate rejects --set %j with exit 2 before connecting',
    async (value) => {
      const parsed = await parseCurated(['recovery-codes', 'invalidate', '--set', value]);

      expect(parsed.exitCode).toBe(2);
      expect(parsed.stderr).toBe(
        '--set must be a recovery-code set ID, as stendar recovery-codes show prints it.\n',
      );
      expect(parsed.connected).not.toHaveBeenCalled();
    },
  );

  it.each([
    { given: 'no --set', selection: [] },
    { given: 'a well-formed --set', selection: ['--set', `rcs_${'c'.repeat(32)}`] },
  ])(
    'recovery-codes invalidate with $given passes the option check and stops at the missing enrollment',
    async ({ selection }) => {
      const home = await mkdtemp(join(tmpdir(), 'stendar-curated-invalidate-'));
      let parsed: Awaited<ReturnType<typeof parseCurated>>;
      try {
        parsed = await parseCurated(['recovery-codes', 'invalidate', ...selection], { HOME: home });
      } finally {
        await rm(home, { recursive: true, force: true });
      }

      expect(parsed.exitCode).toBe(2);
      expect(parsed.stderr).toBe('enrolled human unavailable\n');
      expect(JSON.parse(parsed.stdout)).toMatchObject({
        result: { kind: 'command-failed', code: 'REJECTED', message: 'enrolled human unavailable' },
      });
    },
  );

  it('reduces an unavailable operation description to the discovery result and leaves served operations to invoke', () => {
    const blocker = {
      revision: 'blocker.v1',
      kind: 'blocker',
      code: 'CAPABILITY_UNAVAILABLE',
      retryable: false,
      message: 'capability family actions is unavailable until M3',
    };
    const contract = {
      revision: 'operation-reference.v1',
      kind: 'operation-reference',
      operationId: 'action.list',
      contractVersion: 1,
      inputDigest: 'a'.repeat(64),
      outputDigest: 'b'.repeat(64),
      contractDigest: 'c'.repeat(64),
    };

    expect(
      unavailableDiscoveryResult(
        'action.list',
        DescribeResultSchema.parse({ kind: 'operation-unavailable' }),
      ),
    ).toEqual({ kind: 'operation-unavailable', operationId: 'action.list' });
    expect(
      unavailableDiscoveryResult(
        'action.list',
        DescribeResultSchema.parse({
          kind: 'operation-described',
          contract,
          artifact: {},
          availability: 'unavailable',
          restoringUnit: 'M3',
          blocker,
        }),
      ),
    ).toEqual({
      kind: 'operation-unavailable',
      operationId: 'action.list',
      restoringUnit: 'M3',
      blocker,
    });
    expect(
      unavailableDiscoveryResult(
        'action.list',
        DescribeResultSchema.parse({ kind: 'operation-described', contract, artifact: {} }),
      ),
    ).toBeUndefined();
  });

  it('prints the discovery result for an unserved operation and exits with rejection status', async () => {
    const result = runtime(
      connection(async (operationId) => ({ kind: 'operation-unavailable', operationId })),
    );

    const code = await executeCuratedCommand({ kind: 'credential-list' }, result.value);

    expect(code).toBe(2);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({ kind: 'operation-unavailable', operationId: 'identity.credentials.list' }),
    );
  });

  it('prints the restoring unit and blocker of an unavailable operation and exits with rejection status', async () => {
    const blocker = {
      revision: 'blocker.v1',
      kind: 'blocker',
      code: 'CAPABILITY_UNAVAILABLE',
      retryable: false,
      message: 'capability family identity is unavailable until M5',
    };
    const result = runtime(
      connection(async (operationId) => ({
        kind: 'operation-unavailable',
        operationId,
        restoringUnit: 'M5',
        blocker,
      })),
    );

    const code = await executeCuratedCommand({ kind: 'credential-list' }, result.value);

    expect(code).toBe(2);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({
        kind: 'operation-unavailable',
        operationId: 'identity.credentials.list',
        restoringUnit: 'M5',
        blocker,
      }),
    );
  });

  it('wipes every recovery secret buffer when client-key publication fails', async () => {
    const codeBuffer = Uint8Array.from([1, 2, 3]);
    const replacementBuffer = Uint8Array.from([4, 5, 6]);
    const encodedBytes = Uint8Array.from([7, 8, 9]);
    const keyMaterial = Uint8Array.from([10, 11, 12]);

    await expect(
      Effect.runPromise(
        withRecoverySecretCleanup(
          {
            codeBuffer,
            wipeReplacement: () => {
              replacementBuffer.fill(0);
            },
            encodedBytes,
            keyMaterial,
          },
          () =>
            Effect.sync(() => {
              throw new Error('descriptor publication failed');
            }),
        ),
      ),
    ).rejects.toThrow('descriptor publication failed');

    expect([...codeBuffer]).toEqual([0, 0, 0]);
    expect([...replacementBuffer]).toEqual([0, 0, 0]);
    expect([...encodedBytes]).toEqual([0, 0, 0]);
    expect([...keyMaterial]).toEqual([0, 0, 0]);
  });
});

describe('stendar audit read paging', () => {
  const read = async (argv: readonly string[]) => {
    const invoke = vi.fn(async () => ({ accepted: true, records: [], nextCursor: null }));
    const result = runtime(connection(invoke));
    const outcome: { exitCode?: number } = {};
    const program = new Command();
    program.exitOverride();
    registerAuditCommands(program, (command, prepare) => {
      command.action(async (...args: unknown[]) => {
        outcome.exitCode = await executeCuratedCommand(prepare(...args).command, result.value);
      });
    });
    await program.parseAsync([...argv], { from: 'user' });
    return {
      ...outcome,
      inputs: invoke.mock.calls.map((call: unknown[]) => [call[0], call[1]]),
    };
  };

  const parseWithoutConnecting = async (argv: readonly string[]) => {
    const connected = vi.fn();
    const output = capture();
    const errors = capture();
    let exitCode = 0;
    const program = new Command();
    program.exitOverride();
    registerCuratedCommands(program, {
      stdin: process.stdin,
      stdout: output.stream,
      stderr: errors.stream,
      env: {},
      platform: 'linux',
      stdinIsTTY: false,
      readFileDescriptor: () => Buffer.alloc(0),
      setExitCode: (code) => {
        exitCode = code;
      },
      exitCode: () => exitCode,
      sessionKey: {
        publicKey: new Uint8Array(32),
        sign: () => new Uint8Array(64),
        privateMaterialCleared: () => false,
      },
      ceremony: async () => {
        connected();
        throw new Error('must not connect');
      },
    });
    await program.parseAsync([...argv], { from: 'user' });
    return { exitCode, stdout: output.value(), stderr: errors.value(), connected };
  };

  it('audit read passes the given limit and cursor as the page input', async () => {
    const result = await read(['audit', 'read', '--limit', '10', '--cursor', 'abc']);

    expect(result.exitCode).toBe(0);
    expect(result.inputs).toEqual([['audit.read', { limit: 10, cursor: 'abc' }]]);
  });

  it('audit read without options reads the first page of 50 records', async () => {
    const result = await read(['audit', 'read']);

    expect(result.exitCode).toBe(0);
    expect(result.inputs).toEqual([['audit.read', { limit: 50 }]]);
  });

  it.each(['0', '51', 'five', '-1', '1.5', '010x'])(
    'audit read rejects the limit text %s with exit 2 before connecting',
    async (limit) => {
      const result = await parseWithoutConnecting(['audit', 'read', '--limit', limit]);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({
          kind: 'command-failed',
          code: 'REJECTED',
          message: '--limit must be an integer from 1 to 50.',
        }),
      );
      expect(result.stderr).toBe('--limit must be an integer from 1 to 50.\n');
      expect(result.connected).not.toHaveBeenCalled();
    },
  );
});

describe('stendar audit export', () => {
  const exportFolder = '/home/person/.local/state/stendar/audit-exports';
  const exportWith = async (answer: unknown, folder: string | undefined) => {
    const invoke = vi.fn(async () => answer);
    const result = runtime(connection(invoke));
    const outcome: { exitCode?: number } = {};
    const program = new Command();
    program.exitOverride();
    registerAuditCommands(
      program,
      (command, prepare) => {
        command.action(async (...args: unknown[]) => {
          outcome.exitCode = await executeCuratedCommand(prepare(...args).command, result.value);
        });
      },
      () => folder,
    );
    await program.parseAsync(['audit', 'export'], { from: 'user' });
    return {
      ...outcome,
      printed: JSON.parse(result.stdout.value()) as unknown,
      inputs: invoke.mock.calls.map((call: unknown[]) => [call[0], call[1]]),
    };
  };
  const exported = {
    kind: 'exported',
    exportFileReference: 'audit-export.jsonl',
    digest: 'a'.repeat(64),
    byteCount: 10,
    manifestReference: 'audit-export.manifest.json',
    publicKeyReference: 'audit-export.public-key.pem',
    recordCount: 17,
    withheldRecords: 4,
  };

  it('names the folder of the state directory it connected to beside the written files', async () => {
    const result = await exportWith(exported, exportFolder);

    expect(result.exitCode).toBe(0);
    expect(result.inputs).toEqual([['audit.export', {}]]);
    expect(result.printed).toEqual({ ...exported, exportDirectory: exportFolder });
  });

  it('names no folder when the export failed', async () => {
    const result = await exportWith({ kind: 'export-failed' }, exportFolder);

    expect(result.exitCode).toBe(2);
    expect(result.printed).toEqual({
      requestId: matching.stringMatching(/^req_[0-9a-f]{32}$/u),
      result: { kind: 'export-failed' },
    });
  });
});

const assignedIssuanceRequest = {
  kind: 'visible',
  request: {
    id: requestIds.assigned,
    recordVersion: 3,
    revisionDigest: 'e'.repeat(64),
    decisionEpoch: 1,
    requester: requestedByAgent,
    proposal: {
      kind: 'issue_credential',
      principalKind: 'agent',
      displayName: 'worker',
      scopes: ['audit:read'],
      expiresAt: '2026-12-16T14:00:00.000Z',
    },
    assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
  },
  prompt: null,
  sameTerms: null,
};

const assignedIssuanceBegun = {
  kind: 'begun',
  challengeId: 'challenge-assigned',
  challenge: 'Y2hhbGxlbmdl',
  materialVersions: { recordVersion: 3, assignmentVersion: 1 },
  prompt: { requestVersion: 3, revisionDigest: 'e'.repeat(64), route: { assignmentVersion: 1 } },
};

const unassignedIssuanceRequest = {
  ...assignedIssuanceRequest,
  request: { ...assignedIssuanceRequest.request, id: requestIds.pending, assignment: null },
};

const acceptedIssuance = {
  kind: 'accepted',
  sameTerms: null,
  request: {
    id: requestIds.first,
    recordVersion: 1,
    revisionDigest: 'a'.repeat(64),
    decisionEpoch: 1,
    requester: requestedByAgent,
    proposal: assignedIssuanceRequest.request.proposal,
    assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
  },
};

const stateChangingCuratedCommands: readonly {
  readonly command: string;
  readonly input: CuratedCommand;
  readonly write: string;
  readonly next: NextStep;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly accepting?: true;
  readonly requestId?: string;
}[] = [
  {
    command: 'credential issue',
    input: {
      kind: 'credential-issue',
      principalKind: 'agent',
      name: 'worker',
      scopes: ['account:read'],
      expiresIn: undefined,
      secretOutput: { kind: 'descriptor', fd: 3 },
    },
    write: 'authority.control-change.create',
    next: lostRequest(true),
    answers: {},
  },
  {
    command: 'credential issue, at its begin step',
    input: {
      kind: 'credential-issue',
      principalKind: 'agent',
      name: 'worker',
      scopes: ['account:read'],
      expiresIn: undefined,
      secretOutput: { kind: 'descriptor', fd: 3 },
    },
    write: 'authority.decision.begin',
    next: decideCreatedRequest(requestIds.first),
    answers: { 'authority.control-change.create': acceptedIssuance },
  },
  {
    command: 'credential issue, at its accept step',
    input: {
      kind: 'credential-issue',
      principalKind: 'agent',
      name: 'worker',
      scopes: ['account:read'],
      expiresIn: undefined,
      secretOutput: { kind: 'descriptor', fd: 3 },
    },
    write: 'authority.decision.accept',
    next: decideCreatedRequest(requestIds.first, credentialReceiptCheck(requestIds.first)),
    answers: {
      'authority.control-change.create': acceptedIssuance,
      'authority.decision.begin': {
        ...assignedIssuanceBegun,
        materialVersions: { recordVersion: 1, assignmentVersion: 1 },
        prompt: {
          requestVersion: 1,
          revisionDigest: 'a'.repeat(64),
          route: { assignmentVersion: 1 },
        },
      },
    },
  },
  {
    command: 'credential revoke',
    input: { kind: 'credential-revoke', credentialId: `ncr_${'a'.repeat(32)}` },
    write: 'identity.credential.revoke',
    next: checkWith('stendar credential list'),
    answers: {},
  },
  {
    command: 'requests decide --reject',
    input: {
      kind: 'requests-decide',
      requestId: requestIds.assigned,
      outcome: 'rejected',
      secretOutput: { kind: 'unavailable' },
      confirmedNoLimit: new Set(),
    },
    write: 'authority.decision.decline',
    next: checkWith(`stendar requests show ${requestIds.assigned}`),
    requestId: requestIds.assigned,
    answers: {
      'authority.control-change.read': assignedIssuanceRequest,
      'authority.decision.begin': assignedIssuanceBegun,
    },
  },
  {
    command: 'requests decide --accept',
    input: {
      kind: 'requests-decide',
      requestId: requestIds.assigned,
      outcome: 'accepted',
      secretOutput: { kind: 'terminal' },
      confirmedNoLimit: new Set(),
    },
    write: 'authority.decision.accept',
    next: told(
      `Check whether it took effect with: stendar requests show ${requestIds.assigned}. ${credentialReceiptCheck(requestIds.assigned)}`,
    ),
    requestId: requestIds.assigned,
    answers: {
      'authority.control-change.read': assignedIssuanceRequest,
      'authority.decision.begin': assignedIssuanceBegun,
    },
    accepting: true,
  },
  {
    command: 'requests decide --accept, at its begin step',
    input: {
      kind: 'requests-decide',
      requestId: requestIds.assigned,
      outcome: 'accepted',
      secretOutput: { kind: 'terminal' },
      confirmedNoLimit: new Set(),
    },
    write: 'authority.decision.begin',
    next: checkWith(`stendar requests show ${requestIds.assigned}`),
    requestId: requestIds.assigned,
    answers: { 'authority.control-change.read': assignedIssuanceRequest },
    accepting: true,
  },
  {
    command: 'requests decide --accept of a request that issues no credential',
    input: {
      kind: 'requests-decide',
      requestId: requestIds.assigned,
      outcome: 'accepted',
      secretOutput: { kind: 'terminal' },
      confirmedNoLimit: new Set(),
    },
    write: 'authority.decision.accept',
    next: checkWith(`stendar requests show ${requestIds.assigned}`),
    requestId: requestIds.assigned,
    answers: {
      'authority.control-change.read': {
        ...assignedIssuanceRequest,
        request: {
          ...assignedIssuanceRequest.request,
          proposal: {
            kind: 'change_credential_scopes',
            credentialId: `ncr_${'a'.repeat(32)}`,
            scopes: ['audit:read'],
            expectedCredentialVersion: 1,
          },
        },
      },
      'authority.decision.begin': assignedIssuanceBegun,
    },
    accepting: true,
  },
  {
    command: 'requests decide --accept, at its routing retry',
    input: {
      kind: 'requests-decide',
      requestId: requestIds.pending,
      outcome: 'accepted',
      secretOutput: { kind: 'terminal' },
      confirmedNoLimit: new Set(),
    },
    write: 'authority.routing.retry',
    next: checkWith(`stendar requests show ${requestIds.pending}`),
    requestId: requestIds.pending,
    answers: { 'authority.control-change.read': unassignedIssuanceRequest },
    accepting: true,
  },
  {
    command: 'audit export',
    input: { kind: 'audit-export', exportDirectory: undefined },
    write: 'audit.export',
    next: repeatedByDesign(
      'Run stendar audit export again. Another export writes another file and changes no authority.',
    ),
    answers: {},
  },
  {
    command: 'routes set global --primary self',
    input: { kind: 'routes-set-global-self' },
    write: 'authority.routes.replace',
    next: checkWith('stendar routes list'),
    answers: { 'authority.routes.list': { kind: 'listed', routes: [] } },
  },
  {
    command: 'recovery-codes replace',
    input: { kind: 'recovery-codes-replace' },
    write: 'identity.recovery-codes.replace',
    next: repeatedByDesign(
      'A set that this replace stored cannot be shown again, so run stendar recovery-codes replace again to get a set you have seen.',
    ),
    answers: { 'identity.self.read': { kind: 'self', recoveryCodeSet: null } },
  },
  {
    command: 'recovery-codes invalidate',
    input: { kind: 'recovery-codes-invalidate', setId: undefined },
    write: 'identity.recovery-codes.invalidate',
    next: told(
      `This command asked to invalidate recovery-code set ${pinnedRecoveryCodeSet} at version 2. Check it with: stendar recovery-codes show. If that shows set ${pinnedRecoveryCodeSet}, invalidate it with: stendar recovery-codes invalidate --set ${pinnedRecoveryCodeSet}, which acts only on that set. If it shows no set or another set, set ${pinnedRecoveryCodeSet} is already invalid. Do not run stendar recovery-codes invalidate without --set to find out: it invalidates whichever set is active when it runs, so after a replace it invalidates the new set.`,
    ),
    answers: {
      'identity.self.read': {
        kind: 'self',
        recoveryCodeSet: { setId: pinnedRecoveryCodeSet, version: 2, remainingCodeCount: 8 },
      },
    },
  },
];

outcomeUnknownCases(
  stateChangingCuratedCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = (row.accepting === true ? acceptingRuntime : runtime)(connection(daemon.invoke));
    const exitCode = await executeCuratedCommand(row.input, result.value);
    return {
      exitCode,
      stdout: result.stdout.value(),
      stderr: result.stderr.value(),
      writeKeys: daemon.writeKeys,
    };
  },
  { attempts: 1, firstRow: 'proves-the-shared-report' },
);
