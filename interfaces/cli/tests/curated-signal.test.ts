import { Writable } from 'node:stream';
import { ClientProtocolError } from '@stendar/client-protocol';
import { Effect, Exit } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  OperationReferenceSchema,
  TraceCorrelationSchema,
} from '@stendar/control/contracts/domain-envelopes';
import type { CuratedConnection } from '../src/integration/curated-support.js';
import type {
  MessagingConnection,
  MessagingRuntime,
} from '../src/integration/curated-messaging.js';
import { digest, lifecycle } from './owned-human-harness.js';
import { publishedOperation } from '../../../apps/local-runtime/tests/fixtures/redesign/published-operations.js';
import { matching } from '../../../tests/matchers.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const operationId = 'fixture.account.operation';
const identity = {
  idempotencyKey: 'fixture-idempotency-key',
  callerRequestId: 'cli-fixture-request',
};

const describedChange = () => ({
  contract: OperationReferenceSchema.parse({
    revision: 'operation-reference.v1',
    kind: 'operation-reference',
    operationId,
    contractVersion: 1,
    inputDigest: digest,
    outputDigest: digest,
    contractDigest: digest,
  }),
  artifact: {
    name: 'fixture',
    stateEffect: { kind: 'mutation' },
    lifecycle: lifecycle({
      kind: 'idempotency-binding',
      binding: 'principal-operation-key',
      mismatch: 'reject',
    }),
  },
});

const answer = {
  kind: 'normalized-result' as const,
  revision: 'normalized-invocation-result.v1' as const,
  output: { kind: 'changed', accepted: true },
  trace: TraceCorrelationSchema.parse({
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: 'trace_fixture',
    requestId: 'cli-fixture-request',
  }),
};

const latch = (): { readonly open: () => void; readonly opened: Promise<void> } => {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
};

let exits: number[];
let exited: Promise<number>;
let written: string[];

