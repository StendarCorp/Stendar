import type { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { Command } from 'commander';
import type { ControlChangeRequestState } from '@stendar/control/authority/control-changes';
import { describe, expect, it, vi } from 'vitest';
import { onceTheCommandReads } from './passphrase-terminal-harness.js';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
} from '../src/integration/curated.js';
import type { ConnectionsRuntime } from '../src/integration/curated-connections.js';
import { capabilityControlsNarrowContract } from '@stendar/control/authority/provider-operations';
import { registerCapabilityControlsCommands } from '../src/integration/curated-capability-controls.js';
import { readProtectedLine } from '../src/integration/secret-input.js';
import { failureEnvelope } from './failure-envelope.js';
import {
  checkWith,
  createdRequestAnswers,
  createdRequestId,
  decideCreatedRequest,
  failingAt,
  lostRequest,
  outcomeUnknownCases,
} from './outcome-unknown.js';
import { markerGate } from '../src/integration/login-passphrase.js';
import { matching } from '../../../tests/matchers.js';
import {
  promptedBy,
  requestedByAgent,
  requestedByAgentRow,
  requestedByAgentRows,
} from './request-requester-fixture.js';
import { runtimeRefusals, withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const bindingId = `con_${'b'.repeat(32)}`;
const requestId = `ccr_${'a'.repeat(32)}`;
const revisionDigest = 'a'.repeat(64);

const liveDisclosureText =
  'Live trading can place Coinbase orders using real funds. By default, you approve each order unless a standing authorization covers it. You can set a policy to allow matching orders automatically. Your trading limits always apply.';
const weakRecoveryDisclosureText =
  "If Coinbase's response to an order is lost, Stendar searches recent orders for the order's client order ID. If none is found, the order may or may not exist. Stendar never resubmits it and keeps its exposure reserved. Only provider evidence, such as the order a later search finds, or an uncertainty allowance restores capacity.";

const liveDisclosure = { code: 'exchange.live.v2', version: 2, text: liveDisclosureText };
const weakRecoveryDisclosure = {
  code: 'exchange.weak-recovery.v1',
  version: 1,
  text: weakRecoveryDisclosureText,
};

const defaultDocument = {
  liveExecutionEnabled: false,
  allowLiveTrading: false,
  liveOrderTypes: [],
  instruments: { kind: 'list', instrumentIds: [] },
  limits: {
    perOrderNotional: { kind: 'unset' },
    rollingNotional: { kind: 'unset' },
    rollingOrderCount: { kind: 'unset' },
  },
  weakRecovery: 'refused',
  worstPriceMargin: '0.01',
};

const enabledDocument = {
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD', 'ETH-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '250' },
    rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 },
    rollingOrderCount: { kind: 'value', count: 20, windowMilliseconds: 3_600_000 },
  },
  weakRecovery: 'accepted',
  worstPriceMargin: '0.01',
};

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

const connection = (invoke: CuratedConnection['invoke']): CuratedConnection => ({
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('capability control commands never use the fresh challenge path');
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
    clientTimestamp: '2026-11-15T12:00:30.000Z',
    signature: 'proof-signature',
  }),
  session: {
    humanId: 'human-1',
    sessionId: 'session-1',
    runtimeInstanceId: 'runtime-1',
  },
});

const confirmationPrompt = 'Type enable to continue: ';

const onceAfterPrompt = (stdin: EventEmitter, respond: () => void) => {
  let prompted = false;
  return (written: string) => {
    if (prompted || !written.endsWith(confirmationPrompt)) return;
    prompted = true;
    onceTheCommandReads(stdin, respond);
  };
};

class RawCapableTerminal extends PassThrough {
  isRaw = false;

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    return this;
  }
}

const terminalAnsweringOnlyAfterPrompt = (replyOrEndOfInput?: string) => {
  const stdin = new RawCapableTerminal();
  return {
    stdin,
    input: {
      stdin,
      stdinIsTTY: true,
      readFileDescriptor: () => Buffer.alloc(0),
      env: {},
      markerGate: markerGate(),
    } satisfies NonNullable<ConnectionsRuntime['input']>,
    observe: onceAfterPrompt(stdin, () => {
      if (replyOrEndOfInput === undefined) stdin.end();
      else stdin.write(replyOrEndOfInput);
    }),
  };
};

const passphraseReadByLoginReader = async (stdin: PassThrough, typed: string) => {
  stdin.write(typed);
  const passphrase = await readProtectedLine(stdin, 64, new AbortController().signal);
  if (passphrase.kind === 'line') passphrase.bytes.fill(0);
};

interface TerminalDriverState {
  readonly raw?: boolean;
  readonly refusesSwitchingTo?: {
    readonly raw: boolean;
    readonly by: 'throwing' | 'emitting an error to a listener';
  };
  readonly typedDuringDrain?: string;
}

class KernelQueuedTerminal extends Readable {
  isRaw = false;
  readonly delivered: Buffer[] = [];
  readonly rawAtDelivery: boolean[] = [];
  #enteredRawMode = false;
  #kernelQueue: string;
  #endOfInput = false;
  #reading = false;
  #deliveryScheduled = false;
  readonly #terminal: TerminalDriverState;

  constructor(typedAhead: string, terminal: TerminalDriverState) {
    super();
    this.#kernelQueue = typedAhead;
    this.#terminal = terminal;
    this.isRaw = terminal.raw === true;
  }

  override _read(): void {
    this.#reading = true;
    this.#release();
  }

  setRawMode(mode: boolean): this {
    const refusal = this.#terminal.refusesSwitchingTo;
    if (refusal?.raw === mode) {
      const failure = new Error('EIO: terminal mode could not be set');
      if (refusal.by === 'throwing') throw failure;
      this.once('error', () => undefined);
      this.emit('error', failure);
      return this;
    }
    const typing = this.#terminal.typedDuringDrain;
    if (mode && typing !== undefined && !this.#enteredRawMode) {
      onceTheCommandReads(this, () => this.typeAfterPrompt(typing));
    }
    this.#enteredRawMode ||= mode;
    this.isRaw = mode;
    this.#release();
    return this;
  }

  typeAfterPrompt(replyOrEndOfInput: string | undefined): void {
    if (replyOrEndOfInput === undefined) this.#endOfInput = true;
    else this.#kernelQueue += replyOrEndOfInput;
    this.#release();
  }

  #release(): void {
    if (!this.#reading || this.#deliveryScheduled) return;
    this.#deliveryScheduled = true;
    setImmediate(() => {
      this.#deliveryScheduled = false;
      this.#deliver();
    });
  }

  #deliver(): void {
    if (!this.#reading) return;
    const completeLines = Math.max(
      this.#kernelQueue.lastIndexOf('\r'),
      this.#kernelQueue.lastIndexOf('\n'),
    );
    const released = this.isRaw || this.#endOfInput ? this.#kernelQueue.length : completeLines + 1;
    if (released > 0) {
      const bytes = this.#kernelQueue.slice(0, released);
      this.#kernelQueue = this.#kernelQueue.slice(released);
      this.#reading = false;
      const chunk = Buffer.from(bytes);
      this.delivered.push(chunk);
      this.rawAtDelivery.push(this.isRaw);
      this.push(chunk);
      return;
    }
    if (this.#endOfInput) {
      this.#reading = false;
      this.push(null);
    }
  }
}

