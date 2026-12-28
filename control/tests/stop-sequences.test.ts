import { Effect } from 'effect';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionClaim, ActionId } from '@stendar/control/actions';
import {
  claimAction,
  mintSubmissionAuthorization,
  readActionRow,
  recordSubmissionAttempt,
} from '@stendar/control/actions/assembly';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import { emergencyScopeKey, type EmergencyScope } from '@stendar/control/authority/emergency';
import {
  waitingActionsAfter,
  type NotStopped,
} from '@stendar/control/authority/emergency/assembly';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  readActiveProposalAssignment,
} from '@stendar/control/authority/proposals/assembly';
import {
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import {
  commitProposalDecision,
  proposalDecisionPreconditions,
} from '@stendar/control/coordination/proposal-decision';
import { makeStoppedWork } from '@stendar/control/coordination/stopped-work';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import type { TransactionContext } from '@stendar/control/resources';
import { propertyRunParameters } from '../../sdk/core/tests/support/property-runs.js';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  agentPrincipal,
  day,
  globalScope,
  grantHumanResume,
  grantHumanStop,
  human,
  installGlobalRoute,
  iso,
  propose,
  resumeAnswer,
  selfScope,
  startWorker,
  stop,
  stopInput,
  venueA,
  venueB,
} from './support/emergency-stop-fixtures.js';
import { recordStopAlone } from './support/held-work-fixtures.js';
import { checkNotStopped } from './support/stop-check.js';

const agents = ['agent-1', 'agent-2'] as const;
const venues = [venueA, venueB] as const;
type Agent = (typeof agents)[number];
type Venue = (typeof venues)[number];

const scopes: readonly EmergencyScope[] = [
  globalScope,
  { kind: 'workspace', workspaceId: 'default' },
  { kind: 'workspace', workspaceId: 'other' },
  { kind: 'connector', bindingId: venueA },
  { kind: 'connector', bindingId: venueB },
  selfScope('agent-1'),
  selfScope('agent-2'),
];

type Step =
  | { readonly step: 'stop'; readonly scope: EmergencyScope; readonly cancels: boolean }
  | { readonly step: 'resume'; readonly scope: EmergencyScope }
  | { readonly step: 'propose'; readonly agent: Agent; readonly venue: Venue }
  | { readonly step: 'end held work'; readonly restarted: boolean }
  | { readonly step: 'approve' | 'start' | 'send'; readonly pick: number }
  | {
      readonly step: 'damage';
      readonly fact: 'a lost number' | 'an unreadable number';
      readonly pick: number;
    }
  | { readonly step: 'damage'; readonly fact: 'an unreadable event' }
  | { readonly step: 'damage'; readonly fact: 'an unreadable place'; readonly position: number }
  | {
      readonly step: 'damage';
      readonly fact: 'an unclear scope';
      readonly position?: number;
      readonly column: 'scope_key' | 'scope_json' | 'scope_kind';
      readonly value: string;
    };

interface ExpectedEvent {
  event: 'stop' | 'resume';
  scope: EmergencyScope;
  hasPlace: boolean;
  readonly id: string;
}

interface ExpectedAction {
  readonly id: string;
  readonly agent: Agent;
  readonly venue: Venue;
  eventsBefore: number;
  state: 'awaiting_approval' | 'scheduled' | 'executing' | 'cancelled' | 'denied';
  attempts: number;
  claim: ActionClaim | null;
}

const covers = (
  scope: EmergencyScope,
  action: Pick<ExpectedAction, 'agent' | 'venue'>,
): boolean => {
  switch (scope.kind) {
    case 'global':
      return true;
    case 'workspace':
      return scope.workspaceId === 'default';
    case 'connector':
      return scope.bindingId === action.venue;
    case 'self':
      return scope.principalId === action.agent;
  }
};

const inForce = (events: readonly ExpectedEvent[], position: number): boolean => {
  const key = (index: number): string => {
    const event = events[index];
    if (event === undefined) throw new Error(`expected an event at ${String(index)}`);
    return emergencyScopeKey(event.scope);
  };
  return (
    events[position]?.event === 'stop' &&
    !events.some((_, later) => later > position && key(later) === key(position))
  );
};

