import { randomBytes } from 'node:crypto';
import type { AuditRecordInput } from '../../audit/index.js';
import { canonicalTimestampCheck, sqlList } from '../../contracts/persistence-checks.js';
import type { TransactionContext } from '../../resources/index.js';
import type { IdentityPersistenceAccess } from '../assembly.js';
import type { HumanId } from '../index.js';
import { CREDENTIAL_ASSOCIATION_TABLE, auditId } from './credential-associations.js';
import { openAt, openAtSql } from './standing.js';

export const ASSOCIATION_OFFER_FACT_ID = 'identity.owner-association-offers' as const;
export const ASSOCIATION_OFFER_TABLE = 'stendar_identity_owner_association_offers';
export const ASSOCIATION_OFFER_LIFETIME_MILLISECONDS = 10 * 60 * 1000;
export const ASSOCIATION_OFFER_ACCESS = ['unrestricted'] as const;
export type AssociationOfferAccess = (typeof ASSOCIATION_OFFER_ACCESS)[number];
export const ASSOCIATION_OFFER_CONFIRMATIONS = ['same-computer', 'paired-device'] as const;
export type AssociationOfferConfirmation = (typeof ASSOCIATION_OFFER_CONFIRMATIONS)[number];
export const ASSOCIATION_OFFER_STATES = [
  'pending',
  'accepted',
  'withdrawn',
  'expired',
  'void',
] as const;
export type AssociationOfferState = (typeof ASSOCIATION_OFFER_STATES)[number];
export type AssociationOfferEnding = Exclude<AssociationOfferState, 'pending' | 'accepted'>;

export const ASSOCIATION_OFFER_EVENTS = {
  created: 'identity.owner.association.offer.created',
  accepted: 'identity.owner.association.offer.accepted',
  ended: 'identity.owner.association.offer.ended',
} as const;

const table = ASSOCIATION_OFFER_TABLE;
const humansTable = 'stendar_identity_humans';
const credentialsTable = 'stendar_identity_credentials';
const digest = (column: string) => `(length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*')`;

const definition = (tableName: string, createStatement: string) =>
  ({ factId: ASSOCIATION_OFFER_FACT_ID, tableName, createStatement }) as const;

