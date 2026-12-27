import { RefusedValueError } from '../contracts/index.js';
import { Data } from 'effect';
import { z } from 'zod';
import { type StoredRows, type TransactionContext, type StoredRow } from '../resources/index.js';
import type { ConnectorDefinitionDescriptor } from './index.js';

export const CONNECTORS_REVISIONS_FACT_ID = 'connectors.revisions';

export const CONNECTOR_REVISION_RECORDED_EVENT_TYPE = 'connectors.revision.recorded';

export interface ConnectorsPersistenceDefinition {
  readonly factId: string;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface ConnectorsPersistenceAccess {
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

const revisionsTable = 'stendar_connectors_revisions';

export const CONNECTORS_PERSISTENCE_DEFINITIONS: readonly ConnectorsPersistenceDefinition[] = [
  {
    factId: CONNECTORS_REVISIONS_FACT_ID,
    tableName: revisionsTable,
    createStatement: `CREATE TABLE IF NOT EXISTS ${revisionsTable} (${[
      "connector_id TEXT NOT NULL CHECK (length(connector_id) BETWEEN 3 AND 64 AND connector_id NOT GLOB '*[^a-z0-9-]*' AND connector_id NOT GLOB '-*' AND connector_id NOT GLOB '*-' AND connector_id NOT GLOB '*--*')",
      "revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision > 0)",
      "definition_digest TEXT NOT NULL CHECK (length(definition_digest) = 64 AND definition_digest NOT GLOB '*[^0-9a-f]*')",
      'first_recorded_at TEXT NOT NULL CHECK (length(first_recorded_at) > 0)',
      'PRIMARY KEY (connector_id, revision)',
    ].join(', ')})`,
  },
];

export class ConnectorRevisionDigestConflict extends Data.TaggedError(
  'ConnectorRevisionDigestConflict',
)<{
  readonly connectorId: string;
  readonly revision: number;
  readonly storedDigest: string;
  readonly definitionDigest: string;
}> {}

const storedRevisionSchema = z
  .object({
    connector_id: z.string(),
    revision: z.number().int().positive(),
    definition_digest: z.string(),
    first_recorded_at: z.string(),
  })
  .transform((row) => ({
    connectorId: row.connector_id,
    revision: row.revision,
    definitionDigest: row.definition_digest,
    firstRecordedAt: row.first_recorded_at,
  }));

const storedRevision = (row: StoredRow) =>
  row.decode(
    'connection',
    (row): ConnectorDefinitionDescriptor & { readonly firstRecordedAt: string } => {
      const parsed = storedRevisionSchema.safeParse(row);
      if (!parsed.success) {
        throw new RefusedValueError('stored connector revision row is invalid', {
          cause: parsed.error,
        });
      }
      return parsed.data;
    },
  );

const revisionColumns = 'connector_id, revision, definition_digest, first_recorded_at';

export const recordConnectorRevisions = (
  context: TransactionContext,
  input: {
    readonly access: ConnectorsPersistenceAccess;
    readonly descriptors: readonly ConnectorDefinitionDescriptor[];
    readonly recordedAt: string;
  },
): { readonly recorded: readonly ConnectorDefinitionDescriptor[] } => {
  const unrecorded = input.descriptors.filter((descriptor) => {
    const row = input.access.queryRows(
      context,
      `SELECT ${revisionColumns} FROM ${revisionsTable} WHERE connector_id = ? AND revision = ?`,
      [descriptor.connectorId, descriptor.revision],
    ).first;
    if (row === undefined) return true;
    const stored = storedRevision(row);
    if (stored.definitionDigest !== descriptor.definitionDigest) {
      throw new ConnectorRevisionDigestConflict({
        connectorId: descriptor.connectorId,
        revision: descriptor.revision,
        storedDigest: stored.definitionDigest,
        definitionDigest: descriptor.definitionDigest,
      });
    }
    return false;
  });
  const named = new Set<string>();
  for (const descriptor of input.descriptors) {
    const key = `${descriptor.connectorId} revision ${String(descriptor.revision)}`;
    if (named.has(key)) {
      throw new TypeError(`connector descriptors name ${key} more than once`);
    }
    named.add(key);
  }
  for (const descriptor of unrecorded) {
    input.access.execute(
      context,
      `INSERT INTO ${revisionsTable} (connector_id, revision, definition_digest, first_recorded_at) VALUES (?, ?, ?, ?)`,
      [descriptor.connectorId, descriptor.revision, descriptor.definitionDigest, input.recordedAt],
    );
  }
  return { recorded: unrecorded };
};

export const readConnectorRevisions = (
  context: TransactionContext,
  input: { readonly access: ConnectorsPersistenceAccess },
): readonly (ConnectorDefinitionDescriptor & { readonly firstRecordedAt: string })[] =>
  input.access
    .queryRows(
      context,
      `SELECT ${revisionColumns} FROM ${revisionsTable} ORDER BY connector_id, revision`,
    )
    .map((row) => storedRevision(row));