const expectedHold = (
  events: readonly ExpectedEvent[],
  action: ExpectedAction,
): ExpectedEvent | undefined =>
  events.find((event, position) => covers(event.scope, action) && inForce(events, position)) ??
  events.find(
    (event, position) =>
      event.event === 'stop' &&
      covers(event.scope, action) &&
      (position >= action.eventsBefore || !event.hasPlace),
  );

const issuedAgent = async (
  harness: FinancialHarness,
  principalId: Agent,
): Promise<NonHumanCredentialPrincipalContext> => {
  await seedAgentInWorkspace(harness, principalId, 'default');
  const credentialId = await harness.write((context) => {
    const issued = createCredentialOwner({
      access: harness.access,
      scopes: ['actions:propose'],
    }).issueCredential(context, {
      kind: 'agent',
      displayName: principalId,
      decidingHumanId: enrolledHuman,
      decisionReference: decisionReference(`decision-${principalId}`),
      scopes: ['actions:propose'],
      issuedAt: iso(financialStart),
      expiresAt: iso(financialStart + day),
    });
    if (issued.kind !== 'issued') throw new Error(`expected an issued credential ${issued.kind}`);
    return issued.credential.id;
  });
  return NonHumanCredentialPrincipalContextSchema.parse({
    ...agentPrincipal(principalId),
    credentialId,
  });
};

type Approval =
  | { readonly kind: 'approved' }
  | { readonly kind: 'emergency_stop'; readonly restrictionId: string }
  | { readonly kind: 'refused'; readonly reason: string };

const checkApproval = (
  context: TransactionContext,
  harness: FinancialHarness,
  actionId: string,
) => {
  const { access } = harness;
  const action = readActionRow(context, access, actionId);
  const assignment = readActiveProposalAssignment(context, { access, actionId });
  if (action === null || assignment === null) return null;
  const proposal = { action, assignment };
  const precondition = proposalDecisionPreconditions(context, {
    dependencies: harness,
    proposal,
    humanId: enrolledHuman,
    outcome: 'approved_once',
    pinPolicyRevision: false,
    expected: {
      actionVersion: action.record.version,
      planDigest: action.record.planDigest,
      assignmentVersion: assignment.assignmentVersion,
    },
    nowMilliseconds: financialStart,
  });
  return { proposal, precondition };
};

const readyApproval = (
  context: TransactionContext,
  harness: FinancialHarness,
  actionId: string,
) => {
  const checked = checkApproval(context, harness, actionId);
  if (checked?.precondition.kind !== 'ready') throw new Error('expected an approval to be ready');
  return { proposal: checked.proposal, ...checked.precondition };
};

const recordApproval = (
  context: TransactionContext,
  harness: FinancialHarness,
  approval: Omit<ReturnType<typeof readyApproval>, 'kind'>,
): void => {
  commitProposalDecision(context, {
    dependencies: harness,
    appendAudit: () => undefined,
    proposal: approval.proposal,
    plan: approval.plan,
    verdict: approval.verdict,
    approvalValidity: { kind: 'no_expiry' },
    humanId: enrolledHuman,
    proof: {
      kind: 'session',
      sessionId: `hse_${'1'.repeat(32)}`,
      methodClass: 'secret-knowledge',
    },
    recordedAt: iso(financialStart),
  });
};

const approve = (harness: FinancialHarness, actionId: string): Promise<Approval> =>
  harness.write((context): Approval => {
    const checked = checkApproval(context, harness, actionId);
    if (checked === null) return { kind: 'refused', reason: 'unassigned' };
    const { proposal, precondition } = checked;
    if (precondition.kind === 'emergency_stop') return precondition;
    if (precondition.kind !== 'ready') return { kind: 'refused', reason: precondition.kind };
    recordApproval(context, harness, { proposal, ...precondition });
    return { kind: 'approved' };
  });

const numbers = 'stendar_authority_emergency_action_numbers';
const restrictions = 'stendar_authority_emergency_restrictions';

const damage = async (
  harness: FinancialHarness,
  change: string,
  parameters: readonly unknown[],
): Promise<void> => {
  for (const trigger of [
    `${numbers}_kept_update`,
    `${numbers}_kept_delete`,
    `${restrictions}_kept_update`,
  ]) {
    await harness.execute(`DROP TRIGGER IF EXISTS ${trigger}`);
  }
  await harness.execute('PRAGMA ignore_check_constraints = ON');
  await harness.execute(change, parameters);
  await harness.execute('PRAGMA ignore_check_constraints = OFF');
};

