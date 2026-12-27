import { randomBytes } from 'node:crypto';
import { Data } from 'effect';
import { z } from 'zod';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseCanonicalJson,
  parseDecimal,
  type Decimal,
  type EffectFacts,
} from '../../contracts/index.js';
import type { VerifiedPrincipalContext } from '../../contracts/domain-envelopes.js';
import { generatedIdCheck, sqlList } from '../../contracts/persistence-checks.js';
import type { HumanId } from '../../identity/index.js';
import {
  type StoredRow,
  type StoredColumns,
  type StoredRows,
  type TransactionContext,
} from '../../resources/index.js';
import type { ControlChangeProposalV2, ControlChangeRequest } from '../control-changes/index.js';
import { ControlChangeAcceptanceRejected } from '../decisions/assembly.js';
import {
  capacityTotals,
  listActiveReservationsForCapacity,
  readClosedLimits,
} from '../reservations/assembly.js';
import {
  areClosedLimits,
  type Capacity,
  type ClosedLimits,
  type ReservationRequest,
} from '../reservations/index.js';
import {
  StandingAuthorizationStoredDocumentSchema,
  canonicalStandingAuthorizationDocument,
  isSufficient,
  matchStandingAuthorization,
  remainingCapacity,
  selectNarrowest,
  standingAuthorizationId,
  type StandingAuthorizationDocument,
  type StandingAuthorizationId,
  type StandingAuthorizationRemaining,
  type StandingAuthorizationSubject,
  type StandingAuthorizationWindowTotals,
} from './index.js';

export const STANDING_AUTHORIZATION_FACT_ID = 'authority.standing-authorizations' as const;

export const STANDING_AUTHORIZATION_STATUSES = ['active', 'revoked'] as const;

export const STANDING_AUTHORIZATION_REVOKE_EVENT_TYPE =
  'authority.standing-authorization.revoke' as const;

export const STANDING_AUTHORIZATION_CREATE_EVENT_TYPE =
  'authority.standing-authorization.create' as const;

export type StandingAuthorizationStatus = (typeof STANDING_AUTHORIZATION_STATUSES)[number];

export interface StandingAuthorizationPersistenceDefinition {
  readonly factId: typeof STANDING_AUTHORIZATION_FACT_ID;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface StandingAuthorizationPersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => StoredRows;
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

const grantsTable = 'stendar_authority_standing_authorizations';

const positiveIntegerCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;

const nonemptyCheck = (column: string): string => `(length(${column}) > 0)`;

export const STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS: readonly StandingAuthorizationPersistenceDefinition[] =
  [
    {
      factId: STANDING_AUTHORIZATION_FACT_ID,
      tableName: grantsTable,
      createStatement: `CREATE TABLE IF NOT EXISTS ${grantsTable} (${[
        `id TEXT PRIMARY KEY CHECK ${generatedIdCheck('id', 'sta')}`,
        `sequence INTEGER NOT NULL UNIQUE CHECK ${positiveIntegerCheck('sequence')}`,
        `version INTEGER NOT NULL CHECK ${positiveIntegerCheck('version')}`,
        "subject_kind TEXT NOT NULL CHECK (subject_kind IN ('agent', 'automation'))",
        `subject_id TEXT NOT NULL CHECK ${nonemptyCheck('subject_id')}`,
        `workspace_id TEXT NOT NULL CHECK ${nonemptyCheck('workspace_id')}`,
        `document_json TEXT NOT NULL CHECK ${nonemptyCheck('document_json')}`,
        "document_digest TEXT NOT NULL CHECK (length(document_digest) = 64 AND document_digest NOT GLOB '*[^0-9a-f]*')",
        `status TEXT NOT NULL CHECK (status IN (${sqlList(STANDING_AUTHORIZATION_STATUSES)}))`,
        `accepted_request_id TEXT NOT NULL UNIQUE CHECK ${generatedIdCheck('accepted_request_id', 'ccr')}`,
        `created_by_human_id TEXT NOT NULL CHECK ${nonemptyCheck('created_by_human_id')}`,
        `created_at TEXT NOT NULL CHECK ${nonemptyCheck('created_at')}`,
        'revoked_at TEXT',
        'revoked_by_human_id TEXT',
        "CHECK ((status = 'active' AND revoked_at IS NULL AND revoked_by_human_id IS NULL) OR (status = 'revoked' AND length(revoked_at) > 0 AND length(revoked_by_human_id) > 0))",
      ].join(', ')})`,
    },
  ];

export class StandingAuthorizationStoredFactError extends Data.TaggedError(
  'StandingAuthorizationStoredFactError',
)<{ readonly id: string; readonly cause?: unknown }> {}

interface StoredGrant {
  readonly id: StandingAuthorizationId;
  readonly sequence: number;
  readonly version: number;
  readonly status: StandingAuthorizationStatus;
  readonly document: StandingAuthorizationDocument;
}

export interface SelectedStandingAuthorization {
  readonly id: StandingAuthorizationId;
  readonly version: number;
  readonly document: StandingAuthorizationDocument;
}

export type StandingAuthorizationCommitmentCheck =
  | { readonly kind: 'valid' }
  | { readonly kind: 'revoked' }
  | { readonly kind: 'expired' }
  | { readonly kind: 'version_changed' }
  | { readonly kind: 'no_match' };

export type StandingAuthorizationRevocationResult =
  | { readonly kind: 'revoked'; readonly id: StandingAuthorizationId; readonly version: number }
  | { readonly kind: 'already_revoked'; readonly version: number }
  | { readonly kind: 'version_conflict'; readonly version: number }
  | { readonly kind: 'unknown' };

export interface StandingAuthorizationAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof STANDING_AUTHORIZATION_REVOKE_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly standingAuthorizationId: StandingAuthorizationId;
    readonly version: number;
  };
}

export interface StandingAuthorizationCreateAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof STANDING_AUTHORIZATION_CREATE_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly requestId: string;
    readonly standingAuthorizationId: StandingAuthorizationId;
    readonly version: number;
    readonly documentDigest: string;
  };
}

export const UNKNOWN_REMAINING = { kind: 'unknown', reason: 'LIMITS_UNREADABLE' } as const;

export interface StandingAuthorizationListEntry {
  readonly id: StandingAuthorizationId;
  readonly sequence: number;
  readonly version: number;
  readonly status: StandingAuthorizationStatus | 'expired';
  readonly document: StandingAuthorizationDocument;
  readonly remaining: StandingAuthorizationRemaining | typeof UNKNOWN_REMAINING;
  readonly reservations:
    | readonly {
        readonly actionId: string;
        readonly notional: Decimal;
        readonly count: number;
      }[]
    | null;
}

export interface StandingAuthorizationPageRequest {
  readonly principal: VerifiedPrincipalContext;
  readonly beforeSequence: number | null;
  readonly limit: number;
}

export interface StandingAuthorizationListPage {
  readonly grants: readonly StandingAuthorizationListEntry[];
  readonly nextSequence: number | null;
}

const grantColumns =
  'id, sequence, version, subject_kind, subject_id, workspace_id, document_json, document_digest, status';

const positiveSafeInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const storedRowSchema = z.object({
  id: z
    .string()
    .regex(/^sta_[0-9a-f]{32}$/u)
    .transform(standingAuthorizationId),
  sequence: positiveSafeInteger,
  version: positiveSafeInteger,
  subject_kind: z.string(),
  subject_id: z.string(),
  workspace_id: z.string(),
  document_json: z.string(),
  document_digest: z.string(),
  status: z.enum(STANDING_AUTHORIZATION_STATUSES),
});

const storedFactError = (
  row: StoredColumns,
  cause?: unknown,
): StandingAuthorizationStoredFactError =>
  new StandingAuthorizationStoredFactError({
    id: typeof row.id === 'string' ? row.id : '',
    ...(cause === undefined ? {} : { cause }),
  });

const storedDocument = (row: StoredColumns, json: string): StandingAuthorizationDocument => {
  let value: unknown;
  try {
    value = parseCanonicalJson(json);
  } catch (error) {
    throw storedFactError(row, error);
  }
  const parsed = StandingAuthorizationStoredDocumentSchema.safeParse(value);
  if (!parsed.success) throw storedFactError(row, parsed.error);
  return parsed.data;
};

const grantFromRow = (row: StoredRow) =>
  row.decode('authorization', (row): StoredGrant => {
    const parsed = storedRowSchema.safeParse(row);
    if (!parsed.success) throw storedFactError(row, parsed.error);
    const stored = parsed.data;
    const document = storedDocument(row, stored.document_json);
    if (
      canonicalJsonSha256(document) !== stored.document_digest ||
      document.subject.principalKind !== stored.subject_kind ||
      document.subject.principalId !== stored.subject_id ||
      document.workspaceId !== stored.workspace_id
    ) {
      throw storedFactError(row);
    }
    return {
      id: stored.id,
      sequence: stored.sequence,
      version: stored.version,
      status: stored.status,
      document,
    };
  });

