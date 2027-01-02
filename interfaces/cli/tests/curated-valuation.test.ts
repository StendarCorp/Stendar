import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import {
  valuationParityDisableContract,
  valuationSettingsReadContract,
} from '@stendar/control/authority/provider-operations';
import { registerValuationCommands } from '../src/integration/curated-valuation.js';
import { requireLane } from '../../../tests/applicability.js';
import { failureEnvelope } from './failure-envelope.js';
import { onceTheCommandReads, unshownAnswerText } from './passphrase-terminal-harness.js';
import { markerGate } from '../src/integration/login-passphrase.js';
import {
  checkWith,
  createdRequestAnswers,
  createdRequestId,
  decideCreatedRequest,
  failingAt,
  lostRequest,
  outcomeUnknownCases,
} from './outcome-unknown.js';
import { requestedByAgent, requestedByAgentRow } from './request-requester-fixture.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const requestId = `ccr_${'a'.repeat(32)}`;
const revisionDigest = 'a'.repeat(64);

const parityWarningText =
  'USDC is valued at one US dollar for this plan. Turn this off with: stendar valuation parity off';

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
    throw new Error('valuation commands never use the fresh challenge path');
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

interface InvokeCall {
  readonly operationId: string;
  readonly input: unknown;
  readonly identity: unknown;
  readonly stderrBefore: string;
}

const run = async (
  argv: readonly string[],
  respond: (
    operationId: string,
    input: unknown,
    identity?: { readonly idempotencyKey: string; readonly callerRequestId: string },
  ) => unknown,
) => {
  const stdout = capture();
  const stderr = capture();
  const calls: InvokeCall[] = [];
  const invoke = async (
    operationId: string,
    input?: unknown,
    identity?: { readonly idempotencyKey: string; readonly callerRequestId: string },
  ) => {
    calls.push({ operationId, input, identity, stderrBefore: stderr.value() });
    return respond(operationId, input, identity);
  };
  const client = connection(invoke);
  const connect = vi.fn(() => client);
  const value: CuratedRuntime = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    connect,
    writeDescriptor: () => undefined,
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number; secretFd?: number | undefined } = {};
  registerValuationCommands(program, (command, prepare) => {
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
    calls,
    operations: calls.map((call) => call.operationId),
    ...outcome,
  };
};

const setting = (enabled: boolean, version: number) => ({
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  enabled,
  version,
});

const settingRead = (enabled: boolean, version: number) => ({
  kind: 'setting',
  setting: setting(enabled, version),
});

const traceCorrelation = {
  revision: 'trace-correlation.v1',
  kind: 'trace-correlation',
  traceId: 'trace-1',
  requestId: 'request-1',
};

const rejectedAt = (code: string, path: string, message: string) => ({
  revision: 'invocation-rejected.v1',
  kind: 'invocation-rejected',
  code,
  retryable: false,
  fieldIssues: [
    {
      revision: 'field-issue.v1',
      kind: 'field-issue',
      path: [path],
      code,
      message,
    },
  ],
  nextActions: [],
  trace: traceCorrelation,
});

