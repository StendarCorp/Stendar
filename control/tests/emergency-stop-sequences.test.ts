import * as fc from 'fast-check';
import { Effect } from 'effect';
import { afterEach, expect, it } from 'vitest';
import { actionId, type ActionClaim } from '@stendar/control/actions';
import { readActionRow } from '@stendar/control/actions/assembly';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import {
  emergencyScopeKey,
  restrictionAppliesTo,
  type EmergencyActionSubject,
  type EmergencyScope,
} from '@stendar/control/authority/emergency';
import {
  PROPOSAL_DECISION_TABLE_DEFINITIONS,
  readActiveProposalAssignment,
} from '@stendar/control/authority/proposals/assembly';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { financialAuditAppender } from '@stendar/control/coordination/financial-support';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import {
  commitProposalDecision,
  proposalDecisionPreconditions,
} from '@stendar/control/coordination/proposal-decision';
import { propertyRunParameters } from '../../sdk/core/tests/support/property-runs.js';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  acceptanceDependencies,
  agent,
  dependencies,
  globalScope,
  human,
  iso,
  otherAgent,
  propose,
  selfScope,
  startWorker,
  stopInput,
  venueA,
  venueB,
  workerInstance,
  type Fence,
} from './support/emergency-stop-fixtures.js';
import { preparePeople, resumeFrom, stoppingWith } from './support/emergency-stop-routes.js';

afterEach(removeFinancialDatabases);

const SCOPES: readonly EmergencyScope[] = [
  globalScope,
  { kind: 'workspace', workspaceId: 'default' },
  { kind: 'connector', bindingId: venueA },
  { kind: 'connector', bindingId: venueB },
  selfScope('agent-1'),
  selfScope('agent-2'),
];

const PROPOSERS = [
  { principal: agent, bindingId: venueA },
  { principal: agent, bindingId: venueB },
  { principal: otherAgent, bindingId: venueA },
] as const;

type Step =
  | {
      readonly do:
        | 'stop'
        | 'interrupted stop'
        | 'resume'
        | 'resume a stopped scope'
        | 'propose'
        | 'advance';
      readonly at: number;
    }
  | { readonly do: 'restart' };

interface Accepted {
  readonly id: string;
  readonly subject: EmergencyActionSubject & { readonly bindingId: string };
  claim: ActionClaim | null;
  isApproved: boolean;
  isHeldForGood: boolean;
  isStarted: boolean;
  isFromThisRun: boolean;
  readonly isAfterAResume: boolean;
}

const aimed = (weight: number, does: Exclude<Step['do'], 'restart'>, choices: number) => ({
  weight,
  arbitrary: fc.record({ do: fc.constant(does), at: fc.nat(choices - 1) }),
});

const step: fc.Arbitrary<Step> = fc.oneof(
  aimed(1, 'stop', SCOPES.length),
  aimed(1, 'interrupted stop', SCOPES.length),
  aimed(1, 'resume', SCOPES.length),
  aimed(3, 'resume a stopped scope', SCOPES.length),
  aimed(4, 'propose', PROPOSERS.length),
  aimed(10, 'advance', 3),
  { weight: 1, arbitrary: fc.constant({ do: 'restart' as const }) },
);

const approve = (harness: FinancialHarness, { id }: Accepted): Promise<string> =>
  harness.write((context) => {
    const { access } = harness;
    const action = readActionRow(context, access, actionId(id));
    const assignment = readActiveProposalAssignment(context, { access, actionId: id });
    if (action === null || assignment === null) return 'not awaiting';
    const common = {
      dependencies: dependencies(harness),
      proposal: { action, assignment },
      humanId: enrolledHuman,
      outcome: 'approved_once' as const,
    };
    const ready = proposalDecisionPreconditions(context, {
      ...common,
      pinPolicyRevision: false,
      expected: {
        actionVersion: action.record.version,
        planDigest: action.record.planDigest,
        assignmentVersion: assignment.assignmentVersion,
      },
      nowMilliseconds: financialStart,
    });
    if (ready.kind !== 'ready') return ready.kind;
    commitProposalDecision(context, {
      ...common,
      appendAudit: financialAuditAppender(harness),
      plan: ready.plan,
      approvalValidity: null,
      pinnedPolicyRevision: ready.pinnedPolicyRevision,
      proof: {
        kind: 'session',
        sessionId: `hse_${'a'.repeat(32)}`,
        methodClass: 'secret-knowledge',
      },
      recordedAt: iso(financialStart),
    });
    return 'approved';
  });

const advance = async (
  harness: FinancialHarness,
  action: Accepted,
  worker: Fence & { readonly instanceId: string },
) => {
  const mayGoOn = !action.isHeldForGood && !action.isStarted;
  if (!action.isApproved) {
    const answer = await approve(harness, action);
    expect(answer === 'approved' ? 'approved' : 'refused').toBe(mayGoOn ? 'approved' : 'refused');
    action.isApproved = mayGoOn;
  } else if (action.claim === null) {
    const answer = await Effect.runPromise(
      makeExecutionStart(acceptanceDependencies(harness)).startExecution({
        actionId: action.id,
        ...worker,
      }),
    );
    expect(answer.kind === 'reserved').toBe(mayGoOn);
    if (answer.kind === 'reserved') action.claim = answer.claim;
  } else {
    const answer = await Effect.runPromise(
      makeCommitment(dependencies(harness)).commitAttempt({
        actionId: action.id,
        claim: action.claim,
        bindingId: action.subject.bindingId,
      }),
    );
    if (action.isFromThisRun || answer.kind === 'committed') {
      expect(answer.kind === 'committed').toBe(mayGoOn);
    }
    action.isStarted ||= answer.kind === 'committed';
  }
};

