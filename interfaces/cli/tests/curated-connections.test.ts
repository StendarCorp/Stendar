import {
  connectionObserveContract,
  enrollmentRequestDeclineContract,
} from '@stendar/connections/assembly';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { ClientProtocolError } from '@stendar/client-protocol';
import { Command } from 'commander';
import { Effect, Fiber, Schema } from 'effect';
import { assert, describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedCommand,
  type CuratedConnection,
} from '../src/integration/curated.js';
import {
  isConnectionsCommand,
  registerConnectionsCommands,
  runConnectionsCommand,
  type ConnectionsCommand,
  type ConnectionsInput,
  type ConnectionsRuntime,
} from '../src/integration/curated-connections.js';
import {
  readCommandSecret,
  type SecretInputStream,
  typedAheadRuling,
} from '../src/integration/secret-input.js';
import { adviceWords } from './advised-commands.js';
import {
  checkedClient,
  describedOperation,
  offering,
  type DaemonIdentity,
  type FakeDaemon,
} from './checked-client.js';
import {
  connectionFulfilled,
  connectionHumanView,
  enrollmentRequestAccepted,
  enrollmentRequestClaimed,
  enrollmentRequestCreated,
  enrollmentRequestRecord,
} from './enrollment-answers.js';
import { failureEnvelope } from './failure-envelope.js';
import { matching } from '../../../tests/matchers.js';
import { withoutReplies } from './runtime-refusals.js';
import { renderResult } from '../src/integration/result-view.js';
import {
  connectionLostAnswer,
  expectOutcomeUnknown,
  lostAnswerStatement,
  checkWith,
  enrollmentRequest,
  lostEnrollment,
  outcomeUnknownCases,
  postHandlerAnswers,
  transportLostAfterWrite,
  unreadAnswer,
  withheldAnswer,
  type NextStep,
  type ObservedCommand,
  type WriteFailure,
} from './outcome-unknown.js';
import { markerGate, markerNotice } from '../src/integration/login-passphrase.js';
import {
  declineOperationId,
  withDeclineDispatch,
  type DeclineDispatch,
} from './decline-dispatch-world.js';
import {
  cancelledAnswerText,
  cancelledSecretText,
  forbiddenSecretText,
  nothingUnread,
  outputNotTerminalText,
  onceTheCommandReads,
  PipedInput,
  trackSecretAllocations,
  trackSecretBuffers,
  unreadAfterTheCommand,
  UnreadInput,
  unshownAnswerText,
} from './passphrase-terminal-harness.js';

const jsonRecord = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown));
const printedField = (text: string, ...path: readonly string[]): unknown =>
  path.reduce<unknown>((value, key) => jsonRecord(value)[key], JSON.parse(text));
const printedItems = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ items: Schema.Array(Schema.Unknown) })),
);

const sharedKeyRiskLine =
  'Another tool or Stendar instance that uses this key can place orders that Stendar cannot see. Use a key created only for Stendar.';
const keyCanTransferLine =
  'This key can move funds out of Coinbase. Stendar never uses that permission. A view-and-trade key limits exposure.';
const keyTransferUnknownLine =
  "Coinbase did not report whether this key can move funds out of Coinbase. Check the key's permissions in your Coinbase Developer Platform settings. A view-and-trade key limits exposure.";
const transferRefusalLine = (id: string, name: string) =>
  `This key can move funds out of Coinbase, so Stendar did not connect it. The request stays pending. Connect a view-and-trade key with: stendar connections fulfill ${id} --key-name <key name> ${descriptorAdvice}. To connect this key anyway, run: stendar connections fulfill ${id} --key-name ${name} ${descriptorAdvice} --accept-withdrawal-risk`;
const settlementUnknownLine =
  'Coinbase showed no USD or USDC account in this portfolio. Run the command again with --settlement-asset USD or --settlement-asset USDC.';
const settlementNotice = 'Canadian Coinbase accounts settle USD markets in USDC.\n';
const portfolioAdvice =
  'Use a Coinbase key restricted to a portfolio that holds only what you are willing to lose, with the view and trade permissions and not transfer.\n' +
  'That portfolio and key bound what any agent, or anyone who controls one, can reach through this connection.\n';
const settlementPrompt = 'Settlement asset for USD markets (USD, USDC, or detect) [detect]: ';
const keyPrompt = 'Coinbase EC private key: ';
const keyNamePrompt = 'Coinbase API key name: ';
const confirmationPrompt = 'Confirm or correct the settlement asset (type USD, USDC, or detect): ';
const inputEndedLine = 'The terminal input ended before the answer was complete.\n';
const settlementUnreadableLine =
  'The terminal input could not be read. Pass --settlement-asset USD, USDC, or detect.\n';
const notConfirmedLine =
  'The settlement asset was not confirmed. Run the command again and type USD, USDC, or detect.\n';
const keyName = 'organizations/org-1/apiKeys/key-1';
const requestId = `cer_${'a'.repeat(32)}`;
const claimId = `ccl_${'b'.repeat(32)}`;
const connectionId = `con_${'c'.repeat(32)}`;
const keyFd = 7;
const loginFd = 3;
const descriptorArgs = ['--key-fd', String(keyFd), '--secret-fd', String(loginFd)];
const descriptorAdvice = '--key-fd <key fd> --secret-fd <passphrase fd>';

const syntheticPem = (): string =>
  generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    .privateKey.export({ type: 'sec1', format: 'pem' })
    .toString();

const pemBodyLines = (pem: string): readonly string[] =>
  pem.split('\n').filter((line) => line.length > 0 && !line.startsWith('-----'));

interface StderrShape {
  readonly isTTY: boolean;
  readonly rows: number;
  readonly columns: number;
}

const standardTerminal: StderrShape = { isTTY: true, rows: 24, columns: 80 };

const capture = (observe?: (text: string) => void, shape: StderrShape = standardTerminal) => {
  let value = '';
  const writes: string[] = [];
  return {
    stream: Object.assign(
      new Writable({
        write(chunk, _encoding, done) {
          value += String(chunk);
          writes.push(String(chunk));
          observe?.(String(chunk));
          done();
        },
      }),
      shape,
    ),
    value: () => value,
    writes,
  };
};

const requestRecord = (kind: 'new_connection' | 'credential_replacement') =>
  enrollmentRequestRecord(requestId, {
    kind,
    targetConnectionId: kind === 'credential_replacement' ? connectionId : null,
  });

const protectedInputProcess = (
  source: string,
  inherited?: { readonly fd: number; readonly path: string },
) =>
  new Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }>(
    (resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--experimental-strip-types', '--input-type=module', '--eval', source],
        {
          env: {
            PATH: process.env.PATH,
            ...(inherited === undefined ? {} : { SYNTHETIC_INPUT: inherited.path }),
          },
          stdio: ['ignore', 'pipe', 'pipe', ...(inherited === undefined ? [] : [inherited.fd])],
          timeout: 20_000,
        },
      );
      let stdout = '';
      let stderr = '';
      assert(child.stdout !== null && child.stderr !== null);
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    },
  );

const ownedReaderProcess = (scenario: string) =>
  protectedInputProcess(`
  import { Readable } from 'node:stream';
  import { readOwnedChunk } from ${JSON.stringify(new URL('../src/integration/secret-input.ts', import.meta.url).href)};
  const scenario = ${JSON.stringify(scenario)};
  const failure = new Error('synthetic readable failure');
  const bytes = Buffer.alloc(32, 0x6a);
  const controller = new AbortController();
  const producesBytes = ['read-failure', 'delayed-read-failure', 'late-read-failure', 'silent-completion', 'silent-no-error'].includes(scenario);
  const delayed = ['delayed-read-failure', 'late-read-failure', 'late-abort-failure', 'silent-completion', 'silent-no-error', 'pending-silent-completion'].includes(scenario);
  const stream = new Readable({
    autoDestroy: scenario !== 'already-reported-error',
    ...(delayed ? {
      emitClose: false,
      destroy(cause, done) { setImmediate(() => done(scenario.startsWith('silent-') || scenario === 'pending-silent-completion' ? null : failure)); },
    } : {}),
    read() {
      if (scenario === 'already-reported-error') throw failure;
      if (producesBytes || scenario === 'healthy-read') {
        this.push(bytes);
        if (producesBytes) this.destroy(scenario === 'late-read-failure' || scenario === 'silent-no-error' ? undefined : failure);
      }
    },
  });
  if (scenario === 'already-reported-error') {
    const reported = new Promise(resolve => stream.once('error', resolve));
    stream.read(0);
    await reported;
  }
  if (scenario === 'already-failed') stream.destroy(failure);
  if (scenario === 'already-aborted') {
    controller.abort();
    stream.destroy(failure);
  }
  const reading = readOwnedChunk({ stream, signal: controller.signal });
  if (scenario === 'pending-silent-completion') setImmediate(() => stream.destroy());
  if (scenario === 'abort-race' || scenario === 'late-abort-failure') {
    stream.destroy(scenario === 'late-abort-failure' ? undefined : failure);
    controller.abort();
  }
  if (scenario === 'healthy-abort') controller.abort();
  const result = await reading.then(
    value => ({ kind: value.kind, causePreserved: false }),
    cause => ({ kind: 'rejected', causePreserved: cause === failure }),
  );
  await new Promise(resolve => {
    const released = () => {
      if (stream.listenerCount('error') === 0 && stream.listenerCount('close') === 0) resolve();
      else setImmediate(released);
    };
    setImmediate(released);
  });
  process.stdout.write(JSON.stringify({
    ...result,
    bytesZeroed: bytes.every(byte => byte === 0),
    errorListeners: stream.listenerCount('error'),
    readableListeners: stream.listenerCount('readable'),
    closeListeners: stream.listenerCount('close'),
  }));
  if (scenario === 'healthy-read' || scenario === 'healthy-abort' || scenario === 'silent-completion') {
    stream.destroy(new Error('failure after the owned read ended'));
    if (scenario === 'silent-completion') stream.emit('error', new Error('failure after the owned read ended'));
  }
`);

describe('owned enrollment reads contain queued Node stream errors', () => {
  it('does not keep the process alive after aborting a read whose destruction never completes', async () => {
    const result = await protectedInputProcess(`
      import { Readable } from 'node:stream';
      import { readOwnedChunk } from ${JSON.stringify(new URL('../src/integration/secret-input.ts', import.meta.url).href)};
      const stream = new Readable({ read() {}, destroy() {} });
      const controller = new AbortController();
      const reading = readOwnedChunk({ stream, signal: controller.signal });
      stream.destroy();
      controller.abort();
      process.stdout.write(JSON.stringify(await reading));
    `);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'abandoned' });
  }, 60_000);

  it.each([
    { scenario: 'already-failed', kind: 'rejected', causePreserved: true, bytesZeroed: false },
    { scenario: 'read-failure', kind: 'rejected', causePreserved: true, bytesZeroed: true },
    { scenario: 'delayed-read-failure', kind: 'rejected', causePreserved: true, bytesZeroed: true },
    { scenario: 'late-read-failure', kind: 'rejected', causePreserved: true, bytesZeroed: true },
    { scenario: 'silent-no-error', kind: 'ended', causePreserved: false, bytesZeroed: true },
    {
      scenario: 'pending-silent-completion',
      kind: 'ended',
      causePreserved: false,
      bytesZeroed: false,
    },
    {
      scenario: 'late-abort-failure',
      kind: 'abandoned',
      causePreserved: false,
      bytesZeroed: false,
    },
    {
      scenario: 'already-reported-error',
      kind: 'rejected',
      causePreserved: true,
      bytesZeroed: false,
    },
    { scenario: 'abort-race', kind: 'abandoned', causePreserved: false, bytesZeroed: false },
    { scenario: 'already-aborted', kind: 'abandoned', causePreserved: false, bytesZeroed: false },
  ])(
    'settles $scenario without an uncaught error or a retained owned listener',
    async ({ scenario, ...expected }) => {
      const result = await ownedReaderProcess(scenario);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual({
        ...expected,
        errorListeners: 0,
        readableListeners: 0,
        closeListeners: 0,
      });
    },
    60_000,
  );

  it.each(['healthy-read', 'healthy-abort', 'silent-completion'])(
    'leaves a later error outside the completed %s to the stream caller',
    async (scenario) => {
      const result = await ownedReaderProcess(scenario);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain('failure after the owned read ended');
      expect(JSON.parse(result.stdout)).toMatchObject({
        errorListeners: 0,
        readableListeners: 0,
        closeListeners: 0,
      });
    },
    60_000,
  );
});

describe('protected descriptor close failures', () => {
  it('preserves the close failure without retaining key bytes in shared Buffer storage', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'stendar-close-failure-'));
    const path = join(directory, 'synthetic-input');
    await writeFile(path, randomBytes(64), { mode: 0o600 });
    const inherited = openSync(path, 'r');
    let result: Awaited<ReturnType<typeof protectedInputProcess>>;
    try {
      result = await protectedInputProcess(
        `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { claimCallerDescriptors } from ${JSON.stringify(new URL('../src/integration/secret-input.ts', import.meta.url).href)};
      const readFileDescriptor = claimCallerDescriptors();
      const bytes = Buffer.alloc(64);
      const expected = fs.openSync(process.env.SYNTHETIC_INPUT, 'r');
      fs.readSync(expected, bytes);
      fs.closeSync(expected);
      const fd = 3;
      const close = fs.closeSync;
      const failure = new Error('synthetic descriptor close failure');
      const storage = new Set([Buffer.allocUnsafe(1).buffer]);
      let causePreserved = false;
      let descriptorClosed = false;
      fs.closeSync = current => {
        close(current);
        if (current === fd) {
          storage.add(Buffer.allocUnsafe(1).buffer);
          throw failure;
        }
      };
      syncBuiltinESMExports();
      try {
        try { readFileDescriptor({ fd, limit: bytes.length }); }
        catch (cause) { causePreserved = cause === failure; }
      } finally {
        fs.closeSync = close;
        syncBuiltinESMExports();
        try { fs.fstatSync(fd); }
        catch (cause) { descriptorClosed = cause.code === 'EBADF'; }
      }
      const keyRetained = [...storage].some(buffer => Buffer.from(buffer).includes(bytes));
      bytes.fill(0);
      process.stdout.write(JSON.stringify({ causePreserved, descriptorClosed, keyRetained }));
    `,
        { fd: inherited, path },
      );
    } finally {
      closeSync(inherited);
      await rm(directory, { recursive: true, force: true });
    }
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual({
      causePreserved: true,
      descriptorClosed: true,
      keyRetained: false,
    });
  }, 60_000);
});

const acceptedRequest = enrollmentRequestAccepted(requestId);

const requestReference = acceptedRequest.record;

const created = enrollmentRequestCreated(requestId);

const claimed = enrollmentRequestClaimed(requestId, claimId);

const connectionView = (warnings: readonly string[], settlementAsset: 'USD' | 'USDC' = 'USD') =>
  connectionHumanView(connectionId, warnings, settlementAsset);

const fulfilled = (warnings: readonly string[] = ['shared_key_risk'], riskNotice = false) =>
  connectionFulfilled(connectionId, warnings, { riskNotice });

const failedFulfillment = (reason: string) => ({
  kind: 'failed',
  reason,
  record: requestReference,
  request: { ...requestRecord('new_connection'), lastFailureReason: reason, version: 3 },
});

interface InvokeCall {
  readonly operationId: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly identity: DaemonIdentity | undefined;
  readonly requestId: string;
}

const settledAsAsked = (result: unknown, asset: unknown): unknown => {
  const answer = jsonRecord(result);
  return asset === undefined || answer.kind !== 'accepted'
    ? answer
    : { ...answer, connection: { ...jsonRecord(answer.connection), settlementAsset: asset } };
};

type Responder = (operationId: string, input: Readonly<Record<string, unknown>>) => unknown;

const enrollmentResponses =
  (fulfillResult: unknown = fulfilled()): Responder =>
  (operationId, { confirmedSettlementAsset }) => {
    switch (operationId) {
      case 'connections.enrollment-request.create':
        return created;
      case 'connections.enrollment-request.read':
        return { kind: 'visible', request: requestRecord('new_connection') };
      case 'connections.enrollment-request.claim':
        return claimed;
      case 'connections.enrollment-request.fulfill':
        return settledAsAsked(fulfillResult, confirmedSettlementAsset);
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  };

const world = (
  respond: Responder,
  login?: (calls: readonly InvokeCall[]) => Promise<void>,
  daemon: Pick<FakeDaemon, 'describe' | 'capabilities'> = {},
) => {
  const calls: InvokeCall[] = [];
  const client: CuratedConnection = {
    ...checkedClient({
      answer: async (operationId, input, identity, sentAs) => {
        calls.push({ operationId, input, identity, requestId: sentAs });
        return respond(operationId, input);
      },
      ...daemon,
    }),
    capabilities: async () => ({ kind: 'capabilities' }),
    invoke: async () => {
      throw new Error('connections commands ask only through the checked client');
    },
    beginFreshChallenge: async () => {
      throw new Error('connections commands never use the fresh challenge path');
    },
    decisionSignature: () => {
      throw new Error('connections commands never sign a decision');
    },
    reply: withoutReplies,
    sessionProof: () => {
      throw new Error('connections commands never prove the session');
    },
    session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
  };
  return { calls, client, login };
};

const descriptorInput = (
  descriptors: Readonly<Record<number, Buffer>>,
): Pick<ConnectionsInput, 'readFileDescriptor'> & { readonly read: number[] } => {
  const read: number[] = [];
  return {
    read,
    readFileDescriptor: ({ fd, limit }) => {
      read.push(fd);
      const bytes = descriptors[fd];
      if (bytes === undefined) throw new Error(`descriptor ${fd} is not open`);
      return bytes.subarray(0, limit);
    },
  };
};

const run = async ({
  argv,
  scene,
  input,
  env = {},
  observe,
  stderrShape = standardTerminal,
}: {
  readonly argv: readonly string[];
  readonly scene: ReturnType<typeof world>;
  readonly input?: ConnectionsInput;
  readonly env?: NodeJS.ProcessEnv;
  readonly observe?: (text: string) => void;
  readonly stderrShape?: StderrShape;
}) => {
  const channels: string[] = [];
  const stdout = capture((text) => {
    channels.push(`stdout:${text}`);
  });
  const stderr = capture((text) => {
    channels.push(`stderr:${text}`);
    observe?.(text);
  }, stderrShape);
  const runtime: ConnectionsRuntime = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    env,
    ...(input === undefined ? {} : { input }),
    connect: async () => {
      if (scene.login !== undefined) await scene.login(scene.calls);
      return scene.client;
    },
    writeDescriptor: () => undefined,
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number } = {};
  registerConnectionsCommands(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.exitCode = await executeCuratedCommand(prepared.command, runtime);
    });
  });
  await program.parseAsync([...argv], { from: 'user' });
  return {
    stdout: stdout.value(),
    stderr: stderr.value(),
    stderrWrites: stderr.writes,
    channels,
    ...outcome,
  };
};