const storedActions = (harness: FinancialHarness) =>
  harness.query(
    'SELECT action.id, action.state, (SELECT count(*) FROM stendar_actions_attempts WHERE action_id = action.id) AS attempts FROM stendar_actions_records AS action ORDER BY action.rowid',
  );

const waitingWork = (harness: FinancialHarness) =>
  harness.write((context) =>
    waitingActionsAfter(context, {
      access: harness.access,
      after: '',
      states: ['awaiting_approval', 'scheduled'],
      limit: 100,
    }),
  );

const expectedActions = (actions: readonly ExpectedAction[]) =>
  actions.map(({ id, state, attempts }) => ({ id, state, attempts }));

const readyAgents = async (harness: FinancialHarness) => {
  await harness.write((context) => {
    for (const definition of [
      ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
      ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
    ]) {
      harness.access.execute(context, definition.createStatement);
    }
  });
  await installGlobalRoute(harness);
  await grantHumanStop(harness, globalScope);
  await grantHumanResume(harness, globalScope);
  return {
    'agent-1': await issuedAgent(harness, 'agent-1'),
    'agent-2': await issuedAgent(harness, 'agent-2'),
  };
};

const runSequence = (steps: readonly Step[]) =>
  withFinancialDatabase(async (harness) => {
    const principals = await readyAgents(harness);
    const fence = await startWorker(harness);
    const executionStart = makeExecutionStart({
      ...harness,
      materialBuilders: {},
      runtimeInstanceId: 'runtime-stop-sequences',
    });
    const commitment = makeCommitment(harness);
    let stoppedWork = makeStoppedWork(harness);
    const events: ExpectedEvent[] = [];
    const actions: ExpectedAction[] = [];

    for (const [index, step] of steps.entries()) {
      const key = `step-${String(index)}`;
      if (step.step === 'stop') {
        const { scope } = step;
        if (step.cancels) {
          const stopped = await stop(harness, stopInput(human, scope, key));
          if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
          const cancelled = actions.filter(
            (action) =>
              covers(scope, action) && ['awaiting_approval', 'scheduled'].includes(action.state),
          );
          for (const action of cancelled)
            Object.assign(action, { state: 'cancelled', claim: null });
          expect(stopped.cancelledActionIds).toEqual(cancelled.map(({ id }) => id).toSorted());
          events.push({ event: 'stop', scope, hasPlace: true, id: stopped.restriction.id });
        } else {
          const id = await recordStopAlone(harness, scope, key, iso(financialStart));
          events.push({ event: 'stop', scope, hasPlace: true, id });
        }
      } else if (step.step === 'resume') {
        const stopped = events.some(
          ({ scope }, position) =>
            emergencyScopeKey(scope) === emergencyScopeKey(step.scope) && inForce(events, position),
        );
        const answer = await resumeAnswer(harness, step.scope, key);
        expect(answer.kind).toBe(stopped ? 'resumed' : 'not_stopped');
        if (answer.kind === 'resumed') {
          events.push({
            event: 'resume',
            scope: step.scope,
            hasPlace: true,
            id: answer.restriction.id,
          });
        }
      } else if (step.step === 'end held work') {
        if (step.restarted) stoppedWork = makeStoppedWork(harness);
        await Effect.runPromise(stoppedWork.endHeldWork);
        for (const action of actions) {
          if (
            ['awaiting_approval', 'scheduled'].includes(action.state) &&
            expectedHold(events, action) !== undefined
          ) {
            Object.assign(action, { state: 'cancelled', claim: null });
          }
        }
      } else if (step.step === 'propose') {
        const { record } = await propose(harness, principals[step.agent], key, step.venue);
        const proposed: ExpectedAction = {
          id: record.id,
          agent: step.agent,
          venue: step.venue,
          eventsBefore: events.length,
          state: 'awaiting_approval',
          attempts: 0,
          claim: null,
        };
        if (expectedHold(events, proposed) !== undefined) proposed.state = 'denied';
        actions.push(proposed);
      } else if (step.step === 'damage' && step.fact === 'an unreadable event') {
        const event = events.at(-1);
        if (event === undefined) throw new Error('expected an event to damage');
        await damage(harness, `UPDATE ${restrictions} SET event = 'x' WHERE id = ?`, [event.id]);
        event.event = 'stop';
      } else if (step.step === 'damage' && step.fact === 'an unreadable place') {
        const event = events.at(step.position);
        if (event === undefined) throw new Error('expected an event to damage');
        await damage(harness, `UPDATE ${restrictions} SET sequence = 0.5 WHERE id = ?`, [event.id]);
        event.hasPlace = false;
      } else if (step.step === 'damage' && step.fact === 'an unclear scope') {
        const event = events.at(step.position ?? -1);
        if (event === undefined) throw new Error('expected an event to damage');
        await damage(harness, `UPDATE ${restrictions} SET ${step.column} = ? WHERE id = ?`, [
          step.value,
          event.id,
        ]);
        event.scope = globalScope;
      } else {
        const action = actions[step.pick % Math.max(actions.length, 1)];
        if (action === undefined) continue;
        const hold = expectedHold(events, action);
        if (step.step === 'damage') {
          await damage(
            harness,
            step.fact === 'a lost number'
              ? `DELETE FROM ${numbers} WHERE action_id = ?`
              : `UPDATE ${numbers} SET accepted_after = 'x' WHERE action_id = ?`,
            [action.id],
          );
          action.eventsBefore = 0;
        } else if (step.step === 'approve' && action.state === 'awaiting_approval') {
          expect(await approve(harness, action.id)).toMatchObject(
            hold === undefined
              ? { kind: 'approved' }
              : { kind: 'emergency_stop', restrictionId: hold.id },
          );
          if (hold === undefined) action.state = 'scheduled';
        } else if (step.step === 'start' && action.state === 'scheduled' && action.claim === null) {
          const started = await Effect.runPromise(
            executionStart.startExecution({
              actionId: action.id,
              admissionEpoch: fence.admissionEpoch,
              executionGeneration: fence.executionGeneration,
              instanceId: 'worker-instance-1',
            }),
          );
          expect(started.kind).toBe(hold === undefined ? 'reserved' : 'ended');
          if (hold !== undefined) action.state = 'cancelled';
          if (started.kind === 'reserved') action.claim = started.claim;
        } else if (step.step === 'send' && action.claim !== null) {
          const sent = await Effect.runPromise(
            commitment.commitAttempt({
              actionId: action.id,
              claim: action.claim,
              bindingId: action.venue,
            }),
          );
          expect(sent.kind).toBe(hold === undefined ? 'committed' : 'ended');
          Object.assign(action, {
            state: hold === undefined ? 'executing' : 'cancelled',
            attempts: hold === undefined ? 1 : 0,
            claim: null,
          });
        }
      }
      expect(await storedActions(harness), key).toEqual(expectedActions(actions));
      expect(await waitingWork(harness), key).toEqual(
        actions
          .filter(({ state }) => ['awaiting_approval', 'scheduled'].includes(state))
          .map((action) => ({
            id: action.id,
            isHeld: expectedHold(events, action) !== undefined,
          }))
          .toSorted((left, right) => (left.id < right.id ? -1 : 1)),
      );
    }
    return { stored: await storedActions(harness), expected: expectedActions(actions) };
  });

