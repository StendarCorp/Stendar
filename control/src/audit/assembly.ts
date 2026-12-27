import { createHash, createPublicKey, verify } from 'node:crypto';
import { chmod, lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { SECRET_FORMS } from '@stendar/core/secret-forms';
import { Effect, Semaphore } from 'effect';
import { z } from 'zod';
import {
  canonicalJsonBytes,
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseCanonicalJson,
  parseJsonAnySpelling,
  RefusedValueError,
} from '../contracts/index.js';
import {
  attemptRead,
  ResourceUnavailable,
  StorageTransactionError,
  type StoredColumns,
  damaged,
  type StoredRow,
  type StoredRows,
} from '../resources/index.js';
import { replaceStateFile, requireReplaced } from '../resources/state-file.js';
import type {
  ProductDatabaseResource,
  ProtectedSecretCustodyResource,
  TransactionContext,
} from '../resources/index.js';
import {
  AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX,
  AuditEvidenceManifestBodySchema,
  AuditEvidenceManifestSchema,
  AuditExportError,
  AuditExportForbidden,
  AUDIT_CHAIN_RECOVERY_EVENT,
  AUDIT_CHAIN_RECOVERY_ID,
  AUDIT_FACT_IDS,
  AuditChainRecoverySchema,
  AuditInputError,
  AuditStateError,
  EvidenceSigningLineageMissing,
  EvidenceSigningRotationUnsupported,
  selectDisclosedAuditRecords,
  AUDIT_EXPORT_DIRECTORY_NAME,
} from './index.js';
import type {
  AuditChainRecovery,
  AuditEvidenceManifest,
  AuditEvidenceManifestBody,
  AuditExportDirectory,
  AuditPersistence,
  AuditExportRow,
  AuditExportSink,
  AuditHeldValue,
  AuditReadRequest,
  AuditReadResult,
  DisclosedAuditReadResult,
  AuditRecord,
  DisclosedAuditReadRequest,
  AuditRecordId,
  AuditRecordInput,
  AuditRecordKind,
  AuditRecordReference,
  AuditRecoveryReference,
  AuditService,
  AuditVerificationBreakKind,
  AuditVerificationResult,
  EvidenceSigningLineageRecord,
  SignedAuditExport,
} from './index.js';
export { AUDIT_FACT_IDS } from './index.js';

const auditPageSize = 200;
const auditRecordProjection =
  'id, ordinal, kind, recorded_at, scope, event_type, evidence_json, previous_hash, record_hash, actor_id, subject_credential_ids_json';
const maximumIdentifierBytes = 256;
const maximumTimestampBytes = 64;
const maximumEvidenceBytes = 65_536;
const maximumEvidenceDepth = 32;
const maximumEvidenceNodes = 10_000;
const textEncoder = new TextEncoder();

export interface AuditPersistenceDefinition {
  readonly factId: (typeof AUDIT_FACT_IDS)[keyof typeof AUDIT_FACT_IDS];
  readonly tableName: string;
  readonly createStatement: string;
}

export const AUDIT_PERSISTENCE_DEFINITIONS: readonly AuditPersistenceDefinition[] = [
  {
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_audit_chain_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), next_ordinal INTEGER NOT NULL CHECK (next_ordinal > 0), head_hash TEXT)',
    factId: AUDIT_FACT_IDS.chainRecords,
    tableName: 'stendar_audit_chain_state',
  },
  {
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_audit_records (id TEXT PRIMARY KEY, ordinal INTEGER NOT NULL UNIQUE CHECK (ordinal > 0), kind TEXT NOT NULL CHECK (kind IN ('transactional', 'informational')), recorded_at TEXT NOT NULL, scope TEXT NOT NULL, event_type TEXT NOT NULL, evidence_json TEXT NOT NULL, previous_hash TEXT, record_hash TEXT NOT NULL, actor_id TEXT, subject_credential_ids_json TEXT NOT NULL DEFAULT '[]')",
    factId: AUDIT_FACT_IDS.chainRecords,
    tableName: 'stendar_audit_records',
  },
  {
    createStatement:
      'CREATE INDEX IF NOT EXISTS stendar_audit_records_scope_ordinal ON stendar_audit_records (scope, ordinal)',
    factId: AUDIT_FACT_IDS.chainRecords,
    tableName: 'stendar_audit_records_scope_ordinal',
  },
  {
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_audit_evidence_signing_lineage (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), key_id TEXT NOT NULL, purpose TEXT NOT NULL CHECK (purpose = 'evidence-signing'), generation INTEGER NOT NULL CHECK (generation = 1), created_at TEXT NOT NULL, public_key_pem TEXT NOT NULL)",
    factId: AUDIT_FACT_IDS.evidenceSigningLineage,
    tableName: 'stendar_audit_evidence_signing_lineage',
  },
  {
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_audit_evidence_manifests (manifest_id TEXT PRIMARY KEY, scope TEXT NOT NULL, manifest_json TEXT NOT NULL)',
    factId: AUDIT_FACT_IDS.evidenceManifests,
    tableName: 'stendar_audit_evidence_manifests',
  },
  {
    createStatement:
      'CREATE INDEX IF NOT EXISTS stendar_audit_evidence_manifests_scope ON stendar_audit_evidence_manifests (scope, manifest_id)',
    factId: AUDIT_FACT_IDS.evidenceManifests,
    tableName: 'stendar_audit_evidence_manifests_scope',
  },
];

export interface AuditPersistenceAccess {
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

export interface AppendAuditRecordInput {
  readonly persistence: AuditPersistence;
  readonly record: AuditRecordInput;
}

const isAuditRecordId = (value: string): value is AuditRecordId =>
  value.length > 0 && textEncoder.encode(value).byteLength <= maximumIdentifierBytes;

const rowString = (
  value: unknown,
  field: 'id' | 'recordedAt' | 'scope' | 'eventType' | 'attribution',
): string => {
  if (typeof value !== 'string') {
    throw new AuditInputError({ field });
  }
  return value;
};

const nonemptyString = (
  value: unknown,
  field: 'id' | 'recordedAt' | 'scope' | 'eventType' | 'lineage' | 'export' | 'attribution',
  maximumBytes = maximumIdentifierBytes,
): string => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    !value.isWellFormed() ||
    textEncoder.encode(value).byteLength > maximumBytes
  ) {
    throw new AuditInputError({ field });
  }
  return value;
};

const validateJsonValue = (
  value: unknown,
  ancestors: ReadonlySet<object>,
  depth: number,
  nodes: { count: number },
): void => {
  nodes.count += 1;
  if (depth > maximumEvidenceDepth || nodes.count > maximumEvidenceNodes) {
    throw new AuditInputError({ field: 'evidence' });
  }
  if (
    value === null ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value) && !Object.is(value, -0))
  ) {
    return;
  }
  if (typeof value === 'string') {
    if (textEncoder.encode(value).byteLength > maximumEvidenceBytes) {
      throw new AuditInputError({ field: 'evidence' });
    }
    return;
  }
  if (typeof value !== 'object') {
    throw new AuditInputError({ field: 'evidence' });
  }
  if (ancestors.has(value)) {
    throw new AuditInputError({ field: 'evidence' });
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    throw new AuditInputError({ field: 'evidence' });
  }
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(value);
  if (Array.isArray(value)) {
    if (value.length > maximumEvidenceNodes) {
      throw new AuditInputError({ field: 'evidence' });
    }
    const keys = Reflect.ownKeys(value);
    if (
      keys.some(
        (key) =>
          typeof key !== 'string' ||
          (key !== 'length' && !/^(0|[1-9]\d*)$/u.test(key)) ||
          (key !== 'length' &&
            (Object.getOwnPropertyDescriptor(value, key)?.enumerable !== true ||
              !('value' in Object.getOwnPropertyDescriptor(value, key)!))),
      )
    ) {
      throw new AuditInputError({ field: 'evidence' });
    }
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(value, index)) {
        throw new AuditInputError({ field: 'evidence' });
      }
      validateJsonValue(value[index], nextAncestors, depth + 1, nodes);
    }
    return;
  }
  const keys = Reflect.ownKeys(value);
  if (keys.length > maximumEvidenceNodes) {
    throw new AuditInputError({ field: 'evidence' });
  }
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== 'string' ||
      textEncoder.encode(key).byteLength > maximumIdentifierBytes ||
      descriptor === undefined ||
      descriptor.enumerable !== true ||
      !('value' in descriptor)
    ) {
      throw new AuditInputError({ field: 'evidence' });
    }
    validateJsonValue(descriptor.value, nextAncestors, depth + 1, nodes);
  }
};