const parseWithoutConnecting = async (argv: readonly string[], env: NodeJS.ProcessEnv = {}) => {
  const connected = vi.fn();
  const output = capture();
  const errors = capture();
  let exitCode = 0;
  const program = new Command();
  program.exitOverride();
  registerCuratedCommands(program, {
    stdin: Readable.from([]),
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

const pipedStdin = (chunks: readonly Buffer[]): SecretInputStream => Readable.from(chunks);

const nonTerminal = (
  descriptors: Readonly<Record<number, Buffer>>,
  stdin: SecretInputStream = pipedStdin([]),
) => {
  const fds = descriptorInput(descriptors);
  return {
    fds,
    input: {
      stdin,
      stdinIsTTY: false,
      readFileDescriptor: fds.readFileDescriptor,
      env: {},
      markerGate: markerGate(),
    } satisfies ConnectionsInput,
  };
};

const expectNoKeyIn = (
  result: { readonly stdout: string; readonly stderr: string },
  pem: string,
): void => {
  for (const line of pemBodyLines(pem)) {
    expect(result.stdout).not.toContain(line);
    expect(result.stderr).not.toContain(line);
  }
  expect(result.stdout).not.toContain('PRIVATE KEY');
  expect(result.stderr).not.toContain('PRIVATE KEY');
};

const identityOf = (call: InvokeCall | undefined): DaemonIdentity => {
  if (call?.identity === undefined) throw new Error('the call carries no durable identity');
  return call.identity;
};

const lastSent = ({ calls }: { readonly calls: readonly InvokeCall[] }): string => {
  const call = calls.at(-1);
  if (call === undefined) throw new Error('the command sent no request');
  return call.requestId;
};

const operationsOf = (calls: readonly InvokeCall[]): readonly string[] =>
  calls.map((call) => call.operationId);

const expectUnread = (
  result: ObservedCommand,
  scene: { readonly calls: readonly InvokeCall[] },
  expected: {
    readonly operationId: string;
    readonly next: NextStep;
    readonly requestId?: string;
  },
): void => {
  expect(operationsOf(scene.calls)).toEqual([expected.operationId]);
  expectOutcomeUnknown(result, {
    dispatchedRequestId: lastSent(scene),
    ...expected,
    answer: unreadAnswer('MALFORMED_RESPONSE'),
    idempotencyKey: identityOf(scene.calls[0]).idempotencyKey,
    recoverable: true,
  });
};

describe('stendar connections add coinbase', () => {
  it('creates, claims, and fulfills one new-connection request in order with a fresh identity per step, then prints the human view and the shared-key warning', async () => {
    const pem = syntheticPem();
    const scene = world(enrollmentResponses());
    const { input } = nonTerminal({ [keyFd]: Buffer.from(pem) });

    const result = await run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--settlement-asset',
        'USD',
        '--key-fd',
        String(keyFd),
        '--secret-fd',
        String(loginFd),
      ],
      scene,
      input,
    });

    expect(result.exitCode).toBe(0);
    expect(operationsOf(scene.calls)).toEqual([
      'connections.enrollment-request.create',
      'connections.enrollment-request.claim',
      'connections.enrollment-request.fulfill',
    ]);
    const [create, claim, fulfill] = scene.calls;
    for (const call of scene.calls) {
      expect(call.input.idempotencyKey).toBe(identityOf(call).idempotencyKey);
      expect(call.input.callerRequestId).toBe(identityOf(call).callerRequestId);
    }
    expect(new Set(scene.calls.map((call) => identityOf(call).idempotencyKey)).size).toBe(3);
    expect(new Set(scene.calls.map((call) => identityOf(call).callerRequestId)).size).toBe(3);
    expect(create?.input).toEqual({
      ...identityOf(create),
      kind: 'new_connection',
      connectorId: 'coinbase-advanced-trade',
      rail: 'live_rail',
    });
    expect(claim?.input).toEqual({ ...identityOf(claim), requestId });
    expect(fulfill?.input).toEqual({
      ...identityOf(fulfill),
      requestId,
      claimId,
      keyName,
      privateKeyPem: pem,
      confirmedSettlementAsset: 'USD',
    });
    expect(JSON.parse(result.stdout)).toEqual(fulfilled());
    expect(printedField(result.stdout, 'connection', 'settlementAsset')).toBe('USD');
    expect(result.stderr).toBe(`${sharedKeyRiskLine}\n`);
  });

  it('prints each connection warning on its own line after the human view, including the transfer warning', async () => {
    const pem = syntheticPem();
    const scene = world(enrollmentResponses(fulfilled(['key_can_transfer', 'shared_key_risk'])));
    const { input } = nonTerminal({ [keyFd]: Buffer.from(pem) });

    const result = await run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--settlement-asset',
        'USDC',
        '--accept-withdrawal-risk',
        '--key-fd',
        String(keyFd),
        '--secret-fd',
        String(loginFd),
      ],
      scene,
      input,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(`${keyCanTransferLine}\n${sharedKeyRiskLine}\n`);
    expect(scene.calls[2]?.input.confirmedSettlementAsset).toBe('USDC');
  });

  it('prints the one-time risk notice before the warnings when the daemon marks the first live connection, and connects without asking for anything', async () => {
    const pem = syntheticPem();
    const scene = world(enrollmentResponses(fulfilled(['shared_key_risk'], true)));
    const { input } = nonTerminal({ [keyFd]: Buffer.from(pem) });

    const result = await run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--key-fd',
        String(keyFd),
        '--secret-fd',
        String(loginFd),
      ],
      scene,
      input,
    });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ kind: 'accepted', riskNotice: true });
    expect(result.stderr).toBe(
      [
        'Risk notice: this software places real orders with real money on accounts you connect, when you or your agent tell it to. An order that fills cannot be undone.',
        'Stendar Corp. holds no funds or keys, and does not see or place your orders. Read the Risks section of the README.md that came with this release.',
        'Stendar shows this notice once, for the first live connection of this installation.',
        sharedKeyRiskLine,
        '',
      ].join('\n'),
    );
  });

  it('prints the unknown transfer permission warning on its own line before the shared-key warning', async () => {
    const pem = syntheticPem();
    const scene = world(
      enrollmentResponses(fulfilled(['key_transfer_unknown', 'shared_key_risk'])),
    );
    const { input } = nonTerminal({ [keyFd]: Buffer.from(pem) });

    const result = await run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--key-fd',
        String(keyFd),
        '--secret-fd',
        String(loginFd),
      ],
      scene,
      input,
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(`${keyTransferUnknownLine}\n${sharedKeyRiskLine}\n`);
  });

  it('sends acceptWithdrawalRisk true on the fulfillment alone when --accept-withdrawal-risk is given', async () => {
    const pem = syntheticPem();
    const scene = world(enrollmentResponses(fulfilled(['key_can_transfer', 'shared_key_risk'])));
    const { input } = nonTerminal({ [keyFd]: Buffer.from(pem) });

    const result = await run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--accept-withdrawal-risk',
        '--key-fd',
        String(keyFd),
        '--secret-fd',
        String(loginFd),
      ],
      scene,
      input,
    });

    expect(result.exitCode).toBe(0);
    const [create, claim, fulfill] = scene.calls;
    expect(create?.input).not.toHaveProperty('acceptWithdrawalRisk');
    expect(claim?.input).not.toHaveProperty('acceptWithdrawalRisk');
    expect(fulfill?.input).toMatchObject({ acceptWithdrawalRisk: true, privateKeyPem: pem });
  });

  it('refuses a value given to --accept-withdrawal-risk as an extra operand before creating a request or reading a key', async () => {
    const scene = world(enrollmentResponses());
    const { input, fds } = nonTerminal({ [keyFd]: Buffer.from(syntheticPem()) });

    await expect(
      run({
        argv: [
          'connections',
          'add',
          'coinbase',
          '--key-name',
          keyName,
          '--accept-withdrawal-risk',
          'false',
          '--key-fd',
          String(keyFd),
          '--secret-fd',
          String(loginFd),
        ],
        scene,
        input,
      }),
    ).rejects.toThrow(
      'Pass the secret on stdin or with --secret-fd. Flags and environment variables are not accepted.',
    );
    expect(scene.calls).toEqual([]);
    expect(fds.read).toEqual([]);
  });
});

interface TerminalScript {
  readonly typed: readonly Buffer[];
  readonly typedAtPrompt?: ReadonlyMap<string, readonly Buffer[]>;
  readonly arrivingAtTheNextRead?: Buffer;
  readonly arrivesAtPromptWrite?: number;
  readonly arrivingAfterLogin?: readonly Buffer[];
  readonly endsAtPrompt?: string;
}

class Terminal extends Readable implements SecretInputStream {
  isRaw = false;
  readonly events: string[] = [];
  readonly released: Buffer[] = [];
  private readonly queue: Buffer[];

  private readonly typedAtPrompt: ReadonlyMap<string, readonly Buffer[]>;
  private arrivingAtTheNextRead: Buffer | undefined;
  private readonly arrivesAtPromptWrite: number;
  private readonly promptWrites = new Map<string, number>();
  private arrivingAfterLogin: readonly Buffer[];
  private endsAtPrompt: string | undefined;

  constructor(script: TerminalScript) {
    super({ highWaterMark: 1 });
    this.queue = [...script.typed];
    this.typedAtPrompt = script.typedAtPrompt ?? new Map();
    this.arrivingAtTheNextRead = script.arrivingAtTheNextRead;
    this.arrivesAtPromptWrite = script.arrivesAtPromptWrite ?? 1;
    this.arrivingAfterLogin = script.arrivingAfterLogin ?? [];
    this.endsAtPrompt = script.endsAtPrompt;
  }

  override _read(): void {
    const next = this.queue.shift();
    if (next !== undefined) this.push(next);
  }

  private readonly waiting = new Map<string, () => void>();

  shown(prompt: string): Promise<void> {
    return new Promise((resolve) => {
      this.waiting.set(prompt, resolve);
    });
  }

  readonly arrived: { readonly text: string; readonly raw: boolean }[] = [];

  arrive(value: string): void {
    const chunk = Buffer.from(value);
    this.arrived.push({ text: value, raw: this.isRaw });
    this.released.push(chunk);
    this.push(chunk);
  }

  observe(text: string): void {
    this.events.push(`stderr:${text}`);
    this.waiting.get(text)?.();
    const ends = text === this.endsAtPrompt;
    if (ends) this.endsAtPrompt = undefined;
    const typed = this.typedAtPrompt.get(text) ?? [];
    if (typed.length === 0 && !ends) return;
    const writes = (this.promptWrites.get(text) ?? 0) + 1;
    this.promptWrites.set(text, writes);
    onceTheCommandReads(this, () => {
      const copies = typed.map((chunk) => Buffer.from(chunk));
      this.released.push(...copies);
      if (ends) {
        for (const chunk of copies) this.push(chunk);
        this.push(null);
        return;
      }
      this.queue.push(...copies);
      if (this.readableLength === 0) this._read();
      if (writes >= this.arrivesAtPromptWrite) this.arriveAtTheNextRead();
    });
  }

  private arriveAtTheNextRead(): void {
    const arriving = this.arrivingAtTheNextRead;
    if (arriving === undefined) return;
    this.arrivingAtTheNextRead = undefined;
    onceTheCommandReads(this, () => this.arrive(arriving.toString('utf8')));
  }

  failsNextRestore = false;

  setRawMode(mode: boolean): this {
    if (!mode && this.failsNextRestore) {
      this.failsNextRestore = false;
      throw new Error('the terminal mode could not be restored');
    }
    this.isRaw = mode;
    this.events.push(`raw:${String(mode)}`);
    if (!mode) {
      for (const chunk of this.arrivingAfterLogin) this.push(chunk);
      this.arrivingAfterLogin = [];
    }
    return this;
  }
}

const bytewise = (value: string): readonly Buffer[] =>
  [...Buffer.from(value)].map((byte) => Buffer.from([byte]));

const terminalLogin = (terminal: Terminal, passphrases: string[]) => async () => {
  const sink = capture();
  const secret = await Effect.runPromise(
    readCommandSecret({
      stdin: terminal,
      stderr: sink.stream,
      stdinIsTTY: true,
      secretFd: undefined,
      login: true,
      readFileDescriptor: () => Buffer.alloc(0),
      readLimit: 8192,
      typedAhead: typedAheadRuling('keep'),
    }),
  );
  passphrases.push(
    secret.kind === 'secret' ? secret.reveal((text) => text) : `rejected:${secret.message}`,
  );
  if (secret.kind === 'secret') secret.wipe();
};

const terminalInput = (terminal: Terminal, env: NodeJS.ProcessEnv = {}): ConnectionsInput => ({
  stdin: terminal,
  stdinIsTTY: true,
  readFileDescriptor: () => {
    throw new Error('a terminal run reads no descriptor');
  },
  env,
  markerGate: markerGate(),
});

const runOnTerminal = async ({
  argv,
  env,
  stderrShape,
  ...script
}: TerminalScript & {
  readonly argv: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly stderrShape?: StderrShape;
}) => {
  const terminal = new Terminal(script);
  const passphrases: string[] = [];
  const scene = world(enrollmentResponses(), terminalLogin(terminal, passphrases));
  const result = await run({
    argv,
    scene,
    ...(env === undefined ? {} : { env }),
    ...(stderrShape === undefined ? {} : { stderrShape }),
    input: terminalInput(terminal, env),
    observe: (text) => terminal.observe(text),
  });
  return { ...result, scene, terminal, passphrases };
};

const literalNewlines = (pem: string): string => pem.trimEnd().split('\n').join('\\n');

