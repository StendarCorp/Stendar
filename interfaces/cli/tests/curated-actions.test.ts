import { Writable } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { actionListContract } from '@stendar/control/actions/operations';
import { registerActionsCommands } from '../src/integration/curated-actions.js';
import { failureEnvelope } from './failure-envelope.js';
import { checkWith, failingAt, outcomeUnknownCases } from './outcome-unknown.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const actionId = `act_${'7'.repeat(32)}`;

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

const connection = (
  invoke: CuratedConnection['invoke'],
  overrides: Partial<CuratedConnection> = {},
): CuratedConnection => ({
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => ({
    kind: 'challenge',
    challengeId: 'fresh-challenge',
    challenge: 'Y2hhbGxlbmdl',
  }),
  decisionSignature: () => 'decision-signature',
  lastRequestId: () => undefined,
  reply: withoutReplies,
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

const run = async (argv: readonly string[], client: CuratedConnection) => {
  const result = runtime(client);
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number; secretFd?: number | undefined } = {};
  registerActionsCommands(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.secretFd = prepared.secretFd;
      outcome.exitCode = await executeCuratedCommand(prepared.command, result.value);
    });
  });
  await program.parseAsync([...argv], { from: 'user' });
  return { ...result, ...outcome };
};

const hold = (version: number) => ({
  kind: 'hold',
  held: false,
  version,
  setByHumanId: null,
  recordedAt: null,
});

