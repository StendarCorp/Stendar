import {
  countsItsRecoveryCodes,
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
  digestsItsTerms,
  offersTermsAs,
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
import { noSubject, signed } from './reasons.js';

export const identityOperations = {
  readSelf: clientOperation(identitySelfReadContract, {
    self: { asked: {}, itself: countsItsRecoveryCodes },
  }),
  listPrincipals: clientOperation(identityPrincipalsListContract, {
    principals: noSubject,
  }),
  listCredentials: clientOperation(identityCredentialsListContract, {
    credentials: {
      asked: {
        only: (only, { credentials }) =>
          only === undefined ||
          (only.kind === 'credential-ids' &&
            credentials.every(({ id }) => only.credentialIds.includes(id))),
      },
      itself: 'states-no-fact-twice',
    },
    'credentials-under-name': {
      asked: {
        only: (only, { credentials }) =>
          only?.kind === 'agent-name' &&
          credentials.every(
            ({ osAccount }) =>
              osAccount?.uid === only.osAccount?.uid && osAccount?.name === only.osAccount?.name,
          ),
      },
      itself: 'states-no-fact-twice',
    },
  }),
  revokeCredential: clientOperation(identityCredentialRevokeContract, {
    revoked: {
      asked: { credentialId: (credentialId, output) => output.credentialId === credentialId },
      itself: 'states-no-fact-twice',
    },
    rejected: 'names-no-subject',
  }),
  replaceRecoveryCodes: clientOperation(identityRecoveryCodesReplaceContract, {
    'recovery-codes-replaced': {
      asked: { ...signed, expectedVersion: 'guards-the-change' },
      itself: 'states-no-fact-twice',
    },
    authentication_required: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
  invalidateRecoveryCodes: clientOperation(identityRecoveryCodesInvalidateContract, {
    invalidated: {
      asked: {
        ...signed,
        setId: (setId, output) => output.setId === setId,
        version: (version, output) => output.version === version,
      },
      itself: 'states-no-fact-twice',
    },
    authentication_required: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
  readSessionLifetime: clientOperation(identitySessionLifetimeReadContract, {
    lifetime: noSubject,
    rejected: noSubject,
  }),
  changeSessionLifetime: clientOperation(identitySessionLifetimeChangeContract, {
    changed: {
      asked: {
        ...signed,
        lifetimeMinutes: (lifetimeMinutes, { minutes }) => minutes === lifetimeMinutes,
        expectedVersion: 'guards-the-change',
      },
      itself: 'states-no-fact-twice',
    },
    authentication_required: 'names-no-subject',
    rejected: 'names-no-subject',
  }),
} as const;

const sameAssociation = (
  associationId: string,
  { association }: { readonly association: { readonly associationId: string } },
): boolean => association.associationId === associationId;

const aboutOffer = {
  asked: {
    offerId: (offerId: string, { offer }: { readonly offer: { readonly offerId: string } }) =>
      offer.offerId === offerId,
  },
};

export const ownerOperations = {
  createAssociation: clientOperation(ownerAssociationCreateContract, {
    created: {
      asked: {
        credentialId: (credentialId, { association }) => association.credentialId === credentialId,
        scopes: (scopes, { association }) => sameMembers(association.scopes ?? [], scopes),
        expiresAt: (expiresAt, { association }) => sameInstant(association.expiresAt, expiresAt),
      },
      itself: 'states-no-fact-twice',
    },
    rejected: 'names-no-subject',
  }),
  listAssociations: clientOperation(ownerAssociationsListContract, {
    listed: {
      asked: {
        associationId: (associationId, { associations }) =>
          associations.every(
            (association) =>
              associationId === undefined || association.associationId === associationId,
          ),
        cursor: 'selects-the-page',
      },
      itself: 'states-no-fact-twice',
    },
    rejected: 'names-no-subject',
  }),
  restrictAssociation: clientOperation(ownerAssociationRestrictContract, {
    restricted: {
      asked: {
        associationId: sameAssociation,
        scopes: (scopes, { association }) =>
          scopes === undefined || sameMembers(association.scopes ?? [], scopes),
        expiresAt: (expiresAt, { association }) =>
          expiresAt === undefined || sameInstant(association.expiresAt, expiresAt),
        expectedVersion: 'guards-the-change',
      },
      itself: 'states-no-fact-twice',
    },
    rejected: 'names-no-subject',
  }),
  revokeAssociation: clientOperation(ownerAssociationRevokeContract, {
    revoked: {
      asked: { associationId: sameAssociation, expectedVersion: 'guards-the-change' },
      itself: ({ association }) => association.state === 'revoked',
    },
    rejected: 'names-no-subject',
  }),
  previewOffer: clientOperation(ownerAssociationOfferPreviewContract, {
    previewed: {
      asked: {
        credentialId: (credentialId, { terms }) => terms.credentialId === credentialId,
        expiresAt: (expiresAt, { terms }) => sameInstant(terms.expiresAt, expiresAt),
      },
      itself: digestsItsTerms,
    },
    rejected: 'names-no-subject',
  }),
  createOffer: clientOperation(ownerAssociationOfferCreateContract, {
    offered: {
      asked: {
        credentialId: (credentialId, { offer }) => offer.terms.credentialId === credentialId,
        expiresAt: (expiresAt, { offer }) => sameInstant(offer.terms.expiresAt, expiresAt),
        termsDigest: (termsDigest, { offer }) => offer.termsDigest === termsDigest,
        confirmation: (confirmation, { offer }) => offer.confirmation === confirmation,
      },
      itself: offersTermsAs('pending'),
    },
    rejected: 'names-no-subject',
  }),
  readOffer: clientOperation(ownerAssociationOfferReadContract, {
    found: { ...aboutOffer, itself: ({ offer }) => digestsItsTerms(offer) },
    rejected: 'names-no-subject',
  }),
  listOffers: clientOperation(ownerAssociationOffersListContract, {
    listed: {
      asked: {
        credentialId: (credentialId, { offers }) =>
          offers.every(
            ({ terms }) => credentialId === undefined || terms.credentialId === credentialId,
          ),
      },
      itself: ({ offers }) => offers.every(digestsItsTerms),
    },
    rejected: 'names-no-subject',
  }),
  withdrawOffer: clientOperation(ownerAssociationOfferWithdrawContract, {
    withdrawn: { ...aboutOffer, itself: offersTermsAs('withdrawn') },
    rejected: 'names-no-subject',
  }),
  inspectOffer: clientOperation(ownerAssociationOfferInspectContract, {
    offered: { asked: {}, itself: offersTermsAs('pending') },
    none: noSubject,
    rejected: noSubject,
  }),
  acceptOffer: clientOperation(ownerAssociationOfferAcceptContract, {
    accepted: {
      asked: {
        offerId: (offerId, output) => output.offerId === offerId,
        termsDigest: 'not-repeated',
      },
      itself: 'states-no-fact-twice',
    },
    rejected: 'names-no-subject',
  }),
} as const;