describe('stendar connections key input', () => {
  const enrollWithKeyAhead = (env: NodeJS.ProcessEnv, stderrShape?: StderrShape) =>
    runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      env,
      ...(stderrShape === undefined ? {} : { stderrShape }),
      typed: [Buffer.from(`passphrase\r${keyTypedAhead}`)],
      typedAtPrompt: new Map([[keyPrompt, [Buffer.from(keyAfterThePrompt)]]]),
    });
  const keyTypedAhead = syntheticPem();
  const keyAfterThePrompt = syntheticPem();

  it('with a client marker set, writes the marker notice above the key prompt, discards a key typed before the prompt appeared, and enrolls the key typed after it', async () => {
    const result = await enrollWithKeyAhead({ CLAUDECODE: '1' });

    expect(result.exitCode).toBe(0);
    expect(result.scene.calls[2]?.input.privateKeyPem).toBe(keyAfterThePrompt);
    expect(result.stderr.split(markerNotice)).toHaveLength(2);
    expect(result.stderr.indexOf(`${markerNotice}\n`)).toBeLessThan(
      result.stderr.indexOf(keyPrompt),
    );
    expectNoKeyIn(result, keyTypedAhead);
    expectNoKeyIn(result, keyAfterThePrompt);
  });

  it('without a client marker, writes no notice and enrolls a key typed before its prompt appeared', async () => {
    const result = await enrollWithKeyAhead({});

    expect(result.exitCode).toBe(0);
    expect(result.scene.calls[2]?.input.privateKeyPem).toBe(keyTypedAhead);
    expect(result.stderr).not.toContain(markerNotice);
  });

  it('with a client marker set and stderr redirected, refuses the key before its prompt and sends no enrollment', async () => {
    const result = await enrollWithKeyAhead(
      { CLAUDECODE: '1' },
      { isTTY: false, rows: 24, columns: 80 },
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(outputNotTerminalText);
    expect(result.stderr).not.toContain(keyPrompt);
    expect(operationsOf(result.scene.calls)).not.toContain(
      'connections.enrollment-request.fulfill',
    );
  });

  it.each([
    ['an inherited descriptor', 'descriptor'],
    ['stdin when the passphrase comes from --secret-fd', 'stdin'],
    ['the terminal prompt with a multi-line PEM', 'terminal-multi-line'],
    ['the terminal prompt with one line of literal \\n sequences', 'terminal-literal'],
  ] as const)(
    'passes the same key value to fulfill and prints none of it when the key comes from %s',
    async (_name, source) => {
      const pem = syntheticPem();
      const add = [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--settlement-asset',
        'USD',
      ];
      if (source === 'descriptor' || source === 'stdin') {
        const scene = world(enrollmentResponses());
        const { input } = nonTerminal(
          { [keyFd]: Buffer.from(pem) },
          pipedStdin([Buffer.from(pem.slice(0, 40)), Buffer.from(pem.slice(40))]),
        );
        const result = await run({
          argv: [
            ...add,
            ...(source === 'descriptor' ? ['--key-fd', String(keyFd)] : []),
            '--secret-fd',
            String(loginFd),
          ],
          scene,
          input,
        });
        expect(result.exitCode).toBe(0);
        expect(scene.calls[2]?.input.privateKeyPem).toBe(pem);
        expectNoKeyIn(result, pem);
        return;
      }
      const typed = source === 'terminal-multi-line' ? pem : `${literalNewlines(pem)}\r`;
      const result = await runOnTerminal({
        argv: add,
        typed: [Buffer.from(`passphrase\r${typed}`)],
      });
      expect(result.exitCode).toBe(0);
      expect(result.passphrases).toEqual(['passphrase']);
      expect(result.scene.calls[2]?.input.privateKeyPem).toBe(pem);
      expectNoKeyIn(result, pem);
    },
  );

  it.each([
    ['one coalesced chunk', (value: string) => [Buffer.from(value)]],
    ['one chunk per byte', bytewise],
  ])(
    'reads the login passphrase and key name typed ahead from %s on the shared stdin reader, then the settlement answer and the PEM each in raw mode after its own prompt',
    async (_name, chunked) => {
      const pem = syntheticPem();
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase'],
        typed: chunked(`passphrase\r${keyName}\n`),
        typedAtPrompt: new Map([
          [settlementPrompt, chunked('USDC\r')],
          [keyPrompt, chunked(pem)],
        ]),
      });

      expect(result.exitCode).toBe(0);
      expect(result.passphrases).toEqual(['passphrase']);
      expect(result.scene.calls[2]?.input).toMatchObject({
        keyName,
        privateKeyPem: pem,
        confirmedSettlementAsset: 'USDC',
      });
      const prompts = [
        portfolioAdvice,
        keyNamePrompt,
        settlementNotice,
        settlementPrompt,
        keyPrompt,
      ];
      const modesAndPrompts = result.terminal.events.filter(
        (event) =>
          event.startsWith('raw:') || prompts.some((prompt) => event === `stderr:${prompt}`),
      );
      expect(modesAndPrompts.slice(0, 11)).toEqual([
        'raw:true',
        'raw:false',
        `stderr:${portfolioAdvice}`,
        `stderr:${keyNamePrompt}`,
        `stderr:${settlementNotice}`,
        'raw:true',
        `stderr:${settlementPrompt}`,
        'raw:false',
        'raw:true',
        `stderr:${keyPrompt}`,
        'raw:false',
      ]);
      expect(result.stderr).toContain(`${settlementPrompt}USDC\n${keyPrompt}\n`);
      expect(result.terminal.isRaw).toBe(false);
    },
  );

  it.each([
    ['add', ['connections', 'add', 'coinbase']],
    ['fulfill', ['connections', 'fulfill', requestId]],
  ] as const)(
    'prints the portfolio advice once on %s, before the first Coinbase prompt, and asks only the key name, settlement, and key prompts',
    async (_name, argv) => {
      const pem = syntheticPem();
      const result = await runOnTerminal({
        argv,
        typed: [Buffer.from(`passphrase\r${keyName}\n`)],
        typedAtPrompt: new Map([
          [settlementPrompt, [Buffer.from('USD\r')]],
          [keyPrompt, [Buffer.from(pem)]],
        ]),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe(
        `${portfolioAdvice}${keyNamePrompt}${settlementNotice}${settlementPrompt}USD\n${keyPrompt}\n${sharedKeyRiskLine}\n`,
      );
    },
  );

  it("adds the browser sign-in advice after the portfolio advice on the agent's own computer profile", async () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-connections-agent-computer-'));
    try {
      const config = join(root, 'config');
      mkdirSync(config, { mode: 0o700 });
      writeFileSync(
        join(config, 'install-profile.json'),
        `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: join(root, 'state') })}\n`,
      );
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase'],
        env: { HOME: join(root, 'home'), STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config },
        typed: [Buffer.from(`passphrase\r${keyName}\n`)],
        typedAtPrompt: new Map([
          [settlementPrompt, [Buffer.from('USDC\r')]],
          [keyPrompt, [Buffer.from(syntheticPem())]],
        ]),
      });

      expect(result.exitCode).toBe(0);
      expect(result.terminal.events.find((event) => event.startsWith('stderr:'))).toBe(
        `stderr:${portfolioAdvice}Do not sign in to Coinbase in this computer's browser. An agent that controls this computer could use that session to create its own key.\n`,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('ignores the line feed a CRLF login leaves behind and reads a CRLF-pasted PEM as the same key', async () => {
    const pem = syntheticPem();
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase'],
      typed: [Buffer.from(`passphrase\r\n${keyName}\n`)],
      typedAtPrompt: new Map([
        [settlementPrompt, [Buffer.from('USDC\r')]],
        [keyPrompt, [Buffer.from(pem.replaceAll('\n', '\r\n'))]],
      ]),
    });

    expect(result.exitCode).toBe(0);
    expect(result.passphrases).toEqual(['passphrase']);
    expect(result.scene.calls[2]?.input).toMatchObject({
      keyName,
      privateKeyPem: pem,
      confirmedSettlementAsset: 'USDC',
    });
  });

  it('proposes detect for an empty initial answer and proceeds only after detect is typed at the labelled confirmation prompt, omitting the confirmed settlement asset', async () => {
    const pem = syntheticPem();
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([
        [settlementPrompt, [Buffer.from('\n')]],
        [confirmationPrompt, [Buffer.from(`detect\n${pem}`)]],
      ]),
    });

    expect(result.exitCode).toBe(0);
    expect(result.terminal.events).toContain(`stderr:${confirmationPrompt}`);
    expect(result.scene.calls[2]?.input).not.toHaveProperty('confirmedSettlementAsset');
    expect(result.scene.calls[2]?.input.privateKeyPem).toBe(pem);
  });

  it.each([
    ['left in the chunk that ended the CRLF login', ['passphrase\r\n'], []],
    ['arriving on its own after the login and before the prompt', ['passphrase\r'], ['\n']],
  ])(
    'discards an empty line %s, and takes the asset typed at the settlement prompt without asking for confirmation',
    async (_name, typed, arriving) => {
      const pem = syntheticPem();
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
        typed: typed.map((value) => Buffer.from(value)),
        typedAtPrompt: new Map([[settlementPrompt, [Buffer.from(`USDC\n${pem}`)]]]),
        arrivingAfterLogin: arriving.map((value) => Buffer.from(value)),
      });

      expect(result.exitCode).toBe(0);
      expect(result.terminal.events).not.toContain(`stderr:${confirmationPrompt}`);
      expect(result.passphrases).toEqual(['passphrase']);
      expect(result.scene.calls[2]?.input).toMatchObject({
        keyName,
        privateKeyPem: pem,
        confirmedSettlementAsset: 'USDC',
      });
    },
  );

  it('refuses an empty key name typed at the key name prompt before creating a request', async () => {
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase'],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[keyNamePrompt, [Buffer.from('\n')]]]),
    });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(result.stderr).toContain('A key name is required.\n');
  });
});

describe('stendar connections settlement prompts at the terminal', () => {
  const settleAt = (typedAtPrompt: ReadonlyMap<string, readonly Buffer[]>) =>
    runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt,
    });

  it('shows the settlement answer as it is typed and ends the prompt line before the key prompt', async () => {
    const pem = syntheticPem();
    const result = await settleAt(
      new Map([
        [settlementPrompt, [Buffer.from('USDC\r')]],
        [keyPrompt, [Buffer.from(pem)]],
      ]),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(`${settlementPrompt}USDC\n${keyPrompt}`);
    expect(result.scene.calls[2]?.input).toMatchObject({ confirmedSettlementAsset: 'USDC' });
  });

  it('shows the confirmation answer as it is typed and ends the prompt line', async () => {
    const pem = syntheticPem();
    const result = await settleAt(
      new Map([
        [settlementPrompt, [Buffer.from('\r')]],
        [confirmationPrompt, [Buffer.from('USD\r')]],
        [keyPrompt, [Buffer.from(pem)]],
      ]),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(`${settlementPrompt}\n`);
    expect(result.stderr).toContain(`${confirmationPrompt}USD\n${keyPrompt}`);
    expect(result.scene.calls[2]?.input).toMatchObject({ confirmedSettlementAsset: 'USD' });
  });

  it.each([
    [
      'stderr is piped or redirected',
      { isTTY: false, rows: 24, columns: 80 },
      'The settlement asset prompt is shown only on a terminal. Keep stderr on the terminal, not piped or redirected, or pass --settlement-asset USD, USDC, or detect.',
    ],
    [
      'the terminal is too small for the prompt and its longest answer',
      { isTTY: true, rows: 1, columns: 30 },
      'The terminal is too small to show the settlement asset prompt with its longest answer. Make the terminal larger, or pass --settlement-asset USD, USDC, or detect.',
    ],
  ])(
    'refuses the settlement prompt without showing it when %s, names --settlement-asset and not the terms, before any call',
    async (_case, stderrShape, refusal) => {
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
        typed: [Buffer.from('passphrase\r')],
        typedAtPrompt: new Map([[settlementPrompt, [Buffer.from('USDC\r')]]]),
        stderrShape,
      });

      expect(result.exitCode).toBe(2);
      expect(result.scene.calls).toEqual([]);
      expect(result.stderr).not.toContain(settlementPrompt);
      expect(result.stderr).toContain(`${refusal}\n`);
      expect(result.stderr).not.toContain('terms');
    },
  );

  it('refuses a settlement answer longer than the prompt shows, before any call', async () => {
    const result = await settleAt(new Map([[settlementPrompt, [Buffer.from('detectx\r')]]]));

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(result.stderr).toContain(`${settlementPrompt}detect\n${unshownAnswerText}\n`);
  });

  it.each([
    ['Ctrl-C', '\u0003\r'],
    ['Ctrl-D', '\u0004\r'],
  ])(
    'cancels the settlement answer on %s before any call, ends the prompt line, and says the answer was cancelled',
    async (_key, typed) => {
      const result = await settleAt(new Map([[settlementPrompt, [Buffer.from(typed)]]]));

      expect(result.exitCode).toBe(2);
      expect(result.scene.calls).toEqual([]);
      expect(result.stderr).toContain(`${settlementPrompt}\n${cancelledAnswerText}\n`);
    },
  );

  it.each([
    ['one coalesced chunk', (value: string) => [Buffer.from(value)]],
    ['one chunk per byte', bytewise],
  ])(
    'takes no settlement answer typed ahead of its prompt from %s, and waits for the one typed after it',
    async (_name, chunked) => {
      const pem = syntheticPem();
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
        typed: [Buffer.from('passphrase\r'), ...chunked('\n\n\n\nUSD\n')],
        typedAtPrompt: new Map([
          [settlementPrompt, [Buffer.from('USDC\r')]],
          [keyPrompt, [Buffer.from(pem)]],
        ]),
      });

      expect(result.exitCode).toBe(0);
      expect(result.terminal.events).not.toContain(`stderr:${confirmationPrompt}`);
      expect(result.scene.calls[2]?.input).toMatchObject({ confirmedSettlementAsset: 'USDC' });
    },
  );

  it('cancels the key name on Ctrl-C before any call and says the answer was cancelled, not a secret', async () => {
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase'],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[keyNamePrompt, [Buffer.from('\u0003')]]]),
    });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(result.stderr).toContain(`${cancelledAnswerText}\n`);
    expect(result.stderr).not.toContain(cancelledSecretText);
  });
});

describe('stendar connections key input refusals', () => {
  it.each([
    ['an extra argument', (pem: string) => ['connections', 'add', 'coinbase', pem]],
    [
      'an unknown inline option',
      (pem: string) => ['connections', 'add', 'coinbase', `--private-key=${pem}`],
    ],
    [
      'an unknown option with a value',
      (pem: string) => ['connections', 'fulfill', requestId, '--key', pem],
    ],
  ])(
    'rejects a key passed as %s with the forbidden-secret message, exits 2, never connects, and never prints the key',
    async (_name, argv) => {
      const pem = syntheticPem();

      const result = await parseWithoutConnecting(argv(pem));

      expect(result.exitCode).toBe(2);
      expect(result.connected).not.toHaveBeenCalled();
      expect(JSON.parse(result.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(result.stderr).toBe(`${forbiddenSecretText}\n`);
      expectNoKeyIn(result, pem);
    },
  );

  it('reads no environment variable as the key and refuses before creating a request when no key channel is available', async () => {
    const pem = syntheticPem();
    const scene = world(enrollmentResponses());
    const { input } = nonTerminal({}, pipedStdin([Buffer.from(pem)]));

    const result = await run({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      scene,
      input,
      env: {
        STENDAR_COINBASE_PRIVATE_KEY: pem,
        COINBASE_PRIVATE_KEY: pem,
        STENDAR_SECRET: pem,
        STENDAR_KEY_FD: String(keyFd),
      },
    });

    expect(result.exitCode).toBe(2);
    expect(scene.calls).toEqual([]);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'KEY_INPUT_REJECTED' }),
    );
    expect(result.stderr).toContain('--key-fd');
    expectNoKeyIn(result, pem);
  });

  it('refuses a descriptor key longer than 8,192 bytes, sends no fulfillment, and zeroes the bytes it read', async () => {
    const oversized = Buffer.alloc(8_193, 0x41);
    const scene = world(enrollmentResponses());
    const { input } = nonTerminal({ [keyFd]: oversized });

    const result = await run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--key-fd',
        String(keyFd),
        '--secret-fd',
        String(loginFd),
      ],
      scene,
      input,
    });

    expect(result.exitCode).toBe(2);
    expect(operationsOf(scene.calls)).not.toContain('connections.enrollment-request.fulfill');
    expect(result.stderr).toBe('The private key is longer than 8,192 bytes.\n');
    expect(oversized.every((byte) => byte === 0)).toBe(true);
  });

  it('refuses a terminal key whose lines add up to more than 8,192 bytes, sends no fulfillment, and restores the terminal mode', async () => {
    const lines = syntheticPem().trimEnd().split('\n');
    const body = `${'A'.repeat(63)}\n`.repeat(130);
    const typed = `passphrase\r${lines[0]}\n${body}${lines.at(-1)}\n`;
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      typed: [Buffer.from(typed)],
    });

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).not.toContain(
      'connections.enrollment-request.fulfill',
    );
    expect(result.stderr).toContain('The private key is longer than 8,192 bytes.\n');
    expect(result.terminal.isRaw).toBe(false);
    expect(result.terminal.events.findLast((event) => event.startsWith('raw:'))).toBe('raw:false');
  });

  it('accepts a terminal key of exactly 8,192 bytes', async () => {
    const pem = syntheticPem();
    const padding = 8_192 - Buffer.byteLength(pem);
    const typed = `passphrase\r${'\n'.repeat(padding)}${pem}`;
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      typed: [Buffer.from(typed)],
    });

    expect(result.exitCode).toBe(0);
    expect(result.scene.calls[2]?.input.privateKeyPem).toBe(pem);
  });

  it('refuses a terminal key of 8,193 bytes', async () => {
    const pem = syntheticPem();
    const padding = 8_193 - Buffer.byteLength(pem);
    const typed = `passphrase\r${'\n'.repeat(padding)}${pem}`;
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      typed: [Buffer.from(typed)],
    });

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).not.toContain(
      'connections.enrollment-request.fulfill',
    );
    expect(result.stderr).toContain('The private key is longer than 8,192 bytes.\n');
  });

  it('cancels on an interrupt during the key prompt, sends no fulfillment, prints none of the typed key, and restores the terminal mode', async () => {
    const pem = syntheticPem();
    const partial = pem.slice(0, 90);
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      typed: [Buffer.from(`passphrase\r${partial}\u0003`)],
    });

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).toEqual([
      'connections.enrollment-request.create',
      'connections.enrollment-request.claim',
    ]);
    expect(result.stderr).toContain(`${cancelledSecretText}\n`);
    expect(result.terminal.isRaw).toBe(false);
    expectNoKeyIn(result, pem);
  });

  it.each([
    ['accepted', () => fulfilled()],
    ['failed', () => failedFulfillment('credential_rejected')],
    [
      'lost',
      () => {
        throw transportLostAfterWrite();
      },
    ],
  ])(
    'zeroes the descriptor key bytes after the fulfillment is %s',
    async (_outcome, fulfillResult) => {
      const pemBytes = Buffer.from(syntheticPem());
      const respond = enrollmentResponses();
      const scene = world((operationId, values) =>
        operationId === 'connections.enrollment-request.fulfill'
          ? fulfillResult()
          : respond(operationId, values),
      );
      const { input } = nonTerminal({ [keyFd]: pemBytes });

      await run({
        argv: [
          'connections',
          'add',
          'coinbase',
          '--key-name',
          keyName,
          '--key-fd',
          String(keyFd),
          '--secret-fd',
          String(loginFd),
        ],
        scene,
        input,
      });

      expect(operationsOf(scene.calls)).toContain('connections.enrollment-request.fulfill');
      expect(pemBytes.every((byte) => byte === 0)).toBe(true);
    },
  );

  it('zeroes the stdin chunks that carried the key after the fulfillment returns', async () => {
    const pem = syntheticPem();
    const chunks = [Buffer.from(pem.slice(0, 50)), Buffer.from(pem.slice(50))];
    const scene = world(enrollmentResponses());
    const { input } = nonTerminal({}, pipedStdin(chunks));

    const result = await run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--secret-fd',
        String(loginFd),
      ],
      scene,
      input,
    });

    expect(result.exitCode).toBe(0);
    expect(scene.calls[2]?.input.privateKeyPem).toBe(pem);
    for (const chunk of chunks) expect(chunk.every((byte) => byte === 0)).toBe(true);
  });
});

const runOnKeyDescriptor = async (
  argv: readonly string[],
  respond: Responder,
  pem: string = syntheticPem(),
) => {
  const scene = world(respond);
  const { input, fds } = nonTerminal({ [keyFd]: Buffer.from(pem) });
  const result = await run({ argv, scene, input });
  return { ...result, scene, fds, pem };
};

const runWithDescriptorKey = (
  argv: readonly string[],
  respond: Responder,
  pem: string = syntheticPem(),
) => runOnKeyDescriptor([...argv, ...descriptorArgs], respond, pem);

const replacing =
  (kind: 'new_connection' | 'credential_replacement'): Responder =>
  (operationId, values) =>
    operationId === 'connections.enrollment-request.read'
      ? { kind: 'visible', request: requestRecord(kind) }
      : enrollmentResponses()(operationId, values);