const order = { agent: 'agent-1', venue: venueA } as const;
const later: readonly Step[] = (['approve', 'start', 'send'] as const).map((step) => ({
  step,
  pick: 0,
}));

const liftedStops = scopes
  .filter((scope) => covers(scope, order))
  .flatMap((scope) =>
    later.map((next, reached) => ({
      scope: emergencyScopeKey(scope),
      next: next.step,
      steps: [
        { step: 'propose', ...order },
        ...later.slice(0, reached),
        { step: 'stop', scope, cancels: false },
        { step: 'resume', scope },
        next,
        { step: 'propose', ...order },
        ...later.map((step) => ({ ...step, pick: 1 })),
      ] as readonly Step[],
    })),
  );

const damagedFacts = (
  ['a lost number', 'an unreadable number', 'an unreadable event'] as const
).flatMap((fact) =>
  later.map((next, reached) => ({
    fact,
    next: next.step,
    steps: [
      { step: 'stop', scope: globalScope, cancels: true },
      { step: 'resume', scope: globalScope },
      { step: 'propose', ...order },
      ...later.slice(0, reached),
      fact === 'an unreadable event' ? { step: 'damage', fact } : { step: 'damage', fact, pick: 0 },
      next,
    ] as readonly Step[],
  })),
);

const unclearScopes = (
  [
    { scope: globalScope, column: 'scope_key', value: 'globaX' },
    { scope: globalScope, column: 'scope_key', value: 'Global' },
    {
      scope: { kind: 'workspace', workspaceId: 'default' },
      column: 'scope_key',
      value: 'workspace:other',
    },
    { scope: { kind: 'connector', bindingId: venueB }, column: 'scope_json', value: '{' },
    {
      scope: { kind: 'connector', bindingId: venueB },
      column: 'scope_json',
      value: '{"kind":"global"}',
    },
    {
      scope: { kind: 'connector', bindingId: venueB },
      column: 'scope_json',
      value: `{"kind":"self","bindingId":"${venueB}"}`,
    },
    { scope: selfScope('agent-2'), column: 'scope_kind', value: 'workspace' },
  ] as const
).flatMap(({ scope, column, value }) =>
  later.map((next, reached) => ({
    column,
    value,
    next: next.step,
    steps: [
      { step: 'propose', ...order },
      ...later.slice(0, reached),
      { step: 'stop', scope, cancels: false },
      { step: 'damage', fact: 'an unclear scope', column, value },
      next,
    ] as readonly Step[],
  })),
);

