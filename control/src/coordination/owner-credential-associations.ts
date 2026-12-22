import { Effect } from 'effect';
import {
  appendAuditRecord,
  makeAuditPersistence,
  type AuditPersistenceAccess,
} from '../audit/assembly.js';
import type { AuditRecordInput } from '../audit/index.js';
import type { GrantAuthorization, OwnerRepresentationCheck } from '../contracts/assembly.js';
import type { NonHumanCredentialPrincipalContext } from '../contracts/domain-envelopes.js';
import type { OperationGrantEvidence } from '../contracts/operation-contract.js';
import type { IdentityPersistenceAccess } from '../identity/assembly.js';
import {
  acceptOfferForCredential,
  createAssociationOffer,
  inspectOfferForCredential,
  listOwnerAssociationOffers,
  previewAssociationOffer,
  readOwnerAssociationOffer,
  withdrawAssociationOffer,
} from '../identity/owner/association-offer-programs.js';
import type {
  AssociationOfferConfirmation,
  AssociationOfferPosition,
} from '../identity/owner/association-offers.js';
import { decideAsOwner, decideOrAskOwner, readOwnership } from '../identity/owner/assembly.js';
import {
  listOwnerConfirmations,
  settleOwnConfirmation,
} from '../identity/owner/confirmation-programs.js';
import {
  OWNER_CONFIRMATION_RECORD_TYPE,
  requestOwnerConfirmation,
  type OwnerConfirmationPosition,
} from '../identity/owner/confirmations.js';
import { canonicalJsonStringify } from '../contracts/canonical-json.js';
import {
  AGENT_CREDENTIAL_KIND,
  readLiveCredentialAssociation,
  type CredentialAssociationPosition,
} from '../identity/owner/credential-associations.js';
import {
  createCredentialAssociation,
  listOwnerCredentialAssociations,
  resolveOwnerRepresentation,
  restrictCredentialAssociation,
  revokeOwnerCredentialAssociation,
  type OwnerDecisionOperation,
  type OwnerViewOperation,
  type TrustedNow,
} from '../identity/owner/credential-association-programs.js';
import {
  readTrustedTimeOnContext,
  type LifecyclePersistenceAccess,
} from '../lifecycle/assembly.js';
import { asStorageError } from './execution-start.js';
import type {
  ProductDatabaseResource,
  StorageTransactionError,
  TransactionContext,
  TrustedClockResource,
} from '../resources/index.js';

export class CredentialAssociationClockUncertain extends Error {
  constructor() {
    super('trusted time is uncertain, so the association cannot be checked');
    this.name = 'CredentialAssociationClockUncertain';
  }
}

type Dependencies = {
  readonly resource: ProductDatabaseResource;
  readonly access: IdentityPersistenceAccess &
    AuditPersistenceAccess &
    Pick<LifecyclePersistenceAccess, 'queryRows'>;
  readonly clock: TrustedClockResource;
  readonly ownerViewOperations: () => readonly OwnerViewOperation[];
  readonly ownerDecisionOperations: () => readonly OwnerDecisionOperation[];
};

const inTrustedWrite = <A>(
  dependencies: Dependencies,
  program: (
    context: TransactionContext,
    now: TrustedNow,
    appendAudit: (context: TransactionContext, record: AuditRecordInput) => void,
  ) => A,
): Effect.Effect<A | { readonly kind: 'clock-uncertain' }, StorageTransactionError> => {
  const persistence = makeAuditPersistence({
    resource: dependencies.resource,
    access: dependencies.access,
  });
  const appendAudit = (context: TransactionContext, record: AuditRecordInput) => {
    appendAuditRecord(context, { persistence, record });
  };
  return dependencies.resource.write((context) =>
    Effect.flatMap(
      readTrustedTimeOnContext(context, {
        clock: dependencies.clock,
        access: dependencies.access,
      }),
      (
        observation,
      ): Effect.Effect<A | { readonly kind: 'clock-uncertain' }, StorageTransactionError> => {
        if (observation.status !== 'trusted') {
          return Effect.succeed({ kind: 'clock-uncertain' as const });
        }
        const milliseconds = observation.checkpoint.wallClockMilliseconds;
        return Effect.try({
          try: () =>
            program(
              context,
              { milliseconds, recordedAt: new Date(milliseconds).toISOString() },
              appendAudit,
            ),
          catch: asStorageError,
        });
      },
    ),
  );
};

