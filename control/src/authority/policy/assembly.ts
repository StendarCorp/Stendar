import { z } from 'zod';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseCanonicalJson,
} from '../../contracts/index.js';
import { DEFAULT_WORKSPACE_ID, type HumanId } from '../../identity/index.js';
import {
  StoredFactError,
  type StoredRow,
  type StoredRows,
  type TransactionContext,
} from '../../resources/index.js';
import type { ControlChangeProposalV2, ControlChangeRequest } from '../control-changes/index.js';
import { ControlChangeAcceptanceRejected } from '../decisions/assembly.js';
import {
  BUILT_IN_POLICY_REVISION,
  PolicyRevisionDocumentSchema,
  type PolicyRevisionDocument,
} from './index.js';

export const POLICY_REVISIONS_FACT_ID = 'authority.policy-revisions' as const;

export const POLICY_REVISION_CREATE_EVENT_TYPE = 'authority.policy-revision.create' as const;

const revisionsTable = 'stendar_authority_policy_revisions';
const activeTable = 'stendar_authority_active_policy';

export const POLICY_PERSISTENCE_DEFINITIONS = [
  {
    factId: POLICY_REVISIONS_FACT_ID,
    tableName: revisionsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${revisionsTable} (revision INTEGER PRIMARY KEY CHECK (revision > 1), document_json TEXT NOT NULL, document_digest TEXT NOT NULL CHECK (length(document_digest) = 64 AND document_digest NOT GLOB '*[^0-9a-f]*'), accepted_request_id TEXT NOT NULL, accepted_by_human_id TEXT NOT NULL, recorded_at TEXT NOT NULL)`,
  },
  {
    factId: POLICY_REVISIONS_FACT_ID,
    tableName: activeTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${activeTable} (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), revision INTEGER NOT NULL REFERENCES ${revisionsTable} (revision))`,
  },
] as const;

export interface PolicyPersistenceAccess {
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

export type PolicyRevisionContent = typeof BUILT_IN_POLICY_REVISION.document;

export interface ActivePolicy {
  readonly revision: number;
  readonly document: PolicyRevisionContent;
}

export interface PolicyRevisionAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof POLICY_REVISION_CREATE_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly requestId: string;
    readonly revision: number;
    readonly documentDigest: string;
  };
}

export class PolicyChangeRejected extends ControlChangeAcceptanceRejected {
  constructor() {
    super('policy change rejected');
    this.name = 'PolicyChangeRejected';
  }
}

const revisionOfRow = (row: StoredRow) =>
  row.column('policy', 'revision', z.number().int().gt(BUILT_IN_POLICY_REVISION.revision));

const documentFromRow = (row: StoredRow) =>
  row.decode('policy', (row): PolicyRevisionDocument => {
    if (typeof row.document_json !== 'string' || typeof row.document_digest !== 'string') {
      throw new StoredFactError({ message: 'invalid stored policy revision' });
    }
    let document: unknown;
    try {
      document = parseCanonicalJson(row.document_json);
    } catch {
      throw new StoredFactError({ message: 'invalid stored policy revision' });
    }
    const parsed = PolicyRevisionDocumentSchema.safeParse(document);
    if (!parsed.success || canonicalJsonSha256(parsed.data) !== row.document_digest) {
      throw new StoredFactError({ message: 'invalid stored policy revision' });
    }
    return parsed.data;
  });

const activeRow = (context: TransactionContext, access: PolicyPersistenceAccess) =>
  access.queryRows(
    context,
    `SELECT newest.revision, newest.document_json, newest.document_digest FROM (SELECT max(revision) AS revision FROM (SELECT revision FROM ${activeTable} UNION ALL SELECT revision FROM ${revisionsTable})) AS known LEFT JOIN ${revisionsTable} AS newest ON newest.revision = known.revision AND newest.revision = (SELECT revision FROM ${activeTable}) WHERE known.revision IS NOT NULL`,
  ).atMostOne;

const activeRevision = (context: TransactionContext, access: PolicyPersistenceAccess): number => {
  const row = activeRow(context, access);
  return row === undefined ? BUILT_IN_POLICY_REVISION.revision : revisionOfRow(row);
};

export const readActivePolicy = (
  context: TransactionContext,
  input: { readonly access: PolicyPersistenceAccess },
): ActivePolicy => {
  const row = activeRow(context, input.access);
  if (row === undefined) return BUILT_IN_POLICY_REVISION;
  return { revision: revisionOfRow(row), document: documentFromRow(row) };
};

export const readPolicyRevision = (
  context: TransactionContext,
  input: { readonly access: PolicyPersistenceAccess; readonly revision: number },
): PolicyRevisionContent | null => {
  if (input.revision === BUILT_IN_POLICY_REVISION.revision) {
    return BUILT_IN_POLICY_REVISION.document;
  }
  if (!Number.isSafeInteger(input.revision) || input.revision < BUILT_IN_POLICY_REVISION.revision) {
    return null;
  }
  const row = input.access.queryRows(
    context,
    `SELECT revision, document_json, document_digest FROM ${revisionsTable} WHERE revision = ?`,
    [input.revision],
  ).first;
  return row === undefined ? null : documentFromRow(row);
};

export const applyAcceptedPolicyChange = (
  context: TransactionContext,
  input: {
    readonly access: PolicyPersistenceAccess;
    readonly request: ControlChangeRequest<
      Extract<ControlChangeProposalV2, { readonly kind: 'change_policy' }>
    >;
    readonly humanId: HumanId;
    readonly recordedAt: string;
    readonly appendAudit: (context: TransactionContext, record: PolicyRevisionAuditRecord) => void;
  },
): void => {
  const { expectedRevision, document } = input.request.proposal;
  const current = activeRevision(context, input.access);
  if (expectedRevision !== current) throw new PolicyChangeRejected();
  const next = current + 1;
  const documentDigest = canonicalJsonSha256(document);
  input.access.execute(
    context,
    `INSERT INTO ${revisionsTable} (revision, document_json, document_digest, accepted_request_id, accepted_by_human_id, recorded_at) VALUES (?, ?, ?, ?, ?, ?)`,
    [
      next,
      canonicalJsonStringify(document),
      documentDigest,
      input.request.id,
      input.humanId,
      input.recordedAt,
    ],
  );
  input.access.execute(
    context,
    `INSERT INTO ${activeTable} (singleton, revision) VALUES (1, ?) ON CONFLICT (singleton) DO UPDATE SET revision = excluded.revision`,
    [next],
  );
  input.appendAudit(context, {
    id: `authority-policy-revision-create-${String(next)}`,
    recordedAt: input.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: POLICY_REVISION_CREATE_EVENT_TYPE,
    actorId: input.humanId,
    evidence: { requestId: input.request.id, revision: next, documentDigest },
  });
};