const elsewhere = { kind: 'connector', bindingId: venueB } as const;

const damagedBeforeOthers = [
  { accepted: 'last', fact: 'an unreadable place', scope: globalScope },
  {
    accepted: 'last',
    fact: 'an unclear scope',
    scope: elsewhere,
    column: 'scope_key',
    value: 'globaX',
  },
  {
    accepted: 'first',
    fact: 'an unclear scope',
    scope: elsewhere,
    column: 'scope_json',
    value: '{',
  },
  {
    accepted: 'first',
    fact: 'an unclear scope',
    scope: elsewhere,
    column: 'scope_kind',
    value: 'workspace',
  },
] as const;

const olderDamage = damagedBeforeOthers.flatMap(({ accepted, scope, ...damaged }) =>
  later.map((next, reached) => {
    const stopsAndResumes: readonly Step[] = [1, 2].flatMap(() => [
      { step: 'stop', scope, cancels: false } as const,
      { step: 'resume', scope } as const,
    ]);
    const proposed: readonly Step[] = [{ step: 'propose', ...order }, ...later.slice(0, reached)];
    return {
      name: 'column' in damaged ? damaged.column : damaged.fact,
      next: next.step,
      steps: [
        ...(accepted === 'first' ? proposed : []),
        ...stopsAndResumes,
        ...(accepted === 'last' ? proposed : []),
        { step: 'damage', position: 0, ...damaged },
        next,
      ] as readonly Step[],
    };
  }),
);

const unrelatedStops = scopes
  .filter((scope) => !covers(scope, order))
  .map((scope) => ({
    scope: emergencyScopeKey(scope),
    steps: [
      { step: 'propose', ...order },
      { step: 'stop', scope, cancels: false },
      ...later,
    ] as readonly Step[],
  }));

