import type { OperationGrantEvidence } from '../contracts/operation-contract.js';
import { LinkedAuthorityWidened } from '../contracts/operation-contract.js';
import {
  confirmGrantInTransaction,
  recordOwnerDecidedThroughAssociation,
} from '../identity/owner/assembly.js';
import { decidesDirectly, type Order } from '../contracts/fact-order.js';
import { Effect } from 'effect';
import type { SelfStopChange } from '../authority/financial-operations.js';
import {
  readRestartHoldSetting,
  setRestartHold,
  type RestartHoldSetResult,
  type RestartHoldSetting,
} from '../actions/assembly.js';
import {
  approvalValidityGovernedBy,
  approvalValidityOrder,
  cardApprovalCapOrder,
  listAgentCardApprovals,
  readAgentCardApprovals,
  readApprovalSettings,
  readCardApprovalCap,
  setAgentCardApprovals,
  setApprovalSetting,
  setCardApprovalCap,
} from '../authority/approval-settings/assembly.js';
import {
  agentCardApprovalsOrder,
  effectiveAgentCardApprovals,
  type AgentCardApprovalsCarriedFrom,
  type AgentCardApprovalsListInput,
  type AgentCardApprovalsRequest,
  type ApprovalSettingValue,
  type CardApprovalCap,
} from '../authority/approval-settings/index.js';
import type {
  EmergencyCapability,
  EmergencyScope,
  EmergencySelfScope,
} from '../authority/emergency/index.js';
import {
  configureSelfStop,
  listActiveRestrictions,
  listEmergencyGrants,
  readSelfStopSetting,
  resumeScope,
  revokeEmergencyGrants,
  selfStopOrder,
} from '../authority/emergency/assembly.js';
import {
  auditId,
  credentialPrincipalHoldsOwnerLink,
  principalHoldsOwnerLink,
} from '../identity/owner/credential-associations.js';
import { readActivePolicy, readPolicyRevision } from '../authority/policy/assembly.js';
import {
  listStandingAuthorizationsForPrincipal,
  revokeStandingAuthorization,
  type StandingAuthorizationPageRequest,
} from '../authority/standing-authorizations/assembly.js';
import type { StandingAuthorizationId } from '../authority/standing-authorizations/index.js';
import type { VerifiedPrincipalContext } from '../contracts/domain-envelopes.js';
import { humanId, type HumanId } from '../identity/index.js';
import type { ClockUncertaintyReport, TrustedTimeObservation } from '../lifecycle/index.js';
import type { StorageTransactionError, TransactionContext } from '../resources/index.js';
import { emergencyPrincipal } from './emergency-stop.js';
import { asStorageError, type AppendAudit } from './execution-start.js';
import {
  financialAuditAppender,
  financialNow,
  financialTimeOf,
  type FinancialCoordinationDependencies,
  type FinancialNow,
  type TrustedFinancialNow,
} from './financial-support.js';
import { makeProposalCards } from './card-decision.js';

export interface SingleOwnerClockUncertain {
  readonly kind: 'clock_uncertain';
  readonly clock: ClockUncertaintyReport;
}

export type SingleOwnerWrite<A, Now extends FinancialNow = FinancialNow> = (
  context: TransactionContext,
  support: {
    readonly recordedAt: string;
    readonly appendAudit: AppendAudit;
    readonly now: Now;
    readonly decider: OwnerDecider | null;
  },
) => A;

export type DecisionJudge =
  | { readonly kind: 'owner-session-only' }
  | { readonly kind: 'owner-confirms-each-time' }
  | {
      readonly kind: 'written-fact';
      readonly begin: (
        context: TransactionContext,
        now: FinancialNow,
      ) => (after: TransactionContext) => boolean;
    };

export const OWNER_CONFIRMS_EACH_TIME = { kind: 'owner-confirms-each-time' } as const;

const OWNER_SESSION_ONLY = { kind: 'owner-session-only' } as const;

export const judgedByWrittenFact = <T>(fact: {
  readonly reachesLinkedCredential: (context: TransactionContext) => boolean;
  readonly read: (context: TransactionContext, now: FinancialNow) => T;
  readonly order: Order<T>;
}): Extract<DecisionJudge, { readonly kind: 'written-fact' }> => ({
  kind: 'written-fact',
  begin: (context, now) => {
    const reaches = fact.reachesLinkedCredential(context);
    const before = fact.read(context, now);
    return (after) => reaches && !decidesDirectly(fact.order(before, fact.read(after, now)));
  },
});

interface TrustedTimeWriteRequest<A> {
  readonly requireTrustedTime: true;
  readonly grant?: never;
  readonly write: SingleOwnerWrite<A, TrustedFinancialNow>;
}