const readGrant = (
  context: TransactionContext,
  access: StandingAuthorizationPersistenceAccess,
  id: StandingAuthorizationId,
): StoredGrant | null => {
  const row = access.queryRows(context, `SELECT ${grantColumns} FROM ${grantsTable} WHERE id = ?`, [
    id,
  ]).first;
  return row === undefined ? null : grantFromRow(row);
};

export const readStandingAuthorization = (
  context: TransactionContext,
  input: {
    readonly access: StandingAuthorizationPersistenceAccess;
    readonly id: StandingAuthorizationId;
  },
): Pick<StoredGrant, 'id' | 'version' | 'status' | 'document'> | null => {
  const grant = readGrant(context, input.access, input.id);
  return grant === null
    ? null
    : { id: grant.id, version: grant.version, status: grant.status, document: grant.document };
};

const grantCapacity = (id: StandingAuthorizationId): Capacity => ({
  kind: 'standing_authorization',
  ref: id,
});

const zeroNotional = parseDecimal('0');

const windowTotalsFor = (
  context: TransactionContext,
  input: {
    readonly access: StandingAuthorizationPersistenceAccess;
    readonly grant: StoredGrant;
    readonly now: number;
    readonly excludeActionId?: string;
  },
): StandingAuthorizationWindowTotals | ClosedLimits => {
  const { rollingNotional, rollingCount } = input.grant.document;
  const totalsOver = (windowMilliseconds: number) =>
    capacityTotals(context, {
      access: input.access,
      capacity: grantCapacity(input.grant.id),
      windowMilliseconds,
      now: input.now,
      ...(input.excludeActionId === undefined ? {} : { excludeActionId: input.excludeActionId }),
    });
  const nothing: StandingAuthorizationWindowTotals = { notional: zeroNotional, count: 0 };
  const byNotional =
    rollingNotional.kind === 'bounded' ? totalsOver(rollingNotional.windowMilliseconds) : nothing;
  if (areClosedLimits(byNotional)) return byNotional;
  const byCount =
    rollingCount.kind === 'bounded' ? totalsOver(rollingCount.windowMilliseconds) : nothing;
  if (areClosedLimits(byCount)) return byCount;
  return { notional: byNotional.notional, count: byCount.count };
};

const expiredAt = (document: StandingAuthorizationDocument, now: number): boolean =>
  document.expiry.kind === 'at' && now >= Date.parse(document.expiry.expiresAt);

export const readMaximumStandingAuthorizationSequence = (
  context: TransactionContext,
  input: { readonly access: StandingAuthorizationPersistenceAccess },
): number =>
  input.access
    .queryRows(context, `SELECT coalesce(max(sequence), 0) AS maximum FROM ${grantsTable}`)
    .only.column('count', 'maximum', z.number().int().nonnegative());

export const activeStandingAuthorizationsWithDocument = (
  context: TransactionContext,
  input: {
    readonly access: StandingAuthorizationPersistenceAccess;
    readonly document: StandingAuthorizationDocument;
    readonly now: number;
    readonly limit: number;
  },
): readonly StandingAuthorizationId[] => {
  const digest = canonicalJsonSha256(canonicalStandingAuthorizationDocument(input.document));
  return input.access
    .queryRows(
      context,
      `SELECT ${grantColumns} FROM ${grantsTable} WHERE status = 'active' AND subject_kind = ? AND subject_id = ? AND workspace_id = ? ORDER BY sequence`,
      [
        input.document.subject.principalKind,
        input.document.subject.principalId,
        input.document.workspaceId,
      ],
    )
    .map((row) => grantFromRow(row))
    .filter(
      (grant) =>
        !expiredAt(grant.document, input.now) &&
        canonicalJsonSha256(canonicalStandingAuthorizationDocument(grant.document)) === digest,
    )
    .slice(0, input.limit)
    .map((grant) => grant.id);
};

