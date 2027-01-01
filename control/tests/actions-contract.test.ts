import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  CancellationRequestSchema,
  ProviderEvidenceSchema,
  providerEvidenceDigest,
  providerEvidenceFactDigest,
  providerEvidenceIdentity,
  isAllowedActionMove,
  isAllowedCause,
  type ActionState,
  type ActionTerminalCause,
  type CancellationRequestState,
} from '@stendar/control/actions';
import type {
  ActionAttempt,
  ActionId,
  AttemptId,
  LookupResult,
  RecordedOutcomeEvidence,
  StoredPlan,
} from '../src/actions/index.js';
import { StoredRows, type TransactionContext } from '../src/resources/index.js';
import {
  mintSubmissionAuthorization,
  proveAbsence,
  provenAbsenceHolds,
  spendSubmissionAuthorization,
  type ProvenAbsence,
  type SubmissionAuthorization,
} from '../src/actions/submission-proofs.js';
import { stopHolding, type NotStopped } from '../src/authority/emergency/assembly.js';
import { compareEvidenceSource, compareObservationInstants } from '@stendar/control/contracts';

const terminalStates: readonly ActionState[] = [
  'succeeded',
  'partially_succeeded',
  'failed',
  'denied',
  'cancelled',
  'plan_stale',
];

const nonTerminalStates: readonly ActionState[] = [
  'awaiting_approval',
  'scheduled',
  'executing',
  'reconciliation_required',
];

const allowedMoves: readonly (readonly [ActionState, ActionState])[] = [
  ['awaiting_approval', 'scheduled'],
  ['awaiting_approval', 'denied'],
  ['awaiting_approval', 'cancelled'],
  ['awaiting_approval', 'plan_stale'],
  ['scheduled', 'awaiting_approval'],
  ['scheduled', 'executing'],
  ['scheduled', 'denied'],
  ['scheduled', 'cancelled'],
  ['scheduled', 'plan_stale'],
  ['executing', 'succeeded'],
  ['executing', 'partially_succeeded'],
  ['executing', 'failed'],
  ['executing', 'cancelled'],
  ['executing', 'reconciliation_required'],
  ['reconciliation_required', 'executing'],
  ['reconciliation_required', 'succeeded'],
  ['reconciliation_required', 'partially_succeeded'],
  ['reconciliation_required', 'failed'],
  ['reconciliation_required', 'cancelled'],
  ['awaiting_approval', 'awaiting_approval'],
  ['scheduled', 'scheduled'],
  ['executing', 'executing'],
  ['reconciliation_required', 'reconciliation_required'],
];

const forbiddenNonTerminalMoves: readonly (readonly [ActionState, ActionState])[] = [
  ['awaiting_approval', 'executing'],
  ['awaiting_approval', 'succeeded'],
  ['awaiting_approval', 'reconciliation_required'],
  ['scheduled', 'succeeded'],
  ['scheduled', 'failed'],
  ['executing', 'awaiting_approval'],
  ['executing', 'scheduled'],
  ['executing', 'denied'],
  ['executing', 'plan_stale'],
  ['reconciliation_required', 'scheduled'],
  ['reconciliation_required', 'denied'],
  ['reconciliation_required', 'plan_stale'],
];

const causesByState: readonly (readonly [ActionState, ActionTerminalCause])[] = [
  ['denied', 'policy_denied'],
  ['denied', 'emergency_stop'],
  ['denied', 'rejected'],
  ['denied', 'changes_requested'],
  ['cancelled', 'emergency_stop'],
  ['cancelled', 'approval_expired'],
  ['cancelled', 'requester_withdrawn'],
  ['cancelled', 'cancellation_requested'],
  ['failed', 'provider_rejected'],
  ['plan_stale', 'plan_expired'],
  ['plan_stale', 'plan_out_of_envelope'],
];

