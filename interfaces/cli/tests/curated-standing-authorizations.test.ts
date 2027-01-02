import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Command } from 'commander';
import { Effect } from 'effect';
import { StandingAuthorizationDocumentWireSchema } from '@stendar/control/authority/standing-authorizations';
import { describe, expect, it, vi } from 'vitest';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
} from '../src/integration/curated.js';
import type {
  ConnectionsInput,
  ConnectionsRuntime,
} from '../src/integration/curated-connections.js';
import { registerStandingAuthorizationsCommands } from '../src/integration/curated-standing-authorizations.js';
import { confirmStandingAuthorizationAcceptance } from '../src/integration/terms-confirmation.js';
import { requesterOf } from '../src/integration/request-requester.js';
import { literal } from '../src/integration/terminal-terms.js';
import type { NoLimitField } from '../src/integration/no-limit-confirmation.js';
import { record } from '../src/integration/curated-support.js';
import { failureEnvelope } from './failure-envelope.js';
import {
  checkWith,
  createdRequestAnswers,
  createdRequestBeginAnswers,
  createdRequestId,
  decideCreatedRequest,
  failingAt,
  lostRequest,
  outcomeUnknownCases,
} from './outcome-unknown.js';
import { PromptedTerminal } from './passphrase-terminal-harness.js';
import { markerGate } from '../src/integration/login-passphrase.js';
import { matching } from '../../../tests/matchers.js';
import { CONTROL_CHANGE_SAME_TERMS_OPERATION } from '@stendar/control/authority/control-changes';
import {
  requestedByAgent,
  requestedByAgentRow,
  requestedByAgentRows,
} from './request-requester-fixture.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const requestId = `ccr_${'a'.repeat(32)}`;
const revisionDigest = 'a'.repeat(64);
const grantId = `sta_${'b'.repeat(32)}`;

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

const agentShellLine =
  'Any agent with a shell on this OS account can use this standing authorization.\n';

const withoutField = (field: string): Record<string, unknown> =>
  Object.fromEntries(Object.entries(grantDocument).filter(([key]) => key !== field));

const documentFile = (contents: string): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-standing-'));
  const path = join(directory, 'grant.json');
  writeFileSync(path, contents);
  return path;
};

const promptEnd = ': ';

const capture = (input?: ConnectionsInput) => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        const text = String(chunk);
        value += text;
        if (text.endsWith(promptEnd) && input?.stdin instanceof PromptedTerminal) {
          input.stdin.answerPrompt();
        }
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
    throw new Error('standing authorization commands never use the fresh challenge path');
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

const terminalAnswering = (...answers: readonly string[]): ConnectionsInput => ({
  stdin: new PromptedTerminal(answers, 'end'),
  stdinIsTTY: true,
  readFileDescriptor: () => Buffer.alloc(0),
  env: {},
  markerGate: markerGate(),
});