describe('stendar connections fulfill', () => {
  it('reads the request, then claims and fulfills a new-connection request with fresh identities and prints the human view', async () => {
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', keyName, '--settlement-asset', 'USD'],
      replacing('new_connection'),
    );

    expect(result.exitCode).toBe(0);
    expect(operationsOf(result.scene.calls)).toEqual([
      'connections.enrollment-request.read',
      'connections.enrollment-request.claim',
      'connections.enrollment-request.fulfill',
    ]);
    const [read, claim, fulfill] = result.scene.calls;
    expect(read).toMatchObject({
      operationId: 'connections.enrollment-request.read',
      input: { requestId },
      identity: undefined,
    });
    expect(identityOf(claim).idempotencyKey).not.toBe(identityOf(fulfill).idempotencyKey);
    expect(fulfill?.input).toMatchObject({
      requestId,
      claimId,
      keyName,
      privateKeyPem: result.pem,
    });
    expect(JSON.parse(result.stdout)).toEqual(fulfilled());
    expect(result.stderr).toBe(`${sharedKeyRiskLine}\n`);
  });

  it('refuses a credential-replacement request as unavailable in this beta after reading it, before claiming it or reading any key', async () => {
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', keyName],
      replacing('credential_replacement'),
    );

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).toEqual(['connections.enrollment-request.read']);
    expect(result.fds.read).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope(
        { kind: 'command-failed', code: 'CREDENTIAL_REPLACEMENT_UNAVAILABLE' },
        lastSent(result.scene),
      ),
    );
    expect(result.stderr).toBe(
      `Credential replacement is unavailable in this beta. Decline the request with: stendar connections decline ${requestId}\n`,
    );
  });

  it('prints an unknown request and exits 2 without claiming it', async () => {
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', keyName],
      (operationId) => {
        if (operationId === 'connections.enrollment-request.read') return { kind: 'unknown' };
        throw new Error(`unexpected operation ${operationId}`);
      },
    );

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).toEqual(['connections.enrollment-request.read']);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'unknown' }, lastSent(result.scene)),
    );
  });

  it('reports a visible read that lacks its request as a malformed answer and exits 3 without claiming it', async () => {
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', keyName],
      (operationId) => {
        if (operationId === 'connections.enrollment-request.read') return { kind: 'visible' };
        throw new Error(`unexpected operation ${operationId}`);
      },
    );

    expect(result.exitCode).toBe(3);
    expect(operationsOf(result.scene.calls)).toEqual(['connections.enrollment-request.read']);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope(
        { kind: 'command-failed', code: 'MALFORMED_RESPONSE' },
        lastSent(result.scene),
      ),
    );
  });

  it('prints the failure reason of a failed fulfillment, exits non-zero, and leaves the request pending for a retry', async () => {
    const failure = failedFulfillment('credential_rejected');
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', keyName],
      (operationId, values) =>
        operationId === 'connections.enrollment-request.fulfill'
          ? failure
          : replacing('new_connection')(operationId, values),
    );

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).toEqual([
      'connections.enrollment-request.read',
      'connections.enrollment-request.claim',
      'connections.enrollment-request.fulfill',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(failure, lastSent(result.scene)));
    expect(printedField(result.stdout, 'result', 'request', 'state')).toBe('pending');
    expect(result.stderr).toBe(
      `The key was not accepted: credential_rejected. The request stays pending. Retry with: stendar connections fulfill ${requestId} --key-name ${keyName} ${descriptorAdvice}\n`,
    );
  });

  it.each([
    ['credential_rejected', 'The key was not accepted: credential_rejected.'],
    [
      'credential_can_transfer',
      'This key can move funds out of Coinbase, so Stendar did not connect it.',
    ],
    ['settlement_asset_unknown', 'Coinbase showed no USD or USDC account in this portfolio.'],
  ] as const)(
    'names the state of a request that ended and advises no retry after a fulfillment failed with %s',
    async (reason, message) => {
      const failure = failedFulfillment(reason);
      const ended = { ...failure, request: { ...failure.request, state: 'withdrawn' } };
      const result = await runWithDescriptorKey(
        ['connections', 'fulfill', requestId, '--key-name', keyName],
        (operationId, values) =>
          operationId === 'connections.enrollment-request.fulfill'
            ? ended
            : replacing('new_connection')(operationId, values),
      );

      expect(result.exitCode).toBe(2);
      expect(printedField(result.stdout, 'result', 'request', 'state')).toBe('withdrawn');
      expect(result.stderr).toBe(`${message} The request is now withdrawn.\n`);
    },
  );

  it('prints the transfer refusal with the view-and-trade retry and the override retry for credential_can_transfer, exits 2, and sends no withdrawal-risk acceptance', async () => {
    const failure = failedFulfillment('credential_can_transfer');
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', keyName],
      (operationId, values) =>
        operationId === 'connections.enrollment-request.fulfill'
          ? failure
          : replacing('new_connection')(operationId, values),
    );

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls[2]?.input).not.toHaveProperty('acceptWithdrawalRisk');
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(failure, lastSent(result.scene)));
    expect(result.stderr).toBe(`${transferRefusalLine(requestId, keyName)}\n`);
  });

  it('advises an override that fulfills with the same key name and settlement asset, now accepting the withdrawal risk', async () => {
    const pem = syntheticPem();
    const refused = await runWithDescriptorKey(
      ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USDC'],
      (operationId, values) =>
        operationId === 'connections.enrollment-request.fulfill'
          ? failedFulfillment('credential_can_transfer')
          : enrollmentResponses()(operationId, values),
      pem,
    );
    const advised = /To connect this key anyway, run: stendar (.+)$/mu.exec(refused.stderr)?.[1];
    const retried = await runOnKeyDescriptor(
      adviceWords(
        advised?.replace('<key fd>', String(keyFd)).replace('<passphrase fd>', String(loginFd)),
      ),
      replacing('new_connection'),
      pem,
    );

    expect(retried.exitCode).toBe(0);
    const {
      callerRequestId: _refusedCaller,
      idempotencyKey: _refusedKey,
      ...refusedFields
    } = refused.scene.calls.at(-1)?.input ?? {};
    const {
      callerRequestId: _retriedCaller,
      idempotencyKey: _retriedKey,
      ...retriedFields
    } = retried.scene.calls.at(-1)?.input ?? {};
    expect(retriedFields).toEqual({ ...refusedFields, acceptWithdrawalRisk: true });
  });

  it('advises a placeholder for a key name it cannot print safely', async () => {
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', 'key one\u001b[2J'],
      (operationId, values) =>
        operationId === 'connections.enrollment-request.fulfill'
          ? failedFulfillment('credential_can_transfer')
          : replacing('new_connection')(operationId, values),
    );

    expect(result.stderr).toContain(
      `run: stendar connections fulfill ${requestId} --key-name <key name> ${descriptorAdvice} --accept-withdrawal-risk`,
    );
  });

  it.each([
    ['a pasted base64 secret', Buffer.from('a pasted Coinbase API secret').toString('base64')],
    ['a private key line', `MHcCAQEE${'A'.repeat(56)}`],
  ])('advises a placeholder instead of echoing a key name shaped like %s', async (_shape, name) => {
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', name],
      (operationId, values) =>
        operationId === 'connections.enrollment-request.fulfill'
          ? failedFulfillment('credential_rejected')
          : replacing('new_connection')(operationId, values),
    );

    expect(result.stderr).toContain(
      `Retry with: stendar connections fulfill ${requestId} --key-name <key name> ${descriptorAdvice}`,
    );
    expect(result.stderr).not.toContain(name);
  });

  it('keeps the settlement asset in the view-and-trade retry of a transfer refusal', async () => {
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', keyName, '--settlement-asset', 'USDC'],
      (operationId, values) =>
        operationId === 'connections.enrollment-request.fulfill'
          ? failedFulfillment('credential_can_transfer')
          : replacing('new_connection')(operationId, values),
    );

    expect(result.stderr).toContain(
      `Connect a view-and-trade key with: stendar connections fulfill ${requestId} --key-name <key name> --settlement-asset USDC ${descriptorAdvice}.`,
    );
  });

  it('sends acceptWithdrawalRisk true on the fulfillment when --accept-withdrawal-risk is given', async () => {
    const result = await runWithDescriptorKey(
      ['connections', 'fulfill', requestId, '--key-name', keyName, '--accept-withdrawal-risk'],
      replacing('new_connection'),
    );

    expect(result.exitCode).toBe(0);
    expect(result.scene.calls[2]?.input).toMatchObject({
      requestId,
      claimId,
      acceptWithdrawalRisk: true,
    });
  });
});

describe('stendar connections settlement asset', () => {
  it.each([
    ['--settlement-asset detect', ['--settlement-asset', 'detect']],
    ['no flag and no terminal', []],
  ])('%s omits the confirmed settlement asset so fulfillment detects it', async (_name, flags) => {
    const result = await runWithDescriptorKey(
      ['connections', 'add', 'coinbase', '--key-name', keyName, ...flags],
      enrollmentResponses(),
    );

    expect(result.exitCode).toBe(0);
    expect(result.scene.calls[2]?.input).not.toHaveProperty('confirmedSettlementAsset');
  });

  it('prints the documented settlement message on settlement_asset_unknown, exits non-zero, and leaves the request pending', async () => {
    const failure = failedFulfillment('settlement_asset_unknown');
    const result = await runWithDescriptorKey(
      ['connections', 'add', 'coinbase', '--key-name', keyName],
      enrollmentResponses(failure),
    );

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).toEqual([
      'connections.enrollment-request.create',
      'connections.enrollment-request.claim',
      'connections.enrollment-request.fulfill',
    ]);
    expect(printedField(result.stdout, 'result', 'request', 'state')).toBe('pending');
    expect(result.stderr).toBe(`${settlementUnknownLine}\n`);
  });

  it('refuses a settlement answer other than USD, USDC, or detect before creating a request', async () => {
    const pem = syntheticPem();
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[settlementPrompt, [Buffer.from(`EUR\r${pem}`)]]]),
    });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(result.stderr).toContain('Answer USD, USDC, or detect.\n');
  });
});

describe('stendar connections requests and decline', () => {
  it('lists pending requests with requester, connector, rail, and expiry', async () => {
    const page = { kind: 'listed', items: [requestRecord('new_connection')], nextCursor: null };
    const scene = world(() => page);

    const result = await run({
      argv: ['connections', 'requests', '--limit', '5', '--cursor', 'c1'],
      scene,
    });

    expect(result.exitCode).toBe(0);
    expect(scene.calls).toEqual([
      {
        operationId: 'connections.enrollment-request.list',
        input: { states: ['pending'], limit: 5, cursor: 'c1' },
        identity: undefined,
        requestId: lastSent(scene),
      },
    ]);
    expect(printedItems(result.stdout).items[0]).toMatchObject({
      requesterKind: 'agent',
      requesterId: 'agent-1',
      connectorId: 'coinbase-advanced-trade',
      rail: 'live_rail',
      expiresAt: '2026-11-07T11:00:00.000Z',
    });
  });

  const declinedRequest = { ...requestRecord('new_connection'), state: 'declined', version: 2 };
  const declineAnswer = (replayed: boolean) => ({
    ...acceptedRequest,
    version: { ...acceptedRequest.version, value: 2 },
    request: declinedRequest,
    replayed,
  });

  it('exits 0 or 2 for each decline kind as connections.enrollment-request.decline declares it', async () => {
    const answers: Readonly<Record<string, unknown>> = {
      accepted: declineAnswer(false),
      rejected: { kind: 'rejected', reason: 'not_pending' },
    };
    const table = enrollmentRequestDeclineContract.resultOutcomes;
    const outcomes: Readonly<Record<string, string>> =
      table.kind === 'by-result-kind' ? table.outcomes : {};
    expect(Object.keys(outcomes).toSorted()).toEqual(Object.keys(answers).toSorted());
    for (const [kind, outcome] of Object.entries(outcomes)) {
      const result = await run({
        argv: ['connections', 'decline', requestId],
        scene: world(() => answers[kind]),
      });
      expect({ kind, exitCode: result.exitCode }).toEqual({
        kind,
        exitCode: outcome === 'succeeded' ? 0 : 2,
      });
    }
  });

  it.each([false, true])(
    'declines the request with a fresh durable identity and leads with declined, replayed %s',
    async (replayed) => {
      const scene = world(() => declineAnswer(replayed));

      const result = await run({ argv: ['connections', 'decline', requestId], scene });

      expect(result.exitCode).toBe(0);
      expect(scene.calls).toHaveLength(1);
      expect(scene.calls[0]?.operationId).toBe('connections.enrollment-request.decline');
      expect(scene.calls[0]?.input).toEqual({ ...identityOf(scene.calls[0]), requestId });
      expect(JSON.parse(result.stdout)).toEqual({
        kind: 'declined',
        record: requestReference,
        version: { revision: 'record-version.v1', kind: 'record-version', value: 2 },
        request: declinedRequest,
        replayed,
      });
      expect(renderResult(jsonRecord(JSON.parse(result.stdout))).split('\n')[0]).toBe(
        'kind:     declined',
      );
      expect(result.stderr).toBe('');
    },
  );

  const declineTrace = {
    revision: 'trace-correlation.v1',
    kind: 'trace-correlation',
    traceId: 'trace-1',
    requestId: 'request-1',
  };
  const declineInvocationRejected = {
    revision: 'invocation-rejected.v1',
    kind: 'invocation-rejected',
    code: 'OPERATION_UNKNOWN',
    retryable: false,
    fieldIssues: [],
    nextActions: [],
    trace: declineTrace,
  };
  const declineBlocker = {
    revision: 'blocker.v1',
    kind: 'blocker',
    code: 'CAPABILITY_UNAVAILABLE',
    retryable: false,
    message: 'capability family connections is unavailable until M3',
  };

  it.each(['idempotency_conflict', 'clock_uncertain', 'unknown', 'not_pending'])(
    'prints a %s refusal of the decline as a failure and exits 2',
    async (reason) => {
      const refusal = { kind: 'rejected', reason };
      const scene = world(() => refusal);

      const result = await run({ argv: ['connections', 'decline', requestId], scene });

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(refusal, lastSent(scene)));
      expect(result.stderr).toBe('');
    },
  );

  it.each([
    {
      name: 'an operation the daemon does not have',
      describe: () => ({ kind: 'operation-unavailable' }),
      shown: {},
    },
    {
      name: 'an operation the daemon blocks until a later milestone',
      describe: (described: Readonly<Record<string, unknown>>) => ({
        ...described,
        availability: 'unavailable',
        restoringUnit: 'M3',
        blocker: declineBlocker,
      }),
      shown: { restoringUnit: 'M3', blocker: declineBlocker },
    },
  ])('reports $name as unavailable, sends no decline, and exits 2', async ({ describe, shown }) => {
    const scene = world(
      () => {
        throw new Error('an unavailable operation is never asked');
      },
      undefined,
      { describe },
    );

    const result = await run({ argv: ['connections', 'decline', requestId], scene });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual({
      requestId: matching.stringMatching(/^describe-[0-9a-f]{32}$/u),
      result: {
        kind: 'operation-unavailable',
        operationId: 'connections.enrollment-request.decline',
        ...shown,
      },
    });
    expect(result.stderr).toBe('');
    expect(scene.calls).toEqual([]);
  });

  it('prints an invocation the daemon rejected before it ran and exits 2', async () => {
    const scene = world(() => declineInvocationRejected);

    const result = await run({ argv: ['connections', 'decline', requestId], scene });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope(
        {
          ...declineInvocationRejected,
          trace: { ...declineTrace, requestId: identityOf(scene.calls[0]).callerRequestId },
        },
        lastSent(scene),
      ),
    );
    expect(result.stderr).toBe('Rejected OPERATION_UNKNOWN.\n');
  });

  const otherRequestId = `cer_${'d'.repeat(32)}`;
  const declineMismatches = (replayed: boolean) => [
    {
      name: `a request other than the one declined, replayed ${String(replayed)}`,
      response: {
        ...declineAnswer(replayed),
        record: { ...requestReference, recordId: otherRequestId },
        request: { ...declinedRequest, requestId: otherRequestId },
      },
    },
    {
      name: `a record for another request, replayed ${String(replayed)}`,
      response: {
        ...declineAnswer(replayed),
        record: { ...requestReference, recordId: otherRequestId },
      },
    },
    {
      name: `a version other than the request's, replayed ${String(replayed)}`,
      response: { ...declineAnswer(replayed), version: { ...acceptedRequest.version, value: 3 } },
    },
  ];

  it.each([
    {
      name: 'a request that is not declined',
      response: { ...declineAnswer(false), request: requestRecord('new_connection') },
    },
    { name: 'no request', response: { ...acceptedRequest, request: undefined } },
    { name: 'an unknown kind', response: { ...declineAnswer(false), kind: 'declined' } },
    {
      name: 'a secret-shaped field',
      response: { ...declineAnswer(false), clientSecret: 'leaked-value' },
    },
    ...declineMismatches(false),
    ...declineMismatches(true),
    { name: 'a refusal without a reason', response: { kind: 'rejected' } },
    {
      name: 'a refusal with a reason decline never gives',
      response: { kind: 'rejected', reason: 'already_claimed' },
    },
    {
      name: 'a refusal with an unexpected field',
      response: { kind: 'rejected', reason: 'not_pending', note: 'extra' },
    },
    {
      name: 'an invocation rejection that breaks the envelope',
      response: { kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' },
    },
    {
      name: 'a disclosure failure without a diagnostic reference',
      response: {
        revision: 'disclosure-failure.v1',
        kind: 'disclosure-failure',
        code: 'DISCLOSURE_FAILED',
      },
    },
  ])(
    'never reports $name as declined or refused, says the decline may have happened, and exits 6',
    async ({ response }) => {
      const scene = world(() => response);

      const result = await run({ argv: ['connections', 'decline', requestId], scene });

      expectUnread(result, scene, {
        operationId: 'connections.enrollment-request.decline',
        next: checkWith('stendar connections requests'),
        requestId,
      });
      expect(result.stdout).not.toContain('"declined"');
    },
  );
});

describe('stendar connections add coinbase --label', () => {
  it('prints each secret-shaped label issue on stderr without the supplied label, exits 2, and claims nothing', async () => {
    const label = 'MarketDataSyncAgent2';
    const rejection = {
      kind: 'rejected',
      reason: 'invalid-request',
      fieldIssues: [
        {
          revision: 'field-issue.v1',
          kind: 'field-issue',
          path: ['label'],
          code: 'SECRET_MATERIAL_SHAPED',
          message: 'value looks like a credential, key, or recovery code',
        },
      ],
    };
    const result = await runWithDescriptorKey(
      ['connections', 'add', 'coinbase', '--label', label, '--key-name', keyName],
      () => rejection,
    );

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).toEqual(['connections.enrollment-request.create']);
    expect(result.scene.calls[0]?.input.label).toBe(label);
    expect(result.fds.read).toEqual([]);
    expect(result.stderr).toBe('label: value looks like a credential, key, or recovery code\n');
    expect(result.stdout).not.toContain(label);
    expect(result.stderr).not.toContain(label);
  });
});