export const makeOwnerCredentialAssociations = (dependencies: Dependencies) => {
  const { access } = dependencies;
  const representation: OwnerRepresentationCheck = async (request) => {
    if (request.principal.principalKind !== 'agent') return null;
    const credentialId = request.principal.credentialId;
    const associated = await Effect.runPromise(
      dependencies.resource.read((context) =>
        Effect.sync(
          () =>
            readLiveCredentialAssociation(context, {
              access,
              credentialKind: AGENT_CREDENTIAL_KIND,
              credentialRef: credentialId,
            }) !== null,
        ),
      ),
    );
    if (!associated) return null;
    const resolved = await Effect.runPromise(
      inTrustedWrite(dependencies, (context, now, appendAudit) => {
        const ownership = readOwnership(context, access);
        return {
          kind: 'resolved' as const,
          representing: resolveOwnerRepresentation(context, {
            access,
            appendAudit,
            now,
            principal: request.principal,
            operationId: request.operationId,
            requiredScopes: request.requiredScopes,
            ownerId: ownership.kind === 'confirmed' ? String(ownership.ownerId) : null,
            ...(request.unrestrictedOnly === true ? { unrestrictedOnly: true } : {}),
          }),
        };
      }),
    );
    if (resolved.kind === 'clock-uncertain') throw new CredentialAssociationClockUncertain();
    return resolved.representing;
  };
  const decideGrant: GrantAuthorization = async (request, invocation) => {
    if (request.principal.kind !== 'non-human-credential') {
      return Effect.runPromise(
        dependencies.resource.read((context) =>
          Effect.sync(() => decideAsOwner(context, { access, ...request })),
        ),
      );
    }
    const agent = request.principal;
    const decided = await Effect.runPromise(
      inTrustedWrite(dependencies, (context, now, appendAudit) => {
        const decision = decideOrAskOwner(context, {
          access,
          ...request,
          nowMilliseconds: now.milliseconds,
        });
        if (decision.kind !== 'owner-confirms') return decision;
        if (invocation === undefined) {
          return { kind: 'refused' as const, reason: 'owner-confirms-each-time' as const };
        }
        const confirmation = requestOwnerConfirmation(context, {
          access,
          appendAudit,
          ownerId: String(decision.ownerId),
          associationId: decision.credentialAssociation.associationId,
          credentialId: decision.credentialAssociation.credentialId,
          credentialRevocationVersion: agent.revocationVersion,
          agentId: agent.principalId,
          operationId: decision.operationId,
          inputJson: canonicalJsonStringify(invocation.input),
          inputDigest: decision.inputDigest,
          now,
        });
        return {
          kind: 'owner-confirmation-requested' as const,
          operationId: confirmation.operationId,
          inputDigest: confirmation.inputDigest,
          record: { recordType: OWNER_CONFIRMATION_RECORD_TYPE, recordId: confirmation.id },
          expiresAt: confirmation.expiresAt,
        };
      }),
    );
    return decided.kind === 'clock-uncertain'
      ? { kind: 'refused', reason: 'clock-uncertain' }
      : decided;
  };
  return {
    representation,
    decideGrant,
    create: (input: {
      readonly grant: OperationGrantEvidence;
      readonly credentialId: string;
      readonly scopes: readonly string[];
      readonly expiresAt: string;
    }) =>
      inTrustedWrite(dependencies, (context, now, appendAudit) =>
        createCredentialAssociation(context, {
          ...input,
          access,
          appendAudit,
          now,
          ownerViewOperations: dependencies.ownerViewOperations(),
        }),
      ),
    list: (input: {
      readonly grant: OperationGrantEvidence;
      readonly associationId?: string;
      readonly after?: CredentialAssociationPosition;
      readonly limit: number;
    }) =>
      inTrustedWrite(dependencies, (context, now) => ({
        kind: 'listed' as const,
        entries: listOwnerCredentialAssociations(context, {
          ...input,
          access,
          now,
          ownerViewOperations: dependencies.ownerViewOperations(),
        }),
      })),
    restrict: (input: {
      readonly grant: OperationGrantEvidence;
      readonly associationId: string;
      readonly expectedVersion: number;
      readonly scopes?: readonly string[];
      readonly expiresAt?: string;
    }) =>
      inTrustedWrite(dependencies, (context, now, appendAudit) =>
        restrictCredentialAssociation(context, {
          ...input,
          access,
          appendAudit,
          now,
          ownerViewOperations: dependencies.ownerViewOperations(),
        }),
      ),
    revoke: (input: {
      readonly grant: OperationGrantEvidence;
      readonly associationId: string;
      readonly expectedVersion: number;
    }) =>
      inTrustedWrite(dependencies, (context, now, appendAudit) =>
        revokeOwnerCredentialAssociation(context, {
          ...input,
          access,
          appendAudit,
          now,
          ownerViewOperations: dependencies.ownerViewOperations(),
        }),
      ),
    previewOffer: (input: {
      readonly grant: OperationGrantEvidence;
      readonly credentialId: string;
      readonly expiresAt: string | null;
    }) =>
      inTrustedWrite(dependencies, (context, now) =>
        previewAssociationOffer(context, {
          ...input,
          access,
          now,
          ownerViewOperations: dependencies.ownerViewOperations(),
          ownerDecisionOperations: dependencies.ownerDecisionOperations(),
        }),
      ),
    createOffer: (input: {
      readonly grant: OperationGrantEvidence;
      readonly credentialId: string;
      readonly expiresAt: string | null;
      readonly termsDigest: string;
      readonly confirmation: AssociationOfferConfirmation;
    }) =>
      inTrustedWrite(dependencies, (context, now, appendAudit) =>
        createAssociationOffer(context, {
          ...input,
          access,
          appendAudit,
          now,
          ownerViewOperations: dependencies.ownerViewOperations(),
          ownerDecisionOperations: dependencies.ownerDecisionOperations(),
        }),
      ),
    readOffer: (input: { readonly grant: OperationGrantEvidence; readonly offerId: string }) =>
      inTrustedWrite(dependencies, (context, now) =>
        readOwnerAssociationOffer(context, { ...input, access, now }),
      ),
    listOffers: (input: {
      readonly grant: OperationGrantEvidence;
      readonly credentialId?: string;
      readonly after: AssociationOfferPosition | null;
    }) =>
      inTrustedWrite(dependencies, (context, now) => ({
        kind: 'listed' as const,
        ...listOwnerAssociationOffers(context, { ...input, access, now }),
      })),
    listConfirmations: (input: {
      readonly grant: OperationGrantEvidence;
      readonly after: OwnerConfirmationPosition | null;
      readonly confirmationId: string | null;
    }) =>
      inTrustedWrite(dependencies, (context, now) => ({
        kind: 'listed' as const,
        ...listOwnerConfirmations(context, { ...input, access, now }),
      })),
    settleConfirmation: (input: {
      readonly grant: OperationGrantEvidence;
      readonly confirmationId: string;
      readonly answer:
        | { readonly kind: 'confirm'; readonly inputDigest: string }
        | { readonly kind: 'decline' };
    }) =>
      inTrustedWrite(dependencies, (context, now, appendAudit) =>
        settleOwnConfirmation(context, { ...input, access, appendAudit, now }),
      ),
    withdrawOffer: (input: { readonly grant: OperationGrantEvidence; readonly offerId: string }) =>
      inTrustedWrite(dependencies, (context, now, appendAudit) =>
        withdrawAssociationOffer(context, { ...input, access, appendAudit, now }),
      ),
    inspectOffer: (input: { readonly principal: NonHumanCredentialPrincipalContext }) =>
      inTrustedWrite(dependencies, (context, now) => ({
        kind: 'inspected' as const,
        offer: inspectOfferForCredential(context, { ...input, access, now }),
      })),
    acceptOffer: (input: {
      readonly principal: NonHumanCredentialPrincipalContext;
      readonly offerId: string;
      readonly termsDigest: string;
    }) =>
      inTrustedWrite(dependencies, (context, now, appendAudit) =>
        acceptOfferForCredential(context, {
          ...input,
          access,
          appendAudit,
          now,
          ownerViewOperations: dependencies.ownerViewOperations(),
          ownerDecisionOperations: dependencies.ownerDecisionOperations(),
        }),
      ),
  };
};

export type OwnerCredentialAssociations = ReturnType<typeof makeOwnerCredentialAssociations>;
