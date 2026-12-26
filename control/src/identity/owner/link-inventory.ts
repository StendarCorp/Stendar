import type { OperationContract } from '../../contracts/operation-contract.js';
import type {
  OwnerDecisionOperation,
  OwnerViewOperation,
} from './credential-association-programs.js';

export interface LinkInventory {
  readonly ownerViewOperations: readonly OwnerViewOperation[];
  readonly ownerReadOperations: readonly OwnerViewOperation[];
  readonly ownerDecisionOperations: readonly OwnerDecisionOperation[];
}

export const EMPTY_LINK_INVENTORY: LinkInventory = {
  ownerViewOperations: [],
  ownerReadOperations: [],
  ownerDecisionOperations: [],
};

export const linkInventoryOf = (
  definitions: readonly { readonly contract: OperationContract }[],
): LinkInventory => ({
  ownerViewOperations: definitions.flatMap(({ contract }) =>
    contract.access.ownerView === 'workspace'
      ? [{ operationId: contract.operationId, requiredScopes: contract.access.requiredScopes }]
      : [],
  ),
  ownerReadOperations: definitions.flatMap(({ contract }) =>
    contract.access.linkedAgentRead === 'unrestricted'
      ? [{ operationId: contract.operationId, requiredScopes: contract.access.requiredScopes }]
      : [],
  ),
  ownerDecisionOperations: definitions.flatMap(({ contract }) => {
    const through = contract.access.ownerDecisionThrough;
    return through === undefined
      ? []
      : [
          {
            operationId: contract.operationId,
            requiredScopes: contract.access.requiredScopes,
            ownerConfirms: through.ownerConfirms,
          },
        ];
  }),
});