const scopeOf = fc.constantFrom(...scopes);
const stepOf: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 2,
    arbitrary: fc.record({ step: fc.constant('stop'), scope: scopeOf, cancels: fc.boolean() }),
  },
  { weight: 3, arbitrary: fc.record({ step: fc.constant('resume'), scope: scopeOf }) },
  {
    weight: 3,
    arbitrary: fc.record({
      step: fc.constant('propose'),
      agent: fc.constantFrom(...agents),
      venue: fc.constantFrom(...venues),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({ step: fc.constant('end held work'), restarted: fc.boolean() }),
  },
  {
    weight: 8,
    arbitrary: fc.record({
      step: fc.constantFrom('approve', 'start', 'send'),
      pick: fc.nat({ max: 7 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      step: fc.constant('damage'),
      fact: fc.constantFrom('a lost number', 'an unreadable number'),
      pick: fc.nat({ max: 7 }),
    }),
  },
);

afterEach(removeFinancialDatabases);

describe('stops, resumes and actions in any order', () => {
  it.each(liftedStops)(
    'an action accepted before a stop at $scope does not pass $next after the resume, and a new one does',
    async ({ steps }) => {
      const { stored, expected } = await runSequence(steps);
      expect(stored).toEqual(expected);
    },
  );

  it.each(damagedFacts)(
    'an action with $fact behind a lifted stop does not pass $next',
    async ({ steps }) => {
      const { stored, expected } = await runSequence(steps);
      expect(stored).toEqual(expected);
    },
  );

  it.each(unclearScopes)(
    'a stop in force whose $column reads $value holds every action before $next',
    async ({ steps }) => {
      const { stored, expected } = await runSequence(steps);
      expect(stored).toEqual(expected);
      expect(stored).toMatchObject([{ attempts: 0 }]);
    },
  );

  it.each(olderDamage)(
    'an older stop with a damaged record ($name) holds every action before $next, although later ones at its scope are lifted',
    async ({ steps }) => {
      const { stored, expected } = await runSequence(steps);
      expect(stored).toEqual(expected);
      expect(stored).toMatchObject([{ attempts: 0 }]);
    },
  );

  it.each(unrelatedStops)(
    'a stop in force at $scope leaves an unrelated action to run',
    async ({ steps }) => {
      const { stored, expected } = await runSequence(steps);
      expect(stored).toEqual(expected);
      expect(stored).toMatchObject([{ state: 'executing', attempts: 1 }]);
    },
  );

  it('every step answers as the reference does', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(stepOf, { minLength: 10, maxLength: 30 }), async (steps) => {
        const { stored, expected } = await runSequence(steps);
        expect(stored).toEqual(expected);
      }),
      propertyRunParameters(process.env.STENDAR_PROPERTY_SEED),
    );
  }, 120_000);

  it.each(['approve', 'start', 'send'] as const)(
    '%s needs a stop check of its own action, made in its own transaction',
    async (step) => {
      await withFinancialDatabase(async (harness) => {
        const { access } = harness;
        const principals = await readyAgents(harness);
        const fence = await startWorker(harness);
        const start = makeExecutionStart({
          ...harness,
          materialBuilders: {},
          runtimeInstanceId: 'runtime-stop-sequences',
        });
        const { record: first } = await propose(harness, principals['agent-1'], 'first', venueA);
        const { record: second } = await propose(harness, principals['agent-1'], 'second', venueA);
        if (step !== 'approve') {
          expect(await approve(harness, first.id)).toEqual({ kind: 'approved' });
        }
        const claimInput = {
          actionId: first.id,
          admissionEpoch: fence.admissionEpoch,
          executionGeneration: fence.executionGeneration,
          instanceId: 'worker-instance-1',
        };
        const started =
          step === 'send' ? await Effect.runPromise(start.startExecution(claimInput)) : null;
        const write = (context: TransactionContext, notStopped: NotStopped): void => {
          if (step === 'approve') {
            const { proposal, plan, verdict } = readyApproval(context, harness, first.id);
            recordApproval(context, harness, {
              proposal,
              plan,
              verdict: { ...verdict, notStopped } as typeof verdict,
            });
          } else if (step === 'start') {
            const claimed = claimAction(context, {
              ...claimInput,
              access,
              notStopped,
              recordedAt: iso(financialStart),
            });
            expect(claimed.kind).toBe('claimed');
          } else {
            if (started?.kind !== 'reserved') throw new Error('expected a reserved start');
            const recorded = recordSubmissionAttempt(context, {
              access,
              actionId: first.id,
              claim: started.claim,
              authorization: mintSubmissionAuthorization(context, notStopped, first.id),
              recordedAt: iso(financialStart),
            });
            expect(recorded.kind).toBe('recorded');
          }
        };
        const written = async () => ({
          actions: await storedActions(harness),
          claims: await harness.query('SELECT * FROM stendar_actions_claims'),
        });
        const check = (context: TransactionContext, actionId: ActionId) =>
          checkNotStopped(context, { access, actionId });
        const before = await written();
        const earlier = await harness.write((context) => check(context, first.id));
        const neverIssued = { actionId: first.id } as unknown as NotStopped;

        for (const proof of [
          () => neverIssued,
          () => earlier,
          (context: TransactionContext) => check(context, second.id),
        ]) {
          await expect(harness.write((context) => write(context, proof(context)))).rejects.toThrow(
            `${first.id} lacks a current stop check`,
          );
          expect(await written()).toEqual(before);
        }

        await harness.write((context) => write(context, check(context, first.id)));
        expect(await written()).not.toEqual(before);
      });
    },
  );
});