const disclosureFailure = {
  revision: 'disclosure-failure.v1',
  kind: 'disclosure-failure',
  code: 'DISCLOSURE_FAILED',
  diagnosticReference: 'diagnostic-1',
  trace: traceCorrelation,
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

const valuationDaemon =
  (
    options: {
      readonly read?: unknown;
      readonly disable?: unknown;
      readonly create?: unknown;
      readonly assignment?: unknown;
      readonly decision?: unknown;
    } = {},
  ) =>
  (operationId: string): unknown => {
    switch (operationId) {
      case 'authority.valuation-settings.read':
        return options.read ?? settingRead(true, 0);
      case 'authority.valuation-settings.disable-parity':
        return options.disable ?? { kind: 'disabled', setting: setting(false, 1) };
      case 'authority.control-change.create':
        return (
          options.create ??
          createdRequest(
            options.assignment === undefined ? assignedToSessionHuman : options.assignment,
          )
        );
      case 'authority.decision.begin':
        return decisionBegun;
      case 'authority.decision.accept':
        return options.decision ?? { kind: 'decided', outcome: 'accepted', credentialId: null };
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  };

const expectDurableIdentity = (call: InvokeCall | undefined, prefix: string) => {
  const input = call?.input as {
    readonly idempotencyKey: string;
    readonly callerRequestId: string;
  };
  expect(input.idempotencyKey).toMatch(new RegExp(`^${prefix}-[0-9a-f]{32}$`, 'u'));
  expect(input.callerRequestId).toMatch(/^cli-[0-9a-f]{32}$/u);
  expect(call?.identity).toEqual({
    idempotencyKey: input.idempotencyKey,
    callerRequestId: input.callerRequestId,
  });
};

describe('stendar valuation show', () => {
  it('reads the setting and prints it as JSON, then whether parity is on and its version', async () => {
    const result = await run(
      ['valuation', 'show'],
      valuationDaemon({ read: settingRead(false, 3) }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.connects).toBe(1);
    expect(result.operations).toEqual(['authority.valuation-settings.read']);
    expect(result.calls[0]?.input).toEqual({});
    expect(JSON.parse(result.stdout)).toEqual(settingRead(false, 3));
    expect(result.stderr).toBe(
      'USDC parity valuation for coinbase-advanced-trade: off\nVersion: 3\n',
    );
  });

  it('exits 0 or 2 for each read kind as authority.valuation-settings.read declares it', async () => {
    const answers: Readonly<Record<string, unknown>> = { setting: settingRead(true, 4) };
    const table = valuationSettingsReadContract.resultOutcomes;
    const outcomes: Readonly<Record<string, string>> =
      table.kind === 'by-result-kind' ? table.outcomes : {};
    expect(Object.keys(outcomes).toSorted()).toEqual(Object.keys(answers).toSorted());
    for (const [kind, outcome] of Object.entries(outcomes)) {
      const result = await run(['valuation', 'show'], valuationDaemon({ read: answers[kind] }));
      expect({ kind, exitCode: result.exitCode }).toEqual({
        kind,
        exitCode: outcome === 'succeeded' ? 0 : 2,
      });
    }
  });

  it('prints the built-in enabled setting at version 0 as on', async () => {
    const result = await run(['valuation', 'show'], valuationDaemon());

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      'USDC parity valuation for coinbase-advanced-trade: on\nVersion: 0\n',
    );
  });

  it('echoes an invocation rejection with its code and field issues and exits 2', async () => {
    const rejection = rejectedAt('MISSING_SCOPE', 'scope', 'the session lacks the read scope');

    const result = await run(['valuation', 'show'], valuationDaemon({ read: rejection }));

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejection));
    expect(result.stderr).toBe(
      'Rejected MISSING_SCOPE.\n  scope: the session lacks the read scope\n',
    );
  });

  it('echoes a disclosure failure with its diagnostics command and exits 2', async () => {
    const result = await run(['valuation', 'show'], valuationDaemon({ read: disclosureFailure }));

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(disclosureFailure));
    expect(result.stderr).toBe('Disclosure failed. Run: stendar diagnostics show diagnostic-1\n');
  });

  it('echoes the read operation being unavailable and exits 2', async () => {
    const unavailable = {
      kind: 'operation-unavailable',
      operationId: 'authority.valuation-settings.read',
    };

    const result = await run(['valuation', 'show'], valuationDaemon({ read: unavailable }));

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(unavailable));
  });

  it.each([
    ['an empty record', {}],
    ['an unknown kind', { kind: 'not-a-setting' }],
    [
      'a setting for another asset',
      { kind: 'setting', setting: { ...setting(true, 0), asset: 'USDT' } },
    ],
    [
      'a setting without a version',
      { kind: 'setting', setting: { ...setting(true, 0), version: undefined } },
    ],
    [
      'a refusal with a secret-named field',
      {
        kind: 'operation-unavailable',
        operationId: 'authority.valuation-settings.read',
        apiSecret: 'x',
      },
    ],
    [
      'another operation being unavailable',
      { kind: 'operation-unavailable', operationId: 'authority.capability-controls.read' },
    ],
  ])('reports %s as a malformed response with exit 3', async (_name, read) => {
    const result = await run(['valuation', 'show'], valuationDaemon({ read }));

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
    expect(result.stderr).toBe('malformed runtime response\n');
  });
});

