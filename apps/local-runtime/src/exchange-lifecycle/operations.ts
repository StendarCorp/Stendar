import { Effect } from 'effect';
import { createActionsOwner, grantReadOnlyAccess } from '@stendar/control/actions/assembly';
import {
  actionsOperationScopeSources,
  makeActionsOperationComposition,
} from '@stendar/control/actions/operations';
import {
  financialAuthorityOperationScopeSources,
  makeFinancialAuthorityOperationComposition,
  proposalOperationScopeSources,
} from '@stendar/control/authority/financial-operations';
import {
  createProposalAssignmentReader,
  makeProposalDecisionMethodReader,
} from '@stendar/control/authority/proposals/assembly';
import {
  narrowCapabilityControls,
  readCapabilityControls,
  type CapabilityControlsPersistenceAccess,
} from '@stendar/control/authority/capability-controls/assembly';
import {
  createProviderAuthorityOperations,
  providerAuthorityOperationScopeSources,
} from '@stendar/control/authority/provider-operations';
import {
  disableValuationParity,
  makeValuationBasisReader,
  readValuationSettings,
  type ValuationSettingsPersistenceAccess,
} from '@stendar/control/authority/valuation-settings/assembly';
import { createBooksReader } from '@stendar/control/books/assembly';
import {
  booksOperationScopeSources,
  createBooksOperations,
} from '@stendar/control/books/operations';
import type { OperationRegistry } from '@stendar/control/contracts/assembly';
import type { FinancialCoordinationAccess } from '@stendar/control/coordination/financial-support';
import { makeSingleOwnerWrite } from '@stendar/control/coordination/owner-programs';
import type { ProductDatabaseResource, TrustedClockResource } from '@stendar/control/resources';
import {
  createExchangeOperations,
  type ExchangeOperationsDependencies,
  exchangeOperationScopeSources,
} from '@stendar/feature-exchange/assembly';
import type { ExchangeLifecycleCoordination } from './coordination.js';

export const EXCHANGE_LIFECYCLE_SCOPE_SOURCES = [
  ...exchangeOperationScopeSources,
  ...actionsOperationScopeSources,
  ...proposalOperationScopeSources,
  ...financialAuthorityOperationScopeSources,
  ...booksOperationScopeSources,
  ...providerAuthorityOperationScopeSources,
];

const resolvedDefinitions = (registry: OperationRegistry) =>
  registry.snapshot.operations.flatMap((operation) => {
    const resolved = registry.resolve(operation.operationId);
    return resolved === undefined ? [] : [resolved];
  });

export const composeExchangeLifecycleOperations = (input: {
  readonly coordination: ExchangeLifecycleCoordination;
  readonly resource: ProductDatabaseResource;
  readonly access: FinancialCoordinationAccess &
    CapabilityControlsPersistenceAccess &
    ValuationSettingsPersistenceAccess;
  readonly clock: TrustedClockResource;
  readonly resolveBinding: ExchangeOperationsDependencies['resolveBinding'];
}) => {
  const now = () => Effect.runSync(input.clock.wallClockNow());
  const owner = createActionsOwner({ resource: input.resource, access: input.access });
  const actions = makeActionsOperationComposition({
    owner,
    readDecisionMethod: makeProposalDecisionMethodReader({
      resource: input.resource,
      access: input.access,
    }),
    acceptProposal: input.coordination.acceptProposal,
    requestCancellation: input.coordination.requestCancellation,
    withdrawProposal: input.coordination.withdrawProposal,
    restartHold: input.coordination.restartHold,
    now,
  });
  const financialAuthority = makeFinancialAuthorityOperationComposition({
    proposal: {
      beginProposalDecision: input.coordination.beginProposalDecision,
      decideProposal: input.coordination.decideProposal,
      retryProposalRouting: input.coordination.retryProposalRouting,
      assignments: createProposalAssignmentReader({
        resource: input.resource,
        access: input.access,
        now,
      }),
    },
    financial: {
      emergencyStop: input.coordination.emergencyStop,
      ...input.coordination.financialAuthority,
      now,
    },
  });
  const { resource, access } = input;
  const runSingleOwnerWrite = makeSingleOwnerWrite({ resource, access, clock: input.clock });
  const providerAuthority = createProviderAuthorityOperations({
    readValuationSettings: () =>
      resource.read((context) => Effect.sync(() => readValuationSettings(context, { access }))),
    disableValuationParity: (request) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) =>
          disableValuationParity(context, {
            access,
            ...request,
            recordedAt: support.recordedAt,
            appendAudit: support.appendAudit,
          }),
      }),
    readCapabilityControls: (request) =>
      resource.read((context) =>
        Effect.sync(() => readCapabilityControls(context, { access, ...request })),
      ),
    narrowCapabilityControls: (request) =>
      runSingleOwnerWrite({
        requireTrustedTime: false,
        write: (context, support) =>
          narrowCapabilityControls(context, {
            access,
            ...request,
            recordedAt: support.recordedAt,
            appendAudit: support.appendAudit,
          }),
      }),
  });
  return {
    definitions: [
      ...createExchangeOperations({
        bindingSource: 'connections',
        resolveBinding: input.resolveBinding,
        valuation: makeValuationBasisReader({ resource: input.resource, access: input.access }),
        readControls: ({ bindingId, workspaceId }) =>
          Effect.orDie(
            input.resource.read((context) =>
              Effect.sync(() => {
                const [read] = readCapabilityControls(context, {
                  access: input.access,
                  bindingIds: [bindingId],
                  workspaceId,
                });
                return read?.kind === 'controls' ? read.document : null;
              }),
            ),
          ),
        readOnlyAccess: grantReadOnlyAccess,
        storePlan: input.coordination.storePlan,
      }),
      ...resolvedDefinitions(actions.registry),
      ...resolvedDefinitions(financialAuthority.registry),
      ...createBooksOperations({
        reads: createBooksReader({ resource: input.resource, access: input.access }),
        now,
      }),
      ...providerAuthority,
    ],
    countAwaitingReconciliation: owner.countAwaitingReconciliation,
    recover: actions.recover,
    wait: actions.wait,
  };
};
