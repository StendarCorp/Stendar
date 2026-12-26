import { z } from 'zod';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseCanonicalJson,
} from '../../contracts/canonical-json.js';
import type { AuditRecordInput } from '../../audit/index.js';
import type { NonHumanCredentialPrincipalContext } from '../../contracts/domain-envelopes.js';
import type { OperationGrantEvidence } from '../../contracts/operation-contract.js';
import type { TransactionContext } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import type { HumanId } from '../index.js';
import { confirmGrantInTransaction, readOwnership } from './assembly.js';
import {
  ASSOCIATION_OFFER_EVENTS,
  ASSOCIATION_OFFER_FACT_ID,
  ASSOCIATION_OFFER_LIFETIME_MILLISECONDS,
  acceptAssociationOffer,
  endAssociationOfferWithAudit,
  insertAssociationOffer,
  listPendingAssociationOffers,
  readAssociationOffer,
  readPendingAssociationOffer,
  type AssociationOffer,
  type AssociationOfferConfirmation,
  type AssociationOfferEnding,
  type AssociationOfferPosition,
  type AssociationOfferState,
} from './association-offers.js';
import {
  CREDENTIAL_ASSOCIATION_PRESENCE_MILLISECONDS,
  millisecondsOf,
  readAssociatedCredential,
  type AssociatedCredential,
  OWNER_CONFIRMS_CHOICES,
  type OwnerDecisionOperation,
  type OwnerViewOperation,
  type TrustedNow,
} from './credential-association-programs.js';
import {
  AGENT_CREDENTIAL_KIND,
  CREDENTIAL_ASSOCIATION_EVENTS,
  CREDENTIAL_ASSOCIATION_FACT_ID,
  auditId,
  insertCredentialAssociation,
  readCredentialAssociation,
  readLiveCredentialAssociation,
} from './credential-associations.js';
import { openAt } from './standing.js';

export const ASSOCIATION_OFFER_TERMS_REVISION = 3;

type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

const termsFields = {
  ownerId: z.string().min(1).max(256),
  ownerAuthorityEpoch: z.number().int().nonnegative(),
  credentialId: z.string().min(1).max(256),
  agentId: z.string().min(1).max(256),
  credentialScopes: z.array(z.string().min(1).max(64)).max(128),
  credentialExpiresAt: z.string().min(1).max(64),
  access: z.literal('unrestricted'),
  expiresAt: z.string().min(1).max(64).nullable(),
  ownerView: z.array(z.string().min(1).max(128)).max(128),
};

const OwnerDecisionTermSchema = z
  .object({
    operationId: z.string().min(1).max(128),
    ownerConfirms: z.enum(OWNER_CONFIRMS_CHOICES),
  })
  .strict();

export const UnrestrictedAssociationTermsSchema = z.discriminatedUnion('revision', [
  z.object({ revision: z.literal(1), ...termsFields }).strict(),
  z
    .object({
      revision: z.literal(2),
      ...termsFields,
      ownerDecisions: z.array(OwnerDecisionTermSchema).max(128),
    })
    .strict(),
  z
    .object({
      revision: z.literal(ASSOCIATION_OFFER_TERMS_REVISION),
      ...termsFields,
      ownerReads: z.array(z.string().min(1).max(128)).max(128),
      ownerDecisions: z.array(OwnerDecisionTermSchema).max(128),
    })
    .strict(),
]);

export type UnrestrictedAssociationTerms = z.infer<typeof UnrestrictedAssociationTermsSchema>;

export interface AssociationOfferView {
  readonly offerId: string;
  readonly terms: UnrestrictedAssociationTerms;
  readonly termsDigest: string;
  readonly confirmation: AssociationOfferConfirmation;
  readonly state: AssociationOfferState;
  readonly createdAt: string;
  readonly offerExpiresAt: string;
  readonly resolvedAt: string | null;
  readonly associationId: string | null;
}

