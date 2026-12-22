import { randomBytes } from 'node:crypto';
import { sqlList } from '../../contracts/persistence-checks.js';
import { parseCanonicalJson } from '../../contracts/canonical-json.js';
import type { AuditRecordInput } from '../../audit/index.js';
import type {
  HumanSessionPrincipalContext,
  NonHumanCredentialPrincipalContext,
  VerifiedPrincipalContext,
} from '../../contracts/domain-envelopes.js';
import type { OperationGrantEvidence } from '../../contracts/operation-contract.js';
import type { TransactionContext } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import { DEFAULT_WORKSPACE_ID, humanId, type HumanId } from '../index.js';
import { z } from 'zod';
import { ASSOCIATION_OFFER_TABLE } from './association-offers.js';
import {
  AGENT_CREDENTIAL_KIND,
  CREDENTIAL_ASSOCIATION_FACT_ID,
  readAssociatedCredential,
  readLiveCredentialAssociation,
} from './credential-associations.js';
import { openAt } from './standing.js';

export const OWNER_FACT_ID = 'identity.owner' as const;
export const OWNER_ESTABLISHED_EVENT_TYPE = 'identity.owner.established' as const;
export const OWNER_SELECTION_PRESENCE_MILLISECONDS = 120_000;

const ownerTable = 'stendar_identity_owner';
const associationTable = 'stendar_identity_owner_associations';
const humansTable = 'stendar_identity_humans';
const membershipsTable = 'stendar_identity_memberships';
const authenticatorsTable = 'stendar_identity_passphrase_authenticators';

export const OWNER_ESTABLISHMENTS = ['enrollment', 'upgrade', 'selection'] as const;
export type OwnerEstablishment = (typeof OWNER_ESTABLISHMENTS)[number];
export const OWNER_CREDENTIAL_KINDS = ['passphrase'] as const;
export type OwnerCredentialKind = (typeof OWNER_CREDENTIAL_KINDS)[number];
export const OWNER_ASSOCIATION_ACCESS = ['unrestricted'] as const;
export type OwnerAssociationAccess = (typeof OWNER_ASSOCIATION_ACCESS)[number];

const eligibleMember = (alias: string): string =>
  `${alias}.authority_state = 'active' AND EXISTS (SELECT 1 FROM ${membershipsTable} m WHERE m.human_id = ${alias}.id AND m.workspace_id = '${DEFAULT_WORKSPACE_ID}') AND EXISTS (SELECT 1 FROM ${authenticatorsTable} a WHERE a.human_id = ${alias}.id)`;

const ownerDefinition = (tableName: string, createStatement: string) =>
  ({ factId: OWNER_FACT_ID, tableName, createStatement }) as const;