const kernelQueuedTerminal = (
  typedAhead: string,
  typedAfterPrompt?: string,
  terminal: TerminalDriverState = {},
) => {
  const stdin = new KernelQueuedTerminal(typedAhead, terminal);
  return {
    stdin,
    input: {
      stdin,
      stdinIsTTY: true,
      readFileDescriptor: () => Buffer.alloc(0),
      env: {},
      markerGate: markerGate(),
    } satisfies NonNullable<ConnectionsRuntime['input']>,
    observe: onceAfterPrompt(stdin, () => stdin.typeAfterPrompt(typedAfterPrompt)),
  };
};

const answeringAfterPrompt = (
  answer: string | ConnectionsRuntime['input'] | undefined,
  observeStderr: ((written: string) => void) | undefined,
) => {
  if (typeof answer !== 'string') {
    return { input: answer, observe: (written: string) => observeStderr?.(written) };
  }
  const terminal = terminalAnsweringOnlyAfterPrompt(answer.length === 0 ? undefined : answer);
  return {
    input: terminal.input,
    observe: (written: string) => {
      terminal.observe(written);
      observeStderr?.(written);
    },
  };
};

const pipedAnswer = (answer: string): ConnectionsRuntime['input'] => ({
  stdin: Readable.from([Buffer.from(answer)]),
  stdinIsTTY: false,
  readFileDescriptor: () => Buffer.alloc(0),
  env: {},
  markerGate: markerGate(),
});

const failingTerminal = (): ConnectionsRuntime['input'] => ({
  stdin: new Readable({
    read() {
      this.destroy(new Error('terminal input failed'));
    },
  }),
  stdinIsTTY: true,
  readFileDescriptor: () => Buffer.alloc(0),
  env: {},
  markerGate: markerGate(),
});

const stderrAt = (
  stream: Writable,
  input: ConnectionsRuntime['input'],
  stderrIsTTY: boolean | undefined,
): Writable => Object.assign(stream, { isTTY: stderrIsTTY ?? input?.stdinIsTTY === true });

const run = async (
  argv: readonly string[],
  client: CuratedConnection,
  answer?: string | ConnectionsRuntime['input'],
  observeStderr?: (written: string) => void,
  stderrIsTTY?: boolean,
) => {
  const stdout = capture();
  const { input, observe } = answeringAfterPrompt(answer, observeStderr);
  const stderr = capture(observe);
  const connect = vi.fn(() => client);
  const value: ConnectionsRuntime = {
    stdout: stdout.stream,
    stderr: stderrAt(stderr.stream, input, stderrIsTTY),
    connect,
    writeDescriptor: () => undefined,
    ...(input === undefined ? {} : { input }),
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number; secretFd?: number | undefined } = {};
  registerCapabilityControlsCommands(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.secretFd = prepared.secretFd;
      outcome.exitCode = await executeCuratedCommand(prepared.command, value);
    });
  });
  await program.parseAsync([...argv], { from: 'user' });
  return {
    stdout: stdout.value(),
    stderr: stderr.value(),
    connects: connect.mock.calls.length,
    ...outcome,
  };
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
    stdin: Readable.from([]),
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