const parseEvidence = (value: unknown): { readonly json: string; readonly value: unknown } => {
  validateJsonValue(value, new Set(), 0, { count: 0 });
  let json: string;
  try {
    json = canonicalJsonStringify(value);
  } catch {
    throw new AuditInputError({ field: 'evidence' });
  }
  if (json === undefined) {
    throw new AuditInputError({ field: 'evidence' });
  }
  if (textEncoder.encode(json).byteLength > maximumEvidenceBytes) {
    throw new AuditInputError({ field: 'evidence' });
  }
  return { json, value: parseJsonAnySpelling(json) };
};

const validateAttribution = (
  input: Pick<AuditRecordInput, 'actorId' | 'subjectCredentialIds'>,
): { readonly actorId: string | null; readonly subjectCredentialIds: readonly string[] } => {
  const actorId =
    input.actorId === undefined || input.actorId === null
      ? null
      : nonemptyString(input.actorId, 'attribution');
  const subjectCredentialIds = input.subjectCredentialIds ?? [];
  if (!Array.isArray(subjectCredentialIds) || subjectCredentialIds.length > 32) {
    throw new AuditInputError({ field: 'attribution' });
  }
  for (const credentialId of subjectCredentialIds) {
    nonemptyString(credentialId, 'attribution');
  }
  return { actorId, subjectCredentialIds };
};

const auditRecordId = (value: unknown): AuditRecordId => {
  const id = nonemptyString(value, 'id');
  if (!isAuditRecordId(id)) {
    throw new AuditInputError({ field: 'id' });
  }
  return id;
};

const validateInput = (input: AuditRecordInput) => {
  const recordedAt = nonemptyString(input.recordedAt, 'recordedAt', maximumTimestampBytes);
  if (!Number.isFinite(Date.parse(recordedAt))) {
    throw new AuditInputError({ field: 'recordedAt' });
  }
  return {
    eventType: nonemptyString(input.eventType, 'eventType'),
    evidence: parseEvidence(input.evidence),
    id: auditRecordId(input.id),
    recordedAt,
    scope: nonemptyString(input.scope, 'scope'),
    ...validateAttribution(input),
  };
};

const attributionEvidenceKey = 'stendarAttribution';

const isJsonObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const attributedEvidence = (record: ReturnType<typeof validateInput>) => {
  const attribution = {
    actorId: record.actorId,
    subjectCredentialIds: [...record.subjectCredentialIds],
  };
  const evidence = record.evidence.value;
  if (!isJsonObject(evidence) || Object.hasOwn(evidence, attributionEvidenceKey)) {
    throw new AuditInputError({ field: 'evidence' });
  }
  return {
    attribution,
    evidence: parseEvidence({ ...evidence, [attributionEvidenceKey]: attribution }),
  };
};

const attributionMatchesColumns = (record: AuditRecord): boolean => {
  const { evidence } = record;
  if (!isJsonObject(evidence) || !Object.hasOwn(evidence, attributionEvidenceKey)) {
    return true;
  }
  return (
    canonicalJsonStringify(evidence[attributionEvidenceKey]) ===
    canonicalJsonStringify({
      actorId: record.actorId ?? null,
      subjectCredentialIds: record.subjectCredentialIds ?? [],
    })
  );
};

const isRecordHash = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);

const parseHash = (value: unknown, field: string): string => {
  if (!isRecordHash(value)) {
    throw new RefusedValueError(`invalid audit ${field}`);
  }
  return value;
};

const parseRecordRow = (row: StoredColumns): AuditRecord => {
  if (!Number.isSafeInteger(row.ordinal) || Number(row.ordinal) < 1) {
    throw new RefusedValueError('invalid audit ordinal');
  }
  if (row.kind !== 'transactional' && row.kind !== 'informational') {
    throw new RefusedValueError('invalid audit kind');
  }
  if (
    typeof row.evidence_json !== 'string' ||
    row.evidence_json.length === 0 ||
    textEncoder.encode(row.evidence_json).byteLength > maximumEvidenceBytes
  ) {
    throw new AuditInputError({ field: 'evidence' });
  }
  let evidence: unknown;
  try {
    evidence = parseCanonicalJson(row.evidence_json);
  } catch (cause) {
    throw new AuditInputError({ cause, field: 'evidence' });
  }
  const subjectCredentialIds = parseSubjectCredentialIds(row.subject_credential_ids_json);
  const validated = validateInput({
    actorId:
      row.actor_id === null || row.actor_id === undefined
        ? null
        : rowString(row.actor_id, 'attribution'),
    eventType: rowString(row.event_type, 'eventType'),
    evidence,
    id: rowString(row.id, 'id'),
    recordedAt: rowString(row.recorded_at, 'recordedAt'),
    scope: rowString(row.scope, 'scope'),
    subjectCredentialIds,
  });
  return {
    actorId: validated.actorId,
    eventType: validated.eventType,
    evidence: validated.evidence.value,
    hash: parseHash(row.record_hash, 'record hash'),
    id: validated.id,
    kind: row.kind,
    ordinal: Number(row.ordinal),
    previousHash: row.previous_hash === null ? null : parseHash(row.previous_hash, 'previous hash'),
    recordedAt: validated.recordedAt,
    scope: validated.scope,
    subjectCredentialIds: validated.subjectCredentialIds,
  };
};

const parseSubjectCredentialIds = (value: unknown): readonly string[] => {
  if (value === undefined || value === null) return [];
  if (typeof value !== 'string') throw new AuditInputError({ field: 'attribution' });
  let parsed: unknown;
  try {
    parsed = parseCanonicalJson(value);
  } catch (cause) {
    throw new AuditInputError({ cause, field: 'attribution' });
  }
  if (!Array.isArray(parsed)) throw new AuditInputError({ field: 'attribution' });
  return parsed.map((entry) => {
    if (typeof entry !== 'string') throw new AuditInputError({ field: 'attribution' });
    return entry;
  });
};

const recordHashInput = ({
  id,
  ordinal,
  kind,
  recordedAt,
  scope,
  eventType,
  evidence,
  previousHash,
}: Omit<AuditRecord, 'hash'>) => ({
  eventType,
  evidence,
  id,
  kind,
  ordinal,
  previousHash,
  recordedAt,
  scope,
});

const validateReadRequest = (request: AuditReadRequest): AuditReadRequest => {
  if (
    typeof request.scope !== 'string' ||
    request.scope.length === 0 ||
    textEncoder.encode(request.scope).byteLength > maximumIdentifierBytes ||
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > 200 ||
    (request.afterOrdinal !== undefined &&
      (!Number.isSafeInteger(request.afterOrdinal) || request.afterOrdinal < 0))
  ) {
    throw new AuditInputError({ field: 'read' });
  }
  return request;
};