describe('stendar valuation parity off', () => {
  it('sends the disable with the read version under a durable identity and prints the result', async () => {
    const result = await run(
      ['valuation', 'parity', 'off'],
      valuationDaemon({
        read: settingRead(true, 4),
        disable: { kind: 'disabled', setting: setting(false, 5) },
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.operations).toEqual([
      'authority.valuation-settings.read',
      'authority.valuation-settings.disable-parity',
    ]);
    const disable = result.calls[1];
    expectDurableIdentity(disable, 'valuation-parity-off');
    expect(disable?.input).toMatchObject({ expectedVersion: 4 });
    expect(Object.keys(disable?.input as object).sort()).toEqual([
      'callerRequestId',
      'expectedVersion',
      'idempotencyKey',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'disabled', setting: setting(false, 5) });
    expect(result.stderr).toBe('USDC parity valuation is off.\n');
  });

  it('exits 0 and says so when parity was already off', async () => {
    const result = await run(
      ['valuation', 'parity', 'off'],
      valuationDaemon({
        read: settingRead(false, 2),
        disable: { kind: 'already_disabled', setting: setting(false, 2) },
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.calls[1]?.input).toMatchObject({ expectedVersion: 2 });
    expect(result.stderr).toBe('USDC parity valuation was already off.\n');
  });

  it('exits 2 and changes nothing when the setting changed after it was read', async () => {
    const conflict = { kind: 'version_conflict', setting: setting(true, 7) };

    const result = await run(
      ['valuation', 'parity', 'off'],
      valuationDaemon({ read: settingRead(true, 6), disable: conflict }),
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(conflict));
    expect(result.stderr).toBe(
      'The valuation setting changed after it was read. Nothing changed. Run the command again.\n',
    );
  });

  it('exits 0 or 2 for each disable kind as authority.valuation-settings.disable-parity declares it', async () => {
    const declared = valuationParityDisableContract.resultOutcomes;
    expect(declared.kind).toBe('by-result-kind');
    const outcomes = declared.kind === 'by-result-kind' ? Object.entries(declared.outcomes) : [];
    expect(outcomes.map(([, outcome]) => outcome).toSorted()).toEqual([
      'refused',
      'succeeded',
      'succeeded',
    ]);
    for (const [kind, outcome] of outcomes) {
      const result = await run(
        ['valuation', 'parity', 'off'],
        valuationDaemon({
          read: settingRead(true, 4),
          disable: { kind, setting: setting(true, 5) },
        }),
      );
      expect({ kind, exitCode: result.exitCode }).toEqual({
        kind,
        exitCode: outcome === 'succeeded' ? 0 : 2,
      });
    }
  });

  it('echoes a rejected disable with exit 2', async () => {
    const rejection = rejectedAt('INPUT_INVALID', 'expectedVersion', 'must be a version');

    const result = await run(
      ['valuation', 'parity', 'off'],
      valuationDaemon({ disable: rejection }),
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejection));
    expect(result.stderr).toBe('Rejected INPUT_INVALID.\n  expectedVersion: must be a version\n');
  });

  it('echoes a disclosure failure from the disable with its diagnostics command and exits 2', async () => {
    const result = await run(
      ['valuation', 'parity', 'off'],
      valuationDaemon({ disable: disclosureFailure }),
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(disclosureFailure));
    expect(result.stderr).toBe('Disclosure failed. Run: stendar diagnostics show diagnostic-1\n');
  });

  it('echoes the disable operation being unavailable and exits 2', async () => {
    const unavailable = {
      kind: 'operation-unavailable',
      operationId: 'authority.valuation-settings.disable-parity',
    };

    const result = await run(
      ['valuation', 'parity', 'off'],
      valuationDaemon({ disable: unavailable }),
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(unavailable));
    expect(result.stderr).toBe('');
  });

  it.each([
    ['an unknown result kind', { kind: 'enabled', setting: setting(true, 1) }],
    ['a result without the setting', { kind: 'disabled' }],
  ])('reports %s from the disable as a malformed response with exit 3', async (_name, disable) => {
    const result = await run(['valuation', 'parity', 'off'], valuationDaemon({ disable }));

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
    expect(result.stderr).toBe('malformed runtime response\n');
  });

  it('sends no disable when the read is refused', async () => {
    const result = await run(
      ['valuation', 'parity', 'off'],
      valuationDaemon({ read: disclosureFailure }),
    );

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual(['authority.valuation-settings.read']);
  });
});

describe('stendar valuation parity request-on', () => {
  it('prints the parity warning, then creates and accepts the change at the read version on one session', async () => {
    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: settingRead(false, 5) }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.connects).toBe(1);
    expect(result.operations).toEqual([
      'authority.valuation-settings.read',
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    const [, create, begin, accept] = result.calls;
    expect(create?.input).toHaveProperty('proposal', {
      kind: 'change_valuation_settings',
      setting: { asset: 'USDC', connectorId: 'coinbase-advanced-trade', enabled: true },
      expectedVersion: 5,
    });
    expectDurableIdentity(create, 'valuation-parity-on');
    expect(begin?.input).toMatchObject({ requestId, sessionId: 'session-1' });
    expect(accept?.input).toMatchObject({ requestId, sessionId: 'session-1' });
    expect(create?.stderrBefore).toBe(`${parityWarningText}\n`);
    expect(result.stderr).toBe(`${parityWarningText}\n`);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'valuation-parity-on', requestId });
  });

  it('creates nothing and exits 0 when parity is already on', async () => {
    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: settingRead(true, 2) }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.operations).toEqual(['authority.valuation-settings.read']);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'valuation-parity-already-on',
      setting: setting(true, 2),
    });
    expect(result.stderr).toBe('USDC parity valuation is already on. Nothing changed.\n');
  });

  it('reports pending with the route command and begins no decision when the request is unassigned', async () => {
    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: settingRead(false, 1), assignment: null }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.operations).toEqual([
      'authority.valuation-settings.read',
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'valuation-parity-pending', requestId });
    expect(result.stderr).toBe(
      `${parityWarningText}\nUSDC parity valuation is pending. Configure a route with: stendar routes set global --primary self\n`,
    );
  });

  it('reports pending for the assigned human and begins no decision when another human holds the request', async () => {
    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({
        read: settingRead(false, 1),
        assignment: { version: 1, assignedHumanId: 'human-2', humanAuthorityEpoch: 2 },
      }),
    );

    expect(result.exitCode).toBe(0);
    expect(result.operations).toEqual([
      'authority.valuation-settings.read',
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({ kind: 'valuation-parity-pending', requestId });
    expect(result.stderr).toBe(
      `${parityWarningText}\nUSDC parity valuation is pending for the assigned human.\n`,
    );
  });

  it('exits 2 with the rejection and begins no decision when the create is rejected', async () => {
    const rejection = rejectedAt('VERSION_STALE', 'proposal.expectedVersion', 'version moved');

    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: settingRead(false, 1), create: rejection }),
    );

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual([
      'authority.valuation-settings.read',
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(rejection));
  });

  it.each([
    ['a create that is not a record', 'accepted'],
    ['an accepted create without a request', { kind: 'accepted' }],
    [
      'an accepted create with a malformed assignment',
      { kind: 'accepted', request: { id: requestId, assignment: { version: 1 } } },
    ],
  ])('reports %s as a malformed response with exit 3', async (_name, create) => {
    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: settingRead(false, 1), create }),
    );

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
    expect(result.stderr).toBe(`${parityWarningText}\nmalformed runtime response\n`);
  });

  it('reports a malformed acceptance with exit 3', async () => {
    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: settingRead(false, 1), decision: 'decided' }),
    );

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
  });

  it('exits 2 with the stale action when the setting moved before the acceptance', async () => {
    const stale = { kind: 'action_stale', request: { id: requestId, state: 'pending' } };

    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: settingRead(false, 1), decision: stale }),
    );

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual([
      'authority.valuation-settings.read',
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(stale));
  });

  it('exits 2 with the refusal when the acceptance is refused', async () => {
    const refusal = { kind: 'clock_uncertain' };

    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: settingRead(false, 1), decision: refusal }),
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(refusal));
  });

  it('prints no warning and creates nothing when the read is refused', async () => {
    const unavailable = {
      kind: 'operation-unavailable',
      operationId: 'authority.valuation-settings.read',
    };

    const result = await run(
      ['valuation', 'parity', 'request-on'],
      valuationDaemon({ read: unavailable }),
    );

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual(['authority.valuation-settings.read']);
    expect(result.stderr).toBe('');
  });
});

