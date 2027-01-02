import { randomBytes } from 'node:crypto';
import { PassThrough, Readable, Writable } from 'node:stream';
import {
  controlChangeRequestId,
  type ControlChangeRequestV2,
} from '@stendar/control/authority/control-changes';
import { controlChangeReadPrompt } from '@stendar/control/authority/decisions';
import { humanId } from '@stendar/control/identity';
import { Schema } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import { onceTheCommandReads, unshownAnswerText } from './passphrase-terminal-harness.js';
import { shownAgainNotice } from '../src/integration/watched-screen.js';
import { executeCuratedCommand, type CuratedConnection } from '../src/integration/curated.js';
import type { ConnectionsRuntime } from '../src/integration/curated-connections.js';
import { markerGate } from '../src/integration/login-passphrase.js';
import { failureEnvelope } from './failure-envelope.js';
import { delayedWrapRows, immediateWrapRows, type WrapModel } from './terminal-wrap.ts';
import {
  requestedByAgent,
  requestedByAgentRows,
  requestedByHuman,
  secretHeading,
} from './request-requester-fixture.js';
import { withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const requestId = `ccr_${'a'.repeat(32)}`;
const revisionDigest = 'a'.repeat(64);
const prompt = 'Accept this request? Type yes to continue: ';
const typeYesAgain = 'Run the command again and type yes to continue.';
const escapedForPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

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

interface InvokeCall {
  readonly operationId: string;
  readonly input: unknown;
}

const connection = (invoke: CuratedConnection['invoke']): CuratedConnection => ({
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('requests decide never uses the fresh challenge path');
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
    clientTimestamp: '2026-11-16T12:00:30.000Z',
    signature: 'proof-signature',
  }),
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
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

const noReadPrompt = Symbol('no read prompt');
const noSameTerms = Symbol('no same terms');

const requesterOfPrompt = (readPrompt: unknown) => {
  const actor =
    typeof readPrompt === 'object' && readPrompt !== null && 'actor' in readPrompt
      ? readPrompt.actor
      : undefined;
  return typeof actor === 'object' &&
    actor !== null &&
    'kind' in actor &&
    actor.kind === 'human' &&
    'id' in actor &&
    typeof actor.id === 'string'
    ? requestedByHuman(actor.id)
    : requestedByAgent;
};

const humanRequesterRows = (id: string) => ['Requested by: human', `Requester ID: ${id}`];

const requestWorld = (
  proposal: unknown,
  {
    proposalOnLaterReads = proposal,
    secret,
    readPrompt = null,
    requester = requesterOfPrompt(readPrompt),
    sameTerms = null,
    routedAfterFirstRead = false,
  }: {
    readonly proposalOnLaterReads?: unknown;
    readonly secret?: string;
    readonly readPrompt?: unknown;
    readonly requester?: unknown;
    readonly sameTerms?: unknown;
    readonly routedAfterFirstRead?: boolean;
  } = {},
) => {
  const calls: InvokeCall[] = [];
  let reads = 0;
  const invoke = vi.fn(async (operationId: string, input?: unknown) => {
    calls.push({ operationId, input });
    switch (operationId) {
      case 'authority.control-change.read': {
        reads += 1;
        const unrouted = routedAfterFirstRead && reads === 1;
        return {
          kind: 'visible',
          request: {
            id: requestId,
            state: 'pending',
            recordVersion: 1,
            revisionDigest,
            decisionEpoch: 1,
            requester,
            assignment: unrouted
              ? null
              : { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
            proposal: reads === 1 ? proposal : proposalOnLaterReads,
          },
          ...(readPrompt === noReadPrompt ? {} : { prompt: unrouted ? null : readPrompt }),
          ...(sameTerms === noSameTerms ? {} : { sameTerms: unrouted ? null : sameTerms }),
        };
      }
      case 'authority.routing.retry':
        return { kind: 'assigned' };
      case 'authority.decision.begin':
        return decisionBegun;
      case 'authority.decision.accept':
        return secret === undefined
          ? { kind: 'decided', outcome: 'accepted' }
          : { kind: 'decided', outcome: 'accepted', credentialId: 'cred_1' };
      case 'authority.decision.decline':
        return { kind: 'decided', outcome: 'rejected' };
      case 'authority.issuance-secret.reveal':
        return { kind: 'revealed', credentialId: 'cred_1', secret };
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  });
  return { calls, client: connection(invoke) };
};

class RawCapableTerminal extends PassThrough {
  isRaw = false;

  setRawMode(mode: boolean): this {
    this.isRaw = mode;
    return this;
  }
}

interface Screen {
  readonly rows: number;
  readonly columns: number;
}

type StderrReport = { readonly isTTY?: unknown } & Partial<Screen>;

interface Resize {
  readonly to: Screen;
  readonly event: boolean;
}

type ResizeStderr = (resize: Resize) => void;

interface Terminal {
  readonly typedAhead?: string;
  readonly typedDuringDrain?: string;
  readonly afterPrompt?: string;
  readonly pageAnswers?: readonly (string | null | Error)[];
  readonly injectOnDrain?: () => boolean;
  readonly reportedSize?: Screen;
  readonly screen?: Screen;
  readonly stderrNotTerminal?: StderrReport;
  readonly resizeOnDrain?: Screen;
  readonly resizeOnDrainNumber?: number;
  readonly resizesAtPages?: readonly (readonly Resize[])[];
  readonly resizesAtPrompt?: readonly Resize[];
  readonly resizeWithAnswer?: Screen;
}

const notOnTerminal =
  'The request was not accepted. The terms are shown only on a terminal. Keep stderr on the terminal, not piped or redirected, and run the command again.\n';

const pagePrompt = /Press Enter to see rules \d+ to \d+ of \d+, or type no to stop: $/u;

const standardScreen: Screen = { rows: 24, columns: 80 };

const visibleOnScreen = (
  written: string,
  rowsOf: WrapModel = delayedWrapRows,
  screen: Screen = standardScreen,
): readonly string[] => {
  const shown: string[] = [];
  let used = 0;
  for (const row of written.split('\n').reverse()) {
    used += rowsOf(row, screen.columns);
    if (used > screen.rows) break;
    shown.unshift(row);
  }
  return shown;
};

const terminal = (
  {
    typedAhead,
    typedDuringDrain,
    afterPrompt,
    pageAnswers = [],
    injectOnDrain = () => true,
    screen = standardScreen,
    resizeOnDrain,
    resizeOnDrainNumber = 1,
    resizesAtPages = [],
    resizesAtPrompt = [],
    resizeWithAnswer,
  }: Terminal,
  onPrompt: () => void,
  resizeStderr: ResizeStderr,
) => {
  const stdin = new RawCapableTerminal();
  if (typedAhead !== undefined) stdin.write(typedAhead);
  if (resizeOnDrain !== undefined) {
    const switchRawMode = stdin.setRawMode.bind(stdin);
    let drains = 0;
    stdin.setRawMode = (mode: boolean) => {
      if (mode) {
        drains += 1;
        if (drains === resizeOnDrainNumber) resizeStderr({ to: resizeOnDrain, event: true });
      }
      return switchRawMode(mode);
    };
  }
  if (typedDuringDrain !== undefined) {
    const switchRawMode = stdin.setRawMode.bind(stdin);
    stdin.setRawMode = (mode: boolean) => {
      if (mode && injectOnDrain())
        onceTheCommandReads(stdin, () => {
          stdin.write(typedDuringDrain);
        });
      return switchRawMode(mode);
    };
  }
  let prompted = false;
  let showings = 0;
  let answeredPageAt = 0;
  let latest = '';
  const screens: (readonly string[])[] = [];
  const transcripts: string[] = [];
  return {
    input: {
      stdin,
      stdinIsTTY: true,
      readFileDescriptor: () => Buffer.alloc(0),
      env: {},
      markerGate: markerGate(),
    } satisfies NonNullable<ConnectionsRuntime['input']>,
    screens,
    transcripts,
    transcript: () => latest,
    observe: (written: string) => {
      latest = written;
      if (!prompted && written.length > answeredPageAt && pagePrompt.test(written)) {
        answeredPageAt = written.length;
        const answer = screens.length < pageAnswers.length ? pageAnswers[screens.length]! : '\n';
        for (const resize of resizesAtPages[screens.length] ?? []) resizeStderr(resize);
        transcripts.push(written);
        screens.push(visibleOnScreen(written, delayedWrapRows, screen));
        onceTheCommandReads(stdin, () => {
          if (answer === null) stdin.end();
          else if (answer instanceof Error) stdin.destroy(answer);
          else stdin.write(answer);
        });
        return;
      }
      if (!written.endsWith(prompt) || written.split(shownAgainNotice).length === showings) return;
      showings = written.split(shownAgainNotice).length;
      if (prompted) {
        onceTheCommandReads(stdin, () => {
          if (afterPrompt !== undefined) stdin.write(afterPrompt);
        });
        return;
      }
      prompted = true;
      transcripts.push(written);
      screens.push(visibleOnScreen(written, delayedWrapRows, screen));
      onPrompt();
      for (const resize of resizesAtPrompt) resizeStderr(resize);
      onceTheCommandReads(stdin, () => {
        if (afterPrompt === undefined) stdin.end();
        else stdin.write(afterPrompt);
        if (resizeWithAnswer !== undefined) {
          setImmediate(() => resizeStderr({ to: resizeWithAnswer, event: true }));
        }
      });
    },
  };
};

const pipedInput = (): ConnectionsRuntime['input'] => ({
  stdin: Readable.from([Buffer.from('yes\n')]),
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

const stderrProperties = (
  answer: Terminal | 'piped' | 'failing',
  pipedSize: Screen | undefined,
): StderrReport => {
  if (answer === 'piped') return pipedSize ?? {};
  if (answer === 'failing') return { isTTY: true };
  return answer.stderrNotTerminal ?? { isTTY: true, ...(answer.reportedSize ?? answer.screen) };
};

const decide = async (
  outcome: 'accepted' | 'rejected',
  deciding: ReturnType<typeof requestWorld>,
  answer: Terminal | 'piped' | 'failing' = { afterPrompt: 'yes\n' },
  pipedSize?: Screen,
) => {
  const stdout = capture();
  let callsAtPrompt: readonly string[] | undefined;
  let resizeListenersAtPrompt: number | undefined;
  let resizeStderr: ResizeStderr = () => undefined;
  const tty =
    answer === 'piped' || answer === 'failing'
      ? undefined
      : terminal(
          answer,
          () => {
            callsAtPrompt = deciding.calls.map((call) => call.operationId);
            resizeListenersAtPrompt = stderrStream.listenerCount('resize');
          },
          (resize) => resizeStderr(resize),
        );
  const stderr = capture(tty?.observe);
  const stderrStream = Object.assign(stderr.stream, stderrProperties(answer, pipedSize));
  resizeStderr = ({ to, event }) => {
    Object.assign(stderrStream, to);
    if (event) stderrStream.emit('resize');
  };
  const input =
    tty !== undefined ? tty.input : answer === 'failing' ? failingTerminal() : pipedInput();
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
      stderr: stderrStream,
      connect: () => deciding.client,
      writeDescriptor: () => undefined,
      ...(input === undefined ? {} : { input }),
    },
  );
  return {
    exitCode,
    stdout: stdout.value(),
    stderr: stderr.value(),
    callsAtPrompt,
    stdinDestroyed: tty?.input.stdin.destroyed,
    stdin: tty?.input.stdin,
    screens: tty?.screens ?? [],
    transcripts: tty?.transcripts ?? [],
    transcript: tty?.transcript() ?? stderr.value(),
    resizeListenersAtPrompt,
    resizeListeners: stderrStream.listenerCount('resize'),
  };
};

const decisionCalls = (calls: readonly InvokeCall[]) =>
  calls.map((call) => call.operationId).filter((id) => id.startsWith('authority.decision.'));

const rowsWiderThan80 = (text: string) => text.split('\n').filter((line) => line.length > 80);

const issueCredential = {
  kind: 'issue_credential',
  principalKind: 'agent',
  displayName: 'research worker',
  scopes: ['account:read', 'audit:read'],
  expiresAt: '2026-12-16T14:00:00.000Z',
};

const changeScopes = {
  kind: 'change_credential_scopes',
  credentialId: 'cred_worker',
  scopes: ['account:read', 'proposal:create'],
  expectedCredentialVersion: 3,
};

const routeGrant = (change: 'grant' | 'revoke') => ({
  kind: 'change_route_management_grant',
  targetHumanId: 'human-2',
  change,
  expectedGrantVersion: 1,
});

const policyChange = {
  kind: 'change_policy',
  expectedRevision: 4,
  document: {
    defaultDecision: 'approval_required',
    rules: [
      {
        kind: 'effect_rule',
        name: 'small-buys',
        match: {
          effectTypes: { kind: 'list', values: ['exchange-order'] },
          accounts: { kind: 'list', values: ['acct-main', 'acct-savings'] },
          instruments: { kind: 'list', values: ['BTC-USD'] },
          sides: { kind: 'list', values: ['buy'] },
          executionPostures: { kind: 'any' },
        },
        result: 'allow',
        perActionLimit: { maximumWorstCaseNotional: '100', onExceed: 'deny' },
      },
      {
        kind: 'rolling_budget',
        name: 'daily-budget',
        match: {
          effectTypes: { kind: 'any' },
          accounts: { kind: 'any' },
          instruments: { kind: 'any' },
          sides: { kind: 'any' },
          executionPostures: { kind: 'any' },
        },
        windowMilliseconds: 86_400_000,
        maximumNotional: '500',
        onExceed: 'approval_required',
      },
      {
        kind: 'velocity',
        name: 'pace',
        match: {
          effectTypes: { kind: 'any' },
          accounts: { kind: 'any' },
          instruments: { kind: 'any' },
          sides: { kind: 'list', values: ['buy', 'sell'] },
          executionPostures: { kind: 'any' },
        },
        windowMilliseconds: 3_600_000,
        maximumCount: 20,
        onExceed: 'deny',
      },
      {
        kind: 'effect_rule',
        name: 'anything-else',
        match: {
          effectTypes: { kind: 'any' },
          accounts: { kind: 'any' },
          instruments: { kind: 'any' },
          sides: { kind: 'any' },
          executionPostures: { kind: 'any' },
        },
        result: 'allow',
      },
    ],
  },
};

type EmergencyGrant = Extract<
  ControlChangeRequestV2['proposal'],
  { readonly kind: 'grant_emergency_authority' }
>;

const emergencyGrant = (
  scope: EmergencyGrant['scope'],
  capability: EmergencyGrant['capability'] = 'resume',
): EmergencyGrant => ({ kind: 'grant_emergency_authority', capability, scope });

const emergencyReadPrompt = (
  requester: ControlChangeRequestV2['requester'] = { kind: 'human', id: 'human-2' },
  proposal: EmergencyGrant = emergencyGrant({ kind: 'global' }),
): Record<string, unknown> =>
  Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)))(
    JSON.stringify(
      controlChangeReadPrompt(
        {
          id: controlChangeRequestId(requestId),
          requester,
          requesterDisplayName: null,
          workspaceId: 'workspace-main',
          category: 'execution_controls',
          proposal,
          revisionDigest,
          disclosureDigest: 'b'.repeat(64),
          expiresAt: '2026-11-17T12:00:00.000Z',
          state: 'pending',
          pendingReason: null,
          decisionEpoch: 1,
          recordVersion: 1,
          callerRequestId: 'caller-1',
          assignment: {
            version: 1,
            requestVersion: 1,
            revisionDigest,
            decisionEpoch: 1,
            selectorKey: 'global',
            routeRevision: 1,
            assignedHumanId: humanId('human-1'),
            humanAuthorityEpoch: 2,
            fallback: { kind: 'none' },
            runtimeInstanceId: 'runtime-1',
            cause: 'initial_resolution',
            assignedAt: '2026-11-16T12:00:00.000Z',
            status: 'active',
          },
        },
        null,
      ),
    ),
  );

