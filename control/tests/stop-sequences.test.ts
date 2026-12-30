import { isDeepStrictEqual } from 'node:util';

import { Effect } from 'effect';
import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ActionClaim, ActionId, ActionState } from '@stendar/control/actions';
import {
  claimAction,
  createActionsOwner,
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
import { canonicalJsonSha256, canonicalJsonStringify } from '@stendar/control/contracts';
import type { ProposalDecisionProof } from '@stendar/control/authority/proposals';
import {
  EmergencyStoredFactError,
  stopHolding,
  type NotStopped,
} from '@stendar/control/authority/emergency/assembly';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  listActiveProposalAssignmentsForHuman,
  readActiveProposalAssignment,
  recordProposalDecision,
} from '@stendar/control/authority/proposals/assembly';
import {
  NonHumanCredentialPrincipalContextSchema,
  type NonHumanCredentialPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeStoppedWork } from '@stendar/control/coordination/stopped-work';
import {
  commitProposalDecision,
  proposalDecisionPreconditions,
} from '@stendar/control/coordination/proposal-decision';
import {
  createCredentialOwner,
  decisionReference,
} from '@stendar/control/identity/credentials/assembly';
import { StorageTransactionError, type TransactionContext } from '@stendar/control/resources';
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
  pendingAction,
  propose,
  recordStopAlone,
  resumeAnswer,
  selfScope,
  startWorker,
  stop,
  stopInput,
  venueA,
  venueB,
} from './support/emergency-stop-fixtures.js';
import { unreadableAtFirst } from './support/held-work-fixtures.js';
import {
  actionNumbersTable as numbers,
  checkNotStopped,
  damageStopFacts,
  restrictionsTable as restrictions,
} from './support/stop-check.js';

const endedSchema = z.object({ actionId: z.string(), restrictionId: z.string() });
const blockerSchema = z.object({
  code: z.enum(['EMERGENCY_STOP', 'EMERGENCY_STOP_UNKNOWN']),
  details: z.object({ restrictionId: z.string().optional() }),
});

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
  | {
      readonly step: 'stop';
      readonly scope: EmergencyScope;
      readonly cancels: boolean;
      readonly disturbed?: boolean;
    }
  | { readonly step: 'resume'; readonly scope: EmergencyScope }
  | { readonly step: 'repeat a stop'; readonly pick: number }
  | { readonly step: 'end held work'; readonly restarted: boolean }
  | { readonly step: 'propose'; readonly agent: Agent; readonly venue: Venue }
  | { readonly step: 'approve' | 'start' | 'send'; readonly pick: number }
  | {
      readonly step: 'damage';
      readonly fact: 'the number of an action';
      readonly pick: number;
      readonly stored: number | string | null;
    }
  | {
      readonly step: 'damage';
      readonly fact: 'an event';
      readonly pick: number;
      readonly stored: StoredEvent;
    };

type StoredEvent = Readonly<Record<string, string | number | Uint8Array>>;

interface StoredScope {
  readonly scope_kind: string;
  readonly scope_key: string | Uint8Array;
  readonly scope_json: string;
}

interface ExpectedEvent {
  readonly event: 'stop' | 'resume';
  readonly scope: EmergencyScope;
  readonly id: string;
  readonly key: string;
  readable: boolean;
}

interface ExpectedAction {
  readonly id: string;
  readonly agent: Agent;
  readonly venue: Venue;
  readonly eventsBefore: number;
  numbered: boolean;
  endedFor: string | null;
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
      return scope.principalKind === 'agent' && scope.principalId === action.agent;
  }
};

const inForce = (events: readonly ExpectedEvent[], position: number): boolean => {
  const event = events[position];
  if (event?.event !== 'stop') return false;
  const key = emergencyScopeKey(event.scope);
  return !events.slice(position + 1).some((later) => emergencyScopeKey(later.scope) === key);
};