describe('stendar valuation login passphrase', () => {
  it.each([
    ['show', ['valuation', 'show']],
    ['parity off', ['valuation', 'parity', 'off']],
    ['parity request-on', ['valuation', 'parity', 'request-on']],
  ])('passes --secret-fd through for %s', async (_name, argv) => {
    const result = await run([...argv, '--secret-fd', '9'], valuationDaemon());

    expect(result.secretFd).toBe(9);
  });
});

type DecideStderr = 'terminal' | 'pipe' | 'dev-null' | 'not-terminal';

const openPipe = async () => {
  const reader = spawn('cat', [], { stdio: ['pipe', 'pipe', 'ignore'] });
  let received = '';
  reader.stdout.on('data', (chunk) => {
    received += String(chunk);
  });
  const closed = once(reader, 'close');
  return {
    stream: reader.stdin,
    shownSoFar: () => undefined,
    received: async () => {
      reader.stdin.end();
      await closed;
      return received;
    },
  };
};

const openDevNull = async () => {
  const stream = createWriteStream('/dev/null');
  await once(stream, 'open');
  return {
    stream,
    shownSoFar: () => undefined,
    received: async () => {
      stream.end();
      await once(stream, 'close');
      return '';
    },
  };
};

const stderrFor = async (kind: DecideStderr, observe: (written: string) => void) => {
  if (kind === 'pipe') return openPipe();
  if (kind === 'dev-null') return openDevNull();
  const captured = capture(observe);
  if (kind === 'terminal') Object.assign(captured.stream, { isTTY: true });
  return {
    stream: captured.stream,
    shownSoFar: () => captured.value(),
    received: async () => captured.value(),
  };
};