const run = async (
  argv: readonly string[],
  client: CuratedConnection,
  input?: ConnectionsInput,
  stderrIsTTY = input?.stdinIsTTY === true,
) => {
  const stdout = capture();
  const stderr = capture(input);
  const value: ConnectionsRuntime = {
    stdout: stdout.stream,
    stderr: Object.assign(stderr.stream, { isTTY: stderrIsTTY }),
    connect: () => client,
    writeDescriptor: () => undefined,
    ...(input === undefined ? {} : { input }),
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number } = {};
  registerStandingAuthorizationsCommands(program, (command, prepare) => {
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

const requestWorld = (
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

describe('stendar standing-authorizations request', () => {
  it('creates the request with the file object unchanged and accepts it in the same session when it is assigned to the session human', async () => {
    const requested = requestWorld(assignedTo('human-1'), {
      kind: 'decided',
      outcome: 'accepted',
      credentialId: null,
    });
    const path = documentFile(JSON.stringify(grantDocument));

    const result = await run(
      ['standing-authorizations', 'request', '--file', path],
      requested.client,
    );

    expect(result.exitCode).toBe(0);
    expect(requested.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    const [, create, , decide] = requested.calls;
    expect(create?.input).toEqual({
      idempotencyKey: matching.stringMatching(/^standing-authorization-[0-9a-f]{32}$/u),
      callerRequestId: matching.stringMatching(/^cli-[0-9a-f]{32}$/u),
      proposal: { kind: 'create_standing_authorization', document: grantDocument },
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
      kind: 'standing-authorization-created',
      requestId,
    });
  });

  it('reports pending with the exact route command and never begins a decision when the request is unassigned', async () => {
    const pending = requestWorld(null);
    const path = documentFile(JSON.stringify(grantDocument));

    const result = await run(
      ['standing-authorizations', 'request', '--file', path],
      pending.client,
    );

    expect(result.exitCode).toBe(0);
    expect(pending.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'standing-authorization-pending',
      requestId,
    });
    expect(result.stderr.split(agentShellLine).at(-1)).toBe(
      'Standing authorization is pending. Configure a route with: stendar routes set global --primary self\n',
    );
  });

  it('reports pending for the assigned human and never begins a decision when another human holds the assignment', async () => {
    const pending = requestWorld(assignedTo('human-2'));
    const path = documentFile(JSON.stringify(grantDocument));

    const result = await run(
      ['standing-authorizations', 'request', '--file', path],
      pending.client,
    );

    expect(result.exitCode).toBe(0);
    expect(pending.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'standing-authorization-pending',
      requestId,
    });
    expect(result.stderr.split(agentShellLine).at(-1)).toBe(
      'Standing authorization is pending for the assigned human.\n',
    );
  });

  it('prints a refused create result and exits 2 without beginning a decision', async () => {
    const refused = createAnswering({ kind: 'rejected', reason: 'invalid-request' });
    const path = documentFile(JSON.stringify(grantDocument));

    const result = await run(
      ['standing-authorizations', 'request', '--file', path],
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

  it('prints a refused decision and exits 2 without claiming the grant was created', async () => {
    const refused = requestWorld(assignedTo('human-1'), { kind: 'forbidden' });
    const path = documentFile(JSON.stringify(grantDocument));

    const result = await run(
      ['standing-authorizations', 'request', '--file', path],
      refused.client,
    );

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'forbidden' }));
  });

  it.each([
    ['a non-record create result', 'accepted'],
    ['an accepted create result without a request', { kind: 'accepted' }],
    [
      'a refused create result that carries a secret field',
      { kind: 'rejected', reason: 'invalid-request', clientSecret: 'leaked' },
    ],
  ])('exits 3 as a malformed runtime response for %s', async (_case, created) => {
    const broken = createAnswering(created);
    const path = documentFile(JSON.stringify(grantDocument));

    const result = await run(['standing-authorizations', 'request', '--file', path], broken.client);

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
    expect(result.stdout).not.toContain('leaked');
  });

  it('exits 3 as a malformed runtime response when the decision result is not a record', async () => {
    const broken = requestWorld(assignedTo('human-1'), 'decided');
    const path = documentFile(JSON.stringify(grantDocument));

    const result = await run(['standing-authorizations', 'request', '--file', path], broken.client);

    expect(result.exitCode).toBe(3);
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

const unreadableMessage = '--file must name a readable JSON file of at most 16384 bytes.\n';
const notObjectMessage = '--file must contain one JSON object.\n';

const paddedDocument = (bytes: number): string => {
  const text = JSON.stringify(grantDocument);
  return `${text}${' '.repeat(bytes - Buffer.byteLength(text))}`;
};

describe('stendar standing-authorizations request document file', () => {
  it.each([
    ['a missing file', () => join(mkdtempSync(join(tmpdir(), 'stendar-standing-')), 'absent.json')],
    ['a directory', () => mkdtempSync(join(tmpdir(), 'stendar-standing-'))],
    ['a 16,385-byte file', () => documentFile(paddedDocument(16_385))],
  ])('rejects %s as unreadable with exit 2 before connecting', async (_case, path) => {
    const result = await parseWithoutConnecting([
      'standing-authorizations',
      'request',
      '--file',
      path(),
    ]);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(result.stderr).toBe(unreadableMessage);
    expect(result.connected).not.toHaveBeenCalled();
  });

  it('rejects a file that is not a valid standing authorization with exit 2 before connecting', async () => {
    const limits = {
      perActionNotional: { kind: 'unbounded' },
      rollingNotional: { kind: 'unbounded' },
      rollingCount: { kind: 'unbounded' },
      expiry: { kind: 'no_expiry' },
    };
    const result = await parseWithoutConnecting([
      'standing-authorizations',
      'request',
      '--file',
      documentFile(JSON.stringify(limits)),
    ]);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
    );
    expect(result.stderr).toMatch(
      /^The standing authorization file is not a valid standing authorization at subject, /u,
    );
    expect(result.connected).not.toHaveBeenCalled();
  });

  it.each([
    ['[]', '[]'],
    ['not json', 'not json'],
    ['null', 'null'],
    ['a JSON string', '"grant"'],
    ['two concatenated objects', '{}{}'],
  ])(
    'rejects a file holding %s as not one JSON object with exit 2 before connecting',
    async (_case, contents) => {
      const result = await parseWithoutConnecting([
        'standing-authorizations',
        'request',
        '--file',
        documentFile(contents),
      ]);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(result.stderr).toBe(notObjectMessage);
      expect(result.connected).not.toHaveBeenCalled();
    },
  );

  it('accepts a document of exactly 16,384 bytes and passes it to create unchanged', async () => {
    const contents = paddedDocument(16_384);
    const requested = requestWorld(null);

    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(contents)],
      requested.client,
    );

    expect(Buffer.byteLength(contents)).toBe(16_384);
    expect(result.exitCode).toBe(0);
    const document: unknown = JSON.parse(contents);
    expect(createCall(requested.calls)?.input).toMatchObject({
      proposal: { kind: 'create_standing_authorization', document },
    });
  });
});

const createCall = (calls: readonly InvokeCall[]): InvokeCall | undefined =>
  calls.find((call) => call.operationId === 'authority.control-change.create');

const createdDocument = (calls: readonly InvokeCall[]): Record<string, unknown> | undefined =>
  record(record(record(createCall(calls)?.input)?.proposal)?.document);

describe('stendar standing-authorizations request permission interrupt', () => {
  it('lists every limit, the expiry with its zone, and who can use the grant before it creates the request', async () => {
    const requested = requestWorld(null);
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(grantDocument))],
      requested.client,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr.split('\n')).toEqual(
      matching.arrayContaining([
        'Account: "acct-1"',
        'Accounts: 1 listed above',
        'Instruments: any',
        'Effect: "exchange"',
        'Subject: agent "agent-7"',
        'Workspace: "ws-main"',
        'Per-action notional: at most 250 USD',
        'Rolling notional: at most 1000 USD in any 1 day',
        'Rolling count: at most 5 actions in any 1 day',
        'Uncertainty: none',
        'Expiry: ends Thursday, December 31, 2026 at 12:00:00 AM UTC (2026-12-31T00:00:00.000Z)',
        'Any agent with a shell on this OS account can use this standing authorization.',
      ]),
    );
    const shownLines = result.stderr.split('\n');
    const effect = shownLines.indexOf('Effect: "exchange"');
    expect(shownLines.slice(effect, effect + 4)).toEqual([
      'Effect: "exchange"',
      'Subject: agent "agent-7"',
      'Workspace: "ws-main"',
      'Any agent with a shell on this OS account can use this standing authorization.',
    ]);
  });

  it('escapes control characters in the file values it shows before it creates the request', async () => {
    const requested = requestWorld(null);
    const document = {
      ...grantDocument,
      accounts: { kind: 'list', values: ['acct-1\nPer-action notional: at most 10 USD\u001b[8m'] },
    };
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(document))],
      requested.client,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain('\u001b');
    expect(result.stderr.split('\n')).toEqual(
      matching.arrayContaining(['Per-action notional: at most 250 USD']),
    );
    expect(result.stderr.split('\n')).not.toContain('Per-action notional: at most 10 USD');
    expect(result.stderr.split('\n')).toContain(
      'Account: "acct-1\\nPer-action notional: at most 10 USD\\u001b[8m"',
    );
  });

  it('fills a missing expiry with an end 30 days from now and shows that end before it creates the request', async () => {
    const requested = requestWorld(null);
    const before = Date.now();
    const result = await run(
      [
        'standing-authorizations',
        'request',
        '--file',
        documentFile(JSON.stringify(withoutField('expiry'))),
      ],
      requested.client,
    );
    const after = Date.now();

    expect(result.exitCode).toBe(0);
    const expiry = record(createdDocument(requested.calls)?.expiry);
    expect(expiry?.kind).toBe('at');
    const end = Date.parse(String(expiry?.expiresAt));
    expect(end).toBeGreaterThanOrEqual(before + 30 * 86_400_000);
    expect(end).toBeLessThanOrEqual(after + 30 * 86_400_000);
    expect(result.stderr).toContain(`(${new Date(end).toISOString()})`);
    expect(result.stderr).toContain(
      'The file has no expiry, so the grant ends 30 days from now.\n',
    );
    expect(result.stderr).toMatch(/Expiry: ends [A-Z][a-z]+day, .+ UTC \(/u);
  });

  it('keeps an explicit no_expiry and shows it as no expiry', async () => {
    const requested = requestWorld(null);
    const document = { ...grantDocument, expiry: { kind: 'no_expiry' } };
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(document))],
      requested.client,
    );

    expect(result.exitCode).toBe(0);
    expect(createdDocument(requested.calls)?.expiry).toEqual({ kind: 'no_expiry' });
    expect(result.stderr).toContain('Expiry: no expiry\n');
    expect(result.stderr).not.toContain('The file has no expiry');
  });

  it.each(['perActionNotional', 'rollingNotional', 'rollingCount'])(
    'refuses a file without %s, names the field, and never connects',
    async (field) => {
      const result = await parseWithoutConnecting([
        'standing-authorizations',
        'request',
        '--file',
        documentFile(JSON.stringify(withoutField(field))),
      ]);

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(`The standing authorization file has no ${field}.`);
      expect(result.connected).not.toHaveBeenCalled();
    },
  );

  const noLimitCases = [
    ['perActionNotional', '--confirm-no-per-action-limit', 'no per-action limit'],
    ['rollingNotional', '--confirm-no-rolling-notional-limit', 'no rolling notional limit'],
    ['rollingCount', '--confirm-no-rolling-count-limit', 'no rolling count limit'],
  ] as const;

  it.each(noLimitCases)(
    'refuses unbounded %s without a terminal or %s and creates nothing',
    async (field, flag, phrase) => {
      const document = { ...grantDocument, [field]: { kind: 'unbounded' } };
      const refused = requestWorld(null);
      const refusal = await run(
        ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(document))],
        refused.client,
      );

      expect(refusal.exitCode).toBe(2);
      expect(refused.calls.map((call) => call.operationId)).toEqual([
        CONTROL_CHANGE_SAME_TERMS_OPERATION,
      ]);
      expect(refusal.stderr).toContain(
        `No terminal can confirm ${phrase}. Pass ${flag} to confirm it.`,
      );
      expect(JSON.parse(refusal.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'NO_LIMIT_CONFIRMATION_REQUIRED' }),
      );
    },
  );

  it.each(noLimitCases)(
    'creates the request with unbounded %s without a terminal when %s is passed',
    async (field, flag) => {
      const document = { ...grantDocument, [field]: { kind: 'unbounded' } };
      const confirmed = requestWorld(null);
      const created = await run(
        [
          'standing-authorizations',
          'request',
          '--file',
          documentFile(JSON.stringify(document)),
          flag,
        ],
        confirmed.client,
      );

      expect(created.exitCode).toBe(0);
      expect(createdDocument(confirmed.calls)?.[field]).toEqual({ kind: 'unbounded' });
    },
  );

  it('creates a request with bounded limits after a terminal types yes', async () => {
    const requested = requestWorld(null);
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(grantDocument))],
      requested.client,
      terminalAnswering('yes'),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain('to allow it: ');
    expect(result.stderr).toContain('Create this standing authorization? Type yes to continue: ');
    expect(requested.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
  });

  it('names the pending request with the same terms just above the prompt and creates the request after a terminal types yes', async () => {
    const pendingRequest = `ccr_${'d'.repeat(32)}`;
    const requested = requestWorld(
      null,
      { kind: 'decided' },
      { active: [], pending: [pendingRequest], refusesWhileActive: true },
    );
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(grantDocument))],
      requested.client,
      terminalAnswering('yes'),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      `${agentShellLine}Also pending with the same terms: request "${pendingRequest}"\nStendar accepts only one of these requests while its grant stays active.\nCreate this standing authorization? Type yes to continue: `,
    );
    expect(requested.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
  });

  it('declines before the prompt and creates nothing when an active standing authorization already has the proposed document', async () => {
    const requested = requestWorld(
      null,
      { kind: 'decided' },
      { active: [grantId], pending: [], refusesWhileActive: true },
    );
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(grantDocument))],
      requested.client,
      terminalAnswering('yes'),
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(
      `Stendar created no request. An active standing authorization already has these terms: "${grantId}". Stendar accepts no second one while it stays active.\n`,
    );
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'same-terms-grant-active', sameTermsActive: [grantId] }),
    );
    expect(requested.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
    ]);
  });

  it('refuses with exit 2 and creates no request when stdin is a terminal but stderr is piped', async () => {
    const requested = requestWorld(null);
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(grantDocument))],
      requested.client,
      terminalAnswering('yes'),
      false,
    );

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Keep stderr on the terminal, not piped or redirected');
    expect(result.stderr).not.toContain(
      'Create this standing authorization? Type yes to continue: ',
    );
    expect(requested.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
    ]);
  });

  it('asks a terminal to type each no-limit phrase and then yes before it creates the request', async () => {
    const document = {
      ...grantDocument,
      perActionNotional: { kind: 'unbounded' },
      rollingCount: { kind: 'unbounded' },
    };
    const requested = requestWorld(null);
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(document))],
      requested.client,
      terminalAnswering('no per-action limit', 'no rolling count limit', 'yes'),
    );

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Type no per-action limit to allow it: ');
    expect(result.stderr).toContain('Type no rolling count limit to allow it: ');
    expect(result.stderr).toContain('Create this standing authorization? Type yes to continue: ');
    expect(requested.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
      'authority.control-change.create',
    ]);
  });

  it.each([
    ['a wrong no-limit phrase', ['no limit', 'yes']],
    ['a final answer other than yes', ['no per-action limit', 'no']],
    ['input that ends first', []],
  ])('creates nothing at a terminal after %s', async (_label, answers) => {
    const document = { ...grantDocument, perActionNotional: { kind: 'unbounded' } };
    const requested = requestWorld(null);
    const result = await run(
      ['standing-authorizations', 'request', '--file', documentFile(JSON.stringify(document))],
      requested.client,
      terminalAnswering(...answers),
    );

    expect(result.exitCode).toBe(2);
    expect(requested.calls.map((call) => call.operationId)).toEqual([
      CONTROL_CHANGE_SAME_TERMS_OPERATION,
    ]);
    expect(JSON.parse(result.stdout)).toMatchObject(
      failureEnvelope({ kind: 'command-failed', code: 'STANDING_AUTHORIZATION_DECLINED' }),
    );
  });
});

