import { Data } from 'effect';
import { z } from 'zod';
import { parseJsonAnySpelling } from '../../contracts/index.js';
import { generatedIdCheck, safeTokenCheck } from '../../contracts/persistence-checks.js';
import type { HumanId } from '../../identity/index.js';
import { type StoredRows, type TransactionContext, type StoredRow } from '../../resources/index.js';
import type { ControlChangeProposalV2, ControlChangeRequest } from '../control-changes/index.js';
import { ControlChangeAcceptanceRejected } from '../decisions/assembly.js';
import {
  CAPABILITY_CONTROLS_FACT_ID,
  CapabilityControlsChangeDocumentSchema,
  ConnectionBindingIdSchema,
  DEFAULT_CAPABILITY_CONTROLS,
  capabilityControlsChangedFields,
  isNarrowerOrEqual,
  withWorstPriceMargin,
  type CapabilityControlDocumentField,
  type CapabilityControlsChangeDocument,
  type CapabilityControlsDocument,
} from './index.js';

export const CAPABILITY_CONTROLS_NARROWED_EVENT_TYPE =
  'authority.capability-controls.narrowed' as const;

export interface CapabilityControlsPersistenceDefinition {
  readonly factId: typeof CAPABILITY_CONTROLS_FACT_ID;
  readonly tableName: string;
  readonly createStatement: string;
}

export interface CapabilityControlsPersistenceAccess {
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

const controlsTable = 'stendar_authority_capability_controls';
const connectionBindingPrefix = 'con';

const positiveVersionCheck = (column: string): string =>
  `(typeof(${column}) = 'integer' AND ${column} > 0)`;

const documentJsonCheck = (column: string): string =>
  `(json_valid(${column}) AND json_type(${column}) = 'object')`;

export const CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS: readonly CapabilityControlsPersistenceDefinition[] =
  [
    {
      factId: CAPABILITY_CONTROLS_FACT_ID,
      tableName: controlsTable,
      createStatement: `CREATE TABLE IF NOT EXISTS ${controlsTable} (${[
        `binding_id TEXT PRIMARY KEY NOT NULL CHECK ${generatedIdCheck('binding_id', connectionBindingPrefix)}`,
        `workspace_id TEXT NOT NULL CHECK ${safeTokenCheck('workspace_id')}`,
        `document_json TEXT NOT NULL CHECK ${documentJsonCheck('document_json')}`,
        `version INTEGER NOT NULL CHECK ${positiveVersionCheck('version')}`,
        'updated_at TEXT NOT NULL CHECK (length(updated_at) > 0)',
      ].join(', ')})`,
    },
  ];

export type CapabilityControlsRead =
  | {
      readonly kind: 'controls';
      readonly bindingId: string;
      readonly document: CapabilityControlsDocument;
      readonly version: number;
    }
  | { readonly kind: 'none'; readonly bindingId: string };

export interface CapabilityControlsNarrowedAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: typeof CAPABILITY_CONTROLS_NARROWED_EVENT_TYPE;
  readonly actorId: HumanId;
  readonly evidence: {
    readonly bindingId: string;
    readonly version: number;
    readonly fields: readonly CapabilityControlDocumentField[];
    readonly document: CapabilityControlsDocument;
  };
}

export type CapabilityControlsNarrowResult = {
  readonly kind: 'narrowed' | 'version_conflict' | 'not_narrower';
  readonly document: CapabilityControlsDocument;
  readonly version: number;
};

export class CapabilityControlsStoredFactError extends Data.TaggedError(
  'CapabilityControlsStoredFactError',
)<{ readonly cause?: unknown }> {}

export class CapabilityControlsWorkspaceMismatchError extends Data.TaggedError(
  'CapabilityControlsWorkspaceMismatchError',
)<{ readonly bindingId: string }> {}

const recordedAtSchema = z.iso.datetime({ offset: true });
const expectedVersionSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

