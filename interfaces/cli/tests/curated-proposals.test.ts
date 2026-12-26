import { createHash } from 'node:crypto';
import { PassThrough, Writable } from 'node:stream';
import { ClientProtocolError } from '@stendar/client-protocol';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import { actionReadContract } from '@stendar/control/actions/operations';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  decisionMaterialDigest,
  proposalDecisionChallengeMaterial,
  type DecisionMaterial,
} from '@stendar/control/authority/proposals';
import {
  executeCuratedCommand,
  registerCuratedCommands,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { registerProposalsCommands } from '../src/integration/curated-proposals.js';
import { approvalValidityFromText } from '../src/integration/curated-support.js';
import { consentSites } from './consent-inventory.js';
import { failureEnvelope } from './failure-envelope.js';
import { onceTheCommandReads, unshownAnswerText } from './passphrase-terminal-harness.js';
import { checkWith, failingAt, outcomeUnknownCases } from './outcome-unknown.js';
import { LookupFailed } from '../src/integration/outcome-unknown.js';
import { markerGate, type MarkerGate } from '../src/integration/login-passphrase.js';
import { matching } from '../../../tests/matchers.js';

const actionId = `act_${'a'.repeat(32)}`;
const otherActionId = `act_${'b'.repeat(32)}`;
const planDigest = '1f'.repeat(32);
const otherDigest = '9e'.repeat(32);

const shownMaterial: DecisionMaterial = {
  revision: 'decision-material.v1',
  effectType: 'exchange_order',
  title: 'Buy 0.1 BTC',
  lines: [
    { label: 'Account', value: 'venue-account-1', disclosureClass: 'identifier' },
    { label: 'Amount', value: '0.1 BTC', disclosureClass: 'terms' },
  ],
  consequences: 'Debits the venue account.',
  feeExplanation: 'Venue fee applies.',
  expiresAt: '2026-10-11T12:15:00.000Z',
};

const listItem = (id: string, material: DecisionMaterial = shownMaterial) => ({
  actionId: id,
  actionVersion: 3,
  assignmentVersion: 2,
  decisionEpoch: 4,
  humanAuthorityEpoch: 5,
  planDigest,
  materialDigest: decisionMaterialDigest(material),
  material,
  assignedAt: '2026-10-11T12:00:00.000Z',
  approval: 'offered',
});

const listed = (
  ids: readonly string[],
  nextCursor: string | null,
  material: DecisionMaterial = shownMaterial,
) => ({
  kind: 'listed',
  proposals: ids.map((id) => listItem(id, material)),
  unreadable: [],
  nextCursor,
});

const challenge = 'Q0hBTExFTkdFLUJZVEVTLUZPUi1QUk9QT1NBTA';

const promptFor = (material: DecisionMaterial) => ({
  revision: 'proposal-decision-prompt.v1',
  kind: 'decision-prompt',
  requestId: actionId,
  requestKind: material.effectType,
  requestVersion: 6,
  actor: { kind: 'agent', id: 'agent-1' },
  route: {
    selectorKey: 'default',
    routeRevision: 1,
    assignedHumanId: 'human-1',
    assignmentVersion: 8,
  },
  expiresAt: '2026-10-11T12:15:00.000Z',
  challengeExpiresAt: '2026-10-11T12:02:00.000Z',
  disclosureDigest: decisionMaterialDigest(material),
  revisionDigest: planDigest,
  consequences: material.consequences,
  authorityRequested: 'financial_authority',
  approval: 'offered',
  allowedDecisions: ['approved_once', 'changes_requested', 'rejected'],
  material,
});

const begunWith = (prompt: unknown) => ({
  kind: 'begun',
  challengeId: 'challenge-7',
  challenge,
  expiresAt: '2026-10-11T12:02:00.000Z',
  prompt,
  expected: { actionVersion: 6, planDigest, assignmentVersion: 8 },
});

const begun = begunWith(promptFor(shownMaterial));

const begunWithout = (approval: 'emergency_stop' | 'unavailable', id = actionId) =>
  begunWith({
    ...promptFor(shownMaterial),
    requestId: id,
    approval,
    allowedDecisions: ['changes_requested', 'rejected'],
  });

const decided = (outcome: string) => ({
  kind: 'decided',
  outcome,
  actionId,
  version: 7,
  state: outcome === 'approved_once' ? 'approved' : outcome,
});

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

const approvalPrompt = 'Approve this proposal? Type yes to continue: ';
const approveAtTerminalOnly =
  '--approve reads the login passphrase and the approval at a terminal, so it refuses a passphrase from --secret-fd or a pipe.\n';
const nextPagePrompt = 'Press Enter to see more of the proposal, or type no to stop: ';

class RawCapableTerminal extends PassThrough {
  isRaw = false;

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    return this;
  }
}

const reviewPrompt =
  'Type yes to approve, reject to reject, changes to request changes, or press Enter to skip: ';

interface Terminal {
  readonly answer: string;
  readonly reviewAnswers?: readonly string[];
  readonly stdinIsTTY?: boolean;
  readonly stderrIsTTY?: boolean;
  readonly screen?: { readonly rows: number; readonly columns: number };
}

interface ProofCall {
  readonly methodId: string;
  readonly payloadDigest: string;
  readonly requestId: string;
}

const connection = (
  invoke: CuratedConnection['invoke'],
  proofs: ProofCall[] = [],
  signatures: unknown[] = [],
): CuratedConnection => ({
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('proposal decisions never use the fresh challenge path');
  },
  decisionSignature: (input) => {
    signatures.push(input);
    return 'decision-signature';
  },
  lastRequestId: () => undefined,
  sessionProof: (methodId, payload, requestId) => {
    const payloadDigest = createHash('sha256').update(payload).digest('hex');
    proofs.push({ methodId, payloadDigest, requestId });
    return {
      runtimeInstanceId: 'runtime-1',
      sessionId: 'session-1',
      use: { kind: 'method', methodId },
      payloadDigest,
      requestId,
      clientTimestamp: '2026-10-11T12:00:30.000Z',
      signature: 'proof-signature',
    };
  },
  session: {
    humanId: 'human-1',
    sessionId: 'session-1',
    runtimeInstanceId: 'runtime-1',
  },
});

const run = async (
  argv: readonly string[],
  client: CuratedConnection,
  terminal: Terminal = { answer: 'yes' },
) => {
  const stdin = new RawCapableTerminal();
  let pagesAnswered = 0;
  let approvalAnswered = false;
  let reviewsAnswered = 0;
  const stdout = capture();
  const stderr = capture((written) => {
    const reviews = written.split(reviewPrompt).length - 1;
    if (written.endsWith(reviewPrompt) && reviewsAnswered < reviews) {
      const typed = terminal.reviewAnswers?.[reviewsAnswered] ?? terminal.answer;
      reviewsAnswered = reviews;
      onceTheCommandReads(stdin, () => {
        stdin.write(`${typed}\n`);
      });
    }
    const pages = written.split(nextPagePrompt).length - 1;
    if (written.endsWith(nextPagePrompt) && pagesAnswered < pages) {
      pagesAnswered = pages;
      onceTheCommandReads(stdin, () => {
        stdin.write('\n');
      });
    }
    if (written.endsWith(approvalPrompt) && !approvalAnswered) {
      approvalAnswered = true;
      onceTheCommandReads(stdin, () => {
        stdin.write(`${terminal.answer}\n`);
      });
    }
  });
  const value: CuratedRuntime & {
    readonly input: {
      stdin: RawCapableTerminal;
      stdinIsTTY: boolean;
      readFileDescriptor: () => Buffer;
      env: NodeJS.ProcessEnv;
      markerGate: MarkerGate;
    };
  } = {
    stdout: stdout.stream,
    stderr: Object.assign(stderr.stream, {
      isTTY: terminal.stderrIsTTY ?? true,
      ...terminal.screen,
    }),
    connect: () => {
      connects += 1;
      return client;
    },
    writeDescriptor: () => undefined,
    input: {
      stdin,
      stdinIsTTY: terminal.stdinIsTTY ?? true,
      readFileDescriptor: () => {
        throw new Error('this test reads no descriptor');
      },
      env: {},
      markerGate: markerGate(),
    },
  };
  const program = new Command();
  program.exitOverride();
  const outcome: { exitCode?: number; secretFd?: number | undefined } = {};
  let connects = 0;
  registerProposalsCommands(program, (command, prepare) => {
    command.action(async (...args: unknown[]) => {
      const prepared = prepare(...args);
      outcome.secretFd = prepared.secretFd;
      outcome.exitCode = await executeCuratedCommand(prepared.command, value);
    });
  });
  await program.parseAsync([...argv], { from: 'user' });
  return { stdout: stdout.value(), stderr: stderr.value(), connects, ...outcome };
};

const readAction = actionReadContract.operationId;

const ended = { kind: 'action_stale', actionId, version: 4, state: 'cancelled' };

const stoppedAction = {
  kind: 'visible',
  action: { state: 'cancelled', terminalCause: 'emergency_stop' },
};