const lineageState = (): AuditRecordReference => ({ ordinal: 1 });

const evidenceSigningKeyId = (publicKeyPem: string): string => {
  if (
    SECRET_FORMS.privateKey.test(publicKeyPem) ||
    textEncoder.encode(publicKeyPem).byteLength > 4096
  ) {
    throw new AuditInputError({ field: 'lineage' });
  }
  const key = createPublicKey(publicKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new AuditInputError({ field: 'lineage' });
  }
  return createHash('sha256')
    .update(key.export({ format: 'der', type: 'spki' }))
    .digest('hex');
};

const validateLineageRecord = (
  record: EvidenceSigningLineageRecord,
): EvidenceSigningLineageRecord => {
  if (record.purpose !== 'evidence-signing' || record.generation !== 1) {
    throw new EvidenceSigningRotationUnsupported({
      generation: typeof record.generation === 'number' ? record.generation : 0,
    });
  }
  const createdAt = nonemptyString(record.createdAt, 'lineage', maximumTimestampBytes);
  if (!Number.isFinite(Date.parse(createdAt))) {
    throw new AuditInputError({ field: 'lineage' });
  }
  let keyId: string;
  try {
    keyId = evidenceSigningKeyId(record.publicKeyPem);
  } catch (error) {
    throw error instanceof AuditInputError
      ? error
      : new AuditInputError({ field: 'lineage', cause: error });
  }
  if (record.keyId !== keyId) {
    throw new AuditInputError({ field: 'lineage' });
  }
  return {
    createdAt,
    generation: 1,
    keyId,
    publicKeyPem: record.publicKeyPem,
    purpose: 'evidence-signing',
  };
};

const lineageFromRow = (row: StoredRow) =>
  row.decode('audit record', (row): EvidenceSigningLineageRecord => {
    try {
      if (
        row.purpose !== 'evidence-signing' ||
        row.generation !== 1 ||
        typeof row.key_id !== 'string' ||
        typeof row.created_at !== 'string' ||
        typeof row.public_key_pem !== 'string'
      ) {
        throw new AuditStateError({ record: lineageState() });
      }
      return validateLineageRecord({
        createdAt: row.created_at,
        generation: 1,
        keyId: row.key_id,
        publicKeyPem: row.public_key_pem,
        purpose: 'evidence-signing',
      });
    } catch (error) {
      throw error instanceof AuditInputError
        ? new AuditStateError({ record: lineageState(), cause: error })
        : error;
    }
  });

const manifestBody = (manifest: AuditEvidenceManifest): AuditEvidenceManifestBody => {
  const { signature: _signature, ...body } = manifest;
  return body;
};

const manifestFromRow = (row: StoredRow) =>
  row.decode('audit record', (row): AuditEvidenceManifest => {
    let value: unknown;
    try {
      value = typeof row.manifest_json === 'string' ? parseCanonicalJson(row.manifest_json) : null;
    } catch (cause) {
      throw new AuditStateError({ cause, record: lineageState() });
    }
    const parsed = AuditEvidenceManifestSchema.safeParse(value);
    if (!parsed.success) {
      throw new AuditStateError({ record: lineageState() });
    }
    return parsed.data;
  });

const signatureBytes = (body: AuditEvidenceManifestBody): Uint8Array =>
  Buffer.concat([
    Buffer.from(`${AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX}\n`, 'utf8'),
    canonicalJsonBytes(body),
  ]);

const lineageSignatureMatches = (
  body: AuditEvidenceManifestBody,
  signature: Uint8Array,
  publicKeyPem: string,
): boolean => {
  try {
    return verify(null, signatureBytes(body), createPublicKey(publicKeyPem), signature);
  } catch {
    return false;
  }
};

const containedExportName = (root: string, name: string): string => {
  if (
    name.length === 0 ||
    name.length > 256 ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    name.includes('\u0000')
  ) {
    throw new Error('export file name escapes the audit export directory');
  }
  const candidate = path.resolve(root, name);
  if (candidate !== path.join(root, name)) {
    throw new Error('export file name escapes the audit export directory');
  }
  return candidate;
};

const ownerOnlyPermissionBitsMatch = (mode: number, expected: number): boolean =>
  process.platform === 'win32' || (mode & 0o777) === expected;

const assertOwnerDirectory = async (root: string): Promise<void> => {
  const metadata = await lstat(root);
  if (
    metadata.isSymbolicLink() ||
    !metadata.isDirectory() ||
    !ownerOnlyPermissionBitsMatch(metadata.mode, 0o700) ||
    (typeof process.getuid === 'function' && metadata.uid !== process.getuid())
  ) {
    throw new Error('audit export directory is not owner-only');
  }
};

const removePartialExportFiles = async (root: string): Promise<void> => {
  const names = await readdir(root);
  await Promise.all(
    names
      .filter((name) => name.endsWith('.partial'))
      .map(async (name) => {
        const candidate = containedExportName(root, name);
        const metadata = await lstat(candidate);
        if (metadata.isSymbolicLink() || metadata.isDirectory()) {
          throw new Error('audit export partial is not a regular file');
        }
        await unlink(candidate);
      }),
  );
};

export const createFilesystemAuditExportDirectory = (
  stateDirectory: string,
): AuditExportDirectory => {
  const root = path.resolve(stateDirectory, AUDIT_EXPORT_DIRECTORY_NAME);
  const permit = Semaphore.makeUnsafe(1);
  const acquireDirectory = async (): Promise<void> => {
    const existing = await lstat(root).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (existing?.isSymbolicLink() === true) {
      throw new Error('audit export directory is a symbolic link');
    }
    if (existing === null) {
      await mkdir(root, { mode: 0o700 });
    }
    await chmod(root, 0o700);
    await assertOwnerDirectory(root);
    await removePartialExportFiles(root);
  };
  return {
    acquire: () =>
      Effect.tryPromise({
        try: acquireDirectory,
        catch: (cause) => new AuditExportError({ cause }),
      }),
    readBytes: (name) =>
      Effect.tryPromise({
        try: async () => {
          const file = await open(containedExportName(root, name), 'r');
          try {
            return new Uint8Array(await file.readFile());
          } finally {
            await file.close();
          }
        },
        catch: (cause) => new AuditExportError({ cause }),
      }),
    remove: (name) =>
      Effect.tryPromise({
        try: async () => {
          await unlink(containedExportName(root, name));
        },
        catch: (cause) => new AuditExportError({ cause }),
      }),
    runExclusive: (operation) => permit.withPermit(operation),
    writeBytes: (name, bytes) =>
      Effect.tryPromise({
        try: async () => {
          await assertOwnerDirectory(root);
          const finalPath = containedExportName(root, name);
          const replaced = await replaceStateFile({
            path: finalPath,
            temporaryPath: containedExportName(root, `${name}.partial`),
            contents: bytes,
            mode: 0o600,
          });
          requireReplaced(replaced);
          const finalMetadata = await lstat(finalPath);
          if (
            finalMetadata.isSymbolicLink() ||
            !finalMetadata.isFile() ||
            !ownerOnlyPermissionBitsMatch(finalMetadata.mode, 0o600) ||
            (typeof process.getuid === 'function' && finalMetadata.uid !== process.getuid())
          ) {
            await unlink(finalPath);
            throw new Error('audit export file is not owner-only');
          }
        },
        catch: (cause) => new AuditExportError({ cause }),
      }),
  };
};