export const applyAcceptedStandingAuthorization = (
  context: TransactionContext,
  input: {
    readonly access: StandingAuthorizationPersistenceAccess;
    readonly request: ControlChangeRequest<
      Extract<ControlChangeProposalV2, { readonly kind: 'create_standing_authorization' }>
    >;
    readonly humanId: HumanId;
    readonly recordedAt: string;
    readonly appendAudit: (
      context: TransactionContext,
      record: StandingAuthorizationCreateAuditRecord,
    ) => void;
  },
): void => {
  const { access, request } = input;
  const document = canonicalStandingAuthorizationDocument(request.proposal.document);
  if (document.workspaceId !== request.workspaceId) {
    throw new ControlChangeAcceptanceRejected();
  }
  const id = standingAuthorizationId(`sta_${randomBytes(16).toString('hex')}`);
  const documentDigest = canonicalJsonSha256(document);
  access.execute(
    context,
    `INSERT INTO ${grantsTable} (id, sequence, version, subject_kind, subject_id, workspace_id, document_json, document_digest, status, accepted_request_id, created_by_human_id, created_at, revoked_at, revoked_by_human_id) VALUES (?, ?, 1, ?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, NULL)`,
    [
      id,
      readMaximumStandingAuthorizationSequence(context, { access }) + 1,
      document.subject.principalKind,
      document.subject.principalId,
      document.workspaceId,
      canonicalJsonStringify(document),
      documentDigest,
      request.id,
      input.humanId,
      input.recordedAt,
    ],
  );
  input.appendAudit(context, {
    id: `authority-standing-authorization-create-${id}`,
    recordedAt: input.recordedAt,
    scope: document.workspaceId,
    eventType: STANDING_AUTHORIZATION_CREATE_EVENT_TYPE,
    actorId: input.humanId,
    evidence: { requestId: request.id, standingAuthorizationId: id, version: 1, documentDigest },
  });
};

export const grantCapacityRequest = (input: {
  readonly grant: Pick<SelectedStandingAuthorization, 'id' | 'document'>;
  readonly facts: EffectFacts;
}): ReservationRequest => {
  const { rollingNotional, rollingCount } = input.grant.document;
  return {
    capacity: grantCapacity(input.grant.id),
    notional: input.facts.worstCaseNotional,
    count: input.facts.count,
    ...(rollingNotional.kind === 'bounded'
      ? {
          notionalLimit: {
            limit: rollingNotional.amount,
            windowMilliseconds: rollingNotional.windowMilliseconds,
          },
        }
      : {}),
    ...(rollingCount.kind === 'bounded'
      ? {
          countLimit: {
            limit: rollingCount.count,
            windowMilliseconds: rollingCount.windowMilliseconds,
          },
        }
      : {}),
  };
};

interface GrantSearch {
  readonly access: StandingAuthorizationPersistenceAccess;
  readonly facts: EffectFacts;
  readonly proposer: StandingAuthorizationSubject;
  readonly coverageCutoff: number;
  readonly now: number;
}

const matchingGrants = (
  context: TransactionContext,
  { access, facts, proposer, coverageCutoff, now }: GrantSearch,
): readonly StoredGrant[] => {
  if (!Number.isSafeInteger(coverageCutoff) || coverageCutoff < 0) {
    throw new TypeError('standing authorization coverage cutoff must be a non-negative integer');
  }
  return access
    .queryRows(
      context,
      `SELECT ${grantColumns} FROM ${grantsTable} WHERE status = 'active' AND sequence <= ? AND subject_kind = ? AND subject_id = ? ORDER BY sequence`,
      [coverageCutoff, proposer.principalKind, proposer.principalId],
    )
    .map((row) => grantFromRow(row))
    .filter(
      ({ document }) =>
        matchStandingAuthorization({ document, facts, proposer, now }).kind === 'match',
    );
};

export const matchesStandingAuthorization = (
  context: TransactionContext,
  search: GrantSearch,
): boolean => matchingGrants(context, search).length > 0;

export const selectStandingAuthorization = (
  context: TransactionContext,
  input: GrantSearch & {
    readonly excludeIds: readonly StandingAuthorizationId[];
    readonly excludeActionId?: string;
  },
): SelectedStandingAuthorization | ClosedLimits | null => {
  const { access, facts, now } = input;
  const excluded = new Set<string>(input.excludeIds);
  const matching = matchingGrants(context, input).filter(({ id }) => !excluded.has(id));
  if (matching.length === 0) return null;
  const closed = readClosedLimits(context, { access });
  if (closed !== null) return closed;
  const candidates = matching.flatMap((grant) => {
    const totals = windowTotalsFor(context, {
      access,
      grant,
      now,
      ...(input.excludeActionId === undefined ? {} : { excludeActionId: input.excludeActionId }),
    });
    return !areClosedLimits(totals) && isSufficient({ document: grant.document, totals, facts })
      ? [{ ...grant, remaining: remainingCapacity({ document: grant.document, totals }) }]
      : [];
  });
  const selected = selectNarrowest(candidates);
  return selected === null
    ? null
    : { id: selected.id, version: selected.version, document: selected.document };
};