export type AssociationOfferRefusal =
  | 'presence-not-fresh'
  | 'credential-unknown'
  | 'credential-not-an-agent'
  | 'credential-ended'
  | 'expiry-not-in-future'
  | 'already-associated'
  | 'offer-pending'
  | 'terms-changed';

const authorityEpochOf = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  ownerId: string,
): number => {
  const epoch = Number(
    access.queryRows(context, 'SELECT authority_epoch FROM stendar_identity_humans WHERE id = ?', [
      ownerId,
    ])[0]?.authority_epoch,
  );
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new TypeError('invalid authority epoch');
  return epoch;
};

const credentialEnded = (credential: AssociatedCredential, now: TrustedNow): boolean =>
  credential.revoked || !openAt(credential.expiresAt, now.milliseconds);

const compareOperationIds = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const termsOf = (input: {
  readonly ownerId: string;
  readonly ownerAuthorityEpoch: number;
  readonly credential: AssociatedCredential;
  readonly expiresAt: string | null;
  readonly ownerViewOperations: readonly OwnerViewOperation[];
  readonly ownerReadOperations: readonly OwnerViewOperation[];
  readonly ownerDecisionOperations: readonly OwnerDecisionOperation[];
}): UnrestrictedAssociationTerms => {
  const credentialScopes = [...new Set(input.credential.scopes)].sort();
  const reached = (operation: { readonly requiredScopes: readonly string[] }): boolean =>
    operation.requiredScopes.every((scope) => credentialScopes.includes(scope));
  return {
    revision: ASSOCIATION_OFFER_TERMS_REVISION,
    ownerId: input.ownerId,
    ownerAuthorityEpoch: input.ownerAuthorityEpoch,
    credentialId: input.credential.id,
    agentId: input.credential.principalId,
    credentialScopes,
    credentialExpiresAt: input.credential.expiresAt,
    access: 'unrestricted',
    expiresAt: input.expiresAt,
    ownerView: input.ownerViewOperations
      .filter(reached)
      .map((operation) => operation.operationId)
      .sort(),
    ownerReads: input.ownerReadOperations
      .filter(reached)
      .map((operation) => operation.operationId)
      .sort(),
    ownerDecisions: input.ownerDecisionOperations
      .filter(reached)
      .map(({ operationId, ownerConfirms }) => ({ operationId, ownerConfirms }))
      .sort((left, right) => compareOperationIds(left.operationId, right.operationId)),
  };
};

const normalizedExpiry = (expiresAt: string | null): string | null =>
  expiresAt === null ? null : new Date(millisecondsOf(expiresAt)).toISOString();

type Proposed =
  | {
      readonly kind: 'proposed';
      readonly ownerId: HumanId;
      readonly credential: AssociatedCredential;
      readonly terms: UnrestrictedAssociationTerms;
      readonly termsDigest: string;
    }
  | { readonly kind: 'refused'; readonly reason: AssociationOfferRefusal };

const proposeTerms = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly now: TrustedNow;
    readonly credentialId: string;
    readonly expiresAt: string | null;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
    readonly ownerReadOperations: readonly OwnerViewOperation[];
    readonly ownerDecisionOperations: readonly OwnerDecisionOperation[];
  },
): Proposed => {
  const ownerId = confirmGrantInTransaction(context, {
    access: input.access,
    grant: input.grant,
  }).ownerId;
  const credential = readAssociatedCredential(context, input.access, input.credentialId);
  if (credential === null) return { kind: 'refused', reason: 'credential-unknown' };
  if (credential.principalKind !== 'agent') {
    return { kind: 'refused', reason: 'credential-not-an-agent' };
  }
  if (credentialEnded(credential, input.now)) {
    return { kind: 'refused', reason: 'credential-ended' };
  }
  const expiresAt = normalizedExpiry(input.expiresAt);
  if (expiresAt !== null && millisecondsOf(expiresAt) <= input.now.milliseconds) {
    return { kind: 'refused', reason: 'expiry-not-in-future' };
  }
  const live = readLiveCredentialAssociation(context, {
    access: input.access,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: credential.id,
  });
  if (live !== null) return { kind: 'refused', reason: 'already-associated' };
  const terms = termsOf({
    ownerId: String(ownerId),
    ownerAuthorityEpoch: authorityEpochOf(context, input.access, String(ownerId)),
    credential,
    expiresAt,
    ownerViewOperations: input.ownerViewOperations,
    ownerReadOperations: input.ownerReadOperations,
    ownerDecisionOperations: input.ownerDecisionOperations,
  });
  return { kind: 'proposed', ownerId, credential, terms, termsDigest: canonicalJsonSha256(terms) };
};

