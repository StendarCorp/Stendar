import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { registerPolicyCommands } from '../src/integration/curated-policy.js';
import { failureEnvelope } from './failure-envelope.js';
import {
  createdRequestAnswers,
  createdRequestId,
  decideCreatedRequest,
  failingAt,
  lostRequest,
  outcomeUnknownCases,
} from './outcome-unknown.js';
import { matching } from '../../../tests/matchers.js';
import { requestedByAgent } from './request-requester-fixture.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const requestId = `ccr_${'d'.repeat(32)}`;
const revisionDigest = 'd'.repeat(64);

const policyDocument = {
  defaultDecision: 'approval_required',
  rules: [
    {
      kind: 'velocity',
      name: 'ten-per-hour',
      windowMilliseconds: 3_600_000,
      maximumCount: 10,
      onExceed: 'deny',
    },
  ],
};

const documentFile = (contents: string): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-policy-'));
  const path = join(directory, 'policy.json');
  writeFileSync(path, contents);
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
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('policy commands never use the fresh challenge path');
  },
  decisionSignature: () => 'decision-signature',
  lastRequestId: () => undefined,
  reply: withoutReplies,
  sessionProof: (methodId, _payload, proofRequestId) => ({
    runtimeInstanceId: 'runtime-1',
    sessionId: 'session-1',
    use: { kind: 'method', methodId },
    payloadDigest: 'a'.repeat(64),
    requestId: proofRequestId,
    clientTimestamp: '2026-10-12T12:00:30.000Z',
    signature: 'proof-signature',
  }),
  session: {
    humanId: 'human-1',
    sessionId: 'session-1',
    runtimeInstanceId: 'runtime-1',
  },
});

const run = async (argv: readonly string[], client: CuratedConnection) => {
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
  registerPolicyCommands(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.exitCode = await executeCuratedCommand(prepared.command, value);
    });
  });
  await program.parseAsync([...argv], { from: 'user' });
  return { stdout: stdout.value(), stderr: stderr.value(), ...outcome };
};

interface InvokeCall {
  readonly operationId: string;
  readonly input: unknown;
  readonly identity: unknown;
}