describe('curated actions and restart-hold commands', () => {
  it('actions list passes only the given filters to action.list and exits zero on listed', async () => {
    const invoke = vi.fn(async () => ({ kind: 'listed', actions: [], nextCursor: null }));

    const filtered = await run(
      ['actions', 'list', '--state', 'scheduled', '--limit', '5', '--secret-fd', '4'],
      connection(invoke),
    );

    expect(filtered.exitCode).toBe(0);
    expect(filtered.secretFd).toBe(4);
    expect(invoke).toHaveBeenCalledWith('action.list', { states: ['scheduled'], limit: 5 });
    expect(JSON.parse(filtered.stdout.value())).toEqual({
      kind: 'listed',
      actions: [],
      nextCursor: null,
    });

    const unfiltered = await run(['actions', 'list'], connection(invoke));

    expect(unfiltered.exitCode).toBe(0);
    expect(invoke).toHaveBeenLastCalledWith('action.list', {});
  });

  it('actions list passes state values and the cursor through unchanged for the contract to validate', async () => {
    const invoke = vi.fn(async () => ({ kind: 'invalid-request' }));

    const result = await run(
      ['actions', 'list', '--state', 'scheduled', 'not-a-state', '--cursor', 'opaque.cursor'],
      connection(invoke),
    );

    expect(invoke).toHaveBeenCalledWith('action.list', {
      states: ['scheduled', 'not-a-state'],
      cursor: 'opaque.cursor',
    });
    expect(result.exitCode).toBe(2);
  });

  it('actions list exits with rejection status on a kind action.list calls refused, even when the answer also says accepted', async () => {
    const invoke = vi.fn(async () => ({ kind: 'invalid-request', accepted: true }));

    const result = await run(['actions', 'list'], connection(invoke));

    expect(actionListContract.resultOutcomes).toMatchObject({
      outcomes: { 'invalid-request': 'refused' },
    });
    expect(result.exitCode).toBe(2);
  });

  it('actions show reads the named action and exits with rejection status on unknown', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unknown' }));

    const result = await run(['actions', 'show', actionId], connection(invoke));

    expect(invoke).toHaveBeenCalledWith('action.read', { actionId });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout.value())).toEqual(failureEnvelope({ kind: 'unknown' }));
  });

  it('actions cancel sends one fresh durable identity in both the input and the invocation and exits zero on stopped', async () => {
    const invoke = vi.fn(async () => ({
      kind: 'stopped',
      request: { id: `acr_${'8'.repeat(32)}`, state: 'stopped' },
      action: { id: actionId, state: 'cancelled' },
      replayed: false,
    }));

    const result = await run(['actions', 'cancel', actionId], connection(invoke));

    expect(result.exitCode).toBe(0);
    expect(invoke).toHaveBeenCalledTimes(1);
    const [operationId, input, identity] = invoke.mock.calls[0] as unknown as [
      string,
      {
        readonly idempotencyKey: string;
        readonly callerRequestId: string;
        readonly actionId: string;
      },
      { readonly idempotencyKey: string; readonly callerRequestId: string },
    ];
    expect(operationId).toBe('action.cancel');
    expect(input.actionId).toBe(actionId);
    expect(input.idempotencyKey).toMatch(/^action-cancel-[0-9a-f]{32}$/u);
    expect(input.callerRequestId).toMatch(/^cli-[0-9a-f]{32}$/u);
    expect(identity).toEqual({
      idempotencyKey: input.idempotencyKey,
      callerRequestId: input.callerRequestId,
    });

    await run(['actions', 'cancel', actionId], connection(invoke));
    const [, repeated] = invoke.mock.calls[1] as unknown as [
      string,
      { readonly idempotencyKey: string },
    ];
    expect(repeated.idempotencyKey).not.toBe(input.idempotencyKey);
  });

  it('restart-hold show reads the hold and exits zero on hold', async () => {
    const invoke = vi.fn(async () => hold(0));

    const result = await run(['restart-hold', 'show'], connection(invoke));

    expect(invoke).toHaveBeenCalledWith('action.restart-hold.read', {});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.value())).toEqual(hold(0));
  });

  it('restart-hold set --on sets the hold against the version it just read and exits zero on set', async () => {
    const invoked: string[] = [];
    const invoke = vi.fn(async (operationId: string) => {
      invoked.push(operationId);
      return operationId === 'action.restart-hold.read'
        ? hold(3)
        : { kind: 'set', hold: { held: true, version: 4 } };
    });

    const result = await run(['restart-hold', 'set', '--on'], connection(invoke));

    expect(invoked).toEqual(['action.restart-hold.read', 'action.restart-hold.set']);
    expect(invoke).toHaveBeenLastCalledWith('action.restart-hold.set', {
      expectedVersion: 3,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.value())).toEqual({
      kind: 'set',
      hold: { held: true, version: 4 },
    });
  });

  it('restart-hold set --off clears the hold through the clear operation and exits zero on cleared', async () => {
    const cleared = { kind: 'cleared', hold: { held: false, version: 2 } };
    const invoke = vi.fn(async (operationId: string) =>
      operationId === 'action.restart-hold.read' ? hold(1) : cleared,
    );

    const result = await run(['restart-hold', 'set', '--off'], connection(invoke));

    expect(invoke).toHaveBeenLastCalledWith('action.restart-hold.clear', {
      expectedVersion: 1,
    });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.value())).toEqual(cleared);
  });

  it('restart-hold set --off clears the hold through the clear operation and reports a version conflict with rejection status', async () => {
    const conflict = { kind: 'version_conflict', hold: { held: true, version: 2 } };
    const invoke = vi.fn(async (operationId: string) =>
      operationId === 'action.restart-hold.read' ? hold(1) : conflict,
    );

    const result = await run(['restart-hold', 'set', '--off'], connection(invoke));

    expect(invoke).toHaveBeenLastCalledWith('action.restart-hold.clear', {
      expectedVersion: 1,
    });
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout.value())).toEqual(failureEnvelope(conflict));
  });

  it('restart-hold set never sets the hold when the read does not return a hold', async () => {
    const invoke = vi.fn(async (operationId: string) => ({
      kind: 'operation-unavailable',
      operationId,
    }));

    const result = await run(['restart-hold', 'set', '--on'], connection(invoke));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({
        kind: 'operation-unavailable',
        operationId: 'action.restart-hold.read',
      }),
    );
  });

  it('restart-hold set treats a hold without an integer version as malformed and never sets it', async () => {
    const invoke = vi.fn(async () => ({ kind: 'hold', held: false, version: '3' }));

    const result = await run(['restart-hold', 'set', '--on'], connection(invoke));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
  });

  it('rejects an action result carrying a secret field without printing it', async () => {
    const secret = 'stendar_actions_secret';
    const result = await run(
      ['actions', 'show', actionId],
      connection(async () => ({ kind: 'visible', action: { id: actionId, secret } })),
    );

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout.value())).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
    expect(result.stdout.value()).not.toContain(secret);
    expect(result.stderr.value()).not.toContain(secret);
  });

  it('rejects restart-hold set without exactly one of --on or --off, and a non-integer list limit, before connecting', async () => {
    const connected = vi.fn();
    const parse = async (argv: readonly string[]) => {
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
      return { exitCode, stdout: output.value(), stderr: errors.value() };
    };

    for (const argv of [
      ['restart-hold', 'set', '--on', '--off'],
      ['restart-hold', 'set'],
    ]) {
      const parsed = await parse(argv);
      expect({ exitCode: parsed.exitCode, stderr: parsed.stderr }).toEqual({
        exitCode: 2,
        stderr: 'Choose exactly one of --on or --off.\n',
      });
      expect(JSON.parse(parsed.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
    }
    const limited = await parse(['actions', 'list', '--limit', 'five']);
    expect({ exitCode: limited.exitCode, stderr: limited.stderr }).toEqual({
      exitCode: 2,
      stderr: '--limit must be a non-negative integer.\n',
    });
    expect(JSON.parse(limited.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(connected).not.toHaveBeenCalled();
  });
});

const stateChangingActionsCommands = [
  {
    command: 'actions cancel',
    argv: ['actions', 'cancel', actionId],
    write: 'action.cancel',
    next: checkWith(`stendar actions show ${actionId}`),
    answers: {},
  },
  {
    command: 'restart-hold set --on',
    argv: ['restart-hold', 'set', '--on'],
    write: 'action.restart-hold.set',
    next: checkWith('stendar restart-hold show'),
    answers: { 'action.restart-hold.read': hold(3) },
  },
  {
    command: 'restart-hold set --off',
    argv: ['restart-hold', 'set', '--off'],
    write: 'action.restart-hold.clear',
    next: checkWith('stendar restart-hold show'),
    answers: { 'action.restart-hold.read': hold(3) },
  },
];

outcomeUnknownCases(
  stateChangingActionsCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke));
    return {
      exitCode: result.exitCode,
      stdout: result.stdout.value(),
      stderr: result.stderr.value(),
      writeKeys: daemon.writeKeys,
    };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);
