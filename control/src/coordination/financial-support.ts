import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import { z } from 'zod';
import type { ActionRow, ActionsPersistenceAccess } from '../actions/assembly.js';
import type { PolicyExpectation, StoredPlan } from '../actions/index.js';
import {
  appendAuditRecord,
  makeAuditPersistence,
  type AuditPersistenceAccess,
} from '../audit/assembly.js';
import type { AuditRecordInput } from '../audit/index.js';
import type { ApprovalSettingsPersistenceAccess } from '../authority/approval-settings/assembly.js';
import {
  readStandings,
  stopHoldingAmong,
  type EmergencyPersistenceAccess,
  type HoldingStop,
  type Standings,
} from '../authority/emergency/assembly.js';
import {
  readActivePolicy,
  readPolicyRevision,
  type PolicyPersistenceAccess,
} from '../authority/policy/assembly.js';
import {
  UNREADABLE_BUDGETS,
  evaluatePolicy,
  policyRuleMatches,
  type PolicyBudgetWindow,
  type PolicyEvaluation,
  type PolicyRule,
} from '../authority/policy/index.js';
import type { ProposalPersistenceAccess } from '../authority/proposals/assembly.js';
import {
  capacityTotals,
  type ReservationPersistenceAccess,
} from '../authority/reservations/assembly.js';
import {
  areClosedLimits,
  type ClosedLimits,
  type ReservationRequest,
} from '../authority/reservations/index.js';
import type { StandingAuthorizationPersistenceAccess } from '../authority/standing-authorizations/assembly.js';
import type { BooksPersistenceAccess } from '../books/assembly.js';
import type { EffectFacts, ExecutionPosture } from '../contracts/index.js';
import { readTrustedTimeOnContext } from '../lifecycle/assembly.js';
import {
  clockUncertaintyReport,
  type ClockUncertaintyReport,
  type TrustedTimeObservation,
} from '../lifecycle/index.js';
import {
  damaged,
  type StoredRow,
  type ProductDatabaseResource,
  type TransactionContext,
  type TrustedClockResource,
} from '../resources/index.js';

export type FinancialCoordinationAccess = ActionsPersistenceAccess &
  BooksPersistenceAccess &
  PolicyPersistenceAccess &
  StandingAuthorizationPersistenceAccess &
  ReservationPersistenceAccess &
  EmergencyPersistenceAccess &
  ApprovalSettingsPersistenceAccess &
  ProposalPersistenceAccess &
  AuditPersistenceAccess;

export interface FinancialCoordinationDependencies {
  readonly resource: ProductDatabaseResource;
  readonly access: FinancialCoordinationAccess;
  readonly clock: TrustedClockResource;
}

export type FinancialNow =
  | {
      readonly kind: 'trusted';
      readonly nowMilliseconds: number;
      readonly recordedAt: string;
      readonly hostResumed: boolean;
    }
  | {
      readonly kind: 'clock_uncertain';
      readonly clock: ClockUncertaintyReport;
      readonly recordedAt: string;
    };

export type TrustedFinancialNow = Extract<FinancialNow, { readonly kind: 'trusted' }>;

export const financialTimeOf = (observation: TrustedTimeObservation): FinancialNow => {
  const wallClockMilliseconds = observation.checkpoint.wallClockMilliseconds;
  const recordedAt = new Date(wallClockMilliseconds).toISOString();
  return observation.status === 'trusted' && observation.timeDrivenAuthorityTransitionsAllowed
    ? {
        kind: 'trusted',
        nowMilliseconds: wallClockMilliseconds,
        recordedAt,
        hostResumed: observation.hostResumed,
      }
    : { kind: 'clock_uncertain', clock: clockUncertaintyReport(observation), recordedAt };
};

export const stopHoldingAction = (
  context: TransactionContext,
  input: {
    readonly access: EmergencyPersistenceAccess;
    readonly action: ActionRow;
    readonly plan: StoredPlan;
    readonly standings?: Standings;
  },
): HoldingStop | null => {
  const { access, action, plan, standings = readStandings(context, access) } = input;
  return stopHoldingAmong(context, standings, {
    access,
    actionId: action.record.id,
    workspaceId: action.workspaceId,
    bindingId: plan.effectFacts.bindingId,
    principalKind: action.principalKind,
    principalId: action.principalId,
  });
};