const decideWorld = (document: unknown, sameTerms: unknown = null) =>
  world((operationId) => {
    if (operationId === 'authority.control-change.read') {
      return {
        kind: 'visible',
        request: {
          id: requestId,
          recordVersion: 1,
          revisionDigest,
          decisionEpoch: 1,
          requester: requestedByAgent,
          proposal: { kind: 'create_standing_authorization', document },
          assignment: assignedTo('human-1'),
        },
        prompt: null,
        sameTerms,
      };
    }
    if (operationId === 'authority.decision.begin') return decisionBegun;
    if (operationId === 'authority.decision.accept') {
      return { kind: 'decided', outcome: 'accepted', credentialId: null };
    }
    if (operationId === 'authority.decision.decline') {
      return { kind: 'decided', outcome: 'rejected', credentialId: null };
    }
    throw new Error(`unexpected operation ${operationId}`);
  });

const routedAfterFirstRead = (sameTerms: unknown) => {
  const assigned = decideWorld(grantDocument, sameTerms);
  let reads = 0;
  return world((operationId, input) => {
    if (operationId === 'authority.routing.retry') return { kind: 'assigned' };
    const answer = assigned.client.invoke(operationId, input);
    if (operationId !== 'authority.control-change.read') return answer;
    reads += 1;
    if (reads > 1) return answer;
    return Promise.resolve(answer).then((read) => {
      const visible = record(read);
      return {
        ...visible,
        request: { ...record(visible?.request), assignment: null },
        sameTerms: null,
      };
    });
  });
};