const controlsRead = (document: unknown, version: number) => ({
  kind: 'controls',
  controls: [{ kind: 'controls', bindingId, document, version }],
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

const assignedToSessionHuman = { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 };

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

const enableWorld = (
  options: {
    readonly current?: unknown;
    readonly version?: number;
    readonly assignment?: unknown;
    readonly decision?: unknown;
  } = {},
) =>
  world((operationId) => {
    switch (operationId) {
      case 'authority.capability-controls.read':
        return controlsRead(options.current ?? defaultDocument, options.version ?? 0);
      case 'authority.control-change.create':
        return createdRequest(
          options.assignment === undefined ? assignedToSessionHuman : options.assignment,
        );
      case 'authority.decision.begin':
        return decisionBegun;
      case 'authority.decision.accept':
        return options.decision ?? { kind: 'decided', outcome: 'accepted', credentialId: null };
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  });

const enableLive = (...extra: string[]) => [
  'capability-controls',
  'enable-live',
  bindingId,
  '--order-types',
  'market',
  '--instruments',
  'ETH-USD,BTC-USD',
  '--per-order',
  '250',
  '--rolling-notional',
  '500/1d',
  '--rolling-orders',
  '20/1h',
  ...extra,
];

const proposalOf = (call: InvokeCall | undefined) =>
  (call?.input as { readonly proposal?: Readonly<Record<string, unknown>> } | undefined)?.proposal;

const documentFile = (contents: string): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-capability-controls-'));
  const path = join(directory, 'controls.json');
  writeFileSync(path, contents);
  return path;
};

describe('stendar capability-controls show', () => {
  it('reads the one binding and prints the document as JSON and each field and the version as text', async () => {
    const shown = world(() => controlsRead(enabledDocument, 3));

    const result = await run(['capability-controls', 'show', bindingId], shown.client);

    expect(result.exitCode).toBe(0);
    expect(shown.calls).toEqual([
      {
        operationId: 'authority.capability-controls.read',
        input: { bindingIds: [bindingId] },
        identity: undefined,
      },
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'controls',
      bindingId,
      document: enabledDocument,
      version: 3,
    });
    expect(result.stderr).toBe(
      [
        `Binding: ${bindingId}`,
        'Version: 3',
        'liveExecutionEnabled: true',
        'allowLiveTrading: true',
        'liveOrderTypes: market',
        'instruments: BTC-USD,ETH-USD',
        'limits.perOrderNotional: 250',
        'limits.rollingNotional: 500/1d',
        'limits.rollingOrderCount: 20/1h',
        'weakRecovery: accepted',
        'worstPriceMargin: 1%',
        '',
      ].join('\n'),
    );
  });

  it('prints the built-in defaults at version 0 with unset limits and no order types', async () => {
    const shown = world(() => controlsRead(defaultDocument, 0));

    const result = await run(['capability-controls', 'show', bindingId], shown.client);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Version: 0\n');
    expect(result.stderr).toContain('liveOrderTypes: none\n');
    expect(result.stderr).toContain('instruments: none\n');
    expect(result.stderr).toContain('limits.perOrderNotional: unset\n');
    expect(result.stderr).toContain('weakRecovery: refused\n');
  });

  it('reports a malformed response when the read answer has no kind', async () => {
    const shown = world(() => ({ controls: [] }));

    const result = await run(['capability-controls', 'show', bindingId], shown.client);

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
  });

  it('exits 2 with the none entry when the binding is not a connection binding', async () => {
    const none = { kind: 'controls', controls: [{ kind: 'none', bindingId: 'static-venue' }] };
    const shown = world(() => none);

    const result = await run(['capability-controls', 'show', 'static-venue'], shown.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(none));
    expect(result.stderr).toBe('');
  });

  it('exits 2 with the runtime answer when the read operation is unavailable', async () => {
    const unavailable = {
      kind: 'operation-unavailable',
      operationId: 'authority.capability-controls.read',
    };
    const shown = world(() => unavailable);

    const result = await run(['capability-controls', 'show', bindingId], shown.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(unavailable));
  });

  it.each([
    [
      'a document that breaks the contract',
      controlsRead({ ...defaultDocument, weakRecovery: 'maybe' }, 1),
    ],
    [
      'an entry for another binding',
      { kind: 'controls', controls: [{ kind: 'none', bindingId: `con_${'c'.repeat(32)}` }] },
    ],
    ['a non-object answer', 'controls'],
  ])('reports a malformed runtime response for %s', async (_name, response) => {
    const shown = world(() => response);

    const result = await run(['capability-controls', 'show', bindingId], shown.client);

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
  });
});

describe('stendar capability-controls enable-live', () => {
  it('reads, shows the live-execution disclosure, and after the human types enable creates and accepts the widening on one session', async () => {
    const enabling = enableWorld({ version: 4 });

    const result = await run(enableLive(), enabling.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(result.connects).toBe(1);
    expect(enabling.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    const [read, create, begin, accept] = enabling.calls;
    expect(read?.input).toEqual({ bindingIds: [bindingId] });
    const { worstPriceMargin: _margin, ...enabledWithoutMargin } = enabledDocument;
    expect(proposalOf(create)).toEqual({
      kind: 'change_capability_controls',
      bindingId,
      document: { ...enabledWithoutMargin, weakRecovery: 'refused' },
      expectedVersion: 4,
    });
    const createInput = create?.input as {
      readonly idempotencyKey: string;
      readonly callerRequestId: string;
    };
    expect(createInput.idempotencyKey).toMatch(/^capability-controls-[0-9a-f]{32}$/u);
    expect(create?.identity).toEqual({
      idempotencyKey: createInput.idempotencyKey,
      callerRequestId: createInput.callerRequestId,
    });
    expect(begin?.input).toMatchObject({ requestId, sessionId: 'session-1' });
    expect(accept?.input).toMatchObject({ requestId, sessionId: 'session-1' });
    expect(accept?.input).not.toHaveProperty('outcome');
    expect(result.stderr).toBe(`${liveDisclosureText}\n\nType enable to continue: enable\n`);
    expect(result.stderr).not.toContain(weakRecoveryDisclosureText);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'capability-controls-changed',
      requestId,
      bindingId,
    });
  });

  it.each([
    ['another word', 'yes\n'],
    ['enable in capitals', 'ENABLE\n'],
    ['an empty line', '\n'],
    ['input that ends without a line', ''],
  ])('does nothing after the read when the human types %s', async (_name, answer) => {
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, answer);

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'enable-live-declined', bindingId }),
    );
    expect(result.stderr).toContain(liveDisclosureText);
    expect(result.stderr).toContain(
      'Live execution was not enabled. Run the command again and type enable to continue.\n',
    );
  });

  it.each([
    ['no input at all', undefined],
    ['piped input that says enable', pipedAnswer('enable\n')],
  ])(
    'shows no disclosure and does nothing after the read when no terminal can confirm: %s',
    async (_name, input) => {
      const declined = enableWorld();

      const result = await run(enableLive(), declined.client, input);

      expect(result.exitCode).toBe(2);
      expect(declined.calls.map((call) => call.operationId)).toEqual([
        'authority.capability-controls.read',
      ]);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'enable-live-declined', bindingId }),
      );
      expect(result.stderr).toBe(
        'Live execution was not enabled. A person must accept it at a terminal. Run the command at a terminal and type enable.\n',
      );
    },
  );

  it('shows no disclosure and does nothing after the read when stdin is a terminal but stderr is not', async () => {
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, 'enable\n', undefined, false);

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'enable-live-declined', bindingId }),
    );
    expect(result.stderr).toBe(
      'Live execution was not enabled. The terms are shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.\n',
    );
  });

  it('does nothing after the read and says so when the terminal input cannot be read', async () => {
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, failingTerminal());

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
    expect(result.stderr).toContain(
      'Live execution was not enabled. The terminal input could not be read.\n',
    );
  });

  it('with --accept-weak-recovery shows both disclosures before the prompt and proposes weakRecovery accepted', async () => {
    const enabling = enableWorld();

    const result = await run(enableLive('--accept-weak-recovery'), enabling.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      `${liveDisclosureText}\n\n${weakRecoveryDisclosureText}\n\nType enable to continue: enable\n`,
    );
    expect(proposalOf(enabling.calls[1])).toMatchObject({
      document: { weakRecovery: 'accepted' },
    });
  });

  it('with --accept-weak-recovery shows only the live-execution disclosure when the current controls already accept weak recovery', async () => {
    const enabling = enableWorld({ current: enabledDocument, version: 3 });

    const result = await run(enableLive('--accept-weak-recovery'), enabling.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(`${liveDisclosureText}\n\nType enable to continue: enable\n`);
    expect(proposalOf(enabling.calls[1])).toMatchObject({
      document: { weakRecovery: 'accepted' },
      expectedVersion: 3,
    });
  });

  it('leaves the worst-price margin out of the proposal when --worst-price-margin is not given, so Stendar keeps the current margin', async () => {
    const enabling = enableWorld({ current: { ...defaultDocument, worstPriceMargin: '0.02' } });

    const result = await run(enableLive(), enabling.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(proposalOf(enabling.calls[1])?.document).not.toHaveProperty('worstPriceMargin');
  });

  it.each([
    ['1%', '0.01'],
    ['0.25%', '0.0025'],
    ['99.5%', '0.995'],
    ['0.02', '0.02'],
  ])('proposes the worst-price margin %s as %s', async (given, margin) => {
    const enabling = enableWorld();

    const result = await run(
      enableLive('--worst-price-margin', given),
      enabling.client,
      'enable\n',
    );

    expect(result.exitCode).toBe(0);
    expect(proposalOf(enabling.calls[1])?.document).toMatchObject({ worstPriceMargin: margin });
  });

  it('turns unbounded into the unbounded variant and amount/duration into a value with its window in milliseconds', async () => {
    const enabling = enableWorld();

    const result = await run(
      [
        'capability-controls',
        'enable-live',
        bindingId,
        '--order-types',
        'market,limit',
        '--any-instrument',
        '--per-order',
        'unbounded',
        '--rolling-notional',
        '500/1d',
        '--rolling-orders',
        'unbounded',
      ],
      enabling.client,
      'enable\n',
    );

    expect(result.exitCode).toBe(0);
    expect(proposalOf(enabling.calls[1])?.document).toEqual({
      liveExecutionEnabled: true,
      allowLiveTrading: true,
      liveOrderTypes: ['limit', 'market'],
      instruments: { kind: 'any' },
      limits: {
        perOrderNotional: { kind: 'unbounded' },
        rollingNotional: { kind: 'value', notional: '500', windowMilliseconds: 86_400_000 },
        rollingOrderCount: { kind: 'unbounded' },
      },
      weakRecovery: 'refused',
    });
  });

  it('reports pending with the route command and begins no decision when the request is unassigned', async () => {
    const pending = enableWorld({ assignment: null });

    const result = await run(enableLive(), pending.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(pending.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'capability-controls-pending', requestId });
    expect(result.stderr).toContain(
      'Live execution is pending. Configure a route with: stendar routes set global --primary self\n',
    );
  });

  it('prints the reason and exits 2 when the acceptance is refused', async () => {
    const refusedDecision = { kind: 'clock_uncertain' };
    const refusing = enableWorld({ decision: refusedDecision });

    const result = await run(enableLive(), refusing.client, 'enable\n');

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(refusedDecision));
    expect(result.stderr).toContain('Live execution was not enabled: clock_uncertain.\n');
  });

  it('prints the reason and exits 2 when the runtime refuses to create the request', async () => {
    const rejected = { kind: 'rejected', reason: 'clock-uncertain' };
    const refusing = world((operationId) =>
      operationId === 'authority.capability-controls.read'
        ? controlsRead(defaultDocument, 0)
        : rejected,
    );

    const result = await run(enableLive(), refusing.client, 'enable\n');

    expect(result.exitCode).toBe(2);
    expect(refusing.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejected));
    expect(result.stderr).toContain('Live execution was not enabled: clock-uncertain.\n');
  });

  it('shows no disclosure and creates nothing when the binding has no capability controls', async () => {
    const none = { kind: 'controls', controls: [{ kind: 'none', bindingId }] };
    const absent = world(() => none);

    const result = await run(enableLive(), absent.client, 'enable\n');

    expect(result.exitCode).toBe(2);
    expect(absent.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
    expect(result.stderr).not.toContain(liveDisclosureText);
  });

  it.each([
    ['no order types', ['--order-types', ''], '--order-types must list limit or market, or both'],
    [
      'an unknown order type',
      ['--order-types', 'stop'],
      '--order-types must list limit or market, or both',
    ],
    [
      'both instrument choices',
      ['--any-instrument'],
      'Choose exactly one of --instruments or --any-instrument.',
    ],
    ['a malformed instrument', ['--instruments', 'btc-usd'], '--instruments must list product IDs'],
    [
      'a non-decimal per-order amount',
      ['--per-order', '1e3'],
      '--per-order must be unbounded or a decimal amount',
    ],
    [
      'a rolling notional without a window',
      ['--rolling-notional', '500'],
      '--rolling-notional must be unbounded or <amount>/<duration>',
    ],
    [
      'a rolling notional with a bad window',
      ['--rolling-notional', '500/1w'],
      '--rolling-notional must be unbounded or <amount>/<duration>',
    ],
    [
      'a zero rolling order count',
      ['--rolling-orders', '0/1d'],
      '--rolling-orders must use a positive whole count',
    ],
    [
      'a zero worst-price margin',
      ['--worst-price-margin', '0%'],
      '--worst-price-margin must be a percent such as 1% or a decimal such as 0.01, above 0 and below 100%.',
    ],
    [
      'a worst-price margin of 100%',
      ['--worst-price-margin', '100%'],
      '--worst-price-margin must be a percent such as 1% or a decimal such as 0.01, above 0 and below 100%.',
    ],
    [
      'a worst-price margin of 1',
      ['--worst-price-margin', '1'],
      '--worst-price-margin must be a percent such as 1% or a decimal such as 0.01, above 0 and below 100%.',
    ],
    [
      'a worst-price margin in exponent form',
      ['--worst-price-margin', '1e-2'],
      '--worst-price-margin must be a percent such as 1% or a decimal such as 0.01, above 0 and below 100%.',
    ],
    [
      'a negative worst-price margin',
      ['--worst-price-margin', '-1%'],
      '--worst-price-margin must be a percent such as 1% or a decimal such as 0.01, above 0 and below 100%.',
    ],
    [
      'a worst-price margin finer than the decimal scale',
      ['--worst-price-margin', '0.00000000000000001%'],
      '--worst-price-margin must be a percent such as 1% or a decimal such as 0.01, above 0 and below 100%.',
    ],
  ])('rejects %s before connecting', async (_name, override, message) => {
    const argv = enableLive();
    const flag = override[0]!;
    const index = argv.indexOf(flag);
    const merged =
      index === -1
        ? [...argv, ...override]
        : [...argv.slice(0, index), ...override, ...argv.slice(index + 2)];

    const result = await parseWithoutConnecting(merged);

    expect(result.exitCode).toBe(2);
    expect(result.connected).not.toHaveBeenCalled();
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(result.stderr).toContain(message);
  });

  it('rejects a binding ID that is not a connection binding before connecting', async () => {
    const argv = enableLive();
    argv[2] = 'static-venue';

    const result = await parseWithoutConnecting(argv);

    expect(result.exitCode).toBe(2);
    expect(result.connected).not.toHaveBeenCalled();
    expect(result.stderr).toContain(
      'The binding ID must be con_ followed by 32 lowercase hex characters.',
    );
  });
});