const statesWithoutCause: readonly ActionState[] = [
  'awaiting_approval',
  'scheduled',
  'executing',
  'succeeded',
  'partially_succeeded',
  'reconciliation_required',
];

describe('action state moves', () => {
  it('allow every move the action lifecycle permits, including same-state versions of non-terminal states', () => {
    for (const [from, to] of allowedMoves) {
      expect(isAllowedActionMove(from, to), `${from} -> ${to}`).toBe(true);
    }
  });

  it('reject moves between non-terminal states and outcomes the lifecycle does not permit', () => {
    for (const [from, to] of forbiddenNonTerminalMoves) {
      expect(isAllowedActionMove(from, to), `${from} -> ${to}`).toBe(false);
    }
  });

  it('reject every move out of a terminal state, including to the same state', () => {
    for (const from of terminalStates) {
      for (const to of [...terminalStates, ...nonTerminalStates]) {
        expect(isAllowedActionMove(from, to), `${from} -> ${to}`).toBe(false);
      }
    }
  });
});

describe('action terminal causes', () => {
  it('allow every cause the cause-by-state table assigns to its state', () => {
    for (const [state, cause] of causesByState) {
      expect(isAllowedCause(state, cause), `${state} with ${cause}`).toBe(true);
    }
  });

  it('reject a cause that belongs to a different terminal state', () => {
    expect(isAllowedCause('denied', 'plan_expired')).toBe(false);
    expect(isAllowedCause('failed', 'cancellation_requested')).toBe(false);
    expect(isAllowedCause('plan_stale', 'policy_denied')).toBe(false);
  });

  it('require a cause for denied, cancelled, failed, and plan stale', () => {
    for (const state of ['denied', 'cancelled', 'failed', 'plan_stale'] as const) {
      expect(isAllowedCause(state, null), state).toBe(false);
    }
  });

  it('allow no cause on any other state', () => {
    for (const state of statesWithoutCause) {
      expect(isAllowedCause(state, null), state).toBe(true);
      expect(isAllowedCause(state, 'policy_denied'), state).toBe(false);
    }
  });
});

const cancellationRequest = (
  state: CancellationRequestState,
  attemptId: string | null,
): {
  readonly id: string;
  readonly actionId: string;
  readonly requesterKind: 'human';
  readonly requesterId: string;
  readonly callerRequestId: string;
  readonly state: CancellationRequestState;
  readonly attemptId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
} => ({
  id: `acr_${'1'.repeat(32)}`,
  actionId: `act_${'b'.repeat(32)}`,
  requesterKind: 'human',
  requesterId: 'human-owner',
  callerRequestId: 'cancel-1',
  state,
  attemptId,
  createdAt: '2026-10-08T12:00:00.000Z',
  updatedAt: '2026-10-08T12:00:01.000Z',
});

describe('observation instant order', () => {
  it('orders two observation times by their millisecond instant', () => {
    expect(compareObservationInstants('2026-11-14T10:00:00.001Z', '2026-11-14T10:00:00.002Z')).toBe(
      -1,
    );
    expect(compareObservationInstants('2026-11-14T10:00:01.000Z', '2026-11-14T10:00:00.999Z')).toBe(
      1,
    );
  });

  it('gives one instant written with another offset the same order', () => {
    expect(
      compareObservationInstants('2026-11-14T11:00:00.000+01:00', '2026-11-14T10:00:00.000Z'),
    ).toBe(0);
  });

  it('orders two times in one millisecond by their sub-millisecond digits', () => {
    expect(
      compareObservationInstants('2026-11-14T10:00:00.1234Z', '2026-11-14T10:00:00.1235Z'),
    ).toBe(-1);
  });

  it('gives two times that differ only in trailing fractional zeros the same order', () => {
    expect(
      compareObservationInstants('2026-11-14T10:00:00.123400Z', '2026-11-14T10:00:00.1234Z'),
    ).toBe(0);
  });

  it('orders a time with a fraction after the same second written without one', () => {
    expect(compareObservationInstants('2026-11-14T10:00:00.123Z', '2026-11-14T10:00:00Z')).toBe(1);
  });
});