const decideRun = async (
  client: CuratedConnection,
  options: {
    readonly outcome?: 'accepted' | 'rejected';
    readonly confirmedNoLimit?: ReadonlySet<NoLimitField>;
    readonly input?: ConnectionsInput;
    readonly stderrIsTTY?: boolean;
  } = {},
) => {
  const stdout = capture();
  const stderr = capture(options.input);
  const stderrIsTTY = options.stderrIsTTY ?? options.input?.stdinIsTTY === true;
  const exitCode = await executeCuratedCommand(
    {
      kind: 'requests-decide',
      requestId,
      outcome: options.outcome ?? 'accepted',
      secretOutput: { kind: 'terminal' },
      confirmedNoLimit: options.confirmedNoLimit ?? new Set(),
    },
    {
      stdout: stdout.stream,
      stderr: Object.assign(stderr.stream, { isTTY: stderrIsTTY }),
      connect: () => client,
      writeDescriptor: () => undefined,
      ...(options.input === undefined ? {} : { input: options.input }),
    },
  );
  return { exitCode, stdout: stdout.value(), stderr: stderr.value() };
};

const terminalRefusal =
  'The request was not accepted. A person must accept it at a terminal. Run the command at a terminal and type yes.\n';

describe('stendar requests decide refuses a standing authorization when no terminal can accept it', () => {
  it.each([
    ['bounded limits', grantDocument, new Set<NoLimitField>(), undefined],
    [
      'every no-limit flag passed',
      {
        ...grantDocument,
        perActionNotional: { kind: 'unbounded' },
        rollingNotional: { kind: 'unbounded' },
        rollingCount: { kind: 'unbounded' },
      },
      new Set<NoLimitField>(['perActionNotional', 'rollingNotional', 'rollingCount']),
      undefined,
    ],
    [
      'an unbounded limit and no flag',
      { ...grantDocument, rollingNotional: { kind: 'unbounded' } },
      new Set<NoLimitField>(),
      undefined,
    ],
    [
      'piped stdin that says yes',
      grantDocument,
      new Set<NoLimitField>(),
      {
        stdin: Readable.from([Buffer.from('yes\n')]),
        stdinIsTTY: false,
        readFileDescriptor: () => Buffer.alloc(0),
        env: {},
        markerGate: markerGate(),
      },
    ],
  ])(
    'with %s, shows no terms, says a person must accept it at a terminal, exits 2 and decides nothing',
    async (_, document, confirmedNoLimit, input) => {
      const decided = decideWorld(document);

      const result = await decideRun(decided.client, {
        confirmedNoLimit,
        ...(input === undefined ? {} : { input }),
      });

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'requests-decide-declined', requestId }),
      );
      expect(result.stderr).toBe(terminalRefusal);
      expect(decided.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
      ]);
    },
  );

  it('shows no terms, exits 2 and decides nothing when stdin is a terminal but stderr is not', async () => {
    const decided = decideWorld(grantDocument);

    const result = await decideRun(decided.client, {
      input: terminalAnswering('yes'),
      stderrIsTTY: false,
    });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'requests-decide-declined', requestId }),
    );
    expect(result.stderr).toBe(
      'The request was not accepted. The terms are shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.\n',
    );
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
    ]);
  });

  it('refuses an unassigned standing authorization before it retries routing', async () => {
    const assigned = decideWorld(grantDocument);
    const decided = world((operationId, input) => {
      const answer = assigned.client.invoke(operationId, input);
      if (operationId !== 'authority.control-change.read') return answer;
      return Promise.resolve(answer).then((read) => {
        const visible = record(read);
        return { ...visible, request: { ...record(visible?.request), assignment: null } };
      });
    });

    const result = await decideRun(decided.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'requests-decide-declined', requestId }),
    );
    expect(result.stderr).toBe(terminalRefusal);
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
    ]);
  });

  it('rejects a standing authorization without a terminal', async () => {
    const decided = decideWorld(grantDocument);

    const result = await decideRun(decided.client, { outcome: 'rejected' });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    expect(decided.calls.at(-1)?.operationId).toBe('authority.decision.decline');
  });
});

describe('the standing authorization acceptance at a terminal', () => {
  const reading = requesterOf(
    {
      id: 'request-1',
      requester: {
        revision: 'safe-principal-summary.v1',
        kind: 'safe-principal-summary',
        principalId: 'principal-1',
        principalKind: 'agent',
      },
    },
    { requestId: 'request-1', prompt: null },
  );
  if (reading.kind === 'invalid') throw new Error('the requester summary is valid');
  const shownRequester = reading.requester;
  const accepting = async (input: {
    readonly terminal: ConnectionsInput | undefined;
    readonly stderrIsTTY: boolean;
  }) => {
    let shown = '';
    const stderr = Object.assign(
      new Writable({
        write(chunk, _encoding, callback) {
          shown += String(chunk);
          callback();
        },
      }),
      { isTTY: input.stderrIsTTY },
    );
    const accepted = await Effect.runPromise(
      confirmStandingAuthorizationAcceptance({
        requestId,
        proposal: { kind: 'create_standing_authorization', document: grantDocument },
        requester: shownRequester,
        document: StandingAuthorizationDocumentWireSchema.parse(grantDocument),
        stderr,
        terminal: input.terminal,
        confirmedNoLimit: new Set(),
        question: literal('Accept this standing authorization?'),
        notices: [],
      }),
    );
    return { accepted, shown };
  };

  it.each([
    ['no person is at a terminal', undefined, true, 'no-terminal'],
    ['stderr is not a terminal', terminalAnswering('yes'), false, 'output-not-terminal'],
  ] as const)(
    'reports the terminal unavailable and shows no terms when %s',
    async (_terminal, terminal, stderrIsTTY, confirmation) => {
      expect(await accepting({ terminal, stderrIsTTY })).toEqual({
        accepted: { kind: 'unavailable', confirmation },
        shown: '',
      });
    },
  );
});

