import { Effect } from 'effect';
import { storePlan } from '../actions/assembly.js';
import {
  PlanRejected,
  type ActionPrincipal,
  type PlanStorageResult,
  type StorePlan,
  type StoredPlan,
} from '../actions/index.js';
import { readClosedLimits } from '../authority/reservations/assembly.js';
import {
  matchesStandingAuthorization,
  readMaximumStandingAuthorizationSequence,
} from '../authority/standing-authorizations/assembly.js';
import {
  VerifiedPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '../contracts/domain-envelopes.js';
import { StorageTransactionError, type TransactionContext } from '../resources/index.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  evaluateCurrentPolicy,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  policyBudgetCapacityRequests,
  policyExpectationFrom,
  readablePolicyOf,
  type EvaluatedPolicy,
  type FinancialCoordinationDependencies,
} from './financial-support.js';

const planCaller = (
  principal: VerifiedPrincipalContext,
): { readonly principal: ActionPrincipal; readonly workspaceId: string } =>
  principal.kind === 'human-session'
    ? { principal: { kind: 'human', id: principal.humanId }, workspaceId: principal.workspaceId }
    : {
        principal: { kind: principal.principalKind, id: principal.principalId },
        workspaceId: principal.workspaceId,
      };

const needsAHold = (
  context: TransactionContext,
  input: {
    readonly access: FinancialCoordinationDependencies['access'];
    readonly plan: StoredPlan;
    readonly policy: EvaluatedPolicy;
    readonly countsUnderConnection: boolean;
    readonly nowMilliseconds: number;
  },
): boolean => {
  const { access, plan } = input;
  const { document, evaluation } = input.policy;
  if (evaluation.decision === 'deny') return false;
  if (input.countsUnderConnection) return true;
  if (policyBudgetCapacityRequests({ document, facts: plan.effectFacts }).length > 0) return true;
  return (
    evaluation.decision === 'approval_required' &&
    plan.principalKind !== 'human' &&
    matchesStandingAuthorization(context, {
      access,
      facts: plan.effectFacts,
      proposer: { principalKind: plan.principalKind, principalId: plan.principalId },
      coverageCutoff: readMaximumStandingAuthorizationSequence(context, { access }),
      now: input.nowMilliseconds,
    })
  );
};

export const makePlanStorage = (dependencies: FinancialCoordinationDependencies): StorePlan => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  return (principal, build) => {
    const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
    if (!parsedPrincipal.success) {
      return Effect.succeed<PlanStorageResult>({ kind: 'rejected', reason: 'invalid_principal' });
    }
    const caller = planCaller(parsedPrincipal.data);
    return resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        if (now.kind === 'clock_uncertain') {
          return { kind: 'clock_uncertain', clock: now.clock } satisfies PlanStorageResult;
        }
        return yield* Effect.try({
          try: (): PlanStorageResult => {
            const built = build(now.nowMilliseconds);
            if (built.kind === 'blocked') return { kind: 'blocked', blocker: built.blocker };
            let plan: StoredPlan;
            try {
              plan = storePlan(context, {
                access,
                plan: {
                  ...built.draft,
                  principal: caller.principal,
                  workspaceId: caller.workspaceId,
                },
                recordedAt: now.recordedAt,
              });
            } catch (cause) {
              if (cause instanceof PlanRejected) return { kind: 'rejected', reason: cause.reason };
              throw cause;
            }
            const policy = readablePolicyOf(
              evaluateCurrentPolicy(context, {
                access,
                facts: plan.effectFacts,
                pinnedRevision: null,
                excludeActionId: null,
                nowMilliseconds: now.nowMilliseconds,
              }),
            );
            const policyExpectation = policyExpectationFrom(policy.evaluation);
            appendAudit(
              context,
              financialAuditRecord({
                scope: plan.workspaceId,
                eventType: FINANCIAL_AUDIT_EVENTS.planStored,
                actorId: caller.principal.id,
                evidence: {
                  planId: plan.id,
                  digest: plan.digest,
                  effectType: plan.effectType,
                  validUntil: plan.validUntil,
                  policyExpectation,
                },
                executionPosture: plan.executionPosture,
                recordedAt: now.recordedAt,
              }),
            );
            return {
              kind: 'stored',
              plan,
              policyExpectation,
              waitsForLimits:
                needsAHold(context, {
                  access,
                  plan,
                  policy,
                  countsUnderConnection: built.countsUnderConnection ?? false,
                  nowMilliseconds: now.nowMilliseconds,
                }) && readClosedLimits(context, { access }) !== null,
            };
          },
          catch: (cause) =>
            cause instanceof StorageTransactionError
              ? cause
              : new StorageTransactionError({ kind: 'operation-failed', cause }),
        });
      }),
    );
  };
};