describe('stendar connections flag values', () => {
  it.each([
    [
      ['connections', 'add', 'coinbase', '--rail', 'paper'],
      '--rail must be live_rail or verification_fixture.',
    ],
    [
      ['connections', 'add', 'coinbase', '--settlement-asset', 'EUR'],
      '--settlement-asset must be USD, USDC, or detect.',
    ],
    [
      ['connections', 'fulfill', requestId, '--key-fd', 'seven'],
      '--key-fd must be a file descriptor number.',
    ],
    [
      ['connections', 'add', 'coinbase', '--key-fd', '3', '--secret-fd', '3'],
      '--key-fd and --secret-fd must name different descriptors.',
    ],
  ])('rejects %j with exit 2 before connecting', async (argv, message) => {
    const result = await parseWithoutConnecting(argv);

    expect(result.exitCode).toBe(2);
    expect(result.connected).not.toHaveBeenCalled();
    expect(result.stderr).toBe(`${message}\n`);
  });

  it('creates the request on the verification fixture rail when --rail verification_fixture is given', async () => {
    const rail = 'verification_fixture';
    const connected = fulfilled();
    const result = await runWithDescriptorKey(
      ['connections', 'add', 'coinbase', '--rail', rail, '--key-name', keyName],
      (operationId, input) =>
        operationId === 'connections.enrollment-request.create'
          ? { ...created, request: { ...created.request, rail } }
          : enrollmentResponses({
              ...connected,
              connection: { ...connected.connection, rail },
            })(operationId, input),
    );

    expect(result.exitCode).toBe(0);
    expect(result.scene.calls[0]?.input.rail).toBe('verification_fixture');
  });
});

describe('stendar connections piped key', () => {
  const pipedRun = async (stdin: PipedInput) => {
    const scene = world(enrollmentResponses());
    const { input } = nonTerminal({}, stdin);
    const result = await run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        '--secret-fd',
        String(loginFd),
      ],
      scene,
      input,
    });
    return { ...result, scene };
  };

  const piecesOf = (text: string, pieces: number): readonly Buffer[] => {
    const size = Math.ceil(text.length / pieces);
    return Array.from({ length: pieces }, (_, index) =>
      Buffer.from(text.slice(index * size, (index + 1) * size)),
    );
  };

  it('passes a key split across stdin chunks to fulfill, zeroes every chunk, and leaves no copy of the key once the command ends', async () => {
    const pem = syntheticPem();
    const stdin = new PipedInput(piecesOf(pem, 3), 'end', 'paced');
    const tracking = trackSecretBuffers(pem.slice(40, 100));

    const result = await pipedRun(stdin).finally(tracking.stop);

    expect(result.exitCode).toBe(0);
    expect(result.scene.calls[2]?.input.privateKeyPem).toBe(pem);
    expect(stdin.zeroed()).toBe(true);
    expect(tracking.holding()).toBe(0);
  });

  it.each([
    [
      'more than 8,192 bytes arrive',
      () => [0, 1, 2].map(() => Buffer.from(randomBytes(2_048).toString('hex'))),
      'end',
      'The private key is longer than 8,192 bytes.',
    ],
    [
      'stdin fails after one chunk',
      () => [Buffer.from(randomBytes(32).toString('hex'))],
      'fail',
      'The private key could not be read. Pass the private key with --key-fd <fd>.',
    ],
  ] as const)(
    'refuses the key when %s, sends no fulfillment, zeroes every stdin chunk, and leaves no copy of it',
    async (_case, chunksOf, after, message) => {
      const chunks = chunksOf();
      const stdin = new PipedInput(chunks, after, 'paced');
      const tracking = trackSecretBuffers(chunks[0]!.toString('utf8').slice(0, 64));

      const result = await pipedRun(stdin).finally(tracking.stop);

      expect(result.exitCode).toBe(2);
      expect(operationsOf(result.scene.calls)).not.toContain(
        'connections.enrollment-request.fulfill',
      );
      expect(result.stderr).toBe(`${message}\n`);
      expect(stdin.zeroed()).toBe(true);
      expect(tracking.holding()).toBe(0);
    },
  );

  it('refuses an empty stdin and sends no fulfillment', async () => {
    const result = await pipedRun(new PipedInput([], 'end'));

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).not.toContain(
      'connections.enrollment-request.fulfill',
    );
    expect(result.stderr).toBe('No private key was given.\n');
  });
});

describe('stendar connections output order', () => {
  it('emits the connection human view before each warning line across stdout and stderr', async () => {
    const result = await runWithDescriptorKey(
      ['connections', 'add', 'coinbase', '--key-name', keyName, '--accept-withdrawal-risk'],
      enrollmentResponses(fulfilled(['key_can_transfer', 'shared_key_risk'])),
    );

    expect(result.exitCode).toBe(0);
    const view = result.channels.findIndex(
      (entry) => entry.startsWith('stdout:') && entry.includes(connectionId),
    );
    const transfer = result.channels.indexOf(`stderr:${keyCanTransferLine}\n`);
    const shared = result.channels.indexOf(`stderr:${sharedKeyRiskLine}\n`);
    expect(view).toBeGreaterThanOrEqual(0);
    expect(transfer).toBeGreaterThan(view);
    expect(shared).toBeGreaterThan(transfer);
  });
});

describe('stendar connections command recognition', () => {
  it('recognizes exactly the registered connections command kinds among curated commands', () => {
    const key = {
      keyName,
      settlement: 'USD',
      keyFd: undefined,
      loginFromDescriptor: true,
      acceptWithdrawalRisk: false,
      inputArguments: ['--secret-fd', '<passphrase fd>'],
    } as const;
    const connectionsCommands: readonly ConnectionsCommand[] = [
      { kind: 'connections-add', label: undefined, rail: 'live_rail', key },
      { kind: 'connections-fulfill', requestId, key },
      { kind: 'connections-requests', limit: undefined, cursor: undefined },
      { kind: 'connections-decline', requestId },
      { kind: 'connections-list', limit: undefined, cursor: undefined },
      { kind: 'connections-show', connectionId },
      { kind: 'connections-refresh', connectionId },
      { kind: 'connections-disconnect', connectionId, acknowledgeOutstanding: undefined },
    ];
    const otherCommands: readonly CuratedCommand[] = [
      { kind: 'books-list', operationId: 'books.orders.list', limit: undefined, cursor: undefined },
      { kind: 'books-balances', connectionId, limit: undefined, cursor: undefined },
      { kind: 'credential-list' },
      { kind: 'requests-show', requestId },
    ];
    for (const command of connectionsCommands) expect(isConnectionsCommand(command)).toBe(true);
    for (const command of otherCommands) expect(isConnectionsCommand(command)).toBe(false);
  });
});

describe('stendar connections delayed line feed', () => {
  const delayed = ({
    afterSettlementPrompt,
    atConfirmation,
  }: {
    readonly afterSettlementPrompt: readonly string[];
    readonly atConfirmation?: readonly string[];
  }) =>
    runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([
        [settlementPrompt, afterSettlementPrompt.map((value) => Buffer.from(value))],
        ...(atConfirmation === undefined
          ? []
          : [[confirmationPrompt, atConfirmation.map((value) => Buffer.from(value))] as const]),
      ]),
    });

  it.each(['USD', 'USDC'] as const)(
    'takes no %s typed in the same burst as a blank settlement answer, and waits for the answer typed at the confirmation prompt',
    async (asset) => {
      const pem = syntheticPem();
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
        typed: [Buffer.from('passphrase\r')],
        typedAtPrompt: new Map([
          [settlementPrompt, [Buffer.from(`\n${asset}\n`)]],
          [confirmationPrompt, [Buffer.from('detect\r')]],
          [keyPrompt, [Buffer.from(pem)]],
        ]),
      });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(`${confirmationPrompt}detect\n`);
      expect(result.scene.calls[2]?.input).not.toHaveProperty('confirmedSettlementAsset');
      expect(result.scene.calls[2]?.input.privateKeyPem).toBe(pem);
    },
  );

  it('discards a PEM pasted in the same burst as a blank settlement answer before the confirmation prompt, and fails closed before any call or key read', async () => {
    const pem = syntheticPem();
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[settlementPrompt, [Buffer.from(`\n${pem}`)]]]),
      endsAtPrompt: confirmationPrompt,
    });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(result.terminal.events).not.toContain(`stderr:${keyPrompt}`);
    expect(result.stderr).toContain(inputEndedLine);
    expectNoKeyIn(result, pem);
  });

  it('fails closed before any call after three empty confirmation answers', async () => {
    const result = await delayed({ afterSettlementPrompt: ['\n'], atConfirmation: ['\n'] });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(
      result.terminal.events.filter((event) => event === `stderr:${confirmationPrompt}`),
    ).toHaveLength(3);
    expect(result.stderr).toContain(notConfirmedLine);
  });

  it('fails closed before any call when stdin ends at the confirmation prompt', async () => {
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[settlementPrompt, [Buffer.from('\n')]]]),
      endsAtPrompt: confirmationPrompt,
    });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(result.stderr).toContain(inputEndedLine);
  });

  it('fails closed before any call when the confirmation is cancelled, ends the prompt line, and says the answer was cancelled', async () => {
    const result = await delayed({ afterSettlementPrompt: ['\n'], atConfirmation: ['\u0003'] });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(result.stderr).toContain(`${confirmationPrompt}\n${cancelledAnswerText}\n`);
  });

  it('fails closed before any call on an invalid confirmation, and repeats it only in the prompt echo', async () => {
    const result = await delayed({
      afterSettlementPrompt: ['\n'],
      atConfirmation: ['EURO\n'],
    });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(result.stderr.split(confirmationPrompt).at(-1)).toBe(
      'EURO\nAnswer USD, USDC, or detect.\n',
    );
    expect(result.stdout).not.toContain('EURO');
  });

  it('refuses a first key line that is not the PEM BEGIN line and sends no fulfillment', async () => {
    const pem = syntheticPem();
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[keyPrompt, [Buffer.from(`not a key\n${pem}`)]]]),
    });

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).not.toContain(
      'connections.enrollment-request.fulfill',
    );
    expect(result.stderr).toContain('The private key must start with its BEGIN line.\n');
    expect(result.stderr).not.toContain('not a key');
    expect(result.terminal.isRaw).toBe(false);
    expectNoKeyIn(result, pem);
  });
});

describe('stendar connections settlement answers at end of input', () => {
  const tokens = ['USD', 'USDC', 'detect'] as const;

  it.each(tokens)(
    'accepts %s at the initial prompt when a line ending terminates it',
    async (token) => {
      const pem = syntheticPem();
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
        typed: [Buffer.from('passphrase\r')],
        typedAtPrompt: new Map([
          [settlementPrompt, [Buffer.from(`${token}\n`)]],
          [keyPrompt, [Buffer.from(pem)]],
        ]),
      });

      expect(result.exitCode).toBe(0);
      expect(result.scene.calls[2]?.input.privateKeyPem).toBe(pem);
    },
  );

  it.each(tokens)(
    'fails closed before any call when %s at the initial prompt is cut off by end of input',
    async (token) => {
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
        typed: [Buffer.from('passphrase\r')],
        typedAtPrompt: new Map([[settlementPrompt, [Buffer.from(token)]]]),
        endsAtPrompt: settlementPrompt,
      });

      expect(result.exitCode).toBe(2);
      expect(result.scene.calls).toEqual([]);
      expect(result.stderr).toContain(inputEndedLine);
    },
  );

  it.each(tokens)(
    'fails closed before any call when %s at the confirmation prompt is cut off by end of input',
    async (token) => {
      const result = await runOnTerminal({
        argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
        typed: [Buffer.from('passphrase\r')],
        typedAtPrompt: new Map([
          [settlementPrompt, [Buffer.from('\n')]],
          [confirmationPrompt, [Buffer.from(token)]],
        ]),
        endsAtPrompt: confirmationPrompt,
      });

      expect(result.exitCode).toBe(2);
      expect(result.scene.calls).toEqual([]);
      expect(result.stderr).toContain(inputEndedLine);
    },
  );
});

const blankKeyNameAnswersDocumented = 3;

describe('stendar connections terminal input cleanup', () => {
  const failing = (atConfirmation: string) =>
    runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([
        [settlementPrompt, [Buffer.from('\n')]],
        [confirmationPrompt, [Buffer.from(atConfirmation)]],
      ]),
    });

  it.each([
    ['cancellation', '\u0003leftover-after-cancel\n'],
    ['an invalid answer', 'EURO-PROBE\nleftover-after-invalid\n'],
  ])('leaves no unread terminal bytes for a later read after %s', async (_name, typed) => {
    const result = await failing(typed);

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(await unreadAfterTheCommand(result.terminal)).toBe(nothingUnread);
    for (const chunk of result.terminal.released)
      expect(chunk.every((byte) => byte === 0)).toBe(true);
  });

  it('zeroes and drops a multi-line PEM pasted after a delayed line feed, so a later read finds none of it', async () => {
    const pem = syntheticPem();
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([
        [settlementPrompt, [Buffer.from(`\n${pem}`)]],
        [confirmationPrompt, [Buffer.from('\u0003')]],
      ]),
    });

    expect(result.exitCode).toBe(2);
    expect(result.scene.calls).toEqual([]);
    expect(await unreadAfterTheCommand(result.terminal)).toBe(nothingUnread);
    for (const chunk of result.terminal.released)
      expect(chunk.every((byte) => byte === 0)).toBe(true);
    expectNoKeyIn(result, pem);
  });

  it('leaves no unread terminal bytes for a later read after a successful enrollment', async () => {
    const pem = syntheticPem();
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[keyPrompt, [Buffer.from(`${pem}trailing-line\n`)]]]),
    });

    expect(result.exitCode).toBe(0);
    expect(result.scene.calls[2]?.input.privateKeyPem).toBe(pem);
    expect(await unreadAfterTheCommand(result.terminal)).toBe(nothingUnread);
    for (const chunk of result.terminal.released)
      expect(chunk.every((byte) => byte === 0)).toBe(true);
  });

  const keyLimitBytes = 8_192;

  const refusedKeyStillArriving = async (pem: string, firstLines: string) => {
    const script = {
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[keyPrompt, [Buffer.from(firstLines)]]]),
      arrivingAtTheNextRead: Buffer.from(pem),
    };
    const tracking = trackSecretBuffers(pem.slice(40, 100));
    const result = await runOnTerminal(script).finally(tracking.stop);
    return { ...result, holding: tracking.holding() };
  };

  it('takes and zeroes the key lines still arriving before it refuses a key whose line ends exactly at the byte limit, so a later read finds none of them', async () => {
    const pem = syntheticPem();
    const begin = pem.split('\n')[0]!;
    const atLimit = `${begin}\n${'A'.repeat(keyLimitBytes - 1 - begin.length)}\n`;

    const result = await refusedKeyStillArriving(pem, atLimit);

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).not.toContain(
      'connections.enrollment-request.fulfill',
    );
    expect(result.stderr).toContain('The private key is longer than 8,192 bytes.\n');
    expect(result.holding).toBe(0);
    expect(result.terminal.released.at(-1)?.every((byte) => byte === 0)).toBe(true);
    expect(await unreadAfterTheCommand(result.terminal)).toBe(nothingUnread);
    expectNoKeyIn(result, pem);
  });

  it('takes the typing that arrives while the terminal is protected before it refuses a settlement answer it does not offer, so a later read finds none of it', async () => {
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[settlementPrompt, [Buffer.from('EURO\r')]]]),
      arrivingAtTheNextRead: Buffer.from('leftover-after-refusal\r'),
    });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Answer USD, USDC, or detect.');
    expect(result.terminal.arrived).toEqual([{ text: 'leftover-after-refusal\r', raw: true }]);
    expect(await unreadAfterTheCommand(result.terminal)).toBe(nothingUnread);
  });

  it('takes the typing that arrives while it protects the terminal again before it refuses a blank key name, so a later read finds none of it', async () => {
    const result = await runOnTerminal({
      argv: ['connections', 'add', 'coinbase', '--settlement-asset', 'USD'],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[keyNamePrompt, [Buffer.from('\r')]]]),
      arrivingAtTheNextRead: Buffer.from('leftover-after-the-key-name\r'),
      arrivesAtPromptWrite: blankKeyNameAnswersDocumented,
    });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('A key name is required.');
    expect(result.terminal.arrived).toEqual([{ text: 'leftover-after-the-key-name\r', raw: true }]);
    expect(await unreadAfterTheCommand(result.terminal)).toBe(nothingUnread);
  });

  it('takes the key lines that arrive while it protects the terminal again before it reports a cancelled private key, so a later read finds none of them', async () => {
    const pem = syntheticPem();
    const script = {
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      typed: [Buffer.from('passphrase\r')],
      typedAtPrompt: new Map([[keyPrompt, [Buffer.from('\u0003')]]]),
      arrivingAtTheNextRead: Buffer.from(pem),
    };
    const tracking = trackSecretBuffers(pem.slice(40, 100));
    const result = await runOnTerminal(script).finally(tracking.stop);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(cancelledSecretText);
    expect(result.terminal.arrived).toEqual([{ text: pem, raw: true }]);
    expect(tracking.holding()).toBe(0);
    expect(await unreadAfterTheCommand(result.terminal)).toBe(nothingUnread);
    expectNoKeyIn(result, pem);
  });

  it('takes and zeroes the key lines still arriving before it refuses a first line that is not the PEM BEGIN line, so a later read finds none of them', async () => {
    const pem = syntheticPem();

    const result = await refusedKeyStillArriving(pem, 'not a key\n');

    expect(result.exitCode).toBe(2);
    expect(operationsOf(result.scene.calls)).not.toContain(
      'connections.enrollment-request.fulfill',
    );
    expect(result.stderr).toContain('The private key must start with its BEGIN line.\n');
    expect(result.holding).toBe(0);
    expect(result.terminal.released.at(-1)?.every((byte) => byte === 0)).toBe(true);
    expect(await unreadAfterTheCommand(result.terminal)).toBe(nothingUnread);
    expectNoKeyIn(result, pem);
  });
});