describe('provider evidence identity', () => {
  const evidence = {
    kind: 'order_status',
    payload: { orderRef: 'v-1', status: 'working' },
    sourceSequence: null,
    observedAt: '2026-11-14T10:00:00.000Z',
  } as const;
  const changed = {
    kind: 'fill',
    payload: { orderRef: 'v-2' },
    sourceSequence: 4,
    observedAt: '2026-11-14T10:00:01.000Z',
  } as const;

  it('names every provider evidence field as part of the fact or gives the reason it is left out', () => {
    expect(Object.keys(providerEvidenceIdentity).toSorted()).toStrictEqual(
      Object.keys(ProviderEvidenceSchema.shape).toSorted(),
    );
    for (const reason of Object.values(providerEvidenceIdentity)) {
      expect(reason).not.toBe('');
    }
  });

  it.each(
    Object.entries(providerEvidenceIdentity)
      .filter(([, role]) => role === 'fact')
      .map(([field]) => field as keyof typeof changed),
  )('gives a fact a different digest when its %s differs', (field) => {
    expect(providerEvidenceFactDigest({ ...evidence, [field]: changed[field] })).not.toBe(
      providerEvidenceFactDigest(evidence),
    );
  });

  it('adds the observation time to the digest of evidence without a source sequence only', () => {
    const later = { ...evidence, observedAt: changed.observedAt };
    expect(providerEvidenceDigest(later)).not.toBe(providerEvidenceDigest(evidence));
    expect(providerEvidenceDigest({ ...later, sourceSequence: 3 })).toBe(
      providerEvidenceDigest({ ...evidence, sourceSequence: 3 }),
    );
  });
});

describe('evidence source order', () => {
  const at = (sourceSequence: number | null, observedAt: string) => ({
    sourceSequence,
    observedAt,
  });

  it('orders sequenced evidence by its source sequence before its observation time', () => {
    expect(
      compareEvidenceSource(at(2, '2026-11-14T10:00:00.000Z'), at(1, '2026-11-14T10:00:01.000Z')),
    ).toBe(1);
  });

  it('orders evidence with a source sequence after evidence without one', () => {
    expect(
      compareEvidenceSource(
        at(1, '2026-11-14T10:00:00.000Z'),
        at(null, '2026-11-14T10:00:01.000Z'),
      ),
    ).toBe(1);
  });

  it('orders evidence at one source sequence, or without one, by its full observation time', () => {
    expect(
      compareEvidenceSource(at(1, '2026-11-14T10:00:00.0002Z'), at(1, '2026-11-14T10:00:00.0001Z')),
    ).toBe(1);
    expect(
      compareEvidenceSource(
        at(null, '2026-11-14T10:00:00.0002Z'),
        at(null, '2026-11-14T10:00:00.0001Z'),
      ),
    ).toBe(1);
  });
});

describe('cancellation request attempt presence', () => {
  const attempt = `att_${'d'.repeat(32)}`;
  const statesWithoutAttempt = ['stopped_before_attempt', 'awaiting_attempt'] as const;
  const unconstrainedStates = [
    'rejected',
    'pending',
    'confirmed',
    'too_late',
    'ambiguous',
  ] as const;

  it('rejects a recorded cancellation with no attempt and a pre-attempt state that names one', () => {
    for (const state of statesWithoutAttempt) {
      expect(
        CancellationRequestSchema.safeParse(cancellationRequest(state, null)).success,
        state,
      ).toBe(true);
      expect(
        CancellationRequestSchema.safeParse(cancellationRequest(state, attempt)).success,
        state,
      ).toBe(false);
    }
    expect(
      CancellationRequestSchema.safeParse(cancellationRequest('attempt_recorded', null)).success,
    ).toBe(false);
    expect(
      CancellationRequestSchema.parse(cancellationRequest('attempt_recorded', attempt)),
    ).toMatchObject({
      state: 'attempt_recorded',
      attemptId: attempt,
    });
  });

  it('accepts either attempt presence for cancellation states that do not name an attempt lifecycle', () => {
    for (const state of unconstrainedStates) {
      expect(CancellationRequestSchema.parse(cancellationRequest(state, null))).toMatchObject({
        state,
        attemptId: null,
      });
      expect(CancellationRequestSchema.parse(cancellationRequest(state, attempt))).toMatchObject({
        state,
        attemptId: attempt,
      });
    }
  });
});

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const compileFailDirectory = resolve(packageRoot, 'tests/fixtures/actions-compile-fail');
let compilerOutput = '';
let compilerStatus: number | null = null;