export const OWNER_PERSISTENCE_DEFINITIONS = [
  ownerDefinition(
    ownerTable,
    `CREATE TABLE IF NOT EXISTS ${ownerTable} (${[
      'slot INTEGER PRIMARY KEY CHECK (slot = 1)',
      `principal_id TEXT NOT NULL UNIQUE REFERENCES ${humansTable} (id)`,
      `established_by TEXT NOT NULL CHECK (established_by IN (${sqlList(OWNER_ESTABLISHMENTS)}))`,
      'established_at TEXT CHECK (established_at IS NULL OR length(established_at) > 0)',
      "CHECK ((established_by = 'upgrade') = (established_at IS NULL))",
    ].join(', ')})`,
  ),
  ownerDefinition(
    `${ownerTable}_write_once_update`,
    `CREATE TRIGGER IF NOT EXISTS ${ownerTable}_write_once_update BEFORE UPDATE ON ${ownerTable} BEGIN SELECT RAISE(ABORT, 'the installation owner is recorded once'); END`,
  ),
  ownerDefinition(
    `${ownerTable}_write_once_delete`,
    `CREATE TRIGGER IF NOT EXISTS ${ownerTable}_write_once_delete BEFORE DELETE ON ${ownerTable} BEGIN SELECT RAISE(ABORT, 'the installation owner is recorded once'); END`,
  ),
  ownerDefinition(
    associationTable,
    `CREATE TABLE IF NOT EXISTS ${associationTable} (${[
      "id TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB 'oca_[0-9a-f]*' AND substr(id, 5) NOT GLOB '*[^0-9a-f]*')",
      `principal_id TEXT NOT NULL REFERENCES ${humansTable} (id)`,
      `credential_kind TEXT NOT NULL CHECK (credential_kind IN (${sqlList(OWNER_CREDENTIAL_KINDS)}))`,
      'credential_ref TEXT NOT NULL CHECK (length(credential_ref) > 0)',
      `access TEXT NOT NULL CHECK (access IN (${sqlList(OWNER_ASSOCIATION_ACCESS)}))`,
      `created_by TEXT NOT NULL CHECK (created_by IN (${sqlList(OWNER_ESTABLISHMENTS)}))`,
      'created_at TEXT CHECK (created_at IS NULL OR length(created_at) > 0)',
      "CHECK ((created_by = 'upgrade') = (created_at IS NULL))",
    ].join(', ')})`,
  ),
  ownerDefinition(
    `${associationTable}_credential`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${associationTable}_credential ON ${associationTable} (credential_kind, credential_ref)`,
  ),
  ownerDefinition(
    ownerTable,
    `INSERT INTO ${ownerTable} (slot, principal_id, established_by, established_at) SELECT 1, h.id, 'upgrade', NULL FROM ${humansTable} h WHERE (SELECT COUNT(*) FROM ${humansTable}) = 1 AND ${eligibleMember('h')} AND NOT EXISTS (SELECT 1 FROM ${ownerTable})`,
  ),
  ownerDefinition(
    associationTable,
    `INSERT INTO ${associationTable} (id, principal_id, credential_kind, credential_ref, access, created_by, created_at) SELECT 'oca_' || lower(hex(randomblob(16))), o.principal_id, 'passphrase', o.principal_id, 'unrestricted', 'upgrade', NULL FROM ${ownerTable} o WHERE o.established_by = 'upgrade' AND NOT EXISTS (SELECT 1 FROM ${associationTable} x WHERE x.principal_id = o.principal_id)`,
  ),
] as const;

export interface OwnerAssociation {
  readonly id: string;
  readonly credentialKind: OwnerCredentialKind;
  readonly access: OwnerAssociationAccess;
}

export type Ownership =
  | { readonly kind: 'not-enrolled' }
  | {
      readonly kind: 'confirmed';
      readonly ownerId: HumanId;
      readonly establishedBy: OwnerEstablishment;
      readonly association: OwnerAssociation;
    }
  | {
      readonly kind: 'unresolved';
      readonly reason: 'no-owner-recorded' | 'owner-inactive' | 'owner-association-missing';
    };

const countOf = (rows: readonly Readonly<Record<string, unknown>>[]): number => {
  const count = Number(rows[0]?.count);
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('invalid owner count');
  return count;
};

const isEstablishment = (value: unknown): value is OwnerEstablishment =>
  OWNER_ESTABLISHMENTS.some((candidate) => candidate === value);

const passphraseAssociationOf = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  owner: HumanId,
): OwnerAssociation | null => {
  const row = access.queryRows(
    context,
    `SELECT id FROM ${associationTable} WHERE principal_id = ? AND credential_kind = 'passphrase' AND credential_ref = ? AND access = 'unrestricted'`,
    [owner, owner],
  )[0];
  if (row === undefined) return null;
  if (typeof row.id !== 'string') throw new TypeError('invalid owner association record');
  return { id: row.id, credentialKind: 'passphrase', access: 'unrestricted' };
};

export const readOwnership = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
): Ownership => {
  const humans = countOf(access.queryRows(context, `SELECT COUNT(*) AS count FROM ${humansTable}`));
  if (humans === 0) return { kind: 'not-enrolled' };
  const owner = access.queryRows(
    context,
    `SELECT o.principal_id, o.established_by, h.authority_state FROM ${ownerTable} o JOIN ${humansTable} h ON h.id = o.principal_id WHERE o.slot = 1`,
  )[0];
  if (owner === undefined) return { kind: 'unresolved', reason: 'no-owner-recorded' };
  if (typeof owner.principal_id !== 'string' || !isEstablishment(owner.established_by)) {
    throw new TypeError('invalid owner record');
  }
  if (owner.authority_state !== 'active') return { kind: 'unresolved', reason: 'owner-inactive' };
  const ownerId = humanId(owner.principal_id);
  const association = passphraseAssociationOf(context, access, ownerId);
  if (association === null) return { kind: 'unresolved', reason: 'owner-association-missing' };
  return {
    kind: 'confirmed',
    ownerId,
    establishedBy: owner.established_by,
    association,
  };
};

const ownerAssociationId = (): string => `oca_${randomBytes(16).toString('hex')}`;

export const establishOwner = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly ownerId: HumanId;
    readonly establishedBy: Exclude<OwnerEstablishment, 'upgrade'>;
    readonly establishedAt: string;
  },
): OwnerAssociation => {
  if (input.establishedAt.length === 0) throw new TypeError('owner establishment needs a time');
  input.access.execute(
    context,
    `INSERT INTO ${ownerTable} (slot, principal_id, established_by, established_at) VALUES (1, ?, ?, ?)`,
    [input.ownerId, input.establishedBy, input.establishedAt],
  );
  const association: OwnerAssociation = {
    id: ownerAssociationId(),
    credentialKind: 'passphrase',
    access: 'unrestricted',
  };
  input.access.execute(
    context,
    `INSERT INTO ${associationTable} (id, principal_id, credential_kind, credential_ref, access, created_by, created_at) VALUES (?, ?, 'passphrase', ?, 'unrestricted', ?, ?)`,
    [association.id, input.ownerId, input.ownerId, input.establishedBy, input.establishedAt],
  );
  return association;
};

export type OwnerSelectionCandidacy =
  | { readonly kind: 'eligible' }
  | { readonly kind: 'refused'; readonly reason: 'owner-already-recorded' | 'not-eligible' };

export const ownerSelectionCandidacy = (
  context: TransactionContext,
  access: IdentityPersistenceAccess,
  candidate: HumanId,
): OwnerSelectionCandidacy => {
  if (countOf(access.queryRows(context, `SELECT COUNT(*) AS count FROM ${ownerTable}`)) !== 0) {
    return { kind: 'refused', reason: 'owner-already-recorded' };
  }
  const eligible = countOf(
    access.queryRows(
      context,
      `SELECT COUNT(*) AS count FROM ${humansTable} h WHERE h.id = ? AND ${eligibleMember('h')}`,
      [candidate],
    ),
  );
  return eligible === 1 ? { kind: 'eligible' } : { kind: 'refused', reason: 'not-eligible' };
};

export type OwnerSelection =
  | { readonly kind: 'selected'; readonly association: OwnerAssociation }
  | (OwnerSelectionCandidacy & { readonly kind: 'refused' });

export const commitOwnerSelection = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly memberId: HumanId;
    readonly selectedAt: string;
  },
): OwnerSelection => {
  const candidacy = ownerSelectionCandidacy(context, input.access, input.memberId);
  if (candidacy.kind === 'refused') return candidacy;
  return {
    kind: 'selected',
    association: establishOwner(context, {
      access: input.access,
      ownerId: input.memberId,
      establishedBy: 'selection',
      establishedAt: input.selectedAt,
    }),
  };
};

const ownerDecisionMark: unique symbol = Symbol('OwnerDecision');

export interface OwnerDecision {
  readonly [ownerDecisionMark]: true;
  readonly kind: 'owner-decision';
  readonly ownerId: HumanId;
  readonly associationId: string;
  readonly operationId: string;
  readonly inputDigest: string;
  readonly credentialAssociation: {
    readonly associationId: string;
    readonly credentialId: string;
  } | null;
}

const mintOwnerDecision = (
  decision: Omit<OwnerDecision, typeof ownerDecisionMark>,
): OwnerDecision => ({ ...decision, [ownerDecisionMark]: true });

export type OwnerDecisionRefusal =
  | 'not-a-member-session'
  | 'not-enrolled'
  | 'ownership-unresolved'
  | 'not-the-owner'
  | 'authority-stale'
  | 'credential-not-associated'
  | 'decided-only-by-the-owner'
  | 'owner-confirms-each-time'
  | 'decision-not-offered'
  | 'no-unrestricted-association'
  | 'scope-not-held'
  | 'clock-uncertain';

export interface OwnerConfirmsEachTime {
  readonly kind: 'owner-confirms';
  readonly ownerId: HumanId;
  readonly operationId: string;
  readonly inputDigest: string;
  readonly credentialAssociation: { readonly associationId: string; readonly credentialId: string };
}

export type OwnerDecisionResult =
  | OwnerDecision
  | { readonly kind: 'refused'; readonly reason: OwnerDecisionRefusal };

export type OwnerDecisionOrConfirmation = OwnerDecisionResult | OwnerConfirmsEachTime;

const sessionCredentialKind = (
  principal: HumanSessionPrincipalContext,
): OwnerCredentialKind | null =>
  principal.authenticator.methodClass === 'secret-knowledge' ? 'passphrase' : null;

const acceptedTermsSchema = z.object({
  revision: z.number().int(),
  ownerView: z.array(z.string()).optional(),
  ownerReads: z.array(z.string()).optional(),
  ownerDecisions: z
    .array(z.object({ operationId: z.string(), ownerConfirms: z.string() }))
    .optional(),
});

export type ListedOpening =
  | { readonly kind: 'view' }
  | { readonly kind: 'read' }
  | { readonly kind: 'decision'; readonly listedAs: string };

export const acceptedTermsList = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly associationId: string;
    readonly operationId: string;
    readonly opening: ListedOpening;
  },
): boolean => {
  const row = input.access.queryRows(
    context,
    `SELECT terms_json FROM ${ASSOCIATION_OFFER_TABLE} WHERE association_id = ? AND state = 'accepted'`,
    [input.associationId],
  )[0];
  if (row === undefined) return false;
  const terms =
    typeof row.terms_json === 'string'
      ? acceptedTermsSchema.safeParse(parseCanonicalJson(row.terms_json))
      : undefined;
  if (terms?.success !== true) throw new TypeError('invalid accepted association offer terms');
  switch (input.opening.kind) {
    case 'view':
      return (terms.data.ownerView ?? []).includes(input.operationId);
    case 'read':
      return terms.data.revision >= 3 && (terms.data.ownerReads ?? []).includes(input.operationId);
    case 'decision': {
      const listedAs = input.opening.listedAs;
      return (
        terms.data.revision >= 2 &&
        (terms.data.ownerDecisions ?? []).some(
          (decision) =>
            decision.operationId === input.operationId && decision.ownerConfirms === listedAs,
        )
      );
    }
  }
};

const decideThroughAssociation = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly principal: NonHumanCredentialPrincipalContext;
    readonly ownerId: HumanId;
    readonly ownerAssociationId: string;
    readonly operationId: string;
    readonly inputDigest: string;
    readonly requiredScopes: readonly string[];
    readonly ownerConfirms: boolean;
    readonly listedAs: 'always' | 'when-it-widens';
    readonly nowMilliseconds: number | null;
  },
): OwnerDecisionOrConfirmation => {
  const refused = (reason: OwnerDecisionRefusal) => ({ kind: 'refused' as const, reason });
  if (input.principal.principalKind !== 'agent') return refused('no-unrestricted-association');
  if (input.nowMilliseconds === null) return refused('clock-uncertain');
  const now = input.nowMilliseconds;
  const association = readLiveCredentialAssociation(context, {
    access: input.access,
    credentialKind: AGENT_CREDENTIAL_KIND,
    credentialRef: input.principal.credentialId,
  });
  if (
    association === null ||
    association.access !== 'unrestricted' ||
    association.principalId !== String(input.ownerId) ||
    !openAt(association.expiresAt, now)
  ) {
    return refused('no-unrestricted-association');
  }
  const credential = readAssociatedCredential(context, input.access, input.principal.credentialId);
  if (
    credential === null ||
    credential.principalKind !== 'agent' ||
    credential.revoked ||
    credential.revocationVersion !== input.principal.revocationVersion ||
    !openAt(credential.expiresAt, now)
  ) {
    return refused('no-unrestricted-association');
  }
  const held = (scopes: readonly string[]) =>
    input.requiredScopes.every((scope) => scopes.includes(scope));
  if (!held(credential.scopes) || !held(input.principal.scopes)) return refused('scope-not-held');
  if (
    !acceptedTermsList(context, {
      access: input.access,
      associationId: association.id,
      operationId: input.operationId,
      opening: { kind: 'decision', listedAs: input.listedAs },
    })
  ) {
    return refused('decision-not-offered');
  }
  const credentialAssociation = { associationId: association.id, credentialId: credential.id };
  if (input.ownerConfirms) {
    return {
      kind: 'owner-confirms',
      ownerId: input.ownerId,
      operationId: input.operationId,
      inputDigest: input.inputDigest,
      credentialAssociation,
    };
  }
  return mintOwnerDecision({
    kind: 'owner-decision',
    ownerId: input.ownerId,
    associationId: input.ownerAssociationId,
    operationId: input.operationId,
    inputDigest: input.inputDigest,
    credentialAssociation,
  });
};

type OwnerDecisionRequest = {
  readonly access: IdentityPersistenceAccess;
  readonly principal: VerifiedPrincipalContext;
  readonly operationId: string;
  readonly inputDigest: string;
  readonly throughAssociation?: {
    readonly requiredScopes: readonly string[];
    readonly ownerConfirms: boolean;
    readonly listedAs: 'always' | 'when-it-widens';
  };
  readonly nowMilliseconds?: number | null;
};

export const decideAsOwner = (
  context: TransactionContext,
  input: OwnerDecisionRequest,
): OwnerDecisionResult => {
  const decided = decideOrAskOwner(context, input);
  return decided.kind === 'owner-confirms'
    ? { kind: 'refused', reason: 'owner-confirms-each-time' }
    : decided;
};

export const decideOrAskOwner = (
  context: TransactionContext,
  input: OwnerDecisionRequest,
): OwnerDecisionOrConfirmation => {
  const refused = (reason: OwnerDecisionRefusal) => ({ kind: 'refused' as const, reason });
  const principal = input.principal;
  if (principal.kind === 'non-human-credential') {
    if (input.throughAssociation === undefined) return refused('decided-only-by-the-owner');
    const ownership = readOwnership(context, input.access);
    if (ownership.kind === 'not-enrolled') return refused('not-enrolled');
    if (ownership.kind === 'unresolved') return refused('ownership-unresolved');
    return decideThroughAssociation(context, {
      access: input.access,
      principal,
      ownerId: ownership.ownerId,
      ownerAssociationId: ownership.association.id,
      operationId: input.operationId,
      inputDigest: input.inputDigest,
      requiredScopes: input.throughAssociation.requiredScopes,
      ownerConfirms: input.throughAssociation.ownerConfirms,
      listedAs: input.throughAssociation.listedAs,
      nowMilliseconds: input.nowMilliseconds ?? null,
    });
  }
  if (principal.kind !== 'human-session') return refused('not-a-member-session');
  const ownership = readOwnership(context, input.access);
  if (ownership.kind === 'not-enrolled') return refused('not-enrolled');
  if (ownership.kind === 'unresolved') return refused('ownership-unresolved');
  if (String(ownership.ownerId) !== String(principal.humanId)) return refused('not-the-owner');
  const member = input.access.queryRows(
    context,
    `SELECT authority_state, authority_epoch FROM ${humansTable} WHERE id = ?`,
    [principal.humanId],
  )[0];
  if (member?.authority_state !== 'active' || member.authority_epoch !== principal.authorityEpoch) {
    return refused('authority-stale');
  }
  if (sessionCredentialKind(principal) !== ownership.association.credentialKind) {
    return refused('credential-not-associated');
  }
  return mintOwnerDecision({
    kind: 'owner-decision',
    ownerId: ownership.ownerId,
    associationId: ownership.association.id,
    operationId: input.operationId,
    inputDigest: input.inputDigest,
    credentialAssociation: null,
  });
};

export class OwnerGrantWithdrawn extends Error {
  readonly reason: OwnerDecisionRefusal;
  constructor(reason: OwnerDecisionRefusal) {
    super(`the owner decision no longer holds (${reason})`);
    this.name = 'OwnerGrantWithdrawn';
    this.reason = reason;
  }
}

export const OWNER_DECIDED_THROUGH_ASSOCIATION_EVENT_TYPE =
  'identity.owner.association.decided' as const;

export const confirmGrantInTransaction = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly grant: OperationGrantEvidence;
    readonly throughAssociation?: { readonly nowMilliseconds: number | null };
  },
): OwnerDecision => {
  const decision = decideAsOwner(context, {
    access: input.access,
    principal: input.grant.principal,
    operationId: input.grant.operationId,
    inputDigest: input.grant.inputDigest,
    ...(input.grant.throughAssociation === undefined || input.throughAssociation === undefined
      ? {}
      : {
          throughAssociation: input.grant.throughAssociation,
          nowMilliseconds: input.throughAssociation.nowMilliseconds,
        }),
  });
  if (decision.kind === 'refused') throw new OwnerGrantWithdrawn(decision.reason);
  if (
    input.grant.decidedForOwnerId !== undefined &&
    input.grant.decidedForOwnerId !== String(decision.ownerId)
  ) {
    throw new OwnerGrantWithdrawn('not-the-owner');
  }
  return decision;
};

export const recordOwnerDecidedThroughAssociation = (
  context: TransactionContext,
  input: {
    readonly appendAudit: (context: TransactionContext, record: AuditRecordInput) => void;
    readonly recordId: string;
    readonly recordedAt: string;
    readonly ownerId: string;
    readonly operationId: string;
    readonly inputDigest: string;
    readonly associationId: string;
    readonly credentialId: string;
    readonly outcome: string;
  },
): void => {
  input.appendAudit(context, {
    id: input.recordId,
    recordedAt: input.recordedAt,
    scope: 'default',
    eventType: OWNER_DECIDED_THROUGH_ASSOCIATION_EVENT_TYPE,
    actorId: input.associationId,
    subjectCredentialIds: [input.credentialId],
    evidence: {
      fact: CREDENTIAL_ASSOCIATION_FACT_ID,
      associationId: input.associationId,
      credentialId: input.credentialId,
      ownerId: input.ownerId,
      operationId: input.operationId,
      inputDigest: input.inputDigest,
      representing: 'owner',
      outcome: input.outcome,
    },
  });
};
