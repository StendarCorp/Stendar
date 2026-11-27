import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import type { AuditRecordInput } from '../audit/index.js';
import { canonicalJsonSha256 } from '../contracts/index.js';
import { DEFAULT_WORKSPACE_ID, humanId, type HumanId } from '../identity/index.js';
import { StorageTransactionError, type TransactionContext } from '../resources/index.js';
import type { ProductDatabaseResource } from '../resources/index.js';
import {
  ACKNOWLEDGMENT_AUDIT_EVENT_TYPE,
  ACKNOWLEDGMENT_KINDS,
  acknowledgmentId,
  GovernanceAcknowledgmentInputError,
  GovernanceAcknowledgmentStateError,
  type AcknowledgmentId,
  type AcknowledgmentKind,
  type AcknowledgmentRecord,
  type GovernanceAcknowledgmentRecords,
  type PassphraseWarningKind,
  type RecordAcknowledgmentInput,
} from './index.js';

export const GOVERNANCE_ACKNOWLEDGMENT_FACT_ID = 'governance.acknowledgment-records' as const;

const maximumRevisionBytes = 256;
const maximumAttemptIdCharacters = 128;
const maximumTimestampBytes = 64;
const textEncoder = new TextEncoder();
const kindList = ACKNOWLEDGMENT_KINDS.map((kind) => `'${kind}'`).join(', ');

export interface GovernancePersistenceDefinition {
  readonly factId: typeof GOVERNANCE_ACKNOWLEDGMENT_FACT_ID;
  readonly tableName: string;
  readonly createStatement: string;
}

export const GOVERNANCE_PERSISTENCE_DEFINITIONS: readonly GovernancePersistenceDefinition[] = [
  {
    factId: GOVERNANCE_ACKNOWLEDGMENT_FACT_ID,
    tableName: 'stendar_governance_acknowledgments',
    createStatement: `CREATE TABLE IF NOT EXISTS stendar_governance_acknowledgments (id TEXT PRIMARY KEY, human_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN (${kindList})), subject_digest TEXT NOT NULL CHECK (length(subject_digest) = 64 AND subject_digest NOT GLOB '*[^0-9a-f]*'), recorded_at TEXT NOT NULL, audit_ordinal INTEGER NOT NULL CHECK (audit_ordinal > 0))`,
  },
  {
    factId: GOVERNANCE_ACKNOWLEDGMENT_FACT_ID,
    tableName: 'stendar_governance_acknowledgments_human',
    createStatement:
      'CREATE INDEX IF NOT EXISTS stendar_governance_acknowledgments_human ON stendar_governance_acknowledgments (human_id, audit_ordinal, id)',
  },
];

export interface GovernancePersistenceAccess {
  readonly queryRows: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => readonly Readonly<Record<string, unknown>>[];
  readonly execute: (
    context: TransactionContext,
    sql: string,
    parameters?: readonly unknown[],
  ) => void;
}

export type AcknowledgmentAuditWriter = (
  context: TransactionContext,
  record: AuditRecordInput,
) => number;

const inputError = (
  field: GovernanceAcknowledgmentInputError['field'],
): GovernanceAcknowledgmentInputError => new GovernanceAcknowledgmentInputError({ field });

const printableText = (value: unknown, maximumBytes: number): string | undefined => {
  if (typeof value !== 'string' || value.length === 0 || /[\u0000-\u001f\u007f]/u.test(value)) {
    return undefined;
  }
  if (textEncoder.encode(value).byteLength > maximumBytes) return undefined;
  return value;
};

const dataRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const entries: [string, unknown][] = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor === undefined || descriptor.enumerable !== true || !('value' in descriptor)) {
      return undefined;
    }
    entries.push([key, descriptor.value]);
  }
  return Object.fromEntries(entries);
};

const sameKeys = (value: Readonly<Record<string, unknown>>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => actual.includes(key));
};

const parseWarningKinds = (value: unknown): readonly PassphraseWarningKind[] => {
  if (!Array.isArray(value)) throw inputError('subject');
  const keys = Reflect.ownKeys(value);
  if (
    keys.some(
      (key) => key !== 'length' && (typeof key !== 'string' || !/^(0|[1-9]\d*)$/u.test(key)),
    )
  ) {
    throw inputError('subject');
  }
  if (value.length === 0 || value.length > 2) throw inputError('subject');
  const kinds: PassphraseWarningKind[] = [];
  for (let index = 0; index < value.length; index += 1) {
    if (!Object.hasOwn(value, index)) throw inputError('subject');
    const descriptor = Object.getOwnPropertyDescriptor(value, index);
    if (descriptor === undefined || !('value' in descriptor)) throw inputError('subject');
    const kind: unknown = descriptor.value;
    if (kind !== 'short' && kind !== 'common') throw inputError('subject');
    kinds.push(kind);
  }
  if (new Set(kinds).size !== kinds.length) throw inputError('subject');
  return [...kinds].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
};

