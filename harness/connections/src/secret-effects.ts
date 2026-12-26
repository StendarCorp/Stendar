import {
  SECRET_EFFECT_KINDS,
  SECRET_EFFECT_STATES,
  isAllowedSecretEffectMove,
  isTerminalSecretEffectState,
  type StoredRow,
  type SecretEffectKind,
  type SecretEffectState,
  type StoredColumns,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  SecretEffectRecordSchema,
  type ConnectionId,
  type CredentialHandle,
  type EnrollmentRequestId,
  type SecretEffectId,
  type SecretEffectRecord,
} from './index.js';
import {
  CONNECTIONS_TABLES,
  parseStored,
  singleRow,
  type ConnectionsPersistenceAccess,
} from './persistence.js';

const secretEffectColumns =
  'secret_effect_id, workspace_id, kind, state, credential_handle, request_id, connection_id, created_at, updated_at, version';

const secretEffectFromRow = (row: StoredColumns): unknown => ({
  secretEffectId: row.secret_effect_id,
  workspaceId: row.workspace_id,
  kind: row.kind,
  state: row.state,
  credentialHandle: row.credential_handle,
  requestId: row.request_id,
  connectionId: row.connection_id,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  version: row.version,
});

const secretEffectOfRow = (row: StoredRow, id?: string) =>
  row.decode(
    'credential',
    (row): SecretEffectRecord =>
      parseStored(
        'secret_effect',
        id ?? (typeof row.secret_effect_id === 'string' ? row.secret_effect_id : 'unknown'),
        SecretEffectRecordSchema,
        secretEffectFromRow(row),
      ),
  );

export const readSecretEffect = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly secretEffectId: SecretEffectId },
): SecretEffectRecord | null => {
  const row = singleRow(
    input.access.queryRows(
      context,
      `SELECT ${secretEffectColumns} FROM ${CONNECTIONS_TABLES.secretEffects} WHERE secret_effect_id = ?`,
      [input.secretEffectId],
    ),
    'secret_effect',
    input.secretEffectId,
  );
  return row === null ? null : secretEffectOfRow(row, input.secretEffectId);
};

export const recordSecretEffectIntent = (
  context: TransactionContext,
  input: {
    readonly access: ConnectionsPersistenceAccess;
    readonly secretEffectId: SecretEffectId;
    readonly workspaceId: string;
    readonly kind: SecretEffectKind;
    readonly credentialHandle: CredentialHandle;
    readonly requestId: EnrollmentRequestId | null;
    readonly connectionId: ConnectionId | null;
    readonly recordedAt: string;
  },
): SecretEffectRecord => {
  const record = SecretEffectRecordSchema.parse({
    secretEffectId: input.secretEffectId,
    workspaceId: input.workspaceId,
    kind: input.kind,
    state: 'intended',
    credentialHandle: input.credentialHandle,
    requestId: input.requestId,
    connectionId: input.connectionId,
    createdAt: input.recordedAt,
    updatedAt: input.recordedAt,
    version: 1,
  });
  input.access.execute(
    context,
    `INSERT INTO ${CONNECTIONS_TABLES.secretEffects} (${secretEffectColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      record.secretEffectId,
      record.workspaceId,
      record.kind,
      record.state,
      record.credentialHandle,
      record.requestId,
      record.connectionId,
      record.createdAt,
      record.updatedAt,
      record.version,
    ],
  );
  return record;
};

export const requireSecretEffect = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess; readonly secretEffectId: SecretEffectId },
): SecretEffectRecord => {
  const record = readSecretEffect(context, input);
  if (record === null) throw new TypeError(`secret effect ${input.secretEffectId} does not exist`);
  return record;
};

interface SecretEffectMoveInput {
  readonly access: ConnectionsPersistenceAccess;
  readonly secretEffectId: SecretEffectId;
  readonly recordedAt: string;
}

const moveSecretEffect = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
  to: SecretEffectState,
): SecretEffectRecord => {
  const current = requireSecretEffect(context, input);
  if (!isAllowedSecretEffectMove(current.kind, current.state, to)) {
    throw new TypeError(`secret effect ${current.kind} cannot move from ${current.state} to ${to}`);
  }
  const moved = SecretEffectRecordSchema.parse({
    ...current,
    state: to,
    updatedAt: input.recordedAt,
    version: current.version + 1,
  });
  input.access.execute(
    context,
    `UPDATE ${CONNECTIONS_TABLES.secretEffects} SET state = ?, updated_at = ?, version = ? WHERE secret_effect_id = ?`,
    [moved.state, moved.updatedAt, moved.version, moved.secretEffectId],
  );
  return moved;
};

export const markSecretEffectApplied = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): SecretEffectRecord => moveSecretEffect(context, input, 'applied');

export const markSecretEffectAbandoned = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): SecretEffectRecord => moveSecretEffect(context, input, 'abandoned');

export const markSecretEffectRemoved = (
  context: TransactionContext,
  input: SecretEffectMoveInput,
): SecretEffectRecord => moveSecretEffect(context, input, 'removed');

const unfinishedCondition = SECRET_EFFECT_KINDS.flatMap((kind) =>
  SECRET_EFFECT_STATES.filter((state) => !isTerminalSecretEffectState(kind, state)).map(
    (state) => `(kind = '${kind}' AND state = '${state}')`,
  ),
).join(' OR ');

export const listUnfinishedSecretEffects = (
  context: TransactionContext,
  input: { readonly access: ConnectionsPersistenceAccess },
): readonly SecretEffectRecord[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${secretEffectColumns} FROM ${CONNECTIONS_TABLES.secretEffects} WHERE ${unfinishedCondition} ORDER BY created_at, secret_effect_id`,
    )
    .map((row) => secretEffectOfRow(row));