class RawCapableTerminal extends PassThrough {
  isRaw = false;

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    return this;
  }
}

const acceptancePrompt = 'Accept this request? Type yes to continue: ';

type DecideStdin =
  | {
      readonly kind: 'terminal';
      readonly typedAhead?: string;
      readonly afterPrompt:
        | { readonly kind: 'typed'; readonly text: string }
        | { readonly kind: 'ended' };
    }
  | { readonly kind: 'piped'; readonly text: string };

const typedYes: DecideStdin = { kind: 'terminal', afterPrompt: { kind: 'typed', text: 'yes\n' } };

const pipedYes: DecideStdin = { kind: 'piped', text: 'yes\n' };

interface DecideTerminal {
  readonly stderr?: DecideStderr;
  readonly stdin?: DecideStdin;
  readonly refreshedRequestId?: string;
}

const decideValuation = async (
  outcome: 'accepted' | 'rejected',
  enabled: unknown,
  terminal: DecideTerminal = {},
) => {
  const stdout = capture();
  const source = terminal.stdin ?? typedYes;
  const stdinIsTTY = source.kind === 'terminal';
  const stdin = new RawCapableTerminal();
  if (source.kind === 'piped') stdin.write(source.text);
  else if (source.typedAhead !== undefined) stdin.write(source.typedAhead);
  const calls: { readonly operationId: string; readonly stderrBefore: string | undefined }[] = [];
  let callsAtPrompt: readonly string[] | undefined;
  const stderr = await stderrFor(terminal.stderr ?? 'terminal', (written) => {
    if (source.kind !== 'terminal') return;
    if (callsAtPrompt !== undefined || !written.endsWith(acceptancePrompt)) return;
    callsAtPrompt = calls.map((call) => call.operationId);
    const answer = source.afterPrompt;
    onceTheCommandReads(stdin, () => {
      if (answer.kind === 'ended') stdin.end();
      else stdin.write(answer.text);
    });
  });
  let reads = 0;
  const invoke = async (operationId: string) => {
    calls.push({ operationId, stderrBefore: stderr.shownSoFar() });
    switch (operationId) {
      case 'authority.control-change.read':
        reads += 1;
        return {
          kind: 'visible',
          request: {
            ...createdRequest(assignedToSessionHuman).request,
            ...(reads > 1 && terminal.refreshedRequestId !== undefined
              ? { id: terminal.refreshedRequestId }
              : {}),
            proposal: {
              kind: 'change_valuation_settings',
              setting: { asset: 'USDC', connectorId: 'coinbase-advanced-trade', enabled },
              expectedVersion: 0,
            },
          },
          prompt: null,
          sameTerms: null,
        };
      case 'authority.decision.begin':
        return decisionBegun;
      case 'authority.decision.accept':
      case 'authority.decision.decline':
        return { kind: 'decided', outcome, credentialId: null };
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  };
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
      stderr: stderr.stream,
      connect: () => connection(invoke),
      writeDescriptor: () => undefined,
      input: {
        stdin,
        stdinIsTTY,
        readFileDescriptor: () => Buffer.alloc(0),
        env: {},
        markerGate: markerGate(),
      },
    },
  );
  return {
    exitCode,
    stdout: stdout.value(),
    stderr: await stderr.received(),
    callsAtPrompt,
    calls,
    operations: calls.map((call) => call.operationId),
  };
};