const compilerErrorOn = (input: {
  readonly fixture: string;
  readonly lineText: string;
}): string => {
  const line =
    readFileSync(resolve(compileFailDirectory, input.fixture), 'utf8')
      .split('\n')
      .findIndex((text) => text.includes(input.lineText)) + 1;
  expect(line, input.lineText).toBeGreaterThan(0);
  return (
    compilerOutput
      .split('\n')
      .find(
        (output) =>
          output.includes(`${input.fixture}(${line},`) && output.includes('error TS2741:'),
      ) ?? ''
  );
};

const MISSING_ACTION_ACCESS_BRAND =
  /Property 'actionScopedAccess' is missing in type '[^']*' but required in type 'ActionScopedAccess'/u;

const MISSING_READ_ONLY_ACCESS_BRAND =
  /Property 'readOnlyAccess' is missing in type '[^']*' but required in type 'ReadOnlyAccess'/u;

beforeAll(() => {
  const result = spawnSync(
    process.execPath,
    [
      resolve(packageRoot, '../node_modules/typescript/bin/tsc'),
      '-p',
      resolve(compileFailDirectory, 'tsconfig.json'),
      '--pretty',
      'false',
    ],
    { cwd: packageRoot, encoding: 'utf8', timeout: 30_000 },
  );
  compilerOutput = `${result.stdout}\n${result.stderr}`;
  compilerStatus = result.status;
}, 35_000);

describe('execution access type contract', () => {
  it('rejects spreading action-scoped access under another correlation ID, so only the kernel can scope access to an attempt', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'action-access-rescoped.ts',
        lineText: '{ ...scoped, correlationId:',
      }),
    ).toMatch(MISSING_ACTION_ACCESS_BRAND);
  });

  it('rejects spreading read-only access under another binding ID, so only the kernel can choose the binding that read access reaches', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'read-only-access-rebound.ts',
        lineText: '{ ...readOnly, bindingId:',
      }),
    ).toMatch(MISSING_READ_ONLY_ACCESS_BRAND);
  });

  it('rejects spreading read-only access into action-scoped access, so read access cannot become authority to submit or cancel', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'read-only-access-to-action-access.ts',
        lineText: 'export const promoted: ActionScopedAccess = {',
      }),
    ).toMatch(MISSING_ACTION_ACCESS_BRAND);
  });

  it('rejects an action-scoped access literal, so code outside the kernel cannot mint access to an attempt', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'action-access-literal.ts',
        lineText: 'export const literal: ActionScopedAccess = {',
      }),
    ).toMatch(MISSING_ACTION_ACCESS_BRAND);
  });
});

const MISSING_NOT_STOPPED_BRAND =
  /Property '\[NotStoppedTypeId\]' is missing in type '[^']*' but required in type 'NotStopped'/u;

const MISSING_SUBMISSION_AUTHORIZATION_BRAND =
  /Property '\[SubmissionAuthorizationTypeId\]' is missing in type '[^']*' but required in type 'SubmissionAuthorization'/u;

