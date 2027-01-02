import { Writable } from 'node:stream';
import { Command } from 'commander';
import { Schema } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { registerBooksCommands } from '../src/integration/curated-books.js';
import { failureEnvelope } from './failure-envelope.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const printedItems = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ items: Schema.Array(Schema.Unknown) })),
);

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
    throw new Error('books commands never use the fresh challenge path');
  },
  decisionSignature: () => {
    throw new Error('books commands never sign a decision');
  },
  lastRequestId: () => undefined,
  reply: withoutReplies,
  sessionProof: () => {
    throw new Error('books commands never prove the session');
  },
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
  registerBooksCommands(program, (command, prepare) => {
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

const emptyPage = { kind: 'listed', items: [], nextCursor: null };

describe('stendar books', () => {
  it.each([
    ['orders', 'books.orders.list'],
    ['fills', 'books.fills.list'],
    ['acquisitions', 'books.acquisitions.list'],
    ['fees', 'books.fees.list'],
    ['observations', 'books.observations.list'],
  ])(
    'books %s reads %s once with an empty input and exits 0 on the listed page',
    async (list, operationId) => {
      const books = world(() => emptyPage);

      const result = await run(['books', list], books.client);

      expect(result.exitCode).toBe(0);
      expect(books.calls).toEqual([{ operationId, input: {}, identity: undefined }]);
      expect(JSON.parse(result.stdout)).toEqual(emptyPage);
    },
  );

  it('books fills passes the given limit and cursor as the page input', async () => {
    const books = world(() => emptyPage);

    const result = await run(['books', 'fills', '--limit', '10', '--cursor', 'c1'], books.client);

    expect(result.exitCode).toBe(0);
    expect(books.calls).toEqual([
      { operationId: 'books.fills.list', input: { limit: 10, cursor: 'c1' }, identity: undefined },
    ]);
  });

  it.each(['five', '-1', '1.5', '9007199254740992'])(
    'books orders rejects the limit text %s with exit 2 before connecting',
    async (limit) => {
      const result = await parseWithoutConnecting(['books', 'orders', '--limit', limit]);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(result.stderr).toBe('--limit must be a non-negative integer.\n');
      expect(result.connected).not.toHaveBeenCalled();
    },
  );

  it('books orders prints the discovery result and exits 2 when the daemon does not serve the operation', async () => {
    const unavailable = { kind: 'operation-unavailable', operationId: 'books.orders.list' };
    const books = world(() => unavailable);

    const result = await run(['books', 'orders'], books.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(unavailable));
  });
});

describe('stendar books balances', () => {
  const connectionId = `con_${'c'.repeat(32)}`;
  const balance = (asset: string, available: string, held: string) => ({
    kind: 'balance',
    observationId: `obs_${'d'.repeat(32)}`,
    accountId: 'coinbase:verification:portfolio-1',
    asset,
    available,
    held,
    executionPosture: 'verification_fixture',
    provenance: {
      bindingId: connectionId,
      sourceSequence: null,
      observedAt: '2026-11-07T10:05:00.000Z',
    },
    recordedAt: '2026-11-07T10:05:01.000Z',
    contradictionIds: [],
  });

  it('reads books.balances.list with the --connection value as bindingId, the limit, and the cursor', async () => {
    const books = world(() => emptyPage);

    const result = await run(
      [
        'books',
        'balances',
        '--connection',
        connectionId,
        '--limit',
        '2',
        '--cursor',
        'c1',
        '--secret-fd',
        '3',
      ],
      books.client,
    );

    expect(result.exitCode).toBe(0);
    expect(books.calls).toEqual([
      {
        operationId: 'books.balances.list',
        input: { bindingId: connectionId, limit: 2, cursor: 'c1' },
        identity: undefined,
      },
    ]);
  });

  it('forwards an explicitly empty connection filter as bindingId for operation validation', async () => {
    const books = world(() => emptyPage);

    await run(['books', 'balances', '--connection', ''], books.client);

    expect(books.calls).toEqual([
      { operationId: 'books.balances.list', input: { bindingId: '' }, identity: undefined },
    ]);
  });

  it('prints one item per balance with account, asset, available, held, posture, and observed time', async () => {
    const page = {
      kind: 'listed',
      items: [balance('USD', '125.50', '0'), balance('BTC', '0.015', '0.001')],
      nextCursor: null,
    };
    const books = world(() => page);

    const result = await run(['books', 'balances'], books.client);

    expect(result.exitCode).toBe(0);
    const printed = printedItems(result.stdout).items;
    expect(printed).toHaveLength(2);
    expect(printed[1]).toMatchObject({
      accountId: 'coinbase:verification:portfolio-1',
      asset: 'BTC',
      available: '0.015',
      held: '0.001',
      executionPosture: 'verification_fixture',
      provenance: { observedAt: '2026-11-07T10:05:00.000Z' },
    });
  });

  it('reads every connection balance with an empty input when no flag is given', async () => {
    const books = world(() => emptyPage);

    const result = await run(['books', 'balances'], books.client);

    expect(result.exitCode).toBe(0);
    expect(books.calls).toEqual([
      { operationId: 'books.balances.list', input: {}, identity: undefined },
    ]);
  });
});
