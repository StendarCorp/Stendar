import type { OperationGrantEvidence } from '../contracts/operation-contract.js';
import { confirmGrantInTransaction } from '../identity/owner/assembly.js';
import { Effect } from 'effect';
import {
  readRestartHoldSetting,
  setRestartHold,
  type RestartHoldSetResult,
  type RestartHoldSetting,
} from '../actions/assembly.js';
import {
  listAgentCardApprovals,
  readApprovalSettings,
  readCardApprovalCap,
  setAgentCardApprovals,
  setApprovalSetting,
  setCardApprovalCap,
} from '../authority/approval-settings/assembly.js';
import type {
  AgentCardApprovalsCarriedFrom,
  AgentCardApprovalsListInput,
  AgentCardApprovalsRequest,
  ApprovalSettingValue,
  CardApprovalCap,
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
} from '../authority/emergency/assembly.js';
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
  },
) => A;

interface TrustedTimeWriteRequest<A> {
  readonly requireTrustedTime: true;
  readonly grant?: OperationGrantEvidence;
  readonly write: SingleOwnerWrite<A, TrustedFinancialNow>;
}

interface AnyTimeWriteRequest<A> {
  readonly requireTrustedTime: false;
  readonly grant?: OperationGrantEvidence;
  readonly write: SingleOwnerWrite<A>;
}

export interface SingleOwnerWriteRunner {
  <A>(
    request: TrustedTimeWriteRequest<A>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError>;
  <A>(request: AnyTimeWriteRequest<A>): Effect.Effect<A, StorageTransactionError>;
}

export const makeSingleOwnerWrite = ({
  resource,
  access,
  clock,
}: FinancialCoordinationDependencies): SingleOwnerWriteRunner => {
  const appendAudit = financialAuditAppender({ resource, access });
  function runSingleOwnerWrite<A>(
    request: TrustedTimeWriteRequest<A>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError>;
  function runSingleOwnerWrite<A>(
    request: AnyTimeWriteRequest<A>,
  ): Effect.Effect<A, StorageTransactionError>;
  function runSingleOwnerWrite<A>(
    request: TrustedTimeWriteRequest<A> | AnyTimeWriteRequest<A>,
  ): Effect.Effect<A | SingleOwnerClockUncertain, StorageTransactionError> {
    return resource.write((context) =>
      Effect.gen(function* () {
        if (request.grant !== undefined) {
          const grant = request.grant;
          yield* Effect.try({
            try: () => confirmGrantInTransaction(context, { access, grant }),
            catch: asStorageError,
          });
        }
        const now = yield* financialNow(context, { clock, access });
        if (!request.requireTrustedTime) {
          return yield* Effect.try({
            try: () => request.write(context, { recordedAt: now.recordedAt, appendAudit, now }),
            catch: asStorageError,
          });
        }
        if (now.kind === 'clock_uncertain') {
          return { kind: 'clock_uncertain', clock: now.clock } satisfies SingleOwnerClockUncertain;
        }
        return yield* Effect.try({
          try: () => request.write(context, { recordedAt: now.recordedAt, appendAudit, now }),
          catch: asStorageError,
        });
      }),
    );
  }
  return runSingleOwnerWrite;
};

export interface RestartHoldPrograms {
  readonly read: () => Effect.Effect<RestartHoldSetting, StorageTransactionError>;
  readonly set: (input: {
    readonly humanId: string;
    readonly held: boolean;
    readonly expectedVersion: number;
    readonly grant?: OperationGrantEvidence;
  }) => Effect.Effect<RestartHoldSetResult, StorageTransactionError>;
}

export const makeRestartHoldPrograms = (
  dependencies: FinancialCoordinationDependencies,
): RestartHoldPrograms => {
  const { resource, access } = dependencies;
  const runSingleOwnerWrite = makeSingleOwnerWrite(dependencies);
  return {
    read: () =>
      resource.read((context) => Effect.sync(() => readRestartHoldSetting(context, { access }))),
    set: ({ humanId, held, expectedVersion, grant }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        ...(grant === undefined ? {} : { grant }),
        write: (context, { recordedAt, appendAudit }) =>
          setRestartHold(context, {
            access,
            held,
            expectedVersion,
            humanId,
            recordedAt,
            appendAudit,
          }),
      }),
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
      readonly grant?: OperationGrantEvidence;
    }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        ...(grant === undefined ? {} : { grant }),
        write: (context, { recordedAt, appendAudit }) =>
          setCardApprovalCap(context, { access, ...input, recordedAt, appendAudit }),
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
      readonly grant?: OperationGrantEvidence;
    }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        ...(grant === undefined ? {} : { grant }),
        write: (context, { recordedAt, appendAudit, now }) =>
          setAgentCardApprovals(context, {
            access,
            ...input,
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
    configureSelfStop: ({
      grant,
      ...input
    }: {
      readonly humanId: HumanId;
      readonly principalKind: EmergencySelfScope['principalKind'];
      readonly principalId: string;
      readonly enabled: boolean;
      readonly expectedVersion: number;
      readonly grant?: OperationGrantEvidence;
    }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        ...(grant === undefined ? {} : { grant }),
        write: (context, { recordedAt, appendAudit }) =>
          configureSelfStop(context, { access, ...input, recordedAt, appendAudit }),
      }),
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
      readonly grant?: OperationGrantEvidence;
    }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        ...(grant === undefined ? {} : { grant }),
        write: (context, { recordedAt, appendAudit }) =>
          setApprovalSetting(context, { access, ...input, recordedAt, appendAudit }),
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
      readonly grant?: OperationGrantEvidence;
    }) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        ...(input.grant === undefined ? {} : { grant: input.grant }),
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