export const checkStandingAuthorizationForCommitment = (
  context: TransactionContext,
  input: {
    readonly access: StandingAuthorizationPersistenceAccess;
    readonly id: StandingAuthorizationId;
    readonly version: number;
    readonly facts: EffectFacts;
    readonly proposer: StandingAuthorizationSubject;
    readonly now: number;
  },
): StandingAuthorizationCommitmentCheck => {
  const grant = readGrant(context, input.access, input.id);
  if (grant === null) return { kind: 'no_match' };
  if (grant.status === 'revoked') return { kind: 'revoked' };
  if (grant.version !== input.version) return { kind: 'version_changed' };
  if (expiredAt(grant.document, input.now)) return { kind: 'expired' };
  const match = matchStandingAuthorization({
    document: grant.document,
    facts: input.facts,
    proposer: input.proposer,
    now: input.now,
  });
  return match.kind === 'match' ? { kind: 'valid' } : { kind: 'no_match' };
};

const recordedAtSchema = z.iso.datetime({ offset: true });

export const revokeStandingAuthorization = (
  context: TransactionContext,
  input: {
    readonly access: StandingAuthorizationPersistenceAccess;
    readonly id: StandingAuthorizationId;
    readonly expectedVersion: number;
    readonly humanId: HumanId;
    readonly recordedAt: string;
    readonly appendAudit: (
      context: TransactionContext,
      record: StandingAuthorizationAuditRecord,
    ) => void;
  },
): StandingAuthorizationRevocationResult => {
  if (!recordedAtSchema.safeParse(input.recordedAt).success) {
    throw new TypeError('standing authorization revocation time must be an offset datetime');
  }
  const grant = readGrant(context, input.access, input.id);
  if (grant === null) return { kind: 'unknown' };
  if (grant.status === 'revoked') return { kind: 'already_revoked', version: grant.version };
  if (grant.version !== input.expectedVersion) {
    return { kind: 'version_conflict', version: grant.version };
  }
  const version = grant.version + 1;
  input.access.execute(
    context,
    `UPDATE ${grantsTable} SET status = 'revoked', version = ?, revoked_at = ?, revoked_by_human_id = ? WHERE id = ? AND status = 'active' AND version = ?`,
    [version, input.recordedAt, input.humanId, grant.id, grant.version],
  );
  input.appendAudit(context, {
    id: `authority-standing-authorization-revoke-${grant.id}-${String(version)}`,
    recordedAt: input.recordedAt,
    scope: grant.document.workspaceId,
    eventType: STANDING_AUTHORIZATION_REVOKE_EVENT_TYPE,
    actorId: input.humanId,
    evidence: { standingAuthorizationId: grant.id, version },
  });
  return { kind: 'revoked', id: grant.id, version };
};

export const listStandingAuthorizationsForPrincipal = (
  context: TransactionContext,
  input: StandingAuthorizationPageRequest & {
    readonly access: StandingAuthorizationPersistenceAccess;
    readonly now: number;
  },
): StandingAuthorizationListPage => {
  const { access, principal, now, beforeSequence, limit } = input;
  const keyset = 'AND (? IS NULL OR sequence < ?) ORDER BY sequence DESC LIMIT ?';
  const rows =
    principal.kind === 'human-session'
      ? access.queryRows(
          context,
          `SELECT ${grantColumns} FROM ${grantsTable} WHERE workspace_id = ? ${keyset}`,
          [principal.workspaceId, beforeSequence, beforeSequence, limit + 1],
        )
      : access.queryRows(
          context,
          `SELECT ${grantColumns} FROM ${grantsTable} WHERE workspace_id = ? AND subject_kind = ? AND subject_id = ? ${keyset}`,
          [
            principal.workspaceId,
            principal.principalKind,
            principal.principalId,
            beforeSequence,
            beforeSequence,
            limit + 1,
          ],
        );
  const grants = rows
    .map((row) => row)
    .slice(0, limit)
    .map(grantFromRow)
    .map((grant): StandingAuthorizationListEntry => {
      const totals = windowTotalsFor(context, { access, grant, now });
      const active = listActiveReservationsForCapacity(context, {
        access,
        capacity: grantCapacity(grant.id),
      });
      return {
        id: grant.id,
        sequence: grant.sequence,
        version: grant.version,
        status:
          grant.status === 'active' && expiredAt(grant.document, now) ? 'expired' : grant.status,
        document: grant.document,
        remaining: areClosedLimits(totals)
          ? UNKNOWN_REMAINING
          : remainingCapacity({ document: grant.document, totals }),
        reservations: areClosedLimits(active)
          ? null
          : active.map((reservation) => ({
              actionId: reservation.actionId,
              notional: reservation.notional,
              count: reservation.count,
            })),
      };
    });
  return {
    grants,
    nextSequence: rows.length > limit ? (grants.at(-1)?.sequence ?? null) : null,
  };
};
