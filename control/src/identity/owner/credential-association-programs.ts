import { parseJsonAnySpelling } from '../../contracts/canonical-json.js';
import type { AuditRecordInput } from '../../audit/index.js';
import type {
  NonHumanCredentialPrincipalContext,
  OwnerRepresentation,
} from '../../contracts/domain-envelopes.js';
import type { OperationGrantEvidence } from '../../contracts/operation-contract.js';
import type { TransactionContext, StoredRow } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import type { HumanId } from '../index.js';
import { confirmGrantInTransaction, OWNER_SELECTION_PRESENCE_MILLISECONDS } from './assembly.js';
import { closePendingAssociationOffer } from './association-offers.js';
import {
  AGENT_CREDENTIAL_KIND,
  CREDENTIAL_ASSOCIATION_EVENTS,
  CREDENTIAL_ASSOCIATION_FACT_ID,
  auditId,
  type CredentialAssociation,
  type CredentialAssociationPosition,
  insertCredentialAssociation,
  listCredentialAssociations,
  narrowCredentialAssociation,
  readCredentialAssociation,
  readLiveCredentialAssociation,
  revokeCredentialAssociation,
} from './credential-associations.js';

export const CREDENTIAL_ASSOCIATION_PRESENCE_MILLISECONDS = OWNER_SELECTION_PRESENCE_MILLISECONDS;

export interface OwnerViewOperation {
  readonly operationId: string;
  readonly requiredScopes: readonly string[];
}

export interface TrustedNow {
  readonly milliseconds: number;
  readonly recordedAt: string;
}

type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

export interface AssociatedCredential {
  readonly id: string;
  readonly principalId: string;
  readonly principalKind: 'agent' | 'automation';
  readonly displayName: string;
  readonly issuedAt: string;
  readonly scopes: readonly string[];
  readonly expiresAt: string;
  readonly revoked: boolean;
  readonly revocationVersion: number;
}

const associatedCredentialOfRow = (row: StoredRow) =>
  row.decode('credential', (row): AssociatedCredential => {
    const scopes: unknown =
      typeof row.scopes_json === 'string' ? parseJsonAnySpelling(row.scopes_json) : null;
    if (
      typeof row.id !== 'string' ||
      typeof row.principal_id !== 'string' ||
      (row.kind !== 'agent' && row.kind !== 'automation') ||
      typeof row.display_name !== 'string' ||
      typeof row.issued_at !== 'string' ||
      !Array.isArray(scopes) ||
      !scopes.every((scope) => typeof scope === 'string') ||
      typeof row.expires_at !== 'string'
    ) {
      throw new TypeError('invalid credential record');
    }
    return {
      id: row.id,
      principalId: row.principal_id,
      principalKind: row.kind,
      displayName: row.display_name,
      issuedAt: row.issued_at,
      scopes,
      expiresAt: row.expires_at,
      revoked: row.revoked_at !== null,
      revocationVersion: Number(row.revocation_version),
    };
  });

export const readAssociatedCredential = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  credentialId: string,
): AssociatedCredential | null => {
  const row = access.queryRows(
    context,
    'SELECT c.id, c.principal_id, p.kind, p.display_name, c.issued_at, c.scopes_json, c.expires_at, c.revoked_at, c.revocation_version FROM stendar_identity_credentials c JOIN stendar_identity_non_human_principals p ON p.id = c.principal_id WHERE c.id = ?',
    [credentialId],
  ).first;
  return row === undefined ? null : associatedCredentialOfRow(row);
};

export const millisecondsOf = (timestamp: string): number => {
  const value = Date.parse(timestamp);
  if (!Number.isFinite(value)) throw new TypeError('invalid timestamp');
  return value;
};

const intersect = (left: readonly string[], right: readonly string[]): readonly string[] =>
  [...new Set(left)].filter((scope) => right.includes(scope)).sort();

export interface CredentialAssociationView {
  readonly associationId: string;
  readonly credentialId: string;
  readonly agentId: string | null;
  readonly access: 'limited' | 'unrestricted';
  readonly scopes: readonly string[] | null;
  readonly effectiveScopes: readonly string[];
  readonly expiresAt: string | null;
  readonly effectiveExpiresAt: string | null;
  readonly state: 'active' | 'expired' | 'revoked' | 'credential-ended';
  readonly sharedAccess: readonly string[];
  readonly revocationRoute: 'stendar owner associations revoke';
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly revokedAt: string | null;
}