beforeEach(() => {
  exits = [];
  written = [];
  let settle: (code: number) => void = () => undefined;
  exited = new Promise((resolve) => {
    settle = resolve;
  });
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    const status = typeof code === 'number' ? code : -1;
    exits.push(status);
    settle(status);
    return undefined as never;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((text) => {
    written.push(String(text));
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const heldChange = async () => {
  vi.resetModules();
  const termination = await import('@stendar/control/resources/termination');
  const { exerciseOwnedHumanCommand } = await import('./owned-human-harness.js');
  const reached = latch();
  const reply = latch();
  const observed = exerciseOwnedHumanCommand({
    listener: {
      describe: describedChange,
      invoke: async () => {
        reached.open();
        await reply.opened;
        return answer;
      },
    },
    use: (connection: CuratedConnection) =>
      termination.exitingOnTermination(
        Effect.tryPromise({
          try: () => connection.invoke(operationId, {}, identity),
          catch: (cause) => cause,
        }),
      ),
  });
  return { reached: reached.opened, answer: reply.open, observed, termination };
};

const outcomeUnknownLines = (out: string): readonly unknown[] =>
  out
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line): unknown => JSON.parse(line))
    .filter(
      (line) =>
        typeof line === 'object' &&
        line !== null &&
        'result' in line &&
        typeof line.result === 'object' &&
        line.result !== null &&
        'kind' in line.result &&
        line.result.kind === 'outcome-unknown',
    );

describe('a curated change that a signal reaches after it was sent', () => {
  it('lets the sent change get its answer, writes the waiting line once, and exits with 130 once it is done', async () => {
    const held = await heldChange();
    await held.reached;

    process.emit('SIGINT', 'SIGINT');
    held.answer();
    const observed = await held.observed;
    const code = await exited;

    expect({
      answered: Exit.isSuccess(observed.exit) ? observed.exit.value : observed.exit,
      code,
      exits,
      waiting: written.filter((text) => text === `${held.termination.waitingText('SIGINT')}\n`)
        .length,
      unknown: outcomeUnknownLines(observed.out),
    }).toEqual({
      answered: answer.output,
      code: 130,
      exits: [130],
      waiting: 1,
      unknown: [],
    });
  });

  it('reports the change once as outcome unknown, naming the recovery check, when a second signal arrives before the answer', async () => {
    const held = await heldChange();
    await held.reached;

    process.emit('SIGTERM', 'SIGTERM');
    process.emit('SIGINT', 'SIGINT');
    const code = await exited;
    held.answer();
    const observed = await held.observed;

    expect({ code, unknown: outcomeUnknownLines(observed.out) }).toEqual({
      code: 143,
      unknown: [
        matching.objectContaining({
          result: matching.objectContaining({
            kind: 'outcome-unknown',
            operationId,
            idempotencyKey: identity.idempotencyKey,
          }),
        }),
      ],
    });
    expect(observed.err).toContain(
      `read it with: stendar operation-recover ${operationId} ${identity.idempotencyKey} --login. An answer of record-unknown does not show that it failed.`,
    );
  });
});

const channelId = `mch_${'c'.repeat(32)}`;

const lostDisconnect = async () => {
  vi.resetModules();
  const termination = await import('@stendar/control/resources/termination');
  const { runMessagingCommand } = await import('../src/integration/curated-messaging.js');
  const { beginChange } = await import('../src/integration/outcome-unknown.js');
  const out: string[] = [];
  const err: string[] = [];
  const connection: MessagingConnection = {
    session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
    lastRequestId: () => `req_${'1'.repeat(32)}`,
    client: unusedClient,
    capabilities: async () => ({ kind: 'capabilities' }),
    beginFreshChallenge: async () => ({
      kind: 'challenge',
      challengeId: 'challenge-1',
      challenge: 'AAAA',
    }),
    decisionSignature: () => 'signed',
    reply: withoutReplies,
    sessionProof: () => {
      throw new Error('a disconnect builds no session proof');
    },
    invoke: async (operation, input) => {
      if (operation === 'messaging.channel.disconnect') {
        const sent = beginChange({ operationId: operation }, () => undefined);
        sent.answered();
        const lost = new ClientProtocolError({
          status: 0,
          code: 'MALFORMED_RESPONSE',
          message: 'protocol response did not contain HTTP framing',
        });
        throw sent.lostAfter(lost) ?? lost;
      }
      if (typeof input === 'object' && input !== null && 'channelId' in input) {
        throw new Error('connect ECONNREFUSED');
      }
      return {
        kind: 'channels',
        channels: [
          {
            channelId,
            channelKind: 'telegram',
            state: 'active',
            version: 4,
            decisionSettings: { kind: 'notify' },
            pendingAccount: null,
            credentialReplaceRequestId: null,
          },
        ],
      };
    },
    wait: async () => {
      throw new Error('connect ECONNREFUSED');
    },
  };
  const runtime: MessagingRuntime = {
    stdout: { write: (text: string) => out.push(text) },
    stderr: new Writable({
      write(chunk, _encoding, done) {
        err.push(String(chunk));
        done();
      },
    }),
    connection,
    interactive: false,
    now: () => 0,
    lostReplyFollowMilliseconds: 30_000,
    readBotToken: () => Effect.die(new Error('a disconnect reads no token')),
    confirmSteps: () => Effect.succeed('confirmed'),
    pause: () =>
      Effect.sync(() => {
        process.emit('SIGINT', 'SIGINT');
      }).pipe(Effect.andThen(Effect.never)),
  };
  const result = await Effect.runPromise(
    termination.exitingOnTermination(
      Effect.exit(runMessagingCommand({ kind: 'messaging-telegram-disconnect' }, runtime)),
    ),
  );
  return { result, out: out.join(''), err: err.join('') };
};

describe('a curated change that got its answer before the command hung past the cleanup limit', () => {
  it('reports the change once as one that may have taken effect, naming the recovery check, and exits with 143', async () => {
    vi.resetModules();
    const termination = await import('@stendar/control/resources/termination');
    const { exerciseOwnedHumanCommand } = await import('./owned-human-harness.js');
    const reached = latch();
    const hung = latch();
    const observed = exerciseOwnedHumanCommand({
      listener: { describe: describedChange, invoke: async () => answer },
      use: (connection: CuratedConnection) =>
        termination.exitingOnTermination(
          Effect.tryPromise({
            try: () => connection.invoke(operationId, {}, identity),
            catch: (cause) => cause,
          }).pipe(
            Effect.andThen(Effect.sync(() => reached.open())),
            Effect.andThen(Effect.promise(() => hung.opened)),
          ),
        ),
    });
    await reached.opened;

    process.emit('SIGTERM', 'SIGTERM');
    const code = await exited;
    hung.open();
    const settled = await observed;

    expect({ code, unknown: outcomeUnknownLines(settled.out) }).toEqual({
      code: 143,
      unknown: [
        matching.objectContaining({
          result: matching.objectContaining({
            kind: 'outcome-unknown',
            operationId,
            code: 'STOPPED_AFTER_ANSWER',
          }),
        }),
      ],
    });
    expect(settled.err).toContain(
      'before the command finished, so the change may have taken effect.',
    );
    expect(settled.err).toContain(
      `read it with: stendar operation-recover ${operationId} ${identity.idempotencyKey} --login. An answer of record-unknown does not show that it failed.`,
    );
  }, 20_000);
});

describe('a Telegram disconnect whose reply was lost and that a signal reaches while it follows the channel', () => {
  it('reports the disconnect as unconfirmed with its check instead of as stopped, and exits with 130', async () => {
    const observed = await lostDisconnect();
    const code = await exited;
    const lines = observed.out
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line): unknown => JSON.parse(line));

    expect({
      result: Exit.isSuccess(observed.result) ? observed.result.value : observed.result,
      code,
      lines,
    }).toEqual({
      result: 6,
      code: 130,
      lines: [
        matching.objectContaining({
          result: matching.objectContaining({
            kind: 'disconnect-unconfirmed',
            operationId: 'messaging.channel.disconnect',
          }),
        }),
      ],
    });
    expect(observed.err).toContain(
      'so the change may still complete. Check whether it took effect with: stendar messaging status.',
    );
  });
});