export const ASSOCIATION_OFFER_PERSISTENCE_DEFINITIONS = [
  definition(
    table,
    `CREATE TABLE IF NOT EXISTS ${table} (${[
      "id TEXT PRIMARY KEY CHECK (length(id) = 36 AND id GLOB 'cao_*' AND substr(id, 5) NOT GLOB '*[^0-9a-f]*')",
      `principal_id TEXT NOT NULL REFERENCES ${humansTable} (id)`,
      "credential_kind TEXT NOT NULL CHECK (length(credential_kind) BETWEEN 1 AND 64 AND credential_kind GLOB '[a-z]*' AND credential_kind NOT GLOB '*[^a-z-]*')",
      'credential_ref TEXT NOT NULL CHECK (length(credential_ref) BETWEEN 1 AND 256)',
      `access TEXT NOT NULL CHECK (access IN (${sqlList(ASSOCIATION_OFFER_ACCESS)}))`,
      `expires_at TEXT CHECK (expires_at IS NULL OR ${canonicalTimestampCheck('expires_at')})`,
      "terms_json TEXT NOT NULL CHECK (json_valid(terms_json) AND json_type(terms_json) = 'object' AND length(terms_json) <= 16384)",
      `terms_digest TEXT NOT NULL CHECK ${digest('terms_digest')}`,
      `confirmation TEXT NOT NULL CHECK (confirmation IN (${sqlList(ASSOCIATION_OFFER_CONFIRMATIONS)}))`,
      'owner_authority_epoch INTEGER NOT NULL CHECK (owner_authority_epoch >= 0)',
      `created_at TEXT NOT NULL CHECK ${canonicalTimestampCheck('created_at')}`,
      `offer_expires_at TEXT NOT NULL CHECK ${canonicalTimestampCheck('offer_expires_at')}`,
      'decision_operation_id TEXT NOT NULL CHECK (length(decision_operation_id) BETWEEN 1 AND 256)',
      `decision_input_digest TEXT NOT NULL CHECK ${digest('decision_input_digest')}`,
      `state TEXT NOT NULL CHECK (state IN (${sqlList(ASSOCIATION_OFFER_STATES)}))`,
      `resolved_at TEXT CHECK (resolved_at IS NULL OR ${canonicalTimestampCheck('resolved_at')})`,
      `association_id TEXT REFERENCES ${CREDENTIAL_ASSOCIATION_TABLE} (id)`,
      'CHECK (offer_expires_at > created_at)',
      "CHECK ((state = 'pending') = (resolved_at IS NULL))",
      "CHECK ((state = 'accepted') = (association_id IS NOT NULL))",
    ].join(', ')})`,
  ),
  definition(
    `${table}_pending_credential`,
    `CREATE UNIQUE INDEX IF NOT EXISTS ${table}_pending_credential ON ${table} (credential_kind, credential_ref) WHERE state = 'pending'`,
  ),
  definition(
    `${table}_existing_credential`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_existing_credential BEFORE INSERT ON ${table} WHEN NEW.credential_kind = 'agent-credential' AND NOT EXISTS (SELECT 1 FROM ${credentialsTable} c WHERE c.id = NEW.credential_ref) BEGIN SELECT RAISE(ABORT, 'an association offer names an existing credential'); END`,
  ),
  definition(
    `${table}_pending_insert`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_pending_insert BEFORE INSERT ON ${table} WHEN NEW.state <> 'pending' BEGIN SELECT RAISE(ABORT, 'an association offer starts pending'); END`,
  ),
  definition(
    `${table}_settles_once`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_settles_once BEFORE UPDATE ON ${table} WHEN ${[
      "OLD.state <> 'pending'",
      "NEW.state = 'pending'",
      'NEW.id IS NOT OLD.id',
      'NEW.principal_id IS NOT OLD.principal_id',
      'NEW.credential_kind IS NOT OLD.credential_kind',
      'NEW.credential_ref IS NOT OLD.credential_ref',
      'NEW.access IS NOT OLD.access',
      'NEW.expires_at IS NOT OLD.expires_at',
      'NEW.terms_json IS NOT OLD.terms_json',
      'NEW.terms_digest IS NOT OLD.terms_digest',
      'NEW.confirmation IS NOT OLD.confirmation',
      'NEW.owner_authority_epoch IS NOT OLD.owner_authority_epoch',
      'NEW.created_at IS NOT OLD.created_at',
      'NEW.offer_expires_at IS NOT OLD.offer_expires_at',
      'NEW.decision_operation_id IS NOT OLD.decision_operation_id',
      'NEW.decision_input_digest IS NOT OLD.decision_input_digest',
      'NEW.resolved_at < NEW.created_at',
    ].join(
      ' OR ',
    )} BEGIN SELECT RAISE(ABORT, 'an association offer settles once and keeps its terms'); END`,
  ),
  definition(
    `${table}_kept`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_kept BEFORE DELETE ON ${table} BEGIN SELECT RAISE(ABORT, 'association offers are kept'); END`,
  ),
  definition(
    `${table}_ends_before_association`,
    `CREATE TRIGGER IF NOT EXISTS ${table}_ends_before_association BEFORE INSERT ON ${CREDENTIAL_ASSOCIATION_TABLE} WHEN EXISTS (SELECT 1 FROM ${table} o WHERE ${[
      "o.state = 'pending'",
      'o.credential_kind = NEW.credential_kind',
      'o.credential_ref = NEW.credential_ref',
      `NOT (${[
        "NEW.access = 'unrestricted'",
        'NEW.principal_id = o.principal_id',
        'NEW.expires_at IS o.expires_at',
        'NEW.decision_operation_id = o.decision_operation_id',
        'NEW.decision_input_digest = o.decision_input_digest',
      ].join(' AND ')})`,
    ].join(
      ' AND ',
    )}) BEGIN SELECT RAISE(ABORT, 'a pending association offer ends before its credential is associated another way'); END`,
  ),
] as const;

export interface AssociationOffer {
  readonly id: string;
  readonly principalId: string;
  readonly credentialKind: string;
  readonly credentialRef: string;
  readonly access: AssociationOfferAccess;
  readonly expiresAt: string | null;
  readonly termsJson: string;
  readonly termsDigest: string;
  readonly confirmation: AssociationOfferConfirmation;
  readonly ownerAuthorityEpoch: number;
  readonly createdAt: string;
  readonly offerExpiresAt: string;
  readonly decisionOperationId: string;
  readonly decisionInputDigest: string;
  readonly state: AssociationOfferState;
  readonly resolvedAt: string | null;
  readonly associationId: string | null;
}