const decisionWorld = (
  pages: Readonly<Record<string, unknown>> | ((cursor: string, listCall: number) => unknown),
  beginResult: unknown = begun,
  approved: unknown = decided('approved_once'),
  stored: unknown = { kind: 'unknown' },
) => {
  let listCalls = 0;
  const calls: { readonly operationId: string; readonly input: unknown }[] = [];
  const invoke = vi.fn(async (operationId: string, input?: unknown) => {
    calls.push({ operationId, input });
    if (operationId === 'authority.proposal-assignments.list') {
      const cursor = (input as { readonly cursor?: string }).cursor ?? 'first';
      listCalls += 1;
      return typeof pages === 'function' ? pages(cursor, listCalls) : pages[cursor];
    }
    if (operationId === 'authority.proposal-decision.begin') return beginResult;
    if (operationId === 'authority.proposal-decision.approve') return approved;
    if (operationId === readAction) {
      if (stored instanceof Error) throw stored;
      return stored;
    }
    if (operationId === 'authority.proposal-decision.decline') {
      return decided((input as { readonly outcome: string }).outcome);
    }
    throw new Error(`unexpected operation ${operationId}`);
  });
  const proofs: ProofCall[] = [];
  const signatures: unknown[] = [];
  return { calls, invoke, proofs, signatures, client: connection(invoke, proofs, signatures) };
};

const decisionCall = (world: ReturnType<typeof decisionWorld>) =>
  world.calls.find(
    (call) =>
      call.operationId === 'authority.proposal-decision.approve' ||
      call.operationId === 'authority.proposal-decision.decline',
  );

const decideInput = (world: ReturnType<typeof decisionWorld>) => decisionCall(world)?.input;

const beginInput = (world: ReturnType<typeof decisionWorld>) =>
  world.calls.find((call) => call.operationId === 'authority.proposal-decision.begin')?.input;

const heldAction =
  'Because of an emergency stop, this action never starts, even after someone lifts the stop. Propose it again after that if you still want it.';

const heldBegin = {
  kind: 'emergency_stop',
  action: { actionId, version: 3, state: 'awaiting_approval' },
};

const reviewIds = [
  `act_${'1'.repeat(32)}`,
  `act_${'2'.repeat(32)}`,
  `act_${'3'.repeat(32)}`,
] as const;

const listedFor = (ids: readonly string[], nextCursor: string | null) => ({
  kind: 'listed',
  proposals: ids.map((id) => listItem(id)),
  unreadable: [],
  nextCursor,
});

const reviewWorld = (
  newestFirst: readonly string[],
  answers: Readonly<
    Record<
      string,
      { readonly begin?: unknown; readonly approve?: unknown; readonly stored?: unknown }
    >
  > = {},
  pages: Readonly<Record<string, unknown>> | ((cursor: string, listCall: number) => unknown) = {
    first: listedFor(newestFirst, null),
  },
) => {
  let listCalls = 0;
  const calls: {
    readonly operationId: string;
    readonly actionId?: string;
    readonly input: unknown;
  }[] = [];
  const invoke = vi.fn(async (operationId: string, input?: unknown) => {
    const fields = (input ?? {}) as {
      readonly actionId?: string;
      readonly cursor?: string;
      readonly outcome?: string;
    };
    calls.push({
      operationId,
      ...(fields.actionId === undefined ? {} : { actionId: fields.actionId }),
      input,
    });
    const id = fields.actionId ?? '';
    if (operationId === 'authority.proposal-assignments.list') {
      listCalls += 1;
      const cursor = fields.cursor ?? 'first';
      return typeof pages === 'function' ? pages(cursor, listCalls) : pages[cursor];
    }
    if (operationId === 'authority.proposal-decision.begin') {
      if (answers[id]?.begin instanceof Error) throw answers[id].begin;
      return (
        answers[id]?.begin ?? {
          ...begunWith({ ...promptFor(shownMaterial), requestId: id }),
          challengeId: `challenge-${id}`,
        }
      );
    }
    if (operationId === readAction) return answers[id]?.stored ?? { kind: 'unknown' };
    const outcome =
      operationId === 'authority.proposal-decision.approve' ? 'approved_once' : fields.outcome;
    if (
      operationId === 'authority.proposal-decision.approve' &&
      answers[id]?.approve !== undefined
    ) {
      if (answers[id].approve instanceof Error) throw answers[id].approve;
      return answers[id]?.approve;
    }
    return { ...decided(outcome ?? ''), actionId: id };
  });
  const proofs: ProofCall[] = [];
  const signatures: unknown[] = [];
  return { calls, invoke, proofs, signatures, client: connection(invoke, proofs, signatures) };
};