const world = (respond: (operationId: string, input: unknown) => unknown) => {
  const calls: InvokeCall[] = [];
  const invoke = vi.fn(async (operationId: string, input?: unknown, identity?: unknown) => {
    calls.push({ operationId, input, identity });
    return respond(operationId, input);
  });
  return { calls, client: connection(invoke) };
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

const currentPolicy = (revision: number) => ({
  kind: 'policy',
  revision,
  active: true,
  document: { defaultDecision: 'approval_required', rules: [] },
});

describe('stendar policy show', () => {
  it('reads the active policy with an empty input and exits 0 on the policy result', async () => {
    const read = world(() => currentPolicy(1));

    const result = await run(['policy', 'show'], read.client);

    expect(result.exitCode).toBe(0);
    expect(read.calls).toEqual([
      { operationId: 'authority.policy.read', input: {}, identity: undefined },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(currentPolicy(1));
  });

  it('reads the named revision and prints unknown with exit 2 when that revision does not exist', async () => {
    const read = world(() => ({ kind: 'unknown' }));

    const result = await run(['policy', 'show', '--revision', '2'], read.client);

    expect(result.exitCode).toBe(2);
    expect(read.calls).toEqual([
      { operationId: 'authority.policy.read', input: { revision: 2 }, identity: undefined },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown' }));
  });

  it.each(['0', '-1', '1.5', 'two', '9007199254740992'])(
    'rejects the revision text %s with exit 2 before connecting',
    async (revision) => {
      const result = await parseWithoutConnecting(['policy', 'show', '--revision', revision]);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(result.stderr).toBe('--revision must be a positive integer.\n');
      expect(result.connected).not.toHaveBeenCalled();
    },
  );
});

const createdRequest = (assignment: unknown) => ({
  kind: 'accepted',
  sameTerms: null,
  request: {
    id: requestId,
    state: 'pending',
    recordVersion: 1,
    revisionDigest,
    decisionEpoch: 1,
    requester: requestedByAgent,
    assignment,
  },
});

const assignedTo = (humanId: string) => ({
  version: 1,
  assignedHumanId: humanId,
  humanAuthorityEpoch: 2,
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

const changeWorld = (input: {
  readonly read?: unknown;
  readonly assignment?: unknown;
  readonly decision?: unknown;
}) =>
  world((operationId) => {
    if (operationId === 'authority.policy.read') return input.read ?? currentPolicy(1);
    if (operationId === 'authority.control-change.create') {
      return createdRequest('assignment' in input ? input.assignment : assignedTo('human-1'));
    }
    if (operationId === 'authority.decision.begin') return decisionBegun;
    if (operationId === 'authority.decision.accept') {
      return input.decision ?? { kind: 'decided', outcome: 'accepted', credentialId: null };
    }
    throw new Error(`unexpected operation ${operationId}`);
  });

describe('stendar policy request', () => {
  it('requests the change against the revision read from the runtime and accepts it in the same session', async () => {
    const change = changeWorld({});
    const path = documentFile(JSON.stringify(policyDocument));

    const result = await run(['policy', 'request', '--file', path], change.client);

    expect(result.exitCode).toBe(0);
    expect(change.calls.map((call) => call.operationId)).toEqual([
      'authority.policy.read',
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    const [read, create, , decide] = change.calls;
    expect(read?.input).toEqual({});
    expect(create?.input).toEqual({
      idempotencyKey: matching.stringMatching(/^policy-change-[0-9a-f]{32}$/u),
      callerRequestId: matching.stringMatching(/^cli-[0-9a-f]{32}$/u),
      proposal: { kind: 'change_policy', expectedRevision: 1, document: policyDocument },
    });
    const createInput = create?.input as {
      readonly idempotencyKey: string;
      readonly callerRequestId: string;
    };
    expect(create?.identity).toEqual({
      idempotencyKey: createInput.idempotencyKey,
      callerRequestId: createInput.callerRequestId,
    });
    expect(decide?.input).toMatchObject({ requestId });
    expect(decide?.input).not.toHaveProperty('outcome');
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'policy-change-accepted', requestId });
  });

  it('skips the policy read and requests the change against the given expected revision', async () => {
    const change = changeWorld({});
    const path = documentFile(JSON.stringify(policyDocument));

    const result = await run(
      ['policy', 'request', '--file', path, '--expected-revision', '4'],
      change.client,
    );

    expect(result.exitCode).toBe(0);
    expect(change.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    expect(change.calls[0]?.input).toMatchObject({
      proposal: { kind: 'change_policy', expectedRevision: 4, document: policyDocument },
    });
  });
});

describe('stendar policy request results', () => {
  it('reports pending with the exact route command and never begins a decision when the request is unassigned', async () => {
    const change = changeWorld({ assignment: null });
    const path = documentFile(JSON.stringify(policyDocument));

    const result = await run(['policy', 'request', '--file', path], change.client);

    expect(result.exitCode).toBe(0);
    expect(change.calls.map((call) => call.operationId)).toEqual([
      'authority.policy.read',
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'policy-change-pending', requestId });
    expect(result.stderr).toBe(
      'Policy change is pending. Configure a route with: stendar routes set global --primary self\n',
    );
  });

  it('reports pending for the assigned human and never begins a decision when another human holds the assignment', async () => {
    const change = changeWorld({ assignment: assignedTo('human-2') });
    const path = documentFile(JSON.stringify(policyDocument));

    const result = await run(['policy', 'request', '--file', path], change.client);

    expect(result.exitCode).toBe(0);
    expect(change.calls.map((call) => call.operationId)).toEqual([
      'authority.policy.read',
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'policy-change-pending', requestId });
    expect(result.stderr).toBe('Policy change is pending for the assigned human.\n');
  });

  it('prints an action_stale decision for a stale expected revision and exits 2 without retrying', async () => {
    const stale = {
      kind: 'action_stale',
      request: { id: requestId, state: 'pending', recordVersion: 1 },
    };
    const change = changeWorld({ decision: stale });
    const path = documentFile(JSON.stringify(policyDocument));

    const result = await run(
      ['policy', 'request', '--file', path, '--expected-revision', '1'],
      change.client,
    );

    expect(result.exitCode).toBe(2);
    expect(change.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(stale));
  });

  it('prints a refused create result and exits 2 without beginning a decision', async () => {
    const refused = world((operationId) =>
      operationId === 'authority.policy.read'
        ? currentPolicy(3)
        : { kind: 'rejected', reason: 'invalid-request' },
    );
    const path = documentFile(JSON.stringify(policyDocument));

    const result = await run(['policy', 'request', '--file', path], refused.client);

    expect(result.exitCode).toBe(2);
    expect(refused.calls.map((call) => call.operationId)).toEqual([
      'authority.policy.read',
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'rejected', reason: 'invalid-request' }),
    );
  });

  it('prints a policy read result other than policy and exits 2 without creating a request', async () => {
    const change = changeWorld({ read: { kind: 'unknown' } });
    const path = documentFile(JSON.stringify(policyDocument));

    const result = await run(['policy', 'request', '--file', path], change.client);

    expect(result.exitCode).toBe(2);
    expect(change.calls.map((call) => call.operationId)).toEqual(['authority.policy.read']);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown' }));
  });

  it.each([
    ['a non-record policy read', 'policy'],
    ['a policy read without an integer revision', { ...currentPolicy(1), revision: '1' }],
    ['a policy read that carries a secret field', { ...currentPolicy(1), passphrase: 'leaked' }],
  ])(
    'exits 3 as a malformed runtime response without creating a request for %s',
    async (_case, read) => {
      const change = changeWorld({ read });
      const path = documentFile(JSON.stringify(policyDocument));

      const result = await run(['policy', 'request', '--file', path], change.client);

      expect(result.exitCode).toBe(3);
      expect(change.calls.map((call) => call.operationId)).toEqual(['authority.policy.read']);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({
          kind: 'command-failed',
          code: 'MALFORMED_RESPONSE',
        }),
      );
      expect(result.stdout).not.toContain('leaked');
    },
  );

  it('exits 3 as a malformed runtime response when the decision result is not a record', async () => {
    const change = changeWorld({ decision: 'decided' });
    const path = documentFile(JSON.stringify(policyDocument));

    const result = await run(['policy', 'request', '--file', path], change.client);

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
  });
});

describe('stendar policy request arguments', () => {
  it.each(['0', '-2', 'latest'])(
    'rejects the expected revision text %s with exit 2 before connecting',
    async (revision) => {
      const result = await parseWithoutConnecting([
        'policy',
        'request',
        '--file',
        documentFile(JSON.stringify(policyDocument)),
        '--expected-revision',
        revision,
      ]);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(result.stderr).toBe('--expected-revision must be a positive integer.\n');
      expect(result.connected).not.toHaveBeenCalled();
    },
  );

  it('rejects a file that does not hold one JSON object with exit 2 before connecting', async () => {
    const result = await parseWithoutConnecting([
      'policy',
      'request',
      '--file',
      documentFile('[]'),
    ]);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(result.stderr).toBe('--file must contain one JSON object.\n');
    expect(result.connected).not.toHaveBeenCalled();
  });
});

const stateChangingPolicyCommands = [
  {
    command: 'policy request',
    argv: ['policy', 'request', '--file', documentFile(JSON.stringify(policyDocument))],
    write: 'authority.control-change.create',
    next: lostRequest(),
    answers: { 'authority.policy.read': currentPolicy(1) },
  },
  {
    command: 'policy request, at its accept step',
    argv: ['policy', 'request', '--file', documentFile(JSON.stringify(policyDocument))],
    write: 'authority.decision.accept',
    next: decideCreatedRequest(createdRequestId),
    answers: { 'authority.policy.read': currentPolicy(1), ...createdRequestAnswers },
  },
];

outcomeUnknownCases(
  stateChangingPolicyCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke));
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);