describe('stendar connections command guard typing', () => {
  it('narrows a broad command type only by its kind and keeps its payload type', () => {
    const broad: { readonly kind: string; readonly payload: number } = {
      kind: 'connections-add',
      payload: 7,
    };
    const unionKind: {
      readonly kind: 'connections-decline' | 'books-list';
      readonly note: string;
    } = { kind: 'connections-decline', note: 'kept' };
    const other: { readonly kind: string; readonly payload: number } = {
      kind: 'connections-other',
      payload: 1,
    };

    const narrowed: readonly [ConnectionsCommand['kind'], number] | undefined =
      isConnectionsCommand(broad) ? [broad.kind, broad.payload] : undefined;
    const narrowedUnion: readonly ['connections-decline', string] | undefined =
      isConnectionsCommand(unionKind) ? [unionKind.kind, unionKind.note] : undefined;

    expect(narrowed).toEqual(['connections-add', 7]);
    expect(narrowedUnion).toEqual(['connections-decline', 'kept']);
    expect(isConnectionsCommand(other)).toBe(false);
  });
});

const settleTurns = async (turns: number) => {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
};

const consumed = async (terminal: Terminal) => {
  for (let turn = 0; turn < 50; turn += 1) {
    if (terminal.released.every((chunk) => chunk.every((byte) => byte === 0))) return;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error('the terminal chunks were never consumed');
};

const forkOnTerminal = (input: {
  readonly command: ConnectionsCommand;
  readonly terminal: Terminal;
}) => {
  const stdout = capture();
  const stderr = capture((text) => input.terminal.observe(text));
  const scene = world(enrollmentResponses());
  const fiber = Effect.runFork(
    runConnectionsCommand(
      input.command,
      {
        stdout: stdout.stream,
        stderr: stderr.stream,
        input: terminalInput(input.terminal),
        connect: () => scene.client,
        writeDescriptor: () => undefined,
        afterOutput: (text) => {
          stderr.stream.write(text);
        },
      },
      scene.client,
    ),
  );
  return { fiber, scene, stdout, stderr };
};

const addOnTerminal = (settlement: 'USD' | undefined): ConnectionsCommand => ({
  kind: 'connections-add',
  label: undefined,
  rail: 'live_rail',
  key: {
    keyName,
    settlement,
    keyFd: undefined,
    loginFromDescriptor: false,
    acceptWithdrawalRisk: false,
    inputArguments: [],
  },
});

describe('stendar connections interrupted terminal reads', () => {
  it('settles and abandons a pending settlement read on interruption, so later input stays for a later read and nothing repopulates the reader', async () => {
    const terminal = new Terminal({ typed: [] });
    const shown = terminal.shown(settlementPrompt);
    const run = forkOnTerminal({ command: addOnTerminal(undefined), terminal });
    await shown;
    terminal.arrive('US');
    await consumed(terminal);

    await Effect.runPromise(Fiber.interrupt(run.fiber));
    terminal.arrive('LATER-INPUT\n');
    await settleTurns(3);

    expect(await unreadAfterTheCommand(terminal)).toBe('LATER-INPUT');
    expect(await unreadAfterTheCommand(terminal)).toBe(nothingUnread);
    expect(run.scene.calls).toEqual([]);
    for (const chunk of terminal.released.slice(0, 1)) {
      expect(chunk.every((byte) => byte === 0)).toBe(true);
    }
  });

  it('abandons a key read interrupted after PEM lines accumulated, restores the terminal mode, and leaves later input for a later read', async () => {
    const pem = syntheticPem();
    const [begin, second] = pem.split('\n');
    const terminal = new Terminal({ typed: [] });
    const shown = terminal.shown(keyPrompt);
    const run = forkOnTerminal({ command: addOnTerminal('USD'), terminal });
    await shown;
    terminal.arrive(`${begin}\n${second}\n`);
    await consumed(terminal);

    await Effect.runPromise(Fiber.interrupt(run.fiber));
    terminal.arrive('LATER-INPUT\n');
    await settleTurns(3);

    expect(terminal.isRaw).toBe(false);
    expect(operationsOf(run.scene.calls)).not.toContain('connections.enrollment-request.fulfill');
    expect(await unreadAfterTheCommand(terminal)).toBe('LATER-INPUT');
    expect(await unreadAfterTheCommand(terminal)).toBe(nothingUnread);
    expectNoKeyIn({ stdout: run.stdout.value(), stderr: run.stderr.value() }, pem);
  });
});

describe('stendar connections terminal failures', () => {
  it('refuses the key without showing its prompt or reading the terminal when raw mode does not take effect', async () => {
    const terminal = new (class extends UnreadInput {
      isRaw = false;

      setRawMode(): this {
        return this;
      }
    })();
    const scene = world(enrollmentResponses());

    const result = await run({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      scene,
      input: {
        stdin: terminal,
        stdinIsTTY: true,
        readFileDescriptor: () => {
          throw new Error('this ceremony uses the terminal');
        },
        env: {},
        markerGate: markerGate(),
      },
    });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      'A protected terminal is required. Pass the private key with --key-fd <fd>.',
    );
    expect(result.stderr).not.toContain(keyPrompt);
    expect(terminal.reads).toBe(0);
    expect(operationsOf(scene.calls)).not.toContain('connections.enrollment-request.fulfill');
  });

  it('refuses a PEM returned while its terminal fails, wipes the consumed bytes and restores raw mode without fulfilling', async () => {
    const pem = syntheticPem();
    const bytes = Buffer.from(pem);
    const terminal = new (class extends Readable implements SecretInputStream {
      isRaw = false;
      readonly modes: boolean[] = [];

      override _read(): void {
        this.push(bytes);
        this.destroy(new Error('terminal failed during its read'));
      }

      setRawMode(mode: boolean): this {
        this.isRaw = mode;
        this.modes.push(mode);
        return this;
      }
    })();
    const scene = world(enrollmentResponses());

    const result = await run({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName, '--settlement-asset', 'USD'],
      scene,
      input: {
        stdin: terminal,
        stdinIsTTY: true,
        readFileDescriptor: () => {
          throw new Error('this ceremony uses the terminal');
        },
        env: {},
        markerGate: markerGate(),
      },
    });
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    expect(result.exitCode).toBe(2);
    expect(terminal.isRaw).toBe(false);
    expect(terminal.modes).toEqual([true, false]);
    expect(bytes.every((byte) => byte === 0)).toBe(true);
    expect(operationsOf(scene.calls)).not.toContain('connections.enrollment-request.fulfill');
    expect(terminal.listenerCount('error')).toBe(0);
    expectNoKeyIn(result, pem);
  });

  it('leaves no unread login bytes for a later read when authentication fails after the passphrase is read', async () => {
    const terminal = new Terminal({
      typed: [Buffer.from('wrong-passphrase\rLEFTOVER-AFTER-LOGIN\n')],
    });
    const scene = world(enrollmentResponses(), async () => {
      await terminalLogin(terminal, [])();
      throw new Error('authentication was rejected');
    });

    const result = await run({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      scene,
      input: terminalInput(terminal),
    });

    expect(result.exitCode).toBe(3);
    expect(scene.calls).toEqual([]);
    expect(await unreadAfterTheCommand(terminal)).toBe(nothingUnread);
  });

  it('fails closed before any call when the terminal stream errors during an answer', async () => {
    const terminal = new Terminal({ typed: [Buffer.from('passphrase\r')] });
    const shown = terminal.shown(settlementPrompt);
    const passphrases: string[] = [];
    const scene = world(enrollmentResponses(), terminalLogin(terminal, passphrases));
    const running = run({
      argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
      scene,
      input: terminalInput(terminal),
      observe: (text) => terminal.observe(text),
    });
    await shown;
    terminal.arrive('US');
    await consumed(terminal);
    terminal.destroy(new Error('terminal failed'));

    const result = await running;
    expect(result.exitCode).toBe(2);
    expect(scene.calls).toEqual([]);
    expect(result.stderr).toContain(settlementUnreadableLine);
    for (const chunk of terminal.released) expect(chunk.every((byte) => byte === 0)).toBe(true);
  });
});

const zeroed = async (chunk: Buffer) => {
  for (let turn = 0; turn < 50; turn += 1) {
    if (chunk.every((byte) => byte === 0)) return;
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
  throw new Error('the chunk was never consumed');
};

describe('stendar connections interrupted piped key read', () => {
  it('settles a piped key read on interruption, zeroes every chunk it took and its own copy, and leaves later stdin for a later read', async () => {
    const pem = syntheticPem();
    const stdin = new Readable({ read() {} });
    const scene = world(enrollmentResponses());
    const claimed = new Promise<void>((resolve) => {
      const check = (): void => {
        if (operationsOf(scene.calls).includes('connections.enrollment-request.claim')) resolve();
        else setImmediate(check);
      };
      check();
    });
    const tracking = trackSecretBuffers(pem.slice(10, 110));
    const fiber = Effect.runFork(
      runConnectionsCommand(
        {
          kind: 'connections-add',
          label: undefined,
          rail: 'live_rail',
          key: {
            keyName,
            settlement: 'USD',
            keyFd: undefined,
            loginFromDescriptor: true,
            acceptWithdrawalRisk: false,
            inputArguments: ['--secret-fd', '<passphrase fd>'],
          },
        },
        {
          stdout: capture().stream,
          stderr: capture().stream,
          input: {
            stdin,
            stdinIsTTY: false,
            readFileDescriptor: () => {
              throw new Error('a piped run reads no descriptor');
            },
            env: {},
            markerGate: markerGate(),
          },
          connect: () => scene.client,
          writeDescriptor: () => undefined,
          afterOutput: () => undefined,
        },
        scene.client,
      ),
    );
    await claimed;
    const chunks = [0, 40, 80].map((from) => Buffer.from(pem.slice(from, from + 40)));
    for (const chunk of chunks) stdin.push(chunk);
    await zeroed(chunks[2]!);

    await Effect.runPromise(Fiber.interrupt(fiber)).finally(tracking.stop);
    stdin.push(Buffer.from('LATER-INPUT\n'));
    await settleTurns(3);

    expect(operationsOf(scene.calls)).not.toContain('connections.enrollment-request.fulfill');
    expect(tracking.holding()).toBe(0);
    for (const chunk of chunks) expect(chunk.every((byte) => byte === 0)).toBe(true);
    expect(await unreadAfterTheCommand(stdin)).toBe('LATER-INPUT');
  });
});

describe('stendar connections closed and failed terminal streams', () => {
  const onTerminal = (input: {
    readonly settlement: 'USD' | undefined;
    readonly afterLogin?: (terminal: Terminal) => Promise<void>;
  }) => {
    const terminal = new Terminal({ typed: [Buffer.from('passphrase\r')] });
    const scene = world(enrollmentResponses(), async () => {
      await terminalLogin(terminal, [])();
      await input.afterLogin?.(terminal);
    });
    const running = run({
      argv: [
        'connections',
        'add',
        'coinbase',
        '--key-name',
        keyName,
        ...(input.settlement === undefined ? [] : ['--settlement-asset', input.settlement]),
      ],
      scene,
      input: terminalInput(terminal),
      observe: (text) => terminal.observe(text),
    });
    return { terminal, scene, running };
  };

  it('fails closed before any call when the terminal is destroyed without an error during the settlement read', async () => {
    const { terminal, scene, running } = onTerminal({ settlement: undefined });
    const shown = terminal.shown(settlementPrompt);
    await shown;
    terminal.destroy();

    const result = await running;
    expect(result.exitCode).toBe(2);
    expect(scene.calls).toEqual([]);
    expect(result.stderr).toContain(inputEndedLine);
  });

  it('fails closed before any call when the settlement read begins on an already closed terminal', async () => {
    const { scene, running } = onTerminal({
      settlement: undefined,
      afterLogin: async (terminal) => {
        const closed = new Promise<void>((resolve) => {
          terminal.once('close', () => resolve());
        });
        terminal.destroy();
        await closed;
        await settleTurns(2);
      },
    });

    const result = await running;
    expect(result.exitCode).toBe(2);
    expect(scene.calls).toEqual([]);
    expect(result.stderr).toContain(inputEndedLine);
  });

  it('fails closed before any call when the settlement read begins on an already failed terminal', async () => {
    const { scene, running } = onTerminal({
      settlement: undefined,
      afterLogin: async (terminal) => {
        const closed = new Promise<void>((resolve) => {
          terminal.once('close', () => resolve());
        });
        const failed = new Promise<void>((resolve) => {
          terminal.once('error', () => resolve());
        });
        terminal.destroy(new Error('terminal failed'));
        await failed;
        await closed;
        await settleTurns(2);
      },
    });

    const result = await running;
    expect(result.exitCode).toBe(2);
    expect(scene.calls).toEqual([]);
    expect(result.stderr).toContain(settlementUnreadableLine);
  });

  it('restores the terminal mode and sends no fulfillment when the terminal is destroyed after PEM lines accumulated', async () => {
    const pem = syntheticPem();
    const [begin, second] = pem.split('\n');
    const { terminal, scene, running } = onTerminal({ settlement: 'USD' });
    await terminal.shown(keyPrompt);
    terminal.arrive(`${begin}\n${second}\n`);
    await consumed(terminal);
    terminal.destroy();

    const result = await running;
    expect(result.exitCode).toBe(2);
    expect(terminal.isRaw).toBe(false);
    expect(operationsOf(scene.calls)).not.toContain('connections.enrollment-request.fulfill');
    expect(result.stderr).toContain(inputEndedLine);
    expectNoKeyIn(result, pem);
  });

  it('fails closed without fulfilling when restoring the terminal mode throws after the PEM was read', async () => {
    const pem = syntheticPem();
    const { terminal, scene, running } = onTerminal({ settlement: 'USD' });
    await terminal.shown(keyPrompt);
    terminal.failsNextRestore = true;
    terminal.arrive(pem);

    const result = await running;
    expect(result.exitCode).toBe(3);
    expect(operationsOf(scene.calls)).not.toContain('connections.enrollment-request.fulfill');
    expectNoKeyIn(result, pem);
    for (const chunk of terminal.released) expect(chunk.every((byte) => byte === 0)).toBe(true);
  });

  it('leaves no copy of the PEM body in memory when restoring the terminal mode throws after the PEM was read', async () => {
    const pem = syntheticPem();
    const body = pemBodyLines(pem)[0] ?? '';
    const { terminal, running } = onTerminal({ settlement: 'USD' });
    await terminal.shown(keyPrompt);
    const tracking = trackSecretAllocations(body);
    terminal.failsNextRestore = true;
    terminal.arrive(pem);

    const result = await running.finally(tracking.stop);
    expect(result.exitCode).toBe(3);
    expect(tracking.counts().tracked).toBeGreaterThan(0);
    expect(tracking.counts().unwiped).toBe(0);
  });
});

describe('stendar connections list', () => {
  it('reads connections.list once with the given limit and cursor and no durable identity, prints the page, and exits 0', async () => {
    const page = {
      kind: 'listed',
      view: 'human',
      items: [connectionView(['shared_key_risk'])],
      nextCursor: 'c2',
    };
    const scene = world(() => page);

    const result = await run({
      argv: [
        'connections',
        'list',
        '--limit',
        '5',
        '--cursor',
        'c1',
        '--secret-fd',
        String(loginFd),
      ],
      scene,
    });

    expect(result.exitCode).toBe(0);
    expect(scene.calls).toEqual([
      {
        operationId: 'connections.list',
        input: { limit: 5, cursor: 'c1' },
        identity: undefined,
        requestId: lastSent(scene),
      },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(page);
    expect(result.stderr).toBe('');
  });
});

const observedView = () => ({
  ...connectionView(['shared_key_risk']),
  observation: {
    connectionId,
    health: 'healthy',
    lastAttemptAt: '2026-11-07T10:05:00.000Z',
    lastSuccessAt: '2026-11-07T10:05:00.000Z',
    lastFailureAt: null,
    lastFailureReason: null,
    consecutiveFailures: 0,
    nextRunAtMilliseconds: null,
    refreshRequestedAtMilliseconds: null,
    updatedAt: '2026-11-07T10:05:00.000Z',
  },
});

describe('stendar connections show', () => {
  it('reads connections.read for the named connection without a durable identity and prints its state, rail, account, settlement asset, permissions, warnings, and last observation', async () => {
    const visible = { kind: 'visible', view: 'human', connection: observedView() };
    const scene = world(() => visible);

    const result = await run({
      argv: ['connections', 'show', connectionId, '--secret-fd', String(loginFd)],
      scene,
    });

    expect(result.exitCode).toBe(0);
    expect(scene.calls).toEqual([
      {
        operationId: 'connections.read',
        input: { connectionId },
        identity: undefined,
        requestId: lastSent(scene),
      },
    ]);
    const printed = printedField(result.stdout, 'connection');
    expect(printed).toMatchObject({
      state: 'active',
      rail: 'live_rail',
      accountBinding: { providerAccountRef: 'portfolio-1', accountKind: 'DEFAULT' },
      settlementAsset: 'USD',
      permissions: { canView: true, canTrade: true, canTransfer: false },
      warnings: ['shared_key_risk'],
      observation: { health: 'healthy', lastSuccessAt: '2026-11-07T10:05:00.000Z' },
    });
  });

  it('prints an unknown connection and exits 2', async () => {
    const scene = world(() => ({ kind: 'unknown' }));

    const result = await run({ argv: ['connections', 'show', connectionId], scene });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'unknown' }, lastSent(scene)),
    );
  });

  it('refuses to print a response that carries a secret-shaped field and exits 3', async () => {
    const scene = world(() => ({
      kind: 'visible',
      view: 'human',
      connection: { ...observedView(), clientSecret: 'leaked-value' },
    }));

    const result = await run({ argv: ['connections', 'show', connectionId], scene });

    expect(result.exitCode).toBe(3);
    expect(result.stdout).not.toContain('leaked-value');
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }, lastSent(scene)),
    );
  });

  it('refuses a second operand as a possible secret before connecting', async () => {
    const result = await parseWithoutConnecting(['connections', 'show', connectionId, 'extra']);

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(`${forbiddenSecretText}\n`);
    expect(result.connected).not.toHaveBeenCalled();
  });
});

const connectionReference = {
  revision: 'durable-record-reference.v1',
  kind: 'durable-record-reference',
  recordType: 'connection',
  recordId: connectionId,
};

const otherConnectionReference = {
  ...connectionReference,
  recordId: `con_${'d'.repeat(32)}`,
};

const refreshAccepted = {
  kind: 'accepted',
  record: connectionReference,
  version: { revision: 'record-version.v1', kind: 'record-version', value: 2 },
  replayed: false,
};