const emergencyWorld = (
  proposal: unknown = emergencyGrant({ kind: 'global' }),
  readPrompt: unknown = emergencyReadPrompt(),
  requester: unknown = requesterOfPrompt(readPrompt),
) => requestWorld(proposal, { readPrompt, requester });

describe('stendar requests decide --accept shows the proposed terms before it accepts', () => {
  it('shows a credential issuance and accepts only after the human types yes', async () => {
    const secret = `stendar_secret_${randomBytes(12).toString('hex')}`;
    const deciding = requestWorld(issueCredential, { secret });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.callsAtPrompt).toEqual([
      'authority.control-change.read',
      'authority.control-change.read',
    ]);
    expect(decisionCalls(deciding.calls)).toEqual([
      'authority.decision.begin',
      'authority.decision.accept',
    ]);
    expect(result.stderr).toBe(
      [
        'Proposed credential',
        'Principal: agent',
        'Name: "research worker"',
        'Scope: "account:read"',
        'Scope: "audit:read"',
        'Expiry: ends Wednesday, December 16, 2026 at 2:00:00 PM UTC (2026-12-16T14:00:00.000Z)',
        '',
        ...requestedByAgentRows,
        '',
        `${prompt}yes`,
        secretHeading('cred_1'),
        secret,
        '',
      ].join('\n'),
    );
  });

  it('shows the OS account a proposed credential is bound to on the row under its name', async () => {
    const deciding = requestWorld(
      {
        ...issueCredential,
        osAccount: { name: 'worker', uid: 1001 },
      },
      { secret: `stendar_secret_${randomBytes(12).toString('hex')}` },
    );

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    const rows = result.stderr.split('\n');
    expect(rows[rows.indexOf('Name: "research worker"') + 1]).toBe('OS account: worker (uid 1001)');
  });

  it('names each active credential and other pending request with the same terms above the prompt and says that accepting issues another credential', async () => {
    const secret = `stendar_secret_${randomBytes(12).toString('hex')}`;
    const activeCredential = `ncr_${'c'.repeat(32)}`;
    const pendingRequest = `ccr_${'d'.repeat(32)}`;
    const deciding = requestWorld(issueCredential, {
      secret,
      sameTerms: {
        active: [activeCredential],
        pending: [pendingRequest],
        refusesWhileActive: false,
      },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      [
        'Proposed credential',
        'Principal: agent',
        'Name: "research worker"',
        'Scope: "account:read"',
        'Scope: "audit:read"',
        'Expiry: ends Wednesday, December 16, 2026 at 2:00:00 PM UTC (2026-12-16T14:00:00.000Z)',
        '',
        ...requestedByAgentRows,
        '',
        `Already active with the same terms: credential "${activeCredential}"`,
        `Also pending with the same terms: request "${pendingRequest}"`,
        'Accepting issues another credential with these terms.',
        '',
        `${prompt}yes`,
        secretHeading('cred_1'),
        secret,
        '',
      ].join('\n'),
    );
  });

  it.each([
    [
      'a credential',
      issueCredential,
      { secret: `stendar_secret_${randomBytes(12).toString('hex')}`, refusesWhileActive: false },
      'Accepting issues another credential with these terms.',
    ],
    [
      'an emergency grant',
      emergencyGrant({ kind: 'global' }),
      { readPrompt: emergencyReadPrompt(), refusesWhileActive: true },
      'Stendar accepts only one of these requests while its grant stays active.',
    ],
  ] as const)(
    'names a pending request for %s with the same terms that only the read after routing finds just above the prompt',
    async (_, proposal, { refusesWhileActive, ...options }, consequence) => {
      const pendingRequest = `ccr_${'d'.repeat(32)}`;
      const deciding = requestWorld(proposal, {
        ...options,
        sameTerms: { active: [], pending: [pendingRequest], refusesWhileActive },
        routedAfterFirstRead: true,
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      expect(result.callsAtPrompt).toEqual([
        'authority.control-change.read',
        'authority.routing.retry',
        'authority.control-change.read',
      ]);
      expect(result.stderr).toContain(
        `\n\nAlso pending with the same terms: request "${pendingRequest}"\n${consequence}\n\n${prompt}yes\n`,
      );
    },
  );

  it('refuses a credential request with no terms, prompt or decision call when the daemon says it refuses such a request while an active credential has its terms', async () => {
    const activeCredential = `ncr_${'c'.repeat(32)}`;
    const deciding = requestWorld(issueCredential, {
      secret: `stendar_secret_${randomBytes(12).toString('hex')}`,
      sameTerms: { active: [activeCredential], pending: [], refusesWhileActive: true },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(2);
    expect(result.callsAtPrompt).toBeUndefined();
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({
        kind: 'requests-decide-declined',
        requestId,
        sameTermsActive: [activeCredential],
      }),
    );
    expect(result.stderr).toBe(
      `The request was not accepted. An active credential already has these terms: "${activeCredential}". Stendar accepts no second one while it stays active. Reject this request with --reject.\n`,
    );
  });

  it.each([
    ['omits sameTerms', noSameTerms],
    [
      'sends sameTerms without saying whether Stendar refuses the request',
      { active: [], pending: [] },
    ],
    ['sends sameTerms as a list', []],
  ])(
    'reports a read that %s as malformed before it shows terms or decides',
    async (_, sameTerms) => {
      const deciding = requestWorld(issueCredential, {
        secret: `stendar_secret_${randomBytes(12).toString('hex')}`,
        sameTerms,
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(3);
      expect(result.callsAtPrompt).toBeUndefined();
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
      );
    },
  );

  it('shows a credential scope change', async () => {
    const deciding = requestWorld(changeScopes);

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      [
        'Proposed credential scopes',
        'Credential: "cred_worker"',
        'Scope: "account:read"',
        'Scope: "proposal:create"',
        'The credential keeps only these scopes.',
        '',
        ...requestedByAgentRows,
        '',
        `${prompt}yes`,
        '',
      ].join('\n'),
    );
  });

  it.each([
    ['grant', 'Change: grant route management'],
    ['revoke', 'Change: revoke route management'],
  ] as const)('shows a route management %s', async (change, changeLine) => {
    const deciding = requestWorld(routeGrant(change));

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      [
        'Proposed route management change',
        changeLine,
        'Human: "human-2"',
        '',
        ...requestedByAgentRows,
        '',
        `${prompt}yes`,
        '',
      ].join('\n'),
    );
  });

  it('shows every rule of a policy change with its match, result and limits', async () => {
    const deciding = requestWorld(policyChange);

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      [
        'Proposed policy',
        'Rule 1: "small-buys"',
        '  Result: allow',
        '  Per-action limit: at most 100 USD worst case, else deny',
        '  Effect type: "exchange-order"',
        '  Account: "acct-main"',
        '  Account: "acct-savings"',
        '  Instrument: "BTC-USD"',
        '  Sides: buy',
        '  Execution postures: any',
        'Rule 2: "daily-budget"',
        '  Rolling budget: at most 500 USD in any 1 day, else approval_required',
        '  Effect types: any',
        '  Accounts: any',
        '  Instruments: any',
        '  Sides: any',
        '  Execution postures: any',
        'Rule 3: "pace"',
        '  Velocity: at most 20 actions in any 1 hour, else deny',
        '  Effect types: any',
        '  Accounts: any',
        '  Instruments: any',
        '  Sides: buy, sell',
        '  Execution postures: any',
        'Rule 4: "anything-else"',
        '  Result: allow',
        '  Per-action limit: none',
        '  Effect types: any',
        '  Accounts: any',
        '  Instruments: any',
        '  Sides: any',
        '  Execution postures: any',
        'Rule summary',
        'Rule 1: allow; per-action limit: at most 100 USD worst case, else deny',
        '  Matches 1 effect type; 2 accounts; 1 instrument; sides buy; any posture',
        'Rule 2: rolling budget: at most 500 USD in any 1 day, else approval_required',
        '  Matches any effect type; any account; any instrument; any side; any posture',
        'Rule 3: velocity: at most 20 actions in any 1 hour, else deny',
        '  Matches any effect type; any account; any instrument; sides buy, sell; any posture',
        'Rule 4: allow; per-action limit: none',
        '  Matches any effect type; any account; any instrument; any side; any posture',
        'Rules that allow: 1, 4',
        'Largest per-action limit of the allow rules: no limit, rule 4',
        'Default decision: approval_required',
        'Rules: 4',
        'This policy replaces the current policy and all of its rules.',
        '',
        ...requestedByAgentRows,
        '',
        `${prompt}yes`,
        '',
      ].join('\n'),
    );
  });

  it('keeps every rule decision and limit next to the prompt when an agent buries an allow-all rule above a long account list', async () => {
    const accounts = Array.from(
      { length: 2150 },
      (_, index) => `acct-${String(index + 1).padStart(4, '0')}`,
    );
    const matchesAll = {
      effectTypes: { kind: 'any' },
      accounts: { kind: 'any' },
      instruments: { kind: 'any' },
      sides: { kind: 'any' },
      executionPostures: { kind: 'any' },
    };
    const deciding = requestWorld({
      ...policyChange,
      document: {
        defaultDecision: 'deny',
        rules: [
          { kind: 'effect_rule', name: 'allow-everything', match: matchesAll, result: 'allow' },
          {
            kind: 'effect_rule',
            name: 'deny-listed',
            match: { ...matchesAll, accounts: { kind: 'list', values: accounts } },
            result: 'deny',
          },
        ],
      },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe(
      [
        'Proposed policy',
        'Rule 1: "allow-everything"',
        '  Result: allow',
        '  Per-action limit: none',
        '  Effect types: any',
        '  Accounts: any',
        '  Instruments: any',
        '  Sides: any',
        '  Execution postures: any',
        'Rule 2: "deny-listed"',
        '  Result: deny',
        '  Per-action limit: none',
        '  Effect types: any',
        '  Account: "acct-0001"',
        '  Account: "acct-0002"',
        '  Account: "acct-0003"',
        '  Account: "acct-0004"',
        '  Account: "acct-0005"',
        '  Account: "acct-0006"',
        '  Account: "acct-0007"',
        '  Account: "acct-0008"',
        '  Account: 2142 more, not shown',
        '  Instruments: any',
        '  Sides: any',
        '  Execution postures: any',
        'Rule summary',
        'Rule 1: allow; per-action limit: none',
        '  Matches any effect type; any account; any instrument; any side; any posture',
        'Rule 2: deny; per-action limit: none',
        '  Matches any effect type; 2150 accounts; any instrument; any side; any posture',
        'Rules that allow: 1',
        'Largest per-action limit of the allow rules: no limit, rule 1',
        'Default decision: deny',
        'Rules: 2',
        'This policy replaces the current policy and all of its rules.',
        'Some lists are shortened. To see every value, run:',
        `stendar requests show "${requestId}"`,
        '',
        ...requestedByAgentRows,
        '',
        `${prompt}yes`,
        '',
      ].join('\n'),
    );
  });

  it.each([
    ['no per-action limit', {}, 'no limit, rule 1'],
    [
      'a per-action limit no account could reach',
      { perActionLimit: { maximumWorstCaseNotional: '999999999999999', onExceed: 'deny' } },
      'at most 999999999999999 USD worst case, rule 1',
    ],
  ])(
    'names the allowing rule and its largest limit next to the prompt when an agent buries an allow rule with %s above 63 deny rules',
    async (_, limit, largest) => {
      const matchesAll = policyChange.document.rules[3]!.match;
      const deciding = requestWorld({
        ...policyChange,
        document: {
          defaultDecision: 'deny',
          rules: [
            {
              kind: 'effect_rule',
              name: 'allow-everything',
              match: matchesAll,
              result: 'allow',
              ...limit,
            },
            ...Array.from({ length: 63 }, (_unused, index) => ({
              kind: 'effect_rule',
              name: `deny-${String(index + 2)}`,
              match: matchesAll,
              result: 'deny',
            })),
          ],
        },
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      expect(result.stderr.split('\n').slice(-11, -1)).toEqual([
        'Rules that allow: 1',
        `Largest per-action limit of the allow rules: ${largest}`,
        'Default decision: deny',
        'Rules: 64',
        'This policy replaces the current policy and all of its rules.',
        '',
        ...requestedByAgentRows,
        '',
        `${prompt}yes`,
      ]);
    },
  );

  it.each([
    ['by value, not by text', ['9', '10.5'], 'at most 10.5 USD worst case, rule 2'],
    [
      'and every allow rule that shares it',
      ['100', '100'],
      'at most 100 USD worst case, rules 1, 2',
    ],
    ['when the first allow rule holds it', ['10.5', '9'], 'at most 10.5 USD worst case, rule 1'],
  ])('names the largest per-action limit of the allow rules %s', async (_, amounts, largest) => {
    const rule = policyChange.document.rules[3]!;
    const deciding = requestWorld({
      ...policyChange,
      document: {
        defaultDecision: 'deny',
        rules: amounts.map((amount, index) => ({
          ...rule,
          name: `allow-${String(index + 1)}`,
          perActionLimit: { maximumWorstCaseNotional: amount, onExceed: 'deny' },
        })),
      },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr.split('\n').slice(-11, -9)).toEqual([
      'Rules that allow: 1, 2',
      `Largest per-action limit of the allow rules: ${largest}`,
    ]);
  });

  describe('a policy whose rule summary does not fit on one screen', () => {
    const matchesAll = policyChange.document.rules[3]!.match;
    const requestWorldFor = (document: unknown) => () =>
      requestWorld({ ...policyChange, document });
    const limitedAllow = (number: number, amount: string) => ({
      kind: 'effect_rule',
      name: `allow-${String(number)}`,
      match: matchesAll,
      result: 'allow',
      perActionLimit: { maximumWorstCaseNotional: amount, onExceed: 'deny' },
    });
    const sixtyFourRules = requestWorldFor({
      defaultDecision: 'deny',
      rules: [
        limitedAllow(1, '9'),
        limitedAllow(2, '10.5'),
        ...Array.from({ length: 62 }, (_unused, index) => ({
          kind: 'effect_rule',
          name: `deny-${String(index + 3)}`,
          match: matchesAll,
          result: 'deny',
        })),
      ],
    });
    const summaryRow = (number: number) =>
      number === 1
        ? 'Rule 1: allow; per-action limit: at most 9 USD worst case, else deny'
        : number === 2
          ? 'Rule 2: allow; per-action limit: at most 10.5 USD worst case, else deny'
          : `Rule ${String(number)}: deny; per-action limit: none`;
    const matchesRow =
      '  Matches any effect type; any account; any instrument; any side; any posture';

    it('shows every rule result and limit within one 80 by 24 screen above a prompt before it accepts', async () => {
      const deciding = sixtyFourRules();

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      expect(result.callsAtPrompt?.filter((id) => id.startsWith('authority.decision.'))).toEqual(
        [],
      );
      expect(decisionCalls(deciding.calls)).toEqual([
        'authority.decision.begin',
        'authority.decision.accept',
      ]);
      expect(result.screens.length).toBeGreaterThan(1);
      for (const number of Array.from({ length: 64 }, (_unused, index) => index + 1)) {
        const screen = result.screens.find((shown) => shown.includes(summaryRow(number)));
        expect(screen, `rule ${String(number)}`).toBeDefined();
        expect(screen![screen!.indexOf(summaryRow(number)) + 1]).toBe(matchesRow);
      }
      const pages = result.screens.slice(0, -1);
      for (const page of pages) {
        expect(page.at(-1)).toMatch(pagePrompt);
        expect(page.at(-2)).toBe('');
        expect(page.some((row) => row.startsWith('Rule summary: '))).toBe(true);
        expect(page.at(-1)).toContain(`of 64`);
      }
      expect(result.screens.at(-1)!.slice(-10)).toEqual([
        'Rules that allow: 1, 2',
        'Largest per-action limit of the allow rules: at most 10.5 USD worst case, rule 2',
        'Default decision: deny',
        'Rules: 64',
        'This policy replaces the current policy and all of its rules.',
        '',
        ...requestedByAgentRows,
        '',
        prompt,
      ]);
    });

    it('keeps every page row and page prompt within 80 columns', async () => {
      const result = await decide('accepted', sixtyFourRules());

      expect(result.exitCode).toBe(0);
      expect(rowsWiderThan80(result.transcript)).toEqual([]);
    });

    it('keeps every result and limit on a screen of a terminal that wraps a row of exactly 80 columns', async () => {
      const rules = Array.from({ length: 64 }, (_unused, index) => {
        const digits =
          80 - 'Rule : allow; per-action limit: at most  USD worst case, else deny'.length;
        return limitedAllow(index + 1, '1'.repeat(digits - String(index + 1).length));
      });
      const result = await decide(
        'accepted',
        requestWorldFor({ defaultDecision: 'deny', rules })(),
      );

      expect(result.exitCode).toBe(0);
      const summaryRows = result.stderr.split('\n').filter((row) => /^Rule \d+: allow/u.test(row));
      expect(summaryRows).toHaveLength(64);
      expect(summaryRows.every((row) => row.length === 80)).toBe(true);
      const screens = result.transcripts.map((shown) => visibleOnScreen(shown, immediateWrapRows));
      for (const row of summaryRows) {
        expect(
          screens.some((shown) => shown.includes(row)),
          row,
        ).toBe(true);
      }
    });

    it('shows the full policy once, above the first page', async () => {
      const result = await decide('accepted', sixtyFourRules());

      expect(result.exitCode).toBe(0);
      expect(result.screens.length).toBeGreaterThan(1);
      expect(result.stderr.split('\n').filter((row) => row === 'Proposed policy')).toHaveLength(1);
      expect(result.stderr.indexOf('Proposed policy')).toBeLessThan(
        result.stderr.indexOf('Rule summary: '),
      );
    });

    it('names the rules each page shows and the rules the next page shows', async () => {
      const result = await decide('accepted', sixtyFourRules());

      const ranges = result.screens.map((screen) => {
        const header = screen.findLast((row) => row.startsWith('Rule summary'))!;
        return /^Rule summary: rules (\d+) to (\d+) of 64$/u.exec(header)!.slice(1).map(Number);
      });
      expect(ranges[0]![0]).toBe(1);
      expect(ranges.at(-1)![1]).toBe(64);
      for (const [index, [first, last]] of ranges.entries()) {
        expect(last! >= first!).toBe(true);
        if (index === 0) continue;
        expect(first).toBe(ranges[index - 1]![1]! + 1);
        expect(result.screens[index - 1]!.at(-1)).toBe(
          `Press Enter to see rules ${String(first)} to ${String(last)} of 64, or type no to stop: `,
        );
      }
    });

    it.each([
      ['types no', 'no\n', 'no\n', typeYesAgain],
      ['types yes at a page prompt', 'yes\n', 'ye\n', unshownAnswerText],
      ['types Ctrl-C', '\u0003', '\n', typeYesAgain],
      ['ends the input', null, '\n', typeYesAgain],
    ])(
      'declines with no decision call and no acceptance prompt when the human %s before the last page',
      async (_, answer, shown, why) => {
        const deciding = sixtyFourRules();

        const result = await decide('accepted', deciding, { pageAnswers: [answer] });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'requests-decide-declined', requestId }),
        );
        expect(result.stderr).not.toContain(prompt);
        expect(result.stderr).toMatch(
          new RegExp(
            `Press Enter to see rules \\d+ to \\d+ of 64, or type no to stop: ${shown}The request was not accepted\\. ${escapedForPattern(why)}\\n$`,
            'u',
          ),
        );
      },
    );

    it('does not count a yes typed along with Enter on an earlier page', async () => {
      const deciding = sixtyFourRules();

      const result = await decide('accepted', deciding, {
        pageAnswers: Array.from({ length: 64 }, () => '\nyes\n'),
      });

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(result.screens.length).toBeGreaterThan(1);
      expect(result.stderr).toContain(prompt);
    });

    it('declines with no decision call when the terminal cannot be drained before a later page', async () => {
      const deciding = sixtyFourRules();
      let drains = 0;

      const result = await decide('accepted', deciding, {
        typedDuringDrain: '\u0003',
        injectOnDrain: () => {
          drains += 1;
          return drains === 2;
        },
      });

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(result.stderr).not.toContain(prompt);
      expect(result.screens).toHaveLength(1);
      expect(result.stdinDestroyed).toBe(true);
    });

    it('keeps every result and limit on a screen when summary rows wrap and many rules allow', async () => {
      const largest = '999999999999999999.99999999999999999';
      const wideMatch = {
        effectTypes: { kind: 'list', values: ['exchange-order'] },
        accounts: {
          kind: 'list',
          values: Array.from({ length: 9 }, (_unused, index) => `acct-${String(index)}`),
        },
        instruments: { kind: 'list', values: ['BTC-USD', 'ETH-USD'] },
        sides: { kind: 'list', values: ['buy', 'sell'] },
        executionPostures: {
          kind: 'list',
          values: ['live_rail', 'local_simulation', 'paper_mode', 'verification_fixture'],
        },
      };
      const rules = Array.from({ length: 64 }, (_unused, index) => {
        const name = `rule-${String(index + 1)}`;
        switch (index % 3) {
          case 0:
            return {
              kind: 'effect_rule',
              name,
              match: wideMatch,
              result: 'allow',
              perActionLimit: { maximumWorstCaseNotional: largest, onExceed: 'approval_required' },
            };
          case 1:
            return {
              kind: 'rolling_budget',
              name,
              match: wideMatch,
              windowMilliseconds: 2_591_999_999,
              maximumNotional: largest,
              onExceed: 'approval_required',
            };
          default:
            return {
              kind: 'velocity',
              name,
              match: wideMatch,
              windowMilliseconds: 2_591_999_999,
              maximumCount: Number.MAX_SAFE_INTEGER,
              onExceed: 'approval_required',
            };
        }
      });
      const deciding = requestWorldFor({ defaultDecision: 'deny', rules })();

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      const summaryRows = result.stderr.split('\n').filter((row) => /^Rule \d+: [^"]/u.test(row));
      expect(summaryRows).toHaveLength(64);
      expect(summaryRows.every((row) => row.length > 80)).toBe(true);
      for (const row of summaryRows) {
        const screen = result.screens.find((shown) => shown.includes(row));
        expect(screen, row).toBeDefined();
        expect(screen![screen!.indexOf(row) + 1]).toMatch(/^ {2}Matches /u);
      }
      expect(result.screens.at(-1)!.slice(-8)).toEqual([
        'This policy replaces the current policy and all of its rules.',
        'Some lists are shortened. To see every value, run:',
        `stendar requests show "${requestId}"`,
        '',
        ...requestedByAgentRows,
        '',
        prompt,
      ]);
    });

    const everyRuleAbovePrompt = (screens: readonly (readonly string[])[]) => {
      for (const number of Array.from({ length: 64 }, (_unused, index) => index + 1)) {
        const screen = screens.find((shown) => shown.includes(summaryRow(number)));
        expect(screen, `rule ${String(number)}`).toBeDefined();
        expect(screen![screen!.indexOf(summaryRow(number)) + 1]).toBe(matchesRow);
      }
    };

    it.each([
      { rows: 20, columns: 80 },
      { rows: 21, columns: 80 },
      { rows: 24, columns: 60 },
      { rows: 24, columns: 72 },
      { rows: 19, columns: 40 },
    ])(
      'shows every rule result and limit above a prompt on a terminal of $rows rows and $columns columns',
      async (screen) => {
        const deciding = sixtyFourRules();

        const result = await decide('accepted', deciding, { afterPrompt: 'yes\n', screen });

        expect(result.exitCode).toBe(0);
        expect(result.callsAtPrompt?.filter((id) => id.startsWith('authority.decision.'))).toEqual(
          [],
        );
        everyRuleAbovePrompt(result.screens);
        everyRuleAbovePrompt(
          result.transcripts.map((shown) => visibleOnScreen(shown, immediateWrapRows, screen)),
        );
        expect(result.screens.at(-1)!.slice(-10)).toEqual([
          'Rules that allow: 1, 2',
          'Largest per-action limit of the allow rules: at most 10.5 USD worst case, rule 2',
          'Default decision: deny',
          'Rules: 64',
          'This policy replaces the current policy and all of its rules.',
          '',
          ...requestedByAgentRows,
          '',
          prompt,
        ]);
      },
    );

    it.each([
      ['larger than 80 by 24', { rows: 50, columns: 200 }],
      ['of no rows or columns', { rows: 0, columns: 0 }],
      ['that is not a whole number of rows and columns', { rows: 20.5, columns: Number.NaN }],
    ])('lays out at 80 by 24 when the terminal reports a size %s', async (_, reportedSize) => {
      const standard = await decide('accepted', sixtyFourRules());
      const reported = await decide('accepted', sixtyFourRules(), {
        afterPrompt: 'yes\n',
        reportedSize,
      });

      expect(reported.exitCode).toBe(0);
      expect(reported.stderr).toBe(standard.stderr);
    });

    it('pages a policy that fits one 80 by 24 screen when the terminal is shorter', async () => {
      const standard = await decide('accepted', requestWorld(policyChange));
      const screen = { rows: 13, columns: 80 };
      const deciding = requestWorld(policyChange);

      const result = await decide('accepted', deciding, { afterPrompt: 'yes\n', screen });

      expect(standard.screens).toHaveLength(1);
      expect(result.exitCode).toBe(0);
      expect(result.screens.length).toBeGreaterThan(1);
      const summaries = result.stderr.split('\n').filter((row) => /^Rule \d+: [^"]/u.test(row));
      expect(summaries).toHaveLength(4);
      for (const row of summaries) {
        const shown = result.screens.find((rows) => rows.includes(row));
        expect(shown, row).toBeDefined();
        expect(shown![shown!.indexOf(row) + 1]).toMatch(/^ {2}Matches /u);
      }
    });

    it.each([
      ['too short', { rows: 8, columns: 80 }],
      ['too narrow', { rows: 24, columns: 12 }],
    ])(
      'declines with no decision call and says why when a terminal %s cannot show a rule summary with the prompt',
      async (_, screen) => {
        const deciding = sixtyFourRules();

        const result = await decide('accepted', deciding, { afterPrompt: 'yes\n', screen });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'requests-decide-declined', requestId }),
        );
        expect(result.stderr).toBe(
          "The request was not accepted. The terminal is too small to show each rule's result and limits on one screen with the prompt. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.\n",
        );
      },
    );

    it('says a person must accept at a terminal, not that the terminal is too small, when there is no terminal', async () => {
      const deciding = sixtyFourRules();

      const result = await decide('accepted', deciding, 'piped', { rows: 8, columns: 80 });

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(result.stderr).toBe(
        'The request was not accepted. A person must accept it at a terminal. Run the command at a terminal and type yes.\n',
      );
    });

    it.each([
      ['is piped, as with 2>&1 | tee', {}],
      ['says it is not a terminal', { isTTY: false }],
      ['says it is a terminal only as text', { isTTY: 'true' }],
      ['reports a screen size but is not a terminal', { rows: 8, columns: 80 }],
    ])(
      'declines with no decision call and shows no terms when stdin is a terminal and stderr %s',
      async (_, stderrNotTerminal) => {
        const deciding = sixtyFourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          stderrNotTerminal,
        });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'requests-decide-declined', requestId }),
        );
        expect(result.stderr).toBe(notOnTerminal);
      },
    );

    it('pages a nine-rule policy whose one-screen summary fills 24 rows before the blank row and the prompt', async () => {
      const deciding = requestWorldFor({
        defaultDecision: 'deny',
        rules: [
          limitedAllow(1, '9'),
          ...Array.from({ length: 8 }, (_unused, index) => ({
            kind: 'effect_rule',
            name: `deny-${String(index + 2)}`,
            match: matchesAll,
            result: 'deny',
          })),
        ],
      })();

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      expect(result.screens.length).toBeGreaterThan(1);
      const rows = [
        summaryRow(1),
        ...Array.from(
          { length: 8 },
          (_unused, index) => `Rule ${String(index + 2)}: deny; per-action limit: none`,
        ),
      ];
      for (const row of rows) {
        const screen = result.screens.find((shown) => shown.includes(row));
        expect(screen, row).toBeDefined();
        expect(screen![screen!.indexOf(row) + 1]).toBe(matchesRow);
      }
    });

    it('declines with no decision call when the terminal input cannot be read at a page prompt', async () => {
      const deciding = sixtyFourRules();

      const result = await decide('accepted', deciding, {
        pageAnswers: [new Error('terminal input failed')],
      });

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(result.screens).toHaveLength(1);
      expect(result.stderr).not.toContain(prompt);
      expect(result.stderr).toMatch(
        /Press Enter to see rules \d+ to \d+ of 64, or type no to stop: \nThe request was not accepted\. The terminal input could not be read\.\n$/u,
      );
    });

    it('restores the terminal mode and releases the terminal input when Ctrl-C is typed at a page prompt', async () => {
      const deciding = sixtyFourRules();

      const result = await decide('accepted', deciding, { pageAnswers: ['\u0003'] });

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(result.screens).toHaveLength(1);
      expect(result.stdin!.isRaw).toBe(false);
      expect(result.stdin!.listenerCount('data')).toBe(0);
      expect(result.stdin!.listenerCount('readable')).toBe(0);
    });

    describe('when the terminal is resized', () => {
      const policyTooSmall =
        "The request was not accepted. The terminal is too small to show each rule's result and limits on one screen with the prompt. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.\n";
      const shortScreen = { rows: 13, columns: 80 };
      const narrowScreen = { rows: 24, columns: 40 };
      const fourRules = () => requestWorld(policyChange);
      const noRules = () =>
        requestWorld({ ...policyChange, document: { defaultDecision: 'allow', rules: [] } });
      const declinedTooSmall = (
        result: Awaited<ReturnType<typeof decide>>,
        deciding: ReturnType<typeof requestWorld>,
      ) => {
        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'requests-decide-declined', requestId }),
        );
        expect(result.stderr.endsWith(policyTooSmall)).toBe(true);
      };
      const acceptCalls = ['authority.decision.begin', 'authority.decision.accept'];

      it.each([
        { rows: 18, columns: 46 },
        { rows: 22, columns: 45 },
      ])(
        'accepts a four-rule policy at $columns columns by $rows rows, where the typed yes wraps the prompt row, because the pages are laid out with that row counted',
        async (screen) => {
          const deciding = fourRules();

          const result = await decide('accepted', deciding, {
            afterPrompt: 'yes\n',
            pageAnswers: Array.from({ length: 4 }, () => '\n'),
            screen,
          });

          expect(result.exitCode).toBe(0);
          expect(decisionCalls(deciding.calls)).toEqual(acceptCalls);
        },
      );

      it('lays the rule summary out for the size the terminal has when it is shown, not the size it had when the command started', async () => {
        const deciding = fourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          resizeOnDrain: shortScreen,
        });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual(acceptCalls);
        expect(result.screens.length).toBeGreaterThan(1);
        const summaries = result.stderr.split('\n').filter((row) => /^Rule \d+: [^"]/u.test(row));
        expect(summaries).toHaveLength(4);
        const shown = result.transcripts.map((written) =>
          visibleOnScreen(written, delayedWrapRows, shortScreen),
        );
        for (const row of summaries) {
          const screen = shown.find((rows) => rows.includes(row));
          expect(screen, row).toBeDefined();
          expect(screen![screen!.indexOf(row) + 1]).toMatch(/^ {2}Matches /u);
        }
        expect(shown.at(-1)).toContain(
          'This policy replaces the current policy and all of its rules.',
        );
      });

      it('shows the rule summary when a terminal that was too small at the start is made large enough before it is shown', async () => {
        const deciding = sixtyFourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          screen: { rows: 8, columns: 80 },
          resizeOnDrain: standardScreen,
        });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual(acceptCalls);
        everyRuleAbovePrompt(
          result.transcripts.map((written) => visibleOnScreen(written, delayedWrapRows)),
        );
      });

      it.each([
        ['a paged policy made too short', sixtyFourRules, { rows: 8, columns: 80 }],
        ['a paged policy made too narrow', sixtyFourRules, { rows: 24, columns: 12 }],
        ['a one-screen policy made too short', fourRules, { rows: 4, columns: 80 }],
        ['a policy with no rules made too short', noRules, { rows: 4, columns: 80 }],
      ])(
        'declines with no decision call and shows no terms for %s before the terms are shown',
        async (_, world, to) => {
          const deciding = world();

          const result = await decide('accepted', deciding, {
            afterPrompt: 'yes\n',
            resizeOnDrain: to,
          });

          declinedTooSmall(result, deciding);
          expect(result.stderr).toBe(policyTooSmall);
        },
      );

      const wideScreen = { rows: 50, columns: 200 };
      const sixtyFourAllowRules = requestWorldFor({
        defaultDecision: 'deny',
        rules: Array.from({ length: 64 }, (_unused, index) => limitedAllow(index + 1, '1')),
      });

      it.each([
        [
          'a one-screen policy',
          'shorter than the shown rows',
          fourRules,
          [{ to: shortScreen, event: true }],
        ],
        [
          'a one-screen policy',
          'narrower than a shown row',
          fourRules,
          [{ to: narrowScreen, event: true }],
        ],
        [
          'a one-screen policy',
          'shorter than the shown rows and then back to its size',
          fourRules,
          [
            { to: shortScreen, event: true },
            { to: standardScreen, event: true },
          ],
        ],
        [
          'a one-screen policy',
          'narrower than a shown row and then back to its size',
          fourRules,
          [
            { to: narrowScreen, event: true },
            { to: standardScreen, event: true },
          ],
        ],
        [
          'a one-screen policy',
          'shorter than the shown rows with no resize event',
          fourRules,
          [{ to: shortScreen, event: false }],
        ],
        [
          'the last page of a paged policy',
          'shorter than its rows',
          sixtyFourRules,
          [{ to: shortScreen, event: true }],
        ],
        [
          'a policy with no rules',
          'shorter than its rows',
          noRules,
          [{ to: { rows: 4, columns: 80 }, event: true }],
        ],
      ] as const)(
        'declines the typed yes on %s with no decision call when the terminal is made %s while the acceptance prompt waits',
        async (_, _resize, world, resizesAtPrompt) => {
          const deciding = world();

          const result = await decide('accepted', deciding, {
            afterPrompt: 'yes\n',
            resizesAtPrompt,
          });

          declinedTooSmall(result, deciding);
          expect(result.stderr).toContain(
            'This policy replaces the current policy and all of its rules.',
          );
          expect(result.stderr.endsWith(`${prompt}yes\n${policyTooSmall}`)).toBe(true);
        },
      );

      it('declines the typed yes when a terminal wider than 80 columns is made narrower than a shown row that is wider than 80 columns', async () => {
        const deciding = sixtyFourAllowRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          reportedSize: wideScreen,
          resizesAtPrompt: [{ to: { rows: 50, columns: 100 }, event: true }],
        });

        declinedTooSmall(result, deciding);
        expect(result.screens.at(-1)!.some((row) => row.length > 100)).toBe(true);
        expect(result.stderr.endsWith(`${prompt}yes\n${policyTooSmall}`)).toBe(true);
      });

      it('accepts the typed yes when a terminal wider than 80 columns is made narrower but still wider than every shown row', async () => {
        const deciding = fourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          reportedSize: wideScreen,
          resizesAtPrompt: [{ to: { rows: 50, columns: 100 }, event: true }],
        });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual(acceptCalls);
      });

      it('declines with no decision call when a later page is shown on a wider terminal than the first and the terminal is then made narrower than one of its rows', async () => {
        const deciding = sixtyFourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          screen: { rows: 24, columns: 60 },
          resizeOnDrain: standardScreen,
          resizeOnDrainNumber: 2,
          resizesAtPages: [[], [{ to: { rows: 24, columns: 65 }, event: true }]],
        });

        declinedTooSmall(result, deciding);
        expect(result.screens).toHaveLength(2);
        expect(result.screens[1]!.some((row) => row.length > 65)).toBe(true);
        expect(result.stderr).not.toContain(prompt);
      });

      it.each([
        ['shorter than the shown rows', [{ to: shortScreen, event: true }]],
        ['narrower than a shown row', [{ to: narrowScreen, event: true }]],
        [
          'shorter than the shown rows and then back to its size',
          [
            { to: shortScreen, event: true },
            { to: standardScreen, event: true },
          ],
        ],
        ['shorter than the shown rows with no resize event', [{ to: shortScreen, event: false }]],
      ] as const)(
        'declines with no decision call and shows no later page when the terminal is made %s while a page prompt waits',
        async (_, resizes) => {
          const deciding = sixtyFourRules();

          const result = await decide('accepted', deciding, {
            afterPrompt: 'yes\n',
            resizesAtPages: [resizes],
          });

          declinedTooSmall(result, deciding);
          expect(result.screens).toHaveLength(1);
          expect(result.stderr).not.toContain(prompt);
          expect(result.stderr).toMatch(
            /Press Enter to see rules \d+ to \d+ of 64, or type no to stop: \nThe request was not accepted\. The terminal is too small/u,
          );
        },
      );

      it('declines with no decision call and shows no later page when the terminal is made too short while it drains before that page', async () => {
        const deciding = sixtyFourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          resizeOnDrain: shortScreen,
          resizeOnDrainNumber: 2,
        });

        declinedTooSmall(result, deciding);
        expect(result.screens).toHaveLength(1);
        expect(result.stderr).not.toContain(prompt);
      });

      it.each([
        ['smaller but still large enough for every shown row', { rows: 20, columns: 80 }],
        ['larger', { rows: 50, columns: 200 }],
      ])(
        'accepts the typed yes when the terminal is made %s while the acceptance prompt waits',
        async (_, to) => {
          const deciding = fourRules();

          const result = await decide('accepted', deciding, {
            afterPrompt: 'yes\n',
            resizesAtPrompt: [{ to, event: true }],
          });

          expect(result.exitCode).toBe(0);
          expect(decisionCalls(deciding.calls)).toEqual(acceptCalls);
        },
      );

      it('accepts a typed yes when a terminal that wrapped a long row is made wider while the prompt waits', async () => {
        const deciding = fourRules();
        const screen = { rows: 24, columns: 60 };

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          screen,
          resizesAtPrompt: [{ to: { rows: 24, columns: 70 }, event: true }],
        });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual(acceptCalls);
        expect(result.screens.at(-1)!.some((row) => row.length > 70)).toBe(true);
      });

      it('goes on to the later pages and accepts when the terminal is made larger while a page prompt waits', async () => {
        const deciding = sixtyFourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          resizesAtPages: [[{ to: { rows: 50, columns: 200 }, event: true }]],
        });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual(acceptCalls);
        everyRuleAbovePrompt(result.screens);
      });

      it('reports an answer other than yes as declined, not as too small, after a resize that still fits', async () => {
        const deciding = fourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'no\n',
          resizesAtPrompt: [{ to: { rows: 20, columns: 80 }, event: true }],
        });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(result.stderr).toMatch(
          /Accept this request\? Type yes to continue: no\nThe request was not accepted\. Run the command again and type yes to continue\.\n$/u,
        );
      });

      it('declines a typed yes when a resize that leaves a shown row unable to fit is handled just after the answer is read', async () => {
        const deciding = fourRules();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          resizeWithAnswer: shortScreen,
        });

        declinedTooSmall(result, deciding);
        expect(result.stderr.endsWith(`${prompt}yes\n${policyTooSmall}`)).toBe(true);
      });

      it.each([
        ['accepts', 'yes\n', 0],
        ['declines', 'no\n', 2],
      ] as const)(
        'watches for resizes only while a prompt waits, and stops once the human %s',
        async (_, afterPrompt, exitCode) => {
          const deciding = sixtyFourRules();

          const result = await decide('accepted', deciding, { afterPrompt });

          expect(result.exitCode).toBe(exitCode);
          expect(result.screens.length).toBeGreaterThan(1);
          expect(result.resizeListenersAtPrompt).toBe(1);
          expect(result.resizeListeners).toBe(0);
        },
      );
    });
  });

  it('names every allow rule without a per-action limit as holding the largest limit', async () => {
    const limited = policyChange.document.rules[0]!;
    const unlimited = policyChange.document.rules[3]!;
    const deciding = requestWorld({
      ...policyChange,
      document: { defaultDecision: 'deny', rules: [unlimited, limited, unlimited] },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr.split('\n').slice(-11, -9)).toEqual([
      'Rules that allow: 1, 2, 3',
      'Largest per-action limit of the allow rules: no limit, rules 1, 3',
    ]);
  });

  it('names each execution posture a rule lists', async () => {
    const rule = policyChange.document.rules[3]!;
    const deciding = requestWorld({
      ...policyChange,
      document: {
        defaultDecision: 'deny',
        rules: [
          {
            ...rule,
            match: {
              ...rule.match,
              executionPostures: { kind: 'list', values: ['live_rail', 'paper_mode'] },
            },
          },
        ],
      },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain(
      '  Matches any effect type; any account; any instrument; any side; postures live_rail, paper_mode\n',
    );
  });

  it('says no rule allows when every rule only limits or denies', async () => {
    const [, budget, velocity] = policyChange.document.rules;
    const deciding = requestWorld({
      ...policyChange,
      document: { defaultDecision: 'deny', rules: [budget, velocity] },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr.split('\n').slice(-10, -1)).toEqual([
      'Rules that allow: none',
      'Default decision: deny',
      'Rules: 2',
      'This policy replaces the current policy and all of its rules.',
      '',
      ...requestedByAgentRows,
      '',
      `${prompt}yes`,
    ]);
  });

  it.each([
    ['effect types', 'effectTypes', 'Effect type', 'exchange-order'],
    ['accounts', 'accounts', 'Account', 'acct'],
    ['instruments', 'instruments', 'Instrument', 'BTC-USD'],
  ] as const)(
    'shows eight %s of a longer list, counts the rest, and names the command that shows them all',
    async (_, field, label, value) => {
      const values = Array.from({ length: 9 }, (_unused, index) => `${value}-${String(index + 1)}`);
      const rule = policyChange.document.rules[3]!;
      const deciding = requestWorld({
        ...policyChange,
        document: {
          defaultDecision: 'deny',
          rules: [{ ...rule, match: { ...rule.match, [field]: { kind: 'list', values } } }],
        },
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      const rows = result.stderr.split('\n');
      expect(rows.filter((row) => row.startsWith(`  ${label}: `))).toEqual([
        ...values.slice(0, 8).map((shown) => `  ${label}: "${shown}"`),
        `  ${label}: 1 more, not shown`,
      ]);
      expect(rows.slice(-8, -1)).toEqual([
        'Some lists are shortened. To see every value, run:',
        `stendar requests show "${requestId}"`,
        '',
        ...requestedByAgentRows,
        '',
        `${prompt}yes`,
      ]);
    },
  );

  it.each([
    ['effect types', 'effectTypes', 'Effect type', 'exchange-order'],
    ['accounts', 'accounts', 'Account', 'acct'],
    ['instruments', 'instruments', 'Instrument', 'BTC-USD'],
  ] as const)(
    'shows all eight %s of an eight-value list and does not call it shortened',
    async (_, field, label, value) => {
      const values = Array.from({ length: 8 }, (_unused, index) => `${value}-${String(index + 1)}`);
      const rule = policyChange.document.rules[3]!;
      const deciding = requestWorld({
        ...policyChange,
        document: {
          defaultDecision: 'deny',
          rules: [{ ...rule, match: { ...rule.match, [field]: { kind: 'list', values } } }],
        },
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      const rows = result.stderr.split('\n');
      expect(rows.filter((row) => row.startsWith(`  ${label}: `))).toEqual(
        values.map((shown) => `  ${label}: "${shown}"`),
      );
      expect(result.stderr).not.toContain('Some lists are shortened');
      expect(rows.slice(-7, -1)).toEqual([
        'This policy replaces the current policy and all of its rules.',
        '',
        ...requestedByAgentRows,
        '',
        `${prompt}yes`,
      ]);
    },
  );

  it.each([
    ['credential issuance', issueCredential],
    ['credential scope change', changeScopes],
    ['route management grant', routeGrant('grant')],
    ['policy change', policyChange],
  ])(
    'shows no terms of a %s and makes no decision call when stderr is not a terminal',
    async (_, proposal) => {
      const deciding = requestWorld(proposal);

      const result = await decide('accepted', deciding, {
        afterPrompt: 'yes\n',
        stderrNotTerminal: {},
      });

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(result.callsAtPrompt).toBeUndefined();
      expect(result.stderr).toBe(notOnTerminal);
    },
  );

  describe('a policy with no rules', () => {
    const allowAll = () =>
      requestWorld({ ...policyChange, document: { defaultDecision: 'allow', rules: [] } });

    it('shows its default decision, rule count and replacement notice', async () => {
      const deciding = requestWorld({
        ...policyChange,
        document: { defaultDecision: 'deny', rules: [] },
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toBe(
        [
          'Proposed policy',
          'Default decision: deny',
          'Rules: 0',
          'This policy replaces the current policy and all of its rules.',
          '',
          ...requestedByAgentRows,
          '',
          `${prompt}yes`,
          '',
        ].join('\n'),
      );
    });

    it.each([
      ['an 80 by 7', { rows: 7, columns: 80 }],
      ['a 40 by 10', { rows: 10, columns: 40 }],
      ['a 20 by 16', { rows: 16, columns: 20 }],
    ])(
      'declines with no decision call when %s terminal cannot show the default decision with the prompt',
      async (_, screen) => {
        const deciding = allowAll();

        const result = await decide('accepted', deciding, { afterPrompt: 'yes\n', screen });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'requests-decide-declined', requestId }),
        );
        expect(result.stderr).toBe(
          "The request was not accepted. The terminal is too small to show each rule's result and limits on one screen with the prompt. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.\n",
        );
      },
    );

    it.each([
      ['an 80 by 8', { rows: 8, columns: 80 }],
      ['a 40 by 11', { rows: 11, columns: 40 }],
      ['a 20 by 17', { rows: 17, columns: 20 }],
    ])(
      'accepts on %s terminal that shows the default decision above the prompt',
      async (_, screen) => {
        const deciding = allowAll();

        const result = await decide('accepted', deciding, { afterPrompt: 'yes\n', screen });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual([
          'authority.decision.begin',
          'authority.decision.accept',
        ]);
        expect(result.screens).toHaveLength(1);
        expect(result.screens[0]).toContain('Default decision: allow');
      },
    );
  });

  it.each<readonly [string, unknown, Record<string, unknown>?]>([
    ['credential issuance', issueCredential],
    ['credential scope change', changeScopes],
    ['route management grant', routeGrant('grant')],
    ['policy change', policyChange],
    ['emergency authority grant', emergencyGrant({ kind: 'global' }), emergencyReadPrompt()],
  ])(
    'declines a %s and makes no decision call when the human does not type yes',
    async (_, proposal, readPrompt) => {
      const deciding = requestWorld(proposal, { readPrompt });

      const result = await decide('accepted', deciding, { afterPrompt: 'no\n' });

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'requests-decide-declined', requestId }),
      );
      expect(
        result.stderr.endsWith(
          `${prompt}no\nThe request was not accepted. Run the command again and type yes to continue.\n`,
        ),
      ).toBe(true);
    },
  );

  it('declines and makes no decision call when the terminal input cannot be read', async () => {
    const deciding = requestWorld(policyChange);

    const result = await decide('accepted', deciding, 'failing');

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'requests-decide-declined', requestId }),
    );
    expect(result.stderr).toBe(
      'The request was not accepted. The terminal input could not be read.\n',
    );
  });

  it('declines with no decision call and releases the terminal input when Ctrl-C is typed while it drains, so no read keeps the command waiting', async () => {
    const deciding = requestWorld(issueCredential);

    const result = await decide('accepted', deciding, { typedDuringDrain: '\u0003' });

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(result.stderr).toBe(
      'The request was not accepted. Run the command again and type yes to continue.\n',
    );
    expect(result.stdinDestroyed).toBe(true);
  });

  it('declines when the terminal input ends before the human answers', async () => {
    const deciding = requestWorld(changeScopes);

    const result = await decide('accepted', deciding, {});

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
  });

  it('does not count a yes typed before the terms were shown', async () => {
    const deciding = requestWorld(routeGrant('grant'));

    const result = await decide('accepted', deciding, { typedAhead: 'yes\n' });

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
  });

  it.each<readonly [string, unknown, Record<string, unknown>?]>([
    ['credential issuance', issueCredential],
    ['credential scope change', changeScopes],
    ['route management grant', routeGrant('grant')],
    ['policy change', policyChange],
    ['emergency authority grant', emergencyGrant({ kind: 'global' }), emergencyReadPrompt()],
  ])(
    'refuses a %s with no terminal before it shows anything or decides',
    async (_, proposal, readPrompt) => {
      const deciding = requestWorld(proposal, { readPrompt });

      const result = await decide('accepted', deciding, 'piped');

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({ kind: 'requests-decide-declined', requestId }),
      );
      expect(result.stderr).toBe(
        'The request was not accepted. A person must accept it at a terminal. Run the command at a terminal and type yes.\n',
      );
    },
  );

  it('shows no terms and no prompt when the human rejects', async () => {
    const deciding = requestWorld(policyChange);

    const result = await decide('rejected', deciding);

    expect(result.exitCode).toBe(0);
    expect(decisionCalls(deciding.calls)).toEqual([
      'authority.decision.begin',
      'authority.decision.decline',
    ]);
    expect(result.stderr).toBe('');
  });

  it('escapes terminal control characters in agent-written values', async () => {
    const deciding = requestWorld(
      {
        ...issueCredential,
        displayName: 'worker\u001b[2J\nScope: "everything"',
      },
      { secret: `stendar_secret_${randomBytes(12).toString('hex')}` },
    );

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain('\u001b');
    expect(result.stderr).toContain('Name: "worker\\u001b[2J\\nScope: \\"everything\\""\n');
  });

  it('escapes agent-written policy accounts and instruments and keeps each row within 80 columns', async () => {
    const longAccount = `acct-${'x'.repeat(200)}-end`;
    const deciding = requestWorld({
      ...policyChange,
      document: {
        defaultDecision: 'deny',
        rules: [
          {
            ...policyChange.document.rules[0],
            match: {
              ...policyChange.document.rules[0]!.match,
              accounts: { kind: 'list', values: [longAccount] },
              instruments: { kind: 'list', values: ['BTC\u001b]0;owned\u0007-USD'] },
            },
          },
        ],
      },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(0);
    expect(result.stderr).not.toContain('\u001b');
    expect(result.stderr).not.toContain('\u0007');
    expect(result.stderr).toContain('  Instrument: "BTC\\u001b]0;owned\\u0007-USD"\n');
    expect(result.stderr).toMatch(/\n {2}Account: "acct-x+"\.\.\."x+-end"\n/u);
    expect(rowsWiderThan80(result.stderr)).toEqual([]);
  });

  it.each([
    ['a credential issuance with no expiry', { ...issueCredential, expiresAt: undefined }],
    ['a credential issuance with an unknown field', { ...issueCredential, extra: true }],
    ['a credential scope change with no scopes', { ...changeScopes, scopes: [] }],
    ['a route management change of an unknown kind', { ...routeGrant('grant'), change: 'own' }],
    [
      'a policy with an unknown default decision',
      { ...policyChange, document: { defaultDecision: 'maybe', rules: [] } },
    ],
  ])('reports %s as malformed before it shows anything or decides', async (_, proposal) => {
    const deciding = requestWorld(proposal);

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(3);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(result.stderr).not.toContain('Proposed');
    expect(result.stderr).not.toContain(prompt);
  });

  describe('an emergency authority grant', () => {
    it.each([
      ['resume', { kind: 'global' }, 'Scope: global'],
      ['resume', { kind: 'workspace', workspaceId: 'ws-main' }, 'Scope: workspace "ws-main"'],
      [
        'resume',
        { kind: 'connector', bindingId: 'bind-coinbase' },
        'Scope: connector "bind-coinbase"',
      ],
      [
        'resume',
        { kind: 'self', principalKind: 'agent', principalId: 'agent-7' },
        'Scope: self, agent "agent-7"',
      ],
      ['stop', { kind: 'global' }, 'Scope: global'],
    ] as const)(
      'shows the %s capability, the scope %j and the human it goes to, and accepts only after the human types yes',
      async (capability, scope, scopeRow) => {
        const proposal = emergencyGrant(scope, capability);
        const deciding = emergencyWorld(
          proposal,
          emergencyReadPrompt({ kind: 'human', id: 'human-2' }, proposal),
        );

        const result = await decide('accepted', deciding);

        expect(result.exitCode).toBe(0);
        expect(result.callsAtPrompt).toEqual([
          'authority.control-change.read',
          'authority.control-change.read',
        ]);
        expect(decisionCalls(deciding.calls)).toEqual([
          'authority.decision.begin',
          'authority.decision.accept',
        ]);
        expect(result.stderr).toBe(
          [
            'Proposed emergency authority',
            `Capability: ${capability}`,
            scopeRow,
            'Granted to: human "human-2"',
            `Accepting lets this human use emergency ${capability} at this scope.`,
            '',
            ...humanRequesterRows('human-2'),
            '',
            `${prompt}yes`,
            '',
          ].join('\n'),
        );
        expect(JSON.parse(result.stdout)).toMatchObject({ kind: 'decided', outcome: 'accepted' });
      },
    );

    const longestToken = (prefix: string): string => `${prefix}${'x'.repeat(128 - prefix.length)}`;

    it.each([
      [
        'workspace',
        { kind: 'workspace', workspaceId: longestToken('ws-') },
        `Scope: workspace "${longestToken('ws-')}"`,
      ],
      [
        'connector',
        { kind: 'connector', bindingId: longestToken('bind-') },
        `Scope: connector "${longestToken('bind-')}"`,
      ],
      [
        'self',
        { kind: 'self', principalKind: 'automation', principalId: longestToken('auto-') },
        `Scope: self, automation "${longestToken('auto-')}"`,
      ],
    ] as const)(
      'shows a %s scope ID of the longest valid length and the human it goes to in full above the prompt, broken into rows narrower than the terminal',
      async (_, scope, scopeRow) => {
        const recipient = longestToken('human-');
        const recipientRow = `Granted to: human "${recipient}"`;
        const proposal = emergencyGrant(scope);
        const deciding = emergencyWorld(
          proposal,
          emergencyReadPrompt({ kind: 'human', id: recipient }, proposal),
        );

        const result = await decide('accepted', deciding);

        expect(result.exitCode).toBe(0);
        const terms = [
          'Proposed emergency authority',
          'Capability: resume',
          scopeRow.slice(0, 79),
          scopeRow.slice(79),
          recipientRow.slice(0, 79),
          recipientRow.slice(79),
          'Accepting lets this human use emergency resume at this scope.',
        ];
        expect(result.stderr).toBe(
          [...terms, '', ...humanRequesterRows(recipient), '', `${prompt}yes`, ''].join('\n'),
        );
        expect(result.screens).toEqual([
          [...terms, '', ...humanRequesterRows(recipient), '', prompt],
        ]);
      },
    );

    it.each([
      ['narrow', { rows: 28, columns: 20 }],
      ['short', { rows: 11, columns: 80 }],
    ])(
      'shows a longest valid scope ID in full on one screen with the prompt, in rows narrower than a %s terminal that can hold it',
      async (_, screen) => {
        const scope = { kind: 'workspace', workspaceId: longestToken('ws-') } as const;
        const deciding = emergencyWorld(emergencyGrant(scope));

        const result = await decide('accepted', deciding, { afterPrompt: 'yes\n', screen });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual([
          'authority.decision.begin',
          'authority.decision.accept',
        ]);
        expect(result.screens).toHaveLength(1);
        const shownTerms = result.screens[0]!.slice(0, result.screens[0]!.indexOf(''));
        expect(shownTerms.join('')).toMatch(/^Proposed emergency authority/u);
        expect(shownTerms.join('')).toContain(`Scope: workspace "${longestToken('ws-')}"`);
        for (const row of shownTerms) expect(row.length).toBeLessThan(screen.columns);
        expect(result.screens[0]!.at(-1)).toBe(prompt);
      },
    );

    it('refuses with no terms, prompt or decision call when an active emergency grant already has its terms', async () => {
      const activeGrant = `emg_${'c'.repeat(32)}`;
      const deciding = requestWorld(emergencyGrant({ kind: 'global' }), {
        readPrompt: emergencyReadPrompt(),
        sameTerms: { active: [activeGrant], pending: [], refusesWhileActive: true },
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(2);
      expect(result.callsAtPrompt).toBeUndefined();
      expect(deciding.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
      ]);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({
          kind: 'requests-decide-declined',
          requestId,
          sameTermsActive: [activeGrant],
        }),
      );
      expect(result.stderr).toBe(
        `The request was not accepted. An active emergency grant already has these terms: "${activeGrant}". Stendar accepts no second one while it stays active. Reject this request with --reject.\n`,
      );
    });

    it('names an active emergency grant with its terms above the prompt and says that accepting issues another one when the daemon says it accepts such a request', async () => {
      const activeGrant = `emg_${'c'.repeat(32)}`;
      const deciding = requestWorld(emergencyGrant({ kind: 'global' }), {
        readPrompt: emergencyReadPrompt(),
        sameTerms: { active: [activeGrant], pending: [], refusesWhileActive: false },
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      expect(decisionCalls(deciding.calls)).toEqual([
        'authority.decision.begin',
        'authority.decision.accept',
      ]);
      expect(result.stderr).toBe(
        [
          'Proposed emergency authority',
          'Capability: resume',
          'Scope: global',
          'Granted to: human "human-2"',
          'Accepting lets this human use emergency resume at this scope.',
          '',
          ...humanRequesterRows('human-2'),
          '',
          `Already active with the same terms: emergency grant "${activeGrant}"`,
          'Accepting issues another emergency grant with these terms.',
          '',
          `${prompt}yes`,
          '',
        ].join('\n'),
      );
    });

    it('names each other pending emergency request with the same terms above the prompt and says only one of them can be accepted', async () => {
      const pendingRequest = `ccr_${'d'.repeat(32)}`;
      const deciding = requestWorld(emergencyGrant({ kind: 'global' }), {
        readPrompt: emergencyReadPrompt(),
        sameTerms: { active: [], pending: [pendingRequest], refusesWhileActive: true },
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(0);
      expect(decisionCalls(deciding.calls)).toEqual([
        'authority.decision.begin',
        'authority.decision.accept',
      ]);
      expect(result.stderr).toBe(
        [
          'Proposed emergency authority',
          'Capability: resume',
          'Scope: global',
          'Granted to: human "human-2"',
          'Accepting lets this human use emergency resume at this scope.',
          '',
          ...humanRequesterRows('human-2'),
          '',
          `Also pending with the same terms: request "${pendingRequest}"`,
          'Stendar accepts only one of these requests while its grant stays active.',
          '',
          `${prompt}yes`,
          '',
        ].join('\n'),
      );
    });

    it('counts the rows that name other pending requests when it checks that the emergency terms fit on one screen with the prompt', async () => {
      const screen = { rows: 10, columns: 80 };
      const alone = emergencyWorld();
      const withPending = requestWorld(emergencyGrant({ kind: 'global' }), {
        readPrompt: emergencyReadPrompt(),
        sameTerms: { active: [], pending: [`ccr_${'d'.repeat(32)}`], refusesWhileActive: true },
      });

      const fits = await decide('accepted', alone, { afterPrompt: 'yes\n', screen });
      const tooSmall = await decide('accepted', withPending, { afterPrompt: 'yes\n', screen });

      expect(fits.exitCode).toBe(0);
      expect(tooSmall.exitCode).toBe(2);
      expect(decisionCalls(withPending.calls)).toEqual([]);
      expect(tooSmall.stderr).toBe(
        'The request was not accepted. The terminal is too small to show the complete emergency authority terms, with every ID in full, on one screen with the prompt. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.\n',
      );
    });

    it('refuses before it shows the terms when the read after routing first finds an active emergency grant with its terms', async () => {
      const activeGrant = `emg_${'c'.repeat(32)}`;
      const deciding = requestWorld(emergencyGrant({ kind: 'global' }), {
        readPrompt: emergencyReadPrompt(),
        sameTerms: { active: [activeGrant], pending: [], refusesWhileActive: true },
        routedAfterFirstRead: true,
      });

      const result = await decide('accepted', deciding);

      expect(result.exitCode).toBe(2);
      expect(result.callsAtPrompt).toBeUndefined();
      expect(deciding.calls.map((call) => call.operationId)).toEqual([
        'authority.control-change.read',
        'authority.routing.retry',
        'authority.control-change.read',
      ]);
      expect(JSON.parse(result.stdout)).toEqual(
        failureEnvelope({
          kind: 'requests-decide-declined',
          requestId,
          sameTermsActive: [activeGrant],
        }),
      );
    });

    it.each([
      ['too narrow for a longest valid scope ID', { rows: 24, columns: 12 }, longestToken('ws-')],
      ['too short for a longest valid scope ID', { rows: 9, columns: 80 }, longestToken('ws-')],
      ['too short for any grant', { rows: 8, columns: 80 }, 'ws-main'],
      ['one column wide', { rows: 24, columns: 1 }, 'ws-main'],
    ])(
      'declines with no decision call and says why when the terminal is %s',
      async (_, screen, workspaceId) => {
        const deciding = emergencyWorld(emergencyGrant({ kind: 'workspace', workspaceId }));

        const result = await decide('accepted', deciding, { afterPrompt: 'yes\n', screen });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'requests-decide-declined', requestId }),
        );
        expect(result.stderr).toBe(
          'The request was not accepted. The terminal is too small to show the complete emergency authority terms, with every ID in full, on one screen with the prompt. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.\n',
        );
      },
    );

    describe('when the terminal is resized', () => {
      const emergencyTooSmall =
        'The request was not accepted. The terminal is too small to show the complete emergency authority terms, with every ID in full, on one screen with the prompt. Make the terminal larger, such as 80 columns by 24 rows, and run the command again.\n';
      const longestScope = { kind: 'workspace', workspaceId: longestToken('ws-') } as const;
      const longestScopeRow = `Scope: workspace "${longestToken('ws-')}"`;
      const termsBeforePrompt = (stderr: string): readonly string[] =>
        stderr.slice(0, stderr.indexOf('\n\n')).split('\n');

      it('lays the terms out for the size the terminal has when they are shown, not the size it had when the command started', async () => {
        const deciding = emergencyWorld(emergencyGrant(longestScope));

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          resizeOnDrain: { rows: 28, columns: 20 },
        });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual([
          'authority.decision.begin',
          'authority.decision.accept',
        ]);
        const terms = termsBeforePrompt(result.stderr);
        expect(terms.join('')).toBe(
          [
            'Proposed emergency authority',
            'Capability: resume',
            longestScopeRow,
            'Granted to: human "human-2"',
            'Accepting lets this human use emergency resume at this scope.',
          ].join(''),
        );
        for (const row of terms) expect(row.length).toBeLessThan(20);
      });

      it('shows the terms when a terminal that was too small at the start is made large enough before they are shown', async () => {
        const deciding = emergencyWorld(emergencyGrant(longestScope));

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          screen: { rows: 24, columns: 12 },
          resizeOnDrain: standardScreen,
        });

        expect(result.exitCode).toBe(0);
        expect(decisionCalls(deciding.calls)).toEqual([
          'authority.decision.begin',
          'authority.decision.accept',
        ]);
        expect(termsBeforePrompt(result.stderr)).toContain(longestScopeRow.slice(0, 79));
      });

      it.each([
        ['too narrow', { rows: 24, columns: 12 }],
        ['too short', { rows: 9, columns: 80 }],
      ])(
        'declines with no decision call and shows no terms when the terminal is made %s before the terms are shown',
        async (_, to) => {
          const deciding = emergencyWorld(emergencyGrant(longestScope));

          const result = await decide('accepted', deciding, {
            afterPrompt: 'yes\n',
            resizeOnDrain: to,
          });

          expect(result.exitCode).toBe(2);
          expect(decisionCalls(deciding.calls)).toEqual([]);
          expect(JSON.parse(result.stdout)).toEqual(
            failureEnvelope({ kind: 'requests-decide-declined', requestId }),
          );
          expect(result.stderr).toBe(emergencyTooSmall);
        },
      );

      it.each([
        ['narrower than a shown row', [{ to: { rows: 24, columns: 40 }, event: true }]],
        ['too short for the shown rows', [{ to: { rows: 9, columns: 80 }, event: true }]],
        [
          'narrower than a shown row and then back to its size',
          [
            { to: { rows: 24, columns: 40 }, event: true },
            { to: standardScreen, event: true },
          ],
        ],
        [
          'too short for the shown rows and then back to its size',
          [
            { to: { rows: 9, columns: 80 }, event: true },
            { to: standardScreen, event: true },
          ],
        ],
        [
          'narrower than a shown row with no resize event',
          [{ to: { rows: 24, columns: 40 }, event: false }],
        ],
      ] as const)(
        'declines the typed yes with no decision call when the terminal is made %s while the prompt waits',
        async (_, resizesAtPrompt) => {
          const deciding = emergencyWorld(emergencyGrant(longestScope));

          const result = await decide('accepted', deciding, {
            afterPrompt: 'yes\n',
            resizesAtPrompt,
          });

          expect(result.exitCode).toBe(2);
          expect(decisionCalls(deciding.calls)).toEqual([]);
          expect(JSON.parse(result.stdout)).toEqual(
            failureEnvelope({ kind: 'requests-decide-declined', requestId }),
          );
          expect(termsBeforePrompt(result.stderr)).toContain(longestScopeRow.slice(0, 79));
          expect(result.stderr.endsWith(`${prompt}yes\n${emergencyTooSmall}`)).toBe(true);
        },
      );

      it.each([
        ['smaller but still large enough for every shown row', { rows: 10, columns: 70 }],
        ['larger', { rows: 50, columns: 200 }],
      ])(
        'accepts the typed yes when the terminal is made %s while the prompt waits',
        async (_, to) => {
          const deciding = emergencyWorld(emergencyGrant({ kind: 'global' }));

          const result = await decide('accepted', deciding, {
            afterPrompt: 'yes\n',
            resizesAtPrompt: [{ to, event: true }],
          });

          expect(result.exitCode).toBe(0);
          expect(decisionCalls(deciding.calls)).toEqual([
            'authority.decision.begin',
            'authority.decision.accept',
          ]);
        },
      );

      it('reports an answer other than yes as declined, not as too small, after a resize that still fits', async () => {
        const deciding = emergencyWorld(emergencyGrant({ kind: 'global' }));

        const result = await decide('accepted', deciding, {
          afterPrompt: 'no\n',
          resizesAtPrompt: [{ to: { rows: 10, columns: 70 }, event: true }],
        });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(result.stderr).toMatch(
          /Accept this request\? Type yes to continue: no\nThe request was not accepted\. Run the command again and type yes to continue\.\n$/u,
        );
      });

      it('declines a typed yes when a resize that leaves a shown row unable to fit is handled just after the answer is read', async () => {
        const deciding = emergencyWorld(emergencyGrant(longestScope));

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          resizeWithAnswer: { rows: 24, columns: 40 },
        });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(result.stderr.endsWith(`${prompt}yes\n${emergencyTooSmall}`)).toBe(true);
      });

      it.each([
        ['accepts', 'yes\n', 0],
        ['declines', 'no\n', 2],
      ] as const)(
        'watches for resizes only while the prompt waits, and stops once the human %s',
        async (_, afterPrompt, exitCode) => {
          const deciding = emergencyWorld(emergencyGrant({ kind: 'global' }));

          const result = await decide('accepted', deciding, { afterPrompt });

          expect(result.exitCode).toBe(exitCode);
          expect(result.resizeListenersAtPrompt).toBe(1);
          expect(result.resizeListeners).toBe(0);
        },
      );
    });

    it('says a person must accept at a terminal, not that the terminal is too small, when there is no terminal', async () => {
      const scope = { kind: 'workspace', workspaceId: longestToken('ws-') } as const;
      const deciding = emergencyWorld(emergencyGrant(scope));

      const result = await decide('accepted', deciding, 'piped', { rows: 6, columns: 12 });

      expect(result.exitCode).toBe(2);
      expect(decisionCalls(deciding.calls)).toEqual([]);
      expect(result.stderr).toBe(
        'The request was not accepted. A person must accept it at a terminal. Run the command at a terminal and type yes.\n',
      );
    });

    it.each([
      ['is sent to /dev/null', {}],
      ['is piped, as with 2>&1 | cat', { isTTY: false }],
      ['says it is a terminal only as text', { isTTY: 'true' }],
    ])(
      'declines with no decision call and shows no terms when stdin is a terminal and stderr %s',
      async (_, stderrNotTerminal) => {
        const deciding = emergencyWorld();

        const result = await decide('accepted', deciding, {
          afterPrompt: 'yes\n',
          stderrNotTerminal,
        });

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'requests-decide-declined', requestId }),
        );
        expect(result.stderr).toBe(notOnTerminal);
      },
    );

    it.each([
      ['at a terminal', { afterPrompt: 'yes\n' }],
      ['with no terminal', 'piped'],
    ] as const)(
      'declines with no decision call when the read carries no decision prompt because the request is assigned to another human, %s',
      async (_, answer) => {
        const deciding = emergencyWorld(emergencyGrant({ kind: 'global' }), null);

        const result = await decide('accepted', deciding, answer);

        expect(result.exitCode).toBe(2);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'requests-decide-declined', requestId }),
        );
        expect(result.stderr).toBe(
          'The request was not accepted. Only the human the request is assigned to can accept it. Run stendar requests show with the request ID to see who that is.\n',
        );
      },
    );

    it.each([
      ['another human', 'human-3'],
      ['a human ID with terminal control characters', 'human-2\u001b[2J'],
    ])(
      'reports a decision prompt whose grant goes to %s, not the requester the request names, as malformed before it shows anything or decides',
      async (_, actorId) => {
        const deciding = emergencyWorld(
          emergencyGrant({ kind: 'global' }),
          { ...emergencyReadPrompt(), actor: { kind: 'human', id: actorId } },
          requestedByHuman('human-2'),
        );

        const result = await decide('accepted', deciding);

        expect(result.exitCode).toBe(3);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
        );
        expect(result.stderr).toBe('malformed runtime response\n');
      },
    );

    it.each([
      ['a decision prompt with no requester', { ...emergencyReadPrompt(), actor: undefined }],
      ['a requester that is not a human', emergencyReadPrompt({ kind: 'agent', id: 'agent-7' })],
      ['a requester with no ID', { ...emergencyReadPrompt(), actor: { kind: 'human' } }],
      [
        'a decision prompt for another request',
        { ...emergencyReadPrompt(), requestId: `ccr_${'b'.repeat(32)}` },
      ],
      ['a decision prompt that is not an object', 'decision-prompt'],
      ['no decision prompt field', noReadPrompt],
    ])(
      'reports a read with %s as malformed before it shows anything or decides',
      async (_, readPrompt) => {
        const deciding = emergencyWorld(emergencyGrant({ kind: 'global' }), readPrompt);

        const result = await decide('accepted', deciding);

        expect(result.exitCode).toBe(3);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(JSON.parse(result.stdout)).toEqual(
          failureEnvelope({ kind: 'command-failed', code: 'MALFORMED_RESPONSE' }),
        );
        expect(result.stderr).toBe('malformed runtime response\n');
      },
    );

    it.each([
      [
        'an unknown capability',
        { kind: 'grant_emergency_authority', capability: 'own', scope: { kind: 'global' } },
      ],
      [
        'an unknown scope',
        { kind: 'grant_emergency_authority', capability: 'resume', scope: { kind: 'everywhere' } },
      ],
      ['an unknown field', { ...emergencyGrant({ kind: 'global' }), extra: true }],
    ])(
      'reports a grant with %s as malformed before it shows anything or decides',
      async (_, proposal) => {
        const deciding = emergencyWorld(proposal);

        const result = await decide('accepted', deciding);

        expect(result.exitCode).toBe(3);
        expect(decisionCalls(deciding.calls)).toEqual([]);
        expect(result.stderr).not.toContain('Proposed');
      },
    );

    it('shows no terms and no prompt when the human rejects it', async () => {
      const deciding = emergencyWorld(emergencyGrant({ kind: 'global' }), null);

      const result = await decide('rejected', deciding);

      expect(result.exitCode).toBe(0);
      expect(decisionCalls(deciding.calls)).toEqual([
        'authority.decision.begin',
        'authority.decision.decline',
      ]);
      expect(result.stderr).toBe('');
    });
  });

  it('declines with no decision call an accept of a kind this command cannot show', async () => {
    const deciding = requestWorld({ kind: 'grant_everything', scope: { kind: 'global' } });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'requests-decide-declined', requestId }),
    );
    expect(result.stderr).toBe(
      'The request was not accepted. This version of stendar cannot show the terms of this kind of request, so it cannot accept it. Run stendar requests show with the request ID to read it, or reject it with --reject.\n',
    );
  });

  it('reports a proposal with no kind as malformed before it decides', async () => {
    const deciding = requestWorld({ capability: 'resume', scope: { kind: 'global' } });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(3);
    expect(decisionCalls(deciding.calls)).toEqual([]);
  });

  it('still rejects a request of a kind this command cannot show', async () => {
    const deciding = requestWorld({ kind: 'grant_everything' });

    const result = await decide('rejected', deciding);

    expect(result.exitCode).toBe(0);
    expect(decisionCalls(deciding.calls)).toEqual([
      'authority.decision.begin',
      'authority.decision.decline',
    ]);
  });

  it('never shows the terms of a proposal that changed between the two reads', async () => {
    const deciding = requestWorld(changeScopes, {
      proposalOnLaterReads: { ...changeScopes, scopes: ['account:read', 'credential:issue'] },
    });

    const result = await decide('accepted', deciding);

    expect(result.exitCode).toBe(2);
    expect(decisionCalls(deciding.calls)).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual(
      failureEnvelope({ kind: 'command-failed', code: 'REQUEST_CHANGED' }),
    );
    expect(result.stderr).toBe('The request changed after it was shown. Run the command again.\n');
  });
});