const expectedMaterial = () =>
  proposalDecisionChallengeMaterial({
    actionId,
    actionVersion: 3,
    planDigest,
    materialDigest: decisionMaterialDigest(shownMaterial),
    assignmentVersion: 2,
    decisionEpoch: 4,
    humanAuthorityEpoch: 5,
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

describe('approval validity text', () => {
  it('maps no-expiry and positive whole minutes, hours, and days to the decide contract variants', () => {
    expect(approvalValidityFromText('no-expiry')).toEqual({ kind: 'no_expiry' });
    expect(approvalValidityFromText('30m')).toEqual({
      kind: 'milliseconds',
      milliseconds: 1_800_000,
    });
    expect(approvalValidityFromText('4h')).toEqual({
      kind: 'milliseconds',
      milliseconds: 14_400_000,
    });
    expect(approvalValidityFromText('2d')).toEqual({
      kind: 'milliseconds',
      milliseconds: 172_800_000,
    });
  });

  it('rejects zero, leading zeros, fractions, other units, other spellings, and unsafe millisecond totals', () => {
    for (const value of [
      '0m',
      '05m',
      '1.5h',
      '1w',
      '30',
      'm',
      '-1d',
      ' 30m',
      'no_expiry',
      'NO-EXPIRY',
      '',
      '200000000d',
    ]) {
      expect(approvalValidityFromText(value)).toBeUndefined();
    }
  });
});

const operations = (world: ReturnType<typeof reviewWorld>) =>
  world.calls.map((call) => `${call.operationId} ${call.actionId ?? ''}`.trim());

const list = 'authority.proposal-assignments.list';
const begin = (id: string) => `authority.proposal-decision.begin ${id}`;
const approve = (id: string) => `authority.proposal-decision.approve ${id}`;
const decline = (id: string) => `authority.proposal-decision.decline ${id}`;

describe('curated proposals commands', () => {
  it('proposals list passes only the given paging options to the assignment list and exits zero on listed', async () => {
    const invoke = vi.fn(async () => listed([actionId], null));

    const paged = await run(
      ['proposals', 'list', '--limit', '10', '--cursor', 'opaque.cursor', '--secret-fd', '4'],
      connection(invoke),
    );

    expect(paged.exitCode).toBe(0);
    expect(paged.secretFd).toBe(4);
    expect(invoke).toHaveBeenCalledWith('authority.proposal-assignments.list', {
      limit: 10,
      cursor: 'opaque.cursor',
    });
    expect(JSON.parse(paged.stdout)).toEqual(listed([actionId], null));

    const unpaged = await run(['proposals', 'list'], connection(invoke));

    expect(unpaged.exitCode).toBe(0);
    expect(invoke).toHaveBeenLastCalledWith('authority.proposal-assignments.list', {});
  });

  it('decide --approve binds the begin proof to the listed decision material and approves once with the begin expectations', async () => {
    const world = decisionWorld({ first: listed([otherActionId, actionId], null) });

    const result = await run(
      ['proposals', 'decide', actionId, '--approve', '--approval-validity', '30m'],
      world.client,
    );

    expect(result.exitCode).toBe(0);
    expect(world.calls.map((call) => call.operationId)).toEqual([
      'authority.proposal-assignments.list',
      'authority.proposal-decision.begin',
      'authority.proposal-decision.approve',
    ]);
    expect(world.calls[0]?.input).toEqual({ limit: 100 });
    const materialVersions = expectedMaterial();
    expect(world.proofs).toHaveLength(1);
    expect(world.proofs[0]?.methodId).toBe('identity.challenge.begin');
    expect(world.proofs[0]?.requestId).toMatch(/^decision-proof-[0-9a-f]{24}$/u);
    expect(world.proofs[0]?.payloadDigest).toBe(
      createHash('sha256')
        .update(
          canonicalJsonBytes({ materialVersions, operation: 'authority.proposal-decision.decide' }),
        )
        .digest('hex'),
    );
    expect(world.calls[1]?.input).toEqual({
      actionId,
      sessionId: 'session-1',
      proof: matching.objectContaining({
        payloadDigest: world.proofs[0]?.payloadDigest,
        requestId: world.proofs[0]?.requestId,
        use: { kind: 'method', methodId: 'identity.challenge.begin' },
      }),
    });
    expect(world.signatures).toEqual([
      {
        challengeId: 'challenge-7',
        challenge,
        operation: 'authority.proposal-decision.decide',
        materialVersions,
      },
    ]);
    expect(decideInput(world)).toEqual({
      actionId,
      expectedActionVersion: 6,
      expectedPlanDigest: planDigest,
      expectedAssignmentVersion: 8,
      pinPolicyRevision: false,
      approvalValidity: { kind: 'milliseconds', milliseconds: 1_800_000 },
      sessionId: 'session-1',
      challengeId: 'challenge-7',
      challenge,
      signature: 'decision-signature',
    });
    expect(result.stdout.trimEnd().split('\n')).toHaveLength(1);
    expect(JSON.parse(result.stdout)).toEqual(decided('approved_once'));
    expect(result.stdout).not.toContain(challenge);
  });

  it('decide --approve --pin-policy --approval-validity no-expiry pins the policy revision without an approval expiry', async () => {
    const world = decisionWorld({ first: listed([actionId], null) });

    const result = await run(
      [
        'proposals',
        'decide',
        actionId,
        '--approve',
        '--pin-policy',
        '--approval-validity',
        'no-expiry',
      ],
      world.client,
    );

    expect(result.exitCode).toBe(0);
    expect(decisionCall(world)).toMatchObject({
      operationId: 'authority.proposal-decision.approve',
      input: { pinPolicyRevision: true, approvalValidity: { kind: 'no_expiry' } },
    });
  });

  it('decide --approve without a validity sends null so the configured approval setting applies', async () => {
    const world = decisionWorld({ first: listed([actionId], null) });

    await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(decisionCall(world)).toMatchObject({
      operationId: 'authority.proposal-decision.approve',
      input: { pinPolicyRevision: false, approvalValidity: null },
    });
  });

  it('decide --reject and --request-changes send their outcome to the decline operation with no pin and no approval validity', async () => {
    const rejecting = decisionWorld({ first: listed([actionId], null) });
    const rejected = await run(['proposals', 'decide', actionId, '--reject'], rejecting.client);

    expect(rejected.exitCode).toBe(0);
    expect(decisionCall(rejecting)?.operationId).toBe('authority.proposal-decision.decline');
    expect(beginInput(rejecting)).toMatchObject({ actionId });
    expect(decideInput(rejecting)).toMatchObject({ outcome: 'rejected' });
    expect(decideInput(rejecting)).not.toHaveProperty('pinPolicyRevision');
    expect(decideInput(rejecting)).not.toHaveProperty('approvalValidity');

    const requesting = decisionWorld({ first: listed([actionId], null) });
    const requested = await run(
      ['proposals', 'decide', actionId, '--request-changes'],
      requesting.client,
    );

    expect(requested.exitCode).toBe(0);
    expect(decisionCall(requesting)?.operationId).toBe('authority.proposal-decision.decline');
    expect(beginInput(requesting)).toMatchObject({ actionId });
    expect(decideInput(requesting)).toMatchObject({ outcome: 'changes_requested' });
    expect(decideInput(requesting)).not.toHaveProperty('pinPolicyRevision');
    expect(decideInput(requesting)).not.toHaveProperty('approvalValidity');
  });

  it('decide rejects outcome, pin, validity, and approval passphrase-source flag violations with one stderr line and exit two before connecting', async () => {
    const cases: readonly (readonly [readonly string[], string])[] = [
      [['--reject', '--pin-policy'], '--pin-policy and --approval-validity require --approve.\n'],
      [
        ['--request-changes', '--approval-validity', '30m'],
        '--pin-policy and --approval-validity require --approve.\n',
      ],
      [
        ['--approve', '--reject'],
        'Choose exactly one of --approve, --request-changes, or --reject.\n',
      ],
      [[], 'Choose exactly one of --approve, --request-changes, or --reject.\n'],
      [
        ['--approve', '--approval-validity', '0m'],
        '--approval-validity must be no-expiry or a positive whole number of m, h, or d.\n',
      ],
      [['--approve', '--automation'], approveAtTerminalOnly],
      [['--approve', '--secret-fd', '3'], approveAtTerminalOnly],
    ];
    for (const [flags, message] of cases) {
      const parsed = await parseWithoutConnecting(['proposals', 'decide', actionId, ...flags]);

      expect({ exitCode: parsed.exitCode, stderr: parsed.stderr }).toEqual({
        exitCode: 2,
        stderr: message,
      });
      expect(JSON.parse(parsed.stdout)).toMatchObject(
        failureEnvelope({ kind: 'command-failed', code: 'REJECTED' }),
      );
      expect(parsed.connected).not.toHaveBeenCalled();
    }
  });

  it('decide pages the assignment list with the previous next cursor until the proposal appears', async () => {
    const world = decisionWorld({
      first: listed([otherActionId], 'cursor.page-2'),
      'cursor.page-2': listed([actionId], null),
    });

    const result = await run(['proposals', 'decide', actionId, '--reject'], world.client);

    expect(result.exitCode).toBe(0);
    expect(
      world.calls
        .filter((call) => call.operationId === 'authority.proposal-assignments.list')
        .map((call) => call.input),
    ).toEqual([{ limit: 100 }, { limit: 100, cursor: 'cursor.page-2' }]);
    expect(decideInput(world)).toMatchObject({ actionId, outcome: 'rejected' });
  });

  it('decide prints unknown and exits two without beginning a challenge when no listed proposal matches', async () => {
    const world = decisionWorld({
      first: listed([otherActionId], 'cursor.page-2'),
      'cursor.page-2': listed([], null),
    });

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown', actionId }));
    expect(world.calls.map((call) => call.operationId)).toEqual([
      'authority.proposal-assignments.list',
      'authority.proposal-assignments.list',
      readAction,
    ]);
    expect(world.proofs).toEqual([]);
  });

  it('decide prints a refused list result and exits two without beginning a challenge', async () => {
    const world = decisionWorld({
      first: { kind: 'operation-unavailable', operationId: 'authority.proposal-assignments.list' },
    });

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'operation-unavailable',
        operationId: 'authority.proposal-assignments.list',
      }),
    );
    expect(world.calls).toHaveLength(1);
  });

  it('decide treats a repeated next cursor as malformed instead of paging forever', async () => {
    const world = decisionWorld({
      first: listed([otherActionId], 'cursor.loop'),
      'cursor.loop': listed([otherActionId], 'cursor.loop'),
    });

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
    expect(world.calls).toHaveLength(2);
  });

  it('decide reports the proposal as not in the pages it read, with the cursor to continue from, and names the stop that cancelled it, when every page carries another next cursor', async () => {
    const world = decisionWorld(
      (_cursor, listCall) =>
        listCall > 40
          ? listed([otherActionId], null)
          : listed([otherActionId], `cursor.${listCall}`),
      begun,
      ended,
      stoppedAction,
    );

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'not_in_first_pages', actionId, pages: 10, cursor: 'cursor.10' }),
    );
    expect(world.calls).toHaveLength(11);
    expect(result.stderr.endsWith(`${heldAction}\n`)).toBe(true);
    expect(world.proofs).toEqual([]);
  });

  it('decide reads the assignment list from the page the given cursor names', async () => {
    const world = decisionWorld({
      first: listed([otherActionId], 'cursor.page-2'),
      'cursor.10': listed([actionId], null),
    });

    const result = await run(
      ['proposals', 'decide', actionId, '--reject', '--cursor', 'cursor.10'],
      world.client,
    );

    expect(result.exitCode).toBe(0);
    expect(
      world.calls
        .filter((call) => call.operationId === 'authority.proposal-assignments.list')
        .map((call) => call.input),
    ).toEqual([{ limit: 100, cursor: 'cursor.10' }]);
    expect(decideInput(world)).toMatchObject({ actionId, outcome: 'rejected' });
  });

  it('decide treats listed decision material that cannot form a challenge as malformed and never begins one', async () => {
    for (const item of [
      { ...listItem(actionId), planDigest: 'not-a-digest' },
      { ...listItem(actionId), decisionEpoch: '4' },
    ]) {
      const world = decisionWorld({
        first: { kind: 'listed', proposals: [item], unreadable: [], nextCursor: null },
      });

      const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({
          kind: 'command-failed',
          code: 'MALFORMED_RESPONSE',
        }),
      );
      expect(world.calls).toHaveLength(1);
      expect(world.proofs).toEqual([]);
    }
  });

  it('decide says why an emergency stop refused an approval, and that the action must be proposed again', async () => {
    const held = {
      kind: 'emergency_stop',
      restrictionId: `emr_${'5'.repeat(32)}`,
      scopeKey: 'global',
    };
    const world = decisionWorld({ first: listed([actionId], null) }, begun, held);

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client, {
      answer: 'yes',
    });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(held));
    expect(result.stderr.endsWith(`${heldAction}\n`)).toBe(true);
  });

  it('decide sends no decision when an emergency stop already holds the action, and says that it must be proposed again', async () => {
    const world = decisionWorld({ first: listed([actionId], null) }, heldBegin);

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client, {
      answer: 'yes',
    });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(heldBegin));
    expect(result.stderr.endsWith(`${heldAction}\n`)).toBe(true);
    expect(decisionCall(world)).toBeUndefined();
  });

  describe.each([
    ['a stop holds', 'emergency_stop', `${heldAction}\n`],
    [
      'Stendar cannot read enough about',
      'unavailable',
      `Skipped ${actionId}: Stendar cannot read what it needs to offer this approval. Nothing was decided. To reject it, run stendar proposals decide ${actionId} --reject.\n`,
    ],
  ] as const)('a proposal that %s', (_name, approval, sentence) => {
    it('is not approved, and shows no terms to approve, but says why', async () => {
      const world = decisionWorld({ first: listed([actionId], null) }, begunWithout(approval));

      const result = await run(['proposals', 'decide', actionId, '--approve'], world.client, {
        answer: 'yes',
      });

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: approval, actionId }));
      expect(result.stderr.endsWith(sentence)).toBe(true);
      expect(result.stderr).not.toContain(shownMaterial.title);
      expect(decisionCall(world)).toBeUndefined();
    });

    it.each([
      ['--reject', 'rejected'],
      ['--request-changes', 'changes_requested'],
    ])('is still answered with %s', async (flag, outcome) => {
      const world = decisionWorld({ first: listed([actionId], null) }, begunWithout(approval));

      const result = await run(['proposals', 'decide', actionId, flag], world.client, {
        answer: 'yes',
      });

      expect(result.exitCode).toBe(0);
      expect(decideInput(world)).toMatchObject({ actionId, outcome });
    });

    it('is skipped by a review that began it after the list still offered it', async () => {
      const world = reviewWorld([reviewIds[0]], {
        [reviewIds[0]]: { begin: begunWithout(approval, reviewIds[0]) },
      });

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(0);
      expect(operations(world)).toEqual([list, list, begin(reviewIds[0])]);
      expect(JSON.parse(result.stdout)).toMatchObject({
        decided: [],
        skipped: [{ actionId: reviewIds[0], reason: approval }],
      });
    });
  });

  describe('a page that holds a proposal that Stendar cannot read', () => {
    const withoutMaterial = { ...listItem(actionId), material: null, approval: 'unavailable' };
    const page = (
      proposals: readonly unknown[],
      unreadable: readonly { readonly actionId: string | null }[],
    ) => ({ kind: 'listed', proposals, unreadable, nextCursor: null });
    const cannotRead = (id: string) => `Stendar cannot read ${id}. Nothing was decided.\n`;

    it('is listed whole, with what cannot be read, and exits zero', async () => {
      const listing = page(
        [withoutMaterial, listItem(reviewIds[0])],
        [{ actionId: otherActionId }, { actionId: null }],
      );

      const result = await run(['proposals', 'list'], connection(vi.fn(async () => listing)));

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(listing);
    });

    it.each(['--approve', '--reject', '--request-changes'])(
      'decides nothing with %s on the proposal itself, and says that Stendar cannot read it',
      async (flag) => {
        const world = decisionWorld({
          first: page([listItem(otherActionId)], [{ actionId: null }, { actionId }]),
        });

        const result = await run(['proposals', 'decide', actionId, flag], world.client);

        expect(result.exitCode).toBe(2);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'unreadable', actionId }),
        );
        expect(result.stderr).toBe(cannotRead(actionId));
        expect(world.calls.map(({ operationId }) => operationId)).toEqual([list]);
      },
    );

    it('still approves the proposal beside it', async () => {
      const world = decisionWorld({
        first: page([listItem(actionId)], [{ actionId: null }, { actionId: otherActionId }]),
      });

      const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

      expect(result.exitCode).toBe(0);
      expect(decideInput(world)).toMatchObject({ actionId });
    });

    it('is not approved without its terms, and says how to reject it', async () => {
      const world = decisionWorld({ first: page([withoutMaterial], []) }, begunWith(null));

      const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unavailable', actionId }));
      expect(result.stderr).toBe(
        `Skipped ${actionId}: Stendar cannot read what it needs to offer this approval. Nothing was decided. To reject it, run stendar proposals decide ${actionId} --reject.\n`,
      );
      expect(decisionCall(world)).toBeUndefined();
    });

    it.each([
      ['--reject', 'rejected'],
      ['--request-changes', 'changes_requested'],
    ])('is answered with %s without its terms', async (flag, outcome) => {
      const world = decisionWorld({ first: page([withoutMaterial], []) }, begunWith(null));

      const result = await run(['proposals', 'decide', actionId, flag], world.client);

      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(decided(outcome));
      expect(decideInput(world)).toMatchObject({ actionId, outcome });
    });

    it.each([
      ['its challenge begins', { kind: 'unreadable' }, undefined],
      ['its approval arrives', begun, { kind: 'unreadable' }],
    ])(
      'is reported when Stendar can no longer read it once %s',
      async (_when, beginResult, approved) => {
        const world = decisionWorld({ first: listed([actionId], null) }, beginResult, approved);

        const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

        expect(result.exitCode).toBe(2);
        expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unreadable' }));
        expect(result.stderr.endsWith(cannotRead(actionId))).toBe(true);
      },
    );

    it('is named by a review, which asks about every proposal that it can show', async () => {
      const world = reviewWorld([], {}, () =>
        page(
          [listItem(reviewIds[2]), withoutMaterial, listItem(reviewIds[0])],
          [{ actionId: otherActionId }, { actionId: null }],
        ),
      );

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(cannotRead(otherActionId));
      expect(result.stderr).toContain(cannotRead('one more proposal'));
      expect(result.stderr).toContain(
        `\nProposal 2 of 3\nSkipped ${actionId}: Stendar cannot read what it needs to offer this approval. Nothing was decided. To reject it, run stendar proposals decide ${actionId} --reject.\n`,
      );
      expect(operations(world)).toEqual([
        list,
        list,
        begin(reviewIds[0]),
        approve(reviewIds[0]),
        list,
        begin(reviewIds[2]),
        approve(reviewIds[2]),
      ]);
      expect(JSON.parse(result.stdout)).toMatchObject({
        decided: [{ actionId: reviewIds[0] }, { actionId: reviewIds[2] }],
        skipped: [{ actionId, reason: 'unavailable' }],
        stopped: null,
      });
    });

    it('is skipped by a review once its challenge finds it unreadable, and the next one is still decided', async () => {
      const world = reviewWorld([...reviewIds].reverse(), {
        [reviewIds[1]]: { begin: { kind: 'unreadable' } },
      });

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(cannotRead(reviewIds[1]));
      expect(JSON.parse(result.stdout)).toMatchObject({
        decided: [{ actionId: reviewIds[0] }, { actionId: reviewIds[2] }],
        skipped: [{ actionId: reviewIds[1], reason: 'unreadable' }],
        stopped: null,
      });
    });
  });

  it.each([
    ['is no longer listed', [], begun, ended, { kind: 'unknown', actionId }],
    ['ended before its challenge began', [actionId], ended, ended, ended],
    ['ended before its approval arrived', [actionId], begun, ended, ended],
  ])(
    'decide says that an emergency stop is the reason when the action it cancelled %s',
    async (_case, waiting, beginResult, approveResult, printed) => {
      const world = decisionWorld(
        { first: listed(waiting, null) },
        beginResult,
        approveResult,
        stoppedAction,
      );

      const result = await run(['proposals', 'decide', actionId, '--approve'], world.client, {
        answer: 'yes',
      });

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(printed));
      expect(result.stderr.endsWith(`${heldAction}\n`)).toBe(true);
    },
  );

  it('decide prints the request ID of the answer it reports, not of the look that explains it', async () => {
    const world = decisionWorld({ first: listed([actionId], null) }, ended, ended, stoppedAction);
    const sent = () => `req_${String(world.calls.length).padStart(32, '0')}`;

    const result = await run(['proposals', 'decide', actionId, '--reject'], {
      ...world.client,
      lastRequestId: sent,
    });

    expect(world.calls.map((call) => call.operationId)).toEqual([
      'authority.proposal-assignments.list',
      'authority.proposal-decision.begin',
      readAction,
    ]);
    expect(JSON.parse(result.stdout)).toEqual({
      requestId: `req_${'2'.padStart(32, '0')}`,
      result: ended,
    });
  });

  it.each([
    ['ended for another reason', { kind: 'visible', action: { terminalCause: 'plan_expired' } }],
    ['cannot be read', new Error('the daemon did not answer')],
  ])('decide keeps its answer and names no stop when the action %s', async (_case, stored) => {
    const world = decisionWorld({ first: listed([], null) }, begun, ended, stored);

    const result = await run(['proposals', 'decide', actionId, '--reject'], world.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown', actionId }));
    expect(result.stderr).not.toContain('emergency stop');
  });

  it('decide prints a stale begin result and exits two without signing or deciding', async () => {
    const stale = { kind: 'action_stale', actionId, version: 4, state: 'cancelled' };
    const world = decisionWorld({ first: listed([actionId], null) }, stale);

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(stale));
    expect(world.calls.map((call) => call.operationId)).toEqual([
      'authority.proposal-assignments.list',
      'authority.proposal-decision.begin',
      readAction,
    ]);
    expect(world.signatures).toEqual([]);
  });

  it.each([{ kind: 'challenge_limit' }, { kind: 'material_changed' }] as const)(
    'decide prints the $kind refusal of its begin and exits two without signing or deciding',
    async (refusal) => {
      const world = decisionWorld({ first: listed([actionId], null) }, refusal);

      const result = await run(['proposals', 'decide', actionId, '--reject'], world.client);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(refusal));
      expect(world.signatures).toEqual([]);
      expect(decisionCall(world)).toBeUndefined();
    },
  );

  it('decide treats a begun result without its expectations as malformed and never decides', async () => {
    const world = decisionWorld(
      { first: listed([actionId], null) },
      { ...begun, expected: { actionVersion: 6, planDigest } },
    );

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(3);
    expect(result.stdout).not.toContain(challenge);
    expect(world.calls).toHaveLength(2);
    expect(world.signatures).toEqual([]);
  });

  it('decide prints a refused decision with rejection status', async () => {
    const world = decisionWorld({ first: listed([actionId], null) });
    world.invoke.mockImplementation(async (operationId: string, input?: unknown) => {
      world.calls.push({ operationId, input });
      if (operationId === 'authority.proposal-assignments.list') return listed([actionId], null);
      if (operationId === 'authority.proposal-decision.begin') return begun;
      return { kind: 'challenge_expired' };
    });

    const result = await run(['proposals', 'decide', actionId, '--reject'], world.client);

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'challenge_expired' }));
  });

  it('decide --approve shows the begun decision material on the terminal before it approves', async () => {
    const world = decisionWorld({ first: listed([actionId], null) });

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(0);
    const shown = result.stderr.slice(0, result.stderr.indexOf(approvalPrompt));
    expect(shown).toContain('Proposed action');
    expect(shown).toContain(`Action ID: "${actionId}"`);
    expect(shown).toContain('Title: "Buy 0.1 BTC"');
    expect(shown).toContain('Account: "venue-account-1"');
    expect(shown).toContain('Amount: "0.1 BTC"');
    expect(shown).toContain('Consequences: Debits the venue account.');
    expect(shown).toContain('Fees: Venue fee applies.');
    expect(shown).toContain('Expiry: ends ');
    expect(decisionCall(world)?.operationId).toBe('authority.proposal-decision.approve');
  });

  it('decide --approve pages long decision material and shows every line before the approval prompt', async () => {
    const material: DecisionMaterial = {
      ...shownMaterial,
      lines: Array.from({ length: 32 }, (_, index) => ({
        label: `Line ${String(index + 1)}`,
        value: `value ${String(index + 1)}`,
        disclosureClass: 'terms' as const,
      })),
    };
    const world = decisionWorld(
      { first: listed([actionId], null, material) },
      begunWith(promptFor(material)),
    );

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(nextPagePrompt);
    const shown = result.stderr.slice(0, result.stderr.indexOf(approvalPrompt));
    for (const line of material.lines) expect(shown).toContain(`${line.label}: "${line.value}"`);
    expect(decisionCall(world)?.operationId).toBe('authority.proposal-decision.approve');
  });

  it('decide --approve declines and decides nothing when the terminal is too small for a page of the proposal', async () => {
    const world = decisionWorld(
      { first: listed([actionId], null) },
      begunWith(promptFor(shownMaterial)),
    );

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client, {
      answer: 'yes',
      screen: { rows: 3, columns: 20 },
    });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      'The proposal was not approved. The terminal is too small to show a page of the terms with its prompt.',
    );
    expect(decisionCall(world)).toBeUndefined();
  });

  it('decide --approve escapes control characters in the decision material', async () => {
    const material: DecisionMaterial = {
      ...shownMaterial,
      title: 'Buy\nEffect: allow \u001b[2J',
      consequences: 'Debits\r\nApproved.',
    };
    const world = decisionWorld(
      { first: listed([actionId], null, material) },
      begunWith(promptFor(material)),
    );

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('Title: "Buy\\nEffect: allow \\u001b[2J"');
    expect(result.stderr).toContain('Consequences: Debits\\r\\nApproved.');
    expect(result.stderr).not.toContain('\u001b');
  });

  it('decide --approve declines when the person types anything but yes, and decides nothing', async () => {
    const world = decisionWorld({ first: listed([actionId], null) });

    const result = await run(['proposals', 'decide', actionId, '--approve'], world.client, {
      answer: 'no',
    });

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      result: { kind: 'proposals-decide-declined', actionId },
    });
    expect(decisionCall(world)).toBeUndefined();
    expect(world.signatures).toEqual([]);
  });

  it.each([
    [
      'a piped yes',
      { answer: 'yes', stdinIsTTY: false },
      'A person must approve it at a terminal.',
    ],
    ['redirected stderr', { answer: 'yes', stderrIsTTY: false }, 'Keep stderr on the terminal'],
  ] as const)(
    'decide --approve with %s declines with exit two before listing or beginning a challenge',
    async (_case, terminal, advice) => {
      const world = decisionWorld({ first: listed([actionId], null) });

      const result = await run(
        ['proposals', 'decide', actionId, '--approve'],
        world.client,
        terminal,
      );

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        result: { kind: 'proposals-decide-declined', actionId },
      });
      expect(result.stderr).toContain(`The proposal was not approved. `);
      expect(result.stderr).toContain(advice);
      expect(world.calls).toEqual([]);
    },
  );

  it.each(['--reject', '--request-changes'])(
    'decide %s declines without a terminal',
    async (flag) => {
      const world = decisionWorld({ first: listed([actionId], null) });

      const result = await run(['proposals', 'decide', actionId, flag], world.client, {
        answer: '',
        stdinIsTTY: false,
        stderrIsTTY: false,
      });

      expect(result.exitCode).toBe(0);
      expect(decisionCall(world)?.operationId).toBe('authority.proposal-decision.decline');
    },
  );

  const listedWith = (fields: Partial<ReturnType<typeof listItem>>) => ({
    ...listed([actionId], null),
    proposals: [{ ...listItem(actionId), ...fields }],
  });

  it.each([
    [
      'names another action',
      listed([actionId], null),
      begunWith({ ...promptFor(shownMaterial), requestId: otherActionId }),
    ],
    [
      'names another plan',
      listed([actionId], null),
      begunWith({ ...promptFor(shownMaterial), revisionDigest: otherDigest }),
    ],
    [
      'comes with a challenge for another plan',
      listed([actionId], null),
      { ...begun, expected: { ...begun.expected, planDigest: otherDigest } },
    ],
    ['names another plan than the listed proposal', listedWith({ planDigest: otherDigest }), begun],
    [
      'shows other material than the listed proposal binds',
      listedWith({ materialDigest: otherDigest }),
      begun,
    ],
    [
      'carries material that does not match its digest',
      listed([actionId], null),
      begunWith({
        ...promptFor(shownMaterial),
        material: { ...shownMaterial, title: 'Sell 0.1 BTC' },
      }),
    ],
    ['is missing', listed([actionId], null), begunWith(undefined)],
  ])(
    'decide --approve treats a begun prompt that %s as malformed and decides nothing',
    async (_case, first, begunResult) => {
      const world = decisionWorld({ first }, begunResult);

      const result = await run(['proposals', 'decide', actionId, '--approve'], world.client);

      expect(result.exitCode).toBe(3);
      expect(result.stderr).not.toContain(approvalPrompt);
      expect(decisionCall(world)).toBeUndefined();
    },
  );

  it('review refuses --automation and --secret-fd with one stderr line and exit two before connecting', async () => {
    for (const flags of [['--automation'], ['--secret-fd', '3']]) {
      const result = await parseWithoutConnecting(['proposals', 'review', ...flags]);

      expect(result.exitCode).toBe(2);
      expect(result.connected).not.toHaveBeenCalled();
      expect(result.stderr).toContain(
        'proposals review reads the login passphrase and every answer at a terminal. Run it at a terminal without --secret-fd.',
      );
    }
  });

  it.each([
    [
      'a piped stdin',
      { answer: 'yes', stdinIsTTY: false },
      'A person must approve it at a terminal.',
    ],
    ['redirected stderr', { answer: 'yes', stderrIsTTY: false }, 'Keep stderr on the terminal'],
  ] as const)(
    'review with %s declines with exit two before listing or beginning a challenge',
    async (_case, terminal, advice) => {
      const world = reviewWorld([reviewIds[0]]);

      const result = await run(['proposals', 'review'], world.client, terminal);

      expect(result.exitCode).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        result: { kind: 'proposals-review-declined' },
      });
      expect(result.stderr).toContain('Nothing was decided. ');
      expect(result.stderr).toContain(advice);
      expect(world.calls).toEqual([]);
    },
  );

  it('review logs in once and decides three proposals, oldest first, each with its own answer, challenge, and signed proof', async () => {
    const world = reviewWorld([...reviewIds].reverse());

    const result = await run(['proposals', 'review'], world.client, {
      answer: '',
      reviewAnswers: ['yes', 'reject', 'changes'],
    });

    expect(result.exitCode).toBe(0);
    expect(result.connects).toBe(1);
    expect(operations(world)).toEqual([
      list,
      list,
      begin(reviewIds[0]),
      approve(reviewIds[0]),
      list,
      begin(reviewIds[1]),
      decline(reviewIds[1]),
      list,
      begin(reviewIds[2]),
      decline(reviewIds[2]),
    ]);
    expect(
      world.calls
        .filter((call) => call.operationId === 'authority.proposal-decision.begin')
        .map((call) => call.input),
    ).toMatchObject(reviewIds.map((id) => ({ actionId: id })));
    const decisions = world.calls.filter(
      (call) =>
        call.operationId === 'authority.proposal-decision.approve' ||
        call.operationId === 'authority.proposal-decision.decline',
    );
    expect(decisions.map((call) => call.input)).toEqual(
      reviewIds.map((id, index) => ({
        actionId: id,
        expectedActionVersion: 6,
        expectedPlanDigest: planDigest,
        expectedAssignmentVersion: 8,
        ...(index === 0
          ? { pinPolicyRevision: false, approvalValidity: null }
          : { outcome: index === 1 ? 'rejected' : 'changes_requested' }),
        sessionId: 'session-1',
        challengeId: `challenge-${id}`,
        challenge,
        signature: 'decision-signature',
      })),
    );
    expect(world.proofs).toHaveLength(3);
    expect(new Set(world.proofs.map((proof) => proof.requestId)).size).toBe(3);
    expect(world.signatures).toEqual(
      reviewIds.map((id) => ({
        challengeId: `challenge-${id}`,
        challenge,
        operation: 'authority.proposal-decision.decide',
        materialVersions: proposalDecisionChallengeMaterial({
          actionId: id,
          actionVersion: 3,
          planDigest,
          materialDigest: decisionMaterialDigest(shownMaterial),
          assignmentVersion: 2,
          decisionEpoch: 4,
          humanAuthorityEpoch: 5,
        }),
      })),
    );
    expect(result.stderr.split(reviewPrompt)).toHaveLength(4);
    expect(result.stderr).toContain(`Approved ${reviewIds[0]}.\n`);
    expect(result.stderr).toContain(`Rejected ${reviewIds[1]}.\n`);
    expect(result.stderr).toContain(`Requested changes to ${reviewIds[2]}.\n`);
    expect(result.stderr).toContain('Decided 3 of 3 proposals.\n');
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'reviewed',
      decided: [
        { actionId: reviewIds[0], outcome: 'approved_once' },
        { actionId: reviewIds[1], outcome: 'rejected' },
        { actionId: reviewIds[2], outcome: 'changes_requested' },
      ],
      skipped: [],
      stopped: null,
      more: false,
    });
  });

  it('review sends each of three approvals with the challenge begun for that proposal and no other', async () => {
    const world = reviewWorld([...reviewIds].reverse());

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(0);
    const approvals = world.calls.filter(
      (call) => call.operationId === 'authority.proposal-decision.approve',
    );
    expect(
      approvals.map((call) => {
        const input = call.input as { readonly actionId: string; readonly challengeId: string };
        return [input.actionId, input.challengeId];
      }),
    ).toEqual(reviewIds.map((id) => [id, `challenge-${id}`]));
  });

  it.each([
    ['Enter', ''],
    ['an answer it does not know', 'maybe'],
    ['no', 'no'],
  ])(
    'review skips a proposal answered with %s, begins no challenge for it, and moves to the next',
    async (_case, typed) => {
      const world = reviewWorld([reviewIds[1], reviewIds[0]]);

      const result = await run(['proposals', 'review'], world.client, {
        answer: '',
        reviewAnswers: [typed, 'yes'],
      });

      expect(result.exitCode).toBe(0);
      expect(operations(world)).toEqual([list, list, begin(reviewIds[1]), approve(reviewIds[1])]);
      expect(world.signatures).toHaveLength(1);
      expect(result.stderr).toContain(`Skipped ${reviewIds[0]}. Nothing was decided.\n`);
      expect(JSON.parse(result.stdout)).toMatchObject({
        decided: [{ actionId: reviewIds[1], outcome: 'approved_once' }],
        skipped: [{ actionId: reviewIds[0], reason: 'skipped' }],
        stopped: null,
      });
    },
  );

  it('review skips nine proposals in a row without beginning a single decision challenge', async () => {
    const ids = Array.from({ length: 9 }, (_, index) => `act_${String(index + 1).repeat(32)}`);
    const world = reviewWorld(ids);

    const result = await run(['proposals', 'review'], world.client, { answer: '' });

    expect(result.exitCode).toBe(0);
    expect(operations(world)).toEqual([list]);
    expect(JSON.parse(result.stdout)).toMatchObject({ decided: [], stopped: null });
    expect(JSON.parse(result.stdout)).toHaveProperty('skipped.length', 9);
  });

  it.each([
    [
      'interrupts the answer',
      '\u0003',
      'The review stopped at your answer. Ctrl-C, Ctrl-D, or no at a page prompt stops it.',
      'stopped_by_person',
    ],
    [
      'types an answer longer than the answers it takes',
      'rejected',
      unshownAnswerText,
      'answer-not-shown',
    ],
  ])(
    'review stops when the person %s, says how many it decided and why, and decides nothing more',
    async (_case, typed, why, stopped) => {
      const world = reviewWorld([...reviewIds].reverse());

      const result = await run(['proposals', 'review'], world.client, {
        answer: '',
        reviewAnswers: ['yes', typed],
      });

      expect(result.exitCode).toBe(2);
      expect(operations(world)).toEqual([list, list, begin(reviewIds[0]), approve(reviewIds[0])]);
      expect(result.stderr).toContain(
        `Stopped after deciding 1 of 3 proposals. Nothing more was decided. ${why}\n`,
      );
      expect(JSON.parse(result.stdout)).toMatchObject({
        result: {
          decided: [{ actionId: reviewIds[0], outcome: 'approved_once' }],
          stopped,
        },
      });
    },
  );

  it('review says how many it decided when a later request fails, and decides nothing more', async () => {
    const world = reviewWorld([...reviewIds].reverse(), {
      [reviewIds[1]]: { begin: new Error('the daemon refused the request') },
    });

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(3);
    expect(operations(world)).toEqual([
      list,
      list,
      begin(reviewIds[0]),
      approve(reviewIds[0]),
      list,
      begin(reviewIds[1]),
    ]);
    expect(result.stderr).toContain(
      `Stopped after deciding 1 of 3 proposals. Nothing more was decided. The request for ${reviewIds[1]} failed.\n`,
    );
  });

  it('review skips a proposal whose assignment changed after its terms were shown, begins no challenge for it, and decides the next one', async () => {
    const changed = { ...listItem(reviewIds[0]), assignmentVersion: 3 };
    const world = reviewWorld([reviewIds[1], reviewIds[0]], {}, (_cursor, listCall) =>
      listCall === 1
        ? listedFor([reviewIds[1], reviewIds[0]], null)
        : {
            kind: 'listed',
            proposals: [listItem(reviewIds[1]), changed],
            unreadable: [],
            nextCursor: null,
          },
    );

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(0);
    expect(operations(world)).toEqual([
      list,
      list,
      `${readAction} ${reviewIds[0]}`,
      list,
      begin(reviewIds[1]),
      approve(reviewIds[1]),
    ]);
    expect(result.stderr).toContain(
      `Skipped ${reviewIds[0]}: it changed or ended after its terms were shown. Nothing was decided.\n`,
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      decided: [{ actionId: reviewIds[1], outcome: 'approved_once' }],
      skipped: [{ actionId: reviewIds[0], reason: 'changed' }],
    });
  });

  it('review skips a proposal that left the list after its terms were shown and begins no challenge for it', async () => {
    const world = reviewWorld([reviewIds[0]], {}, (_cursor, listCall) =>
      listCall === 1 ? listedFor([reviewIds[0]], null) : listedFor([], null),
    );

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(0);
    expect(operations(world)).toEqual([list, list, `${readAction} ${reviewIds[0]}`]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      skipped: [{ actionId: reviewIds[0], reason: 'changed' }],
    });
  });

  it('review treats a begun prompt that carries other material than the terms it showed as malformed, and sends no decision', async () => {
    const other = { ...shownMaterial, title: 'Sell 0.1 BTC' };
    const world = reviewWorld([reviewIds[0]], {
      [reviewIds[0]]: {
        begin: {
          ...begunWith({ ...promptFor(other), requestId: reviewIds[0] }),
          challengeId: `challenge-${reviewIds[0]}`,
        },
      },
    });

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(3);
    expect(operations(world)).toEqual([list, list, begin(reviewIds[0])]);
    expect(world.signatures).toEqual([]);
    expect(result.stderr).toContain(
      `Stopped after deciding 0 of 1 proposals. Nothing more was decided. The daemon's answer for ${reviewIds[0]} was malformed.\n`,
    );
  });

  it.each([
    [
      'emergency_stop',
      `Nothing was decided for ${reviewIds[1]}. ${heldAction} To reject it, run stendar proposals decide ${reviewIds[1]} --reject.\n`,
    ],
    [
      'unavailable',
      `Skipped ${reviewIds[1]}: Stendar cannot read what it needs to offer this approval. Nothing was decided. To reject it, run stendar proposals decide ${reviewIds[1]} --reject.\n`,
    ],
  ])(
    'review asks for no answer on a proposal whose approval is listed as %s, says why, and still asks about the others',
    async (approval, line) => {
      const newestFirst = [...reviewIds].reverse();
      const proposals = newestFirst.map((id) => ({
        ...listItem(id),
        approval: id === reviewIds[1] ? approval : 'offered',
      }));
      const world = reviewWorld(newestFirst, {}, () => ({
        kind: 'listed',
        proposals,
        unreadable: [],
        nextCursor: null,
      }));

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(`\nProposal 2 of 3\n${line}`);
      expect(operations(world)).toEqual([
        list,
        list,
        begin(reviewIds[0]),
        approve(reviewIds[0]),
        list,
        begin(reviewIds[2]),
        approve(reviewIds[2]),
      ]);
      expect(JSON.parse(result.stdout)).toMatchObject({
        decided: [{ actionId: reviewIds[0] }, { actionId: reviewIds[2] }],
        skipped: [{ actionId: reviewIds[1], reason: approval }],
        stopped: null,
      });
    },
  );

  const heldAnswers: Readonly<Record<string, readonly string[]>> = {
    'proposal-review': ['proposals', 'review'],
    'proposal-approve': ['proposals', 'decide', actionId, '--approve'],
  };

  it('asks for no approval of work that a stop holds, at any prompt that can approve a proposal', async () => {
    const promptsForProposals = consentSites.filter(({ route }) =>
      route.some(
        ({ file, scope }) =>
          file === 'integration/curated-proposals.ts' ||
          scope === 'answerProposal' ||
          scope === 'confirmProposalApproval',
      ),
    );
    expect(promptsForProposals.map(({ site }) => site).toSorted()).toEqual(
      Object.keys(heldAnswers).toSorted(),
    );

    for (const argv of Object.values(heldAnswers)) {
      const world = decisionWorld(
        {
          first: {
            kind: 'listed',
            proposals: [{ ...listItem(actionId), approval: 'emergency_stop' }],
            unreadable: [],
            nextCursor: null,
          },
        },
        heldBegin,
      );

      const result = await run(argv, world.client, { answer: 'yes' });

      expect(result.stderr).toContain(heldAction);
      expect(result.stderr).not.toContain(shownMaterial.title);
      expect(decisionCall(world)).toBeUndefined();
    }
  });

  it.each([undefined, 'granted'])(
    'review shows nothing for approval when the list answers %s for whether it is offered',
    async (approval) => {
      const world = reviewWorld([reviewIds[0]], {}, () => ({
        kind: 'listed',
        proposals: [{ ...listItem(reviewIds[0]), approval }],
        unreadable: [],
        nextCursor: null,
      }));

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(3);
      expect(operations(world)).toEqual([list]);
    },
  );

  it.each([
    ['its begin finds the assignment stale', 'begin', { kind: 'assignment_stale' }, 'changed'],
    ['its begin no longer finds it', 'begin', { kind: 'unknown' }, 'changed'],
    [
      'its approval finds the action changed',
      'approve',
      { kind: 'action_stale', actionId: reviewIds[1], version: 9, state: 'cancelled' },
      'changed',
    ],
    [
      'its challenge expired before the approval arrived',
      'approve',
      { kind: 'challenge_expired' },
      'expired',
    ],
    [
      'an emergency stop holds it',
      'approve',
      { kind: 'emergency_stop', restrictionId: `emr_${'5'.repeat(32)}`, scopeKey: 'global' },
      'emergency_stop',
    ],
    [
      'an emergency stop already holds it when its challenge would begin',
      'begin',
      { kind: 'emergency_stop', action: { ...heldBegin.action, actionId: reviewIds[1] } },
      'emergency_stop',
    ],
    [
      'an emergency stop cancelled it before its approval arrived',
      'approve',
      { kind: 'action_stale', actionId: reviewIds[1], version: 9, state: 'cancelled' },
      'emergency_stop',
      stoppedAction,
    ],
  ] as const)(
    'review skips a proposal when %s, says so, and still decides the next one',
    async (_case, step, answer, reason, stored?: unknown) => {
      const world = reviewWorld([...reviewIds].reverse(), {
        [reviewIds[1]]: { [step]: answer, stored },
      });

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain(
        {
          changed: `Skipped ${reviewIds[1]}: it changed or ended after its terms were shown. Nothing was decided.\n`,
          expired: `Skipped ${reviewIds[1]}: its decision challenge expired before the decision arrived. Nothing was decided.\n`,
          emergency_stop: `Nothing was decided for ${reviewIds[1]}. ${heldAction}\n`,
        }[reason],
      );
      expect(JSON.parse(result.stdout)).toMatchObject({
        decided: [
          { actionId: reviewIds[0], outcome: 'approved_once' },
          { actionId: reviewIds[2], outcome: 'approved_once' },
        ],
        skipped: [{ actionId: reviewIds[1], reason }],
        stopped: null,
      });
    },
  );

  it.each([
    [
      'a decided result for another action',
      { ...decided('approved_once'), actionId: reviewIds[2] },
    ],
    ['an answer of an unknown kind', { kind: 'surprise' }],
  ])(
    'review says the outcome is unknown and names the check when the daemon answers a sent decision with %s',
    async (_case, answer) => {
      const world = reviewWorld([...reviewIds].reverse(), { [reviewIds[1]]: { approve: answer } });

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(3);
      expect(operations(world)).not.toContain(begin(reviewIds[2]));
      expect(result.stderr).toContain(
        `Stopped after deciding 1 of 3 proposals. The daemon's answer to the decision for ${reviewIds[1]} was malformed, so whether it was decided is unknown. Run stendar actions show ${reviewIds[1]} to check it. No later proposal was decided.\n`,
      );
      expect(result.stderr).not.toContain('Nothing more was decided');
    },
  );

  it.each([
    ['its begin', 'begin'],
    ['its approval', 'approve'],
  ] as const)(
    'review stops without saying the session ended when the daemon answers authentication_required at %s, says how many it decided, and decides nothing more',
    async (_case, step) => {
      const world = reviewWorld([...reviewIds].reverse(), {
        [reviewIds[1]]: { [step]: { kind: 'authentication_required' } },
      });

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(2);
      expect(world.calls.map((call) => call.actionId)).not.toContain(reviewIds[2]);
      expect(result.stderr).toContain(
        'Stopped after deciding 1 of 3 proposals. Nothing more was decided. The daemon refused the decision challenge for the next proposal. Your login session may have ended. Run stendar proposals review again to decide the rest.\n',
      );
      expect(JSON.parse(result.stdout)).toHaveProperty('result', {
        kind: 'reviewed',
        decided: [{ actionId: reviewIds[0], outcome: 'approved_once' }],
        skipped: [],
        stopped: 'authentication_required',
        more: false,
      });
    },
  );

  it('review stops and says the open decision challenges reached their limit, and decides nothing more', async () => {
    const world = reviewWorld([...reviewIds].reverse(), {
      [reviewIds[1]]: { begin: { kind: 'challenge_limit' } },
    });

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(2);
    expect(world.calls.map((call) => call.actionId)).not.toContain(reviewIds[2]);
    expect(result.stderr).toContain(
      'Stopped after deciding 1 of 3 proposals. Nothing more was decided. The daemon already holds 8 decision challenges open for you, so it began none for the next proposal. They expire within 2 minutes. Run stendar proposals review again to decide the rest.\n',
    );
    expect(JSON.parse(result.stdout)).toHaveProperty('result', {
      kind: 'reviewed',
      decided: [{ actionId: reviewIds[0], outcome: 'approved_once' }],
      skipped: [],
      stopped: 'challenge_limit',
      more: false,
    });
  });

  it('review stops and says the daemon holds every challenge it has room for, and decides nothing more', async () => {
    const world = reviewWorld([...reviewIds].reverse(), {
      [reviewIds[1]]: { begin: { kind: 'challenge_capacity' } },
    });

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(2);
    expect(world.calls.map((call) => call.actionId)).not.toContain(reviewIds[2]);
    expect(result.stderr).toContain(
      'Stopped after deciding 1 of 3 proposals. Nothing more was decided. The daemon is holding every decision challenge it has room for, across everyone who decides here, so it began none for the next proposal. They expire within 2 minutes. Run stendar proposals review again to decide the rest.\n',
    );
    expect(JSON.parse(result.stdout)).toHaveProperty('result', {
      kind: 'reviewed',
      decided: [{ actionId: reviewIds[0], outcome: 'approved_once' }],
      skipped: [],
      stopped: 'challenge_capacity',
      more: false,
    });
  });

  it('review stops when a begin reports changed material although the proposal it read again had not changed', async () => {
    const world = reviewWorld([...reviewIds].reverse(), {
      [reviewIds[1]]: { begin: { kind: 'material_changed' } },
    });

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain(
      'Check that stendar and the daemon are the same version, then run stendar proposals review again.',
    );
    expect(JSON.parse(result.stdout)).toMatchObject({
      result: {
        decided: [{ actionId: reviewIds[0], outcome: 'approved_once' }],
        skipped: [],
        stopped: 'material_disagreement',
      },
    });
  });

  it('review skips a proposal whose begin reports changed material when reading it again shows it changed, and decides the rest', async () => {
    const newestFirst = [...reviewIds].reverse();
    const world = reviewWorld(
      newestFirst,
      { [reviewIds[1]]: { begin: { kind: 'material_changed' } } },
      (_cursor, listCall) =>
        listedFor(
          listCall === 4 ? newestFirst.filter((id) => id !== reviewIds[1]) : newestFirst,
          null,
        ),
    );

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'reviewed',
      decided: [
        { actionId: reviewIds[0], outcome: 'approved_once' },
        { actionId: reviewIds[2], outcome: 'approved_once' },
      ],
      skipped: [{ actionId: reviewIds[1], reason: 'changed' }],
      stopped: null,
      more: false,
    });
  });

  const sessionRejected = new ClientProtocolError({
    status: 401,
    code: 'AUTHENTICATION_REJECTED',
    message: 'authentication was rejected',
    origin: 'daemon',
  });

  it.each([
    ['its check before the decision', 'list', sessionRejected],
    ['its begin', 'begin', sessionRejected],
    ['its approval', 'approve', sessionRejected],
    ['the lookup before its approval', 'approve', new LookupFailed(sessionRejected)],
  ] as const)(
    'review stops when the daemon rejects the session at %s, says how many it decided, and decides nothing more',
    async (_case, step, rejection) => {
      const newestFirst = [...reviewIds].reverse();
      const world = reviewWorld(
        newestFirst,
        step === 'list' ? {} : { [reviewIds[1]]: { [step]: rejection } },
        (_cursor, listCall) => {
          if (step === 'list' && listCall === 3) throw rejection;
          return listedFor(newestFirst, null);
        },
      );

      const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

      expect(result.exitCode).toBe(2);
      expect(world.calls.map((call) => call.actionId)).not.toContain(reviewIds[2]);
      expect(result.stderr).toContain(
        'Stopped after deciding 1 of 3 proposals. Nothing more was decided. The daemon did not accept your login session, so it has likely ended. Run stendar proposals review again to decide the rest.\n',
      );
      expect(JSON.parse(result.stdout)).toHaveProperty('result', {
        kind: 'reviewed',
        decided: [{ actionId: reviewIds[0], outcome: 'approved_once' }],
        skipped: [],
        stopped: 'session_rejected',
        more: false,
      });
    },
  );

  it('review walks every page oldest first', async () => {
    const world = reviewWorld(
      [],
      {},
      {
        first: listedFor([reviewIds[2]], 'page.2'),
        'page.2': listedFor([reviewIds[1], reviewIds[0]], null),
      },
    );

    const result = await run(['proposals', 'review'], world.client, { answer: '' });

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      skipped: reviewIds.map((actionId) => ({ actionId })),
    });
  });

  it('review treats a repeated next cursor as malformed and shows no terms', async () => {
    const world = reviewWorld(
      [],
      {},
      {
        first: listedFor([reviewIds[0]], 'page.2'),
        'page.2': listedFor([reviewIds[1]], 'page.2'),
      },
    );

    const result = await run(['proposals', 'review'], world.client, { answer: '' });

    expect(result.exitCode).toBe(3);
    expect(result.stderr).not.toContain(reviewPrompt);
  });

  it('review stops its check before a decision at the page that holds the proposal', async () => {
    const world = reviewWorld([reviewIds[0]], {}, (_cursor, listCall) =>
      listCall === 1
        ? listedFor([reviewIds[0]], null)
        : listCall === 2
          ? listedFor([reviewIds[0]], 'page.2')
          : {
              kind: 'listed',
              proposals: [{ ...listItem(reviewIds[1]), materialDigest: otherDigest }],
              unreadable: [],
              nextCursor: null,
            },
    );

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(result.exitCode).toBe(0);
    expect(operations(world)).toEqual([list, list, begin(reviewIds[0]), approve(reviewIds[0])]);
  });

  it('review reports a refused check before a decision, says how many it decided, and decides nothing more', async () => {
    const world = reviewWorld([reviewIds[1], reviewIds[0]], {}, (_cursor, listCall) =>
      listCall === 3 ? { kind: 'invalid_request' } : listedFor([reviewIds[1], reviewIds[0]], null),
    );

    const result = await run(['proposals', 'review'], world.client, { answer: 'yes' });

    expect(operations(world)).toEqual([
      list,
      list,
      begin(reviewIds[0]),
      approve(reviewIds[0]),
      list,
    ]);
    expect(result.stderr).toContain(
      `Stopped after deciding 1 of 2 proposals. Nothing more was decided. The daemon refused to read your assignments for ${reviewIds[1]}.\n`,
    );
    expect(result.stdout).toContain('invalid_request');
  });

  it('review takes no answer typed ahead for the next proposal, which waits for its own answer', async () => {
    const world = reviewWorld([reviewIds[1], reviewIds[0]]);

    const result = await run(['proposals', 'review'], world.client, {
      answer: '',
      reviewAnswers: ['yes\nyes', ''],
    });

    expect(result.exitCode).toBe(0);
    expect(operations(world)).toEqual([list, list, begin(reviewIds[0]), approve(reviewIds[0])]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      decided: [{ actionId: reviewIds[0], outcome: 'approved_once' }],
      skipped: [{ actionId: reviewIds[1], reason: 'skipped' }],
    });
  });

  it('review treats listed material that does not match its digest as malformed before it shows any terms', async () => {
    const world = reviewWorld(
      [],
      {},
      {
        first: {
          kind: 'listed',
          proposals: [{ ...listItem(reviewIds[0]), materialDigest: otherDigest }],
          unreadable: [],
          nextCursor: null,
        },
      },
    );

    const result = await run(['proposals', 'review'], world.client);

    expect(result.exitCode).toBe(3);
    expect(result.stderr).not.toContain(reviewPrompt);
    expect(operations(world)).toEqual([list]);
  });

  it('review reads at most ten pages, walks what it read, and says that more proposals wait', async () => {
    const pages = Object.fromEntries(
      Array.from({ length: 11 }, (_, page) => [
        page === 0 ? 'first' : `page.${page}`,
        listedFor([`act_${page.toString(16).padStart(32, '0')}`], `page.${page + 1}`),
      ]),
    );
    const world = reviewWorld([], {}, pages);

    const result = await run(['proposals', 'review'], world.client, { answer: '' });

    expect(result.exitCode).toBe(0);
    expect(operations(world)).toEqual(Array.from({ length: 10 }, () => list));
    expect(JSON.parse(result.stdout)).toMatchObject({ more: true });
    expect(result.stderr).toContain(
      'More proposals wait than one run reads. Run stendar proposals review again for the rest.',
    );
  });

  it('review says that no proposals wait and exits zero when the list is empty', async () => {
    const world = reviewWorld([]);

    const result = await run(['proposals', 'review'], world.client);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('No proposals wait for your decision.\n');
    expect(JSON.parse(result.stdout)).toEqual({
      kind: 'reviewed',
      decided: [],
      skipped: [],
      stopped: null,
      more: false,
    });
  });

  it('retry-routing retries against the action version it just read and exits zero on assigned', async () => {
    const assigned = {
      kind: 'assigned',
      actionId,
      version: 2,
      state: 'awaiting_approval',
      assignmentVersion: 1,
    };
    const calls: { readonly operationId: string; readonly input: unknown }[] = [];
    const invoke = vi.fn(async (operationId: string, input?: unknown) => {
      calls.push({ operationId, input });
      return operationId === 'action.read'
        ? { kind: 'visible', action: { id: actionId, version: 2, state: 'awaiting_approval' } }
        : assigned;
    });

    const result = await run(['proposals', 'retry-routing', actionId], connection(invoke));

    expect(calls).toEqual([
      { operationId: 'action.read', input: { actionId } },
      {
        operationId: 'authority.proposal-routing.retry',
        input: { actionId, expectedActionVersion: 2 },
      },
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(assigned);
  });

  it('retry-routing exits zero when an assignment already exists', async () => {
    const exists = { kind: 'assignment-exists', actionId, version: 2, state: 'awaiting_approval' };
    const invoke = vi.fn(async (operationId: string) =>
      operationId === 'action.read'
        ? { kind: 'visible', action: { id: actionId, version: 2, state: 'awaiting_approval' } }
        : exists,
    );

    const result = await run(['proposals', 'retry-routing', actionId], connection(invoke));

    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(exists);
  });

  it('retry-routing says that an emergency stop is why nobody is asked', async () => {
    const held = { kind: 'emergency_stop', actionId, version: 2, state: 'awaiting_approval' };
    const invoke = vi.fn(async (operationId: string) =>
      operationId === 'action.read'
        ? { kind: 'visible', action: { id: actionId, version: 2, state: 'awaiting_approval' } }
        : held,
    );

    const result = await run(['proposals', 'retry-routing', actionId], connection(invoke));

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope(held));
    expect(result.stderr).toContain('Because of an emergency stop, this action never starts');
  });

  it('retry-routing says that Stendar cannot read the action it was asked to route', async () => {
    const invoke = vi.fn(async (operationId: string) =>
      operationId === 'action.read'
        ? { kind: 'visible', action: { id: actionId, version: 2, state: 'awaiting_approval' } }
        : { kind: 'unreadable' },
    );

    const result = await run(['proposals', 'retry-routing', actionId], connection(invoke));

    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unreadable' }));
    expect(result.stderr).toContain(`Stendar cannot read ${actionId}. Nothing was decided.`);
  });

  it('retry-routing prints an unknown read and exits two without retrying', async () => {
    const invoke = vi.fn(async () => ({ kind: 'unknown' }));

    const result = await run(['proposals', 'retry-routing', actionId], connection(invoke));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(2);
    expect(JSON.parse(result.stdout)).toEqual(failureEnvelope({ kind: 'unknown' }));
  });

  it('retry-routing treats a visible action without an integer version as malformed and never retries', async () => {
    const invoke = vi.fn(async () => ({ kind: 'visible', action: { id: actionId, version: '2' } }));

    const result = await run(['proposals', 'retry-routing', actionId], connection(invoke));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'command-failed',
        code: 'MALFORMED_RESPONSE',
      }),
    );
  });
});