describe('stendar capability-controls request', () => {
  it('creates the widening at the current version and leaves the decision for later', async () => {
    const requested = world((operationId) =>
      operationId === 'authority.capability-controls.read'
        ? controlsRead(defaultDocument, 2)
        : createdRequest(assignedToSessionHuman),
    );
    const path = documentFile(JSON.stringify(enabledDocument));

    const result = await run(
      ['capability-controls', 'request', bindingId, '--document', path],
      requested.client,
    );

    expect(result.exitCode).toBe(0);
    expect(requested.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
      'authority.control-change.create',
    ]);
    const create = requested.calls[1];
    expect(proposalOf(create)).toEqual({
      kind: 'change_capability_controls',
      bindingId,
      document: enabledDocument,
      expectedVersion: 2,
    });
    const createInput = create?.input as {
      readonly idempotencyKey: string;
      readonly callerRequestId: string;
    };
    expect(create?.identity).toEqual({
      idempotencyKey: createInput.idempotencyKey,
      callerRequestId: createInput.callerRequestId,
    });
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'capability-controls-requested', requestId });
    expect(result.stderr).toBe(
      `Decide the request with: stendar requests decide ${requestId} --accept or --reject\n`,
    );
  });

  it('exits 2 with the runtime answer when the create is refused', async () => {
    const rejected = { kind: 'rejected', reason: 'clock-uncertain' };
    const requested = world((operationId) =>
      operationId === 'authority.capability-controls.read'
        ? controlsRead(defaultDocument, 2)
        : rejected,
    );
    const path = documentFile(JSON.stringify(enabledDocument));

    const result = await run(
      ['capability-controls', 'request', bindingId, '--document', path],
      requested.client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejected));
  });

  it.each(runtimeRefusals('authority.control-change.create'))(
    'prints %s at the create step and exits 2',
    async (_, refusal) => {
      const requested = world((operationId) =>
        operationId === 'authority.capability-controls.read'
          ? controlsRead(defaultDocument, 2)
          : refusal,
      );
      const path = documentFile(JSON.stringify(enabledDocument));

      const result = await run(
        ['capability-controls', 'request', bindingId, '--document', path],
        requested.client,
      );

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(refusal));
    },
  );

  it('reports a malformed response when the create answer has no kind', async () => {
    const requested = world((operationId) =>
      operationId === 'authority.capability-controls.read'
        ? controlsRead(defaultDocument, 2)
        : { reason: 'clock-uncertain' },
    );
    const path = documentFile(JSON.stringify(enabledDocument));

    const result = await run(
      ['capability-controls', 'request', bindingId, '--document', path],
      requested.client,
    );

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
  });

  it.each([
    ['a missing file', undefined],
    ['a file that is not JSON', 'not json'],
    ['a document that breaks the contract', JSON.stringify({ ...enabledDocument, extra: true })],
  ])('rejects %s before connecting', async (_name, contents) => {
    const argv = ['capability-controls', 'request', bindingId];
    if (contents !== undefined) argv.push('--document', documentFile(contents));

    const result = await parseWithoutConnecting(argv);

    expect(result.exitCode).toBe(2);
    expect(result.connected).not.toHaveBeenCalled();
    expect(result.stderr).toContain(
      '--document must name a JSON file holding one capability controls document.',
    );
  });
});

const narrowWorld = (current: unknown, version: number, answer: unknown) =>
  world((operationId) =>
    operationId === 'authority.capability-controls.read' ? controlsRead(current, version) : answer,
  );

