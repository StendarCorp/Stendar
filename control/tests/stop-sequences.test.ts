import { Effect } from 'effect';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionClaim, ActionId, ActionState } from '@stendar/control/actions';
import {
  claimAction,
  mintSubmissionAuthorization,
  readActionRow,
  recordSubmissionAttempt,
  transitionAction,
} from '@stendar/control/actions/assembly';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import {
  EmergencyScopeSchema,
  emergencyScopeKey,
  type EmergencyScope,
} from '@stendar/control/authority/emergency';
import { canonicalJsonStringify } from '@stendar/control/contracts';
import type { ProposalDecisionProof } from '@stendar/control/authority/proposals';
import {
  recordStopEvent,
  resolveStopAuthority,
  stopHolding,
  type NotStopped,
} from '@stendar/control/authority/emergency/assembly';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  readActiveProposalAssignment,
  recordProposalDecision,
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
  operationContractDigest,
  pendingAction,
  propose,
  resumeAnswer,
  selfScope,
  startWorker,
  stop,
  stopInput,
  venueA,
  venueB,
} from './support/emergency-stop-fixtures.js';
import {
  actionNumbersTable as numbers,
  checkNotStopped,
  damageStopFacts,
  restrictionsTable as restrictions,
} from './support/stop-check.js';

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
  | { readonly step: 'approve' | 'start' | 'send'; readonly pick: number }
  | {
      readonly step: 'damage';
      readonly fact: 'a lost number' | 'an unreadable number';
      readonly pick: number;
    }
  | {
      readonly step: 'damage';
      readonly fact: 'an unreadable event' | 'an event without its number';
      readonly pick: number;
    }
  | {
      readonly step: 'damage';
      readonly fact: 'an unclear scope';
      readonly pick: number;
      readonly stored: Partial<StoredScope>;
    };

interface StoredScope {
  readonly scope_kind: string;
  readonly scope_key: string | Uint8Array;
  readonly scope_json: string;
}

interface ExpectedEvent {
  event: 'stop' | 'resume';
  scope: EmergencyScope;
  sound: boolean;
  numbered: boolean;
  readable: boolean;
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

const clear = { sound: true, numbered: true, readable: true };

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
      return scope.principalKind === 'agent' && scope.principalId === action.agent;
  }
};

const inForce = (events: readonly ExpectedEvent[], position: number): boolean => {
  const event = events[position];
  if (event?.event !== 'stop') return false;
  const key = emergencyScopeKey(event.scope);
  return (
    !event.sound ||
    !event.numbered ||
    !events
      .slice(position + 1)
      .some((later) => later.sound && later.numbered && emergencyScopeKey(later.scope) === key)
  );
};