const parseSubject = (
  value: unknown,
): { readonly kind: AcknowledgmentKind; readonly digest: string } => {
  const record = dataRecord(value);
  if (record === undefined) throw inputError('subject');
  if (
    record.kind === 'setup_authority_disclosure' &&
    sameKeys(record, ['kind', 'explanationTextRevision'])
  ) {
    const revision = printableText(record.explanationTextRevision, maximumRevisionBytes);
    if (revision === undefined) throw inputError('subject');
    return { kind: 'setup_authority_disclosure', digest: canonicalJsonSha256(revision) };
  }
  if (
    record.kind === 'passphrase_strength_override' &&
    sameKeys(record, ['kind', 'warningKinds'])
  ) {
    const warningKinds = parseWarningKinds(record.warningKinds);
    return { kind: 'passphrase_strength_override', digest: canonicalJsonSha256(warningKinds) };
  }
  if (
    record.kind === 'recovery_codes_declined' &&
    sameKeys(record, ['kind', 'enrollmentAttemptId'])
  ) {
    const enrollmentAttemptId = printableText(
      record.enrollmentAttemptId,
      maximumAttemptIdCharacters * 4,
    );
    if (
      enrollmentAttemptId === undefined ||
      enrollmentAttemptId.length > maximumAttemptIdCharacters
    ) {
      throw inputError('subject');
    }
    return { kind: 'recovery_codes_declined', digest: canonicalJsonSha256(enrollmentAttemptId) };
  }
  throw inputError('subject');
};

const parseDraft = (
  input: RecordAcknowledgmentInput,
): {
  readonly id: AcknowledgmentId;
  readonly humanId: HumanId;
  readonly kind: AcknowledgmentKind;
  readonly subjectDigest: string;
  readonly recordedAt: string;
} => {
  let id: AcknowledgmentId;
  try {
    if (typeof input.id !== 'string') throw inputError('id');
    id = acknowledgmentId(input.id);
  } catch (cause) {
    if (cause instanceof GovernanceAcknowledgmentInputError) throw cause;
    if (cause instanceof TypeError) throw inputError('id');
    throw cause;
  }
  let parsedHumanId: HumanId;
  try {
    if (typeof input.humanId !== 'string') throw inputError('humanId');
    parsedHumanId = humanId(input.humanId);
  } catch (cause) {
    if (cause instanceof GovernanceAcknowledgmentInputError) throw cause;
    if (cause instanceof TypeError) throw inputError('humanId');
    throw cause;
  }
  const recordedAt = printableText(input.recordedAt, maximumTimestampBytes);
  if (recordedAt === undefined || !Number.isFinite(Date.parse(recordedAt))) {
    throw inputError('recordedAt');
  }
  const subject = parseSubject(input.subject);
  return {
    id,
    humanId: parsedHumanId,
    kind: subject.kind,
    subjectDigest: subject.digest,
    recordedAt,
  };
};

const stateError = (id: string): GovernanceAcknowledgmentStateError =>
  new GovernanceAcknowledgmentStateError({ id });

const parseStoredRow = (row: Readonly<Record<string, unknown>>): AcknowledgmentRecord => {
  const rawId = typeof row.id === 'string' ? row.id : '';
  let id: AcknowledgmentId;
  let parsedHumanId: HumanId;
  try {
    if (typeof row.id !== 'string') throw stateError(rawId);
    id = acknowledgmentId(row.id);
  } catch (cause) {
    if (cause instanceof GovernanceAcknowledgmentStateError) throw cause;
    throw stateError(rawId);
  }
  try {
    if (typeof row.human_id !== 'string') throw stateError(id);
    parsedHumanId = humanId(row.human_id);
  } catch (cause) {
    if (cause instanceof GovernanceAcknowledgmentStateError) throw cause;
    throw stateError(id);
  }
  if (
    row.kind !== 'setup_authority_disclosure' &&
    row.kind !== 'passphrase_strength_override' &&
    row.kind !== 'recovery_codes_declined'
  ) {
    throw stateError(id);
  }
  if (typeof row.subject_digest !== 'string' || !/^[0-9a-f]{64}$/u.test(row.subject_digest)) {
    throw stateError(id);
  }
  if (
    typeof row.recorded_at !== 'string' ||
    textEncoder.encode(row.recorded_at).byteLength > maximumTimestampBytes ||
    !Number.isFinite(Date.parse(row.recorded_at))
  ) {
    throw stateError(id);
  }
  if (!Number.isSafeInteger(row.audit_ordinal) || Number(row.audit_ordinal) < 1) {
    throw stateError(id);
  }
  return {
    id,
    humanId: parsedHumanId,
    kind: row.kind,
    subjectDigest: row.subject_digest,
    recordedAt: row.recorded_at,
    auditOrdinal: Number(row.audit_ordinal),
  };
};