const expectedHold = (
  events: readonly ExpectedEvent[],
  action: ExpectedAction,
): ExpectedEvent | undefined =>
  events.find((event, position) => covers(event.scope, action) && inForce(events, position)) ??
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

const failure = (step: () => Promise<unknown>): Promise<unknown> =>
  step().then(
    (answer) => {
      throw new Error(`expected a failure, not ${JSON.stringify(answer)}`);
    },
    (error: unknown) => error,
  );

const reasonOf = (error: unknown): unknown =>
  error instanceof StorageTransactionError ? reasonOf(error.cause) : error;

const unreadable = async (
  fact: 'restriction' | 'accepted_action',
  step: () => Promise<unknown>,
): Promise<void> => {
  const reason = reasonOf(await failure(step));
  expect(reason).toBeInstanceOf(EmergencyStoredFactError);
  expect(reason).toMatchObject({ fact });
};

const storedEvents = (harness: FinancialHarness) =>
  harness.query(`SELECT * FROM ${restrictions} ORDER BY rowid`);

const isRefusedStop = (reason: unknown): boolean =>
  reason instanceof EmergencyStoredFactError ||
  (reason instanceof Error &&
    [
      'a recorded stop or resume never changes',
      "CHECK constraint failed: typeof(sequence) = 'integer' AND sequence > 0",
    ].includes(reason.message));

const waiting: readonly ActionState[] = ['awaiting_approval', 'scheduled'];

const offeredToDecide = (harness: FinancialHarness) =>
  harness.write((context) => {
    const listed = listActiveProposalAssignmentsForHuman(context, {
      access: harness.access,
      humanId: enrolledHuman,
      cursor: null,
      limit: 100,
    });
    if (listed.kind !== 'listed') throw new Error(`expected a list ${listed.kind}`);
    return listed.proposals.map(({ actionId }) => actionId).toSorted();
  });

const shownStops = async (harness: FinancialHarness) => {
  const states = ['awaiting_approval', 'scheduled'] as const;
  const shown = await Effect.runPromise(
    createActionsOwner(harness).list(human, { cursor: null, states }),
  );
  if (shown.kind !== 'listed') throw new Error(`expected a list ${shown.kind}`);
  return Object.fromEntries(
    shown.actions.map(({ record, blocker }) => {
      if (blocker === null) return [record.id, 'free'];
      const { code, details } = blockerSchema.parse(blocker);
      return [record.id, code === 'EMERGENCY_STOP' ? details.restrictionId : 'unknown'];
    }),
  );
};

const stopsThatEndedWork = async (harness: FinancialHarness) => {
  const records = await harness.query(
    "SELECT evidence_json FROM stendar_audit_records WHERE event_type = 'action.execution.ended'",
  );
  return Object.fromEntries(
    records.map(({ evidence_json: json }) => {
      const { actionId, restrictionId } = endedSchema.parse(JSON.parse(String(json)));
      return [actionId, restrictionId];
    }),
  );
};