const statementsIn = (err: string): readonly string[] =>
  err
    .split('\n')
    .filter((line) => /, so the change (?:may still complete|may have taken effect)\./u.test(line));

describe('a curated change whose answer arrived before the command hung past the cleanup limit', () => {
  it('reports the facts the command held when it sent that change, after the scope that named them ended', async () => {
    vi.resetModules();
    const termination = await import('@stendar/control/resources/termination');
    const { exerciseOwnedHumanCommand } = await import('./owned-human-harness.js');
    const { advising, knowing } = await import('../src/integration/outcome-unknown.js');
    const credentialId = `ncr_${'7'.repeat(32)}`;
    const reached = latch();
    const hung = latch();
    const observed = exerciseOwnedHumanCommand({
      listener: { describe: describedChange, invoke: async () => answer },
      use: (connection: CuratedConnection) =>
        termination.exitingOnTermination(
          knowing({ known: { kind: 'issued-credential', credentialId } })(
            Effect.tryPromise({
              try: () => connection.invoke(operationId, {}, identity),
              catch: (cause) => cause,
            }),
          ).pipe(
            Effect.andThen(Effect.sync(() => reached.open())),
            Effect.andThen(Effect.promise(() => hung.opened)),
            advising({
              advise: (unknown) =>
                unknown.known.kind === 'issued-credential'
                  ? { kind: 'issued-credential', credentialId: unknown.known.credentialId }
                  : { kind: 'unnamed-state' },
            }),
          ),
        ),
    });
    await reached.opened;

    process.emit('SIGTERM', 'SIGTERM');
    const code = await exited;
    hung.open();
    const settled = await observed;

    expect({ code, statements: statementsIn(settled.err) }).toEqual({
      code: 143,
      statements: [
        matching.stringContaining(
          `This command was issued credential ${credentialId}, and it may have stopped before it delivered that credential's secret`,
        ),
      ],
    });
  }, 20_000);

  it('names the request its answer created when the command hangs before it sends its next change', async () => {
    vi.resetModules();
    const termination = await import('@stendar/control/resources/termination');
    const { exerciseOwnedHumanCommand } = await import('./owned-human-harness.js');
    const { advising, knowing } = await import('../src/integration/outcome-unknown.js');
    const requestId = `ccr_${'1'.repeat(32)}`;
    const reached = latch();
    const hung = latch();
    const observed = exerciseOwnedHumanCommand({
      listener: { describe: describedChange, invoke: async () => answer },
      use: (connection: CuratedConnection) =>
        termination.exitingOnTermination(
          knowing({ known: { kind: 'lost-create', create: 'control-change' } })(
            Effect.tryPromise({
              try: () => connection.invoke(operationId, {}, identity),
              catch: (cause) => cause,
            }),
          ).pipe(
            Effect.andThen(
              knowing({ known: { kind: 'created-request', requestId } })(
                Effect.sync(() => reached.open()).pipe(
                  Effect.andThen(Effect.promise(() => hung.opened)),
                ),
              ),
            ),
            advising({
              advise: (unknown) =>
                unknown.known.kind === 'created-request'
                  ? { kind: 'created-request', requestId: unknown.known.requestId, accepting: true }
                  : { kind: 'lost-request', issuesCredential: false },
            }),
          ),
        ),
    });
    await reached.opened;

    process.emit('SIGTERM', 'SIGTERM');
    const code = await exited;
    hung.open();
    const settled = await observed;

    expect({
      code,
      unknown: outcomeUnknownLines(settled.out),
      statements: statementsIn(settled.err),
    }).toEqual({
      code: 143,
      unknown: [
        matching.objectContaining({
          result: matching.objectContaining({ code: 'STOPPED_AFTER_ANSWER', requestId }),
        }),
      ],
      statements: [matching.stringContaining(`This command created request ${requestId}.`)],
    });
  }, 20_000);

  it('reports its answered change once when the signal refused the next change before it was sent', async () => {
    vi.resetModules();
    const termination = await import('@stendar/control/resources/termination');
    const { exerciseOwnedHumanCommand } = await import('./owned-human-harness.js');
    const reached = latch();
    const hung = latch();
    const send = (connection: CuratedConnection) =>
      Effect.tryPromise({
        try: () => connection.invoke(operationId, {}, identity),
        catch: (cause) => cause,
      });
    const observed = exerciseOwnedHumanCommand({
      listener: { describe: describedChange, invoke: async () => answer },
      use: (connection: CuratedConnection) =>
        termination.exitingOnTermination(
          send(connection).pipe(
            Effect.andThen(
              Effect.sync(() => {
                process.emit('SIGTERM', 'SIGTERM');
              }),
            ),
            Effect.andThen(Effect.exit(send(connection))),
            Effect.andThen(Effect.sync(() => reached.open())),
            Effect.andThen(Effect.promise(() => hung.opened)),
          ),
        ),
    });
    await reached.opened;
    const code = await exited;
    hung.open();
    const settled = await observed;

    expect({ code, unknown: outcomeUnknownLines(settled.out) }).toEqual({
      code: 143,
      unknown: [
        matching.objectContaining({
          result: matching.objectContaining({
            kind: 'outcome-unknown',
            operationId,
            code: 'STOPPED_AFTER_ANSWER',
          }),
        }),
      ],
    });
  }, 20_000);
});