export const writeEvidenceSigningLineage = (
  context: TransactionContext,
  input: {
    readonly persistence: AuditPersistence;
    readonly record: EvidenceSigningLineageRecord;
  },
): void => {
  try {
    input.persistence.writeEvidenceSigningLineage(context, input.record);
  } catch (error) {
    throw error instanceof AuditInputError || error instanceof EvidenceSigningRotationUnsupported
      ? error
      : new StorageTransactionError({ kind: 'operation-failed', cause: error });
  }
};

export const writeEvidenceManifest = (
  context: TransactionContext,
  input: {
    readonly persistence: AuditPersistence;
    readonly manifest: AuditEvidenceManifest;
  },
): void => {
  try {
    input.persistence.writeEvidenceManifest(context, input.manifest);
  } catch (error) {
    throw error instanceof AuditInputError || error instanceof AuditStateError
      ? error
      : new StorageTransactionError({ kind: 'operation-failed', cause: error });
  }
};

const stateReference = (row: StoredColumns): AuditRecordReference => ({
  ...(typeof row.id === 'string' && isAuditRecordId(row.id) ? { id: row.id } : {}),
  ordinal: Number.isSafeInteger(row.ordinal) && Number(row.ordinal) > 0 ? Number(row.ordinal) : 1,
});

const recordFromRow = (row: StoredRow) =>
  row.decode('audit record', (row): AuditRecord => {
    try {
      return parseRecordRow(row);
    } catch (cause) {
      if (!(cause instanceof AuditInputError) && !(cause instanceof RefusedValueError)) throw cause;
      throw new AuditStateError({ cause, record: stateReference(row) });
    }
  });

const placeOf = (columns: StoredColumns): number => Number(columns.place);

const checkedRecordFromRow = (row: StoredRow) =>
  row.decode('audit record', (columns, row) => ({
    place: placeOf(columns),
    read: attemptRead(() => recordFromRow(row)),
    reference: stateReference(columns),
  }));

const textOf = (value: unknown): string =>
  typeof value === 'string' ? value : JSON.stringify(value);

const heldValue = (value: unknown): AuditHeldValue => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
  if (isRecordHash(value)) return value;
  const bytes =
    value instanceof Uint8Array
      ? value
      : textEncoder.encode(typeof value === 'number' ? String(value) : textOf(value));
  return {
    unreadable:
      value instanceof Uint8Array ? 'bytes' : typeof value === 'string' ? 'text' : 'number',
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
};

const heldChainState = (row: StoredRow) =>
  row.decode(
    'audit chain',
    (row): NonNullable<AuditChainRecovery['chainStateHeld']> => ({
      nextOrdinal: heldValue(row.next_ordinal),
      headHash: heldValue(row.head_hash),
    }),
  );

const isWhole = (record: AuditRecord): boolean =>
  canonicalJsonSha256(recordHashInput(record)) === record.hash && attributionMatchesColumns(record);

const placedRecordFromRow = (row: StoredRow) =>
  row.decode('audit chain', (columns, row) => {
    const read = attemptRead(() => recordFromRow(row));
    return {
      place: placeOf(columns),
      recordHash: heldValue(columns.record_hash),
      provenOrdinal: read.kind === 'read' && isWhole(read.fact) ? read.fact.ordinal : null,
    };
  });

type PlacedRecord = ReturnType<typeof placedRecordFromRow>;

const numberOfRow = (row: StoredRow) =>
  row.column('count', 'ordinal', z.number().int().nonnegative());

const FURTHEST_BELIEVABLE = 2 ** 32;

interface ChainEnd {
  readonly held: AuditChainRecovery['chainStateHeld'];
  readonly last: PlacedRecord | null;
  readonly base: number;
  readonly nextOrdinal: number;
  readonly isLastNamed: boolean;
  readonly isLastNamedAndProven: boolean;
}

const chainEndOf = ({ held, last, base }: Pick<ChainEnd, 'held' | 'last' | 'base'>): ChainEnd => {
  const isLastNamed = isRecordHash(held?.headHash) && held.headHash === last?.recordHash;
  const isLastNamedAndProven = isLastNamed && last?.provenOrdinal !== null;
  const named = held?.nextOrdinal;
  const isBelievable =
    typeof named === 'number' && named > base && named <= base + FURTHEST_BELIEVABLE;
  return {
    held,
    last,
    base,
    nextOrdinal: isBelievable && !isLastNamedAndProven ? named : base + 1,
    isLastNamed,
    isLastNamedAndProven,
  };
};

const isAsLeft = ({ held, last, nextOrdinal, isLastNamed }: ChainEnd): boolean =>
  last === null ? held === null : isLastNamed && held?.nextOrdinal === nextOrdinal;

interface ChainPlace {
  readonly nextOrdinal: number;
  readonly headHash: string | null;
}

const placeAfter = ({ last }: ChainEnd, nextOrdinal: number): ChainPlace => ({
  nextOrdinal,
  headHash: isRecordHash(last?.recordHash) ? last.recordHash : null,
});

const namesLostRecords = ({ held, base, nextOrdinal, isLastNamed }: ChainEnd): boolean =>
  !isLastNamed && isRecordHash(held?.headHash) && nextOrdinal > base + 1;

const recoveryOf = ({ held, last, isLastNamedAndProven }: ChainEnd): AuditChainRecovery => ({
  continuesFrom:
    last === null
      ? null
      : { ordinal: last.provenOrdinal ?? 'unknown', recordHash: last.recordHash },
  chainStateHeld: held,
  missingRecords: isLastNamedAndProven ? 0 : 'unknown',
  lastRecord: isRecordHash(held?.headHash)
    ? isLastNamedAndProven
      ? 'as-named'
      : 'not-as-named'
    : 'unknown',
});

const goesOnAfter = (record: AuditRecord, previousHash: string | null): boolean => {
  if (record.eventType !== AUDIT_CHAIN_RECOVERY_EVENT) return false;
  const recovery = AuditChainRecoverySchema.safeParse(record.evidence);
  return recovery.success && (recovery.data.continuesFrom?.recordHash ?? null) === previousHash;
};

const isRepair = `(event_type = '${AUDIT_CHAIN_RECOVERY_EVENT}' OR id GLOB '${AUDIT_CHAIN_RECOVERY_ID}*')`;

const NOT_KNOWN = {
  afterOrdinal: 'unknown',
  missingRecords: 'unknown',
  lastRecord: 'unknown',
} as const;

const recoveryFromRow = (row: StoredRow) =>
  row.decode('audit record', (columns, row): AuditRecoveryReference => {
    const read = attemptRead(() => {
      const record = recordFromRow(row);
      return isWhole(record) && record.eventType === AUDIT_CHAIN_RECOVERY_EVENT
        ? AuditChainRecoverySchema.parse(record.evidence)
        : null;
    });
    const record = stateReference(columns);
    if (read.kind === 'unreadable' || read.fact === null) return { record, ...NOT_KNOWN };
    const { continuesFrom, missingRecords, lastRecord } = read.fact;
    return { record, afterOrdinal: continuesFrom?.ordinal ?? 0, missingRecords, lastRecord };
  });

const exportRowFromRow = (row: StoredRow) =>
  row.decode(
    'audit record',
    (columns, row): AuditExportRow => ({
      place: placeOf(columns),
      record: columns.is_exported === 1 ? recordFromRow(row) : null,
    }),
  );

const auditedInstantFromRow = (row: StoredRow) =>
  row.decode('audit record', (row): number => {
    const instant = typeof row.recorded_at === 'string' ? Date.parse(row.recorded_at) : NaN;
    if (!(instant >= 0)) throw new RefusedValueError('invalid audit time');
    return instant;
  });