const expectShown = async (
  harness: FinancialHarness,
  events: readonly ExpectedEvent[],
  actions: readonly ExpectedAction[],
): Promise<void> => {
  const readable = events.every((event) => event.readable);
  const answer = (action: ExpectedAction): string => {
    if (!readable) return 'unknown';
    return action.numbered ? (expectedHold(events, action)?.id ?? 'free') : 'unknown';
  };
  const open = actions.filter(({ state }) => waiting.includes(state));
  expect(await shownStops(harness)).toEqual(
    Object.fromEntries(open.map((action) => [action.id, answer(action)])),
  );
  const undecided = open.filter(({ state }) => state === 'awaiting_approval');
  if (readable || undecided.length === 0) {
    const free = undecided.filter((action) => answer(action) === 'free');
    expect(await offeredToDecide(harness)).toEqual(free.map(({ id }) => id).toSorted());
  } else {
    await unreadable('restriction', () => offeredToDecide(harness));
  }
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
    const isOpen = ({ state }: ExpectedAction) => waiting.includes(state);
    const endHeld = (isListed: (action: ExpectedAction) => boolean): readonly string[] => {
      if (!events.every((event) => event.readable)) return [];
      const ended = actions.filter((action) => isOpen(action) && action.numbered);
      const newestFirst = ended.filter(isListed).toReversed();
      return newestFirst.flatMap((action) => {
        const endedFor = expectedHold(events, action)?.id;
        if (endedFor === undefined) return [];
        Object.assign(action, { state: 'cancelled', claim: null, endedFor });
        return [action.id];
      });
    };

    for (const [index, step] of steps.entries()) {
      await expectShown(harness, events, actions);
      const key = `step-${String(index)}`;
      const readable = events.every((event) => event.readable);
      if (step.step === 'stop') {
        const { scope } = step;
        const before = await storedEvents(harness);
        const record = async (): Promise<string | null> => {
          if (!step.cancels) {
            const id = await recordStopAlone(harness, scope, key);
            events.push({ event: 'stop', scope, readable: true, id, key });
            return id;
          }
          const during =
            step.disturbed === true
              ? unreadableAtFirst(harness, stoppedWork.endHeldWork).harness
              : harness;
          const stopped = await stop(during, stopInput(human, scope, key));
          if (stopped.kind === 'nothing_recorded') {
            expect(stopped.scopeKey).toBe(emergencyScopeKey(scope));
            return null;
          }
          if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
          const { id } = stopped.restriction;
          events.push({ event: 'stop', scope, readable: true, id, key });
          expect(stopped.cancelledActionIds).toEqual(endHeld((action) => covers(scope, action)));
          expect(stopped.coversUnlistedActions).toBe(
            actions.some((action) => isOpen(action) && !(readable && action.numbered)),
          );
          if (step.disturbed === true) endHeld(() => true);
          return id;
        };
        const id = readable ? await record() : await record().catch(reasonOf);
        if (typeof id === 'string') {
          expect(await storedEvents(harness)).toMatchObject([...before, { id, event: 'stop' }]);
        } else {
          expect(readable).toBe(false);
          if (step.cancels) expect(id).toBeNull();
          else expect(id).toSatisfy(isRefusedStop);
          expect(await storedEvents(harness)).toEqual(before);
        }
      } else if (step.step === 'resume') {
        const resumed = () => resumeAnswer(harness, step.scope, key);
        if (!readable) {
          await unreadable('restriction', resumed);
          continue;
        }
        const stopped = events.some(
          ({ scope }, position) =>
            emergencyScopeKey(scope) === emergencyScopeKey(step.scope) && inForce(events, position),
        );
        const answer = await resumed();
        expect(answer.kind).toBe(stopped ? 'resumed' : 'not_stopped');
        if (answer.kind === 'resumed') {
          const { id } = answer.restriction;
          events.push({ event: 'resume', scope: step.scope, readable: true, id, key });
        }
      } else if (step.step === 'repeat a stop') {
        const stops = events.filter(({ event }) => event === 'stop');
        const repeated = stops[step.pick % Math.max(stops.length, 1)];
        if (repeated === undefined) continue;
        const repeat = () => stop(harness, stopInput(human, repeated.scope, repeated.key));
        const scopeKey = emergencyScopeKey(repeated.scope);
        if (!readable) {
          if (repeated.readable) {
            expect(await repeat()).toStrictEqual({ kind: 'nothing_recorded', scopeKey });
          }
          continue;
        }
        const latest = events.findLast(({ scope }) => emergencyScopeKey(scope) === scopeKey);
        const recorded = await harness.query(`SELECT id FROM ${restrictions}`);
        expect(await repeat()).toMatchObject(
          latest?.event === 'stop'
            ? { kind: 'stopped', restriction: { id: latest.id }, replayed: true }
            : { kind: 'needs_new_stop', scopeKey },
        );
        expect(await harness.query(`SELECT id FROM ${restrictions}`)).toEqual(recorded);
      } else if (step.step === 'end held work') {
        if (step.restarted) stoppedWork = makeStoppedWork(harness);
        await Effect.runPromise(stoppedWork.endHeldWork);
        endHeld(() => true);
      } else if (step.step === 'propose') {
        const proposed = () => propose(harness, principals[step.agent], key, step.venue);
        if (!readable) {
          await unreadable('restriction', proposed);
          continue;
        }
        const { record } = await proposed();
        const action: ExpectedAction = {
          id: record.id,
          agent: step.agent,
          venue: step.venue,
          eventsBefore: events.length,
          numbered: true,
          endedFor: null,
          state: 'awaiting_approval',
          attempts: 0,
          claim: null,
        };
        if (expectedHold(events, action) !== undefined) action.state = 'denied';
        actions.push(action);
      } else if (step.step === 'damage' && step.fact === 'an event') {
        const event = events[step.pick % Math.max(events.length, 1)];
        if (event === undefined) continue;
        const before = await storedEvents(harness);
        const columns = Object.keys(step.stored).map((column) => `${column} = ?`);
        await damageStopFacts(
          harness,
          `UPDATE OR IGNORE ${restrictions} SET ${columns.join(', ')} WHERE id = ?`,
          [...Object.values(step.stored), event.id],
        );
        event.readable &&= isDeepStrictEqual(await storedEvents(harness), before);
      } else {
        const action = actions[step.pick % Math.max(actions.length, 1)];
        if (action === undefined) continue;
        if (step.step === 'damage') {
          await damageStopFacts(
            harness,
            step.stored === null
              ? `DELETE FROM ${numbers} WHERE action_id = ?`
              : `UPDATE ${numbers} SET accepted_after = ? WHERE action_id = ?`,
            step.stored === null ? [action.id] : [step.stored, action.id],
          );
          action.numbered = false;
          continue;
        }
        const { claim } = action;
        const runs = {
          approve: () => approve(harness, action.id),
          start: () =>
            Effect.runPromise(
              executionStart.startExecution({
                actionId: action.id,
                admissionEpoch: fence.admissionEpoch,
                executionGeneration: fence.executionGeneration,
                instanceId: 'worker-instance-1',
              }),
            ),
          send: () => {
            if (claim === null) throw new Error('expected a claimed action');
            return Effect.runPromise(
              commitment.commitAttempt({ actionId: action.id, claim, bindingId: action.venue }),
            );
          },
        };
        const possible = {
          approve: action.state === 'awaiting_approval',
          start: action.state === 'scheduled' && claim === null,
          send: claim !== null,
        };
        if (!possible[step.step]) continue;
        const hold = expectedHold(events, action);
        if (!readable || !action.numbered) {
          await unreadable(readable ? 'accepted_action' : 'restriction', runs[step.step]);
        } else if (step.step === 'approve') {
          expect(await runs.approve()).toMatchObject(
            hold === undefined
              ? { kind: 'approved' }
              : { kind: 'emergency_stop', restrictionId: hold.id },
          );
          if (hold === undefined) action.state = 'scheduled';
        } else if (step.step === 'start') {
          const started = await runs.start();
          expect(started.kind).toBe(hold === undefined ? 'reserved' : 'held');
          if (started.kind === 'reserved') action.claim = started.claim;
        } else {
          const sent = await runs.send();
          expect(sent.kind).toBe(hold === undefined ? 'committed' : 'held');
          if (hold === undefined) Object.assign(action, { state: 'executing', attempts: 1 });
          action.claim = null;
        }
      }
      expect(await storedActions(harness), key).toEqual(expectedActions(actions));
    }
    await expectShown(harness, events, actions);
    expect(await stopsThatEndedWork(harness)).toEqual(
      Object.fromEntries(
        actions.flatMap(({ id, endedFor }) => (endedFor === null ? [] : [[id, endedFor]])),
      ),
    );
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

const otherWorkspace: EmergencyScope = { kind: 'workspace', workspaceId: 'other' };

const unreadableNumbers = [
  { name: 'missing', stored: null },
  { name: 'a text', stored: 'x' },
  { name: 'negative', stored: -1 },
  { name: 'a fraction', stored: 1.5 },
  { name: 'larger than the count of stops and resumes', stored: 3 },
] as const;

const unnumberedActions = unreadableNumbers.flatMap(({ name, stored }) =>
  later.map((next, reached) => ({
    name,
    next: next.step,
    steps: [
      { step: 'stop', scope: globalScope, cancels: true },
      { step: 'resume', scope: globalScope },
      { step: 'propose', ...order },
      ...later.slice(0, reached),
      { step: 'damage', fact: 'the number of an action', pick: 0, stored },
      next,
    ] as readonly Step[],
  })),
);

const unreadableEvents: readonly { readonly name: string; readonly stored: StoredEvent }[] = [
  { name: 'a text as its number', stored: { sequence: 'x' } },
  { name: 'the number 0', stored: { sequence: 0 } },
  { name: 'a negative number', stored: { sequence: -5 } },
  { name: 'a fraction as its number', stored: { sequence: 2.5 } },
  { name: 'a number that skips one', stored: { sequence: 9 } },
  { name: 'a number that is too large', stored: { sequence: 2 ** 60 } },
  { name: 'an unknown event', stored: { event: 'x' } },
  { name: 'a misspelt key', stored: { scope_key: 'globaX' } },
  { name: 'the key of another scope', stored: { scope_key: 'workspace:other' } },
  { name: 'a key stored as bytes', stored: { scope_key: new TextEncoder().encode('global') } },
  { name: 'another kind of scope', stored: { scope_kind: 'workspace' } },
  { name: 'a scope that is cut off', stored: { scope_json: '{' } },
  { name: 'the scope of another key', stored: { scope_json: '{"kind":"self"}' } },
  { name: 'an unknown actor', stored: { actor_kind: 'x' } },
  { name: 'the digest of another intent', stored: { intent_digest: 'e'.repeat(64) } },
];

const otherEvent = { stop: 'resume', resume: 'stop' } as const;

const besideUnreadableEvents = (['stop', 'resume'] as const).flatMap((event, pick) =>
  [
    ...unreadableEvents,
    { name: `the event of a ${otherEvent[event]}`, stored: { event: otherEvent[event] } },
  ].map(({ name, stored }) => ({
    name,
    event,
    steps: [
      { step: 'stop', scope: globalScope, cancels: false },
      { step: 'resume', scope: globalScope },
      { step: 'propose', ...order },
      { step: 'propose', ...order },
      { step: 'approve', pick: 1 },
      { step: 'propose', ...order },
      { step: 'approve', pick: 2 },
      { step: 'start', pick: 2 },
      { step: 'damage', fact: 'an event', pick, stored },
      { step: 'propose', ...order },
      { step: 'approve', pick: 0 },
      { step: 'start', pick: 1 },
      { step: 'send', pick: 2 },
      { step: 'resume', scope: globalScope },
    ] as readonly Step[],
  })),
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

const strictScope = (stored: StoredScope): EmergencyScope | null => {
  let json: unknown;
  try {
    json = JSON.parse(stored.scope_json);
  } catch {
    return null;
  }
  const { success, data } = EmergencyScopeSchema.safeParse(json);
  return success && data.kind === stored.scope_kind && emergencyScopeKey(data) === stored.scope_key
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
    arbitrary: fc.record({
      step: fc.constant('stop'),
      scope: scopeOf,
      cancels: fc.boolean(),
      disturbed: fc.boolean(),
    }),
  },
  { weight: 3, arbitrary: fc.record({ step: fc.constant('resume'), scope: scopeOf }) },
  {
    weight: 2,
    arbitrary: fc.record({ step: fc.constant('end held work'), restarted: fc.boolean() }),
  },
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
    arbitrary: fc.record({ step: fc.constant('repeat a stop'), pick: fc.nat({ max: 7 }) }),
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
      fact: fc.constant('the number of an action'),
      pick: fc.nat({ max: 7 }),
      stored: fc.constantFrom(null, 'x', -1, 1.5, 1000),
    }),
  },
);
const stepOrUnreadableEvent: fc.Arbitrary<Step> = fc.oneof(
  { weight: 17, arbitrary: stepOf },
  {
    weight: 1,
    arbitrary: fc.record({
      step: fc.constant('damage'),
      fact: fc.constant('an event'),
      pick: fc.nat({ max: 7 }),
      stored: fc.constantFrom(
        ...unreadableEvents
          .map(({ stored }) => stored)
          .filter((stored) => !('scope_key' in stored)),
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

  it.each(unnumberedActions)(
    'an action whose number is $name does not pass $next',
    async ({ steps }) => {
      const { stored, expected } = await runSequence(steps);
      expect(stored).toEqual(expected);
      expect(stored).toMatchObject([{ attempts: 0 }]);
    },
  );

  it.each(besideUnreadableEvents)(
    'nothing is accepted, approved, started, sent or resumed beside a $event with $name',
    async ({ steps }) => {
      const { stored } = await runSequence(steps);
      expect(stored).toMatchObject([
        { state: 'awaiting_approval', attempts: 0 },
        { state: 'scheduled', attempts: 0 },
        { state: 'scheduled', attempts: 0 },
      ]);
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
    ['every step beside an unreadable stop or resume', stepOrUnreadableEvent],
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

  it('a stop is read as its scope only if its key, kind and scope agree', async () => {
    await withFinancialDatabase(async (harness) => {
      const { access } = harness;
      const { record } = await pendingAction(harness);
      await grantHumanStop(harness, globalScope);
      const id = await recordStopAlone(harness, otherWorkspace, 'compared');
      await fc.assert(
        fc.asyncProperty(storedScope, async (stored) => {
          await damageStopFacts(
            harness,
            `UPDATE ${restrictions} SET scope_kind = ?, scope_key = ?, scope_json = ?, intent_digest = ? WHERE id = ?`,
            [
              stored.scope_kind,
              stored.scope_key,
              stored.scope_json,
              canonicalJsonSha256({ scopeKey: String(stored.scope_key) }),
              id,
            ],
          );
          const asked = () =>
            harness.write((context) => stopHolding(context, { access, actionId: record.id }));
          const scope = strictScope(stored);
          if (scope === null) await unreadable('restriction', asked);
          else expect((await asked()).kind).toBe(covers(scope, order) ? 'held' : 'free');
        }),
        propertyRunParameters(process.env.STENDAR_PROPERTY_SEED),
      );
    });
  }, 120_000);

  it.each([
    ['names a number as its connector', '"bindingId":7'],
    ['names null as its connector', '"bindingId":null'],
    ['names no connector', '"other":"x"'],
    ['is cut off', `"bindingId":"${venueB}`],
  ])('an action whose plan %s fails the stop check', async (_, facts) => {
    await withFinancialDatabase(async (harness) => {
      const { access } = harness;
      const { record } = await pendingAction(harness, { bindingId: venueB });
      const asked = () =>
        harness.write((context) => stopHolding(context, { access, actionId: record.id }));
      expect((await asked()).kind).toBe('free');
      await damageStopFacts(
        harness,
        'UPDATE stendar_actions_plans SET effect_facts_json = replace(effect_facts_json, ?, ?)',
        [`"bindingId":"${venueB}"`, facts],
      );
      await unreadable('accepted_action', asked);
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