const valuationTerms = [
  'Proposed valuation setting',
  'Asset: USDC',
  'Connector: coinbase-advanced-trade',
  'Parity valuation: on',
  'Every plan on this connector then values USDC at one US dollar, until you turn it off with: stendar valuation parity off',
  '',
].join('\n');

const termsAndPrompt = `${valuationTerms}\n${requestedByAgentRow}\n\n${acceptancePrompt}`;

const notAtTerminal =
  'The request was not accepted. A person must accept it at a terminal. Run the command at a terminal and type yes.\n';

const notTypedYes = (shown: string): string =>
  `${termsAndPrompt}${shown}\nThe request was not accepted. Run the command again and type yes to continue.\n`;

const readsOnly = ['authority.control-change.read', 'authority.control-change.read'];

const notOnTerminal =
  'The request was not accepted. The terms are shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.\n';

const declinedLine = failureEnvelope({ kind: 'requests-decide-declined', requestId });

describe('stendar requests decide of a valuation settings change', () => {
  it('--accept of a request that turns USDC parity on shows the asset, connector and setting and says it is connector-wide, then asks for yes before any decision call', async () => {
    const result = await decideValuation('accepted', true);

    expect(result.exitCode).toBe(0);
    expect(result.callsAtPrompt).toEqual(readsOnly);
    expect(result.operations).toEqual([
      ...readsOnly,
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    const begin = result.calls.find((call) => call.operationId === 'authority.decision.begin');
    expect(begin?.stderrBefore).toBe(`${termsAndPrompt}yes\n`);
    expect(result.stderr).toBe(`${termsAndPrompt}yes\n`);
  });

  it('--accept makes no decision call when the request whose terms it showed is not the request named on the command line', async () => {
    const result = await decideValuation('accepted', true, {
      refreshedRequestId: `ccr_${'b'.repeat(32)}`,
    });

    expect(result.exitCode).toBe(3);
    expect(result.operations).toEqual(readsOnly);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
  });

  it('--accept with stdin not a terminal but stderr on one declines with exit 2, shows no terms and makes no decision call, even with yes piped in', async () => {
    const result = await decideValuation('accepted', true, { stdin: pipedYes });

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual(readsOnly);
    expect(JSON.parse(result.stdout)).toEqual(declinedLine);
    expect(result.stderr).toBe(notAtTerminal);
  });

  it.each([
    ['no', 'no\n', 'no'],
    ['an empty line', '\n', ''],
    ['YES', 'YES\n', 'YES'],
  ])(
    '--accept declines with exit 2 and makes no decision call when %s is typed at the prompt',
    async (_name, typed, shown) => {
      const result = await decideValuation('accepted', true, {
        stdin: { kind: 'terminal', afterPrompt: { kind: 'typed', text: typed } },
      });

      expect(result.exitCode).toBe(2);
      expect(result.operations).toEqual(readsOnly);
      expect(JSON.parse(result.stdout)).toEqual(declinedLine);
      expect(result.stderr).toBe(notTypedYes(shown));
    },
  );

  it('--accept declines with exit 2 and makes no decision call when the terminal input ends before an answer', async () => {
    const result = await decideValuation('accepted', true, {
      stdin: { kind: 'terminal', afterPrompt: { kind: 'ended' } },
    });

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual(readsOnly);
    expect(JSON.parse(result.stdout)).toEqual(declinedLine);
  });

  it('--accept declines with exit 2, makes no decision call and says why when yes with more after it is typed at the prompt', async () => {
    const result = await decideValuation('accepted', true, {
      stdin: { kind: 'terminal', afterPrompt: { kind: 'typed', text: 'yes please\n' } },
    });

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual(readsOnly);
    expect(JSON.parse(result.stdout)).toEqual(declinedLine);
    expect(result.stderr).toBe(
      `${termsAndPrompt}yes\nThe request was not accepted. ${unshownAnswerText}\n`,
    );
  });

  it('--accept does not count a yes typed before the terms were shown', async () => {
    const result = await decideValuation('accepted', true, {
      stdin: {
        kind: 'terminal',
        typedAhead: 'yes\n',
        afterPrompt: { kind: 'typed', text: 'no\n' },
      },
    });

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual(readsOnly);
    expect(result.stderr).toBe(`\r\u001b[K${notTypedYes('no')}`);
  });

  it('--accept with stderr sent to a pipe declines with exit 2, shows no terms and makes no decision call', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform !== 'win32',
      reason: 'the pipe comes from the POSIX cat command',
    });

    const result = await decideValuation('accepted', true, { stderr: 'pipe' });

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(declinedLine);
    expect(result.stderr).toBe(notOnTerminal);
  });

  it('--accept with stderr sent to /dev/null declines with exit 2 and makes no decision call', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform !== 'win32',
      reason: 'the null device is the POSIX /dev/null',
    });

    const result = await decideValuation('accepted', true, { stderr: 'dev-null' });

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(declinedLine);
  });

  it('--accept with stderr on a stream that is not a terminal declines with exit 2, shows no terms and makes no decision call', async () => {
    const result = await decideValuation('accepted', true, { stderr: 'not-terminal' });

    expect(result.exitCode).toBe(2);
    expect(result.operations).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(declinedLine);
    expect(result.stderr).toBe(notOnTerminal);
  });

  it('--accept declines with stderr on a stream that is not a terminal when stdin is not a terminal either', async () => {
    const result = await decideValuation('accepted', true, {
      stderr: 'not-terminal',
      stdin: pipedYes,
    });

    expect(result.exitCode).toBe(2);
    expect(result.operations).not.toContain('authority.decision.begin');
    expect(result.stderr).toBe(notOnTerminal);
  });

  it('--reject prints no valuation terms', async () => {
    const result = await decideValuation('rejected', true);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
  });

  it('--reject still decides when stdin is not a terminal', async () => {
    const result = await decideValuation('rejected', true, { stdin: pipedYes });

    expect(result.exitCode).toBe(0);
    expect(result.operations).toContain('authority.decision.decline');
    expect(result.stderr).toBe('');
  });

  it('--reject still decides when stderr is not a terminal', async () => {
    const result = await decideValuation('rejected', true, { stderr: 'not-terminal' });

    expect(result.exitCode).toBe(0);
    expect(result.operations).toContain('authority.decision.decline');
    expect(result.stderr).toBe('');
  });

  it('--accept of a valuation proposal that breaks the contract reports a malformed response and makes no decision call', async () => {
    const result = await decideValuation('accepted', 'yes');

    expect(result.exitCode).toBe(3);
    expect(result.operations).not.toContain('authority.decision.begin');
    expect(result.stderr).not.toContain('Proposed valuation setting');
  });

  it('--accept of a valuation proposal that breaks the contract reports it as malformed even when stdin is not a terminal', async () => {
    const result = await decideValuation('accepted', 'yes', { stdin: pipedYes });

    expect(result.exitCode).toBe(3);
    expect(result.operations).not.toContain('authority.decision.begin');
  });

  it('--accept of a valuation proposal that breaks the contract reports it as malformed even when stderr is not a terminal', async () => {
    const result = await decideValuation('accepted', 'yes', { stderr: 'not-terminal' });

    expect(result.exitCode).toBe(3);
    expect(result.operations).not.toContain('authority.decision.begin');
  });
});

const stateChangingValuationCommands = [
  {
    command: 'valuation parity off',
    argv: ['valuation', 'parity', 'off'],
    write: 'authority.valuation-settings.disable-parity',
    next: checkWith('stendar valuation show'),
    answers: { 'authority.valuation-settings.read': settingRead(true, 4) },
  },
  {
    command: 'valuation parity request-on',
    argv: ['valuation', 'parity', 'request-on'],
    write: 'authority.control-change.create',
    next: lostRequest(),
    answers: { 'authority.valuation-settings.read': settingRead(false, 5) },
  },
  {
    command: 'valuation parity request-on, at its accept step',
    argv: ['valuation', 'parity', 'request-on'],
    write: 'authority.decision.accept',
    next: decideCreatedRequest(createdRequestId),
    answers: {
      'authority.valuation-settings.read': settingRead(false, 5),
      ...createdRequestAnswers,
    },
  },
];

outcomeUnknownCases(
  stateChangingValuationCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, (operationId, input, identity) =>
      daemon.invoke(operationId, input, identity),
    );
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);