interface AnyTimeWriteRequest<A> {
  readonly requireTrustedTime: false;
  readonly grant?: never;
  readonly write: SingleOwnerWrite<A>;
}

type WithoutGrant<Request> = Request extends unknown ? Omit<Request, 'grant'> : never;

type GrantWriteRequest<Request> = Request extends unknown
  ? Omit<Request, 'grant'> & { readonly grant: OperationGrantEvidence }
  : never;

type DecisionWriteRequest<Request> = Request extends unknown
  ? Omit<Request, 'grant'> & {
      readonly grant: OperationGrantEvidence;
      readonly judge: Exclude<DecisionJudge, { readonly kind: 'owner-session-only' }>;
    }
  : never;

export interface SingleOwnerWriteRunner {
  <A>(
    request: TrustedTimeWriteRequest<A>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError>;
  <A>(request: AnyTimeWriteRequest<A>): Effect.Effect<A, StorageTransactionError>;
}

export interface SingleOwnerGrantWriteRunner {
  <A>(
    request: GrantWriteRequest<TrustedTimeWriteRequest<A>>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError>;
  <A>(
    request: GrantWriteRequest<AnyTimeWriteRequest<A>>,
  ): Effect.Effect<A, StorageTransactionError>;
}

export interface OwnerDecider {
  readonly ownerId: string;
  readonly throughAssociation: {
    readonly associationId: string;
    readonly credentialId: string;
    readonly decisionRecordId: string;
  } | null;
}

const outcomeOf = (result: unknown): string =>
  typeof result === 'object' &&
  result !== null &&
  'kind' in result &&
  typeof result.kind === 'string'
    ? result.kind
    : 'done';

const makeOwnerWrite = ({ resource, access, clock }: FinancialCoordinationDependencies) => {
  const appendAudit = financialAuditAppender({ resource, access });
  return <A>(
    request: WithoutGrant<TrustedTimeWriteRequest<A> | AnyTimeWriteRequest<A>>,
    decided: { readonly grant: OperationGrantEvidence; readonly judge: DecisionJudge } | null,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError> =>
    resource.write((context) =>
      Effect.gen(function* () {
        const now = yield* financialNow(context, { clock, access });
        const grant = decided?.grant ?? null;
        const decision =
          grant === null
            ? null
            : yield* Effect.try({
                try: () =>
                  confirmGrantInTransaction(context, {
                    access,
                    grant,
                    throughAssociation: {
                      nowMilliseconds: now.kind === 'trusted' ? now.nowMilliseconds : null,
                    },
                  }),
                catch: asStorageError,
              });
        const through = decision?.credentialAssociation ?? null;
        const decider: OwnerDecider | null =
          decision === null
            ? null
            : {
                ownerId: String(decision.ownerId),
                throughAssociation:
                  through === null ? null : { ...through, decisionRecordId: auditId() },
              };
        const judge =
          through !== null && grant?.throughAssociation?.ownerConfirms === false
            ? (decided?.judge ?? OWNER_SESSION_ONLY)
            : null;
        const run = (write: () => A): Effect.Effect<A, StorageTransactionError> =>
          Effect.try({
            try: () => {
              if (judge?.kind === 'owner-session-only') {
                throw new TypeError('a linked credential cannot make this decision for the owner');
              }
              const ownerConfirms =
                judge === null
                  ? null
                  : judge.kind === 'written-fact'
                    ? judge.begin(context, now)
                    : () => true;
              const result = write();
              if (ownerConfirms?.(context) === true) throw new LinkedAuthorityWidened();
              const recorded = decider?.throughAssociation ?? null;
              if (recorded !== null && grant !== null && decider !== null) {
                recordOwnerDecidedThroughAssociation(context, {
                  appendAudit,
                  recordId: recorded.decisionRecordId,
                  recordedAt: now.recordedAt,
                  ownerId: decider.ownerId,
                  operationId: grant.operationId,
                  inputDigest: grant.inputDigest,
                  associationId: recorded.associationId,
                  credentialId: recorded.credentialId,
                  outcome: outcomeOf(result),
                });
              }
              return result;
            },
            catch: asStorageError,
          });
        if (!request.requireTrustedTime) {
          return yield* run(() =>
            request.write(context, { recordedAt: now.recordedAt, appendAudit, now, decider }),
          );
        }
        if (now.kind === 'clock_uncertain') {
          return { kind: 'clock_uncertain', clock: now.clock } satisfies SingleOwnerClockUncertain;
        }
        return yield* run(() =>
          request.write(context, { recordedAt: now.recordedAt, appendAudit, now, decider }),
        );
      }),
    );
};

export const makeSingleOwnerWrite = (
  dependencies: FinancialCoordinationDependencies,
): SingleOwnerWriteRunner => {
  const run = makeOwnerWrite(dependencies);
  function runSingleOwnerWrite<A>(
    request: TrustedTimeWriteRequest<A>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError>;
  function runSingleOwnerWrite<A>(
    request: AnyTimeWriteRequest<A>,
  ): Effect.Effect<A, StorageTransactionError>;
  function runSingleOwnerWrite<A>(
    request: TrustedTimeWriteRequest<A> | AnyTimeWriteRequest<A>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError> {
    return run(request, null);
  }
  return runSingleOwnerWrite;
};

export const makeSingleOwnerGrantWrite = (
  dependencies: FinancialCoordinationDependencies,
): SingleOwnerGrantWriteRunner => {
  const run = makeOwnerWrite(dependencies);
  function runSingleOwnerGrantWrite<A>(
    request: GrantWriteRequest<TrustedTimeWriteRequest<A>>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError>;
  function runSingleOwnerGrantWrite<A>(
    request: GrantWriteRequest<AnyTimeWriteRequest<A>>,
  ): Effect.Effect<A, StorageTransactionError>;
  function runSingleOwnerGrantWrite<A>(
    request: GrantWriteRequest<TrustedTimeWriteRequest<A> | AnyTimeWriteRequest<A>>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError> {
    return run(request, { grant: request.grant, judge: OWNER_SESSION_ONLY });
  }
  return runSingleOwnerGrantWrite;
};

export interface OwnerDecisionWriteRunner {
  <A>(
    request: DecisionWriteRequest<TrustedTimeWriteRequest<A>>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError>;
  <A>(
    request: DecisionWriteRequest<AnyTimeWriteRequest<A>>,
  ): Effect.Effect<A, StorageTransactionError>;
}

export const makeOwnerDecisionWrite = (
  dependencies: FinancialCoordinationDependencies,
): OwnerDecisionWriteRunner => {
  const run = makeOwnerWrite(dependencies);
  function runOwnerDecisionWrite<A>(
    request: DecisionWriteRequest<TrustedTimeWriteRequest<A>>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError>;
  function runOwnerDecisionWrite<A>(
    request: DecisionWriteRequest<AnyTimeWriteRequest<A>>,
  ): Effect.Effect<A, StorageTransactionError>;
  function runOwnerDecisionWrite<A>(
    request: DecisionWriteRequest<TrustedTimeWriteRequest<A> | AnyTimeWriteRequest<A>>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError> {
    return run(request, { grant: request.grant, judge: request.judge });
  }
  return runOwnerDecisionWrite;
};

export type RestartHoldChange =
  | { readonly held: true }
  | { readonly held: false; readonly grant: OperationGrantEvidence };

export interface RestartHoldPrograms {
  readonly read: () => Effect.Effect<RestartHoldSetting, StorageTransactionError>;
  readonly set: (
    input: {
      readonly humanId: string;
      readonly expectedVersion: number;
    } & RestartHoldChange,
  ) => Effect.Effect<RestartHoldSetResult, StorageTransactionError>;
}

export const makeRestartHoldPrograms = (
  dependencies: FinancialCoordinationDependencies,
): RestartHoldPrograms => {
  const { resource, access } = dependencies;
  const runSingleOwnerWrite = makeSingleOwnerWrite(dependencies);
  const runOwnerDecisionWrite = makeOwnerDecisionWrite(dependencies);
  return {
    read: () =>
      resource.read((context) => Effect.sync(() => readRestartHoldSetting(context, { access }))),
    set: (input) => {
      const write: SingleOwnerWrite<RestartHoldSetResult> = (
        context,
        { recordedAt, appendAudit, decider },
      ) =>
        setRestartHold(context, {
          access,
          held: input.held,
          expectedVersion: input.expectedVersion,
          humanId: input.humanId,
          throughAssociation: decider?.throughAssociation ?? null,
          recordedAt,
          appendAudit,
        });
      return input.held
        ? runSingleOwnerWrite({ requireTrustedTime: false, write })
        : runOwnerDecisionWrite({
            requireTrustedTime: false,
            grant: input.grant,
            judge: OWNER_CONFIRMS_EACH_TIME,
            write,
          });
    },
  };
};

const visibleToNonHuman = (
  scope: EmergencyScope,
  principal: Extract<VerifiedPrincipalContext, { readonly kind: 'non-human-credential' }>,
): boolean => {
  switch (scope.kind) {
    case 'global':
    case 'connector':
      return true;
    case 'workspace':
      return scope.workspaceId === principal.workspaceId;
    case 'self':
      return (
        scope.principalKind === principal.principalKind &&
        scope.principalId === principal.principalId
      );
  }
};

export const makeFinancialAuthorityPrograms = (dependencies: FinancialCoordinationDependencies) => {
  const { resource, access, clock } = dependencies;
  const runSingleOwnerWrite = makeSingleOwnerWrite(dependencies);
  const runOwnerDecisionWrite = makeOwnerDecisionWrite(dependencies);
  const readCards = (
    context: TransactionContext,
    now: FinancialNow,
    input: AgentCardApprovalsListInput,
  ) => ({
    kind: 'listed' as const,
    ...listAgentCardApprovals(context, {
      ...input,
      access,
      recordedAt: now.recordedAt,
      clock: now,
    }),
  });
  return {
    ...makeProposalCards(dependencies),
    readCardApprovalCap: () =>
      resource.read((context) => Effect.sync(() => readCardApprovalCap(context, { access }))),
    setCardApprovalCap: ({
      grant,
      ...input
    }: {
      readonly humanId: HumanId;
      readonly cap: CardApprovalCap;
      readonly expectedVersion: number;
      readonly grant: OperationGrantEvidence;
    }) =>
      runOwnerDecisionWrite({
        requireTrustedTime: false,
        grant,
        judge: judgedByWrittenFact({
          reachesLinkedCredential: () => true,
          read: (context) => readCardApprovalCap(context, { access }),
          order: cardApprovalCapOrder,
        }),
        write: (context, { recordedAt, appendAudit, decider }) =>
          setCardApprovalCap(context, {
            access,
            ...input,
            throughAssociation: decider?.throughAssociation ?? null,
            recordedAt,
            appendAudit,
          }),
      }),
    listAgentCardApprovals: (input: AgentCardApprovalsListInput = {}) =>
      resource.read((context) =>
        Effect.map(financialNow(context, { clock, access }), (now) =>
          readCards(context, now, input),
        ),
      ),
    listAgentCardApprovalsAt: (time: TrustedTimeObservation) =>
      resource.read((context) => Effect.sync(() => readCards(context, financialTimeOf(time), {}))),
    setAgentCardApprovals: ({
      grant,
      ...input
    }: {
      readonly humanId: HumanId;
      readonly credentialId: string;
      readonly request: AgentCardApprovalsRequest;
      readonly expectedVersion: number;
      readonly carriedFrom?: AgentCardApprovalsCarriedFrom;
      readonly grant: OperationGrantEvidence;
    }) =>
      runOwnerDecisionWrite({
        requireTrustedTime: false,
        grant,
        judge: judgedByWrittenFact({
          reachesLinkedCredential: (context) =>
            credentialPrincipalHoldsOwnerLink(context, access, input.credentialId),
          read: (context, now) =>
            effectiveAgentCardApprovals({
              approvals: readAgentCardApprovals(context, {
                access,
                credentialId: input.credentialId,
              }).approvals,
              clock: now,
            }),
          order: agentCardApprovalsOrder,
        }),
        write: (context, { recordedAt, appendAudit, now, decider }) =>
          setAgentCardApprovals(context, {
            access,
            ...input,
            throughAssociation: decider?.throughAssociation ?? null,
            clock: now,
            recordedAt,
            appendAudit,
          }),
      }),
    listStandingAuthorizations: (request: StandingAuthorizationPageRequest) =>
      resource.read((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          if (now.kind === 'clock_uncertain') {
            return {
              kind: 'clock_uncertain',
              clock: now.clock,
            } satisfies SingleOwnerClockUncertain;
          }
          return {
            kind: 'listed' as const,
            ...listStandingAuthorizationsForPrincipal(context, {
              ...request,
              access,
              now: now.nowMilliseconds,
            }),
          };
        }),
      ),
    listEmergency: (principal: VerifiedPrincipalContext) =>
      resource.read((context) =>
        Effect.sync(() => {
          const restrictions = listActiveRestrictions(context, { access });
          if (principal.kind === 'human-session') {
            return {
              restrictions,
              grants: listEmergencyGrants(context, {
                access,
                holderHumanId: humanId(principal.humanId),
              }).filter((grant) => grant.status === 'active'),
              selfStop: null,
            };
          }
          const setting = readSelfStopSetting(context, {
            access,
            principalKind: principal.principalKind,
            principalId: principal.principalId,
          });
          return {
            restrictions: restrictions.filter((restriction) =>
              visibleToNonHuman(restriction.scope, principal),
            ),
            grants: [],
            selfStop: { enabled: setting.enabled },
          };
        }),
      ),
    configureSelfStop: (
      input: {
        readonly humanId: HumanId;
        readonly principalKind: EmergencySelfScope['principalKind'];
        readonly principalId: string;
        readonly expectedVersion: number;
      } & SelfStopChange,
    ) => {
      const write: SingleOwnerWrite<ReturnType<typeof configureSelfStop>> = (
        context,
        { recordedAt, appendAudit, decider },
      ) =>
        configureSelfStop(context, {
          access,
          humanId: input.humanId,
          throughAssociation: decider?.throughAssociation ?? null,
          principalKind: input.principalKind,
          principalId: input.principalId,
          enabled: input.enabled,
          expectedVersion: input.expectedVersion,
          recordedAt,
          appendAudit,
        });
      return input.enabled
        ? runOwnerDecisionWrite({
            requireTrustedTime: false,
            grant: input.grant,
            judge: judgedByWrittenFact({
              reachesLinkedCredential: (context) =>
                principalHoldsOwnerLink(context, access, input.principalId),
              read: (context) =>
                readSelfStopSetting(context, {
                  access,
                  principalKind: input.principalKind,
                  principalId: input.principalId,
                }).enabled,
              order: selfStopOrder,
            }),
            write,
          })
        : runSingleOwnerWrite({ requireTrustedTime: false, write });
    },
    revokeEmergencyGrants: (input: {
      readonly humanId: HumanId;
      readonly workspaceId: string;
      readonly holderHumanId: HumanId;
      readonly capability: EmergencyCapability;
      readonly scope: EmergencyScope;
    }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt, appendAudit }) =>
          revokeEmergencyGrants(context, { access, ...input, recordedAt, appendAudit }),
      }),
    readApprovalSettings: () =>
      resource.read((context) => Effect.sync(() => readApprovalSettings(context, { access }))),
    setApprovalSetting: ({
      grant,
      ...input
    }: {
      readonly humanId: HumanId;
      readonly settingKey: string;
      readonly value: ApprovalSettingValue;
      readonly expectedVersion: number;
      readonly grant: OperationGrantEvidence;
    }) =>
      runOwnerDecisionWrite({
        requireTrustedTime: false,
        grant,
        judge: judgedByWrittenFact({
          reachesLinkedCredential: () => true,
          read: (context) =>
            approvalValidityGovernedBy(context, { access, settingKey: input.settingKey }),
          order: approvalValidityOrder,
        }),
        write: (context, { recordedAt, appendAudit, decider }) =>
          setApprovalSetting(context, {
            access,
            ...input,
            throughAssociation: decider?.throughAssociation ?? null,
            recordedAt,
            appendAudit,
          }),
      }),
    readPolicy: (input: { readonly revision: number | undefined }) =>
      resource.read((context) =>
        Effect.sync(() => {
          const active = readActivePolicy(context, { access });
          if (input.revision === undefined || input.revision === active.revision) {
            return {
              kind: 'policy' as const,
              revision: active.revision,
              active: true,
              document: active.document,
            };
          }
          const document = readPolicyRevision(context, { access, revision: input.revision });
          if (document === null) return { kind: 'unknown' as const };
          return { kind: 'policy' as const, revision: input.revision, active: false, document };
        }),
      ),
    revokeStandingAuthorization: (input: {
      readonly humanId: HumanId;
      readonly id: StandingAuthorizationId;
      readonly expectedVersion: number;
    }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, { recordedAt, appendAudit }) =>
          revokeStandingAuthorization(context, { access, ...input, recordedAt, appendAudit }),
      }),
    resumeScope: (input: {
      readonly principal: VerifiedPrincipalContext;
      readonly scope: EmergencyScope;
      readonly idempotencyKey: string;
      readonly callerRequestId: string;
      readonly operationContractDigest: string;
      readonly grant: OperationGrantEvidence;
    }) =>
      runOwnerDecisionWrite({
        requireTrustedTime: false,
        grant: input.grant,
        judge: OWNER_CONFIRMS_EACH_TIME,
        write: (context, { recordedAt, appendAudit }) =>
          resumeScope(context, {
            access,
            principal: emergencyPrincipal(input.principal),
            scope: input.scope,
            idempotency: {
              workspaceId: input.principal.workspaceId,
              operationContractDigest: input.operationContractDigest,
              idempotencyKey: input.idempotencyKey,
              callerRequestId: input.callerRequestId,
            },
            recordedAt,
            appendAudit,
          }),
      }),
  };
};