const beyond = (ordinal: number): string => (ordinal === 0 ? '? = 0' : 'ordinal > ?');

const manifestJsonOfRow = (row: StoredRow) =>
  row.column('audit record', 'manifest_json', z.string());

export const makeAuditPersistence = ({
  resource,
  access,
}: {
  readonly resource: ProductDatabaseResource;
  readonly access: AuditPersistenceAccess;
}): AuditPersistence => {
  const readDecoded = <Fact>(
    decode: (row: StoredRow) => Fact,
    sql: string,
    parameters?: readonly unknown[],
  ) =>
    resource.read((context) =>
      Effect.try({
        catch: (cause) =>
          cause instanceof AuditStateError
            ? cause
            : new StorageTransactionError({ kind: 'operation-failed', cause }),
        try: () => access.queryRows(context, sql, parameters).map((row) => decode(row)),
      }),
    );
  const readRows = (sql: string, parameters?: readonly unknown[]) =>
    readDecoded(recordFromRow, sql, parameters);
  const placedRecords = (
    context: TransactionContext,
    which: string,
    parameters?: readonly unknown[],
  ): readonly PlacedRecord[] =>
    access
      .queryRows(
        context,
        `SELECT rowid AS place, ${auditRecordProjection} FROM stendar_audit_records ${which}`,
        parameters,
      )
      .map((row) => placedRecordFromRow(row));
  const baseAfter = (context: TransactionContext, last: PlacedRecord | null): number => {
    if (last === null) return 0;
    if (last.provenOrdinal !== null) return last.provenOrdinal;
    let unproven = 1;
    let { place } = last;
    while (true) {
      const page = placedRecords(context, 'WHERE rowid < ? ORDER BY rowid DESC LIMIT ?', [
        place,
        auditPageSize,
      ]);
      for (const { provenOrdinal } of page) {
        if (provenOrdinal !== null) return provenOrdinal + unproven;
        unproven += 1;
      }
      const first = page.at(-1);
      if (first === undefined) return unproven;
      ({ place } = first);
    }
  };
  const areFree = (context: TransactionContext, ordinals: readonly number[]): boolean =>
    numberOfRow(
      access.queryRows(
        context,
        `SELECT count(*) AS ordinal FROM stendar_audit_records WHERE ordinal IN (${ordinals.map(() => '?').join(', ')})`,
        ordinals,
      ).only,
    ) === 0;
  const isStored = (context: TransactionContext, recordHash: string | null): boolean =>
    access.queryRows(
      context,
      'SELECT 1 AS found FROM stendar_audit_records WHERE record_hash = ? LIMIT 1',
      [recordHash],
    ).length > 0;
  const chainEnd = (context: TransactionContext): ChainEnd => {
    const state = access.queryRows(
      context,
      'SELECT next_ordinal, head_hash FROM stendar_audit_chain_state WHERE singleton = 1',
    ).first;
    const last = placedRecords(context, 'ORDER BY rowid DESC LIMIT 1').at(0) ?? null;
    return chainEndOf({
      held: state === undefined ? null : heldChainState(state),
      last,
      base: baseAfter(context, last),
    });
  };
  const insertRecord = (
    context: TransactionContext,
    input: AuditRecordInput,
    {
      kind,
      nextOrdinal: ordinal,
      headHash: previousHash,
    }: { readonly kind: AuditRecordKind } & ChainPlace,
  ): ChainPlace => {
    const record = validateInput(input);
    const { attribution, evidence } = attributedEvidence(record);
    const hash = canonicalJsonSha256(
      recordHashInput({
        id: record.id,
        ordinal,
        kind,
        recordedAt: record.recordedAt,
        scope: record.scope,
        eventType: record.eventType,
        evidence: evidence.value,
        previousHash,
      }),
    );
    access.execute(
      context,
      'INSERT INTO stendar_audit_records (id, ordinal, kind, recorded_at, scope, event_type, evidence_json, previous_hash, record_hash, actor_id, subject_credential_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        record.id,
        ordinal,
        kind,
        record.recordedAt,
        record.scope,
        record.eventType,
        evidence.json,
        previousHash,
        hash,
        attribution.actorId,
        canonicalJsonStringify(attribution.subjectCredentialIds),
      ],
    );
    access.execute(
      context,
      'INSERT INTO stendar_audit_chain_state (singleton, next_ordinal, head_hash) VALUES (1, ?, ?) ON CONFLICT(singleton) DO UPDATE SET next_ordinal = excluded.next_ordinal, head_hash = excluded.head_hash',
      [ordinal + 1, hash],
    );
    return { nextOrdinal: ordinal + 1, headHash: hash };
  };
  const recoverChain = (
    context: TransactionContext,
    { id, recordedAt, scope }: AuditRecordInput,
    found: ChainEnd,
  ): ChainPlace => {
    const evidence = recoveryOf(found);
    damaged(
      context,
      'audit chain',
      new RefusedValueError(`the audit record goes on after record ${found.base}`),
    );
    let { nextOrdinal } = found;
    while (!areFree(context, [nextOrdinal, nextOrdinal + 1])) nextOrdinal += 1;
    return insertRecord(
      context,
      {
        id: `${AUDIT_CHAIN_RECOVERY_ID}${canonicalJsonSha256({ ...evidence, before: id })}`,
        recordedAt,
        scope,
        eventType: AUDIT_CHAIN_RECOVERY_EVENT,
        evidence,
        actorId: null,
      },
      { kind: 'transactional', ...placeAfter(found, nextOrdinal) },
    );
  };
  const recoveriesIn = (context: TransactionContext): readonly AuditRecoveryReference[] =>
    access
      .queryRows(
        context,
        `SELECT ${auditRecordProjection} FROM stendar_audit_records WHERE ${isRepair} ORDER BY rowid`,
      )
      .map((row) => recoveryFromRow(row));
  return {
    append: (context, input, kind) => {
      validateInput(input);
      const found = chainEnd(context);
      const end =
        isAsLeft(found) && areFree(context, [found.nextOrdinal])
          ? placeAfter(found, found.nextOrdinal)
          : recoverChain(context, input, found);
      insertRecord(context, input, { kind, ...end });
      return end.nextOrdinal;
    },
    lastStoredPlace: () =>
      resource.read((context) =>
        Effect.sync(() =>
          numberOfRow(
            access.queryRows(
              context,
              'SELECT coalesce(max(rowid), 0) AS ordinal FROM stendar_audit_records',
            ).only,
          ),
        ),
      ),
    read: (request) => {
      const validated = validateReadRequest(request);
      return Effect.map(
        readRows(
          `SELECT ${auditRecordProjection} FROM stendar_audit_records WHERE scope = ? AND ${beyond(validated.afterOrdinal ?? 0)} ORDER BY ordinal LIMIT ?`,
          [validated.scope, validated.afterOrdinal ?? 0, validated.limit + 1],
        ),
        (records): AuditReadResult => ({
          records: records.slice(0, validated.limit),
          nextAfterOrdinal:
            records.length > validated.limit
              ? (records[validated.limit - 1]?.ordinal ?? null)
              : null,
        }),
      );
    },
    readChain: (request) => {
      if (
        !Number.isSafeInteger(request.afterOrdinal) ||
        request.afterOrdinal < 0 ||
        !Number.isSafeInteger(request.limit) ||
        request.limit < 1 ||
        request.limit > auditPageSize
      ) {
        return Effect.fail(new AuditStateError({ record: { ordinal: 1 } }));
      }
      return readRows(
        `SELECT ${auditRecordProjection} FROM stendar_audit_records WHERE ${beyond(request.afterOrdinal)} ORDER BY ordinal LIMIT ?`,
        [request.afterOrdinal, request.limit],
      );
    },
    readEvidenceManifests: (scope) =>
      resource.read((context) =>
        Effect.try({
          try: () =>
            access
              .queryRows(
                context,
                'SELECT manifest_json FROM stendar_audit_evidence_manifests WHERE scope = ? ORDER BY manifest_id',
                [scope],
              )
              .map((row) => manifestFromRow(row)),
          catch: (cause) =>
            cause instanceof AuditStateError
              ? cause
              : new StorageTransactionError({ kind: 'operation-failed', cause }),
        }),
      ),
    readEvidenceSigningLineage: () =>
      resource.read((context) =>
        Effect.try({
          try: () => {
            const row = access.queryRows(
              context,
              'SELECT key_id, purpose, generation, created_at, public_key_pem FROM stendar_audit_evidence_signing_lineage WHERE singleton = 1',
            ).first;
            return row === undefined ? null : lineageFromRow(row);
          },
          catch: (cause) =>
            cause instanceof AuditStateError
              ? cause
              : new StorageTransactionError({ kind: 'operation-failed', cause }),
        }),
      ),
    readExportPage: ({ scope, afterPlace, throughPlace }) =>
      readDecoded(
        exportRowFromRow,
        `SELECT rowid AS place, (scope = ? OR ${isRepair}) AS is_exported, ${auditRecordProjection} FROM stendar_audit_records WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`,
        [scope, afterPlace, throughPlace, auditPageSize],
      ),
    verify: () =>
      resource.read((context) =>
        Effect.sync((): AuditVerificationResult => {
          const recoveries = recoveriesIn(context);
          const brokenAt = (
            kind: AuditVerificationBreakKind,
            expectedOrdinal: number,
            record: AuditRecordReference = { ordinal: expectedOrdinal },
          ): AuditVerificationResult => ({
            ok: false,
            checkedRecords: checkedRecords + 1,
            firstBreak: { kind, expectedOrdinal, record },
            recoveries,
          });
          let afterPlace = 0;
          let afterOrdinal = 0;
          let checkedRecords = 0;
          let previousHash: string | null = null;
          while (true) {
            const rows = access.queryRows(
              context,
              `SELECT rowid AS place, ${auditRecordProjection} FROM stendar_audit_records WHERE rowid > ? ORDER BY rowid LIMIT ?`,
              [afterPlace, auditPageSize],
            );
            if (rows.length === 0) break;
            for (const row of rows) {
              const { place, read, reference } = checkedRecordFromRow(row);
              const expectedOrdinal = afterOrdinal + 1;
              if (read.kind === 'unreadable') {
                return brokenAt('modified-record', expectedOrdinal, reference);
              }
              const record = read.fact;
              if (!isWhole(record)) {
                return brokenAt('modified-record', expectedOrdinal, safeReference(record));
              }
              if (record.ordinal !== expectedOrdinal && !goesOnAfter(record, previousHash)) {
                return record.previousHash !== previousHash &&
                  isStored(context, record.previousHash)
                  ? brokenAt('broken-link', expectedOrdinal, safeReference(record))
                  : brokenAt('removed-record', expectedOrdinal);
              }
              if (record.previousHash !== previousHash) {
                return brokenAt('broken-link', expectedOrdinal, safeReference(record));
              }
              afterPlace = place;
              afterOrdinal = record.ordinal;
              checkedRecords += 1;
              previousHash = record.hash;
            }
          }
          const end = chainEnd(context);
          if (!isAsLeft(end)) {
            return brokenAt(
              namesLostRecords(end) ? 'removed-record' : 'unmatched-end',
              afterOrdinal + 1,
            );
          }
          return recoveries.length === 0
            ? { ok: true, checkedRecords }
            : { ok: false, checkedRecords, firstBreak: null, recoveries };
        }),
      ),
    writeEvidenceManifest: (context, manifest) => {
      const parsed = AuditEvidenceManifestSchema.safeParse(manifest);
      if (!parsed.success) {
        throw new AuditInputError({ field: 'export' });
      }
      const manifestJson = canonicalJsonStringify(parsed.data);
      const manifestId = canonicalJsonSha256(manifestBody(parsed.data));
      const existing = access.queryRows(
        context,
        'SELECT manifest_json FROM stendar_audit_evidence_manifests WHERE manifest_id = ?',
        [manifestId],
      ).first;
      if (existing !== undefined) {
        if (manifestJsonOfRow(existing) !== manifestJson) {
          throw new AuditStateError({ record: { ordinal: parsed.data.auditHead.ordinal } });
        }
        return;
      }
      access.execute(
        context,
        'INSERT INTO stendar_audit_evidence_manifests (manifest_id, scope, manifest_json) VALUES (?, ?, ?)',
        [manifestId, parsed.data.scope, manifestJson],
      );
    },
    writeEvidenceSigningLineage: (context, record) => {
      const validated = validateLineageRecord(record);
      access.execute(
        context,
        'INSERT INTO stendar_audit_evidence_signing_lineage (singleton, key_id, purpose, generation, created_at, public_key_pem) VALUES (1, ?, ?, 1, ?, ?) ON CONFLICT(singleton) DO NOTHING',
        [validated.keyId, validated.purpose, validated.createdAt, validated.publicKeyPem],
      );
      const stored = lineageFromRow(
        access.queryRows(
          context,
          'SELECT key_id, purpose, generation, created_at, public_key_pem FROM stendar_audit_evidence_signing_lineage WHERE singleton = 1',
        ).only,
      );
      if (stored.keyId !== validated.keyId || stored.publicKeyPem !== validated.publicKeyPem) {
        throw new EvidenceSigningRotationUnsupported({ generation: validated.generation });
      }
    },
  };
};