const offerExpired = (offer: AssociationOffer, now: TrustedNow): boolean =>
  !openAt(offer.offerExpiresAt, now.milliseconds);

const end = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly appendAudit: AppendAudit;
    readonly offer: AssociationOffer;
    readonly ending: AssociationOfferEnding;
    readonly actorId: string;
    readonly now: TrustedNow;
    readonly reason: string;
  },
): AssociationOffer =>
  endAssociationOfferWithAudit(context, { ...input, recordedAt: input.now.recordedAt });

const termsOfOffer = (offer: AssociationOffer): UnrestrictedAssociationTerms =>
  UnrestrictedAssociationTermsSchema.parse(parseCanonicalJson(offer.termsJson));

const offerView = (offer: AssociationOffer, now: TrustedNow): AssociationOfferView => ({
  offerId: offer.id,
  terms: termsOfOffer(offer),
  termsDigest: offer.termsDigest,
  confirmation: offer.confirmation,
  state: offer.state === 'pending' && offerExpired(offer, now) ? 'expired' : offer.state,
  createdAt: offer.createdAt,
  offerExpiresAt: offer.offerExpiresAt,
  resolvedAt: offer.resolvedAt,
  associationId: offer.associationId,
});

export const previewAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly now: TrustedNow;
    readonly credentialId: string;
    readonly expiresAt: string | null;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
    readonly ownerReadOperations: readonly OwnerViewOperation[];
    readonly ownerDecisionOperations: readonly OwnerDecisionOperation[];
  },
):
  | {
      readonly kind: 'previewed';
      readonly terms: UnrestrictedAssociationTerms;
      readonly termsDigest: string;
    }
  | { readonly kind: 'refused'; readonly reason: AssociationOfferRefusal } => {
  const proposed = proposeTerms(context, input);
  return proposed.kind === 'refused'
    ? proposed
    : { kind: 'previewed', terms: proposed.terms, termsDigest: proposed.termsDigest };
};