const acknowledgmentColumns = 'id, human_id, kind, subject_digest, recorded_at, audit_ordinal';

export const commitEnrollmentAcknowledgments = (
  context: TransactionContext,
  input: {
    readonly access: GovernancePersistenceAccess;
    readonly appendAudit: AcknowledgmentAuditWriter;
    readonly acknowledgments: readonly RecordAcknowledgmentInput[];
  },
): void => {
  if (input.acknowledgments.length === 0) throw inputError('acknowledgments');
  for (const acknowledgment of input.acknowledgments) {
    recordAcknowledgment(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      acknowledgment,
    });
  }
};

export const recordAcknowledgment = (
  context: TransactionContext,
  input: {
    readonly access: GovernancePersistenceAccess;
    readonly appendAudit: AcknowledgmentAuditWriter;
    readonly acknowledgment: RecordAcknowledgmentInput;
  },
): void => {
  const draft = parseDraft(input.acknowledgment);
  const auditOrdinal = input.appendAudit(context, {
    id: `aud_${randomBytes(16).toString('hex')}`,
    recordedAt: draft.recordedAt,
    scope: DEFAULT_WORKSPACE_ID,
    eventType: ACKNOWLEDGMENT_AUDIT_EVENT_TYPE,
    actorId: draft.humanId,
    evidence: {
      acknowledgmentId: draft.id,
      kind: draft.kind,
      subjectDigest: draft.subjectDigest,
    },
  });
  input.access.execute(
    context,
    `INSERT INTO stendar_governance_acknowledgments (${acknowledgmentColumns}) VALUES (?, ?, ?, ?, ?, ?)`,
    [draft.id, draft.humanId, draft.kind, draft.subjectDigest, draft.recordedAt, auditOrdinal],
  );
};

const normalizeReadError = (
  cause: unknown,
):
  | GovernanceAcknowledgmentInputError
  | GovernanceAcknowledgmentStateError
  | StorageTransactionError => {
  if (
    cause instanceof GovernanceAcknowledgmentInputError ||
    cause instanceof GovernanceAcknowledgmentStateError ||
    cause instanceof StorageTransactionError
  ) {
    return cause;
  }
  return new StorageTransactionError({ kind: 'operation-failed', cause });
};

const readById = (
  context: TransactionContext,
  access: GovernancePersistenceAccess,
  id: unknown,
): AcknowledgmentRecord | null => {
  if (typeof id !== 'string') throw inputError('id');
  let parsedId: AcknowledgmentId;
  try {
    parsedId = acknowledgmentId(id);
  } catch (cause) {
    if (cause instanceof TypeError) throw inputError('id');
    throw cause;
  }
  const rows = access.queryRows(
    context,
    `SELECT ${acknowledgmentColumns} FROM stendar_governance_acknowledgments WHERE id = ?`,
    [parsedId],
  );
  const row = rows[0];
  if (row === undefined) return null;
  if (rows.length !== 1) throw stateError(parsedId);
  return parseStoredRow(row);
};

const listByHuman = (
  context: TransactionContext,
  access: GovernancePersistenceAccess,
  human: unknown,
): readonly AcknowledgmentRecord[] => {
  if (typeof human !== 'string') throw inputError('humanId');
  let parsedHumanId: HumanId;
  try {
    parsedHumanId = humanId(human);
  } catch (cause) {
    if (cause instanceof TypeError) throw inputError('humanId');
    throw cause;
  }
  return access
    .queryRows(
      context,
      `SELECT ${acknowledgmentColumns} FROM stendar_governance_acknowledgments WHERE human_id = ? ORDER BY audit_ordinal ASC, id ASC`,
      [parsedHumanId],
    )
    .map((row) => parseStoredRow(row));
};

export const makeGovernanceAcknowledgmentRecords = (input: {
  readonly resource: ProductDatabaseResource;
  readonly access: GovernancePersistenceAccess;
  readonly appendAudit: AcknowledgmentAuditWriter;
}): GovernanceAcknowledgmentRecords => ({
  recordAcknowledgment: (context, acknowledgment) => {
    recordAcknowledgment(context, {
      access: input.access,
      appendAudit: input.appendAudit,
      acknowledgment,
    });
  },
  readAcknowledgment: (id) =>
    input.resource.read((context) =>
      Effect.try({
        try: () => readById(context, input.access, id),
        catch: normalizeReadError,
      }),
    ),
  listAcknowledgments: (human) =>
    input.resource.read((context) =>
      Effect.try({
        try: () => listByHuman(context, input.access, human),
        catch: normalizeReadError,
      }),
    ),
});