type StoredControls =
  | { readonly kind: 'absent' }
  | { readonly kind: 'foreign' }
  | {
      readonly kind: 'stored';
      readonly document: CapabilityControlsDocument;
      readonly version: number;
    };

const storedRowSchema = z
  .object({
    workspace_id: z.string().min(1),
    document_json: z.string(),
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

const storedFromRow = (row: StoredRow, workspaceId: string) =>
  row.decode('capability control', (row): StoredControls => {
    try {
      const parsedRow = storedRowSchema.parse(row);
      if (parsedRow.workspace_id !== workspaceId) return { kind: 'foreign' };
      const written = CapabilityControlsChangeDocumentSchema.parse(
        parseJsonAnySpelling(parsedRow.document_json),
      );
      return {
        kind: 'stored',
        document: withWorstPriceMargin(written, DEFAULT_CAPABILITY_CONTROLS),
        version: parsedRow.version,
      };
    } catch (cause) {
      throw new CapabilityControlsStoredFactError({ cause });
    }
  });

const readStored = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess;
    readonly bindingId: string;
    readonly workspaceId: string;
  },
): StoredControls => {
  const row = input.access.queryRows(
    context,
    `SELECT workspace_id, document_json, version FROM ${controlsTable} WHERE binding_id = ?`,
    [input.bindingId],
  ).first;
  return row === undefined ? { kind: 'absent' } : storedFromRow(row, input.workspaceId);
};

const defaultsAtVersionZero = {
  document: DEFAULT_CAPABILITY_CONTROLS,
  version: 0,
} as const;

export const readCapabilityControls = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess;
    readonly bindingIds: readonly string[];
    readonly workspaceId: string;
  },
): readonly CapabilityControlsRead[] =>
  input.bindingIds.map((bindingId) => {
    if (!ConnectionBindingIdSchema.safeParse(bindingId).success) return { kind: 'none', bindingId };
    const stored = readStored(context, { ...input, bindingId });
    const visible = stored.kind === 'stored' ? stored : defaultsAtVersionZero;
    return { kind: 'controls', bindingId, document: visible.document, version: visible.version };
  });

const storeControls = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess;
    readonly bindingId: string;
    readonly workspaceId: string;
    readonly stored: Exclude<StoredControls, { readonly kind: 'foreign' }>;
    readonly document: CapabilityControlsDocument;
    readonly version: number;
    readonly recordedAt: string;
  },
): void => {
  const documentJson = JSON.stringify(input.document);
  if (input.stored.kind === 'absent') {
    input.access.execute(
      context,
      `INSERT INTO ${controlsTable} (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, ?, ?)`,
      [input.bindingId, input.workspaceId, documentJson, input.version, input.recordedAt],
    );
  } else {
    input.access.execute(
      context,
      `UPDATE ${controlsTable} SET document_json = ?, version = ?, updated_at = ? WHERE binding_id = ?`,
      [documentJson, input.version, input.recordedAt, input.bindingId],
    );
  }
};