export const auditRecordNames = (
  context: TransactionContext,
  input: {
    readonly access: AuditPersistenceAccess;
    readonly eventType: string;
    readonly evidenceField: string;
    readonly value: string;
  },
): boolean => {
  if (!/^[a-zA-Z]+$/u.test(input.evidenceField)) {
    throw new TypeError('evidence field must be a plain field name');
  }
  return (
    input.access.queryRows(
      context,
      `SELECT 1 AS found FROM stendar_audit_records WHERE event_type = ? AND CASE WHEN json_valid(evidence_json) THEN json_extract(evidence_json, '$.${input.evidenceField}') END = ? LIMIT 1`,
      [input.eventType, input.value],
    ).length > 0
  );
};

export const lastAuditedInstant = (
  context: TransactionContext,
  { access }: { readonly access: Pick<AuditPersistenceAccess, 'queryRows'> },
): number | undefined => {
  const { first } = access.queryRows(
    context,
    'SELECT recorded_at FROM stendar_audit_records ORDER BY rowid DESC LIMIT 1',
  );
  return first === undefined ? undefined : auditedInstantFromRow(first);
};

export const appendAuditRecord = (
  context: TransactionContext,
  input: AppendAuditRecordInput,
): number => {
  try {
    return input.persistence.append(context, input.record, 'transactional');
  } catch (error) {
    throw error instanceof AuditInputError
      ? error
      : new StorageTransactionError({ kind: 'operation-failed', cause: error });
  }
};

const safeReference = (record: AuditRecord, ordinal = record.ordinal) => ({
  id: record.id,
  ordinal,
});

