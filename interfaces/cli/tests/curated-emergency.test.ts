import { Writable } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { registerEmergencyCommands } from '../src/integration/curated-emergency.js';
import { failureEnvelope } from './failure-envelope.js';
import { disclosureFailure, invocationRejected, repliesOf } from './runtime-refusals.js';
import {
  checkWith,
  createdRequestAnswers,
  createdRequestBeginAnswers,
  createdRequestId,
  decideCreatedRequest,
  failingAt,
  lostRequest,
  repeatedByDesign,
  outcomeUnknownCases,
} from './outcome-unknown.js';
import { matching } from '../../../tests/matchers.js';
import { CONTROL_CHANGE_SAME_TERMS_OPERATION } from '@stendar/control/authority/control-changes';
import { requestedByAgent } from './request-requester-fixture.js';
import { unusedClient } from './checked-client.js';

const requestId = `ccr_${'e'.repeat(32)}`;
const revisionDigest = 'e'.repeat(64);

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
    throw new Error('emergency commands never use the fresh challenge path');
  },
  decisionSignature: () => 'decision-signature',
  lastRequestId: () => undefined,
  reply: repliesOf(invoke),
  sessionProof: (methodId, _payload, proofRequestId) => ({
    runtimeInstanceId: 'runtime-1',
    sessionId: 'session-1',
    use: { kind: 'method', methodId },
    payloadDigest: 'a'.repeat(64),
    requestId: proofRequestId,
    clientTimestamp: '2026-10-11T12:00:30.000Z',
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
  registerEmergencyCommands(program, (command, prepare) => {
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

const previewed = (sameTerms: unknown = null) => ({ kind: 'previewed', sameTerms });

const createAnswering = (created: unknown) =>
  world((operationId) =>
    operationId === CONTROL_CHANGE_SAME_TERMS_OPERATION ? previewed() : created,
  );

const grantWorld = (
  assignment: unknown,
  decision: unknown = { kind: 'decided' },
  sameTerms: unknown = null,
) =>
  world((operationId) => {
    if (operationId === CONTROL_CHANGE_SAME_TERMS_OPERATION) return previewed(sameTerms);
    if (operationId === 'authority.control-change.create') return createdRequest(assignment);
    if (operationId === 'authority.decision.begin') return decisionBegun;
    if (operationId === 'authority.decision.accept') return decision;
    throw new Error(`unexpected operation ${operationId}`);
  });

describe('stendar emergency authority', () => {
  it('creates the grant request and accepts it in the same session when it is assigned to the session human', async () => {
    const granted = grantWorld(assignedTo('human-1'), {
      kind: 'decided',
      outcome: 'accepted',
      credentialId: null,
    });

    const result = await run(
      ['emergency', 'authority', '--capability', 'resume', '--scope', 'global'],
      granted.client,
    );

    expect(result.exitCode).toBe(0);
    expect(granted.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    const [, create, , decide] = granted.calls;
    expect(create?.input).toEqual({
      idempotencyKey: matching.stringMatching(/^emergency-authority-[0-9a-f]{32}$/u),
      callerRequestId: matching.stringMatching(/^cli-[0-9a-f]{32}$/u),
      proposal: {
        kind: 'grant_emergency_authority',
        capability: 'resume',
        scope: { kind: 'global' },
      },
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
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'emergency-authority-granted',
      requestId,
      capability: 'resume',
      scope: { kind: 'global' },
    });
  });

  it('reports pending with the exact route command and never begins a decision when the request is unassigned', async () => {
    const pending = grantWorld(null);

    const result = await run(
      ['emergency', 'authority', '--capability', 'stop', '--scope', 'global'],
      pending.client,
    );

    expect(result.exitCode).toBe(0);
    expect(pending.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'emergency-authority-pending', requestId });
    expect(result.stderr).toBe(
      'Emergency authority is pending. Configure a route with: stendar routes set global --primary self\n',
    );
  });

  it('reports pending for the assigned human and never begins a decision when another human holds the assignment', async () => {
    const pending = grantWorld(assignedTo('human-2'));

    const result = await run(
      ['emergency', 'authority', '--capability', 'resume', '--scope', 'global'],
      pending.client,
    );

    expect(result.exitCode).toBe(0);
    expect(pending.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'emergency-authority-pending', requestId });
    expect(result.stderr).toBe('Emergency authority is pending for the assigned human.\n');
  });

  it('prints a refused create result and exits 2 without beginning a decision', async () => {
    const refused = createAnswering({ kind: 'rejected', reason: 'invalid-request' });

    const result = await run(
      ['emergency', 'authority', '--capability', 'resume', '--scope', 'global'],
      refused.client,
    );

    expect(result.exitCode).toBe(2);
    expect(refused.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'rejected', reason: 'invalid-request' }),
    );
  });

  it('prints a refused decision and exits 2 without claiming the grant', async () => {
    const refused = world((operationId) => {
      if (operationId === CONTROL_CHANGE_SAME_TERMS_OPERATION) return previewed();
      if (operationId === 'authority.control-change.create') {
        return createdRequest(assignedTo('human-1'));
      }
      if (operationId === 'authority.decision.begin') return { kind: 'forbidden' };
      throw new Error(`unexpected operation ${operationId}`);
    });

    const result = await run(
      ['emergency', 'authority', '--capability', 'stop', '--scope', 'global'],
      refused.client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'forbidden' }));
  });

  it.each([
    ['a non-record create result', 'accepted'],
    ['an accepted create result without a request', { kind: 'accepted' }],
    [
      'an accepted request without an identifier',
      { kind: 'accepted', request: { assignment: null } },
    ],
    [
      'an accepted request with an unreadable assignment',
      { kind: 'accepted', request: { id: requestId, assignment: { version: 'one' } } },
    ],
  ])('exits 3 as a malformed runtime response for %s', async (_case, created) => {
    const broken = createAnswering(created);

    const result = await run(
      ['emergency', 'authority', '--capability', 'stop', '--scope', 'global'],
      broken.client,
    );

    expect(result.exitCode).toBe(3);
    expect(broken.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
  });

  it('exits 3 as a malformed runtime response when the decision material cannot be read', async () => {
    const broken = grantWorld({ version: 2, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 });

    const result = await run(
      ['emergency', 'authority', '--capability', 'stop', '--scope', 'global'],
      broken.client,
    );

    expect(result.exitCode).toBe(3);
    expect(broken.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
  });
});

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

const scopeMessage =
  '--scope must be global, workspace:<id>, connector:<bindingId>, or self:<agent|automation>:<principalId>.\n';

describe('stendar emergency scope text', () => {
  it.each([
    ['global', { kind: 'global' }],
    ['workspace:ws-main', { kind: 'workspace', workspaceId: 'ws-main' }],
    ['connector:binding.venue-1', { kind: 'connector', bindingId: 'binding.venue-1' }],
    [
      'self:automation:nightly:runner',
      { kind: 'self', principalKind: 'automation', principalId: 'nightly:runner' },
    ],
    ['self:agent:agent-7', { kind: 'self', principalKind: 'agent', principalId: 'agent-7' }],
  ])('stop sends the scope text %s as its emergency scope object', async (text, scope) => {
    const stopped = world(() => ({
      kind: 'stopped',
      restrictionId: `emr_${'1'.repeat(32)}`,
      scopeKey: 'scope-key',
      cancelledActionIds: [],
      coversUnlistedActions: false,
      replayed: false,
    }));

    const result = await run(['emergency', 'stop', '--scope', text], stopped.client);

    expect(result.exitCode).toBe(0);
    expect(stopped.calls).toHaveLength(1);
    expect(stopped.calls[0]?.operationId).toBe('authority.emergency.stop');
    expect(stopped.calls[0]?.input).toMatchObject({ scope });
  });

  it.each([
    'nowhere',
    'Global',
    'workspace:',
    'connector:',
    'self:agent:',
    'self:agent',
    'self:human:alice',
  ])('rejects the scope text %s with exit 2 before connecting', async (text) => {
    const result = await parseWithoutConnecting(['emergency', 'stop', '--scope', text]);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(result.stderr).toBe(scopeMessage);
    expect(result.connected).not.toHaveBeenCalled();
  });

  it('rejects an unknown scope for emergency authority before connecting', async () => {
    const result = await parseWithoutConnecting([
      'emergency',
      'authority',
      '--capability',
      'stop',
      '--scope',
      'nowhere',
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(scopeMessage);
    expect(result.connected).not.toHaveBeenCalled();
  });
});

describe('stendar emergency stop and resume durability', () => {
  it.each([
    [
      'stop',
      'authority.emergency.stop',
      /^emergency-stop-[0-9a-f]{32}$/u,
      {
        kind: 'stopped',
        cancelledActionIds: [],
        coversUnlistedActions: false,
        replayed: false,
      },
    ],
    [
      'resume',
      'authority.emergency.resume',
      /^emergency-resume-[0-9a-f]{32}$/u,
      { kind: 'resumed' },
    ],
  ])(
    '%s sends one fresh idempotency key and request id in both the input and the durable identity',
    async (subcommand, operationId, keyPattern, response) => {
      const durable = world(() => ({
        ...response,
        restrictionId: `emr_${'2'.repeat(32)}`,
        scopeKey: 'workspace-key',
      }));

      const first = await run(
        ['emergency', subcommand, '--scope', 'workspace:ws-main'],
        durable.client,
      );
      await run(['emergency', subcommand, '--scope', 'workspace:ws-main'], durable.client);

      expect(first.exitCode).toBe(0);
      expect(JSON.parse(first.stdout)).toMatchObject(response);
      expect(durable.calls.map((call) => call.operationId)).toEqual([operationId, operationId]);
      const [firstCall, secondCall] = durable.calls;
      const input = firstCall?.input as {
        readonly idempotencyKey: string;
        readonly callerRequestId: string;
      };
      expect(input).toEqual({
        idempotencyKey: matching.stringMatching(keyPattern),
        callerRequestId: matching.stringMatching(/^cli-[0-9a-f]{32}$/u),
        scope: { kind: 'workspace', workspaceId: 'ws-main' },
      });
      expect(firstCall?.identity).toEqual({
        idempotencyKey: input.idempotencyKey,
        callerRequestId: input.callerRequestId,
      });
      expect(secondCall?.input).not.toMatchObject({ idempotencyKey: input.idempotencyKey });
    },
  );

  it.each(['stop', 'resume'])(
    '%s of the self scope of an agent the runtime does not know prints the unknown refusal, names the unknown agent on stderr, and exits 2',
    async (subcommand) => {
      const refused = world(() => ({ kind: 'unknown' }));

      const result = await run(
        ['emergency', subcommand, '--scope', 'self:agent:agent-typo'],
        refused.client,
      );

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown' }));
      expect(result.stderr).toBe(
        'Unknown agent agent-typo: the runtime has no identity record for it. Check the ID and run the command again.\n',
      );
    },
  );

  it('resume prints a not_stopped refusal, names the command that lists active stops on stderr, and exits 2', async () => {
    const refused = world(() => ({ kind: 'not_stopped' }));

    const result = await run(['emergency', 'resume', '--scope', 'global'], refused.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'not_stopped' }));
    expect(result.stderr).toBe(
      'No emergency stop is active at scope global, so there is nothing to resume. See the active stops with:\n  stendar emergency list\n',
    );
  });

  it.each([
    ['stop', 'global', 'global'],
    ['resume', 'global', 'global'],
    ['stop', 'connector:binding-a', 'connector:binding-a'],
    ['resume', 'self:agent:agent-7', 'self:agent:agent-7'],
    ['stop', 'workspace:team a', "'workspace:team a'"],
  ])(
    '%s at scope %s that the daemon forbids prints the forbidden refusal, names the emergency authority command for that capability and scope on stderr, and exits 2',
    async (capability, scope, shellScope) => {
      const refused = world(() => ({ kind: 'forbidden' }));

      const result = await run(['emergency', capability, '--scope', scope], refused.client);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'forbidden' }));
      expect(result.stderr).toBe(
        `You hold no emergency ${capability} authority that covers scope ${scope}, so Stendar refused the ${capability}. Nobody holds emergency authority by default, the first human included. Get it, then run the ${capability} again:\n  stendar emergency authority --capability ${capability} --scope ${shellScope}\n`,
      );
    },
  );

  it.each(['stop', 'resume'])(
    '%s whose idempotency key the daemon already holds prints the rejection, names the command that lists active stops before any new run on stderr, and exits 2',
    async (subcommand) => {
      const rejection = { kind: 'rejected', reason: 'idempotency-mismatch' };
      const refused = world(() => rejection);

      const result = await run(['emergency', subcommand, '--scope', 'global'], refused.client);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejection));
      expect(result.stderr).toBe(
        `Stendar refused the ${subcommand} because its request key was already used, so nothing changed. See the active stops with:\n  stendar emergency list\nIf you still want to ${subcommand} scope global after that, run the ${subcommand} again. Each run sends a new key.\n`,
      );
    },
  );

  it('stop whose repeat the daemon answers with needs_new_stop says that no stop is in force at the scope, and exits 2', async () => {
    const lifted = { kind: 'needs_new_stop', scopeKey: 'global' };
    const refused = world(() => lifted);

    const result = await run(['emergency', 'stop', '--scope', 'global'], refused.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(lifted));
    expect(result.stderr).toBe(
      'Stendar had already taken this stop, and scope global was resumed since. This run changed nothing, and no stop is in force at that scope itself. Each run of stendar emergency stop sends a new stop. See the active stops with:\n  stendar emergency list\n',
    );
  });

  it.each(['stop', 'resume'])(
    '%s of a workspace scope the daemon answers unknown for prints the unknown refusal, asks on stderr to check the scope, and exits 2',
    async (subcommand) => {
      const refused = world(() => ({ kind: 'unknown' }));

      const result = await run(
        ['emergency', subcommand, '--scope', 'workspace:ws-typo'],
        refused.client,
      );

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown' }));
      expect(result.stderr).toBe(
        'Stendar answered unknown for scope workspace:ws-typo, so nothing changed. Check the scope and run the command again.\n',
      );
    },
  );

  it('writes the refusal explanation to stderr only after the result reaches stdout', async () => {
    const refused = world(() => ({ kind: 'forbidden' }));
    const writes: string[] = [];
    const recording = (stream: string) =>
      new Writable({
        write(_chunk, _encoding, done) {
          writes.push(stream);
          done();
        },
      });
    const runtime: CuratedRuntime = {
      stdout: recording('stdout'),
      stderr: recording('stderr'),
      connect: () => refused.client,
      writeDescriptor: () => undefined,
    };

    const exitCode = await executeCuratedCommand(
      { kind: 'emergency-stop', scope: { kind: 'global' } },
      runtime,
    );

    expect(exitCode).toBe(2);
    expect(writes.at(0)).toBe('stdout');
    expect(writes.at(-1)).toBe('stderr');
    expect(writes.indexOf('stderr')).toBeGreaterThan(writes.lastIndexOf('stdout'));
  });

  it('stop that the daemon could not record says that it stopped nothing and that earlier stops hold, and exits 2', async () => {
    const lost = { kind: 'nothing_recorded', scopeKey: 'global' };
    const refused = world(() => lost);

    const result = await run(['emergency', 'stop', '--scope', 'global'], refused.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(lost));
    expect(result.stderr).toBe(
      'Stendar could not record this stop, so it stopped nothing. A stop that was already in force still holds. Try again. If it keeps failing, run stendar daemon stop to keep everything from starting, and cancel open orders at the exchange.\n',
    );
  });

  it.each([
    ['a failure after it may have recorded the stop', disclosureFailure],
    ['an answer that was refused on its way out', invocationRejected('OUTPUT_INVALID')],
  ])(
    'stop that the daemon answers with %s says that it may be in force and how to check, and exits 6',
    async (_case, answer) => {
      const unclear = world(() => answer);

      const result = await run(['emergency', 'stop', '--scope', 'global'], unclear.client);

      expect(result.exitCode).toBe(6);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(answer));
      expect(result.stderr).toBe(
        'Stendar does not know whether it recorded this stop, so it may be in force. Check with stendar emergency list. If that fails too, run stendar daemon stop, then stendar daemon start, and check again. If the stop is not listed, send the stop again. Approved work can start before that.\n',
      );
    },
  );

  it.each([
    ['an answer without a kind', { detail: 'no kind' }],
    ['a refusal that is not in the contract', { kind: 'forbidden', reason: 'not-in-the-contract' }],
    ['a stop without the facts of a stop', { kind: 'stopped' }],
  ])(
    'stop that the daemon answers with %s prints an unknown outcome in place of that answer, and exits 6',
    async (_case, answer) => {
      const unclear = world(() => answer);

      const result = await run(['emergency', 'stop', '--scope', 'global'], unclear.client);

      expect(result.exitCode).toBe(6);
      expect(JSON.parse(result.stdout)).toMatchObject({
        result: {
          kind: 'outcome-unknown',
          code: 'MALFORMED_RESPONSE',
          operationId: 'authority.emergency.stop',
        },
      });
      expect(result.stderr).toContain(
        'Stendar does not know whether it recorded this stop, so it may be in force. Check with stendar emergency list.',
      );
    },
  );

  it.each([
    ['resume', { kind: 'resumed' }],
    ['revoke-authority', { kind: 'forbidden', reason: 'not-in-the-contract' }],
  ])(
    '%s exits 3 when the daemon answers with a kind it knows and facts that do not fit it',
    async (subcommand, odd) => {
      const answered = world(() => odd);

      const result = await run(
        [
          'emergency',
          subcommand,
          ...(subcommand === 'resume' ? [] : ['--capability', 'resume']),
          '--scope',
          'global',
        ],
        answered.client,
      );

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(odd));
    },
  );

  it('stop that the daemon rejects before it handles it says that it stopped nothing, and exits 2', async () => {
    const rejection = invocationRejected('INPUT_INVALID');
    const refused = world(() => rejection);

    const result = await run(['emergency', 'stop', '--scope', 'global'], refused.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejection));
    expect(result.stderr).toBe(
      'Stendar refused this stop with INPUT_INVALID, so it stopped nothing. A stop that was already in force still holds. Try again. If it keeps failing, run stendar daemon stop to keep everything from starting, and cancel open orders at the exchange.\n',
    );
  });
});