describe('stendar connections refresh', () => {
  it('requests one observation through connections.observe with a fresh durable identity per run', async () => {
    const runs = [];
    for (let index = 0; index < 2; index += 1) {
      const scene = world(() => refreshAccepted);
      const result = await run({
        argv: ['connections', 'refresh', connectionId, '--secret-fd', String(loginFd)],
        scene,
      });
      expect(result.exitCode).toBe(0);
      expect(operationsOf(scene.calls)).toEqual(['connections.observe']);
      const [call] = scene.calls;
      expect(call?.input).toEqual({ ...identityOf(call), connectionId });
      runs.push(identityOf(call));
    }
    expect(runs[0]?.idempotencyKey).not.toBe(runs[1]?.idempotencyKey);
    expect(runs[0]?.callerRequestId).not.toBe(runs[1]?.callerRequestId);
  });

  it('prints the accepted refresh result and exits 0', async () => {
    const scene = world(() => refreshAccepted);

    const result = await run({ argv: ['connections', 'refresh', connectionId], scene });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(refreshAccepted);
  });

  it('prints a rejected refresh of an inactive connection and exits 2', async () => {
    const rejected = { kind: 'rejected', reason: 'not_active' };
    const scene = world(() => rejected);

    const result = await run({ argv: ['connections', 'refresh', connectionId], scene });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejected, lastSent(scene)));
  });

  it('exits 0 or 2 for each refresh kind as connections.observe declares it', async () => {
    const answers: Readonly<Record<string, unknown>> = {
      accepted: refreshAccepted,
      rejected: { kind: 'rejected', reason: 'not_active' },
    };
    const table = connectionObserveContract.resultOutcomes;
    const outcomes: Readonly<Record<string, string>> =
      table.kind === 'by-result-kind' ? table.outcomes : {};
    expect(Object.keys(outcomes).toSorted()).toEqual(Object.keys(answers).toSorted());
    for (const [kind, outcome] of Object.entries(outcomes)) {
      const result = await run({
        argv: ['connections', 'refresh', connectionId],
        scene: world(() => answers[kind]),
      });
      expect({ kind, exitCode: result.exitCode }).toEqual({
        kind,
        exitCode: outcome === 'succeeded' ? 0 : 2,
      });
    }
  });

  it.each(['idempotency_conflict', 'unknown', 'not_active'])(
    'prints a %s refusal of the refresh as a failure and exits 2',
    async (reason) => {
      const refusal = { kind: 'rejected', reason };
      const scene = world(() => refusal);

      const result = await run({ argv: ['connections', 'refresh', connectionId], scene });

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(refusal, lastSent(scene)));
      expect(result.stderr).toBe('');
      expect(operationsOf(scene.calls)).toEqual(['connections.observe']);
    },
  );

  it('prints a refresh rejected before it ran with its guidance after one request, and exits 2', async () => {
    const rejection = {
      revision: 'invocation-rejected.v1',
      kind: 'invocation-rejected',
      code: 'INPUT_INVALID',
      retryable: false,
      fieldIssues: [],
      nextActions: [],
    };
    const scene = world(() => rejection);

    const result = await run({ argv: ['connections', 'refresh', connectionId], scene });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject(failureEnvelope(rejection, lastSent(scene)));
    expect(result.stderr).toBe('Rejected INPUT_INVALID.\n');
    expect(operationsOf(scene.calls)).toEqual(['connections.observe']);
  });

  it.each([
    { name: 'an accepted answer with no record or version', response: { kind: 'accepted' } },
    {
      name: 'an accepted answer for another connection',
      response: { ...refreshAccepted, record: otherConnectionReference },
    },
    {
      name: 'a replayed answer for another connection',
      response: { ...refreshAccepted, record: otherConnectionReference, replayed: true },
    },
    {
      name: 'an accepted answer for another record type',
      response: {
        ...refreshAccepted,
        record: { ...connectionReference, recordType: 'connection-enrollment-request' },
      },
    },
    {
      name: 'an accepted answer with an unexpected field',
      response: { ...refreshAccepted, note: 'extra' },
    },
    {
      name: 'a refusal with a reason refresh never gives',
      response: { kind: 'rejected', reason: 'made_up' },
    },
    { name: 'a refusal without a reason', response: { kind: 'rejected' } },
    {
      name: 'a refusal that also says accepted',
      response: { kind: 'rejected', reason: 'not_active', accepted: true },
    },
    { name: 'an answer with no kind', response: { detail: 'no kind or flag' } },
  ])(
    'prints none of $name, says the refresh may have happened, and exits 6',
    async ({ response }) => {
      const scene = world(() => response);

      const result = await run({ argv: ['connections', 'refresh', connectionId], scene });

      expectUnread(result, scene, {
        operationId: 'connections.observe',
        next: checkWith(`stendar connections show ${connectionId}`),
      });
      expect(result.stdout).not.toContain('"accepted"');
    },
  );
});

const revocationLine =
  'Stendar attempts to remove its copy of the key. Cleanup may still be pending. The key still works at Coinbase until you delete it in your Coinbase Developer Platform settings.\n';

const disconnected = {
  kind: 'accepted',
  record: connectionReference,
  version: { revision: 'record-version.v1', kind: 'record-version', value: 3 },
  connection: { ...connectionView([]), state: 'disconnected', version: 3 },
  providerRevocation: 'required_by_human',
  replayed: false,
};

describe('stendar connections disconnect', () => {
  it('warns that local key cleanup may still be pending after an accepted disconnection and requires revocation at Coinbase', async () => {
    const scene = world(() => disconnected);

    const result = await run({ argv: ['connections', 'disconnect', connectionId], scene });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Stendar attempts to remove its copy of the key.');
    expect(result.stderr).toContain('Cleanup may still be pending.');
    expect(result.stderr).toContain(
      'The key still works at Coinbase until you delete it in your Coinbase Developer Platform settings.',
    );
    expect(result.stderr).not.toContain('Stendar removed its copy of the key.');
  });

  it('disconnects through connections.disconnect with a fresh durable identity, prints the connection view, then the Coinbase revocation instruction', async () => {
    const scene = world(() => disconnected);

    const result = await run({
      argv: ['connections', 'disconnect', connectionId, '--secret-fd', String(loginFd)],
      scene,
    });

    expect(result.exitCode).toBe(0);
    expect(operationsOf(scene.calls)).toEqual(['connections.disconnect']);
    const [call] = scene.calls;
    expect(call?.input).toEqual({ ...identityOf(call), connectionId });
    expect(identityOf(call).idempotencyKey).toMatch(/^connections\.disconnect-[0-9a-f]{32}$/u);
    expect(JSON.parse(result.stdout)).toEqual(disconnected);
    expect(result.stderr).toBe(revocationLine);
    const view = result.channels.findIndex(
      (entry) => entry.startsWith('stdout:') && entry.includes('"disconnected"'),
    );
    expect(view).toBeGreaterThanOrEqual(0);
    expect(result.channels.indexOf(`stderr:${revocationLine}`)).toBeGreaterThan(view);
  });

  it('prints a rejected disconnection without the revocation instruction and exits 2', async () => {
    const rejected = { kind: 'rejected', reason: 'already_disconnected' };
    const scene = world(() => rejected);

    const result = await run({ argv: ['connections', 'disconnect', connectionId], scene });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejected, lastSent(scene)));
    expect(result.stderr).toBe('');
  });

  it.each([
    { name: 'missing connection view', response: { kind: 'accepted' } },
    { name: 'null connection view', response: { ...disconnected, connection: null } },
    {
      name: 'incomplete connection view',
      response: { ...disconnected, connection: { state: 'disconnected' } },
    },
    {
      name: 'invalid connection version',
      response: { ...disconnected, connection: { ...disconnected.connection, version: 0 } },
    },
    {
      name: 'rejected kind with an accepted flag',
      response: { ...disconnected, kind: 'rejected', accepted: true },
    },
    {
      name: 'accepted flag without an accepted kind',
      response: { ...disconnected, kind: undefined, accepted: true },
    },
    {
      name: 'accepted kind with a contradictory flag',
      response: { ...disconnected, accepted: false },
    },
    {
      name: 'another connection',
      response: {
        ...disconnected,
        record: otherConnectionReference,
        connection: {
          ...disconnected.connection,
          connectionId: otherConnectionReference.recordId,
        },
      },
    },
    {
      name: "another connection's record",
      response: { ...disconnected, record: otherConnectionReference },
    },
    {
      name: "another connection's view",
      response: {
        ...disconnected,
        connection: {
          ...disconnected.connection,
          connectionId: otherConnectionReference.recordId,
        },
      },
    },
    { name: 'a secret-shaped field', response: { ...disconnected, clientSecret: 'leaked-value' } },
  ])(
    'prints nothing of an answer with $name, says the disconnection may have happened, claims no removed key, and exits 6',
    async ({ response }) => {
      const scene = world(() => response);

      const result = await run({ argv: ['connections', 'disconnect', connectionId], scene });

      expectUnread(result, scene, {
        operationId: 'connections.disconnect',
        next: checkWith(`stendar connections show ${connectionId}`),
      });
      expect(result.stderr).not.toContain(revocationLine);
    },
  );
});

const openActions = [
  { actionId: `act_${'1'.repeat(32)}`, state: 'scheduled' },
  { actionId: `act_${'2'.repeat(32)}`, state: 'reconciliation_required' },
];

const shownAcknowledgment = 'a'.repeat(64);

const outstanding = {
  kind: 'rejected',
  reason: 'outstanding_obligations',
  actions: openActions,
  openActionCount: 2,
  acknowledgment: shownAcknowledgment,
};

describe('stendar connections disconnect with outstanding obligations', () => {
  it('lists each open action with its state, the re-run instruction, and the warning that the flag gives up automatic recovery, and exits 2', async () => {
    const scene = world(() => outstanding);

    const result = await run({ argv: ['connections', 'disconnect', connectionId], scene });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(outstanding, lastSent(scene)));
    expect(result.stderr).toBe(
      [
        'This connection has open actions. Disconnecting stops automatic reconciliation for them:',
        `  act_${'1'.repeat(32)} (scheduled)`,
        `  act_${'2'.repeat(32)} (reconciliation_required)`,
        `To disconnect anyway, run: stendar connections disconnect ${connectionId} --acknowledge-outstanding ${shownAcknowledgment}`,
        '--acknowledge-outstanding gives up automatic recovery for these actions. Their exposure stays reserved until provider evidence or an uncertainty allowance restores it.',
        'The acknowledgment covers the open actions listed and counted above. If any of them change before you run it, Stendar refuses and lists them again.',
        '',
      ].join('\n'),
    );
    expect(result.stderr).not.toContain(revocationLine);
  });

  it('says how many open actions the rejection left out when the open-action count exceeds the listed actions', async () => {
    const cut = { ...outstanding, openActionCount: 5 };
    const scene = world(() => cut);

    const result = await run({ argv: ['connections', 'disconnect', connectionId], scene });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(
      [
        'This connection has open actions. Disconnecting stops automatic reconciliation for them:',
        `  act_${'1'.repeat(32)} (scheduled)`,
        `  act_${'2'.repeat(32)} (reconciliation_required)`,
        '  and 3 more open actions not shown',
        `To disconnect anyway, run: stendar connections disconnect ${connectionId} --acknowledge-outstanding ${shownAcknowledgment}`,
        '--acknowledge-outstanding gives up automatic recovery for these actions. Their exposure stays reserved until provider evidence or an uncertainty allowance restores it.',
        'The acknowledgment covers the open actions listed and counted above. If any of them change before you run it, Stendar refuses and lists them again.',
        '',
      ].join('\n'),
    );
  });

  it('says one more open action was left out in the singular when the open-action count exceeds the listed actions by one', async () => {
    const scene = world(() => ({ ...outstanding, openActionCount: 3 }));

    const result = await run({ argv: ['connections', 'disconnect', connectionId], scene });

    expect(result.exitCode).toBe(2);
    expect(result.stderr.split('\n')).toContain('  and 1 more open action not shown');
  });

  it('sends the acknowledgment given to --acknowledge-outstanding with the durable identity', async () => {
    const scene = world(() => disconnected);

    const result = await run({
      argv: [
        'connections',
        'disconnect',
        connectionId,
        '--acknowledge-outstanding',
        shownAcknowledgment,
      ],
      scene,
    });

    expect(result.exitCode).toBe(0);
    const [call] = scene.calls;
    expect(call?.input).toEqual({
      ...identityOf(call),
      connectionId,
      acknowledgeOutstanding: shownAcknowledgment,
    });
    expect(result.stderr).toBe(revocationLine);
  });

  it.each([
    { name: 'no actions', response: { ...outstanding, actions: [] } },
    {
      name: 'a malformed action ID',
      response: { ...outstanding, actions: [{ actionId: 'act_1', state: 'scheduled' }] },
    },
    {
      name: 'a missing action list',
      response: { kind: 'rejected', reason: 'outstanding_obligations', openActionCount: 2 },
    },
    {
      name: 'a missing open-action count',
      response: { kind: 'rejected', reason: 'outstanding_obligations', actions: openActions },
    },
    {
      name: 'a missing acknowledgment',
      response: {
        kind: 'rejected',
        reason: 'outstanding_obligations',
        actions: openActions,
        openActionCount: 2,
      },
    },
    {
      name: 'an open-action count below the listed actions',
      response: { ...outstanding, openActionCount: 1 },
    },
  ])(
    'never reports an outstanding_obligations rejection with $name as a refusal, gives no re-run instruction, and exits 6',
    async ({ response }) => {
      const scene = world(() => response);

      const result = await run({ argv: ['connections', 'disconnect', connectionId], scene });

      expectUnread(result, scene, {
        operationId: 'connections.disconnect',
        next: checkWith(`stendar connections show ${connectionId}`),
      });
      expect(result.stderr).not.toContain('--acknowledge-outstanding');
    },
  );
});

const stateChangingConnectionsCommands = [
  {
    command: 'connections add coinbase',
    write: 'connections.enrollment-request.create',
    next: lostEnrollment,
    respond: enrollmentResponses(),
    runWith: (respond: Responder) =>
      runWithDescriptorKey(['connections', 'add', 'coinbase', '--key-name', keyName], respond),
  },
  {
    command: 'connections add coinbase, at its claim step',
    write: 'connections.enrollment-request.claim',
    next: enrollmentRequest(requestId, true),
    respond: enrollmentResponses(),
    runWith: (respond: Responder) =>
      runWithDescriptorKey(['connections', 'add', 'coinbase', '--key-name', keyName], respond),
  },
  {
    command: 'connections add coinbase, at its fulfill step',
    write: 'connections.enrollment-request.fulfill',
    next: enrollmentRequest(requestId, true),
    respond: enrollmentResponses(),
    runWith: (respond: Responder) =>
      runWithDescriptorKey(['connections', 'add', 'coinbase', '--key-name', keyName], respond),
  },
  {
    command: 'connections fulfill',
    write: 'connections.enrollment-request.claim',
    next: enrollmentRequest(requestId, false),
    requestId,
    respond: replacing('new_connection'),
    runWith: (respond: Responder) =>
      runWithDescriptorKey(['connections', 'fulfill', requestId, '--key-name', keyName], respond),
  },
  {
    command: 'connections fulfill, at its fulfill step',
    write: 'connections.enrollment-request.fulfill',
    next: enrollmentRequest(requestId, false),
    requestId,
    respond: replacing('new_connection'),
    runWith: (respond: Responder) =>
      runWithDescriptorKey(['connections', 'fulfill', requestId, '--key-name', keyName], respond),
  },
  {
    command: 'connections decline',
    write: 'connections.enrollment-request.decline',
    next: checkWith('stendar connections requests'),
    requestId,
    respond: (() => created) as Responder,
    runWith: async (respond: Responder) => {
      const scene = world(respond);
      return { ...(await run({ argv: ['connections', 'decline', requestId], scene })), scene };
    },
  },
  {
    command: 'connections refresh',
    write: 'connections.observe',
    next: checkWith(`stendar connections show ${connectionId}`),
    respond: (() => refreshAccepted) as Responder,
    runWith: async (respond: Responder) => {
      const scene = world(respond);
      return {
        ...(await run({
          argv: ['connections', 'refresh', connectionId, '--secret-fd', String(loginFd)],
          scene,
        })),
        scene,
      };
    },
  },
  {
    command: 'connections disconnect',
    write: 'connections.disconnect',
    next: checkWith(`stendar connections show ${connectionId}`),
    respond: (() => disconnected) as Responder,
    runWith: async (respond: Responder) => {
      const scene = world(respond);
      return {
        ...(await run({ argv: ['connections', 'disconnect', connectionId], scene })),
        scene,
      };
    },
  },
];

const failingWrite = (
  write: string,
  respond: Responder,
  failure: (attempt: number) => WriteFailure,
) => {
  const writeKeys: (string | undefined)[] = [];
  const responder: Responder = (operationId, values) => {
    if (operationId !== write) return respond(operationId, values);
    const idempotencyKey =
      typeof values.idempotencyKey === 'string' ? values.idempotencyKey : undefined;
    writeKeys.push(idempotencyKey);
    throw failure(writeKeys.length)(
      operationId,
      idempotencyKey === undefined ? undefined : { idempotencyKey },
    );
  };
  return { responder, writeKeys };
};

outcomeUnknownCases(
  stateChangingConnectionsCommands,
  async (row, failWrite) => {
    const daemon = failingWrite(row.write, row.respond, () => failWrite);
    const result = await row.runWith(daemon.responder);
    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      writeKeys: daemon.writeKeys,
      dispatchedRequestId: lastSent(result.scene),
    };
  },
  { through: 'the-checked-client', firstRow: 'proves-the-shared-report' },
);

const elsewhere: Readonly<Record<string, unknown>> = {
  'connections.enrollment-request.create': {
    ...created,
    record: { ...requestReference, recordId: `cer_${'d'.repeat(32)}` },
  },
  'connections.enrollment-request.claim': {
    ...claimed,
    claim: { ...claimed.claim, requestId: `cer_${'d'.repeat(32)}` },
  },
  'connections.enrollment-request.fulfill': {
    ...failedFulfillment('credential_rejected'),
    record: { ...requestReference, recordId: `cer_${'d'.repeat(32)}` },
  },
  'connections.enrollment-request.decline': {
    ...acceptedRequest,
    version: { ...acceptedRequest.version, value: 2 },
    request: { ...requestRecord('new_connection'), state: 'declined', version: 2 },
    record: { ...requestReference, recordId: `cer_${'d'.repeat(32)}` },
  },
  'connections.observe': { ...refreshAccepted, record: otherConnectionReference },
  'connections.disconnect': { ...disconnected, record: otherConnectionReference },
};

