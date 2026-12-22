import { Effect } from 'effect';
import {
  appendAuditRecord,
  makeAuditPersistence,
  type AuditPersistenceAccess,
} from '../audit/assembly.js';
import type { AuditRecordInput } from '../audit/index.js';
import type { OwnerRepresentationCheck } from '../contracts/assembly.js';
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
import type { AssociationOfferConfirmation } from '../identity/owner/association-offers.js';
import { readOwnership } from '../identity/owner/assembly.js';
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
  type OwnerViewOperation,
  type TrustedNow,
} from '../identity/owner/credential-association-programs.js';
import {
  readTrustedTimeOnContext,
  type LifecyclePersistenceAccess,
} from '../lifecycle/assembly.js';
import { recordedInstant } from '../lifecycle/index.js';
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
        return Effect.try({
          try: () =>
            program(
              context,
              {
                milliseconds: observation.wallClockMilliseconds,
                recordedAt: recordedInstant(observation),
              },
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
          }),
        };
      }),
    );
    if (resolved.kind === 'clock-uncertain') throw new CredentialAssociationClockUncertain();
    return resolved.representing;
  };
  return {
    representation,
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
        }),
      ),
    readOffer: (input: { readonly grant: OperationGrantEvidence; readonly offerId: string }) =>
      inTrustedWrite(dependencies, (context, now) =>
        readOwnerAssociationOffer(context, { ...input, access, now }),
      ),
    listOffers: (input: {
      readonly grant: OperationGrantEvidence;
      readonly credentialId?: string;
    }) =>
      inTrustedWrite(dependencies, (context, now) => ({
        kind: 'listed' as const,
        ...listOwnerAssociationOffers(context, { ...input, access, now }),
      })),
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
        }),
      ),
  };
};

export type OwnerCredentialAssociations = ReturnType<typeof makeOwnerCredentialAssociations>;