const exportRecord = (record: AuditRecord) => ({
  eventType: record.eventType,
  evidence: record.evidence,
  hash: record.hash,
  id: record.id,
  kind: record.kind,
  ordinal: record.ordinal,
  previousHash: record.previousHash,
  recordedAt: record.recordedAt,
  scope: record.scope,
});

const jsonlPage = (records: readonly AuditRecord[]): Buffer =>
  Buffer.from(
    `${records.map((record) => canonicalJsonStringify(exportRecord(record))).join('\n')}\n`,
    'utf8',
  );

interface WalkedExport {
  readonly recordCount: number;
  readonly withheldRecords: number;
  readonly byteCount: number;
  readonly head: AuditRecord | null;
}

const walkExport = <E>(
  persistence: AuditPersistence,
  sink: AuditExportSink<E>,
): Effect.Effect<
  WalkedExport,
  StorageTransactionError | AuditStateError | AuditInputError | AuditExportError
> =>
  Effect.gen(function* () {
    const scope = yield* Effect.try({
      try: () => nonemptyString(sink.scope, 'scope'),
      catch: () => new AuditInputError({ field: 'scope' }),
    });
    const throughPlace = yield* persistence.lastStoredPlace();
    let afterPlace = 0;
    let withheldSinceHead = 0;
    let walked: WalkedExport = { recordCount: 0, withheldRecords: 0, byteCount: 0, head: null };
    while (true) {
      const rows = yield* persistence.readExportPage({ scope, afterPlace, throughPlace });
      const lastRow = rows.at(-1);
      if (lastRow === undefined) return walked;
      afterPlace = lastRow.place;
      const records = rows.flatMap(({ record }) => (record === null ? [] : [record]));
      const head = records.at(-1);
      if (head === undefined) {
        withheldSinceHead += rows.length;
        continue;
      }
      const bytes = jsonlPage(records);
      yield* sink.write(bytes).pipe(Effect.mapError((cause) => new AuditExportError({ cause })));
      const throughHead = rows.findLastIndex(({ record }) => record !== null) + 1;
      walked = {
        recordCount: walked.recordCount + records.length,
        withheldRecords: walked.withheldRecords + withheldSinceHead + throughHead - records.length,
        byteCount: walked.byteCount + bytes.byteLength,
        head,
      };
      withheldSinceHead = rows.length - throughHead;
    }
  });

const collectExport = (persistence: AuditPersistence, scope: string) =>
  Effect.suspend(() => {
    const chunks: Buffer[] = [];
    const write = (bytes: Buffer) => Effect.sync(() => void chunks.push(bytes));
    return Effect.map(walkExport(persistence, { scope, write }), (walked) => ({
      ...walked,
      bytes: Buffer.concat(chunks),
    }));
  });

const requireCustody = (
  custody: ProtectedSecretCustodyResource | undefined,
): Effect.Effect<ProtectedSecretCustodyResource, ResourceUnavailable> =>
  custody === undefined
    ? Effect.fail(
        new ResourceUnavailable({
          cause: new Error('evidence-signing custody is not configured'),
          resource: 'protected-secret-custody',
        }),
      )
    : Effect.succeed(custody);

const disclosureChainPageLimit = 200;
const maximumDisclosedPage = 50;

type ChainRecord = AuditRecord & {
  readonly actorId: string | null;
  readonly subjectCredentialIds: readonly string[];
};

const disclosedChainRecord = (record: AuditRecord): ChainRecord => ({
  ...record,
  actorId: record.actorId ?? null,
  subjectCredentialIds: record.subjectCredentialIds ?? [],
});

const readDisclosedPage = (
  persistence: AuditPersistence,
  request: DisclosedAuditReadRequest,
): Effect.Effect<
  DisclosedAuditReadResult,
  StorageTransactionError | AuditInputError | AuditStateError
> => {
  if (
    (request.profile !== 'human-workspace' && request.profile !== 'non-human-self') ||
    !Number.isSafeInteger(request.limit) ||
    request.limit < 1 ||
    request.limit > maximumDisclosedPage ||
    !Number.isSafeInteger(request.afterOrdinal) ||
    request.afterOrdinal < 0
  ) {
    return Effect.fail(new AuditInputError({ field: 'read' }));
  }
  const advance = (
    afterOrdinal: number,
    page: readonly AuditRecord[],
  ): Effect.Effect<number, AuditStateError> => {
    const pageEnd = page.at(-1)?.ordinal;
    if (page.length === 0 || pageEnd === undefined || pageEnd <= afterOrdinal) {
      return Effect.fail(new AuditStateError({ record: { ordinal: afterOrdinal + 1 } }));
    }
    return Effect.succeed(pageEnd);
  };
  return Effect.suspend(() => {
    const accountsForChain =
      request.profile === 'human-workspace' && request.principal.kind === 'human';
    let withheldBeforeLastShown = 0;
    let withheldSinceLastShown = 0;
    const disclose = (page: readonly AuditRecord[]): readonly ChainRecord[] =>
      selectDisclosedAuditRecords(
        request.profile,
        request.principal,
        page.map(disclosedChainRecord),
      );
    const tallyCollected = (
      page: readonly AuditRecord[],
      taken: readonly ChainRecord[],
      spanEnd: number,
    ): void => {
      if (!accountsForChain) return;
      const takenOrdinals = new Set(taken.map((record) => record.ordinal));
      for (const record of page) {
        if (record.ordinal > spanEnd) return;
        if (takenOrdinals.has(record.ordinal)) {
          withheldBeforeLastShown += withheldSinceLastShown;
          withheldSinceLastShown = 0;
        } else {
          withheldSinceLastShown += 1;
        }
      }
    };
    const tallyPassedOver = (page: readonly AuditRecord[]): void => {
      if (accountsForChain) withheldSinceLastShown += page.length;
    };
    const findFollowing = (
      afterOrdinal: number,
      lastReturned: number,
      records: readonly ChainRecord[],
    ): Effect.Effect<AuditReadResult, StorageTransactionError | AuditStateError> =>
      Effect.flatMap(
        persistence.readChain({ afterOrdinal, limit: disclosureChainPageLimit }),
        (page) => {
          if (page.length === 0) {
            return Effect.succeed({ records, nextAfterOrdinal: null });
          }
          return Effect.flatMap(advance(afterOrdinal, page), (pageEnd) => {
            if (disclose(page).length > 0) {
              return Effect.succeed({ records, nextAfterOrdinal: lastReturned });
            }
            tallyPassedOver(page);
            if (page.length < disclosureChainPageLimit) {
              return Effect.succeed({ records, nextAfterOrdinal: null });
            }
            return findFollowing(pageEnd, lastReturned, records);
          });
        },
      );
    const collect = (
      afterOrdinal: number,
      collected: readonly ChainRecord[],
    ): Effect.Effect<AuditReadResult, StorageTransactionError | AuditStateError> =>
      Effect.flatMap(
        persistence.readChain({ afterOrdinal, limit: disclosureChainPageLimit }),
        (page) => {
          if (page.length === 0) {
            return Effect.succeed({ records: collected, nextAfterOrdinal: null });
          }
          return Effect.flatMap(advance(afterOrdinal, page), (pageEnd) => {
            const disclosed = disclose(page);
            const room = request.limit - collected.length;
            const taken = disclosed.slice(0, room);
            const records = [...collected, ...taken];
            const lastTaken = taken.at(-1)?.ordinal;
            if (taken.length < disclosed.length) {
              tallyCollected(page, taken, lastTaken ?? afterOrdinal);
              return Effect.succeed({
                records,
                nextAfterOrdinal: lastTaken ?? null,
              });
            }
            tallyCollected(page, taken, pageEnd);
            if (page.length < disclosureChainPageLimit) {
              return Effect.succeed({ records, nextAfterOrdinal: null });
            }
            const lastReturned = records.at(-1)?.ordinal;
            if (records.length === request.limit && lastReturned !== undefined) {
              return findFollowing(pageEnd, lastReturned, records);
            }
            return collect(pageEnd, records);
          });
        },
      );
    return Effect.map(collect(request.afterOrdinal, []), (page) => ({
      ...page,
      withheldRecords: accountsForChain
        ? withheldBeforeLastShown + (page.nextAfterOrdinal === null ? withheldSinceLastShown : 0)
        : null,
    }));
  });
};