describe('stendar emergency revoke-authority', () => {
  it('sends the capability and scope with no holder, so the daemon revokes a grant the caller holds, prints the revoked count, and exits 0', async () => {
    const revoked = world(() => ({ kind: 'revoked', revokedCount: 1 }));

    const result = await run(
      ['emergency', 'revoke-authority', '--capability', 'resume', '--scope', 'connector:binding-a'],
      revoked.client,
    );

    expect(result.exitCode).toBe(0);
    expect(revoked.calls).toEqual([
      {
        operationId: 'authority.emergency.grant.revoke',
        input: { capability: 'resume', scope: { kind: 'connector', bindingId: 'binding-a' } },
        identity: undefined,
      },
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'revoked', revokedCount: 1 });
  });

  it('names the holder when --human gives another human', async () => {
    const revoked = world(() => ({ kind: 'revoked', revokedCount: 1 }));

    await run(
      [
        'emergency',
        'revoke-authority',
        '--capability',
        'stop',
        '--scope',
        'global',
        '--human',
        'human-2',
      ],
      revoked.client,
    );

    expect(revoked.calls.map((call) => call.input)).toEqual([
      { capability: 'stop', scope: { kind: 'global' }, holderHumanId: 'human-2' },
    ]);
  });

  it('prints none_active, names the command that lists grants on stderr, and exits 2 when the caller holds no active grant with those terms', async () => {
    const none = world(() => ({ kind: 'none_active' }));

    const result = await run(
      ['emergency', 'revoke-authority', '--capability', 'stop', '--scope', 'global'],
      none.client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'none_active' }));
    expect(result.stderr).toBe(
      'You hold no active emergency stop authority at scope global, so nothing was revoked. See the active grants with:\n  stendar emergency list\n',
    );
  });

  it('names the command that lists grants on stderr when --human gives the session human, who holds no active grant with those terms', async () => {
    const none = world(() => ({ kind: 'none_active' }));

    const result = await run(
      [
        'emergency',
        'revoke-authority',
        '--capability',
        'stop',
        '--scope',
        'global',
        '--human',
        'human-1',
      ],
      none.client,
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(
      'You hold no active emergency stop authority at scope global, so nothing was revoked. See the active grants with:\n  stendar emergency list\n',
    );
  });

  it('names the other human on stderr without list advice when --human gives a holder with no active grant', async () => {
    const none = world(() => ({ kind: 'none_active' }));

    const result = await run(
      [
        'emergency',
        'revoke-authority',
        '--capability',
        'resume',
        '--scope',
        'connector:binding-a',
        '--human',
        'human-2',
      ],
      none.client,
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(
      'Human human-2 holds no active emergency resume authority at scope connector:binding-a, so nothing was revoked.\n',
    );
  });
});

