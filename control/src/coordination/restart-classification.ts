import { Effect } from 'effect';
import {
  grantReadOnlyAccess,
  listNonTerminalActions,
  readActionRow,
  readActiveClaim,
  readRestartHold,
  releaseClaim,
  transitionAction,
  type ActionRow,
} from '../actions/assembly.js';
import { ActionsStoredFactError, type EffectExecutionPort } from '../actions/index.js';
import { publishObservations } from '../books/assembly.js';
import {
  BooksPublicationInputError,
  type ObservationBatch,
  type ObservationPublication,
} from '../books/index.js';
import type { ExecutionPosture } from '../contracts/index.js';
import { DEFAULT_WORKSPACE_ID } from '../identity/index.js';
import {
  attemptRead,
  attemptWrite,
  damaged,
  readableAmong,
  type StorageTransactionError,
  type TransactionContext,
} from '../resources/index.js';
import { asStorageError, type AppendAudit } from './execution-start.js';
import {
  FINANCIAL_AUDIT_EVENTS,
  financialAuditAppender,
  financialAuditRecord,
  financialNow,
  type FinancialCoordinationAccess,
  type FinancialCoordinationDependencies,
} from './financial-support.js';
import { ACTION_PORT_CALL_TIMEOUT_MILLISECONDS } from './outcome-recording.js';

export interface RestartClassificationInput {
  readonly executionGeneration: number;
}

export interface RestartClassificationResult {
  readonly reconciliationRequired: number;
  readonly resumable: number;
  readonly awaitingApproval: number;
  readonly alreadyReconciling: number;
  readonly releasedClaims: number;
  readonly restartHold: boolean;
}

export interface RestartClassification {
  readonly classifyAtStartup: (
    input: RestartClassificationInput,
  ) => Effect.Effect<RestartClassificationResult, StorageTransactionError>;
}

const KERNEL_ACTOR = 'kernel';

type ClassificationCounts = {
  -readonly [Key in Exclude<keyof RestartClassificationResult, 'restartHold'>]: number;
};

interface ClassificationStep {
  readonly access: FinancialCoordinationAccess;
  readonly appendAudit: AppendAudit;
  readonly executionGeneration: number;
  readonly recordedAt: string;
}

const classifyAction = (
  context: TransactionContext,
  input: ClassificationStep,
  action: ActionRow,
): readonly (keyof ClassificationCounts)[] => {
  const { access, recordedAt } = input;
  const actionId = action.record.id;
  if (readActionRow(context, access, actionId) === null) {
    throw damaged(context, 'action', new ActionsStoredFactError({ fact: 'action', id: actionId }));
  }
  const claim = readActiveClaim(context, { access, actionId });
  const isOutdated = claim !== null && claim.executionGeneration < input.executionGeneration;
  if (isOutdated) releaseClaim(context, { access, claim, recordedAt });
  const released = isOutdated ? (['releasedClaims'] as const) : [];
  switch (action.record.state) {
    case 'executing':
      transitionAction(context, {
        access,
        actionId,
        expectedVersion: action.record.version,
        next: { state: 'reconciliation_required', terminalCause: null, pendingReason: null },
        recordedAt,
      });
      input.appendAudit(
        context,
        financialAuditRecord({
          scope: action.workspaceId,
          eventType: FINANCIAL_AUDIT_EVENTS.restartReconciliationRequired,
          actorId: KERNEL_ACTOR,
          evidence: { actionId, executionGeneration: input.executionGeneration },
          executionPosture: action.executionPosture,
          recordedAt,
        }),
      );
      return [...released, 'reconciliationRequired'];
    case 'scheduled':
      return [...released, 'resumable'];
    case 'awaiting_approval':
      return [...released, 'awaitingApproval'];
    case 'reconciliation_required':
      return [...released, 'alreadyReconciling'];
    case 'cancelled':
    case 'denied':
    case 'failed':
    case 'partially_succeeded':
    case 'plan_stale':
    case 'succeeded':
    default:
      throw damaged(
        context,
        'action',
        new ActionsStoredFactError({ fact: 'action', id: actionId }),
      );
  }
};

const classifyOnContext = (
  context: TransactionContext,
  input: ClassificationStep,
): RestartClassificationResult => {
  const { access, recordedAt } = input;
  const actions = readableAmong(listNonTerminalActions(context, { access }));
  const counts: ClassificationCounts = {
    reconciliationRequired: 0,
    resumable: 0,
    awaitingApproval: 0,
    alreadyReconciling: 0,
    releasedClaims: 0,
  };
  for (const action of actions) {
    const classified = attemptWrite(
      context,
      (sql) => access.execute(context, sql),
      () => classifyAction(context, input, action),
      { actionId: action.record.id },
    );
    if (classified.kind === 'read') for (const count of classified.fact) counts[count] += 1;
  }
  const hold = attemptRead(() => readRestartHold(context, { access }));
  const result = { ...counts, restartHold: hold.kind === 'unreadable' || hold.fact.held };
  const oldest = actions[0];
  if (oldest !== undefined) {
    input.appendAudit(
      context,
      financialAuditRecord({
        scope: DEFAULT_WORKSPACE_ID,
        eventType: FINANCIAL_AUDIT_EVENTS.restartClassified,
        actorId: KERNEL_ACTOR,
        evidence: { ...result, executionGeneration: input.executionGeneration },
        executionPosture: oldest.executionPosture,
        recordedAt,
      }),
    );
  }
  return result;
};