const viewOf = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly association: CredentialAssociation;
    readonly now: TrustedNow;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
  },
): CredentialAssociationView => {
  const { association } = input;
  const credential =
    association.credentialKind === AGENT_CREDENTIAL_KIND
      ? readAssociatedCredential(context, input.access, association.credentialRef)
      : null;
  const credentialEnded =
    credential === null ||
    credential.revoked ||
    millisecondsOf(credential.expiresAt) <= input.now.milliseconds;
  const effectiveExpiresAt =
    credential === null
      ? association.expiresAt
      : association.expiresAt === null ||
          millisecondsOf(credential.expiresAt) < millisecondsOf(association.expiresAt)
        ? credential.expiresAt
        : association.expiresAt;
  const state =
    association.revokedAt !== null
      ? 'revoked'
      : credentialEnded
        ? 'credential-ended'
        : association.expiresAt !== null &&
            millisecondsOf(association.expiresAt) <= input.now.milliseconds
          ? 'expired'
          : 'active';
  const effectiveScopes =
    state !== 'active' || credential === null
      ? []
      : association.scopes === null
        ? [...credential.scopes].sort()
        : intersect(association.scopes, credential.scopes);
  return {
    associationId: association.id,
    credentialId: association.credentialRef,
    agentId: credential?.principalId ?? null,
    access: association.access,
    scopes: association.scopes,
    effectiveScopes,
    expiresAt: association.expiresAt,
    effectiveExpiresAt,
    state,
    sharedAccess: input.ownerViewOperations
      .filter((operation) =>
        operation.requiredScopes.every((scope) => effectiveScopes.includes(scope)),
      )
      .map((operation) => operation.operationId)
      .sort(),
    revocationRoute: 'stendar owner associations revoke',
    version: association.version,
    createdAt: association.createdAt,
    updatedAt: association.updatedAt,
    revokedAt: association.revokedAt,
  };
};

const recordChange = (
  context: TransactionContext,
  input: {
    readonly appendAudit: AppendAudit;
    readonly eventType: string;
    readonly ownerId: HumanId;
    readonly association: CredentialAssociation;
    readonly recordedAt: string;
  },
) => {
  input.appendAudit(context, {
    id: auditId(),
    recordedAt: input.recordedAt,
    scope: 'default',
    eventType: input.eventType,
    actorId: input.ownerId,
    subjectCredentialIds: [input.association.credentialRef],
    evidence: {
      fact: CREDENTIAL_ASSOCIATION_FACT_ID,
      associationId: input.association.id,
      credentialId: input.association.credentialRef,
      access: input.association.access,
      scopes: input.association.scopes,
      expiresAt: input.association.expiresAt,
      version: input.association.version,
    },
  });
};

const ownerOf = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  grant: OperationGrantEvidence,
) => confirmGrantInTransaction(context, { access, grant }).ownerId;

export type CredentialAssociationCreateRefusal =
  | 'presence-not-fresh'
  | 'credential-unknown'
  | 'credential-not-an-agent'
  | 'credential-ended'
  | 'scopes-not-held-by-credential'
  | 'expiry-not-in-future'
  | 'already-associated';