describe('an agent credential revoke that a second signal cuts off before its answer', () => {
  it('names the credential to revoke if it is still listed, the advice a lost revoke answer gives, and never says no credential was issued', async () => {
    vi.resetModules();
    const termination = await import('@stendar/control/resources/termination');
    const { exerciseOwnedHumanCommand } = await import('./owned-human-harness.js');
    const { advising } = await import('../src/integration/outcome-unknown.js');
    const { revoke } = await import('../src/integration/agent-credential-issuance.js');
    const credentialId = `ncr_${'8'.repeat(32)}`;
    const observed = exerciseOwnedHumanCommand({
      listener: {
        describe: (operation) => publishedOperation(operation),
        invoke: async () => {
          process.emit('SIGTERM', 'SIGTERM');
          process.emit('SIGINT', 'SIGINT');
          await exited;
          return answer;
        },
      },
      use: (connection: CuratedConnection) =>
        termination.exitingOnTermination(
          revoke(connection, credentialId).pipe(
            advising({
              advise: () => ({
                kind: 'agent-credential',
                rerun: 'stendar mcp setup codex',
                stage: { kind: 'lost-create' },
              }),
            }),
          ),
        ),
    });
    const code = await exited;
    const settled = await observed;

    expect({ code, statements: statementsIn(settled.err) }).toEqual({
      code: 143,
      statements: [
        `Stendar did not get an answer to identity.credential.revoke, so the change may still complete. If stendar credential list still lists ${credentialId}, revoke it with: stendar credential revoke ${credentialId}.`,
      ],
    });
  });
});