export const financialNow = (
  context: TransactionContext,
  input: {
    readonly clock: TrustedClockResource;
    readonly access: FinancialCoordinationAccess;
  },
): Effect.Effect<FinancialNow> =>
  Effect.map(
    readTrustedTimeOnContext(context, { clock: input.clock, access: input.access }),
    financialTimeOf,
  );

export const FINANCIAL_AUDIT_EVENTS = {
  planStored: 'action.plan.stored',
  proposalAccepted: 'action.proposal.accepted',
  proposalDecisionDecided: 'authority.proposal-decision.decided',
  proposalRoutingRetried: 'authority.proposal-routing.retried',
  executionStarted: 'action.execution.started',
  executionRerouted: 'action.execution.rerouted',
  executionReleased: 'action.execution.released',
  executionBlocked: 'action.execution.blocked',
  executionUnblocked: 'action.execution.unblocked',
  executionEnded: 'action.execution.ended',
  attemptRecorded: 'action.attempt.recorded',
  outcomeRecorded: 'action.outcome.recorded',
  cancellationRequested: 'action.cancellation.requested',
  cancellationAttempted: 'action.cancellation.attempted',
  cancellationResolved: 'action.cancellation.resolved',
  withdrawn: 'action.withdrawn',
  expired: 'action.expired',
  uncertaintyAllowanceApplied: 'authority.uncertainty-allowance.applied',
  emergencyStopped: 'authority.emergency.stopped',
  restartClassified: 'action.restart.classified',
  restartReconciliationRequired: 'action.restart.reconciliation-required',
  startupObservationPublished: 'books.startup-observation.published',
  executionBindingAssembled: 'lifecycle.execution-binding.assembled',
} as const;

export type FinancialAuditEvent =
  (typeof FINANCIAL_AUDIT_EVENTS)[keyof typeof FINANCIAL_AUDIT_EVENTS];

export const financialAuditRecord = (input: {
  readonly scope: string;
  readonly eventType: FinancialAuditEvent;
  readonly actorId: string | null;
  readonly evidence: Readonly<Record<string, unknown>>;
  readonly executionPosture?: ExecutionPosture;
  readonly recordedAt: string;
}): AuditRecordInput => ({
  id: `aud_${randomBytes(16).toString('hex')}`,
  recordedAt: input.recordedAt,
  scope: input.scope,
  eventType: input.eventType,
  actorId: input.actorId,
  evidence:
    input.executionPosture === undefined
      ? input.evidence
      : { ...input.evidence, executionPosture: input.executionPosture },
});

export const financialAuditAppender = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: FinancialCoordinationAccess;
}): ((context: TransactionContext, record: AuditRecordInput) => void) => {
  const persistence = makeAuditPersistence({ resource: input.resource, access: input.access });
  return (context, record) => {
    appendAuditRecord(context, { persistence, record });
  };
};

type PolicyDocument = Parameters<typeof evaluatePolicy>[0]['document'];

type BudgetRule = Extract<PolicyRule, { readonly kind: 'rolling_budget' | 'velocity' }>;

const matchedBudgetRules = (document: PolicyDocument, facts: EffectFacts): readonly BudgetRule[] =>
  document.rules.filter(
    (rule): rule is BudgetRule =>
      (rule.kind === 'rolling_budget' || rule.kind === 'velocity') &&
      policyRuleMatches(rule, facts),
  );

const pinnedDocument = (
  context: TransactionContext,
  input: { readonly access: FinancialCoordinationAccess; readonly pinnedRevision: number },
): PolicyDocument => {
  const document = readPolicyRevision(context, {
    access: input.access,
    revision: input.pinnedRevision,
  });
  if (document === null) {
    throw damaged(
      context,
      'policy',
      new TypeError(`pinned policy revision ${input.pinnedRevision} is not stored`),
    );
  }
  return document;
};

export interface EvaluatedPolicy {
  readonly evaluation: PolicyEvaluation;
  readonly document: PolicyDocument;
}

