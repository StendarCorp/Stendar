import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { ClientProtocolError } from '@stendar/client-protocol';
import {
  CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE,
  CONTROL_CHANGE_SAME_TERMS_OPERATION,
} from '@stendar/control/authority/control-changes';
import { controlChangeRequestContracts } from '@stendar/control/authority/operations';
import {
  executeCuratedCommand,
  type CuratedCommand,
  type CuratedConnection,
  type CuratedRuntime,
} from '../src/integration/curated.js';
import { isGrantKind } from '../src/integration/curated-same-terms.js';
import { standingRequestCommand } from '../src/integration/curated-standing-authorizations.js';
import { matching } from '../../../tests/matchers.js';
import { requestedByAgent } from './request-requester-fixture.js';
import { runtimeRefusals, withoutReplies } from './runtime-refusals.js';
import { unusedClient } from './checked-client.js';

const requestId = `ccr_${'c'.repeat(32)}`;
const otherRequestId = `ccr_${'e'.repeat(32)}`;
const revisionDigest = 'c'.repeat(64);
const issuedCredentialId = `cred_${'f'.repeat(32)}`;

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

const connection = (invoke: CuratedConnection['invoke']): CuratedConnection => ({
  client: unusedClient,
  capabilities: async () => ({ kind: 'capabilities' }),
  invoke,
  beginFreshChallenge: async () => {
    throw new Error('a create-and-accept command never uses the fresh challenge path');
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
  session: { humanId: 'human-1', sessionId: 'session-1', runtimeInstanceId: 'runtime-1' },
});

const previewed = (sameTerms: unknown) => ({ kind: 'previewed', sameTerms });

const pendingRequest = {
  id: requestId,
  state: 'pending',
  recordVersion: 1,
  revisionDigest,
  decisionEpoch: 1,
  requester: requestedByAgent,
  assignment: { version: 1, assignedHumanId: 'human-1', humanAuthorityEpoch: 2 },
};

const createdRequest = (sameTerms: unknown) => ({
  kind: 'accepted',
  sameTerms,
  request: pendingRequest,
});

const visibleRequest = (sameTerms: unknown) => ({
  kind: 'visible',
  request: { ...pendingRequest, proposal: { kind: 'create_standing_authorization' } },
  prompt: null,
  sameTerms,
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

const decided = { kind: 'decided', outcome: 'accepted', credentialId: issuedCredentialId };

const staleAcceptance = {
  kind: 'action_stale',
  request: { id: requestId, state: 'pending', recordVersion: 1, revisionDigest },
};

const withdrawn = {
  kind: 'requester_withdrawn',
  request: { id: requestId, state: 'requester_withdrawn', recordVersion: 2, revisionDigest },
};

interface Answers {
  readonly preview?: unknown;
  readonly created?: unknown;
  readonly begun?: unknown;
  readonly accepted?: unknown;
  readonly reread?: unknown;
  readonly withdrawal?: unknown;
  readonly withdrawalThrows?: unknown;
}

const stepOf = (event: string): readonly string[] => {
  if (event.startsWith('stderr:')) {
    return event.includes('with the same terms') ? ['notice'] : [];
  }
  switch (event) {
    case CONTROL_CHANGE_SAME_TERMS_OPERATION:
      return ['preview'];
    case 'authority.control-change.create':
      return ['create'];
    case 'authority.control-change.withdraw':
      return ['withdraw'];
    case 'authority.control-change.read':
      return ['read'];
    case 'authority.decision.accept':
      return ['decide'];
    default:
      return [];
  }
};

const capture = (events: string[], label?: string) => {
  let value = '';
  return {
    stream: new Writable({
      write(chunk, _encoding, done) {
        value += String(chunk);
        if (label !== undefined) events.push(`${label}${String(chunk)}`);
        done();
      },
    }),
    value: () => value,
  };
};

const run = async (command: CuratedCommand, answers: Answers) => {
  const events: string[] = [];
  const stdout = capture(events);
  const stderr = capture(events, 'stderr:');
  const descriptors = new Map<number, string>();
  const invoke = vi.fn(async (operationId: string) => {
    events.push(operationId);
    switch (operationId) {
      case CONTROL_CHANGE_SAME_TERMS_OPERATION:
        return answers.preview ?? previewed(null);
      case 'authority.control-change.create':
        return answers.created ?? createdRequest(null);
      case 'authority.control-change.read':
        return answers.reread ?? visibleRequest(null);
      case 'authority.control-change.withdraw':
        if ('withdrawalThrows' in answers) throw answers.withdrawalThrows;
        return answers.withdrawal ?? withdrawn;
      case 'authority.decision.begin':
        return answers.begun ?? decisionBegun;
      case 'authority.decision.accept':
        return answers.accepted ?? decided;
      case 'authority.issuance-secret.reveal':
        return { kind: 'revealed', credentialId: issuedCredentialId, secret: 'credential-secret' };
      default:
        throw new Error(`unexpected operation ${operationId}`);
    }
  });
  const runtime: CuratedRuntime = {
    stdout: stdout.stream,
    stderr: stderr.stream,
    connect: () => connection(invoke),
    writeDescriptor: (fd, text) => {
      descriptors.set(fd, (descriptors.get(fd) ?? '') + text);
    },
  };
  const exitCode = await executeCuratedCommand(command, runtime);
  return {
    exitCode,
    stdout: stdout.value(),
    stderr: stderr.value(),
    steps: events.flatMap(stepOf),
  };
};

type GrantKind = keyof typeof CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE;

interface CreateAndAcceptCommand {
  readonly command: CuratedCommand;
  readonly activeGrantId: string;
  readonly noun: string;
}

interface GrantKindCase extends CreateAndAcceptCommand {
  readonly kind: GrantKind;
  readonly refusesWhileActive: boolean;
}

const createAndAcceptCommands = {
  create_standing_authorization: {
    command: standingRequestCommand({ document: grantDocument, expiryFilled: false }, new Set()),
    activeGrantId: `sta_${'b'.repeat(32)}`,
    noun: 'standing authorization',
  },
  grant_emergency_authority: {
    command: { kind: 'emergency-authority', capability: 'stop', scope: { kind: 'global' } },
    activeGrantId: `emg_${'d'.repeat(32)}`,
    noun: 'emergency grant',
  },
  issue_credential: {
    command: {
      kind: 'credential-issue',
      principalKind: 'agent',
      name: 'worker',
      scopes: ['audit:read'],
      expiresIn: undefined,
      secretOutput: { kind: 'descriptor', fd: 7 },
    },
    activeGrantId: `cred_${'a'.repeat(32)}`,
    noun: 'credential',
  },
} as const satisfies Readonly<Record<GrantKind, CreateAndAcceptCommand>>;

const grantKindCases: readonly GrantKindCase[] = Object.entries(createAndAcceptCommands).flatMap(
  ([kind, subject]) =>
    isGrantKind(kind)
      ? [
          {
            ...subject,
            kind,
            refusesWhileActive: CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE[kind],
          },
        ]
      : [],
);

const refusingCases = grantKindCases.filter((subject) => subject.refusesWhileActive);

describe.each(grantKindCases)('a create-and-accept command for $kind', (subject) => {
  const { refusesWhileActive } = subject;
  it('names the pending request with the same terms before it creates anything, then creates and accepts', async () => {
    const result = await run(subject.command, {
      preview: previewed({
        active: [],
        pending: [otherRequestId],
        refusesWhileActive,
      }),
    });

    expect(result.exitCode).toBe(0);
    expect(result.steps).toEqual(['preview', 'notice', 'create', 'decide']);
    expect(result.stderr).toContain(
      `Also pending with the same terms: request "${otherRequestId}"`,
    );
  });

  it('creates nothing and names the active grant when a grant with the same terms is active and the grant kind refuses a second one, and otherwise says accepting issues another', async () => {
    const result = await run(subject.command, {
      preview: previewed({
        active: [subject.activeGrantId],
        pending: [],
        refusesWhileActive,
      }),
    });

    if (refusesWhileActive) {
      expect(result.exitCode).toBe(2);
      expect(result.steps).toEqual(['preview']);
      expect(JSON.parse(result.stdout)).toEqual(
        matching.objectContaining({
          result: {
            kind: 'same-terms-grant-active',
            sameTermsActive: [subject.activeGrantId],
          },
        }),
      );
      expect(result.stderr).toContain(
        `Stendar created no request. An active ${subject.noun} already has these terms: "${subject.activeGrantId}". Stendar accepts no second one while it stays active.`,
      );
      return;
    }
    expect(result.exitCode).toBe(0);
    expect(result.steps).toEqual(['preview', 'notice', 'create', 'decide']);
    expect(result.stderr).toContain(
      `Already active with the same terms: ${subject.noun} "${subject.activeGrantId}"`,
    );
    expect(result.stderr).toContain(`Accepting issues another ${subject.noun} with these terms.`);
  });
});

describe.each(refusingCases)(
  'a create-and-accept command for $kind whose twin appears after the same-terms read',
  (subject) => {
    const activeAfterPreview = {
      active: [subject.activeGrantId],
      pending: [],
      refusesWhileActive: true,
    };

    it('withdraws the request it created and never begins a decision when the create answer names an active grant with the same terms', async () => {
      const result = await run(subject.command, {
        created: createdRequest(activeAfterPreview),
      });

      expect(result.exitCode).toBe(2);
      expect(result.steps).toEqual(['preview', 'create', 'withdraw']);
      expect(JSON.parse(result.stdout)).toEqual(
        matching.objectContaining({
          result: {
            kind: 'requests-decide-declined',
            requestId,
            sameTermsActive: [subject.activeGrantId],
          },
        }),
      );
      expect(result.stderr).toContain(
        `An active ${subject.noun} already has these terms: "${subject.activeGrantId}".`,
      );
      expect(result.stderr).toContain('Stendar withdrew the request it created.');
    });

    it('reads the request again and withdraws it when the runtime refuses the decision as stale because a grant with the same terms became active', async () => {
      const result = await run(subject.command, {
        accepted: staleAcceptance,
        reread: visibleRequest(activeAfterPreview),
      });

      expect(result.exitCode).toBe(2);
      expect(result.steps).toEqual(['preview', 'create', 'decide', 'read', 'withdraw']);
      expect(JSON.parse(result.stdout)).toEqual(
        matching.objectContaining({
          result: {
            kind: 'requests-decide-declined',
            requestId,
            sameTermsActive: [subject.activeGrantId],
          },
        }),
      );
      expect(result.stderr).toContain('Stendar withdrew the request it created.');
    });

    it('reports the stale decision itself when the read after it names no active grant with the same terms', async () => {
      const result = await run(subject.command, { accepted: staleAcceptance });

      expect(result.exitCode).toBe(2);
      expect(result.steps).toEqual(['preview', 'create', 'decide', 'read']);
      expect(JSON.parse(result.stdout)).toEqual(
        matching.objectContaining({ result: matching.objectContaining({ kind: 'action_stale' }) }),
      );
    });
  },
);

describe.each(grantKindCases)('a create-and-accept command for $kind after begin', (subject) => {
  const beginTable = controlChangeRequestContracts.begin.resultOutcomes;
  const beginOutcomes: Readonly<Record<string, string>> =
    beginTable.kind === 'by-result-kind' ? beginTable.outcomes : {};

  it.each([
    { kind: 'challenge_limit' },
    { kind: 'decided', outcome: 'accepted', credentialId: issuedCredentialId },
    staleAcceptance,
  ])(
    'reports a begin answered $kind with the exit the begin contract declares and decides nothing',
    async (answer) => {
      const result = await run(subject.command, { begun: answer });

      expect(result.exitCode).toBe(beginOutcomes[answer.kind] === 'succeeded' ? 0 : 2);
      expect(result.steps).toEqual(['preview', 'create']);
      expect(JSON.parse(result.stdout)).toEqual(matching.objectContaining({ result: answer }));
    },
  );

  it('reports a malformed response when begin answers begun without its challenge', async () => {
    const result = await run(subject.command, {
      begun: { kind: 'begun', challengeId: 'challenge-1' },
    });

    expect(result.exitCode).toBe(3);
    expect(result.steps).toEqual(['preview', 'create']);
    expect(JSON.parse(result.stdout)).toEqual(
      matching.objectContaining({
        result: { kind: 'command-failed', code: 'MALFORMED_RESPONSE' },
      }),
    );
  });
});

describe.each(grantKindCases)(
  'a create-and-accept command for $kind on an answer without its kind',
  (subject) => {
    it('reports a malformed response and decides nothing when the create answer has no kind', async () => {
      const result = await run(subject.command, {
        created: { sameTerms: null, request: pendingRequest },
      });

      expect(result.exitCode).toBe(3);
      expect(result.steps).toEqual(['preview', 'create']);
      expect(JSON.parse(result.stdout)).toEqual(
        matching.objectContaining({
          result: { kind: 'command-failed', code: 'MALFORMED_RESPONSE' },
        }),
      );
    });

    it('reports a malformed response when the acceptance has no kind', async () => {
      const result = await run(subject.command, {
        accepted: { outcome: 'accepted', credentialId: issuedCredentialId },
      });

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toEqual(
        matching.objectContaining({
          result: { kind: 'command-failed', code: 'MALFORMED_RESPONSE' },
        }),
      );
    });
  },
);

describe.each(grantKindCases)(
  'a create-and-accept command for $kind on a runtime refusal',
  (subject) => {
    it.each(runtimeRefusals('authority.control-change.create'))(
      'prints %s at the create step, exits 2 and decides nothing',
      async (_, refusal) => {
        const result = await run(subject.command, { created: refusal });

        expect(result.exitCode).toBe(2);
        expect(result.steps).toEqual(['preview', 'create']);
        expect(JSON.parse(result.stdout)).toEqual(matching.objectContaining({ result: refusal }));
      },
    );

    it.each(runtimeRefusals('authority.decision.accept'))(
      'prints %s at the acceptance and exits 2',
      async (_, refusal) => {
        const result = await run(subject.command, { accepted: refusal });

        expect(result.exitCode).toBe(2);
        expect(JSON.parse(result.stdout)).toEqual(matching.objectContaining({ result: refusal }));
      },
    );
  },
);

describe('credential issue after the acceptance answers', () => {
  const issue = createAndAcceptCommands.issue_credential.command;

  it('exits 2 with the answer when the runtime refuses the acceptance, as the accept contract declares', async () => {
    const stale = { kind: 'assignment_stale', reason: 'the request was routed again' };
    const result = await run(issue, { accepted: stale });

    expect(result.exitCode).toBe(2);
    expect(result.steps).toEqual(['preview', 'create', 'decide']);
    expect(JSON.parse(result.stdout)).toEqual(matching.objectContaining({ result: stale }));
  });

  it.each([
    ['carries no kind', { outcome: 'accepted', credentialId: issuedCredentialId }],
    [
      'is decided with another outcome',
      { kind: 'decided', outcome: 'rejected', credentialId: issuedCredentialId },
    ],
  ])(
    'reports a malformed response and reveals nothing when the acceptance %s',
    async (_, accepted) => {
      const result = await run(issue, { accepted });

      expect(result.exitCode).toBe(3);
      expect(JSON.parse(result.stdout)).toEqual(
        matching.objectContaining({
          result: { kind: 'command-failed', code: 'MALFORMED_RESPONSE' },
        }),
      );
    },
  );

  it('reports a malformed response when a decided acceptance names no credential', async () => {
    const result = await run(issue, {
      accepted: { kind: 'decided', outcome: 'accepted', credentialId: null },
    });

    expect(result.exitCode).toBe(3);
    expect(JSON.parse(result.stdout)).toEqual(
      matching.objectContaining({
        result: { kind: 'command-failed', code: 'MALFORMED_RESPONSE' },
      }),
    );
  });
});

const [standingSubject] = refusingCases;

const refusingSubject = (): CreateAndAcceptCommand => {
  if (standingSubject === undefined) {
    throw new Error('expected a grant kind that refuses a second grant with the same terms');
  }
  return standingSubject;
};

const withdrawalFailures: readonly (readonly [string, Answers])[] = [
  [
    'the runtime refused the withdrawal',
    {
      withdrawalThrows: new ClientProtocolError({
        status: 429,
        code: 'RATE_LIMITED',
        message: 'request rate limit exceeded',
      }),
    },
  ],
  ['the connection to the runtime failed', { withdrawalThrows: new Error('socket closed') }],
  ['the runtime did not report the request as withdrawn', { withdrawal: { kind: 'unknown' } }],
];

describe('a create-and-accept command that could not withdraw the request it created', () => {
  const activeTwin = () => ({
    active: [refusingSubject().activeGrantId],
    pending: [],
    refusesWhileActive: true,
  });

  it.each(withdrawalFailures)(
    'says %s and names the command that rejects the request it created',
    async (reason, answers) => {
      const result = await run(refusingSubject().command, {
        created: createdRequest(activeTwin()),
        ...answers,
      });

      expect(result.exitCode).toBe(2);
      expect(result.steps).toEqual(['preview', 'create', 'withdraw']);
      expect(result.stderr).toContain(
        `Stendar could not withdraw the request it created, because ${reason}. Reject the request Stendar created with: stendar requests decide ${requestId} --reject`,
      );
    },
  );

  it.each([
    ['already_decided', 'The request Stendar created was decided already, so nothing is left'],
    ['approval_expired', 'The approval window of the request Stendar created has closed'],
  ])(
    'says the request it created is no longer pending, and names no rejection command, on %s',
    async (kind, sentence) => {
      const result = await run(refusingSubject().command, {
        created: createdRequest(activeTwin()),
        withdrawal: { kind, request: { id: requestId, state: kind, recordVersion: 2 } },
      });

      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain(sentence);
      expect(result.stderr).not.toContain('--reject');
    },
  );
});