const expectedHold = (
  events: readonly ExpectedEvent[],
  action: ExpectedAction,
): ExpectedEvent | undefined =>
  events.find(
    (event, position) => event.numbered && covers(event.scope, action) && inForce(events, position),
  ) ??
  events.find(
    (event) => !event.numbered && event.event === 'stop' && covers(event.scope, action),
  ) ??
  events.find(
    (event, position) =>
      event.event === 'stop' && covers(event.scope, action) && position >= action.eventsBefore,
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

const stopWithoutCancelling = (
  harness: FinancialHarness,
  scope: EmergencyScope,
  idempotencyKey: string,
): Promise<string> =>
  harness.write((context) => {
    const { access } = harness;
    const actor = { principalKind: 'human', principalId: enrolledHuman } as const;
    const authority = resolveStopAuthority(context, { access, principal: actor, scope });
    if (authority.kind === 'none') throw new Error('expected a permission to stop');
    return recordStopEvent(context, {
      access,
      scope,
      actor,
      authority,
      idempotency: {
        workspaceId: 'default',
        operationContractDigest,
        idempotencyKey,
        callerRequestId: `caller-${idempotencyKey}`,
      },
      recordedAt: iso(financialStart),
    }).id;
  });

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

const sessionProof: ProposalDecisionProof = {
  kind: 'session',
  sessionId: `hse_${'1'.repeat(32)}`,
  methodClass: 'secret-knowledge',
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
    proof: sessionProof,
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

const storedActions = (harness: FinancialHarness) =>
  harness.query(
    'SELECT action.id, action.state, (SELECT count(*) FROM stendar_actions_attempts WHERE action_id = action.id) AS attempts FROM stendar_actions_records AS action ORDER BY action.rowid',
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

const unlessDamaged = async <A>(
  events: readonly ExpectedEvent[],
  step: () => Promise<A>,
): Promise<A | null> => {
  if (events.every(({ readable }) => readable)) return step();
  return step().catch(() => null);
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
          events.push({ event: 'stop', scope, ...clear, id: stopped.restriction.id });
        } else {
          const id = await stopWithoutCancelling(harness, scope, key);
          events.push({ event: 'stop', scope, ...clear, id });
        }
      } else if (step.step === 'resume') {
        const stopped = events.some(
          ({ scope, sound }, position) =>
            sound &&
            emergencyScopeKey(scope) === emergencyScopeKey(step.scope) &&
            inForce(events, position),
        );
        const answer = await unlessDamaged(events, () => resumeAnswer(harness, step.scope, key));
        if (answer === null) continue;
        expect(answer.kind).toBe(stopped ? 'resumed' : 'not_stopped');
        if (answer.kind === 'resumed') {
          events.push({
            event: 'resume',
            scope: step.scope,
            ...clear,
            id: answer.restriction.id,
          });
        }
      } else if (step.step === 'propose') {
        const action = await unlessDamaged(events, () =>
          propose(harness, principals[step.agent], key, step.venue),
        );
        if (action === null) continue;
        const { record } = action;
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
      } else if (
        step.step === 'damage' &&
        (step.fact === 'an unreadable event' || step.fact === 'an event without its number')
      ) {
        const position = step.pick % Math.max(events.length, 1);
        const event = events[position];
        if (event?.readable !== true) continue;
        const [column, value] =
          step.fact === 'an unreadable event'
            ? (['event', 'x'] as const)
            : (['sequence', `x${String(position).padStart(2, '0')}`] as const);
        await damageStopFacts(harness, `UPDATE ${restrictions} SET ${column} = ? WHERE id = ?`, [
          value,
          event.id,
        ]);
        Object.assign(event, column === 'event' ? { event: 'stop' } : { numbered: false }, {
          readable: false,
        });
      } else if (step.step === 'damage' && step.fact === 'an unclear scope') {
        const event = events[step.pick % Math.max(events.length, 1)];
        if (event?.readable !== true || step.stored.scope_key === emergencyScopeKey(event.scope)) {
          continue;
        }
        const columns = Object.keys(step.stored).map((column) => `${column} = ?`);
        await damageStopFacts(
          harness,
          `UPDATE ${restrictions} SET ${columns.join(', ')} WHERE id = ?`,
          [...Object.values(step.stored), event.id],
        );
        Object.assign(event, { scope: globalScope, sound: false, readable: false });
      } else {
        const action = actions[step.pick % Math.max(actions.length, 1)];
        if (action === undefined) continue;
        const hold = expectedHold(events, action);
        if (step.step === 'damage') {
          await damageStopFacts(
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
  [
    'a lost number',
    'an unreadable number',
    'an unreadable event',
    'an event without its number',
  ] as const
).flatMap((fact) =>
  later.map((next, reached) => ({
    fact,
    next: next.step,
    steps: [
      { step: 'stop', scope: globalScope, cancels: true },
      { step: 'resume', scope: globalScope },
      { step: 'propose', ...order },
      ...later.slice(0, reached),
      { step: 'damage', fact, pick: fact.includes('event') ? 1 : 0 },
      next,
    ] as readonly Step[],
  })),
);

const otherConnector: EmergencyScope = { kind: 'connector', bindingId: venueB };
const otherWorkspace: EmergencyScope = { kind: 'workspace', workspaceId: 'other' };

const unclearScopes: readonly {
  readonly name: string;
  readonly scope: EmergencyScope;
  readonly stored: Partial<StoredScope>;
}[] = [
  { name: 'a misspelt key', scope: globalScope, stored: { scope_key: 'globaX' } },
  { name: 'a key in capitals', scope: globalScope, stored: { scope_key: 'Global' } },
  {
    name: 'the key of another workspace',
    scope: { kind: 'workspace', workspaceId: 'default' },
    stored: { scope_key: 'workspace:other' },
  },
  {
    name: 'a key stored as bytes',
    scope: otherWorkspace,
    stored: { scope_key: new TextEncoder().encode('workspace:other') },
  },
  {
    name: 'a zero byte in its ID',
    scope: otherWorkspace,
    stored: {
      scope_key: 'workspace:a\0b',
      scope_json: '{"kind":"workspace","workspaceId":"a"}',
    },
  },
  { name: 'unreadable JSON', scope: otherConnector, stored: { scope_json: '{' } },
  {
    name: 'the JSON of another kind',
    scope: otherConnector,
    stored: { scope_json: '{"kind":"global"}' },
  },
  {
    name: 'another kind in its JSON',
    scope: otherConnector,
    stored: { scope_json: `{"bindingId":"${venueB}","kind":"self"}` },
  },
  { name: 'another kind', scope: selfScope('agent-2'), stored: { scope_kind: 'workspace' } },
  {
    name: 'a number as its ID',
    scope: { kind: 'workspace', workspaceId: '7' },
    stored: { scope_json: '{"kind":"workspace","workspaceId":7}' },
  },
  {
    name: 'an unknown kind of agent',
    scope: selfScope('agent-2'),
    stored: {
      scope_key: 'self:robot:agent-2',
      scope_json: '{"kind":"self","principalId":"agent-2","principalKind":"robot"}',
    },
  },
  {
    name: 'a field of another kind',
    scope: otherWorkspace,
    stored: { scope_json: '{"bindingId":"venue-a","kind":"workspace","workspaceId":"other"}' },
  },
  {
    name: 'a repeated field',
    scope: otherWorkspace,
    stored: { scope_json: '{"kind":"workspace","workspaceId":"other","workspaceId":"default"}' },
  },
  {
    name: 'an empty ID',
    scope: otherWorkspace,
    stored: { scope_key: 'workspace:', scope_json: '{"kind":"workspace","workspaceId":""}' },
  },
];

const heldByUnclearScopes = unclearScopes.flatMap(({ name, scope, stored }) =>
  later.map((next, reached) => ({
    name,
    next: next.step,
    steps: [
      { step: 'propose', ...order },
      ...later.slice(0, reached),
      { step: 'stop', scope, cancels: false },
      { step: 'damage', fact: 'an unclear scope', pick: 0, stored },
      next,
    ] as readonly Step[],
  })),
);

const unclearLifts: readonly { readonly name: string; readonly steps: readonly Step[] }[] = [
  {
    name: 'a resume whose scope is unclear',
    steps: [
      { step: 'stop', scope: otherWorkspace, cancels: false },
      { step: 'stop', scope: globalScope, cancels: false },
      { step: 'resume', scope: globalScope },
      {
        step: 'damage',
        fact: 'an unclear scope',
        pick: 2,
        stored: { scope_json: '{"kind":"workspace","workspaceId":"default"}' },
      },
    ],
  },
  {
    name: 'a resume at the damaged key of a wider stop',
    steps: [
      { step: 'stop', scope: globalScope, cancels: false },
      {
        step: 'damage',
        fact: 'an unclear scope',
        pick: 0,
        stored: { scope_key: 'workspace:other' },
      },
      { step: 'stop', scope: otherWorkspace, cancels: false },
      { step: 'resume', scope: otherWorkspace },
    ],
  },
];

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

const strictScope = (stored: StoredScope): EmergencyScope | null => {
  let json: unknown;
  try {
    json = JSON.parse(stored.scope_json);
  } catch {
    return null;
  }
  const { success, data } = EmergencyScopeSchema.safeParse(json);
  return success &&
    data.kind === stored.scope_kind &&
    emergencyScopeKey(data) === stored.scope_key &&
    canonicalJsonStringify(data) === stored.scope_json
    ? data
    : null;
};

const token = fc.oneof(
  fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/u),
  fc.constantFrom('default', 'other', venueA, 'agent-1', 'a'.repeat(128)),
);
const identifier = fc.oneof(
  { weight: 4, arbitrary: token },
  {
    weight: 1,
    arbitrary: fc.constantFrom('', '-a', 'a b', "a'", 'a"', 'é', 'a\u0000b', 'a'.repeat(129)),
  },
);
const scopeFields = fc.oneof(
  fc.constant({ kind: 'global' as const }),
  fc.record({ kind: fc.constant('workspace' as const), workspaceId: identifier }),
  fc.record({ kind: fc.constant('connector' as const), bindingId: identifier }),
  fc.record({
    kind: fc.constant('self' as const),
    principalKind: fc.constantFrom('agent' as const, 'automation' as const),
    principalId: identifier,
  }),
);
const storedScope: fc.Arbitrary<StoredScope> = fc
  .tuple(scopeFields, scopeFields, fc.constantFrom('none', 'none', 'kind', 'key', 'json', 'field'))
  .map(([scope, other, wrong]) => ({
    scope_kind: wrong === 'kind' ? other.kind : scope.kind,
    scope_key: emergencyScopeKey(wrong === 'key' ? other : scope),
    scope_json: canonicalJsonStringify(
      wrong === 'json' ? other : wrong === 'field' ? { ...other, ...scope } : scope,
    ),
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
const stepOrUnclearEvent: fc.Arbitrary<Step> = fc.oneof(
  { weight: 17, arbitrary: stepOf },
  {
    weight: 1,
    arbitrary: fc.record({
      step: fc.constant('damage'),
      fact: fc.constantFrom('an unreadable event', 'an event without its number'),
      pick: fc.nat({ max: 7 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      step: fc.constant('damage'),
      fact: fc.constant('an unclear scope'),
      pick: fc.nat({ max: 7 }),
      stored: fc.constantFrom<Partial<StoredScope>>(
        { scope_key: 'workspace:other' },
        { scope_key: 'globaX' },
        { scope_json: '{' },
        { scope_kind: 'x' },
      ),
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

  it.each(heldByUnclearScopes)(
    'a stop with $name holds every action before $next',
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

  it.each([
    ['every step', stepOf],
    ['every step beside an unclear stop or resume', stepOrUnclearEvent],
  ])(
    '%s answers as the reference does',
    async (_, steps) => {
      await fc.assert(
        fc.asyncProperty(fc.array(steps, { minLength: 10, maxLength: 30 }), async (sequence) => {
          const { stored, expected } = await runSequence(sequence);
          expect(stored).toEqual(expected);
        }),
        propertyRunParameters(process.env.STENDAR_PROPERTY_SEED),
      );
    },
    120_000,
  );

  it.each(unclearLifts)('$name lifts nothing, and a new action is denied', async ({ steps }) => {
    const { stored, expected } = await runSequence([...steps, { step: 'propose', ...order }]);
    expect(stored).toEqual(expected);
    expect(stored).toMatchObject([{ state: 'denied', attempts: 0 }]);
  });

  it('a stop recorded after another lost its number still holds the actions accepted before it', async () => {
    const { stored, expected } = await runSequence([
      { step: 'stop', scope: otherWorkspace, cancels: false },
      { step: 'propose', ...order },
      { step: 'damage', fact: 'an event without its number', pick: 0 },
      { step: 'stop', scope: globalScope, cancels: false },
      { step: 'resume', scope: globalScope },
      ...later,
    ]);
    expect(stored).toEqual(expected);
    expect(stored).toMatchObject([{ state: 'awaiting_approval', attempts: 0 }]);
  });

  it.each([
    { fact: 'an unclear scope', stored: { scope_json: '{' } },
    { fact: 'an unreadable event' },
  ] as const)(
    'a scope whose latest resume has $fact can be stopped and resumed again',
    async (damage) => {
      const { stored, expected } = await runSequence([
        { step: 'stop', scope: globalScope, cancels: false },
        { step: 'resume', scope: globalScope },
        { step: 'damage', pick: 1, ...damage },
        { step: 'propose', ...order },
        { step: 'stop', scope: globalScope, cancels: true },
        { step: 'resume', scope: globalScope },
        { step: 'propose', ...order },
        ...later.map((step) => ({ ...step, pick: 1 })),
      ]);
      expect(stored).toEqual(expected);
      expect(stored.at(-1)).toMatchObject({ state: 'executing', attempts: 1 });
    },
  );

  it('a stop counts as another scope only if the strict reader accepts it', async () => {
    await withFinancialDatabase(async (harness) => {
      const { access } = harness;
      const { record } = await pendingAction(harness);
      await grantHumanStop(harness, globalScope);
      const id = await stopWithoutCancelling(harness, otherWorkspace, 'compared');
      await fc.assert(
        fc.asyncProperty(storedScope, async (stored) => {
          await damageStopFacts(
            harness,
            `UPDATE ${restrictions} SET scope_kind = ?, scope_key = ?, scope_json = ? WHERE id = ?`,
            [stored.scope_kind, stored.scope_key, stored.scope_json, id],
          );
          const { kind } = await harness.write((context) =>
            stopHolding(context, { access, actionId: record.id }),
          );
          const scope = strictScope(stored);
          expect(kind).toBe(scope === null || covers(scope, order) ? 'held' : 'free');
        }),
        propertyRunParameters(process.env.STENDAR_PROPERTY_SEED),
      );
    });
  }, 120_000);

  it.each([
    ['names its connector twice', `"bindingId":"${venueB}","bindingId":"${venueA}"`],
    [
      'names its connector twice in two spellings',
      `"binding\\u0049d":"${venueA}","bindingId":"${venueB}"`,
    ],
    ['names a number as its connector', '"bindingId":7'],
    ['is cut off', `"bindingId":"${venueB}`],
  ])('a plan that %s is held by a stop at any connector', async (_, facts) => {
    await withFinancialDatabase(async (harness) => {
      const { access } = harness;
      const { record } = await pendingAction(harness, { bindingId: venueB });
      await grantHumanStop(harness, globalScope);
      await stopWithoutCancelling(harness, { kind: 'connector', bindingId: venueA }, 'connector');
      const held = () =>
        harness.write(
          (context) => stopHolding(context, { access, actionId: record.id }).kind === 'held',
        );
      expect(await held()).toBe(false);
      await damageStopFacts(
        harness,
        'UPDATE stendar_actions_plans SET effect_facts_json = replace(effect_facts_json, ?, ?)',
        [`"bindingId":"${venueB}"`, facts],
      );
      expect(await held()).toBe(true);
    });
  });

  it.each([
    'approve',
    'store an approval',
    'store an approval from a card',
    'move to scheduled',
    'start',
    'send',
    'move to executing',
  ] as const)(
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
        if (['start', 'send', 'move to executing'].includes(step)) {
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
        const recordedAt = iso(financialStart);
        const move = (context: TransactionContext, state: ActionState, notStopped: NotStopped) =>
          transitionAction(context, {
            access,
            actionId: first.id,
            expectedVersion: readActionRow(context, access, first.id)?.record.version ?? 0,
            next: { state, terminalCause: null, pendingReason: null },
            notStopped,
            recordedAt,
          });
        const store = (
          context: TransactionContext,
          proof: ProposalDecisionProof,
          notStopped: NotStopped,
        ) =>
          recordProposalDecision(context, {
            access,
            decision: {
              actionId: first.id,
              actionVersion: 1,
              planDigest: first.planDigest,
              materialDigest: 'c'.repeat(64),
              assignmentVersion: 1,
              decisionEpoch: 1,
              humanId: enrolledHuman,
              proof,
              recordedAt,
              outcome: 'approved_once',
              pinnedPolicyRevision: null,
              approvalValidUntil: null,
              approvalNoExpiry: true,
            },
            notStopped,
          });
        const writes: Record<
          typeof step,
          (context: TransactionContext, notStopped: NotStopped) => unknown
        > = {
          approve: (context, notStopped) => {
            const { proposal, plan, verdict } = readyApproval(context, harness, first.id);
            recordApproval(context, harness, {
              proposal,
              plan,
              verdict: { ...verdict, notStopped } as typeof verdict,
            });
          },
          'store an approval': (context, notStopped) => store(context, sessionProof, notStopped),
          'store an approval from a card': (context, notStopped) =>
            store(
              context,
              {
                kind: 'agent_app_card',
                credentialId: principals['agent-1'].credentialId,
                host: { name: 'Agent app', version: '1.0.0' },
                methodClass: 'agent-app-card',
              },
              notStopped,
            ),
          'move to scheduled': (context, notStopped) => move(context, 'scheduled', notStopped),
          start: (context, notStopped) =>
            expect(
              claimAction(context, { ...claimInput, access, notStopped, recordedAt }).kind,
            ).toBe('claimed'),
          send: (context, notStopped) => {
            if (started?.kind !== 'reserved') throw new Error('expected a reserved start');
            const recorded = recordSubmissionAttempt(context, {
              access,
              actionId: first.id,
              claim: started.claim,
              authorization: mintSubmissionAuthorization(context, notStopped, first.id),
              recordedAt,
            });
            expect(recorded.kind).toBe('recorded');
          },
          'move to executing': (context, notStopped) => move(context, 'executing', notStopped),
        };
        const written = () =>
          Promise.all(
            [
              'stendar_actions_records',
              'stendar_actions_claims',
              'stendar_actions_attempts',
              'stendar_authority_proposal_assignments',
              'stendar_authority_proposal_decisions',
              'stendar_authority_proposal_card_decisions',
            ].map((table) => harness.query(`SELECT * FROM ${table}`)),
          );
        const check = (context: TransactionContext, actionId: ActionId) =>
          checkNotStopped(context, { access, actionId });
        const before = await written();
        const earlier = await harness.write((context) => check(context, first.id));
        const absent = undefined as unknown as NotStopped;
        const neverIssued = { actionId: first.id } as unknown as NotStopped;

        for (const proof of [
          () => absent,
          () => neverIssued,
          () => earlier,
          (context: TransactionContext) => check(context, second.id),
        ]) {
          await expect(
            harness.write((context) => writes[step](context, proof(context))),
          ).rejects.toThrow(`${first.id} lacks a current stop check`);
          expect(await written()).toEqual(before);
        }

        await harness.write((context) => writes[step](context, check(context, first.id)));
        expect(await written()).not.toEqual(before);
      });
    },
  );
});