export const makeRestartClassification = (
  dependencies: FinancialCoordinationDependencies,
): RestartClassification => {
  const { resource, access, clock } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  return {
    classifyAtStartup: (input) =>
      resource.write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.try({
            try: () =>
              classifyOnContext(context, {
                access,
                appendAudit,
                executionGeneration: input.executionGeneration,
                recordedAt: now.recordedAt,
              }),
            catch: asStorageError,
          });
        }),
      ),
  };
};

export interface StartupObservationDependencies extends FinancialCoordinationDependencies {
  readonly ports: readonly EffectExecutionPort[];
}

export type StartupObservationResult =
  | { readonly bindingId: string; readonly kind: 'unavailable' }
  | {
      readonly bindingId: string;
      readonly kind: 'published';
      readonly recorded: number;
      readonly duplicate: number;
      readonly stale: number;
      readonly contradictions: number;
    };

export interface StartupObservation {
  readonly observeBindingsAtStartup: () => Effect.Effect<
    readonly StartupObservationResult[],
    StorageTransactionError
  >;
}

type PublishedObservation = Extract<StartupObservationResult, { readonly kind: 'published' }>;

type ObservationOutcomeKind = ObservationPublication['accounts'][number]['kind'];

const countOf = (
  outcomes: readonly { readonly kind: ObservationOutcomeKind }[],
  kind: ObservationOutcomeKind,
): number => outcomes.filter((outcome) => outcome.kind === kind).length;

const publishedCounts = (
  bindingId: string,
  publication: ObservationPublication,
): PublishedObservation => {
  const measured = [...publication.cash, ...publication.holdings];
  const identities = [...publication.accounts, ...publication.instruments];
  return {
    bindingId,
    kind: 'published',
    recorded: countOf(measured, 'recorded'),
    duplicate: countOf(measured, 'duplicate'),
    stale: countOf(measured, 'stale'),
    contradictions: countOf([...identities, ...measured], 'contradiction'),
  };
};

const unavailableObservation = (bindingId: string): StartupObservationResult => ({
  bindingId,
  kind: 'unavailable',
});

const batchPosture = (batch: ObservationBatch): ExecutionPosture | undefined =>
  [...batch.accounts, ...batch.instruments, ...batch.cash, ...batch.holdings][0]?.executionPosture;

const boundedObservation = (call: Effect.Effect<ObservationBatch | null>) =>
  call.pipe(
    Effect.catchDefect(() => Effect.succeed(null)),
    Effect.timeoutOrElse({
      duration: ACTION_PORT_CALL_TIMEOUT_MILLISECONDS,
      orElse: () => Effect.succeed(null),
    }),
  );

export const makeStartupObservation = (
  dependencies: StartupObservationDependencies,
): StartupObservation => {
  const { resource, access, clock, ports } = dependencies;
  const appendAudit = financialAuditAppender({ resource, access });
  const publish = (bindingId: string, batch: ObservationBatch) =>
    resource
      .write((context) =>
        Effect.gen(function* () {
          const now = yield* financialNow(context, { clock, access });
          return yield* Effect.try({
            try: (): StartupObservationResult => {
              const result = publishedCounts(
                bindingId,
                publishObservations(context, { access, batch, recordedAt: now.recordedAt }),
              );
              const posture = batchPosture(batch);
              if (posture !== undefined) {
                appendAudit(
                  context,
                  financialAuditRecord({
                    scope: DEFAULT_WORKSPACE_ID,
                    eventType: FINANCIAL_AUDIT_EVENTS.startupObservationPublished,
                    actorId: KERNEL_ACTOR,
                    evidence: { ...result },
                    executionPosture: posture,
                    recordedAt: now.recordedAt,
                  }),
                );
              }
              return result;
            },
            catch: (cause) =>
              cause instanceof BooksPublicationInputError && cause.reason !== 'invalid_recorded_at'
                ? cause
                : asStorageError(cause),
          });
        }),
      )
      .pipe(
        Effect.catchTag('BooksPublicationInputError', () =>
          Effect.succeed(unavailableObservation(bindingId)),
        ),
      );
  const observeBinding = (port: EffectExecutionPort) =>
    Effect.gen(function* () {
      const batch = yield* boundedObservation(
        Effect.suspend(() => port.observe(grantReadOnlyAccess(port.bindingId))),
      );
      if (batch === null) return unavailableObservation(port.bindingId);
      return yield* publish(port.bindingId, batch);
    });
  return {
    observeBindingsAtStartup: () => Effect.forEach(ports, observeBinding),
  };
};