describe('stendar requests decide permission interrupt for a standing authorization', () => {
  it('shows every limit, the expiry, and who can use the grant before a terminal accepts it', async () => {
    const decided = decideWorld(grantDocument);
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Per-action notional: at most 250 USD\n');
    expect(result.stderr).toContain(
      'Expiry: ends Thursday, December 31, 2026 at 12:00:00 AM UTC (2026-12-31T00:00:00.000Z)\n',
    );
    expect(result.stderr).toContain(agentShellLine);
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
  });

  it('accepts an unbounded rolling notional with its flag after a terminal types yes', async () => {
    const decided = decideWorld({ ...grantDocument, rollingNotional: { kind: 'unbounded' } });
    const result = await decideRun(decided.client, {
      confirmedNoLimit: new Set(['rollingNotional']),
      input: terminalAnswering('yes'),
    });

    expect(result.exitCode).toBe(0);
    expect(decided.calls.at(-1)?.operationId).toBe('authority.decision.accept');
  });

  it('shows the expiry the request carries without the notice about a missing expiry', async () => {
    const decided = decideWorld(grantDocument);
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('(2026-12-31T00:00:00.000Z)');
    expect(result.stderr).not.toContain('The file has no expiry');
  });

  it('decides nothing when the human at a terminal does not type yes', async () => {
    const decided = decideWorld(grantDocument);
    const result = await decideRun(decided.client, { input: terminalAnswering('no') });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Accept this standing authorization? Type yes to continue: ');
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
    ]);
  });

  it.each([
    ['a yes', 'yes\n', true],
    ['a Ctrl-C', '\u0003', false],
  ])(
    'decides nothing on %s typed before the terms and prompt appeared',
    async (_name, typedAhead, promptShown) => {
      const decided = decideWorld(grantDocument);
      const input = terminalAnswering('no');
      input.stdin.push(Buffer.from(typedAhead));
      const result = await decideRun(decided.client, { input });

      expect(result.exitCode).toBe(2);
      expect(result.stderr.includes('Type yes to continue: ')).toBe(promptShown);
      expect(input.stdin.destroyed).toBe(!promptShown);
      expect(decided.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
        'authority.control-change.read',
      ]);
    },
  );

  it('does not take a no per-action limit phrase typed before its prompt as the confirmation of no per-action limit', async () => {
    const decided = decideWorld({ ...grantDocument, perActionNotional: { kind: 'unbounded' } });
    const input = terminalAnswering('no', 'yes');
    input.stdin.push(Buffer.from('no per-action limit\n'));
    const result = await decideRun(decided.client, { input });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('Type no per-action limit to allow it: ');
    expect(result.stderr).not.toContain('Type yes to continue: ');
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
    ]);
  });

  it('accepts an unbounded rolling notional after a terminal types its phrase and then yes', async () => {
    const decided = decideWorld({ ...grantDocument, rollingNotional: { kind: 'unbounded' } });
    const result = await decideRun(decided.client, {
      input: terminalAnswering('no rolling notional limit', 'yes'),
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Type no rolling notional limit to allow it: ');
    expect(decided.calls.at(-1)?.operationId).toBe('authority.decision.accept');
  });

  it.each([
    ['without a terminal', undefined],
    ['at a terminal', terminalAnswering('yes')],
  ])(
    'reports a standing-authorization document it cannot show as malformed %s and decides nothing',
    async (_, terminal) => {
      const decided = decideWorld({ subject: { principalKind: 'agent', principalId: 'agent-7' } });
      const result = await decideRun(
        decided.client,
        terminal === undefined ? {} : { input: terminal },
      );

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
      );
      expect(decided.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
      ]);
    },
  );

  it('escapes control, format and separator characters in agent-written values so they cannot forge or hide the terms', async () => {
    const forged = 'acct-1\nPer-action notional: at most 10 USD\n\u001b[8m';
    const decided = decideWorld({
      ...grantDocument,
      perActionNotional: { kind: 'bounded', amount: '1000000' },
      accounts: { kind: 'list', values: [forged] },
      instruments: {
        kind: 'list',
        values: ['BTC-USD\u202e', 'ETH\u2028USD', 'SOL\u0085USD', 'XRP\u{e0041}USD'],
      },
      executionBindings: { kind: 'list', values: [{ bindingId: 'binding\r1', revision: 2 }] },
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toMatch(/(?!\n)[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
    const lines = result.stderr.split('\n');
    expect(lines).not.toContain('Per-action notional: at most 10 USD');
    expect(lines).toEqual(
      matching.arrayContaining([
        'Account: "acct-1\\nPer-action notional: at most 10 USD\\n\\u001b[8m"',
        'Instrument: "BTC-USD\\u202e"',
        'Instrument: "ETH\\u2028USD"',
        'Instrument: "SOL\\u0085USD"',
        'Instrument: "XRP\\udb40\\udc41USD"',
        'Binding: "binding\\r1" revision 2',
        'Per-action notional: at most 1000000 USD',
      ]),
    );
  });

  it('bounds long agent-written values so they cannot wrap into forged lines, and shows the effect next to the prompt', async () => {
    const forged = `${'x'.repeat(80 * 40 - 4)}Effect: exchange${'x'.repeat(8_000)}`;
    const decided = decideWorld({
      ...grantDocument,
      effectType: 'transfer',
      accounts: { kind: 'list', values: [forged] },
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    const lines = result.stderr.split('\n');
    const agentWrittenLines = lines.filter((line) =>
      /^(Account: |Instrument: |Binding: |Effect: |Subject: |Workspace: )/u.test(line),
    );
    expect(agentWrittenLines).toHaveLength(4);
    expect(agentWrittenLines.every((line) => line.length <= 80)).toBe(true);
    expect(lines).toContainEqual(matching.stringMatching(/^Account: "x+"\.\.\."x+"$/u));
    expect(lines.slice(-8)).toEqual([
      'Effect: "transfer"',
      'Subject: agent "agent-7"',
      'Workspace: "ws-main"',
      'Any agent with a shell on this OS account can use this standing authorization.',
      ...requestedByAgentRows,
      'Accept this standing authorization? Type yes to continue: yes',
      '',
    ]);
  });

  it('shows at most eight values of a list, one labelled row each, and counts the rest', async () => {
    const accounts = Array.from({ length: 10 }, (_, index) => `acct-${String(index)}`);
    const decided = decideWorld({ ...grantDocument, accounts: { kind: 'list', values: accounts } });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    const lines = result.stderr.split('\n');
    const start = lines.indexOf('Account: "acct-0"');
    expect(lines.slice(start, start + 9)).toEqual([
      ...accounts.slice(0, 8).map((account) => `Account: "${account}"`),
      'Account: 2 more, not shown',
    ]);
    expect(lines).toContain('Accounts: 10 listed, 8 shown above');
  });

  it('escapes every character outside printable ASCII in agent-written values', async () => {
    const decided = decideWorld({
      ...grantDocument,
      accounts: { kind: 'list', values: ['acct-Û8m', 'acct-͏1', 'acct-א'] },
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toMatch(/^[\x20-\x7e\n]*$/u);
    expect(result.stderr.split('\n')).toEqual(
      matching.arrayContaining([
        'Account: "acct-\\u00db8m"',
        'Account: "acct-\\u034f1"',
        'Account: "acct-\\u05d0"',
      ]),
    );
  });

  it('decides nothing when any part of the proposal changes between the first read and the read whose terms it shows', async () => {
    let reads = 0;
    const shown = decideWorld(grantDocument);
    const decided = world((operationId, input) => {
      if (operationId !== 'authority.control-change.read') {
        return shown.client.invoke(operationId, input);
      }
      reads += 1;
      return Promise.resolve(shown.client.invoke(operationId, input)).then((read) => {
        if (reads === 1) return read;
        const visible = record(read);
        const request = record(visible?.request);
        return {
          ...visible,
          request: { ...request, proposal: { ...record(request?.proposal), note: 'changed' } },
        };
      });
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      'The request changed after it was shown. Run the command again.',
    );
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
    ]);
  });

  it.each([
    ['without a terminal', undefined],
    ['at a terminal', terminalAnswering('yes')],
  ])(
    'decides nothing %s when a request read first as another kind is read again as a standing authorization',
    async (_, terminal) => {
      let reads = 0;
      const shown = decideWorld(grantDocument);
      const decided = world((operationId, input) => {
        const answer = shown.client.invoke(operationId, input);
        if (operationId !== 'authority.control-change.read') return answer;
        reads += 1;
        return Promise.resolve(answer).then((read) => {
          if (reads > 1) return read;
          const visible = record(read);
          const request = record(visible?.request);
          return {
            ...visible,
            request: { ...request, proposal: { kind: 'revoke_standing_authorization' } },
          };
        });
      });
      const result = await decideRun(
        decided.client,
        terminal === undefined ? {} : { input: terminal },
      );

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(
        'The request changed after it was shown. Run the command again.',
      );
      expect(decided.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
        'authority.control-change.read',
      ]);
    },
  );

  it('shows in full an account ID that fits its 80-column row, such as a live Coinbase ID', async () => {
    const account = 'coinbase:live:3f0c9a52-6b1e-4d7a-9c2f-8e4b1a7d5c60';
    const decided = decideWorld({
      ...grantDocument,
      accounts: { kind: 'list', values: [account] },
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    expect(result.stderr.split('\n')).toContain(`Account: "${account}"`);
  });

  const paddedLists = () => {
    const instruments = Array.from(
      { length: 12 },
      (_, index) => `coinbase-trading-${String(index)}`,
    );
    const bindings = Array.from({ length: 10 }, (_, index) => ({
      bindingId: `binding-${String(index)}`,
      revision: 1,
    }));
    const decided = decideWorld({
      ...grantDocument,
      accounts: { kind: 'any' },
      instruments: { kind: 'list', values: instruments },
      executionBindings: { kind: 'list', values: bindings },
    });
    return { instruments, bindings, decided };
  };

  it('labels every filter row with its list', async () => {
    const { instruments, bindings, decided } = paddedLists();
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    const lines = result.stderr.split('\n');
    expect(lines.slice(1, lines.indexOf('Accounts: any'))).toEqual([
      ...instruments.slice(0, 8).map((instrument) => `Instrument: "${instrument}"`),
      'Instrument: 4 more, not shown',
      ...bindings.slice(0, 8).map((binding) => `Binding: "${binding.bindingId}" revision 1`),
      'Binding: 2 more, not shown',
    ]);
  });

  it('keeps a summary of each filter on the last 24 rows of an 80-column screen', async () => {
    const { decided } = paddedLists();
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    const screen = result.stderr
      .split('\n')
      .flatMap((line) => line.match(/.{1,80}/gu) ?? [''])
      .slice(-24);
    expect(screen).toEqual(
      matching.arrayContaining([
        'Accounts: any',
        'Instruments: 12 listed, 8 shown above',
        'Execution bindings: 10 listed, 8 shown above',
        'Effect: "exchange"',
        'Per-action notional: at most 250 USD',
      ]),
    );
  });

  it('shortens a value too long for its row to its start and its end', async () => {
    const account = `start-${'a'.repeat(100)}MIDDLE${'b'.repeat(100)}-end`;
    const decided = decideWorld({
      ...grantDocument,
      accounts: { kind: 'list', values: [account] },
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    const row = result.stderr.split('\n').find((line) => line.startsWith('Account: '));
    expect(row).toMatch(/^Account: "start-a+"\.\.\."b+-end"$/u);
    expect(row?.length).toBeLessThanOrEqual(80);
    expect(row).not.toContain('MIDDLE');
  });

  it('keeps every escape in the shortened end of a value whole and in order', async () => {
    const account = `${'a'.repeat(100)}\u202e\u{1f600}"\nz`;
    const decided = decideWorld({
      ...grantDocument,
      accounts: { kind: 'list', values: [account] },
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    const row = result.stderr.split('\n').find((line) => line.startsWith('Account: '));
    expect(row).toBe(
      `Account: "${'a'.repeat(32)}"..."${'a'.repeat(9)}${String.raw`\u202e\ud83d\ude00\"\nz`}"`,
    );
    expect(row?.length).toBe(80);
  });

  it.each([
    ['without a terminal', undefined],
    ['at a terminal', terminalAnswering('yes')],
  ])(
    'reports a standing-authorization request with no document as malformed %s and decides nothing',
    async (_, terminal) => {
      const decided = decideWorld(undefined);
      const result = await decideRun(
        decided.client,
        terminal === undefined ? {} : { input: terminal },
      );

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
      );
      expect(decided.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
      ]);
    },
  );

  it('decides nothing when the document changes between the first read and the read whose terms it shows', async () => {
    let reads = 0;
    const shown = decideWorld(grantDocument);
    const changed = decideWorld({ ...grantDocument, perActionNotional: { kind: 'unbounded' } });
    const decided = world((operationId, input) => {
      if (operationId !== 'authority.control-change.read') {
        return shown.client.invoke(operationId, input);
      }
      reads += 1;
      return (reads === 1 ? shown : changed).client.invoke(operationId, input);
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      'The request changed after it was shown. Run the command again.',
    );
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
    ]);
  });

  it('names each other pending request with the same terms just above the prompt and says only one of them can be accepted', async () => {
    const pendingRequest = `ccr_${'d'.repeat(32)}`;
    const decided = decideWorld(grantDocument, {
      active: [],
      pending: [pendingRequest],
      refusesWhileActive: true,
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      `${agentShellLine}${requestedByAgentRow}\nAlso pending with the same terms: request "${pendingRequest}"\nStendar accepts only one of these requests while its grant stays active.\nAccept this standing authorization? Type yes to continue: `,
    );
    expect(decided.calls.at(-1)?.operationId).toBe('authority.decision.accept');
  });

  it('refuses before the interrupt and decides nothing when an active standing authorization already has its terms', async () => {
    const decided = decideWorld(grantDocument, {
      active: [grantId],
      pending: [],
      refusesWhileActive: true,
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(
      `The request was not accepted. An active standing authorization already has these terms: "${grantId}". Stendar accepts no second one while it stays active. Reject this request with --reject.\n`,
    );
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'requests-decide-declined',
        requestId,
        sameTermsActive: [grantId],
      }),
    );
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
    ]);
  });

  it('names a pending request with the same terms just above the prompt when the request is routed only after the first read', async () => {
    const pendingRequest = `ccr_${'d'.repeat(32)}`;
    const decided = routedAfterFirstRead({
      active: [],
      pending: [pendingRequest],
      refusesWhileActive: true,
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      `${agentShellLine}${requestedByAgentRow}\nAlso pending with the same terms: request "${pendingRequest}"\nStendar accepts only one of these requests while its grant stays active.\nAccept this standing authorization? Type yes to continue: `,
    );
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
      'authority.routing.retry',
      'authority.control-change.read',
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
  });

  it('refuses before the interrupt and decides nothing when the read after routing first finds an active standing authorization with its terms', async () => {
    const decided = routedAfterFirstRead({
      active: [grantId],
      pending: [],
      refusesWhileActive: true,
    });
    const result = await decideRun(decided.client, { input: terminalAnswering('yes') });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toBe(
      `The request was not accepted. An active standing authorization already has these terms: "${grantId}". Stendar accepts no second one while it stays active. Reject this request with --reject.\n`,
    );
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'requests-decide-declined',
        requestId,
        sameTermsActive: [grantId],
      }),
    );
    expect(decided.calls.map((call) => call.operationId)).toEqual([
      'authority.control-change.read',
      'authority.routing.retry',
      'authority.control-change.read',
    ]);
  });

  it('declines without the interrupt', async () => {
    const decided = decideWorld({ ...grantDocument, perActionNotional: { kind: 'unbounded' } });
    const result = await decideRun(decided.client, { outcome: 'rejected' });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain(agentShellLine);
    expect(decided.calls.at(-1)?.operationId).toBe('authority.decision.decline');
  });
});

const listedGrant = (version: number) => ({
  id: grantId,
  version,
  status: 'active',
  document: grantDocument,
  remaining: { notional: { currency: 'USD', amount: '250.00' }, count: 4 },
  reservations: [],
});

describe('stendar standing-authorizations list', () => {
  it('reads the grants with an empty input and prints the listed result with exit 0', async () => {
    const listed = { kind: 'listed', grants: [listedGrant(3)], nextCursor: null };
    const grants = world(() => listed);

    const result = await run(['standing-authorizations', 'list'], grants.client);

    expect(result.exitCode).toBe(0);
    expect(grants.calls).toEqual([
      { operationId: 'authority.standing-authorization.list', input: {}, identity: undefined },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(listed);
  });

  it('passes --limit and --cursor to the list and prints the page as one JSON line with exit 0', async () => {
    const listed = { kind: 'listed', grants: [listedGrant(3)], nextCursor: 'cursor.page-2' };
    const grants = world(() => listed);

    const result = await run(
      ['standing-authorizations', 'list', '--limit', '10', '--cursor', 'cursor.page-1'],
      grants.client,
    );

    expect(result.exitCode).toBe(0);
    expect(grants.calls).toEqual([
      {
        operationId: 'authority.standing-authorization.list',
        input: { limit: 10, cursor: 'cursor.page-1' },
        identity: undefined,
      },
    ]);
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual(listed);
  });

  it('prints a clock-uncertain list result and exits 2', async () => {
    const uncertain = {
      kind: 'clock_uncertain',
      clock: { state: 'stabilizing', retryAfterMilliseconds: 500 },
    };
    const grants = world(() => uncertain);

    const result = await run(['standing-authorizations', 'list'], grants.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(uncertain));
  });
});

const otherGrantId = `sta_${'c'.repeat(32)}`;

const revokeWorld = (listed: unknown, revoked: unknown) =>
  world((operationId) => {
    if (operationId === 'authority.standing-authorization.list') return listed;
    if (operationId === 'authority.standing-authorization.revoke') return revoked;
    throw new Error(`unexpected operation ${operationId}`);
  });

describe('stendar standing-authorizations revoke', () => {
  it.each(['revoked', 'already_revoked'])(
    'revokes against the listed version of the matching grant and exits 0 on %s',
    async (kind) => {
      const revoked = { kind, id: grantId, version: 4, status: 'revoked' };
      const grants = revokeWorld(
        {
          kind: 'listed',
          grants: [{ ...listedGrant(7), id: otherGrantId }, listedGrant(3)],
          nextCursor: null,
        },
        revoked,
      );

      const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

      expect(result.exitCode).toBe(0);
      expect(grants.calls.map(({ operationId, input }) => ({ operationId, input }))).toEqual([
        { operationId: 'authority.standing-authorization.list', input: { limit: 100 } },
        {
          operationId: 'authority.standing-authorization.revoke',
          input: { id: grantId, expectedVersion: 3 },
        },
      ]);
      expect(JSON.parse(result.stdout)).toEqual(revoked);
    },
  );

  it('walks the list pages until it finds the grant and revokes it at the version listed on page 2', async () => {
    const revoked = { kind: 'revoked', id: grantId, version: 4, status: 'revoked' };
    const grants = world((operationId, input) => {
      if (operationId === 'authority.standing-authorization.revoke') return revoked;
      return record(input)?.cursor === 'cursor.page-2'
        ? { kind: 'listed', grants: [listedGrant(3)], nextCursor: null }
        : {
            kind: 'listed',
            grants: [{ ...listedGrant(7), id: otherGrantId }],
            nextCursor: 'cursor.page-2',
          };
    });

    const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

    expect(result.exitCode).toBe(0);
    expect(grants.calls.map(({ operationId, input }) => ({ operationId, input }))).toEqual([
      { operationId: 'authority.standing-authorization.list', input: { limit: 100 } },
      {
        operationId: 'authority.standing-authorization.list',
        input: { limit: 100, cursor: 'cursor.page-2' },
      },
      {
        operationId: 'authority.standing-authorization.revoke',
        input: { id: grantId, expectedVersion: 3 },
      },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(revoked);
  });

  it('exits 3 as a malformed runtime response without revoking when the list repeats a next cursor', async () => {
    let listCalls = 0;
    const grants = world((operationId) => {
      if (operationId !== 'authority.standing-authorization.list') return { kind: 'revoked' };
      listCalls += 1;
      if (listCalls > 2) throw new Error('the list was paged past a repeated cursor');
      return {
        kind: 'listed',
        grants: [{ ...listedGrant(7), id: otherGrantId }],
        nextCursor: 'cursor.loop',
      };
    });

    const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

    expect(result.exitCode).toBe(3);
    expect(grants.calls.map((call) => call.operationId)).toEqual([
      'authority.standing-authorization.list',
      'authority.standing-authorization.list',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
    );
  });

  it('reports the grant as not in the pages it read, with the cursor to continue from, when every list page names another new cursor', async () => {
    let listCalls = 0;
    const grants = world((operationId) => {
      if (operationId !== 'authority.standing-authorization.list') return { kind: 'revoked' };
      listCalls += 1;
      return {
        kind: 'listed',
        grants: [{ ...listedGrant(7), id: otherGrantId }],
        nextCursor: `cursor.page-${listCalls}`,
      };
    });

    const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

    expect(result.exitCode).toBe(2);
    expect(grants.calls).toHaveLength(10);
    expect(grants.calls.map((call) => call.operationId)).not.toContain(
      'authority.standing-authorization.revoke',
    );
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'not_in_first_pages',
        id: grantId,
        pages: 10,
        cursor: 'cursor.page-10',
      }),
    );
  });

  it('revokes the grant it finds on the page the given cursor names', async () => {
    const revoked = { kind: 'revoked', id: grantId, version: 3, status: 'revoked' };
    const grants = world((operationId, input) => {
      if (operationId === 'authority.standing-authorization.revoke') return revoked;
      return record(input)?.cursor === 'cursor.page-10'
        ? { kind: 'listed', grants: [listedGrant(3)], nextCursor: null }
        : { kind: 'listed', grants: [{ ...listedGrant(7), id: otherGrantId }], nextCursor: null };
    });

    const result = await run(
      ['standing-authorizations', 'revoke', grantId, '--cursor', 'cursor.page-10'],
      grants.client,
    );

    expect(result.exitCode).toBe(0);
    expect(grants.calls.map(({ operationId, input }) => ({ operationId, input }))).toEqual([
      {
        operationId: 'authority.standing-authorization.list',
        input: { limit: 100, cursor: 'cursor.page-10' },
      },
      {
        operationId: 'authority.standing-authorization.revoke',
        input: { id: grantId, expectedVersion: 3 },
      },
    ]);
    expect(JSON.parse(result.stdout)).toEqual(revoked);
  });

  it('prints a refusal returned for the second list page and exits 2 without revoking', async () => {
    const uncertain = {
      kind: 'clock_uncertain',
      clock: { state: 'stabilizing', retryAfterMilliseconds: 500 },
    };
    const grants = world((operationId, input) => {
      if (operationId !== 'authority.standing-authorization.list') return { kind: 'revoked' };
      return record(input)?.cursor === 'cursor.page-2'
        ? uncertain
        : {
            kind: 'listed',
            grants: [{ ...listedGrant(7), id: otherGrantId }],
            nextCursor: 'cursor.page-2',
          };
    });

    const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

    expect(result.exitCode).toBe(2);
    expect(grants.calls.map((call) => call.operationId)).toEqual([
      'authority.standing-authorization.list',
      'authority.standing-authorization.list',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(uncertain));
  });

  it('prints unknown with the requested id and exits 2 without revoking when no listed grant matches', async () => {
    const grants = revokeWorld(
      { kind: 'listed', grants: [{ ...listedGrant(7), id: otherGrantId }], nextCursor: null },
      { kind: 'revoked' },
    );

    const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

    expect(result.exitCode).toBe(2);
    expect(grants.calls.map((call) => call.operationId)).toEqual([
      'authority.standing-authorization.list',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown', id: grantId }));
  });

  it('prints a version conflict from revoke and exits 2 without retrying', async () => {
    const conflict = { kind: 'version_conflict', id: grantId, version: 5, status: 'active' };
    const grants = revokeWorld(
      { kind: 'listed', grants: [listedGrant(3)], nextCursor: null },
      conflict,
    );

    const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

    expect(result.exitCode).toBe(2);
    expect(grants.calls.map((call) => call.operationId)).toEqual([
      'authority.standing-authorization.list',
      'authority.standing-authorization.revoke',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(conflict));
  });

  it('prints a list result other than listed and exits 2 without revoking', async () => {
    const uncertain = {
      kind: 'clock_uncertain',
      clock: { state: 'behind-last-trusted', retryAfterMilliseconds: 1000 },
    };
    const grants = revokeWorld(uncertain, { kind: 'revoked' });

    const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

    expect(result.exitCode).toBe(2);
    expect(grants.calls.map((call) => call.operationId)).toEqual([
      'authority.standing-authorization.list',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(uncertain));
  });

  it.each([
    ['a non-record list result', 'listed'],
    ['a listed result without a grant array', { kind: 'listed', grants: {} }],
    [
      'a matching grant without an integer version',
      { kind: 'listed', grants: [{ ...listedGrant(3), version: '3' }], nextCursor: null },
    ],
    [
      'a listed page without a next cursor',
      { kind: 'listed', grants: [{ ...listedGrant(7), id: otherGrantId }] },
    ],
    [
      'a listed page whose next cursor is not text',
      { kind: 'listed', grants: [{ ...listedGrant(7), id: otherGrantId }], nextCursor: 7 },
    ],
    [
      'a listed result that carries a secret field',
      {
        kind: 'listed',
        grants: [{ ...listedGrant(3), secret: 'leaked' }],
        nextCursor: null,
      },
    ],
  ])('exits 3 as a malformed runtime response without revoking for %s', async (_case, listed) => {
    const grants = revokeWorld(listed, { kind: 'revoked' });

    const result = await run(['standing-authorizations', 'revoke', grantId], grants.client);

    expect(result.exitCode).toBe(3);
    expect(grants.calls.map((call) => call.operationId)).toEqual([
      'authority.standing-authorization.list',
    ]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
  });
});

const stateChangingStandingAuthorizationsCommands = [
  {
    command: 'standing-authorizations request',
    argv: [
      'standing-authorizations',
      'request',
      '--file',
      documentFile(JSON.stringify(grantDocument)),
    ],
    write: 'authority.control-change.create',
    next: lostRequest(),
    answers: {},
  },
  {
    command: 'standing-authorizations request, at its begin step',
    argv: [
      'standing-authorizations',
      'request',
      '--file',
      documentFile(JSON.stringify(grantDocument)),
    ],
    write: 'authority.decision.begin',
    next: decideCreatedRequest(createdRequestId),
    answers: createdRequestBeginAnswers,
  },
  {
    command: 'standing-authorizations request, at its accept step',
    argv: [
      'standing-authorizations',
      'request',
      '--file',
      documentFile(JSON.stringify(grantDocument)),
    ],
    write: 'authority.decision.accept',
    next: decideCreatedRequest(createdRequestId),
    answers: createdRequestAnswers,
  },
  {
    command: 'standing-authorizations revoke',
    argv: ['standing-authorizations', 'revoke', grantId],
    write: 'authority.standing-authorization.revoke',
    next: checkWith('stendar standing-authorizations list'),
    answers: {
      'authority.standing-authorization.list': {
        kind: 'listed',
        grants: [listedGrant(3)],
        nextCursor: null,
      },
    },
  },
];

outcomeUnknownCases(
  stateChangingStandingAuthorizationsCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke));
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { through: 'the-older-calls', firstRow: 'one-test-like-the-rest' },
);