export const createCredentialAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly credentialId: string;
    readonly scopes: readonly string[];
    readonly expiresAt: string;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
  },
):
  | { readonly kind: 'created'; readonly association: CredentialAssociationView }
  | { readonly kind: 'refused'; readonly reason: CredentialAssociationCreateRefusal } => {
  const ownerId = ownerOf(context, input.access, input.grant);
  const principal = input.grant.principal;
  if (principal.kind !== 'human-session') throw new TypeError('the owner decides in a session');
  const authenticatedAt = Date.parse(principal.authenticatedAt);
  if (
    !Number.isFinite(authenticatedAt) ||
    input.now.milliseconds < authenticatedAt ||
    input.now.milliseconds - authenticatedAt > CREDENTIAL_ASSOCIATION_PRESENCE_MILLISECONDS
  ) {
    return { kind: 'refused', reason: 'presence-not-fresh' };
  }
  const credential = readAssociatedCredential(context, input.access, input.credentialId);
  if (credential === null) return { kind: 'refused', reason: 'credential-unknown' };
  if (credential.principalKind !== 'agent') {
    return { kind: 'refused', reason: 'credential-not-an-agent' };
  }
  if (credential.revoked || millisecondsOf(credential.expiresAt) <= input.now.milliseconds) {
    return { kind: 'refused', reason: 'credential-ended' };
  }
  if (!input.scopes.every((scope) => credential.scopes.includes(scope))) {
    return { kind: 'refused', reason: 'scopes-not-held-by-credential' };
  }
  if (millisecondsOf(input.expiresAt) <= input.now.milliseconds) {
    return { kind: 'refused', reason: 'expiry-not-in-future' };
  }
  const live = readLiveCredentialAssociation(context, {
    access: input.access,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: credential.id,
  });
  if (live !== null) return { kind: 'refused', reason: 'already-associated' };
  closePendingAssociationOffer(context, {
    access: input.access,
    appendAudit: input.appendAudit,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: credential.id,
    actorId: String(ownerId),
    now: input.now,
  });
  const association = insertCredentialAssociation(context, {
    access: input.access,
    principalId: ownerId,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: credential.id,
    associationAccess: 'limited',
    scopes: [...new Set(input.scopes)].sort(),
    expiresAt: new Date(millisecondsOf(input.expiresAt)).toISOString(),
    createdAt: input.now.recordedAt,
    decisionOperationId: input.grant.operationId,
    decisionInputDigest: input.grant.inputDigest,
  });
  recordChange(context, {
    appendAudit: input.appendAudit,
    eventType: CREDENTIAL_ASSOCIATION_EVENTS.created,
    ownerId,
    association,
    recordedAt: input.now.recordedAt,
  });
  return {
    kind: 'created',
    association: viewOf(context, { ...input, association }),
  };
};

export const listOwnerCredentialAssociations = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly now: TrustedNow;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
    readonly associationId?: string;
    readonly after?: CredentialAssociationPosition;
    readonly limit: number;
  },
): readonly CredentialAssociationListEntry[] => {
  const ownerId = ownerOf(context, input.access, input.grant);
  return listCredentialAssociations(context, {
    access: input.access,
    principalId: ownerId,
    ...(input.associationId === undefined ? {} : { associationId: input.associationId }),
    ...(input.after === undefined ? {} : { after: input.after }),
    limit: input.limit,
  }).map((association) => ({
    position: { createdAt: association.createdAt, id: association.id },
    view: viewOf(context, { ...input, association }),
  }));
};

export interface CredentialAssociationListEntry {
  readonly position: CredentialAssociationPosition;
  readonly view: CredentialAssociationView;
}

type ChangeRefusal = 'unknown' | 'version-mismatch' | 'revoked';

const ownedAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly ownerId: string;
    readonly associationId: string;
    readonly expectedVersion: number;
  },
):
  | { readonly kind: 'found'; readonly association: CredentialAssociation }
  | { readonly kind: 'refused'; readonly reason: ChangeRefusal } => {
  const association = readCredentialAssociation(context, {
    access: input.access,
    associationId: input.associationId,
  });
  if (association === null || association.principalId !== input.ownerId) {
    return { kind: 'refused', reason: 'unknown' };
  }
  if (association.revokedAt !== null) return { kind: 'refused', reason: 'revoked' };
  if (association.version !== input.expectedVersion) {
    return { kind: 'refused', reason: 'version-mismatch' };
  }
  return { kind: 'found', association };
};