export const createAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly credentialId: string;
    readonly expiresAt: string | null;
    readonly termsDigest: string;
    readonly confirmation: AssociationOfferConfirmation;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
    readonly ownerReadOperations: readonly OwnerViewOperation[];
    readonly ownerDecisionOperations: readonly OwnerDecisionOperation[];
  },
):
  | { readonly kind: 'offered'; readonly offer: AssociationOfferView }
  | { readonly kind: 'refused'; readonly reason: AssociationOfferRefusal } => {
  const principal = input.grant.principal;
  if (principal.kind !== 'human-session') throw new TypeError('the owner decides in a session');
  const authenticatedAt = Date.parse(principal.authenticatedAt);
  const proposed = proposeTerms(context, input);
  if (
    !Number.isFinite(authenticatedAt) ||
    input.now.milliseconds < authenticatedAt ||
    input.now.milliseconds - authenticatedAt > CREDENTIAL_ASSOCIATION_PRESENCE_MILLISECONDS
  ) {
    return { kind: 'refused', reason: 'presence-not-fresh' };
  }
  if (proposed.kind === 'refused') return proposed;
  if (proposed.termsDigest !== input.termsDigest) {
    return { kind: 'refused', reason: 'terms-changed' };
  }
  const pending = readPendingAssociationOffer(context, {
    access: input.access,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: proposed.credential.id,
  });
  if (pending !== null) {
    if (!offerExpired(pending, input.now)) return { kind: 'refused', reason: 'offer-pending' };
    end(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      offer: pending,
      ending: 'expired',
      actorId: String(proposed.ownerId),
      now: input.now,
      reason: 'offer-lifetime-ended',
    });
  }
  const offer = insertAssociationOffer(context, {
    access: input.access,
    principalId: proposed.ownerId,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: proposed.credential.id,
    offerAccess: 'unrestricted',
    expiresAt: proposed.terms.expiresAt,
    termsJson: canonicalJsonStringify(proposed.terms),
    termsDigest: proposed.termsDigest,
    confirmation: input.confirmation,
    ownerAuthorityEpoch: proposed.terms.ownerAuthorityEpoch,
    createdAt: input.now.recordedAt,
    offerExpiresAt: new Date(
      input.now.milliseconds + ASSOCIATION_OFFER_LIFETIME_MILLISECONDS,
    ).toISOString(),
    decisionOperationId: input.grant.operationId,
    decisionInputDigest: input.grant.inputDigest,
  });
  input.appendAudit(context, {
    id: auditId(),
    recordedAt: input.now.recordedAt,
    scope: 'default',
    eventType: ASSOCIATION_OFFER_EVENTS.created,
    actorId: proposed.ownerId,
    subjectCredentialIds: [offer.credentialRef],
    evidence: {
      fact: ASSOCIATION_OFFER_FACT_ID,
      offerId: offer.id,
      credentialId: offer.credentialRef,
      access: offer.access,
      expiresAt: offer.expiresAt,
      termsDigest: offer.termsDigest,
      confirmation: offer.confirmation,
      offerExpiresAt: offer.offerExpiresAt,
    },
  });
  return { kind: 'offered', offer: offerView(offer, input.now) };
};

type OwnerOfferRefusal = 'unknown' | 'not-pending';

const ownedOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly ownerId: HumanId;
    readonly offerId: string;
  },
): AssociationOffer | null => {
  const offer = readAssociationOffer(context, { access: input.access, offerId: input.offerId });
  return offer === null || offer.principalId !== String(input.ownerId) ? null : offer;
};

export const readOwnerAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly now: TrustedNow;
    readonly offerId: string;
  },
):
  | { readonly kind: 'found'; readonly offer: AssociationOfferView }
  | { readonly kind: 'refused'; readonly reason: 'unknown' } => {
  const ownerId = confirmGrantInTransaction(context, {
    access: input.access,
    grant: input.grant,
  }).ownerId;
  const offer = ownedOffer(context, { ...input, ownerId });
  return offer === null
    ? { kind: 'refused', reason: 'unknown' }
    : { kind: 'found', offer: offerView(offer, input.now) };
};

export const ASSOCIATION_OFFER_LIST_MAXIMUM = 100;

export const listOwnerAssociationOffers = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly now: TrustedNow;
    readonly credentialId?: string;
    readonly after: AssociationOfferPosition | null;
  },
): {
  readonly offers: readonly AssociationOfferView[];
  readonly nextAfter: AssociationOfferPosition | null;
} => {
  const ownerId = confirmGrantInTransaction(context, {
    access: input.access,
    grant: input.grant,
  }).ownerId;
  const waiting = listPendingAssociationOffers(context, {
    access: input.access,
    principalId: String(ownerId),
    ...(input.credentialId === undefined ? {} : { credentialRef: input.credentialId }),
    nowMilliseconds: input.now.milliseconds,
    after: input.after,
    limit: ASSOCIATION_OFFER_LIST_MAXIMUM + 1,
  });
  const page = waiting.slice(0, ASSOCIATION_OFFER_LIST_MAXIMUM);
  const last = page.at(-1);
  return {
    offers: page.map((offer) => offerView(offer, input.now)),
    nextAfter:
      waiting.length > ASSOCIATION_OFFER_LIST_MAXIMUM && last !== undefined
        ? { createdAt: last.createdAt, offerId: last.id }
        : null,
  };
};