describe('stendar emergency list', () => {
  it('reads the restrictions and grants with an empty input and prints them', async () => {
    const listing = {
      kind: 'emergency',
      restrictions: [
        {
          restrictionId: `emr_${'3'.repeat(32)}`,
          scopeKey: 'global',
          scope: { kind: 'global' },
          stoppedAt: '2026-10-11T12:00:00.000Z',
        },
      ],
      grants: [{ grantId: `emg_${'4'.repeat(32)}`, capability: 'resume', scopeKey: 'global' }],
      selfStop: null,
    };
    const listed = world(() => listing);

    const result = await run(['emergency', 'list'], listed.client);

    expect(result.exitCode).toBe(0);
    expect(listed.calls).toEqual([
      { operationId: 'authority.emergency.list', input: {}, identity: undefined },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(listing);
  });
});

const selfStopSetting = (enabled: boolean, version: number) => ({
  principalKind: 'agent',
  principalId: 'agent-7',
  enabled,
  version,
});

const selfStopWorld = (responses: readonly unknown[]) => {
  const queue = [...responses];
  return world((operationId) => {
    if (
      operationId !== 'authority.emergency.self-stop.enable' &&
      operationId !== 'authority.emergency.self-stop.disable'
    ) {
      throw new Error(`unexpected operation ${operationId}`);
    }
    return queue.shift();
  });
};

describe('stendar emergency self-stop', () => {
  it('prints the unknown refusal, names the unknown automation on stderr, and exits 2 when the runtime does not know the principal', async () => {
    const configured = selfStopWorld([{ kind: 'unknown' }]);

    const result = await run(
      [
        'emergency',
        'self-stop',
        '--principal-kind',
        'automation',
        '--principal-id',
        'automation-typo',
        '--disable',
      ],
      configured.client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown' }));
    expect(result.stderr).toBe(
      'Unknown automation automation-typo: the runtime has no identity record for it. Check the ID and run the command again.\n',
    );
    expect(configured.calls).toHaveLength(1);
  });

  it('prints a runtime disclosure failure without naming an unknown principal and exits 2', async () => {
    const failure = {
      revision: 'disclosure-failure.v1',
      kind: 'disclosure-failure',
      code: 'DISCLOSURE_FAILED',
      diagnosticReference: 'diagnostic-1',
      trace: {
        revision: 'trace-correlation.v1',
        kind: 'trace-correlation',
        traceId: 't',
        requestId: 'r',
      },
    };
    const configured = selfStopWorld([failure]);

    const result = await run(
      [
        'emergency',
        'self-stop',
        '--principal-kind',
        'agent',
        '--principal-id',
        'agent-7',
        '--disable',
      ],
      configured.client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(failure));
    expect(result.stderr).toBe('');
  });

  it('retries once at the returned version when no expected version was given and the first write conflicts', async () => {
    const configured = selfStopWorld([
      { kind: 'version_conflict', setting: selfStopSetting(true, 4) },
      { kind: 'set', setting: selfStopSetting(false, 5) },
    ]);

    const result = await run(
      [
        'emergency',
        'self-stop',
        '--principal-kind',
        'agent',
        '--principal-id',
        'agent-7',
        '--disable',
      ],
      configured.client,
    );

    expect(result.exitCode).toBe(0);
    expect(configured.calls.map((call) => [call.operationId, call.input])).toEqual([
      [
        'authority.emergency.self-stop.disable',
        { principalKind: 'agent', principalId: 'agent-7', expectedVersion: 0 },
      ],
      [
        'authority.emergency.self-stop.disable',
        { principalKind: 'agent', principalId: 'agent-7', expectedVersion: 4 },
      ],
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'set',
      setting: selfStopSetting(false, 5),
    });
  });

  it('prints the conflict and exits 2 without retrying when the caller gave an expected version', async () => {
    const conflict = { kind: 'version_conflict', setting: selfStopSetting(false, 4) };
    const configured = selfStopWorld([conflict]);

    const result = await run(
      [
        'emergency',
        'self-stop',
        '--principal-kind',
        'agent',
        '--principal-id',
        'agent-7',
        '--enable',
        '--expected-version',
        '2',
      ],
      configured.client,
    );

    expect(result.exitCode).toBe(2);
    expect(configured.calls.map((call) => [call.operationId, call.input])).toEqual([
      [
        'authority.emergency.self-stop.enable',
        { principalKind: 'agent', principalId: 'agent-7', expectedVersion: 2 },
      ],
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(conflict));
    expect(result.stderr).toBe(
      'The self-stop setting of agent agent-7 is disabled at version 4, not version 2, so nothing changed. To change it from version 4, run:\n  stendar emergency self-stop --principal-kind agent --principal-id agent-7 --enable --expected-version 4\n',
    );
  });

  it('says nothing needs to change when a version conflict shows the setting already in the requested state', async () => {
    const conflict = { kind: 'version_conflict', setting: selfStopSetting(true, 4) };
    const configured = selfStopWorld([conflict]);

    const result = await run(
      [
        'emergency',
        'self-stop',
        '--principal-kind',
        'agent',
        '--principal-id',
        'agent-7',
        '--enable',
        '--expected-version',
        '2',
      ],
      configured.client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(conflict));
    expect(result.stderr).toBe(
      'The self-stop setting of agent agent-7 is enabled at version 4, not version 2, so nothing changed. It is already enabled, so there is nothing to change.\n',
    );
  });

  it('retries at most once and exits 2 when the retry also conflicts', async () => {
    const secondConflict = { kind: 'version_conflict', setting: selfStopSetting(false, 6) };
    const configured = selfStopWorld([
      { kind: 'version_conflict', setting: selfStopSetting(false, 5) },
      secondConflict,
    ]);

    const result = await run(
      [
        'emergency',
        'self-stop',
        '--principal-kind',
        'agent',
        '--principal-id',
        'agent-7',
        '--enable',
      ],
      configured.client,
    );

    expect(result.exitCode).toBe(2);
    expect(configured.calls.map((call) => [call.operationId, call.input])).toEqual([
      [
        'authority.emergency.self-stop.enable',
        { principalKind: 'agent', principalId: 'agent-7', expectedVersion: 0 },
      ],
      [
        'authority.emergency.self-stop.enable',
        { principalKind: 'agent', principalId: 'agent-7', expectedVersion: 5 },
      ],
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(secondConflict));
    expect(result.stderr).toBe(
      'The self-stop setting of agent agent-7 is disabled at version 6, not version 5, so nothing changed. To change it from version 6, run:\n  stendar emergency self-stop --principal-kind agent --principal-id agent-7 --enable --expected-version 6\n',
    );
  });

  it('exits 3 without retrying when a conflict carries no readable setting version', async () => {
    const configured = selfStopWorld([
      { kind: 'version_conflict', setting: { ...selfStopSetting(true, 0), version: '4' } },
    ]);

    const result = await run(
      [
        'emergency',
        'self-stop',
        '--principal-kind',
        'automation',
        '--principal-id',
        'agent-7',
        '--disable',
      ],
      configured.client,
    );

    expect(result.exitCode).toBe(3);
    expect(configured.calls).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
  });

  it.each([
    [['--enable', '--disable'], 'Choose exactly one of --enable or --disable.\n'],
    [[], 'Choose exactly one of --enable or --disable.\n'],
    [
      ['--enable', '--expected-version', '-1'],
      '--expected-version must be a non-negative integer.\n',
    ],
    [
      ['--enable', '--expected-version', 'two'],
      '--expected-version must be a non-negative integer.\n',
    ],
  ])('rejects self-stop options %j with exit 2 before connecting', async (extra, message) => {
    const result = await parseWithoutConnecting([
      'emergency',
      'self-stop',
      '--principal-kind',
      'agent',
      '--principal-id',
      'agent-7',
      ...extra,
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(message);
    expect(result.connected).not.toHaveBeenCalled();
  });

  it('rejects a principal kind other than agent or automation with exit 2 before connecting', async () => {
    const result = await parseWithoutConnecting([
      'emergency',
      'self-stop',
      '--principal-kind',
      'human',
      '--principal-id',
      'alice',
      '--enable',
    ]);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe('--principal-kind must be agent or automation.\n');
    expect(result.connected).not.toHaveBeenCalled();
  });
});

const selfStopAgain =
  'Run the same stendar emergency self-stop command again, because stendar emergency list does not show this setting to a human. Running it again asks only for the same setting.';

const stateChangingEmergencyCommands = [
  {
    command: 'emergency authority',
    argv: ['emergency', 'authority', '--capability', 'resume', '--scope', 'global'],
    write: 'authority.control-change.create',
    next: lostRequest(),
    answers: {},
  },
  {
    command: 'emergency authority, at its begin step',
    argv: ['emergency', 'authority', '--capability', 'resume', '--scope', 'global'],
    write: 'authority.decision.begin',
    next: decideCreatedRequest(createdRequestId),
    answers: createdRequestBeginAnswers,
  },
  {
    command: 'emergency authority, at its accept step',
    argv: ['emergency', 'authority', '--capability', 'resume', '--scope', 'global'],
    write: 'authority.decision.accept',
    next: decideCreatedRequest(createdRequestId),
    answers: createdRequestAnswers,
  },
  {
    command: 'emergency stop',
    argv: ['emergency', 'stop', '--scope', 'global'],
    write: 'authority.emergency.stop',
    next: repeatedByDesign(
      'Stendar does not know whether it recorded this stop, so it may be in force. Check with stendar emergency list. If that fails too, run stendar daemon stop, then stendar daemon start, and check again. If the stop is not listed, send the stop again.',
    ),
    answers: {},
  },
  {
    command: 'emergency resume',
    argv: ['emergency', 'resume', '--scope', 'global'],
    write: 'authority.emergency.resume',
    next: checkWith('stendar emergency list'),
    answers: {},
  },
  {
    command: 'emergency self-stop --enable',
    argv: [
      'emergency',
      'self-stop',
      '--principal-kind',
      'automation',
      '--principal-id',
      'automation-1',
      '--enable',
    ],
    write: 'authority.emergency.self-stop.enable',
    next: repeatedByDesign(selfStopAgain),
    answers: {},
  },
  {
    command: 'emergency self-stop --disable',
    argv: [
      'emergency',
      'self-stop',
      '--principal-kind',
      'automation',
      '--principal-id',
      'automation-1',
      '--disable',
    ],
    write: 'authority.emergency.self-stop.disable',
    next: repeatedByDesign(selfStopAgain),
    answers: {},
  },
];

outcomeUnknownCases(
  stateChangingEmergencyCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke));
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);