const MISSING_PROVEN_ABSENCE_BRAND =
  /Property '\[ProvenAbsenceTypeId\]' is missing in type '[^']*' but required in type 'ProvenAbsence'/u;

describe('submission proof type contract', () => {
  it('rejects a submission authorization literal, so only the authority check can authorize a submission', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'submission-authorization-literal.ts',
        lineText: 'export const literal: SubmissionAuthorization =',
      }),
    ).toMatch(MISSING_SUBMISSION_AUTHORIZATION_BRAND);
  });

  it('rejects a literal that claims no stop holds an action, so only the check can say so', () => {
    expect(
      compilerErrorOn({
        fixture: 'not-stopped-literal.ts',
        lineText: 'export const literal: NotStopped =',
      }),
    ).toMatch(MISSING_NOT_STOPPED_BRAND);
  });

  it('rejects a proven absence literal, so only a conclusive not-found lookup can prove the venue holds no order', () => {
    expect(compilerStatus).not.toBe(0);
    expect(
      compilerErrorOn({
        fixture: 'proven-absence-literal.ts',
        lineText: 'export const literal: ProvenAbsence =',
      }),
    ).toMatch(MISSING_PROVEN_ABSENCE_BRAND);
  });

  it('rejects recording a submission without an authorization', () => {
    expect(
      compilerErrorOn({
        fixture: 'submission-without-authorization.ts',
        lineText: 'export const withoutAuthorization',
      }),
    ).toMatch(/Property 'authorization' is missing/u);
  });
});

const someAction = 'act_00000000000000000000000000000001' as ActionId;
const otherAction = 'act_00000000000000000000000000000002' as ActionId;
const transaction = (): TransactionContext => ({}) as TransactionContext;

const attemptWith = (status: ActionAttempt['status']): ActionAttempt =>
  ({
    id: 'att_00000000000000000000000000000001' as AttemptId,
    actionId: someAction,
    kind: 'submission',
    ordinal: 0,
    status,
  }) as ActionAttempt;

const planWith = (recoveryStrength: 'conclusive_lookup' | 'none'): StoredPlan =>
  ({ effectFacts: { recoveryStrength } }) as StoredPlan;

const notFound = (acceptanceClosed: boolean): LookupResult => ({
  kind: 'not_found',
  acceptanceClosed,
});

const acceptedAction = {
  workspaceId: 'default',
  principalKind: 'agent',
  principalId: 'agent-1',
  effectFacts: '{"bindingId":"venue-a"}',
  acceptedAfter: 0,
};

const checkedNotStopped = (context: TransactionContext, actionId: ActionId): NotStopped => {
  const hold = stopHolding(context, {
    access: {
      queryRows: (_, __, parameters) =>
        new StoredRows(parameters?.[0] === actionId ? [acceptedAction] : []),
      execute: () => undefined,
    },
    actionId,
  });
  if (hold.kind === 'held') throw new Error('expected no stop to hold the action');
  return hold.notStopped;
};

const authorizationIn = (context: TransactionContext): SubmissionAuthorization =>
  mintSubmissionAuthorization(context, checkedNotStopped(context, someAction), someAction);