export type CurrentPolicy =
  | ({ readonly kind: 'evaluated' } & EvaluatedPolicy)
  | {
      readonly kind: 'limits_closed';
      readonly closed: ClosedLimits;
      readonly withoutLimits: EvaluatedPolicy;
    };

export const evaluateCurrentPolicy = (
  context: TransactionContext,
  input: {
    readonly access: FinancialCoordinationAccess;
    readonly facts: EffectFacts;
    readonly pinnedRevision: number | null;
    readonly excludeActionId: string | null;
    readonly nowMilliseconds: number;
  },
): CurrentPolicy => {
  const policy =
    input.pinnedRevision === null
      ? readActivePolicy(context, { access: input.access })
      : {
          revision: input.pinnedRevision,
          document: pinnedDocument(context, {
            access: input.access,
            pinnedRevision: input.pinnedRevision,
          }),
        };
  const budgets: Record<string, PolicyBudgetWindow> = {};
  let closed: ClosedLimits | null = null;
  for (const rule of matchedBudgetRules(policy.document, input.facts)) {
    const totals = capacityTotals(context, {
      access: input.access,
      capacity: { kind: 'policy_rule', ref: rule.name },
      windowMilliseconds: rule.windowMilliseconds,
      now: input.nowMilliseconds,
      ...(input.excludeActionId === null ? {} : { excludeActionId: input.excludeActionId }),
    });
    if (areClosedLimits(totals)) closed = totals;
    else budgets[rule.name] = totals;
  }
  const evaluated: EvaluatedPolicy = {
    evaluation: evaluatePolicy({
      revision: policy.revision,
      document: policy.document,
      facts: input.facts,
      budgets: closed === null ? budgets : UNREADABLE_BUDGETS,
    }),
    document: policy.document,
  };
  return closed === null
    ? { kind: 'evaluated', ...evaluated }
    : { kind: 'limits_closed', closed, withoutLimits: evaluated };
};

export const readablePolicyOf = (policy: CurrentPolicy): EvaluatedPolicy =>
  policy.kind === 'evaluated' ? policy : policy.withoutLimits;

export const policyExpectationFrom = (evaluation: PolicyEvaluation): PolicyExpectation => ({
  revision: evaluation.revision,
  decision: evaluation.decision,
  ruleName: evaluation.determiningReason.ruleName,
  control: evaluation.determiningReason.control.kind,
});

export const policyBlocker = (evaluation: PolicyEvaluation) => {
  const expectation = policyExpectationFrom(evaluation);
  return {
    code: 'POLICY_DENIED',
    message: `policy revision ${expectation.revision} denied this proposal`,
    details: {
      revision: expectation.revision,
      ruleName: expectation.ruleName,
      control: expectation.control,
    },
  };
};

export const policyBudgetCapacityRequests = (input: {
  readonly document: PolicyDocument;
  readonly facts: EffectFacts;
}): readonly ReservationRequest[] =>
  matchedBudgetRules(input.document, input.facts).map((rule) => ({
    capacity: { kind: 'policy_rule', ref: rule.name },
    notional: input.facts.worstCaseNotional,
    count: input.facts.count,
  }));

const proposerCredentialFromRow = (row: StoredRow) =>
  row.decode('credential', (row) =>
    z
      .object({
        revoked_at: z.string().nullable(),
        revocation_version: z.number().int().positive(),
        expires_at: z.string().refine((instant) => Number.isFinite(Date.parse(instant))),
      })
      .parse(row),
  );

export const proposerCredentialCurrent = (
  context: TransactionContext,
  input: {
    readonly access: FinancialCoordinationAccess;
    readonly credentialId: string | null;
    readonly revocationVersion: number | null;
    readonly nowMilliseconds: number;
  },
): boolean => {
  if (input.credentialId === null) return true;
  const row = input.access.queryRows(
    context,
    'SELECT id, revoked_at, revocation_version, expires_at FROM stendar_identity_credentials WHERE id = ?',
    [input.credentialId],
  ).first;
  if (row === undefined) return false;
  const credential = proposerCredentialFromRow(row);
  return (
    credential.revoked_at === null &&
    credential.revocation_version === input.revocationVersion &&
    Date.parse(credential.expires_at) > input.nowMilliseconds
  );
};