export const restrictCredentialAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly associationId: string;
    readonly expectedVersion: number;
    readonly scopes?: readonly string[];
    readonly expiresAt?: string;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
  },
):
  | { readonly kind: 'restricted'; readonly association: CredentialAssociationView }
  | {
      readonly kind: 'refused';
      readonly reason: ChangeRefusal | 'not-narrower';
    } => {
  const ownerId = ownerOf(context, input.access, input.grant);
  const found = ownedAssociation(context, { ...input, ownerId: String(ownerId) });
  if (found.kind === 'refused') return found;
  const current = found.association;
  if (current.access === 'unrestricted' && input.scopes !== undefined) {
    return { kind: 'refused', reason: 'not-narrower' };
  }
  const scopes = input.scopes === undefined ? current.scopes : [...new Set(input.scopes)].sort();
  const expiresAt =
    input.expiresAt === undefined
      ? current.expiresAt
      : new Date(millisecondsOf(input.expiresAt)).toISOString();
  const narrowsScopes =
    current.scopes === null ||
    (scopes !== null && scopes.every((scope) => current.scopes?.includes(scope) === true));
  const narrowsExpiry =
    current.expiresAt === null ||
    (expiresAt !== null && millisecondsOf(expiresAt) <= millisecondsOf(current.expiresAt));
  const keepsScopes =
    scopes === null
      ? current.scopes === null
      : current.scopes !== null && scopes.length === current.scopes.length;
  const keepsExpiry =
    expiresAt === null
      ? current.expiresAt === null
      : current.expiresAt !== null &&
        millisecondsOf(expiresAt) === millisecondsOf(current.expiresAt);
  if (!narrowsScopes || !narrowsExpiry || scopes?.length === 0 || (keepsScopes && keepsExpiry)) {
    return { kind: 'refused', reason: 'not-narrower' };
  }
  const association = narrowCredentialAssociation(context, {
    access: input.access,
    association: current,
    scopes,
    expiresAt,
    updatedAt: input.now.recordedAt,
  });
  recordChange(context, {
    appendAudit: input.appendAudit,
    eventType: CREDENTIAL_ASSOCIATION_EVENTS.restricted,
    ownerId,
    association,
    recordedAt: input.now.recordedAt,
  });
  return { kind: 'restricted', association: viewOf(context, { ...input, association }) };
};

export const revokeOwnerCredentialAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly associationId: string;
    readonly expectedVersion: number;
    readonly ownerViewOperations: readonly OwnerViewOperation[];
  },
):
  | { readonly kind: 'revoked'; readonly association: CredentialAssociationView }
  | { readonly kind: 'refused'; readonly reason: ChangeRefusal } => {
  const ownerId = ownerOf(context, input.access, input.grant);
  const found = ownedAssociation(context, { ...input, ownerId: String(ownerId) });
  if (found.kind === 'refused') return found;
  const association = revokeCredentialAssociation(context, {
    access: input.access,
    association: found.association,
    revokedAt: input.now.recordedAt,
  });
  recordChange(context, {
    appendAudit: input.appendAudit,
    eventType: CREDENTIAL_ASSOCIATION_EVENTS.revoked,
    ownerId,
    association,
    recordedAt: input.now.recordedAt,
  });
  return { kind: 'revoked', association: viewOf(context, { ...input, association }) };
};

export const resolveOwnerRepresentation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly appendAudit: AppendAudit;
    readonly now: TrustedNow;
    readonly principal: NonHumanCredentialPrincipalContext;
    readonly operationId: string;
    readonly requiredScopes: readonly string[];
    readonly ownerId: string | null;
  },
): OwnerRepresentation | null => {
  if (input.ownerId === null || input.principal.principalKind !== 'agent') return null;
  const association = readLiveCredentialAssociation(context, {
    access: input.access,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: input.principal.credentialId,
  });
  if (association === null || association.principalId !== input.ownerId) return null;
  if (
    association.expiresAt !== null &&
    millisecondsOf(association.expiresAt) <= input.now.milliseconds
  ) {
    return null;
  }
  const credential = readAssociatedCredential(context, input.access, input.principal.credentialId);
  if (
    credential === null ||
    credential.revoked ||
    credential.revocationVersion !== input.principal.revocationVersion ||
    millisecondsOf(credential.expiresAt) <= input.now.milliseconds
  ) {
    return null;
  }
  const covered = (scopes: readonly string[]) =>
    input.requiredScopes.every((scope) => scopes.includes(scope));
  const withinAssociation =
    association.access === 'unrestricted'
      ? association.scopes === null
      : association.scopes !== null && covered(association.scopes);
  if (!withinAssociation || !covered(credential.scopes) || !covered(input.principal.scopes)) {
    return null;
  }
  input.appendAudit(context, {
    id: auditId(),
    recordedAt: input.now.recordedAt,
    scope: 'default',
    eventType: CREDENTIAL_ASSOCIATION_EVENTS.used,
    actorId: association.id,
    subjectCredentialIds: [credential.id],
    evidence: {
      fact: CREDENTIAL_ASSOCIATION_FACT_ID,
      associationId: association.id,
      credentialId: credential.id,
      operationId: input.operationId,
      access: association.access,
      representing: 'owner',
    },
  });
  return {
    kind: 'owner-association',
    associationId: association.id,
    ownerId: input.ownerId,
    version: association.version,
  };
};