describe('submission proofs at run time', () => {
  it('spends an authorization once, only in the transaction and for the action it was minted for', () => {
    const context = transaction();
    const reused = authorizationIn(context);
    spendSubmissionAuthorization(context, reused, someAction);
    expect(() => spendSubmissionAuthorization(context, reused, someAction)).toThrow(TypeError);

    const elsewhere = authorizationIn(transaction());
    expect(() => spendSubmissionAuthorization(context, elsewhere, someAction)).toThrow(TypeError);

    const misdirected = authorizationIn(context);
    expect(() => spendSubmissionAuthorization(context, misdirected, otherAction)).toThrow(
      TypeError,
    );
  });

  it('refuses an authorization cast into the type rather than minted', () => {
    const forged = { actionId: someAction } as unknown as SubmissionAuthorization;
    expect(() => spendSubmissionAuthorization(transaction(), forged, someAction)).toThrow(
      TypeError,
    );
  });

  it('proves absence only from a conclusive binding reporting not_found once the venue has closed acceptance', () => {
    const attempt = attemptWith('open');
    expect(
      proveAbsence({ plan: planWith('conclusive_lookup'), attempt, lookup: notFound(true) }),
    ).not.toBeNull();
    expect(proveAbsence({ plan: planWith('none'), attempt, lookup: notFound(true) })).toBeNull();
    expect(
      proveAbsence({ plan: planWith('conclusive_lookup'), attempt, lookup: notFound(false) }),
    ).toBeNull();
    expect(
      proveAbsence({
        plan: planWith('conclusive_lookup'),
        attempt,
        lookup: { kind: 'unavailable' },
      }),
    ).toBeNull();
  });

  it('holds an absence only for its open attempt and refuses one cast into the type', () => {
    const absence = proveAbsence({
      plan: planWith('conclusive_lookup'),
      attempt: attemptWith('open'),
      lookup: notFound(true),
    });
    if (absence === null) throw new Error('expected a proven absence');
    expect(provenAbsenceHolds(absence, attemptWith('open'), [])).toBe(true);
    expect(provenAbsenceHolds(absence, attemptWith('resolved'), [])).toBe(false);
    const forged = { ...absence } as ProvenAbsence;
    expect(() => provenAbsenceHolds(forged, attemptWith('open'), [])).toThrow(TypeError);
  });

  it('holds no absence for an attempt the venue already answered', () => {
    const attempt = attemptWith('open');
    const absence = proveAbsence({
      plan: planWith('conclusive_lookup'),
      attempt,
      lookup: notFound(true),
    });
    if (absence === null) throw new Error('expected a proven absence');
    const answered = { attemptId: attempt.id } as RecordedOutcomeEvidence;
    const elsewhere = {
      attemptId: 'att_00000000000000000000000000000002' as AttemptId,
    } as RecordedOutcomeEvidence;

    expect(provenAbsenceHolds(absence, attempt, [answered])).toBe(false);
    expect(provenAbsenceHolds(absence, attempt, [elsewhere])).toBe(true);
  });
});

const repositoryRoot = resolve(packageRoot, '..');
const sourceRoots = ['control/src', 'apps/local-runtime/src', 'interfaces', 'sdk', 'harness'];
const productRoots = [
  'ai',
  'apps',
  'control/src',
  'features',
  'harness',
  'interfaces',
  'scripts',
  'sdk',
  'tooling',
];

const sourceFiles = (directory: string): string[] =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === 'node_modules' || entry.name === 'dist') return [];
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.(?:ts|tsx|mts|js|mjs)$/u.test(entry.name) ? [path] : [];
  });

const filesCalling = (call: string, roots: readonly string[] = sourceRoots): string[] =>
  roots
    .flatMap((root) => sourceFiles(resolve(repositoryRoot, root)))
    .map((path) => relative(repositoryRoot, path))
    .filter((path) => !/(?:^|\/)tests?\/|\.test\.[cm]?[jt]sx?$/u.test(path))
    .filter((path) => readFileSync(resolve(repositoryRoot, path), 'utf8').includes(call))
    .sort();

describe('the single path that sends an order', () => {
  it('calls a port or binding submit only from the action worker', () => {
    expect(filesCalling('.submit(')).toEqual(['control/src/coordination/action-worker.ts']);
  });

  it('names the submission authorization minter only in its own module, its re-export, and the commit-time authority check', () => {
    expect(filesCalling('mintSubmissionAuthorization', productRoots)).toEqual([
      'control/src/actions/assembly.ts',
      'control/src/actions/submission-proofs.ts',
      'control/src/coordination/commitment.ts',
    ]);
  });
});