describe('stendar capability-controls narrow', () => {
  it('narrows to the file document at the current version with a durable identity', async () => {
    const narrower = { ...enabledDocument, liveOrderTypes: [], weakRecovery: 'refused' };
    const narrowing = narrowWorld(enabledDocument, 5, {
      kind: 'narrowed',
      document: narrower,
      version: 6,
    });
    const path = documentFile(JSON.stringify(narrower));

    const result = await run(
      ['capability-controls', 'narrow', bindingId, '--document', path],
      narrowing.client,
    );

    expect(result.exitCode).toBe(0);
    const [, narrow] = narrowing.calls;
    expect(narrow?.operationId).toBe('authority.capability-controls.narrow');
    expect(narrow?.input).toEqual({
      idempotencyKey: matching.stringMatching(/^capability-controls-narrow-[0-9a-f]{32}$/u),
      callerRequestId: matching.stringMatching(/^cli-[0-9a-f]{32}$/u),
      bindingId,
      document: narrower,
      expectedVersion: 5,
    });
    const narrowInput = narrow?.input as {
      readonly idempotencyKey: string;
      readonly callerRequestId: string;
    };
    expect(narrow?.identity).toEqual({
      idempotencyKey: narrowInput.idempotencyKey,
      callerRequestId: narrowInput.callerRequestId,
    });
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'narrowed',
      document: narrower,
      version: 6,
    });
    expect(result.stderr).toContain('Version: 6\n');
    expect(result.stderr).toContain('liveOrderTypes: none\n');
  });

  it.each(['not_narrower', 'version_conflict'])(
    'exits 2 with the current document when the runtime answers %s',
    async (kind) => {
      const answer = { kind, document: enabledDocument, version: 5 };
      const narrowing = narrowWorld(enabledDocument, 5, answer);
      const path = documentFile(JSON.stringify(enabledDocument));

      const result = await run(
        ['capability-controls', 'narrow', bindingId, '--document', path],
        narrowing.client,
      );

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(answer));
      expect(result.stderr).toBe('');
    },
  );

  it('exits 0 or 2 for each narrow kind as authority.capability-controls.narrow declares it', async () => {
    const narrower = { ...enabledDocument, liveOrderTypes: [], weakRecovery: 'refused' };
    const answers: Readonly<Record<string, unknown>> = {
      narrowed: { kind: 'narrowed', document: narrower, version: 6 },
      version_conflict: { kind: 'version_conflict', document: enabledDocument, version: 5 },
      not_narrower: { kind: 'not_narrower', document: enabledDocument, version: 5 },
    };
    const table = capabilityControlsNarrowContract.resultOutcomes;
    const outcomes: Readonly<Record<string, string>> =
      table.kind === 'by-result-kind' ? table.outcomes : {};
    expect(Object.keys(outcomes).toSorted()).toEqual(Object.keys(answers).toSorted());
    for (const [kind, outcome] of Object.entries(outcomes)) {
      const narrowing = narrowWorld(enabledDocument, 5, answers[kind]);
      const result = await run(
        [
          'capability-controls',
          'narrow',
          bindingId,
          '--document',
          documentFile(JSON.stringify(narrower)),
        ],
        narrowing.client,
      );
      expect({ kind, exitCode: result.exitCode }).toEqual({
        kind,
        exitCode: outcome === 'succeeded' ? 0 : 2,
      });
    }
  });

  it.each(['narrowed', 'not_narrower'])(
    'reports a malformed runtime response when a %s answer breaks the contract',
    async (kind) => {
      const narrowing = narrowWorld(enabledDocument, 5, { kind, version: 6 });
      const path = documentFile(JSON.stringify(enabledDocument));

      const result = await run(
        ['capability-controls', 'narrow', bindingId, '--document', path],
        narrowing.client,
      );

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
      );
    },
  );
});

describe('stendar capability-controls disable', () => {
  it('narrows with both flags false and every other field unchanged at the current version', async () => {
    const disabled = { ...enabledDocument, liveExecutionEnabled: false, allowLiveTrading: false };
    const disabling = narrowWorld(enabledDocument, 7, {
      kind: 'narrowed',
      document: disabled,
      version: 8,
    });

    const result = await run(['capability-controls', 'disable', bindingId], disabling.client);

    expect(result.exitCode).toBe(0);
    expect(disabling.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
      'authority.capability-controls.narrow',
    ]);
    expect(disabling.calls[1]?.input).toMatchObject({
      bindingId,
      document: disabled,
      expectedVersion: 7,
    });
    expect(result.stderr).toContain('liveExecutionEnabled: false\n');
    expect(result.stderr).toContain('allowLiveTrading: false\n');
  });
});

describe('stendar capability-controls login passphrase', () => {
  const withDocument = (command: string) => () => [
    'capability-controls',
    command,
    bindingId,
    '--document',
    documentFile(JSON.stringify(enabledDocument)),
  ];

  it.each([
    ['show', () => ['capability-controls', 'show', bindingId]],
    ['enable-live', () => enableLive()],
    ['request', withDocument('request')],
    ['narrow', withDocument('narrow')],
    ['disable', () => ['capability-controls', 'disable', bindingId]],
  ])('passes --secret-fd through for %s', async (_name, argv) => {
    const passing = world(() => controlsRead(defaultDocument, 0));

    const result = await run([...argv(), '--secret-fd', '9'], passing.client, 'no\n');

    expect(result.secretFd).toBe(9);
  });
});