const requireExportDirectory = (
  exportDirectory: AuditExportDirectory | undefined,
): Effect.Effect<AuditExportDirectory, AuditExportError> =>
  exportDirectory === undefined
    ? Effect.fail(
        new AuditExportError({ cause: new Error('audit export directory is not configured') }),
      )
    : Effect.succeed(exportDirectory);

export const makeAuditService = ({
  resource,
  persistence,
  custody,
  exportDirectory,
}: {
  readonly resource: ProductDatabaseResource;
  readonly persistence: AuditPersistence;
  readonly custody?: ProtectedSecretCustodyResource;
  readonly exportDirectory?: AuditExportDirectory;
}): AuditService => ({
  appendInformational: (record) =>
    resource.write((context) =>
      Effect.try({
        try: () => persistence.append(context, record, 'informational'),
        catch: (cause) =>
          cause instanceof AuditInputError
            ? cause
            : new StorageTransactionError({ kind: 'operation-failed', cause }),
      }),
    ),
  deriveJsonl: (sink) =>
    Effect.map(walkExport(persistence, sink), ({ recordCount, byteCount }) => ({
      recordCount,
      byteCount,
    })),
  exportSignedEvidence: (input) => {
    if (input.caller.kind !== 'human') {
      return Effect.fail(new AuditExportForbidden({ caller: 'non-human' }));
    }
    return Effect.gen(function* () {
      let createdAt: string;
      try {
        createdAt = nonemptyString(input.createdAt, 'export', maximumTimestampBytes);
        nonemptyString(input.runtimeInstance, 'export');
        nonemptyString(input.stateLineage, 'export');
        nonemptyString(input.scope, 'scope');
        if (!Number.isFinite(Date.parse(createdAt))) {
          throw new AuditInputError({ field: 'export' });
        }
      } catch (cause) {
        return yield* Effect.fail(
          cause instanceof AuditInputError
            ? cause
            : new AuditInputError({ field: 'export', cause }),
        );
      }
      const signingCustody = yield* requireCustody(custody);
      const directory = yield* requireExportDirectory(exportDirectory);
      return yield* directory.runExclusive(
        Effect.gen(function* () {
          const lineage = yield* persistence.readEvidenceSigningLineage();
          if (lineage === null) {
            return yield* Effect.fail(
              new EvidenceSigningLineageMissing({ purpose: 'evidence-signing' }),
            );
          }
          const collected = yield* collectExport(persistence, input.scope);
          if (collected.head === null || collected.recordCount === 0) {
            return yield* Effect.fail(new AuditInputError({ field: 'export' }));
          }
          yield* directory.acquire();
          const exportSha256 = createHash('sha256').update(collected.bytes).digest('hex');
          const body: AuditEvidenceManifestBody = {
            schemaVersion: 1,
            runtimeInstance: input.runtimeInstance,
            stateLineage: input.stateLineage,
            scope: input.scope,
            auditHead: {
              ordinal: collected.head.ordinal,
              hash: collected.head.hash,
            },
            exportFile: {
              sha256: exportSha256,
              byteCount: collected.bytes.byteLength,
            },
            lineage: {
              keyId: lineage.keyId,
              generation: lineage.generation,
            },
            createdAt,
            sources: [
              {
                family: 'audit-chain-export',
                sha256: exportSha256,
                byteCount: collected.bytes.byteLength,
              },
            ],
          };
          const parsedBody = AuditEvidenceManifestBodySchema.safeParse(body);
          if (!parsedBody.success) {
            return yield* Effect.fail(new AuditInputError({ field: 'export' }));
          }
          const manifestId = canonicalJsonSha256(parsedBody.data);
          const exportFileName = `${manifestId}.jsonl`;
          const manifestFileName = `${manifestId}.manifest.json`;
          const publicKeyFileName = `${manifestId}.public-key.pem`;
          const removeExport = directory.remove(exportFileName);
          yield* directory.writeBytes(exportFileName, collected.bytes);
          const storedExport = yield* directory.readBytes(exportFileName);
          const storedSha256 = createHash('sha256').update(storedExport).digest('hex');
          if (
            storedSha256 !== exportSha256 ||
            storedExport.byteLength !== collected.bytes.byteLength
          ) {
            yield* removeExport;
            return yield* Effect.fail(
              new AuditExportError({
                cause: new Error('stored audit export digest does not match'),
              }),
            );
          }
          const signature = yield* signingCustody
            .sign({
              purpose: 'evidence-signing',
              payload: signatureBytes(parsedBody.data),
            })
            .pipe(Effect.catch((cause) => Effect.flatMap(removeExport, () => Effect.fail(cause))));
          if (!lineageSignatureMatches(parsedBody.data, signature, lineage.publicKeyPem)) {
            yield* removeExport;
            return yield* Effect.fail(
              new AuditExportError({
                cause: new Error('evidence signature does not match lineage public key'),
              }),
            );
          }
          const manifest: AuditEvidenceManifest = {
            ...parsedBody.data,
            signature: Buffer.from(signature).toString('base64'),
          };
          const manifestBytes = Buffer.from(`${canonicalJsonStringify(manifest)}\n`, 'utf8');
          yield* directory
            .writeBytes(manifestFileName, manifestBytes)
            .pipe(Effect.catch((cause) => Effect.flatMap(removeExport, () => Effect.fail(cause))));
          yield* directory
            .writeBytes(publicKeyFileName, Buffer.from(lineage.publicKeyPem, 'utf8'))
            .pipe(
              Effect.catch((cause) =>
                Effect.flatMap(directory.remove(manifestFileName), () =>
                  Effect.flatMap(removeExport, () => Effect.fail(cause)),
                ),
              ),
            );
          yield* resource
            .write((context) =>
              Effect.sync(() => {
                writeEvidenceManifest(context, { persistence, manifest });
              }),
            )
            .pipe(
              Effect.catch((cause) =>
                Effect.flatMap(directory.remove(publicKeyFileName), () =>
                  Effect.flatMap(directory.remove(manifestFileName), () =>
                    Effect.flatMap(removeExport, () => Effect.fail(cause)),
                  ),
                ),
              ),
            );
          return {
            manifest,
            recordCount: collected.recordCount,
            withheldRecords: collected.withheldRecords,
            exportFileName,
            manifestFileName,
            publicKeyFileName,
            publicKeyPem: lineage.publicKeyPem,
          } satisfies SignedAuditExport;
        }),
      );
    });
  },
  read: (request) =>
    Effect.flatMap(
      Effect.try({
        try: () => validateReadRequest(request),
        catch: () => new AuditInputError({ field: 'read' }),
      }),
      persistence.read,
    ),
  readDisclosed: (request) => readDisclosedPage(persistence, request),
  verify: persistence.verify,
});

export {
  AUDIT_READ_SCOPE,
  AUDIT_VERIFY_SCOPE,
  makeAuditExportOperation,
  makeAuditReadOperation,
  makeAuditVerifyOperation,
} from './operations.js';
