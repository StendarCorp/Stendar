import { ownerAssociationOfferPreviewContract } from '@stendar/control/identity/owner/operations';
import { clientOperation } from '../../../src/operation.js';

export const preview = clientOperation(ownerAssociationOfferPreviewContract, {
  previewed: {
    asked: { credentialId: (credentialId, { terms }) => terms.credentialId === credentialId },
  },
  rejected: 'names-no-subject',
});