const run = async (harness: FinancialHarness, steps: readonly Step[]) => {
  for (const { createStatement } of [
    ...PROPOSAL_DECISION_TABLE_DEFINITIONS,
    ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  ]) {
    await harness.execute(createStatement);
  }
  await preparePeople(harness);
  let worker = { instanceId: workerInstance, ...(await startWorker(harness)) };
  const stopped = new Set<number>();
  const accepted: Accepted[] = [];
  let hasResumed = false;
  const isStoppedFor = (subject: EmergencyActionSubject) =>
    [...stopped].some((at) => restrictionAppliesTo(SCOPES[at] ?? globalScope, subject));
  for (const [index, taken] of steps.entries()) {
    switch (taken.do) {
      case 'stop':
      case 'interrupted stop': {
        const scope = SCOPES[taken.at] ?? globalScope;
        const { emergencyStop } = stoppingWith(harness, taken.do === 'stop' ? {} : { writes: 1 });
        const answer = await Effect.runPromise(
          emergencyStop(stopInput(human, scope, `stop-${String(index)}`)),
        );
        expect(answer.kind).toBe('stopped');
        stopped.add(taken.at);
        for (const action of accepted) {
          if (!action.isStarted && restrictionAppliesTo(scope, action.subject)) {
            action.isHeldForGood = true;
          }
        }
        break;
      }
      case 'resume':
      case 'resume a stopped scope': {
        const at =
          taken.do === 'resume' ? taken.at : ([...stopped][taken.at % stopped.size] ?? taken.at);
        const isResumed = stopped.delete(at);
        const answer = await resumeFrom(
          harness,
          SCOPES[at] ?? globalScope,
          `resume-${String(index)}`,
        );
        expect(answer.kind).toBe(isResumed ? 'resumed' : 'not_stopped');
        hasResumed ||= isResumed;
        break;
      }
      case 'propose': {
        const { principal, bindingId } = PROPOSERS[taken.at] ?? PROPOSERS[0];
        const subject = {
          workspaceId: 'default',
          bindingId,
          principalKind: 'agent' as const,
          principalId: principal.principalId,
        };
        const { record } = await propose(harness, principal, `propose-${String(index)}`, bindingId);
        expect(record.terminalCause).toBe(isStoppedFor(subject) ? 'emergency_stop' : null);
        if (record.terminalCause === null) {
          accepted.push({
            id: record.id,
            subject,
            claim: null,
            isApproved: false,
            isHeldForGood: false,
            isStarted: false,
            isFromThisRun: true,
            isAfterAResume: hasResumed,
          });
        }
        break;
      }
      case 'advance': {
        const action = accepted.at(-1 - taken.at);
        if (action !== undefined) await advance(harness, action, worker);
        break;
      }
      case 'restart': {
        const instanceId = `${workerInstance}-${String(index)}`;
        worker = { instanceId, ...(await startWorker(harness, instanceId)) };
        await Effect.runPromise(stoppingWith(harness).endStoppedWork);
        for (const action of accepted) action.isFromThisRun &&= action.claim === null;
        const ended = await harness.query(
          "SELECT id FROM stendar_actions_records WHERE terminal_cause = 'emergency_stop' AND state = 'cancelled'",
        );
        expect(ended.map(({ id }) => id).toSorted()).toStrictEqual(
          accepted
            .filter(({ isHeldForGood }) => isHeldForGood)
            .map(({ id }) => id)
            .toSorted(),
        );
        break;
      }
    }
    const attempted = await harness.query('SELECT action_id FROM stendar_actions_attempts');
    expect(attempted.map(({ action_id: id }) => id).toSorted()).toStrictEqual(
      accepted
        .filter(({ isStarted }) => isStarted)
        .map(({ id }) => id)
        .toSorted(),
    );
    const list = await Effect.runPromise(
      makeFinancialAuthorityPrograms(dependencies(harness)).listEmergency(human),
    );
    expect(list.restrictions.map(({ scopeKey }) => scopeKey).toSorted()).toStrictEqual(
      [...stopped].map((at) => emergencyScopeKey(SCOPES[at] ?? globalScope)).toSorted(),
    );
  }
  return accepted;
};

it('never starts work accepted before a stop, and starts work accepted after a resume, over any order of stops, resumes, proposals, approvals, starts and restarts', async () => {
  const outcomes = { started: 0, startedAfterAResume: 0, held: 0, heldOnceApproved: 0 };
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 8, maxLength: 40, size: 'max' }), (steps) =>
      withFinancialDatabase(async (harness) => {
        for (const action of await run(harness, steps)) {
          outcomes.started += action.isStarted ? 1 : 0;
          outcomes.startedAfterAResume += action.isStarted && action.isAfterAResume ? 1 : 0;
          outcomes.held += action.isHeldForGood ? 1 : 0;
          outcomes.heldOnceApproved += action.isHeldForGood && action.isApproved ? 1 : 0;
        }
      }),
    ),
    propertyRunParameters(process.env.STENDAR_PROPERTY_SEED, { seeded: 60, random: 200 }),
  );
  expect(Math.min(...Object.values(outcomes))).toBeGreaterThan(0);
}, 240_000);