const member = <Value extends string>(values: readonly Value[], value: unknown): value is Value =>
  values.some((candidate) => candidate === value);

const text = (value: unknown, field: string): string => {
  if (typeof value !== 'string') throw new TypeError(`invalid association offer ${field}`);
  return value;
};

const textOrNull = (value: unknown, field: string): string | null =>
  value === null ? null : text(value, field);

const offerOf = (row: Readonly<Record<string, unknown>>): AssociationOffer => {
  if (!member(ASSOCIATION_OFFER_ACCESS, row.access)) {
    throw new TypeError('invalid association offer access');
  }
  if (!member(ASSOCIATION_OFFER_CONFIRMATIONS, row.confirmation)) {
    throw new TypeError('invalid association offer confirmation');
  }
  if (!member(ASSOCIATION_OFFER_STATES, row.state)) {
    throw new TypeError('invalid association offer state');
  }
  const epoch = Number(row.owner_authority_epoch);
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new TypeError('invalid association offer authority epoch');
  }
  return {
    id: text(row.id, 'id'),
    principalId: text(row.principal_id, 'principal'),
    credentialKind: text(row.credential_kind, 'credential kind'),
    credentialRef: text(row.credential_ref, 'credential'),
    access: row.access,
    expiresAt: textOrNull(row.expires_at, 'expiry'),
    termsJson: text(row.terms_json, 'terms'),
    termsDigest: text(row.terms_digest, 'terms digest'),
    confirmation: row.confirmation,
    ownerAuthorityEpoch: epoch,
    createdAt: text(row.created_at, 'creation time'),
    offerExpiresAt: text(row.offer_expires_at, 'offer expiry'),
    decisionOperationId: text(row.decision_operation_id, 'decision operation'),
    decisionInputDigest: text(row.decision_input_digest, 'decision digest'),
    state: row.state,
    resolvedAt: textOrNull(row.resolved_at, 'resolution time'),
    associationId: textOrNull(row.association_id, 'association'),
  };
};

const columns =
  'id, principal_id, credential_kind, credential_ref, access, expires_at, terms_json, terms_digest, confirmation, owner_authority_epoch, created_at, offer_expires_at, decision_operation_id, decision_input_digest, state, resolved_at, association_id';

export const readAssociationOffer = (
  context: TransactionContext,
  input: { readonly access: IdentityPersistenceAccess; readonly offerId: string },
): AssociationOffer | null => {
  const row = input.access.queryRows(context, `SELECT ${columns} FROM ${table} WHERE id = ?`, [
    input.offerId,
  ])[0];
  return row === undefined ? null : offerOf(row);
};

export const readPendingAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly credentialKind: string;
    readonly credentialRef: string;
  },
): AssociationOffer | null => {
  const row = input.access.queryRows(
    context,
    `SELECT ${columns} FROM ${table} WHERE credential_kind = ? AND credential_ref = ? AND state = 'pending'`,
    [input.credentialKind, input.credentialRef],
  )[0];
  return row === undefined ? null : offerOf(row);
};

