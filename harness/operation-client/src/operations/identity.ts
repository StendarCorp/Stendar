import {
  identityCredentialRevokeContract,
  identityCredentialsListContract,
  identityPrincipalsListContract,
  identityRecoveryCodesInvalidateContract,
  identityRecoveryCodesReplaceContract,
  identitySelfReadContract,
  identitySessionLifetimeChangeContract,
  identitySessionLifetimeReadContract,
} from '@stendar/control/identity/operations';
import {
  ownerAssociationCreateContract,
  ownerAssociationOfferAcceptContract,
  ownerAssociationOfferCreateContract,
  ownerAssociationOfferInspectContract,
  ownerAssociationOfferPreviewContract,
  ownerAssociationOfferReadContract,
  ownerAssociationOffersListContract,
  ownerAssociationOfferWithdrawContract,
  ownerAssociationRestrictContract,
  ownerAssociationRevokeContract,
  ownerAssociationsListContract,
} from '@stendar/control/identity/owner/operations';
import { clientOperation } from '../operation.js';
import { sameInstant, sameMembers } from './comparisons.js';

export const identityOperations = {
  readSelf: clientOperation(identitySelfReadContract, { self: 'asks-about-no-subject' }),
  listPrincipals: clientOperation(identityPrincipalsListContract, {
    principals: 'asks-about-no-subject',
  }),
  listCredentials: clientOperation(identityCredentialsListContract, {
    credentials: ({ only }, { credentials }) =>
      only === undefined ||
      (only.kind === 'credential-ids' &&
        credentials.every(({ id }) => only.credentialIds.includes(id))),
    'credentials-under-name': ({ only }, { credentials }) =>
      only?.kind === 'agent-name' &&
      credentials.every(
        ({ osAccount }) =>
          osAccount?.uid === only.osAccount?.uid && osAccount?.name === only.osAccount?.name,
      ),
  }),
  revokeCredential: clientOperation(identityCredentialRevokeContract, {
    revoked: (asked, { credentialId }) => credentialId === asked.credentialId,
    rejected: 'names-no-subject',
  }),
  replaceRecoveryCodes: clientOperation(identityRecoveryCodesReplaceContract, {
    'recovery-codes-replaced': 'asks-about-no-subject',
    authentication_required: 'asks-about-no-subject',
    rejected: 'asks-about-no-subject',
  }),
  invalidateRecoveryCodes: clientOperation(identityRecoveryCodesInvalidateContract, {
    invalidated: (asked, { setId }) => setId === asked.setId,
    authentication_required: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
  readSessionLifetime: clientOperation(identitySessionLifetimeReadContract, {
    lifetime: 'asks-about-no-subject',
    rejected: 'asks-about-no-subject',
  }),
  changeSessionLifetime: clientOperation(identitySessionLifetimeChangeContract, {
    changed: ({ lifetimeMinutes }, { minutes }) => minutes === lifetimeMinutes,
    authentication_required: 'asks-about-no-subject',
    rejected: 'asks-about-no-subject',
  }),
} as const;

const aboutAssociation = (
  asked: { readonly associationId: string },
  { association }: { readonly association: { readonly associationId: string } },
): boolean => association.associationId === asked.associationId;

const aboutOffer = (
  asked: { readonly offerId: string },
  { offer }: { readonly offer: { readonly offerId: string } },
): boolean => offer.offerId === asked.offerId;

export const ownerOperations = {
  createAssociation: clientOperation(ownerAssociationCreateContract, {
    created: (asked, { association }) =>
      association.credentialId === asked.credentialId &&
      sameMembers(association.scopes ?? [], asked.scopes) &&
      sameInstant(association.expiresAt, asked.expiresAt),
    rejected: 'names-no-subject',
  }),
  listAssociations: clientOperation(ownerAssociationsListContract, {
    listed: (asked, { associations }) =>
      associations.every(
        ({ associationId }) =>
          asked.associationId === undefined || associationId === asked.associationId,
      ),
    rejected: 'names-no-subject',
  }),
  restrictAssociation: clientOperation(ownerAssociationRestrictContract, {
    restricted: (asked, output) =>
      aboutAssociation(asked, output) &&
      (asked.scopes === undefined || sameMembers(output.association.scopes ?? [], asked.scopes)) &&
      (asked.expiresAt === undefined || sameInstant(output.association.expiresAt, asked.expiresAt)),
    rejected: 'names-no-subject',
  }),
  revokeAssociation: clientOperation(ownerAssociationRevokeContract, {
    revoked: aboutAssociation,
    rejected: 'names-no-subject',
  }),
  previewOffer: clientOperation(ownerAssociationOfferPreviewContract, {
    previewed: (asked, { terms }) =>
      terms.credentialId === asked.credentialId && sameInstant(terms.expiresAt, asked.expiresAt),
    rejected: 'names-no-subject',
  }),
  createOffer: clientOperation(ownerAssociationOfferCreateContract, {
    offered: (asked, { offer }) =>
      offer.terms.credentialId === asked.credentialId &&
      offer.termsDigest === asked.termsDigest &&
      sameInstant(offer.terms.expiresAt, asked.expiresAt),
    rejected: 'names-no-subject',
  }),
  readOffer: clientOperation(ownerAssociationOfferReadContract, {
    found: aboutOffer,
    rejected: 'names-no-subject',
  }),
  listOffers: clientOperation(ownerAssociationOffersListContract, {
    listed: (asked, { offers }) =>
      offers.every(
        ({ terms }) =>
          asked.credentialId === undefined || terms.credentialId === asked.credentialId,
      ),
    rejected: 'names-no-subject',
  }),
  withdrawOffer: clientOperation(ownerAssociationOfferWithdrawContract, {
    withdrawn: aboutOffer,
    rejected: 'names-no-subject',
  }),
  inspectOffer: clientOperation(ownerAssociationOfferInspectContract, {
    offered: 'asks-about-no-subject',
    none: 'asks-about-no-subject',
    rejected: 'asks-about-no-subject',
  }),
  acceptOffer: clientOperation(ownerAssociationOfferAcceptContract, {
    accepted: (asked, { offerId }) => offerId === asked.offerId,
    rejected: 'names-no-subject',
  }),
} as const;