export const withdrawAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly offerId: string;
  },
):
  | { readonly kind: 'withdrawn'; readonly offer: AssociationOfferView }
  | { readonly kind: 'refused'; readonly reason: OwnerOfferRefusal } => {
  const ownerId = confirmGrantInTransaction(context, {
    access: input.access,
    grant: input.grant,
  }).ownerId;
  const offer = ownedOffer(context, { ...input, ownerId });
  if (offer === null) return { kind: 'refused', reason: 'unknown' };
  if (offer.state !== 'pending') return { kind: 'refused', reason: 'not-pending' };
  const expired = offerExpired(offer, input.now);
  const ended = end(context, {
    access: input.access,
    appendAudit: input.appendAudit,
    offer,
    ending: expired ? 'expired' : 'withdrawn',
    actorId: String(ownerId),
    now: input.now,
    reason: expired ? 'offer-lifetime-ended' : 'withdrawn-by-owner',
  });
  return expired
    ? { kind: 'refused', reason: 'not-pending' }
    : { kind: 'withdrawn', offer: offerView(ended, input.now) };
};

export const inspectOfferForCredential = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly now: TrustedNow;
    readonly principal: NonHumanCredentialPrincipalContext;
  },
): AssociationOfferView | null => {
  if (input.principal.principalKind !== 'agent') return null;
  const offer = readPendingAssociationOffer(context, {
    access: input.access,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: input.principal.credentialId,
  });
  return offer === null || offerExpired(offer, input.now) ? null : offerView(offer, input.now);
};

export const ASSOCIATION_OFFER_ACCEPT_REFUSALS = [
  'unknown',
  'not-pending',
  'expired',
  'terms-digest-mismatch',
  'terms-changed',
  'credential-ended',
  'owner-changed',
  'credential-associated',
  'association-ended',
] as const;
export type AssociationOfferAcceptRefusal = (typeof ASSOCIATION_OFFER_ACCEPT_REFUSALS)[number];