export const narrowCapabilityControls = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess;
    readonly bindingId: string;
    readonly workspaceId: string;
    readonly document: CapabilityControlsChangeDocument;
    readonly expectedVersion: number;
    readonly humanId: HumanId;
    readonly recordedAt: string;
    readonly appendAudit: (
      context: TransactionContext,
      record: CapabilityControlsNarrowedAuditRecord,
    ) => void;
  },
): CapabilityControlsNarrowResult => {
  if (!ConnectionBindingIdSchema.safeParse(input.bindingId).success) {
    throw new TypeError('capability controls narrow only connection bindings');
  }
  if (!recordedAtSchema.safeParse(input.recordedAt).success) {
    throw new TypeError('capability controls narrowing time must be an offset datetime');
  }
  if (!expectedVersionSchema.safeParse(input.expectedVersion).success) {
    throw new TypeError('capability controls expected version must be a nonnegative integer');
  }
  const parsedDocument = CapabilityControlsChangeDocumentSchema.safeParse(input.document);
  if (!parsedDocument.success) {
    throw new TypeError('capability controls document is invalid', { cause: parsedDocument.error });
  }
  const stored = readStored(context, input);
  if (stored.kind === 'foreign') {
    throw new CapabilityControlsWorkspaceMismatchError({ bindingId: input.bindingId });
  }
  const current = stored.kind === 'stored' ? stored : defaultsAtVersionZero;
  const next = withWorstPriceMargin(parsedDocument.data, current.document);
  if (current.version !== input.expectedVersion) {
    return { kind: 'version_conflict', document: current.document, version: current.version };
  }
  if (!isNarrowerOrEqual(next, current.document)) {
    return { kind: 'not_narrower', document: current.document, version: current.version };
  }
  const version = current.version + 1;
  storeControls(context, { ...input, stored, document: next, version });
  input.appendAudit(context, {
    id: `authority-capability-controls-narrowed-${input.bindingId}-${String(version)}`,
    recordedAt: input.recordedAt,
    scope: input.workspaceId,
    eventType: CAPABILITY_CONTROLS_NARROWED_EVENT_TYPE,
    actorId: input.humanId,
    evidence: {
      bindingId: input.bindingId,
      version,
      fields: capabilityControlsChangedFields(next, current.document),
      document: next,
    },
  });
  return { kind: 'narrowed', document: next, version };
};

type CapabilityControlsChangeProposal = Extract<
  ControlChangeProposalV2,
  { readonly kind: 'change_capability_controls' }
>;

type CapabilityControlsChangeRequest = ControlChangeRequest<CapabilityControlsChangeProposal>;

export const completeCapabilityControlsChange = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess;
    readonly workspaceId: string;
    readonly proposal: CapabilityControlsChangeProposal;
  },
): CapabilityControlsChangeProposal => {
  const { proposal } = input;
  const stored = readStored(context, {
    access: input.access,
    bindingId: proposal.bindingId,
    workspaceId: input.workspaceId,
  });
  if (stored.kind === 'foreign') return proposal;
  const current = stored.kind === 'stored' ? stored : defaultsAtVersionZero;
  return current.version === proposal.expectedVersion
    ? { ...proposal, document: withWorstPriceMargin(proposal.document, current.document) }
    : proposal;
};

export const readCapabilityControlsDecisionBaseline = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess;
    readonly request: CapabilityControlsChangeRequest;
  },
): CapabilityControlsDocument | null => {
  const { bindingId, expectedVersion } = input.request.proposal;
  const stored = readStored(context, {
    access: input.access,
    bindingId,
    workspaceId: input.request.workspaceId,
  });
  if (stored.kind === 'foreign') return null;
  const current = stored.kind === 'stored' ? stored : defaultsAtVersionZero;
  return current.version === expectedVersion ? current.document : null;
};

export const applyAcceptedCapabilityControls = (
  context: TransactionContext,
  input: {
    readonly access: CapabilityControlsPersistenceAccess;
    readonly request: CapabilityControlsChangeRequest;
    readonly recordedAt: string;
  },
): void => {
  const { bindingId, document, expectedVersion } = input.request.proposal;
  const stored = readStored(context, {
    access: input.access,
    bindingId,
    workspaceId: input.request.workspaceId,
  });
  if (stored.kind === 'foreign') throw new ControlChangeAcceptanceRejected();
  const current = stored.kind === 'stored' ? stored : defaultsAtVersionZero;
  if (current.version !== expectedVersion) throw new ControlChangeAcceptanceRejected();
  storeControls(context, {
    access: input.access,
    bindingId,
    workspaceId: input.request.workspaceId,
    stored,
    document: withWorstPriceMargin(document, current.document),
    version: expectedVersion + 1,
    recordedAt: input.recordedAt,
  });
};