export const listPendingAssociationOffers = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly principalId: string;
    readonly credentialRef?: string;
    readonly nowMilliseconds: number;
    readonly after: AssociationOfferPosition | null;
    readonly limit: number;
  },
): readonly AssociationOffer[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${columns} FROM ${table} WHERE principal_id = ? AND state = 'pending' AND ${openAtSql('offer_expires_at')}${
        input.credentialRef === undefined ? '' : ' AND credential_ref = ?'
      }${
        input.after === null ? '' : ' AND (created_at < ? OR (created_at = ? AND id < ?))'
      } ORDER BY created_at DESC, id DESC LIMIT ?`,
      [
        input.principalId,
        input.nowMilliseconds,
        ...(input.credentialRef === undefined ? [] : [input.credentialRef]),
        ...(input.after === null
          ? []
          : [input.after.createdAt, input.after.createdAt, input.after.offerId]),
        input.limit,
      ],
    )
    .map(offerOf);

export interface AssociationOfferPosition {
  readonly createdAt: string;
  readonly offerId: string;
}

export const insertAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly principalId: HumanId;
    readonly credentialKind: string;
    readonly credentialRef: string;
    readonly offerAccess: AssociationOfferAccess;
    readonly expiresAt: string | null;
    readonly termsJson: string;
    readonly termsDigest: string;
    readonly confirmation: AssociationOfferConfirmation;
    readonly ownerAuthorityEpoch: number;
    readonly createdAt: string;
    readonly offerExpiresAt: string;
    readonly decisionOperationId: string;
    readonly decisionInputDigest: string;
  },
): AssociationOffer => {
  const id = `cao_${randomBytes(16).toString('hex')}`;
  input.access.execute(
    context,
    `INSERT INTO ${table} (id, principal_id, credential_kind, credential_ref, access, expires_at, terms_json, terms_digest, confirmation, owner_authority_epoch, created_at, offer_expires_at, decision_operation_id, decision_input_digest, state, resolved_at, association_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL)`,
    [
      id,
      input.principalId,
      input.credentialKind,
      input.credentialRef,
      input.offerAccess,
      input.expiresAt,
      input.termsJson,
      input.termsDigest,
      input.confirmation,
      input.ownerAuthorityEpoch,
      input.createdAt,
      input.offerExpiresAt,
      input.decisionOperationId,
      input.decisionInputDigest,
    ],
  );
  const created = readAssociationOffer(context, { access: input.access, offerId: id });
  if (created === null) throw new TypeError('association offer was not recorded');
  return created;
};

const settle = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly offer: AssociationOffer;
    readonly state: Exclude<AssociationOfferState, 'pending'>;
    readonly resolvedAt: string;
    readonly associationId: string | null;
  },
): AssociationOffer => {
  input.access.execute(
    context,
    `UPDATE ${table} SET state = ?, resolved_at = ?, association_id = ? WHERE id = ? AND state = 'pending'`,
    [input.state, input.resolvedAt, input.associationId, input.offer.id],
  );
  const settled = readAssociationOffer(context, { access: input.access, offerId: input.offer.id });
  if (settled?.state !== input.state) {
    throw new TypeError('association offer changed while it settled');
  }
  return settled;
};

export const endAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly offer: AssociationOffer;
    readonly ending: AssociationOfferEnding;
    readonly resolvedAt: string;
  },
): AssociationOffer =>
  settle(context, {
    access: input.access,
    offer: input.offer,
    state: input.ending,
    resolvedAt: input.resolvedAt,
    associationId: null,
  });

export const acceptAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly offer: AssociationOffer;
    readonly associationId: string;
    readonly resolvedAt: string;
  },
): AssociationOffer =>
  settle(context, {
    access: input.access,
    offer: input.offer,
    state: 'accepted',
    resolvedAt: input.resolvedAt,
    associationId: input.associationId,
  });

type AppendAudit = (context: TransactionContext, record: AuditRecordInput) => void;

export const endAssociationOfferWithAudit = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly appendAudit: AppendAudit;
    readonly offer: AssociationOffer;
    readonly ending: AssociationOfferEnding;
    readonly actorId: string;
    readonly recordedAt: string;
    readonly reason: string;
  },
): AssociationOffer => {
  const ended = endAssociationOffer(context, {
    access: input.access,
    offer: input.offer,
    ending: input.ending,
    resolvedAt: input.recordedAt,
  });
  input.appendAudit(context, {
    id: auditId(),
    recordedAt: input.recordedAt,
    scope: 'default',
    eventType: ASSOCIATION_OFFER_EVENTS.ended,
    actorId: input.actorId,
    subjectCredentialIds: [ended.credentialRef],
    evidence: {
      fact: ASSOCIATION_OFFER_FACT_ID,
      offerId: ended.id,
      credentialId: ended.credentialRef,
      state: ended.state,
      reason: input.reason,
    },
  });
  return ended;
};

export const closePendingAssociationOffer = (
  context: TransactionContext,
  input: {
    readonly access: IdentityPersistenceAccess;
    readonly appendAudit: AppendAudit;
    readonly credentialKind: string;
    readonly credentialRef: string;
    readonly actorId: string;
    readonly now: { readonly milliseconds: number; readonly recordedAt: string };
  },
): AssociationOffer | null => {
  const pending = readPendingAssociationOffer(context, input);
  if (pending === null) return null;
  return endAssociationOfferWithAudit(context, {
    access: input.access,
    appendAudit: input.appendAudit,
    offer: pending,
    ending: openAt(pending.offerExpiresAt, input.now.milliseconds) ? 'void' : 'expired',
    actorId: input.actorId,
    recordedAt: input.now.recordedAt,
    reason: 'credential-associated',
  });
};