export const acceptOfferForCredential = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly principal: NonHumanCredentialPrincipalContext;
    readonly offerId: string;
    readonly termsDigest: string;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
    readonly ownerReadOperations: readonly OwnerViewOperation[];
    readonly ownerDecisionOperations: readonly OwnerDecisionOperation[];
  },
):
  | {
      readonly kind: 'accepted';
      readonly offer: AssociationOfferView;
      readonly associationId: string;
    }
  | { readonly kind: 'refused'; readonly reason: AssociationOfferAcceptRefusal } => {
  const offer = readAssociationOffer(context, { access: input.access, offerId: input.offerId });
  if (
    offer === null ||
    input.principal.principalKind !== 'agent' ||
    offer.credentialKind !== AGENT_CREDENTIAL_KIND ||
    offer.credentialRef !== input.principal.credentialId
  ) {
    return { kind: 'refused', reason: 'unknown' };
  }
  if (
    offer.state === 'accepted' &&
    offer.associationId !== null &&
    offer.termsDigest === input.termsDigest
  ) {
    const association = readCredentialAssociation(context, {
      access: input.access,
      associationId: offer.associationId,
    });
    return association === null ||
      association.revokedAt !== null ||
      !openAt(association.expiresAt, input.now.milliseconds)
      ? { kind: 'refused', reason: 'association-ended' }
      : {
          kind: 'accepted',
          offer: offerView(offer, input.now),
          associationId: offer.associationId,
        };
  }
  if (offer.state !== 'pending') return { kind: 'refused', reason: 'not-pending' };
  const agentId = input.principal.principalId;
  const voidOffer = (
    ending: AssociationOfferEnding,
    reason: AssociationOfferAcceptRefusal,
  ): { readonly kind: 'refused'; readonly reason: AssociationOfferAcceptRefusal } => {
    end(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      offer,
      ending,
      actorId: agentId,
      now: input.now,
      reason,
    });
    return { kind: 'refused', reason };
  };
  if (offerExpired(offer, input.now)) return voidOffer('expired', 'expired');
  if (offer.termsDigest !== input.termsDigest) {
    return { kind: 'refused', reason: 'terms-digest-mismatch' };
  }
  const ownership = readOwnership(context, input.access);
  if (
    ownership.kind !== 'confirmed' ||
    String(ownership.ownerId) !== offer.principalId ||
    authorityEpochOf(context, input.access, offer.principalId) !== offer.ownerAuthorityEpoch
  ) {
    return voidOffer('void', 'owner-changed');
  }
  const credential = readAssociatedCredential(context, input.access, offer.credentialRef);
  if (
    credential === null ||
    credentialEnded(credential, input.now) ||
    credential.revocationVersion !== input.principal.revocationVersion
  ) {
    return voidOffer('void', 'credential-ended');
  }
  if (!openAt(offer.expiresAt, input.now.milliseconds)) {
    return voidOffer('void', 'expired');
  }
  const current = termsOf({
    ownerId: offer.principalId,
    ownerAuthorityEpoch: offer.ownerAuthorityEpoch,
    credential,
    expiresAt: offer.expiresAt,
    ownerViewOperations: input.ownerViewOperations,
    ownerReadOperations: input.ownerReadOperations,
    ownerDecisionOperations: input.ownerDecisionOperations,
  });
  if (canonicalJsonSha256(current) !== offer.termsDigest) {
    return voidOffer('void', 'terms-changed');
  }
  if (
    readLiveCredentialAssociation(context, {
      access: input.access,
      credentialKind: AGENT_CREDENTIAL_KIND,
      credentialRef: credential.id,
    }) !== null
  ) {
    return voidOffer('void', 'credential-associated');
  }
  const association = insertCredentialAssociation(context, {
    access: input.access,
    principalId: ownership.ownerId,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: credential.id,
    associationAccess: 'unrestricted',
    scopes: null,
    expiresAt: offer.expiresAt,
    createdAt: input.now.recordedAt,
    decisionOperationId: offer.decisionOperationId,
    decisionInputDigest: offer.decisionInputDigest,
  });
  const accepted = acceptAssociationOffer(context, {
    access: input.access,
    offer,
    associationId: association.id,
    resolvedAt: input.now.recordedAt,
  });
  input.appendAudit(context, {
    id: auditId(),
    recordedAt: input.now.recordedAt,
    scope: 'default',
    eventType: ASSOCIATION_OFFER_EVENTS.accepted,
    actorId: agentId,
    subjectCredentialIds: [credential.id],
    evidence: {
      fact: ASSOCIATION_OFFER_FACT_ID,
      offerId: offer.id,
      credentialId: credential.id,
      termsDigest: offer.termsDigest,
      associationId: association.id,
    },
  });
  input.appendAudit(context, {
    id: auditId(),
    recordedAt: input.now.recordedAt,
    scope: 'default',
    eventType: CREDENTIAL_ASSOCIATION_EVENTS.created,
    actorId: ownership.ownerId,
    subjectCredentialIds: [credential.id],
    evidence: {
      fact: CREDENTIAL_ASSOCIATION_FACT_ID,
      associationId: association.id,
      credentialId: credential.id,
      access: association.access,
      scopes: association.scopes,
      expiresAt: association.expiresAt,
      version: association.version,
      offerId: offer.id,
      confirmation: offer.confirmation,
    },
  });
  return {
    kind: 'accepted',
    offer: offerView(accepted, input.now),
    associationId: association.id,
  };
};