const stateChangingProposalsCommands = [
  {
    command: 'proposals decide --approve',
    argv: ['proposals', 'decide', actionId, '--approve', '--approval-validity', '30m'],
    write: 'authority.proposal-decision.approve',
    next: checkWith(`stendar actions show ${actionId}`),
    answers: {
      'authority.proposal-assignments.list': listed([otherActionId, actionId], null),
      'authority.proposal-decision.begin': begun,
    },
  },
  {
    command: 'proposals decide --reject',
    argv: ['proposals', 'decide', actionId, '--reject'],
    write: 'authority.proposal-decision.decline',
    next: checkWith(`stendar actions show ${actionId}`),
    answers: {
      'authority.proposal-assignments.list': listed([otherActionId, actionId], null),
      'authority.proposal-decision.begin': begun,
    },
  },
  {
    command: 'proposals review',
    argv: ['proposals', 'review'],
    write: 'authority.proposal-decision.approve',
    next: checkWith(`stendar actions show ${actionId}`),
    answers: {
      'authority.proposal-assignments.list': listed([actionId], null),
      'authority.proposal-decision.begin': begun,
    },
  },
  {
    command: 'proposals review reading its list',
    argv: ['proposals', 'review'],
    write: 'authority.proposal-assignments.list',
    next: checkWith('stendar proposals list'),
    answers: {},
  },
  {
    command: 'proposals retry-routing',
    argv: ['proposals', 'retry-routing', actionId],
    write: 'authority.proposal-routing.retry',
    next: checkWith(`stendar actions show ${actionId}`),
    answers: {
      'action.read': {
        kind: 'visible',
        action: { id: actionId, version: 2, state: 'awaiting_approval' },
      },
    },
  },
];

outcomeUnknownCases(
  stateChangingProposalsCommands,
  async (row, failWrite) => {
    const daemon = failingAt(row.write, row.answers, failWrite);
    const result = await run(row.argv, connection(daemon.invoke));
    return { ...result, writeKeys: daemon.writeKeys };
  },
  { attempts: 1, firstRow: 'one-test-like-the-rest' },
);