const withheldDisclosure = {
  output: {
    revision: 'disclosure-failure.v1',
    kind: 'disclosure-failure',
    code: 'DISCLOSURE_FAILED',
    diagnosticReference: 'diagnostic-1',
  },
  explanation:
    'The daemon withheld its answer. See why with: stendar diagnostics show diagnostic-1.',
} as const;

const unacceptableAnswers = [
  {
    fault: 'an answer that breaks its contract',
    output: () => ({ kind: 'accepted', note: 'unexpected-value' }),
    answer: unreadAnswer('MALFORMED_RESPONSE'),
  },
  {
    fault: 'an answer about something else',
    output: (write: string) => elsewhere[write],
    answer: unreadAnswer('MALFORMED_RESPONSE'),
  },
  {
    fault: 'an OUTPUT_INVALID rejection, sent after the change ran',
    output: () => ({
      revision: 'invocation-rejected.v1',
      kind: 'invocation-rejected',
      code: 'OUTPUT_INVALID',
      retryable: false,
      fieldIssues: [],
      nextActions: [],
    }),
    answer: withheldAnswer('OUTPUT_INVALID'),
  },
  {
    fault: 'a rejection with a code this version does not know',
    output: () => ({
      revision: 'invocation-rejected.v1',
      kind: 'invocation-rejected',
      code: 'A_CODE_OF_A_NEWER_DAEMON',
      retryable: false,
      fieldIssues: [],
      nextActions: [],
    }),
    answer: withheldAnswer('A_CODE_OF_A_NEWER_DAEMON'),
  },
  {
    fault: 'a disclosure failure, sent after the change ran',
    output: () => withheldDisclosure.output,
    answer: withheldAnswer('DISCLOSURE_FAILED'),
    explanation: withheldDisclosure.explanation,
  },
] as const;

describe.each(stateChangingConnectionsCommands)(
  '$command when its answer cannot be accepted',
  ({ write, respond, runWith, ...row }) => {
    it.each(unacceptableAnswers)(
      'reports $fault as outcome-unknown after one send, goes no further, and exits 6',
      async ({ output, answer, ...told }) => {
        const result = await runWith((operationId, input) =>
          operationId === write ? output(write) : respond(operationId, input),
        );

        const { calls } = result.scene;
        expect(operationsOf(calls).filter((operationId) => operationId === write)).toHaveLength(1);
        expect(calls.at(-1)?.operationId).toBe(write);
        expectOutcomeUnknown(result, {
          dispatchedRequestId: lastSent(result.scene),
          ...told,
          answer,
          operationId: write,
          idempotencyKey: identityOf(calls.at(-1)).idempotencyKey,
          next: row.next,
          recoverable: true,
          ...('requestId' in row ? { requestId: row.requestId } : {}),
        });
        expect(result.stdout).not.toContain('unexpected-value');
      },
    );
  },
);

const otherwiseConnected = [
  { part: 'workspace', change: { workspaceId: 'workspace-2' } },
  { part: 'connector', change: { connectorId: 'another-connector' } },
  { part: 'rail', change: { rail: 'verification_fixture' } },
  { part: 'label', change: { label: 'a label nobody asked for' } },
];

const fulfillingCommands = [
  {
    command: 'connections add',
    createdHere: true,
    argv: ['connections', 'add', 'coinbase', '--key-name', keyName],
  },
  {
    command: 'connections fulfill',
    createdHere: false,
    argv: ['connections', 'fulfill', requestId, '--key-name', keyName],
  },
];

describe.each(fulfillingCommands)(
  '$command when the answer does not fit the request it fulfills or contradicts itself',
  ({ argv, createdHere }) => {
    const fulfill = 'connections.enrollment-request.fulfill';
    const connected = fulfilled();
    const failed = failedFulfillment('credential_rejected');

    it.each([
      ...otherwiseConnected.flatMap(({ part, change }) => [
        {
          answer: `a connection with another ${part}`,
          output: { ...connected, connection: { ...connected.connection, ...change } },
        },
        {
          answer: `a failure with another ${part}`,
          output: { ...failed, request: { ...failed.request, ...change } },
        },
      ]),
      {
        answer: 'a failure that names another reason than its request',
        output: { ...failed, reason: 'credential_can_transfer' },
      },
      {
        answer: 'a failure with a reason that its request does not record',
        output: { ...failed, request: { ...failed.request, lastFailureReason: null } },
      },
      {
        answer: 'a failure recorded for another request',
        output: { ...failed, record: { ...failed.record, recordId: `cer_${'f'.repeat(32)}` } },
      },
    ])('reports $answer as outcome-unknown after one send, and exits 6', async ({ output }) => {
      const { scene, ...result } = await runWithDescriptorKey(argv, enrollmentResponses(output));

      const sent = scene.calls.filter(({ operationId }) => operationId === fulfill);
      expect(sent).toHaveLength(1);
      expectOutcomeUnknown(result, {
        dispatchedRequestId: lastSent(scene),
        answer: unreadAnswer('MALFORMED_RESPONSE'),
        operationId: fulfill,
        idempotencyKey: identityOf(sent[0]).idempotencyKey,
        next: enrollmentRequest(requestId, createdHere),
        recoverable: true,
        ...(createdHere ? {} : { requestId }),
      });
    });
  },
);

describe('stendar connections decline whose answer is lost', () => {
  it.each([
    ['offers no recovery', () => offering(['describe', 'invoke'])],
    [
      'does not say what it offers',
      () => {
        throw transportLostAfterWrite();
      },
    ],
  ])('names no operation-recover when the daemon %s', async (_name, capabilities) => {
    const scene = world(
      () => {
        throw transportLostAfterWrite();
      },
      undefined,
      { capabilities },
    );

    const result = await run({ argv: ['connections', 'decline', requestId], scene });

    expectOutcomeUnknown(result, {
      dispatchedRequestId: lastSent(scene),
      answer: connectionLostAnswer,
      operationId: 'connections.enrollment-request.decline',
      idempotencyKey: identityOf(scene.calls[0]).idempotencyKey,
      next: checkWith('stendar connections requests'),
      recoverable: false,
      requestId,
    });
    expect(scene.calls).toHaveLength(1);
  });
});

describe('stendar connections with a daemon of another version', () => {
  const nextVersion = enrollmentRequestDeclineContract.contractVersion + 1;
  const declineWith = async (respond: () => unknown) => {
    const scene = world(respond, undefined, {
      describe: () =>
        describedOperation('connections.enrollment-request.decline', {
          contractVersion: nextVersion,
          contractDigest: 'e'.repeat(64),
        }),
    });
    return { ...(await run({ argv: ['connections', 'decline', requestId], scene })), scene };
  };

  it('says which versions differ when it cannot read the answer to a change it sent once, and exits 6', async () => {
    const result = await declineWith(() => ({ kind: 'declined-by-a-later-build' }));

    expectOutcomeUnknown(result, {
      dispatchedRequestId: lastSent(result.scene),
      answer: unreadAnswer('VERSIONS_DIFFER'),
      explanation: `The daemon has version ${String(nextVersion)} of connections.enrollment-request.decline and this program has version ${String(nextVersion - 1)}, so this program cannot read the answer. Use one Stendar build for both.`,
      operationId: 'connections.enrollment-request.decline',
      idempotencyKey: identityOf(result.scene.calls[0]).idempotencyKey,
      next: checkWith('stendar connections requests'),
      recoverable: true,
      requestId,
    });
    expect(result.scene.calls).toHaveLength(1);
  });

  const bothVersions = `The daemon has version ${String(nextVersion)} of connections.enrollment-request.decline and this program has version ${String(nextVersion - 1)}. Use one Stendar build for both.`;

  it.each([
    {
      name: 'the connection is lost',
      respond: () => Promise.reject(transportLostAfterWrite()),
      reported: connectionLostAnswer,
      explanation: bothVersions,
    },
    ...postHandlerAnswers.map((answer) => ({
      name: `the daemon answers ${answer.code}`,
      respond: () =>
        Promise.reject(new ClientProtocolError({ ...answer, origin: 'daemon', message: 'failed' })),
      reported: answer,
      explanation: bothVersions,
    })),
    {
      name: 'the daemon withholds its answer',
      respond: () => withheldDisclosure.output,
      reported: withheldAnswer('DISCLOSURE_FAILED'),
      explanation: `${withheldDisclosure.explanation} ${bothVersions}`,
    },
  ])(
    'names both versions and keeps the request when $name after one send, and exits 6',
    async ({ respond, reported, explanation }) => {
      const result = await declineWith(respond);

      expectOutcomeUnknown(result, {
        dispatchedRequestId: lastSent(result.scene),
        answer: reported,
        explanation,
        operationId: 'connections.enrollment-request.decline',
        idempotencyKey: identityOf(result.scene.calls[0]).idempotencyKey,
        next: checkWith('stendar connections requests'),
        recoverable: true,
        requestId,
      });
      expect(result.scene.calls).toHaveLength(1);
    },
  );

  it.each(['MALFORMED_RESPONSE', 'VERSIONS_DIFFER'] as const)(
    'names both versions when a read ends in %s, and exits 3',
    async (code) => {
      const scene = world(
        () =>
          code === 'VERSIONS_DIFFER'
            ? { kind: 'requests-of-a-later-build' }
            : Promise.reject(new ClientProtocolError({ status: 200, code, message: 'unreadable' })),
        undefined,
        {
          describe: () =>
            describedOperation('connections.enrollment-request.list', {
              contractVersion: 99,
              contractDigest: 'e'.repeat(64),
            }),
        },
      );

      const result = await run({ argv: ['connections', 'requests'], scene });

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'command-failed', code }, lastSent(scene)),
      );
      expect(result.stderr).toMatch(
        /The daemon has version 99 of connections\.enrollment-request\.list and this program has version \d+.*Use one Stendar build for both\./u,
      );
      expect(scene.calls).toHaveLength(1);
    },
  );

  it('accepts an answer that still fits this program and the request', async () => {
    const result = await declineWith(() => ({ kind: 'rejected', reason: 'not_pending' }));

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'rejected', reason: 'not_pending' }, lastSent(result.scene)),
    );
    expect(result.scene.calls).toHaveLength(1);
  });
});

describe('stendar connections decline through the decline operation', () => {
  const through = (dispatch: DeclineDispatch) =>
    world((operationId, values) => dispatch.invoke(operationId, values));
  const submittedBy = (call: InvokeCall | undefined) => {
    const identity = identityOf(call);
    return {
      idempotencyKey: identity.idempotencyKey,
      callerRequestId: identity.callerRequestId,
      requestId: call?.input.requestId,
    };
  };

  it('declines the asked request, leads with declined, and exits 0 after one committed change', async () => {
    await withDeclineDispatch(async (dispatch) => {
      const asked = await dispatch.createRequest('asked');
      const scene = through(dispatch);

      const result = await run({ argv: ['connections', 'decline', asked.requestId], scene });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe('');
      expect(operationsOf(scene.calls)).toEqual([declineOperationId]);
      expect(dispatch.declineSubmissions()).toEqual([submittedBy(scene.calls[0])]);
      const declined = { ...asked, state: 'declined', version: asked.version + 1 };
      expect(JSON.parse(result.stdout)).toEqual({
        kind: 'declined',
        record: { ...requestReference, recordId: asked.requestId },
        version: { revision: 'record-version.v1', kind: 'record-version', value: 2 },
        request: declined,
        replayed: false,
      });
      expect(await dispatch.persisted(asked.requestId)).toEqual(declined);
      expect(await dispatch.declineEvents()).toBe(1);
      expect(dispatch.requestUpdates()).toBe(1);
    });
  });

  it('prints a second decline of a declined request as the not_pending refusal and exits 2 without a second change', async () => {
    await withDeclineDispatch(async (dispatch) => {
      const asked = await dispatch.createRequest('asked');
      const firstScene = through(dispatch);
      const first = await run({
        argv: ['connections', 'decline', asked.requestId],
        scene: firstScene,
      });
      expect(first.exitCode).toBe(0);
      const scene = through(dispatch);

      const result = await run({ argv: ['connections', 'decline', asked.requestId], scene });

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'rejected', reason: 'not_pending' }, lastSent(scene)),
      );
      expect(operationsOf(scene.calls)).toEqual([declineOperationId]);
      expect(dispatch.declineSubmissions()).toEqual([
        submittedBy(firstScene.calls[0]),
        submittedBy(scene.calls[0]),
      ]);
      expect(identityOf(scene.calls[0]).idempotencyKey).not.toBe(
        identityOf(firstScene.calls[0]).idempotencyKey,
      );
      expect(await dispatch.declineEvents()).toBe(1);
      expect(dispatch.requestUpdates()).toBe(1);
    });
  });

  for (const replayed of [false, true]) {
    it(`reports a committed decline whose answer names another request as outcome-unknown, exits 6, and prints nothing of the other request, replayed ${String(replayed)}`, async () => {
      await withDeclineDispatch(async (dispatch) => {
        const asked = await dispatch.createRequest('asked');
        const other = await dispatch.createRequest('other');
        const elsewhere = async (
          operationId: string,
          values: Readonly<Record<string, unknown>>,
        ) => {
          const answer = await dispatch.invoke(operationId, values);
          const sent = replayed ? await dispatch.invoke(operationId, values) : answer;
          return {
            ...(typeof sent === 'object' ? sent : {}),
            record: { ...requestReference, recordId: other.requestId },
            request: { ...other, state: 'declined', version: other.version + 1 },
          };
        };

        const scene = world(elsewhere);

        const result = await run({ argv: ['connections', 'decline', asked.requestId], scene });

        expectUnread(result, scene, {
          operationId: declineOperationId,
          next: checkWith('stendar connections requests'),
          requestId: asked.requestId,
        });
        expect(dispatch.declineSubmissions()).toEqual(
          Array.from({ length: replayed ? 2 : 1 }, () => submittedBy(scene.calls[0])),
        );
        expect(result.stdout).not.toContain(other.requestId);
        expect(result.stderr).not.toContain(other.requestId);
        expect((await dispatch.persisted(asked.requestId))?.state).toBe('declined');
        expect(await dispatch.persisted(other.requestId)).toEqual(other);
        expect(await dispatch.declineEvents()).toBe(1);
        expect(dispatch.requestUpdates()).toBe(1);
      });
    });
  }

  it('reports a committed decline whose answer the daemon withheld as outcome-unknown, exits 6, and prints nothing of the other request', async () => {
    let other: { readonly requestId: string } | undefined;
    await withDeclineDispatch(
      async (dispatch) => {
        const asked = await dispatch.createRequest('asked');
        other = await dispatch.createRequest('other');
        const scene = through(dispatch);

        const result = await run({ argv: ['connections', 'decline', asked.requestId], scene });

        expect(result.exitCode).toBe(6);
        expect(operationsOf(scene.calls)).toEqual([declineOperationId]);
        expect(dispatch.declineSubmissions()).toEqual([submittedBy(scene.calls[0])]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope(
            {
              kind: 'outcome-unknown',
              code: 'DISCLOSURE_FAILED',
              operationId: declineOperationId,
              idempotencyKey: identityOf(scene.calls[0]).idempotencyKey,
              requestId: asked.requestId,
            },
            lastSent(scene),
          ),
        );
        expect(result.stderr).toMatch(
          /The daemon withheld its answer\. See why with: stendar diagnostics show \S+\. /u,
        );
        expect(result.stdout).not.toContain(other.requestId);
        expect(result.stderr).not.toContain(other.requestId);
        expect((await dispatch.persisted(asked.requestId))?.state).toBe('declined');
        expect(dispatch.requestUpdates()).toBe(1);
      },
      {
        requests: (real) => ({
          ...real,
          decline: (input) =>
            Effect.flatMap(real.decline(input), (answer) =>
              answer.kind === 'rejected' || other === undefined
                ? Effect.succeed(answer)
                : Effect.map(
                    real.read({ principal: input.principal, requestId: other.requestId }),
                    (found) => ({ ...answer, request: found ?? answer.request }),
                  ),
            ),
        }),
      },
    );
  });

  it('reports a decline lost after the change committed as outcome unknown with exit 6, not a refusal, and a replay with the same identity reads the committed decline without a second change', async () => {
    await withDeclineDispatch(async (dispatch) => {
      const asked = await dispatch.createRequest('asked');
      const dropAll = async (operationId: string, values: Readonly<Record<string, unknown>>) => {
        await dispatch.invoke(operationId, values);
        throw transportLostAfterWrite();
      };
      const scene = world(dropAll);

      const result = await run({ argv: ['connections', 'decline', asked.requestId], scene });

      expect(result.exitCode).toBe(6);
      const idempotencyKey = identityOf(scene.calls[0]).idempotencyKey;
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope(
          {
            kind: 'outcome-unknown',
            code: connectionLostAnswer.code,
            operationId: declineOperationId,
            idempotencyKey,
            requestId: asked.requestId,
          },
          lastSent(scene),
        ),
      );
      expect(result.stderr).toContain(
        lostAnswerStatement(connectionLostAnswer, declineOperationId),
      );
      expect(result.stdout).not.toContain('rejected');
      expect(operationsOf(scene.calls)).toEqual([declineOperationId]);
      const original = submittedBy(scene.calls[0]);
      expect(dispatch.declineSubmissions()).toEqual([original]);
      expect((await dispatch.persisted(asked.requestId))?.state).toBe('declined');
      expect(await dispatch.declineEvents()).toBe(1);
      expect(dispatch.requestUpdates()).toBe(1);

      const replay = await dispatch.invoke(declineOperationId, scene.calls[0]?.input);

      expect(replay).toMatchObject({
        kind: 'accepted',
        record: { recordId: asked.requestId },
        request: { requestId: asked.requestId, state: 'declined', version: 2 },
        replayed: true,
      });
      expect(operationsOf(scene.calls)).toEqual([declineOperationId]);
      expect(dispatch.declineSubmissions()).toEqual([original, original]);
      expect(await dispatch.declineEvents()).toBe(1);
      expect(dispatch.requestUpdates()).toBe(1);
    });
  });
});