describe('stendar capability-controls enable-live counts only an answer typed after the disclosure', () => {
  it('declines with no create call when enable arrived in the same chunk as the passphrase line', async () => {
    const terminal = terminalAnsweringOnlyAfterPrompt();
    await passphraseReadByLoginReader(terminal.stdin, 'pw\renable\r');
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'enable-live-declined', bindingId }),
    );
    expect(result.stderr).toContain(`${liveDisclosureText}\n\n${confirmationPrompt}`);
  });

  it('declines with no create call when enable was typed ahead and is already buffered in the terminal stream', async () => {
    const terminal = terminalAnsweringOnlyAfterPrompt();
    terminal.stdin.write('enable\r');
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
  });

  it('enables when the passphrase ends with CRLF and the human types enable after the prompt', async () => {
    const terminal = terminalAnsweringOnlyAfterPrompt('enable\r');
    await passphraseReadByLoginReader(terminal.stdin, 'pw\r\n');
    const enabling = enableWorld();

    const result = await run(enableLive(), enabling.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(0);
    expect(enabling.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
  });

  it('enables when the passphrase and the typed-ahead input were discarded and the human types enable after the prompt', async () => {
    const terminal = terminalAnsweringOnlyAfterPrompt('enable\r');
    await passphraseReadByLoginReader(terminal.stdin, 'pw\rnoise\r');
    terminal.stdin.write('more noise\r');
    const enabling = enableWorld();

    const result = await run(enableLive(), enabling.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(0);
    expect(enabling.calls.at(-1)?.operationId).toBe('authority.decision.accept');
  });
});

const decideWorld = (
  document: unknown,
  {
    proposedBindingId = bindingId,
    documentOnLaterReads = document,
    initialState = 'pending',
    stateOnLaterReads = initialState,
    requestAssignment = assignedToSessionHuman,
    promptedDisclosures = [liveDisclosure],
    promptedProposal,
    prompted = true,
  }: {
    readonly proposedBindingId?: unknown;
    readonly documentOnLaterReads?: unknown;
    readonly initialState?: ControlChangeRequestState | 'not-a-stored-state';
    readonly stateOnLaterReads?: ControlChangeRequestState | 'not-a-stored-state';
    readonly requestAssignment?: typeof assignedToSessionHuman;
    readonly promptedDisclosures?: readonly unknown[];
    readonly promptedProposal?: unknown;
    readonly prompted?: boolean;
  } = {},
) => {
  let reads = 0;
  return world((operationId) => {
    switch (operationId) {
      case 'authority.control-change.read': {
        reads += 1;
        const proposal = {
          kind: 'change_capability_controls',
          bindingId: proposedBindingId,
          document: reads === 1 ? document : documentOnLaterReads,
          expectedVersion: 0,
        };
        return {
          kind: 'visible',
          request: {
            ...createdRequest(requestAssignment).request,
            state: reads === 1 ? initialState : stateOnLaterReads,
            proposal,
          },
          prompt: prompted
            ? {
                ...promptedBy(requestId),
                material: {
                  ...(promptedProposal ?? proposal),
                  changes: { kind: 'not_compared' },
                  disclosures: promptedDisclosures,
                },
              }
            : null,
          sameTerms: null,
        };
      }
      case 'authority.decision.begin':
        return decisionBegun;
      case 'authority.decision.accept':
        return { kind: 'decided', outcome: 'accepted', credentialId: null };
      case 'authority.decision.decline':
        return { kind: 'decided', outcome: 'rejected', credentialId: null };
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  });
};

const decide = async (
  outcome: 'accepted' | 'rejected',
  client: CuratedConnection,
  answer?: string | ConnectionsRuntime['input'],
  observeStderr?: (written: string) => void,
  stderrIsTTY?: boolean,
  rows?: number,
) => {
  const stdout = capture();
  const { input, observe } = answeringAfterPrompt(answer, observeStderr);
  const stderr = capture(observe);
  const exitCode = await executeCuratedCommand(
    {
      kind: 'requests-decide',
      requestId,
      outcome,
      secretOutput: { kind: 'terminal' },
      confirmedNoLimit: new Set(),
    },
    {
      stdout: stdout.stream,
      stderr: Object.assign(
        stderrAt(stderr.stream, input, stderrIsTTY),
        rows === undefined ? {} : { rows },
      ),
      connect: () => client,
      writeDescriptor: () => undefined,
      ...(input === undefined ? {} : { input }),
    },
  );
  return { exitCode, stdout: stdout.value(), stderr: stderr.value() };
};

const decisionCalls = (calls: readonly InvokeCall[]) =>
  calls.map((call) => call.operationId).filter((id) => id.startsWith('authority.decision.'));

const disclosedFrom = (stderr: string) => stderr.slice(stderr.indexOf(liveDisclosureText));

const rowsAt80Columns = (text: string) =>
  text.split('\n').reduce((rows, line) => rows + Math.max(1, Math.ceil(line.length / 80)), 0);

describe('stendar requests decide --accept of a capability controls change', () => {
  it('shows every proposed control and then the binding before the disclosures and the prompt', async () => {
    const deciding = decideWorld({
      ...enabledDocument,
      instruments: { kind: 'any' },
      limits: {
        perOrderNotional: { kind: 'unbounded' },
        rollingNotional: { kind: 'unbounded' },
        rollingOrderCount: { kind: 'unset' },
      },
      weakRecovery: 'refused',
    });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      [
        'Proposed capability controls',
        'liveExecutionEnabled: true',
        'allowLiveTrading: true',
        'liveOrderTypes: market; worstPriceMargin: 1%',
        'instruments: any',
        'limits.perOrderNotional: unbounded',
        'limits.rollingNotional: unbounded',
        'limits.rollingOrderCount: unset',
        'weakRecovery: refused',
        `Binding: ${bindingId}`,
        '',
        ...requestedByAgentRows,
        '',
        liveDisclosureText,
        '',
        `${confirmationPrompt}enable`,
        '',
      ].join('\n'),
    );
  });

  it('shows the worst-price margin as unchanged when the proposal leaves it out', async () => {
    const { worstPriceMargin: _margin, ...withoutMargin } = enabledDocument;
    const deciding = decideWorld(withoutMargin);

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('\nliveOrderTypes: market; worstPriceMargin: unchanged\n');
  });

  it('shows a proposed worst-price margin of 0.5 as 50%, so it cannot be read as half a percent', async () => {
    const deciding = decideWorld({ ...enabledDocument, worstPriceMargin: '0.5' });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('\nliveOrderTypes: market; worstPriceMargin: 50%\n');
  });

  it('shows up to eight proposed instruments on the instruments line', async () => {
    const instrumentIds = Array.from({ length: 8 }, (_, index) => `C${String(index + 10)}-USD`);
    const deciding = decideWorld({
      ...enabledDocument,
      instruments: { kind: 'list', instrumentIds },
    });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.stderr).toContain(`\ninstruments: ${instrumentIds.join(',')}\n`);
  });

  it.each([9, 400])(
    'lists every one of %i proposed instruments above the other controls and counts them on the instruments line',
    async (count) => {
      const instrumentIds = Array.from(
        { length: count },
        (_, index) => `C${String(index + 1000)}-USD`,
      );
      const deciding = decideWorld({
        ...enabledDocument,
        instruments: { kind: 'list', instrumentIds },
      });

      const result = await decide('accepted', deciding.client, 'enable\n');

      expect(result.stderr).toContain(
        `Proposed capability controls\nProposed instruments: ${instrumentIds.join(',')}\nliveExecutionEnabled: true\n`,
      );
      expect(result.stderr).toContain(`\ninstruments: ${String(count)} listed above\n`);
    },
  );

  it('keeps the binding and every other control on one 80x24 screen above the prompt however many instruments are proposed', async () => {
    const instrumentIds = Array.from({ length: 400 }, (_, index) => `C${String(index + 100)}-USD`);
    const deciding = decideWorld({
      ...enabledDocument,
      instruments: { kind: 'list', instrumentIds },
    });

    const result = await decide('accepted', deciding.client, 'enable\n');

    const screen = result.stderr.slice(result.stderr.indexOf('\nliveExecutionEnabled: ') + 1);
    expect(screen).toContain(`\nBinding: ${bindingId}\n`);
    expect(rowsAt80Columns(screen)).toBeLessThanOrEqual(24);
  });

  const longestControls = () => {
    const instrumentIds = Array.from(
      { length: 8 },
      (_, index) => `${'A'.repeat(15)}${String(index)}-${'B'.repeat(16)}`,
    );
    const largestNotional = `${'9'.repeat(18)}.${'9'.repeat(18)}`;
    return {
      instrumentIds,
      deciding: decideWorld(
        {
          ...enabledDocument,
          liveOrderTypes: ['limit', 'market'],
          worstPriceMargin: `0.${'9'.repeat(18)}`,
          instruments: { kind: 'list', instrumentIds },
          limits: {
            perOrderNotional: { kind: 'value', notional: largestNotional },
            rollingNotional: {
              kind: 'value',
              notional: largestNotional,
              windowMilliseconds: Number.MAX_SAFE_INTEGER,
            },
            rollingOrderCount: {
              kind: 'value',
              count: Number.MAX_SAFE_INTEGER,
              windowMilliseconds: Number.MAX_SAFE_INTEGER,
            },
          },
          weakRecovery: 'accepted',
        },
        { promptedDisclosures: [liveDisclosure, weakRecoveryDisclosure] },
      ),
    };
  };

  it('declines with no decision call on an 80x26 terminal when both order types, the longest margin, eight of the longest instruments, and the largest limits are proposed, since a row that fills all 80 columns is counted as two', async () => {
    const { deciding } = longestControls();

    const result = await decide('accepted', deciding.client, 'enable\n', undefined, undefined, 26);

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(result.stderr).toContain('The terminal is too small to show the complete terms');
  });

  it('keeps the binding, the requester and every other control on one 80x28 screen when both order types, the longest margin, eight of the longest instruments, and the largest limits are proposed', async () => {
    const { deciding, instrumentIds } = longestControls();

    const result = await decide('accepted', deciding.client, 'enable\n', undefined, undefined, 28);

    expect(result.stderr).toContain(`\ninstruments: ${instrumentIds.join(',')}\n`);
    const screen = result.stderr.slice(result.stderr.indexOf('\nliveExecutionEnabled: ') + 1);
    expect(screen).toContain(`\nBinding: ${bindingId}\n`);
    expect(screen).toContain(`\n${requestedByAgentRow}\n`);
    expect(rowsAt80Columns(screen)).toBeLessThanOrEqual(28);
    expect(decisionCalls(deciding.calls)).toEqual([
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
  });

  it('shows no proposed controls and refuses with REQUEST_CHANGED when the proposal changes between the two reads', async () => {
    const deciding = decideWorld(
      { ...enabledDocument, weakRecovery: 'refused' },
      { documentOnLaterReads: { ...enabledDocument, instruments: { kind: 'any' } } },
    );

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'REQUEST_CHANGED' }),
    );
    expect(result.stderr).toBe('The request changed after it was shown. Run the command again.\n');
  });

  const closedStates = [
    ['accepted', 'already_decided'],
    ['rejected', 'already_decided'],
    ['requester_withdrawn', 'requester_withdrawn'],
    ['approval_expired', 'approval_expired'],
  ] as const;

  it.each(closedStates)(
    'reports a request already %s at the first read as %s without asking for confirmation',
    async (state, kind) => {
      const deciding = decideWorld(enabledDocument, { initialState: state });

      const result = await decide('accepted', deciding.client, 'enable\n');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind, request: matching.objectContaining({ id: requestId, state }) }),
      );
      expect(deciding.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
      ]);
    },
  );

  it.each(closedStates)(
    'reports a pending request that is %s by the re-read as %s without asking for confirmation',
    async (state, kind) => {
      const deciding = decideWorld(enabledDocument, {
        initialState: 'pending',
        stateOnLaterReads: state,
      });

      const result = await decide('accepted', deciding.client, 'enable\n');

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toBe('');
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind, request: matching.objectContaining({ id: requestId, state }) }),
      );
      expect(deciding.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
        'authority.control-change.read',
      ]);
    },
  );

  it('returns the existing unknown result for a closed request assigned to another human', async () => {
    const deciding = decideWorld(enabledDocument, {
      initialState: 'accepted',
      requestAssignment: { ...assignedToSessionHuman, assignedHumanId: 'human-2' },
    });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown' }));
    expect(deciding.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
    ]);
  });

  it.each([
    ['at the first read', { initialState: 'not-a-stored-state' }],
    ['by the re-read', { initialState: 'pending', stateOnLaterReads: 'not-a-stored-state' }],
  ] as const)(
    'reports a malformed response and makes no decision call when the request is in no state the daemon stores %s',
    async (_read, states) => {
      const deciding = decideWorld(enabledDocument, states);

      const result = await decide('accepted', deciding.client, 'enable\n');

      expect(result.exitCode).toBe(3);
      expect(decisionCalls(deciding.calls)).toEqual([]);
    },
  );

  it('reports a malformed response and makes no decision call when the proposed binding breaks the contract', async () => {
    const deciding = decideWorld(enabledDocument, {
      proposedBindingId: 'con_\u001b[2Jnot-a-binding',
    });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(3);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(result.stderr).not.toContain('Proposed capability controls');
    expect(result.stderr).not.toContain('\u001b');
  });

  it('shows the live-execution disclosure and accepts only after the human types enable', async () => {
    const deciding = decideWorld({ ...enabledDocument, weakRecovery: 'refused' });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(decisionCalls(deciding.calls)).toEqual([
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    expect(disclosedFrom(result.stderr)).toBe(
      `${liveDisclosureText}\n\n${confirmationPrompt}enable\n`,
    );
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'decided',
      outcome: 'accepted',
      credentialId: null,
    });
  });

  it('shows the weak-recovery disclosure too when the runtime prompt for the request lists it', async () => {
    const deciding = decideWorld(enabledDocument, {
      promptedDisclosures: [liveDisclosure, weakRecoveryDisclosure],
    });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(disclosedFrom(result.stderr)).toBe(
      `${liveDisclosureText}\n\n${weakRecoveryDisclosureText}\n\n${confirmationPrompt}enable\n`,
    );
  });

  it('shows only the disclosures the runtime prompt lists, so a request that keeps an already accepted weak recovery shows no weak-recovery disclosure', async () => {
    const deciding = decideWorld(enabledDocument, { promptedDisclosures: [liveDisclosure] });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(0);
    expect(disclosedFrom(result.stderr)).toBe(
      `${liveDisclosureText}\n\n${confirmationPrompt}enable\n`,
    );
  });

  it('shows nothing and makes no decision call when the runtime gives this human no prompt for the request', async () => {
    const deciding = decideWorld(enabledDocument, { prompted: false });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(result.stderr).not.toContain(liveDisclosureText);
  });

  it('reports a malformed response and makes no decision call when the runtime prompt describes a different proposal', async () => {
    const deciding = decideWorld(enabledDocument, {
      promptedProposal: {
        kind: 'change_capability_controls',
        bindingId,
        document: { ...enabledDocument, instruments: { kind: 'any' } },
        expectedVersion: 0,
      },
    });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(3);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(result.stderr).not.toContain(liveDisclosureText);
  });

  it.each([
    ['no input at all', undefined],
    ['piped input that says enable', pipedAnswer('enable\n')],
  ])(
    'refuses with exit 2 and makes no decision call when no terminal can confirm: %s',
    async (_name, input) => {
      const deciding = decideWorld(enabledDocument);

      const result = await decide('accepted', deciding.client, input);

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'requests-decide-declined', requestId }),
      );
      expect(result.stderr).toBe(
        'The request was not accepted. A person must accept it at a terminal. Run the command at a terminal and type enable.\n',
      );
    },
  );

  it('shows no terms and makes no decision call when stdin is a terminal but stderr is not', async () => {
    const deciding = decideWorld(enabledDocument);

    const result = await decide('accepted', deciding.client, 'enable\n', undefined, false);

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'requests-decide-declined', requestId }),
    );
    expect(result.stderr).toBe(
      'The request was not accepted. The terms are shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.\n',
    );
  });

  it.each([
    ['another word', 'yes\n'],
    ['an empty line', '\n'],
    ['input that ends without a line', ''],
  ])('makes no decision call when the human types %s', async (_name, answer) => {
    const deciding = decideWorld(enabledDocument);

    const result = await decide('accepted', deciding.client, answer);

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(result.stderr).toContain(liveDisclosureText);
    expect(result.stderr).toContain(
      'The request was not accepted. Run the command again and type enable to continue.\n',
    );
  });

  it('makes no decision call when enable arrived with the passphrase line before the disclosure', async () => {
    const terminal = terminalAnsweringOnlyAfterPrompt();
    await passphraseReadByLoginReader(terminal.stdin, 'pw\renable\r');
    const deciding = decideWorld(enabledDocument);

    const result = await decide('accepted', deciding.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
  });

  it('reports a malformed response and makes no decision call when the proposed document breaks the contract', async () => {
    const deciding = decideWorld({ ...enabledDocument, weakRecovery: 'maybe' });

    const result = await decide('accepted', deciding.client, 'enable\n');

    expect(result.exitCode).toBe(3);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(result.stderr).not.toContain(liveDisclosureText);
  });

  it('--reject declines without a terminal, a disclosure, or a typed enable', async () => {
    const deciding = decideWorld(enabledDocument);

    const result = await decide('rejected', deciding.client, pipedAnswer(''));

    expect(result.exitCode).toBe(0);
    expect(decisionCalls(deciding.calls)).toEqual([
      'authority.decision.begin',
      'authority.decision.decline',
    ]);
    expect(result.stderr).toBe('');
  });
});

