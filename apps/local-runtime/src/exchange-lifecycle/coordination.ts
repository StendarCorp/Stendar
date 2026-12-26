import type { EffectExecutionPort, ExecutionPortCatalog } from '@stendar/control/actions';
import type { LiveControlFactsReader } from '@stendar/control/authority/capability-controls';
import { makeActionWorker } from '@stendar/control/coordination/action-worker';
import {
  makeCancellation,
  makeCancellationAttempt,
} from '@stendar/control/coordination/cancellation';
import { makeCommitment } from '@stendar/control/coordination/commitment';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { makeExecutionStart } from '@stendar/control/coordination/execution-start';
import { makeExpiry } from '@stendar/control/coordination/expiry';
import {
  makeInFlightPortCalls,
  makeOutcomeRecording,
} from '@stendar/control/coordination/outcome-recording';
import {
  makeFinancialAuthorityPrograms,
  makeRestartHoldPrograms,
} from '@stendar/control/coordination/owner-programs';
import { makePairedPhoneDecisionPrograms } from '@stendar/control/coordination/paired-phone-decision';
import { makePlanStorage } from '@stendar/control/coordination/plan-storage';
import {
  makeProposalAcceptance,
  type ProposalAcceptanceDependencies,
} from '@stendar/control/coordination/proposal-acceptance';
import {
  makeProposalDecision,
  makeProposalRoutingRetry,
  type ProposalDecisionDependencies,
} from '@stendar/control/coordination/proposal-decision';
import { makeReconciliation } from '@stendar/control/coordination/reconciliation';
import {
  makeRestartClassification,
  makeStartupObservation,
} from '@stendar/control/coordination/restart-classification';
import type { Context, Scope } from 'effect';

export const EXCHANGE_LIFECYCLE_OWNED_FIBERS = ['action-worker', 'reconciliation-loop'] as const;

export type ExchangeLifecycleCoordinationDependencies = ProposalAcceptanceDependencies &
  ProposalDecisionDependencies & {
    readonly ports: readonly EffectExecutionPort[];
    readonly portCatalog: ExecutionPortCatalog;
    readonly cancelling: Context.Context<Scope.Scope>;
    readonly liveControls: { readonly factsFor: LiveControlFactsReader };
  };

export const makeExchangeLifecycleCoordination = (
  dependencies: ExchangeLifecycleCoordinationDependencies,
) => {
  const financial = {
    resource: dependencies.resource,
    access: dependencies.access,
    clock: dependencies.clock,
  };
  const { liveControls } = dependencies;
  const stop = makeEmergencyStop({ ...financial, cancelling: dependencies.cancelling });
  const routing = {
    ...financial,
    materialBuilders: dependencies.materialBuilders,
    runtimeInstanceId: dependencies.runtimeInstanceId,
    liveControls,
  };
  const decision = makeProposalDecision({ ...financial, sessions: dependencies.sessions });
  const cancellation = makeCancellation(financial);
  const { ports } = dependencies;
  const catalog = { portCatalog: dependencies.portCatalog };
  const inFlight = makeInFlightPortCalls();
  const executionStart = makeExecutionStart(routing);
  const commitment = makeCommitment({ ...financial, liveControls });
  const { commitOutcome } = makeOutcomeRecording({ ...financial, ports, ...catalog });
  const cancellationAttempt = makeCancellationAttempt({
    ...financial,
    ports,
    ...catalog,
    inFlight,
    commitOutcome,
    providerRequests: true,
  });
  const actionWorker = makeActionWorker({
    ...financial,
    ports,
    ...catalog,
    inFlight,
    executionStart,
    commitment,
    commitOutcome,
    cancellationAttempt,
  });
  const reconciliation = makeReconciliation({
    ...financial,
    ports,
    ...catalog,
    inFlight,
    commitOutcome,
    providerRequests: true,
  });
  return {
    storePlan: makePlanStorage(financial),
    acceptProposal: makeProposalAcceptance(routing).acceptProposal,
    beginProposalDecision: decision.beginProposalDecision,
    decideProposal: decision.decideProposal,
    retryProposalRouting: makeProposalRoutingRetry(routing).retryProposalRouting,
    requestCancellation: cancellation.requestCancellation,
    withdrawProposal: cancellation.withdrawProposal,
    emergencyStop: stop.emergencyStop,
    endStoppedWork: stop.endStoppedWork,
    pairedPhoneDecisions: makePairedPhoneDecisionPrograms({ ...financial, stop }),
    restartHold: makeRestartHoldPrograms(financial),
    financialAuthority: makeFinancialAuthorityPrograms(financial),
    startExecution: executionStart.startExecution,
    releaseExecutionStart: executionStart.releaseExecutionStart,
    commitAttempt: commitment.commitAttempt,
    abandonBeforeAttempt: commitment.abandonBeforeAttempt,
    commitOutcome,
    runCancellationAttempt: cancellationAttempt.runCancellationAttempt,
    runActionWorker: actionWorker.runActionWorker,
    reconcileOnce: reconciliation.reconcileOnce,
    runReconciliationLoop: reconciliation.runReconciliationLoop,
    expireOnce: makeExpiry(financial).expireOnce,
    classifyAtStartup: makeRestartClassification(financial).classifyAtStartup,
    observeBindingsAtStartup: makeStartupObservation({ ...financial, ports })
      .observeBindingsAtStartup,
  };
};

export type ExchangeLifecycleCoordination = ReturnType<typeof makeExchangeLifecycleCoordination>;
