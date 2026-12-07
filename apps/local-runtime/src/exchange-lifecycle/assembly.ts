import { Data, Effect, Semaphore } from 'effect';
import type { Scope } from 'effect/Scope';
import type { ExecutionPortCatalog, ExecutionPortResolution } from '@stendar/control/actions';
import { ACTIONS_PERSISTENCE_DEFINITIONS } from '@stendar/control/actions/assembly';
import type { AuditRecordInput } from '@stendar/control/audit';
import {
  APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/approval-settings/assembly';
import {
  CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
  applyAcceptedCapabilityControls,
  completeCapabilityControlsChange,
  readCapabilityControlsDecisionBaseline,
} from '@stendar/control/authority/capability-controls/assembly';
import {
  CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  type ControlChangeActiveGrantReaders,
  type ControlChangeProposalCompleters,
} from '@stendar/control/authority/control-changes/assembly';
import type {
  ControlChangeAcceptanceAppliers,
  ControlChangeDecisionBaselines,
} from '@stendar/control/authority/decisions/assembly';
import {
  EMERGENCY_PERSISTENCE_DEFINITIONS,
  activeEmergencyGrantsWithTerms,
  applyAcceptedEmergencyAuthority,
} from '@stendar/control/authority/emergency/assembly';
import {
  POLICY_PERSISTENCE_DEFINITIONS,
  applyAcceptedPolicyChange,
} from '@stendar/control/authority/policy/assembly';
import {
  PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
  PROPOSAL_CARD_DECISION_PERSISTENCE_DEFINITIONS,
  PROPOSAL_DECISION_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/proposals/assembly';
import { RESERVATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/reservations/assembly';
import {
  STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS,
  activeStandingAuthorizationsWithDocument,
  applyAcceptedStandingAuthorization,
} from '@stendar/control/authority/standing-authorizations/assembly';
import {
  VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
  applyAcceptedValuationSettings,
} from '@stendar/control/authority/valuation-settings/assembly';
import { BOOKS_PERSISTENCE_DEFINITIONS } from '@stendar/control/books/assembly';
import type { ExecutionPosture } from '@stendar/control/contracts';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditRecord,
} from '@stendar/control/coordination/financial-support';
import { DEFAULT_WORKSPACE_ID } from '@stendar/control/identity';
import { activeCredentialsWithTerms } from '@stendar/control/identity/credentials/assembly';
import type { LifecycleCapabilityActivation, LineagePosture } from '@stendar/control/lifecycle';
import { LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS } from '@stendar/control/lifecycle/assembly';
import {
  annotateLog,
  logErrorTag,
  type LogErrorTag,
  type TransactionContext,
} from '@stendar/control/resources';
import { ConnectionIdSchema, type ConnectionRecord } from '@stendar/connections';
import type { ConnectionBindingSource } from '@stendar/connections/assembly';
import type { ExchangeExecutionBinding } from '@stendar/feature-exchange';
import {
  makeCoinbaseExchangeBinding,
  type CoinbaseBindingClient,
  type ExchangeOperationsDependencies,
} from '@stendar/feature-exchange/assembly';
import { COINBASE_CONNECTOR_ID } from '@stendar/provider-coinbase';
import { makeExecutionPortCatalog, type ResolvableConnection } from './binding-resolver.js';

export interface AcquiredExecutionBinding {
  readonly binding: ExchangeExecutionBinding;
  readonly close: () => Effect.Effect<void>;
}

export interface ExecutionBindingAssembly {
  readonly effectType: 'exchange';
  readonly bindingId: string;
  readonly executionPosture: ExecutionPosture;
  readonly configurationDigest: string | null;
  readonly acquire: (input: {
    readonly stateDirectory: string;
  }) => Effect.Effect<AcquiredExecutionBinding, unknown>;
}

export interface ExchangeLifecycleInput {
  readonly lineagePosture: LineagePosture;
  readonly executionBindings: readonly ExecutionBindingAssembly[];
}

export const EXCHANGE_LIFECYCLE_PERSISTENCE_DEFINITIONS = [
  ...LINEAGE_POSTURE_PERSISTENCE_DEFINITIONS,
  ...CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS,
  ...POLICY_PERSISTENCE_DEFINITIONS,
  ...STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS,
  ...RESERVATION_PERSISTENCE_DEFINITIONS,
  ...EMERGENCY_PERSISTENCE_DEFINITIONS,
  ...APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS,
  ...PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
  ...PROPOSAL_DECISION_PERSISTENCE_DEFINITIONS,
  ...ACTIONS_PERSISTENCE_DEFINITIONS,
  ...BOOKS_PERSISTENCE_DEFINITIONS,
];

export const COINBASE_EXCHANGE_PERSISTENCE_DEFINITIONS = [
  ...CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
  ...VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
];

export const CARD_APPROVAL_PERSISTENCE_DEFINITIONS = [
  ...CARD_APPROVAL_CAP_PERSISTENCE_DEFINITIONS,
  ...PROPOSAL_CARD_DECISION_PERSISTENCE_DEFINITIONS,
];

export const m3AcceptanceAppliers = (
  appendAudit: (context: TransactionContext, record: AuditRecordInput) => void,
): ControlChangeAcceptanceAppliers => ({
  create_standing_authorization: (context, input) => {
    applyAcceptedStandingAuthorization(context, { ...input, appendAudit });
  },
  change_policy: (context, input) => {
    applyAcceptedPolicyChange(context, { ...input, appendAudit });
  },
  grant_emergency_authority: (context, input) => {
    applyAcceptedEmergencyAuthority(context, { ...input, appendAudit });
  },
});

export const m5AcceptanceAppliers = (
  appendAudit: (context: TransactionContext, record: AuditRecordInput) => void,
): ControlChangeAcceptanceAppliers => ({
  ...m3AcceptanceAppliers(appendAudit),
  change_valuation_settings: applyAcceptedValuationSettings,
  change_capability_controls: applyAcceptedCapabilityControls,
});

export const controlChangeActiveGrantReaders: ControlChangeActiveGrantReaders = {
  create_standing_authorization: (context, { access, terms, now, limit }) =>
    activeStandingAuthorizationsWithDocument(context, {
      access,
      document: terms.document,
      now,
      limit,
    }),
  grant_emergency_authority: (context, { access, terms, limit }) =>
    activeEmergencyGrantsWithTerms(context, {
      access,
      holderHumanId: terms.holderHumanId,
      capability: terms.capability,
      scope: terms.scope,
      limit,
    }),
  issue_credential: (context, { access, terms, now, limit }) =>
    activeCredentialsWithTerms(context, {
      access,
      principalKind: terms.principalKind,
      displayName: terms.displayName,
      scopes: terms.scopes,
      osAccount: terms.osAccount,
      now,
      limit,
    }),
};

export const m5DecisionBaselines: ControlChangeDecisionBaselines = {
  change_capability_controls: readCapabilityControlsDecisionBaseline,
};

export const m5ProposalCompleters: ControlChangeProposalCompleters = {
  change_capability_controls: completeCapabilityControlsChange,
};

export type ExecutionBindingPostureRejection =
  | 'lineage-posture-mismatch'
  | 'duplicate-binding-id'
  | 'connection-binding-id'
  | 'acquired-binding-id-mismatch'
  | 'acquired-execution-posture-mismatch';

export class ExecutionBindingPostureRejected extends Data.TaggedError(
  'ExecutionBindingPostureRejected',
)<{
  readonly bindingId: string;
  readonly reason: ExecutionBindingPostureRejection;
}> {}

const admitsBindingPosture = (
  lineagePosture: LineagePosture,
  executionPosture: ExecutionPosture,
): boolean => {
  switch (lineagePosture) {
    case 'verification_fixture':
      return executionPosture === 'verification_fixture';
    case 'ordinary':
      return executionPosture !== 'verification_fixture';
    default: {
      const unexpected: never = lineagePosture;
      throw new TypeError(`unexpected lineage posture: ${String(unexpected)}`);
    }
  }
};

export const checkExecutionBindingPostures = (input: ExchangeLifecycleInput): void => {
  const seen = new Set<string>();
  for (const assembly of input.executionBindings) {
    if (!admitsBindingPosture(input.lineagePosture, assembly.executionPosture)) {
      throw new ExecutionBindingPostureRejected({
        bindingId: assembly.bindingId,
        reason: 'lineage-posture-mismatch',
      });
    }
    if (ConnectionIdSchema.safeParse(assembly.bindingId).success) {
      throw new ExecutionBindingPostureRejected({
        bindingId: assembly.bindingId,
        reason: 'connection-binding-id',
      });
    }
    if (seen.has(assembly.bindingId)) {
      throw new ExecutionBindingPostureRejected({
        bindingId: assembly.bindingId,
        reason: 'duplicate-binding-id',
      });
    }
    seen.add(assembly.bindingId);
  }
};

export const acquireExecutionBindings = (input: {
  readonly assemblies: readonly ExecutionBindingAssembly[];
  readonly stateDirectory: string;
}): Effect.Effect<ReadonlyMap<string, ExchangeExecutionBinding>, unknown, Scope> =>
  Effect.gen(function* () {
    const bindings = new Map<string, ExchangeExecutionBinding>();
    for (const assembly of input.assemblies) {
      const acquired = yield* Effect.acquireRelease(
        assembly.acquire({ stateDirectory: input.stateDirectory }),
        (resource) => resource.close(),
      );
      if (acquired.binding.bindingId !== assembly.bindingId) {
        return yield* Effect.fail(
          new ExecutionBindingPostureRejected({
            bindingId: assembly.bindingId,
            reason: 'acquired-binding-id-mismatch',
          }),
        );
      }
      if (acquired.binding.executionPosture !== assembly.executionPosture) {
        return yield* Effect.fail(
          new ExecutionBindingPostureRejected({
            bindingId: assembly.bindingId,
            reason: 'acquired-execution-posture-mismatch',
          }),
        );
      }
      bindings.set(assembly.bindingId, acquired.binding);
    }
    return bindings;
  });

export const executionBindingAssembledRecord = (input: {
  readonly binding: ExchangeExecutionBinding;
  readonly configurationDigest: string | null;
  readonly recordedAt: string;
}): AuditRecordInput =>
  financialAuditRecord({
    scope: DEFAULT_WORKSPACE_ID,
    eventType: FINANCIAL_AUDIT_EVENTS.executionBindingAssembled,
    actorId: 'kernel',
    evidence: {
      bindingId: input.binding.bindingId,
      revision: input.binding.revision,
      capabilityDigest: input.binding.capabilityDigest,
      configurationDigest: input.configurationDigest,
    },
    executionPosture: input.binding.executionPosture,
    recordedAt: input.recordedAt,
  });

export const coinbaseExchangeCapabilityActivation = (
  base: readonly LifecycleCapabilityActivation[],
): readonly LifecycleCapabilityActivation[] =>
  base.map(
    (activation): LifecycleCapabilityActivation =>
      activation.family === 'exchange-execution'
        ? { family: activation.family, status: 'active', restoringUnit: null }
        : activation,
  );

export interface ConnectionExecutionPortCatalog extends ExecutionPortCatalog {
  readonly exchangeBinding: (bindingId: string) => ExchangeExecutionBinding | null;
  readonly resolveBinding: ExchangeOperationsDependencies['resolveBinding'];
  readonly owningWorkspaceOf: (bindingId: string) => string | null;
}

const unavailableConnection: ExecutionPortResolution = {
  kind: 'unavailable',
  blocker: 'BINDING_UNAVAILABLE',
};

export const makeConnectionExecutionPortCatalog = (input: {
  readonly staticBindings: ReadonlyMap<string, ExchangeExecutionBinding>;
  readonly lineageRails: ReadonlyArray<ConnectionRecord['rail']>;
  readonly listConnectionRecords: ConnectionBindingSource['listConnectionRecords'];
  readonly clientFor: (connection: ConnectionRecord) => CoinbaseBindingClient;
  readonly nowMilliseconds: () => Effect.Effect<number>;
}): ConnectionExecutionPortCatalog => {
  const refreshPermit = Semaphore.makeUnsafe(1);
  let records: ReadonlyMap<string, ConnectionRecord> = new Map();
  let stale = false;
  const failedBuilds = new Map<string, { readonly version: number; readonly cause: unknown }>();
  const unloggedFailures: { readonly connectionId: string; readonly error: LogErrorTag }[] = [];
  let loggedUnreadable: ReadonlySet<string> = new Set();

  const buildBinding = (connection: ResolvableConnection): ExchangeExecutionBinding => {
    const failed = failedBuilds.get(connection.connectionId);
    if (failed?.version === connection.version) throw failed.cause;
    try {
      const record = records.get(connection.connectionId);
      if (record === undefined || record.connectorId !== COINBASE_CONNECTOR_ID) {
        throw new TypeError(`connection ${connection.connectionId} has no exchange binding`);
      }
      return makeCoinbaseExchangeBinding({
        connection: {
          connectionId: record.connectionId,
          connectorRevision: record.connectorRevision,
          rail: record.rail,
          portfolioUuid: record.accountBinding.providerAccountRef,
          settlementAsset: record.settlementAsset,
          canTrade: record.permissions.canTrade,
        },
        client: input.clientFor(record),
        nowMilliseconds: input.nowMilliseconds,
      });
    } catch (cause) {
      failedBuilds.set(connection.connectionId, { version: connection.version, cause });
      unloggedFailures.push({ connectionId: connection.connectionId, error: logErrorTag(cause) });
      throw cause;
    }
  };

  const catalog = makeExecutionPortCatalog({
    staticBindings: input.staticBindings,
    lineageRails: input.lineageRails,
    listConnections: () => Effect.sync(() => [...records.values()]),
    bindingFor: buildBinding,
  });

  const logBuildFailures = Effect.suspend(() =>
    Effect.forEach(
      unloggedFailures.splice(0),
      ({ connectionId, error }) =>
        Effect.logWarning(
          `execution binding for a connection was not built (${error}); the connection stays unavailable until its record changes`,
        ).pipe(annotateLog({ connectionId, error })),
      { discard: true },
    ),
  );

  const refreshOnce = Effect.gen(function* () {
    const listed = yield* input
      .listConnectionRecords()
      .pipe(Effect.catchTag('StorageTransactionError', () => Effect.succeed(null)));
    if (listed === null) {
      if (!stale) {
        yield* Effect.logWarning(
          'execution bindings were not refreshed; every connection binding is unavailable until the next refresh succeeds',
        );
      }
      stale = true;
      return;
    }
    records = new Map(listed.readable.map((record) => [record.connectionId, record]));
    for (const connectionId of failedBuilds.keys()) {
      if (!records.has(connectionId)) failedBuilds.delete(connectionId);
    }
    yield* catalog.refresh();
    stale = false;
    yield* logBuildFailures;
    yield* Effect.forEach(
      listed.unreadable.filter((connectionId) => !loggedUnreadable.has(connectionId)),
      (connectionId) =>
        Effect.logWarning(
          'a connection record could not be read; its execution binding is unavailable until the record can be read',
        ).pipe(annotateLog({ connectionId })),
      { discard: true },
    );
    loggedUnreadable = new Set(listed.unreadable);
  });

  const refresh = () => refreshPermit.withPermits(1)(refreshOnce);

  const exchangeBinding = (bindingId: string): ExchangeExecutionBinding | null =>
    stale && !input.staticBindings.has(bindingId) ? null : catalog.exchangeBinding(bindingId);

  return {
    refresh,
    owningWorkspaceOf: (bindingId) =>
      input.staticBindings.has(bindingId) ? null : (records.get(bindingId)?.workspaceId ?? null),
    portFor: (plan, stage) =>
      stale && !input.staticBindings.has(plan.effectFacts.bindingId)
        ? unavailableConnection
        : catalog.portFor(plan, stage),
    exchangeBinding,
    resolveBinding: ({ bindingId, workspaceId }) =>
      Effect.map(refresh(), () => {
        const binding = exchangeBinding(bindingId);
        if (binding === null || input.staticBindings.has(bindingId)) return binding;
        return records.get(bindingId)?.workspaceId === workspaceId ? binding : null;
      }),
  };
};