describe('a typed-ahead answer still waiting in the terminal driver never counts as consent', () => {
  it('enable-live declines with no create call when enable was typed and entered before the disclosure', async () => {
    const terminal = kernelQueuedTerminal('enable\r');
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'enable-live-declined', bindingId }),
    );
  });

  it('requests decide --accept makes no decision call when enable was typed and entered before the disclosure', async () => {
    const terminal = kernelQueuedTerminal('enable\r');
    const deciding = decideWorld(enabledDocument);

    const result = await decide('accepted', deciding.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'requests-decide-declined', requestId }),
    );
  });

  it('declines when a partly typed enable before the disclosure would complete a word typed after it', async () => {
    const terminal = kernelQueuedTerminal('enab', 'le\r');
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
  });

  it('accepts enable typed after the disclosure', async () => {
    const terminal = kernelQueuedTerminal('', 'enable\r');
    const deciding = decideWorld(enabledDocument);

    const result = await decide('accepted', deciding.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(0);
    expect(decisionCalls(deciding.calls)).toEqual([
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
  });

  it('declines when enable reaches the terminal driver while the drain is still waiting for quiet', async () => {
    const terminal = kernelQueuedTerminal('', undefined, {
      typedDuringDrain: 'enable\r',
    });
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
  });
});

describe('the enable prompt drains the terminal before it shows the disclosure', () => {
  it.each([
    ['canonical', false],
    ['raw', true],
  ])(
    'reads the typed-ahead bytes and the answer in raw mode and returns a %s terminal to the mode it found',
    async (_name, raw) => {
      const terminal = kernelQueuedTerminal('x', 'enable\r', { raw });
      const deciding = decideWorld(enabledDocument);

      await decide('accepted', deciding.client, terminal.input, terminal.observe);

      expect(terminal.stdin.rawAtDelivery).toEqual([true, true]);
      expect(terminal.stdin.isRaw).toBe(raw);
    },
  );

  it('zeroes the typed-ahead bytes it discards', async () => {
    const terminal = kernelQueuedTerminal('enable\r');
    const declined = enableWorld();

    await run(enableLive(), declined.client, terminal.input, terminal.observe);

    expect(terminal.stdin.delivered[0]).toEqual(Buffer.alloc('enable\r'.length));
  });

  it.each([
    ['Ctrl-C is typed while it drains', { typedDuringDrain: '\u0003' }],
    [
      'the terminal refuses to restore its mode',
      { refusesSwitchingTo: { raw: false, by: 'throwing' } },
    ],
  ] as const)(
    'releases the terminal input when the drain declines because %s, so no read keeps the command waiting',
    async (_name, state) => {
      const terminal = kernelQueuedTerminal('', 'enable\r', state);
      const declined = enableWorld();

      const result = await run(enableLive(), declined.client, terminal.input, terminal.observe);

      expect(result.exitCode).toBe(2);
      expect(terminal.stdin.destroyed).toBe(true);
    },
  );

  it('declines with no create call and no prompt when Ctrl-C is typed while the terminal is drained', async () => {
    const terminal = kernelQueuedTerminal('', 'enable\r', {
      typedDuringDrain: '\u0003',
    });
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, terminal.input, terminal.observe);

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
    expect(result.stderr).toBe(
      'Live execution was not enabled. Run the command again and type enable to continue.\n',
    );
  });

  it.each([
    ['entering raw mode', 'throwing', true],
    ['entering raw mode', 'emitting an error to a listener', true],
    ['restoring the prior mode', 'throwing', false],
    ['restoring the prior mode', 'emitting an error to a listener', false],
  ] as const)(
    'declines as unreadable with no create call when the terminal refuses %s by %s',
    async (_name, by, raw) => {
      const terminal = kernelQueuedTerminal('', 'enable\r', { refusesSwitchingTo: { raw, by } });
      const declined = enableWorld();

      const result = await run(enableLive(), declined.client, terminal.input, terminal.observe);

      expect(result.exitCode).toBe(2);
      expect(declined.calls.map((call) => call.operationId)).toEqual([
        'authority.capability-controls.read',
      ]);
      expect(result.stderr).toMatch(
        /(?:^|\n)Live execution was not enabled\. The terminal input could not be read\.\n$/u,
      );
    },
  );

  it('declines as unreadable with no create call when the terminal has no raw mode to drain in', async () => {
    const declined = enableWorld();

    const result = await run(enableLive(), declined.client, {
      stdin: new PassThrough(),
      stdinIsTTY: true,
      readFileDescriptor: () => Buffer.alloc(0),
      env: {},
      markerGate: markerGate(),
    });

    expect(result.exitCode).toBe(2);
    expect(declined.calls.map((call) => call.operationId)).toEqual([
      'authority.capability-controls.read',
    ]);
    expect(result.stderr).toBe(
      'Live execution was not enabled. The terminal input could not be read.\n',
    );
  });
});

const stateChangingCapabilityControlsCommands = [
  {
    command: 'capability-controls enable-live',
    argv: enableLive(),
    write: 'authority.control-change.create',
    next: lostRequest(),
    answers: { 'authority.capability-controls.read': controlsRead(defaultDocument, 4) },
    terminal: 'enable\n',
  },
  {
    command: 'capability-controls enable-live, at its accept step',
    argv: enableLive(),
    write: 'authority.decision.accept',
    next: decideCreatedRequest(createdRequestId),
    answers: {
      'authority.capability-controls.read': controlsRead(defaultDocument, 4),
      ...createdRequestAnswers,
    },
    terminal: 'enable\n',
  },
  {
    command: 'capability-controls request',
    argv: [
      'capability-controls',
      'request',
      bindingId,
      '--document',
      documentFile(JSON.stringify(enabledDocument)),
    ],
    write: 'authority.control-change.create',
    next: lostRequest(),
    answers: { 'authority.capability-controls.read': controlsRead(defaultDocument, 2) },
    terminal: undefined,
  },
  {
    command: 'capability-controls narrow',
    argv: [
      'capability-controls',
      'narrow',
      bindingId,
      '--document',
      documentFile(
        JSON.stringify({ ...enabledDocument, liveOrderTypes: [], weakRecovery: 'refused' }),
      ),
    ],
    write: 'authority.capability-controls.narrow',
    next: checkWith(`stendar capability-controls show ${bindingId}`),
    answers: { 'authority.capability-controls.read': controlsRead(enabledDocument, 5) },
    terminal: undefined,
  },
  {
    command: 'capability-controls disable',
    argv: ['capability-controls', 'disable', bindingId],
    write: 'authority.capability-controls.narrow',
    next: checkWith(`stendar capability-controls show ${bindingId}`),
    answers: { 'authority.capability-controls.read': controlsRead(enabledDocument, 5) },
    terminal: undefined,
  },
];

outcomeUnknownCases(
  stateChangingCapabilityControlsCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke), row.terminal);
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);
