import { randomBytes } from 'node:crypto';
import { Effect } from 'effect';
import {
  canonicalJsonSha256,
  canonicalJsonStringify,
  parseCanonicalJson,
} from '../../contracts/index.js';
import {
  SESSION_METHOD_CLASSES,
  VerifiedPrincipalContextSchema,
  type HumanSessionPrincipalContext,
  type VerifiedPrincipalContext,
} from '../../contracts/domain-envelopes.js';
import { sqlList } from '../../contracts/persistence-checks.js';
import { readHumanAuthority, readPrincipalSummary } from '../../identity/assembly.js';
import { DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS, humanId } from '../../identity/index.js';
import type { TrustedTimeObservation } from '../../lifecycle/index.js';
import type {
  StoredRow,
  ProductDatabaseResource,
  TransactionContext,
} from '../../resources/index.js';
import {
  holdsApprovalRoutingGrant,
  readActiveRouteForSelector,
  appendAuthorityAuditWithWorkspaceCopy,
  type AuthorityPersistenceAccess,
} from '../assembly.js';
import {
  interpretRouteSelector,
  type ControlChangeCategory,
  type RouteFallback,
} from '../index.js';
import {
  CONTROL_CHANGE_ASSIGNMENT_FACT_ID,
  controlChangeAssignmentExists,
  insertControlChangeAssignment,
  invalidateControlChangeAssignment,
  readControlChangeAssignment,
  type ControlChangeAssignmentRow,
} from '../assignments/assembly.js';
import {
  CONTROL_CHANGE_CREDENTIAL_PENDING_LIMIT,
  CONTROL_CHANGE_PRINCIPAL_PENDING_LIMIT,
  CONTROL_CHANGE_REQUEST_LIFETIME_MILLISECONDS,
  CONTROL_CHANGE_SAME_TERMS_LIMIT,
  ControlChangeCreateInputV2Schema,
  ControlChangeCreateProposalV2Schema,
  ControlChangeProposalV2Schema,
  CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE,
  categoryForControlChangeKindV2,
  controlChangeDisclosure,
  controlChangeDisclosureDigest,
  controlChangeGrantTerms,
  controlChangeGrantTermsDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
  secretMaterialFieldIssues,
  type ControlChangeAcceptanceGate,
  type ControlChangeAssignment,
  type ControlChangeRequestState,
  type ControlChangeCreateInput,
  type ControlChangeCreateInputV2,
  type ControlChangeCreateProposalV2,
  type ControlChangeCreateResult,
  type ControlChangeListResult,
  type ControlChangeVisiblePage,
  type ControlChangeProposalV2,
  type ControlChangeReadResult,
  type ControlChangeRecoveryResult,
  type ControlChangeRequest,
  type ControlChangeRequestId,
  type ControlChangeRequestV2,
  type ControlChangeRetryResult,
  type ControlChangeCredentialReceipt,
  type ControlChangeGrantTerms,
  type ControlChangeSameTerms,
  type ControlChangeSameTermsPreview,
  type ControlChangeWithdrawalResult,
  type SecretMaterialFieldIssues,
  ControlChangeRecoveryInputSchema,
  ControlChangeRetryInputSchema,
} from './index.js';
import { CONTROL_CHANGE_V2_TABLES, type ControlChangeTableSet } from './tables.js';

export { CONTROL_CHANGE_V2_TABLES } from './tables.js';
export type { ControlChangeTableSet } from './tables.js';

export const CONTROL_CHANGE_FACT_IDS = {
  requests: 'authority.control-change-requests',
  bindings: 'authority.idempotency-bindings',
} as const;

const decisionFactId = 'authority.decisions';

export const CONTROL_CHANGE_V2_PERSISTENCE_DEFINITIONS = [
  {
    factId: CONTROL_CHANGE_FACT_IDS.requests,
    tableName: CONTROL_CHANGE_V2_TABLES.requests,
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_authority_control_change_requests_v2 (id TEXT PRIMARY KEY, requester_kind TEXT NOT NULL CHECK (requester_kind IN ('human', 'agent', 'automation')), requester_id TEXT NOT NULL, requester_credential_id TEXT, workspace_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 64), category TEXT NOT NULL CHECK (category IN ('financial_authority', 'policy', 'human_security', 'integration_access', 'execution_controls')), proposed_revision_json TEXT NOT NULL, revision_digest TEXT NOT NULL CHECK (length(revision_digest) = 64), disclosure_json TEXT NOT NULL, disclosure_digest TEXT NOT NULL CHECK (length(disclosure_digest) = 64), target_credential_id TEXT, expires_at TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending', 'requester_withdrawn', 'approval_expired', 'accepted', 'rejected')), pending_reason TEXT, decision_epoch INTEGER NOT NULL CHECK (decision_epoch > 0), record_version INTEGER NOT NULL CHECK (record_version > 0), caller_request_id TEXT NOT NULL, runtime_instance_id TEXT NOT NULL, created_at TEXT NOT NULL, CHECK ((requester_kind = 'human' AND requester_credential_id IS NULL) OR (requester_kind IN ('agent', 'automation') AND requester_credential_id IS NOT NULL)), CHECK ((kind = 'change_credential_scopes' AND target_credential_id IS NOT NULL) OR (kind <> 'change_credential_scopes' AND target_credential_id IS NULL)), CHECK ((state = 'pending' AND pending_reason = 'approval_destination_unavailable') OR (state = 'pending' AND pending_reason IS NULL) OR (state <> 'pending' AND pending_reason IS NULL)))",
  },
  {
    factId: CONTROL_CHANGE_FACT_IDS.bindings,
    tableName: CONTROL_CHANGE_V2_TABLES.bindings,
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_authority_control_change_bindings_v2 (principal_kind TEXT NOT NULL, principal_id TEXT NOT NULL, workspace_id TEXT NOT NULL, operation_id TEXT NOT NULL, operation_contract_digest TEXT NOT NULL, idempotency_key TEXT NOT NULL, intent_digest TEXT NOT NULL, request_id TEXT NOT NULL REFERENCES stendar_authority_control_change_requests_v2(id), PRIMARY KEY (principal_kind, principal_id, workspace_id, operation_id, idempotency_key))',
  },
  {
    factId: CONTROL_CHANGE_ASSIGNMENT_FACT_ID,
    tableName: CONTROL_CHANGE_V2_TABLES.assignments,
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_authority_control_change_assignments_v2 (request_id TEXT PRIMARY KEY REFERENCES stendar_authority_control_change_requests_v2(id), assignment_version INTEGER NOT NULL CHECK (assignment_version = 1), request_version INTEGER NOT NULL CHECK (request_version > 0), revision_digest TEXT NOT NULL, decision_epoch INTEGER NOT NULL CHECK (decision_epoch > 0), selector_key TEXT NOT NULL, route_revision INTEGER NOT NULL CHECK (route_revision > 0), assigned_human_id TEXT NOT NULL, human_authority_epoch INTEGER NOT NULL CHECK (human_authority_epoch > 0), fallback_human_id TEXT, fallback_delay_ms INTEGER, runtime_instance_id TEXT NOT NULL, cause TEXT NOT NULL CHECK (cause IN ('initial_resolution', 'retry_routing')), assigned_at TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active', 'invalidated')), CHECK ((fallback_human_id IS NULL AND fallback_delay_ms IS NULL) OR (fallback_human_id IS NOT NULL AND fallback_delay_ms IS NOT NULL AND fallback_delay_ms > 0)))",
  },
  {
    factId: decisionFactId,
    tableName: CONTROL_CHANGE_V2_TABLES.decisions,
    createStatement: `CREATE TABLE IF NOT EXISTS stendar_authority_decisions_v2 (request_id TEXT PRIMARY KEY, outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected')), record_version INTEGER NOT NULL CHECK (record_version > 0), revision_digest TEXT NOT NULL CHECK (length(revision_digest) = 64), assignment_version INTEGER NOT NULL CHECK (assignment_version > 0), decision_epoch INTEGER NOT NULL CHECK (decision_epoch > 0), human_id TEXT NOT NULL, session_id TEXT NOT NULL, method_class TEXT NOT NULL CHECK (method_class IN (${sqlList(SESSION_METHOD_CLASSES)})), credential_id TEXT, recorded_at TEXT NOT NULL)`,
  },
] as const;

export const CONTROL_CHANGE_TERMS_DIGEST_PERSISTENCE_DEFINITIONS = [
  {
    factId: CONTROL_CHANGE_FACT_IDS.requests,
    tableName: CONTROL_CHANGE_V2_TABLES.requests,
    createStatement:
      "ALTER TABLE stendar_authority_control_change_requests_v2 ADD COLUMN terms_digest TEXT CHECK (terms_digest IS NULL OR (length(terms_digest) = 64 AND terms_digest NOT GLOB '*[^0-9a-f]*'))",
  },
  {
    factId: CONTROL_CHANGE_FACT_IDS.requests,
    tableName: 'stendar_authority_control_change_requests_v2_terms',
    createStatement:
      'CREATE INDEX IF NOT EXISTS stendar_authority_control_change_requests_v2_terms ON stendar_authority_control_change_requests_v2 (kind, state, terms_digest)',
  },
] as const;

const pendingRequestsIndex = 'stendar_authority_control_change_requests_v2_pending';

export const CONTROL_CHANGE_PENDING_INDEX_PERSISTENCE_DEFINITION = {
  factId: CONTROL_CHANGE_FACT_IDS.requests,
  tableName: pendingRequestsIndex,
  createStatement: `CREATE INDEX IF NOT EXISTS ${pendingRequestsIndex} ON ${CONTROL_CHANGE_V2_TABLES.requests} (workspace_id, expires_at, id) WHERE state = 'pending'`,
} as const;

type ParsedCreateProposal =
  | { readonly kind: 'parsed'; readonly proposal: ControlChangeCreateProposalV2 }
  | { readonly kind: 'invalid' };

type ParsedCreateInput =
  | { readonly kind: 'parsed'; readonly input: ControlChangeCreateInputV2 }
  | { readonly kind: 'secret-material'; readonly fieldIssues: SecretMaterialFieldIssues }
  | { readonly kind: 'invalid' };

type CapabilityControlsChangeProposal = Extract<
  ControlChangeProposalV2,
  { readonly kind: 'change_capability_controls' }
>;

export type ControlChangeProposalCompleters = {
  readonly change_capability_controls?: (
    context: TransactionContext,
    input: {
      readonly access: AuthorityPersistenceAccess;
      readonly workspaceId: string;
      readonly proposal: CapabilityControlsChangeProposal;
    },
  ) => CapabilityControlsChangeProposal;
};

interface ProposalCodec<Proposal extends ControlChangeProposalV2> {
  readonly parseProposal: (value: unknown) => Proposal;
  readonly parseCreateProposal: (value: unknown) => ParsedCreateProposal;
  readonly parseCreateInput: (value: unknown) => ParsedCreateInput;
  readonly admits: (
    identity: PrincipalIdentity,
    proposal: ControlChangeCreateProposalV2,
  ) => boolean;
}

const m3Proposals: ProposalCodec<ControlChangeProposalV2> = {
  parseProposal: (value) => ControlChangeProposalV2Schema.parse(value),
  parseCreateProposal: (value) => {
    const parsed = ControlChangeCreateProposalV2Schema.safeParse(value);
    return parsed.success
      ? { kind: 'parsed', proposal: parsed.data }
      : { kind: 'invalid' as const };
  },
  parseCreateInput: (value) => {
    const parsed = ControlChangeCreateInputV2Schema.safeParse(value);
    if (parsed.success) return { kind: 'parsed', input: parsed.data };
    const fieldIssues = secretMaterialFieldIssues(parsed.error);
    return fieldIssues === undefined
      ? { kind: 'invalid' }
      : { kind: 'secret-material', fieldIssues };
  },
  admits: (identity, proposal) => {
    if (proposal.kind === 'create_standing_authorization') {
      if (proposal.document.workspaceId !== identity.workspaceId) return false;
      if (identity.kind === 'human') return true;
      return (
        proposal.document.subject.principalKind === identity.kind &&
        proposal.document.subject.principalId === identity.id
      );
    }
    if (identity.kind === 'human') return true;
    if (proposal.kind === 'grant_emergency_authority') return false;
    return true;
  },
};

export interface ControlChangeAuditRecord {
  readonly id: string;
  readonly recordedAt: string;
  readonly scope: string;
  readonly eventType: string;
  readonly actorId: string | null;
  readonly evidence: {
    readonly requestId: string;
    readonly recordVersion: number;
    readonly decisionEpoch: number;
    readonly category: string;
    readonly revisionDigest: string;
    readonly state: string;
  };
}

interface ClockSample {
  readonly now: number;
  readonly trusted: boolean;
  readonly recordedAt: string;
}

interface PrincipalIdentity {
  readonly kind: 'human' | 'agent' | 'automation';
  readonly id: string;
  readonly credentialId: string | null;
  readonly workspaceId: string;
}

interface RequestRow<Proposal extends ControlChangeProposalV2> {
  readonly id: ControlChangeRequestId;
  readonly requesterKind: 'human' | 'agent' | 'automation';
  readonly requesterId: string;
  readonly workspaceId: string;
  readonly category: ControlChangeCategory;
  readonly proposal: Proposal;
  readonly revisionDigest: string;
  readonly disclosureDigest: string;
  readonly expiresAt: string;
  readonly state: ControlChangeRequestState;
  readonly pendingReason: 'approval_destination_unavailable' | null;
  readonly decisionEpoch: number;
  readonly recordVersion: number;
  readonly callerRequestId: string;
}

interface BindingRow {
  readonly intentDigest: string;
  readonly requestId: string;
  readonly operationContractDigest: string;
}

interface Work<Proposal extends ControlChangeProposalV2> {
  readonly access: AuthorityPersistenceAccess;
  readonly time: ClockSample;
  readonly appendAudit: (context: TransactionContext, record: ControlChangeAuditRecord) => void;
  readonly runtimeInstanceId: string;
  readonly tables: ControlChangeTableSet;
  readonly proposals: ProposalCodec<Proposal>;
  readonly completers: ControlChangeProposalCompleters;
}

type WorkInput = Omit<Work<ControlChangeProposalV2>, 'tables' | 'proposals' | 'completers'>;

const resolveWork = (input: WorkInput): Work<ControlChangeProposalV2> => ({
  access: input.access,
  time: input.time,
  appendAudit: input.appendAudit,
  runtimeInstanceId: input.runtimeInstanceId,
  tables: CONTROL_CHANGE_V2_TABLES,
  proposals: m3Proposals,
  completers: {},
});

const requesterRequestIdsSql = (tables: ControlChangeTableSet): string =>
  `SELECT id FROM ${tables.requests} WHERE requester_kind = ? AND requester_id = ? AND workspace_id = ? ORDER BY rowid`;

const visibleRequestPageSql = (
  tables: ControlChangeTableSet,
  phase: 'pending' | 'terminal',
): string => {
  const stateSql =
    phase === 'pending' ? "requests.state = 'pending'" : "requests.state <> 'pending'";
  const rowSql =
    phase === 'pending' ? '(? IS NULL OR requests.rowid > ?)' : '(? IS NULL OR requests.rowid < ?)';
  const direction = phase === 'pending' ? 'ASC' : 'DESC';
  return `SELECT requests.id AS id, requests.rowid AS rowid FROM ${tables.requests} AS requests WHERE ${requestVisibilitySql(tables)} AND ${stateSql} AND ${rowSql} ORDER BY requests.rowid ${direction} LIMIT ?`;
};

const requestVisibilitySql = (tables: ControlChangeTableSet): string =>
  `requests.workspace_id = ? AND ((requests.requester_kind = ? AND requests.requester_id = ?) OR (? = 1 AND EXISTS (SELECT 1 FROM ${tables.assignments} AS assignments WHERE assignments.request_id = requests.id AND assignments.assigned_human_id = ?)))`;

const requestVisibilityParameters = (
  caller: VerifiedPrincipalContext,
): readonly [string, string, string, 0 | 1, string] => {
  const identity = principalIdentity(caller);
  return caller.kind === 'human-session'
    ? [identity.workspaceId, identity.kind, identity.id, 1, caller.humanId]
    : [identity.workspaceId, identity.kind, identity.id, 0, ''];
};

const countOfRow = (row: StoredRow) => row.decode('count', ({ count }) => Number(count));

const changed = (context: TransactionContext, access: AuthorityPersistenceAccess): number =>
  countOfRow(access.queryRows(context, 'SELECT changes() AS count').only);

const principalIdentity = (principal: VerifiedPrincipalContext): PrincipalIdentity =>
  principal.kind === 'human-session'
    ? {
        kind: 'human',
        id: principal.humanId,
        credentialId: null,
        workspaceId: principal.workspaceId,
      }
    : {
        kind: principal.principalKind,
        id: principal.principalId,
        credentialId: principal.credentialId,
        workspaceId: principal.workspaceId,
      };

const sameRequester = (
  principal: VerifiedPrincipalContext,
  request: RequestRow<ControlChangeProposalV2>,
): boolean => {
  const identity = principalIdentity(principal);
  return (
    identity.kind === request.requesterKind &&
    identity.id === request.requesterId &&
    identity.workspaceId === request.workspaceId
  );
};

const sampleClock = (clock: {
  readonly wallClockNow: () => Effect.Effect<number>;
  readonly readCheckpoint: () => Effect.Effect<{
    readonly status: 'trusted' | 'clock_uncertain';
  } | null>;
}): Effect.Effect<ClockSample> =>
  Effect.gen(function* () {
    const now = yield* clock.wallClockNow();
    const checkpoint = yield* clock.readCheckpoint();
    if (!Number.isSafeInteger(now)) throw new TypeError('invalid trusted clock');
    return {
      now,
      trusted: checkpoint?.status === 'trusted',
      recordedAt: new Date(now).toISOString(),
    };
  });

const expireDuePending = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  work: Work<Proposal>,
  sql: string,
  parameters: readonly unknown[],
): void => {
  if (!work.time.trusted) return;
  const rows = work.access.queryRows(context, sql, [
    ...parameters,
    new Date(work.time.now).toISOString(),
  ]);
  rows.map((row) => {
    const loaded = loadRequest(context, work, requestIdOfRow(row));
    if (loaded === null) throw new TypeError('pending control-change request disappeared');
    return expireIfDue(context, work, loaded);
  });
};

const countValue = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  sql: string,
  parameters: readonly unknown[],
): number => {
  const count = countOfRow(access.queryRows(context, sql, parameters).only);
  if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('invalid pending count');
  return count;
};

type RequestStore<Proposal extends ControlChangeProposalV2> = Pick<
  Work<Proposal>,
  'access' | 'tables' | 'proposals'
>;

const parseProposal = <Proposal extends ControlChangeProposalV2>(
  proposals: ProposalCodec<Proposal>,
  value: string,
): Proposal => {
  try {
    return proposals.parseProposal(parseCanonicalJson(value));
  } catch (cause) {
    throw new TypeError('invalid control-change revision', { cause });
  }
};

const requestOfRow = <Proposal extends ControlChangeProposalV2>(
  row: StoredRow,
  proposals: ProposalCodec<Proposal>,
) =>
  row.decode('change request', (row): RequestRow<Proposal> => {
    if (
      typeof row.id !== 'string' ||
      (row.requester_kind !== 'human' &&
        row.requester_kind !== 'agent' &&
        row.requester_kind !== 'automation') ||
      typeof row.requester_id !== 'string' ||
      typeof row.workspace_id !== 'string' ||
      typeof row.kind !== 'string' ||
      (row.category !== 'financial_authority' &&
        row.category !== 'policy' &&
        row.category !== 'human_security' &&
        row.category !== 'integration_access' &&
        row.category !== 'execution_controls') ||
      typeof row.proposed_revision_json !== 'string' ||
      typeof row.revision_digest !== 'string' ||
      typeof row.disclosure_digest !== 'string' ||
      typeof row.expires_at !== 'string' ||
      (row.state !== 'pending' &&
        row.state !== 'requester_withdrawn' &&
        row.state !== 'approval_expired' &&
        row.state !== 'accepted' &&
        row.state !== 'rejected') ||
      (row.pending_reason !== null && row.pending_reason !== 'approval_destination_unavailable') ||
      !Number.isSafeInteger(row.decision_epoch) ||
      !Number.isSafeInteger(row.record_version) ||
      typeof row.caller_request_id !== 'string' ||
      !Number.isFinite(Date.parse(row.expires_at))
    ) {
      throw new TypeError('invalid control-change request');
    }
    const proposal = parseProposal(proposals, row.proposed_revision_json);
    if (
      proposal.kind !== row.kind ||
      row.category !== categoryForControlChangeKindV2(proposal.kind) ||
      row.revision_digest !== controlChangeRevisionDigest(proposal) ||
      row.disclosure_digest !== controlChangeDisclosureDigest(proposal)
    ) {
      throw new TypeError('invalid control-change request');
    }
    return {
      id: controlChangeRequestId(row.id),
      requesterKind: row.requester_kind,
      requesterId: row.requester_id,
      workspaceId: row.workspace_id,
      category: row.category,
      proposal,
      revisionDigest: row.revision_digest,
      disclosureDigest: row.disclosure_digest,
      expiresAt: row.expires_at,
      state: row.state,
      pendingReason: row.pending_reason,
      decisionEpoch: Number(row.decision_epoch),
      recordVersion: Number(row.record_version),
      callerRequestId: row.caller_request_id,
    };
  });

const requestIdOfRow = (row: StoredRow) =>
  row.decode('change request', ({ id }): string => {
    if (typeof id !== 'string') throw new TypeError('invalid control-change request');
    return id;
  });

const loadRequest = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  store: RequestStore<Proposal>,
  requestId: string,
): RequestRow<Proposal> | null => {
  const row = store.access.queryRows(
    context,
    `SELECT id, requester_kind, requester_id, workspace_id, kind, category, proposed_revision_json, revision_digest, disclosure_digest, expires_at, state, pending_reason, decision_epoch, record_version, caller_request_id FROM ${store.tables.requests} WHERE id = ?`,
    [requestId],
  ).first;
  return row === undefined ? null : requestOfRow(row, store.proposals);
};

const toAssignment = (row: ControlChangeAssignmentRow | null): ControlChangeAssignment | null =>
  row === null
    ? null
    : {
        version: 1,
        requestVersion: row.requestVersion,
        revisionDigest: row.revisionDigest,
        decisionEpoch: row.decisionEpoch,
        selectorKey: row.selectorKey,
        routeRevision: row.routeRevision,
        assignedHumanId: row.assignedHumanId,
        humanAuthorityEpoch: row.humanAuthorityEpoch,
        fallback: row.fallback,
        runtimeInstanceId: row.runtimeInstanceId,
        cause: row.cause,
        assignedAt: row.assignedAt,
        status: row.status,
      };

const toRequest = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  request: RequestRow<Proposal>,
): ControlChangeRequest<Proposal> => ({
  id: request.id,
  requester: { kind: request.requesterKind, id: request.requesterId },
  requesterDisplayName: readPrincipalSummary(context, access, {
    kind: request.requesterKind,
    id: request.requesterId,
  }).displayName,
  workspaceId: request.workspaceId,
  category: request.category,
  proposal: request.proposal,
  revisionDigest: request.revisionDigest,
  disclosureDigest: request.disclosureDigest,
  expiresAt: request.expiresAt,
  state: request.state,
  pendingReason: request.pendingReason,
  decisionEpoch: request.decisionEpoch,
  recordVersion: request.recordVersion,
  callerRequestId: request.callerRequestId,
  assignment: toAssignment(readControlChangeAssignment(context, access, request.id)),
});

const canRead = (
  principal: VerifiedPrincipalContext,
  request: RequestRow<ControlChangeProposalV2>,
  assignment: ControlChangeAssignment | null,
): boolean =>
  sameRequester(principal, request) ||
  (principal.kind === 'human-session' &&
    assignment !== null &&
    assignment.assignedHumanId === humanId(principal.humanId));

const audit = (
  context: TransactionContext,
  work: Work<ControlChangeProposalV2>,
  request: RequestRow<ControlChangeProposalV2>,
  eventType: string,
  actorId: string | null,
): void => {
  appendAuthorityAuditWithWorkspaceCopy(context, {
    appendAudit: work.appendAudit,
    workspaceId: request.workspaceId,
    record: {
      id: `authority-control-change-${eventType}-${request.id}-${request.recordVersion}`,
      recordedAt: work.time.recordedAt,
      scope: 'authority',
      eventType,
      actorId,
      evidence: {
        requestId: request.id,
        recordVersion: request.recordVersion,
        decisionEpoch: request.decisionEpoch,
        category: request.category,
        revisionDigest: request.revisionDigest,
        state: request.state,
      },
    },
  });
};

const expireIfDue = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  work: Work<Proposal>,
  request: RequestRow<Proposal>,
): RequestRow<Proposal> => {
  if (!work.time.trusted || request.state !== 'pending') return request;
  if (Date.parse(request.expiresAt) > work.time.now) return request;
  work.access.execute(
    context,
    `UPDATE ${work.tables.requests} SET state = 'approval_expired', pending_reason = NULL, decision_epoch = decision_epoch + 1, record_version = record_version + 1 WHERE id = ? AND state = 'pending'`,
    [request.id],
  );
  if (changed(context, work.access) !== 1) {
    const current = loadRequest(context, work, request.id);
    if (current === null) throw new TypeError('expired control-change request disappeared');
    return current;
  }
  invalidateControlChangeAssignment(context, work.access, request.id);
  const expired = loadRequest(context, work, request.id);
  if (expired === null) throw new TypeError('expired control-change request disappeared');
  audit(context, work, expired, 'authority.control-change.expire', null);
  return expired;
};

const considerRoute = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  selectorKey: string,
):
  | { readonly kind: 'absent' }
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'match';
      readonly selectorKey: string;
      readonly revision: number;
      readonly epoch: number;
      readonly fallback: RouteFallback;
      readonly humanId: string;
    } => {
  const route = readActiveRouteForSelector(context, access, selectorKey);
  if (route === null) return { kind: 'absent' };
  const authority = readHumanAuthority(context, access, route.primaryHumanId);
  if (authority.state !== 'active') return { kind: 'unavailable' };
  return {
    kind: 'match',
    selectorKey: route.selectorKey,
    revision: route.revision,
    epoch: authority.epoch,
    fallback: route.fallback,
    humanId: route.primaryHumanId,
  };
};

const resolveDestination = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  category: ControlChangeCategory,
):
  | { readonly kind: 'unavailable' }
  | {
      readonly kind: 'match';
      readonly selectorKey: string;
      readonly revision: number;
      readonly epoch: number;
      readonly fallback: RouteFallback;
      readonly humanId: string;
    } => {
  const categorySelector = interpretRouteSelector({
    kind: 'control_change_category',
    category,
  });
  if (categorySelector.kind !== 'supported') throw new TypeError('invalid control-change category');
  const categoryRoute = considerRoute(context, access, categorySelector.selectorKey);
  if (categoryRoute.kind !== 'absent') return categoryRoute;
  const globalSelector = interpretRouteSelector({ kind: 'global' });
  if (globalSelector.kind !== 'supported') throw new TypeError('invalid global route selector');
  const globalRoute = considerRoute(context, access, globalSelector.selectorKey);
  return globalRoute.kind === 'absent' ? { kind: 'unavailable' } : globalRoute;
};

const duplicateIdOfRow = (row: StoredRow) =>
  row.decode('change request', ({ id }): string | null => (typeof id === 'string' ? id : null));

const bindingOfRow = (row: StoredRow) =>
  row.decode('repeated request', (row): BindingRow => {
    if (
      typeof row.intent_digest !== 'string' ||
      typeof row.request_id !== 'string' ||
      typeof row.operation_contract_digest !== 'string'
    ) {
      throw new TypeError('invalid idempotency binding');
    }
    return {
      intentDigest: row.intent_digest,
      requestId: row.request_id,
      operationContractDigest: row.operation_contract_digest,
    };
  });

const findBinding = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  tables: ControlChangeTableSet,
  identity: PrincipalIdentity,
  key: Pick<ControlChangeCreateInput, 'operationId' | 'idempotencyKey'>,
): BindingRow | null => {
  const row = access.queryRows(
    context,
    `SELECT intent_digest, request_id, operation_contract_digest FROM ${tables.bindings} WHERE principal_kind = ? AND principal_id = ? AND workspace_id = ? AND operation_id = ? AND idempotency_key = ?`,
    [identity.kind, identity.id, identity.workspaceId, key.operationId, key.idempotencyKey],
  ).first;
  return row === undefined ? null : bindingOfRow(row);
};

const insertBinding = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  tables: ControlChangeTableSet,
  identity: PrincipalIdentity,
  body: Pick<
    ControlChangeCreateInput,
    'operationId' | 'operationContractDigest' | 'idempotencyKey'
  >,
  intentDigest: string,
  requestId: string,
): void => {
  access.execute(
    context,
    `INSERT INTO ${tables.bindings} (principal_kind, principal_id, workspace_id, operation_id, operation_contract_digest, idempotency_key, intent_digest, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      identity.kind,
      identity.id,
      identity.workspaceId,
      body.operationId,
      body.operationContractDigest,
      body.idempotencyKey,
      intentDigest,
      requestId,
    ],
  );
};

const visible = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  work: Work<Proposal>,
  principal: VerifiedPrincipalContext,
  requestId: string,
):
  | {
      readonly request: ControlChangeRequest<Proposal>;
      readonly row: RequestRow<Proposal>;
    }
  | { readonly kind: 'unknown' } => {
  if (!/^ccr_[0-9a-f]{32}$/u.test(requestId)) return { kind: 'unknown' };
  const loaded = loadRequest(context, work, requestId);
  if (loaded === null) return { kind: 'unknown' };
  const row = expireIfDue(context, work, loaded);
  const request = toRequest(context, work.access, row);
  if (!canRead(principal, row, request.assignment)) return { kind: 'unknown' };
  return { request, row };
};

const withDefaultCredentialExpiry = (
  proposal: ControlChangeCreateProposalV2,
  now: number,
): ControlChangeProposalV2 =>
  proposal.kind === 'issue_credential'
    ? {
        ...proposal,
        expiresAt:
          proposal.expiresAt ??
          new Date(now + DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS).toISOString(),
      }
    : proposal;

const completedProposal = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly completers: ControlChangeProposalCompleters;
    readonly workspaceId: string;
    readonly proposal: ControlChangeProposalV2;
  },
): ControlChangeProposalV2 => {
  const { proposal } = input;
  const complete = input.completers.change_capability_controls;
  return proposal.kind === 'change_capability_controls' && complete !== undefined
    ? complete(context, { access: input.access, workspaceId: input.workspaceId, proposal })
    : proposal;
};

const createRequest = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  input: Work<Proposal> & {
    readonly principal: VerifiedPrincipalContext;
    readonly body: ControlChangeCreateInputV2;
  },
): ControlChangeCreateResult<Proposal> => {
  const identity = principalIdentity(input.principal);
  const intentDigest = controlChangeRevisionDigest(input.body.proposal);
  const proposal = completedProposal(context, {
    access: input.access,
    completers: input.completers,
    workspaceId: identity.workspaceId,
    proposal: withDefaultCredentialExpiry(input.body.proposal, input.time.now),
  });
  const revisionDigest = controlChangeRevisionDigest(proposal);
  const binding = findBinding(context, input.access, input.tables, identity, input.body);
  if (binding !== null) {
    if (
      binding.intentDigest !== intentDigest ||
      binding.operationContractDigest !== input.body.operationContractDigest
    ) {
      return { kind: 'rejected', reason: 'idempotency-mismatch' };
    }
    const existing = loadRequest(context, input, binding.requestId);
    if (existing === null) throw new TypeError('idempotency binding has no request');
    return {
      kind: 'accepted',
      request: toRequest(context, input.access, expireIfDue(context, input, existing)),
    };
  }
  if (identity.kind !== 'human') {
    expireDuePending(
      context,
      input,
      `SELECT id FROM ${input.tables.requests} WHERE requester_kind = ? AND requester_id = ? AND workspace_id = ? AND state = 'pending' AND expires_at <= ?`,
      [identity.kind, identity.id, identity.workspaceId],
    );
    if (proposal.kind === 'change_credential_scopes') {
      expireDuePending(
        context,
        input,
        `SELECT id FROM ${input.tables.requests} WHERE requester_kind IN ('agent', 'automation') AND workspace_id = ? AND state = 'pending' AND target_credential_id = ? AND expires_at <= ?`,
        [identity.workspaceId, proposal.credentialId],
      );
    }
    const duplicate = input.access.queryRows(
      context,
      `SELECT id FROM ${input.tables.requests} WHERE requester_kind = ? AND requester_id = ? AND workspace_id = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM ${input.tables.bindings} WHERE request_id = ${input.tables.requests}.id AND intent_digest = ?) ORDER BY rowid LIMIT 1`,
      [identity.kind, identity.id, identity.workspaceId, intentDigest],
    ).first;
    const duplicateId = duplicate === undefined ? null : duplicateIdOfRow(duplicate);
    if (duplicateId !== null) {
      const pending = loadRequest(context, input, duplicateId);
      if (pending === null) throw new TypeError('pending control-change request disappeared');
      const current = expireIfDue(context, input, pending);
      if (current.state === 'pending') {
        insertBinding(
          context,
          input.access,
          input.tables,
          identity,
          input.body,
          intentDigest,
          current.id,
        );
        return {
          kind: 'accepted',
          request: toRequest(context, input.access, current),
        };
      }
    }
    const pendingCount = countValue(
      context,
      input.access,
      `SELECT COUNT(*) AS count FROM ${input.tables.requests} WHERE requester_kind = ? AND requester_id = ? AND workspace_id = ? AND state = 'pending'`,
      [identity.kind, identity.id, identity.workspaceId],
    );
    if (pendingCount >= CONTROL_CHANGE_PRINCIPAL_PENDING_LIMIT) {
      return { kind: 'rejected', reason: 'admission-limited', limit: 'principal' };
    }
    if (proposal.kind === 'change_credential_scopes') {
      const credentialCount = countValue(
        context,
        input.access,
        `SELECT COUNT(*) AS count FROM ${input.tables.requests} WHERE requester_kind IN ('agent', 'automation') AND workspace_id = ? AND state = 'pending' AND target_credential_id = ?`,
        [identity.workspaceId, proposal.credentialId],
      );
      if (credentialCount >= CONTROL_CHANGE_CREDENTIAL_PENDING_LIMIT) {
        return { kind: 'rejected', reason: 'admission-limited', limit: 'credential' };
      }
    }
  }
  if (!input.time.trusted) return { kind: 'rejected', reason: 'clock-uncertain' };
  if (!Number.isSafeInteger(input.time.now + CONTROL_CHANGE_REQUEST_LIFETIME_MILLISECONDS)) {
    throw new TypeError('invalid approval expiry');
  }
  const requestId = controlChangeRequestId(`ccr_${randomBytes(16).toString('hex')}`);
  const destination = resolveDestination(
    context,
    input.access,
    categoryForControlChangeKindV2(proposal.kind),
  );
  const expiresAt = new Date(
    input.time.now + CONTROL_CHANGE_REQUEST_LIFETIME_MILLISECONDS,
  ).toISOString();
  input.access.execute(
    context,
    `INSERT INTO ${input.tables.requests} (id, requester_kind, requester_id, requester_credential_id, workspace_id, kind, category, proposed_revision_json, revision_digest, disclosure_json, disclosure_digest, terms_digest, target_credential_id, expires_at, state, pending_reason, decision_epoch, record_version, caller_request_id, runtime_instance_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)`,
    [
      requestId,
      identity.kind,
      identity.id,
      identity.credentialId,
      identity.workspaceId,
      proposal.kind,
      categoryForControlChangeKindV2(proposal.kind),
      canonicalJsonStringify(proposal),
      revisionDigest,
      canonicalJsonStringify(controlChangeDisclosure(proposal)),
      controlChangeDisclosureDigest(proposal),
      controlChangeGrantTermsDigest({
        requester: { kind: identity.kind, id: identity.id },
        proposal,
      }),
      proposal.kind === 'change_credential_scopes' ? proposal.credentialId : null,
      expiresAt,
      'pending',
      destination.kind === 'match' ? null : 'approval_destination_unavailable',
      input.body.callerRequestId,
      input.runtimeInstanceId,
      input.time.recordedAt,
    ],
  );
  insertBinding(context, input.access, input.tables, identity, input.body, intentDigest, requestId);
  if (destination.kind === 'match') {
    insertControlChangeAssignment(context, input.access, {
      requestId,
      assignmentVersion: 1,
      requestVersion: 1,
      revisionDigest,
      decisionEpoch: 1,
      selectorKey: destination.selectorKey,
      routeRevision: destination.revision,
      assignedHumanId: humanId(destination.humanId),
      humanAuthorityEpoch: destination.epoch,
      fallback: destination.fallback,
      runtimeInstanceId: input.runtimeInstanceId,
      cause: 'initial_resolution',
      assignedAt: input.time.recordedAt,
      status: 'active',
    });
  }
  const stored = loadRequest(context, input, requestId);
  if (stored === null) throw new TypeError('created control-change request disappeared');
  audit(context, input, stored, 'authority.control-change.create', identity.id);
  return { kind: 'accepted', request: toRequest(context, input.access, stored) };
};

const acceptanceGate = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  work: Work<Proposal>,
  principal: VerifiedPrincipalContext,
  requestId: string,
): ControlChangeAcceptanceGate<Proposal> => {
  const opened = visible(context, work, principal, requestId);
  if (!('request' in opened)) return { kind: 'unknown' };
  if (opened.request.state === 'accepted' || opened.request.state === 'rejected') {
    return { kind: 'already_decided', request: opened.request };
  }
  if (opened.request.state === 'approval_expired') {
    return { kind: 'approval_expired', request: opened.request };
  }
  if (opened.request.state === 'requester_withdrawn') {
    return { kind: 'requester_withdrawn', request: opened.request };
  }
  return { kind: 'decision-required', request: opened.request };
};

export const acceptControlChange = (
  context: TransactionContext,
  input: WorkInput & {
    readonly principal: VerifiedPrincipalContext;
    readonly requestId: string;
  },
): ControlChangeAcceptanceGate<ControlChangeProposalV2> =>
  acceptanceGate(context, resolveWork(input), input.principal, input.requestId);

export class ControlChangeDecisionRejected extends Error {
  readonly request: ControlChangeRequestV2;

  constructor(request: ControlChangeRequestV2) {
    super('control-change decision lost the race');
    this.name = 'ControlChangeDecisionRejected';
    this.request = request;
  }
}

export const readControlChangeForDecision = (
  context: TransactionContext,
  access: AuthorityPersistenceAccess,
  requestId: string,
): ControlChangeRequestV2 | null => {
  if (!/^ccr_[0-9a-f]{32}$/u.test(requestId)) return null;
  const loaded = loadRequest(
    context,
    { access, tables: CONTROL_CHANGE_V2_TABLES, proposals: m3Proposals },
    requestId,
  );
  if (loaded === null) return null;
  return toRequest(context, access, loaded);
};

export const openControlChangeForDecision = (
  context: TransactionContext,
  input: WorkInput & { readonly requestId: string },
): ControlChangeRequestV2 | null => {
  const work = resolveWork(input);
  if (!/^ccr_[0-9a-f]{32}$/u.test(input.requestId)) return null;
  const loaded = loadRequest(context, work, input.requestId);
  if (loaded === null) return null;
  return toRequest(context, work.access, expireIfDue(context, work, loaded));
};

export const commitControlChangeDecision = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly requestId: string;
    readonly expectedRecordVersion: number;
    readonly expectedRevisionDigest: string;
    readonly outcome: 'accepted' | 'rejected';
  },
): ControlChangeRequestV2 => {
  const tables = CONTROL_CHANGE_V2_TABLES;
  const store = { access: input.access, tables, proposals: m3Proposals };
  input.access.execute(
    context,
    `UPDATE ${tables.requests} SET state = ?, pending_reason = NULL, decision_epoch = decision_epoch + 1, record_version = record_version + 1 WHERE id = ? AND state = 'pending' AND record_version = ? AND revision_digest = ?`,
    [input.outcome, input.requestId, input.expectedRecordVersion, input.expectedRevisionDigest],
  );
  if (changed(context, input.access) !== 1) {
    const raced = loadRequest(context, store, input.requestId);
    if (raced === null) throw new TypeError('decided control-change request disappeared');
    throw new ControlChangeDecisionRejected(toRequest(context, input.access, raced));
  }
  invalidateControlChangeAssignment(context, input.access, input.requestId);
  const stored = loadRequest(context, store, input.requestId);
  if (stored === null) throw new TypeError('decided control-change request disappeared');
  return toRequest(context, input.access, stored);
};

const withdrawRequest = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  input: Work<Proposal> & {
    readonly principal: VerifiedPrincipalContext;
    readonly requestId: string;
  },
): ControlChangeWithdrawalResult<Proposal> => {
  if (!/^ccr_[0-9a-f]{32}$/u.test(input.requestId)) return { kind: 'unknown' };
  const loaded = loadRequest(context, input, input.requestId);
  if (loaded === null) return { kind: 'unknown' };
  const current = expireIfDue(context, input, loaded);
  if (!sameRequester(input.principal, current)) return { kind: 'forbidden' };
  if (current.state === 'accepted' || current.state === 'rejected') {
    return {
      kind: 'already_decided',
      request: toRequest(context, input.access, current),
    };
  }
  if (current.state === 'approval_expired') {
    return {
      kind: 'approval_expired',
      request: toRequest(context, input.access, current),
    };
  }
  if (current.state === 'requester_withdrawn') {
    return {
      kind: 'requester_withdrawn',
      request: toRequest(context, input.access, current),
    };
  }
  input.access.execute(
    context,
    `UPDATE ${input.tables.requests} SET state = 'requester_withdrawn', pending_reason = NULL, decision_epoch = decision_epoch + 1, record_version = record_version + 1 WHERE id = ? AND state = 'pending'`,
    [current.id],
  );
  if (changed(context, input.access) !== 1) {
    const raced = loadRequest(context, input, current.id);
    if (raced === null) throw new TypeError('withdrawn control-change request disappeared');
    if (raced.state === 'approval_expired') {
      return {
        kind: 'approval_expired',
        request: toRequest(context, input.access, raced),
      };
    }
    if (raced.state === 'accepted' || raced.state === 'rejected') {
      return {
        kind: 'already_decided',
        request: toRequest(context, input.access, raced),
      };
    }
    return {
      kind: 'requester_withdrawn',
      request: toRequest(context, input.access, raced),
    };
  }
  invalidateControlChangeAssignment(context, input.access, current.id);
  const withdrawn = loadRequest(context, input, current.id);
  if (withdrawn === null) throw new TypeError('withdrawn control-change request disappeared');
  audit(context, input, withdrawn, 'authority.control-change.withdraw', withdrawn.requesterId);
  return {
    kind: 'requester_withdrawn',
    request: toRequest(context, input.access, withdrawn),
  };
};

const retryRouting = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  input: Work<Proposal> & {
    readonly principal: VerifiedPrincipalContext;
    readonly requestId: string;
    readonly expectedRecordVersion: number;
    readonly expectedRevisionDigest: string;
  },
): ControlChangeRetryResult<Proposal> => {
  const loaded = loadRequest(context, input, input.requestId);
  if (loaded === null) return { kind: 'unknown' };
  const current = expireIfDue(context, input, loaded);
  const request = toRequest(context, input.access, current);
  const routingHumanId =
    input.principal.kind === 'human-session' &&
    holdsApprovalRoutingGrant(context, input.access, humanId(input.principal.humanId))
      ? humanId(input.principal.humanId)
      : null;
  if (routingHumanId === null && !canRead(input.principal, current, request.assignment))
    return { kind: 'unknown' };
  if (current.state === 'accepted' || current.state === 'rejected') {
    return { kind: 'already_decided', request };
  }
  if (current.state === 'approval_expired') return { kind: 'approval_expired', request };
  if (current.state === 'requester_withdrawn') return { kind: 'requester_withdrawn', request };
  if (routingHumanId === null) return { kind: 'forbidden' };
  if (controlChangeAssignmentExists(context, input.access, current.id)) {
    return {
      kind: 'assignment-exists',
      request: toRequest(context, input.access, current),
    };
  }
  if (
    current.recordVersion !== input.expectedRecordVersion ||
    current.revisionDigest !== input.expectedRevisionDigest
  ) {
    return { kind: 'stale', request: toRequest(context, input.access, current) };
  }
  const destination = resolveDestination(context, input.access, current.category);
  if (destination.kind !== 'match') {
    return {
      kind: 'unavailable',
      request: toRequest(context, input.access, current),
    };
  }
  input.access.execute(
    context,
    `UPDATE ${input.tables.requests} SET pending_reason = NULL, record_version = record_version + 1 WHERE id = ? AND state = 'pending' AND pending_reason = 'approval_destination_unavailable' AND record_version = ? AND revision_digest = ?`,
    [current.id, current.recordVersion, current.revisionDigest],
  );
  if (changed(context, input.access) !== 1) {
    return { kind: 'stale', request: toRequest(context, input.access, current) };
  }
  const updated = loadRequest(context, input, current.id);
  if (updated === null) throw new TypeError('routed control-change request disappeared');
  insertControlChangeAssignment(context, input.access, {
    requestId: updated.id,
    assignmentVersion: 1,
    requestVersion: updated.recordVersion,
    revisionDigest: updated.revisionDigest,
    decisionEpoch: updated.decisionEpoch,
    selectorKey: destination.selectorKey,
    routeRevision: destination.revision,
    assignedHumanId: humanId(destination.humanId),
    humanAuthorityEpoch: destination.epoch,
    fallback: destination.fallback,
    runtimeInstanceId: input.runtimeInstanceId,
    cause: 'retry_routing',
    assignedAt: input.time.recordedAt,
    status: 'active',
  });
  audit(context, input, updated, 'authority.control-change.assign', routingHumanId);
  return { kind: 'assigned', request: toRequest(context, input.access, updated) };
};

const printableRuntimeInstanceId = (value: string): string => {
  if (value.length === 0 || value.length > 128 || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new TypeError(
      'runtime instance ID must be a nonempty printable value of at most 128 characters',
    );
  }
  return value;
};

export type ControlChangeActiveGrantReaders = {
  readonly [Kind in ControlChangeGrantTerms['kind']]: (
    context: TransactionContext,
    input: {
      readonly access: AuthorityPersistenceAccess;
      readonly terms: Extract<ControlChangeGrantTerms, { readonly kind: Kind }>;
      readonly now: number;
      readonly limit: number;
    },
  ) => readonly string[];
};

const activeGrantsWithTerms = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly readers: ControlChangeActiveGrantReaders;
    readonly terms: ControlChangeGrantTerms;
    readonly now: number;
  },
): readonly string[] => {
  const { access, readers, terms, now } = input;
  const limit = CONTROL_CHANGE_SAME_TERMS_LIMIT;
  switch (terms.kind) {
    case 'create_standing_authorization':
      return readers.create_standing_authorization(context, { access, terms, now, limit });
    case 'grant_emergency_authority':
      return readers.grant_emergency_authority(context, { access, terms, now, limit });
    case 'issue_credential':
      return readers.issue_credential(context, { access, terms, now, limit });
  }
};

const requestGrantTerms = <Proposal extends ControlChangeProposalV2>(
  request: RequestRow<Proposal>,
): ControlChangeGrantTerms | null =>
  controlChangeGrantTerms({
    requester: { kind: request.requesterKind, id: request.requesterId },
    proposal: request.proposal,
  });

const pendingRequestIdOfRow = (row: StoredRow) =>
  row.decode('change request', ({ id }): ControlChangeRequestId => {
    if (typeof id !== 'string') throw new TypeError('stored control-change request has no ID');
    return controlChangeRequestId(id);
  });

const pendingRequestsWithTerms = <Proposal extends ControlChangeProposalV2>(
  context: TransactionContext,
  input: {
    readonly store: RequestStore<Proposal>;
    readonly exclude: ControlChangeRequestId | null;
    readonly terms: ControlChangeGrantTerms;
    readonly now: number;
    readonly viewer: VerifiedPrincipalContext;
  },
): readonly ControlChangeRequestId[] =>
  input.store.access
    .queryRows(
      context,
      `SELECT requests.id AS id FROM ${input.store.tables.requests} AS requests WHERE requests.kind = ? AND requests.state = 'pending' AND requests.terms_digest = ? AND requests.expires_at > ? AND requests.id IS NOT ? AND ${requestVisibilitySql(input.store.tables)} ORDER BY requests.rowid LIMIT ?`,
      [
        input.terms.kind,
        canonicalJsonSha256(input.terms),
        new Date(input.now).toISOString(),
        input.exclude,
        ...requestVisibilityParameters(input.viewer),
        CONTROL_CHANGE_SAME_TERMS_LIMIT,
      ],
    )
    .map((row) => pendingRequestIdOfRow(row));

export const activeGrantsRefusingAcceptance = (
  context: TransactionContext,
  input: {
    readonly access: AuthorityPersistenceAccess;
    readonly activeGrants: ControlChangeActiveGrantReaders;
    readonly request: Pick<ControlChangeRequestV2, 'requester' | 'proposal'>;
    readonly now: number;
  },
): readonly string[] => {
  const terms = controlChangeGrantTerms(input.request);
  if (terms === null || !CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE[terms.kind]) return [];
  return activeGrantsWithTerms(context, {
    access: input.access,
    readers: input.activeGrants,
    terms,
    now: input.now,
  });
};

const issuedCredentialIdOfRow = (row: StoredRow) =>
  row.decode('decision', ({ credential_id: id }): string => {
    if (typeof id !== 'string') {
      throw new TypeError('accepted credential request has no issued credential');
    }
    return id;
  });

const visibleRequestOfRow = (row: StoredRow) =>
  row.decode('change request', (row) => {
    if (typeof row.id !== 'string' || !Number.isSafeInteger(row.rowid)) {
      throw new TypeError('invalid control-change request');
    }
    return { id: row.id, rowid: Number(row.rowid) };
  });

const recordVersionOfRow = (row: StoredRow) =>
  row.decode('change request', ({ record_version: version }): number => {
    if (!Number.isSafeInteger(version)) {
      throw new Error('control-change record version is missing');
    }
    return Number(version);
  });

interface ControlChangeOwnerInput {
  readonly resource: ProductDatabaseResource;
  readonly access: AuthorityPersistenceAccess;
  readonly clock: {
    readonly wallClockNow: () => Effect.Effect<number>;
    readonly readCheckpoint: () => Effect.Effect<{
      readonly status: 'trusted' | 'clock_uncertain';
    } | null>;
  };
  readonly runtimeInstanceId: string;
  readonly appendAudit: (context: TransactionContext, record: ControlChangeAuditRecord) => void;
  readonly activeGrants: ControlChangeActiveGrantReaders;
  readonly proposalCompleters: ControlChangeProposalCompleters;
}

const makeControlChangeOwner = <Proposal extends ControlChangeProposalV2>(
  input: ControlChangeOwnerInput,
  proposals: ProposalCodec<Proposal>,
) => {
  const instanceId = printableRuntimeInstanceId(input.runtimeInstanceId);
  const tables = CONTROL_CHANGE_V2_TABLES;
  const store: RequestStore<Proposal> = { access: input.access, tables, proposals };
  const work = (time: ClockSample): Work<Proposal> => ({
    access: input.access,
    time,
    appendAudit: input.appendAudit,
    runtimeInstanceId: instanceId,
    tables,
    proposals,
    completers: input.proposalCompleters,
  });
  const sameTermsOf = (
    context: TransactionContext,
    asked: {
      readonly terms: ControlChangeGrantTerms;
      readonly exclude: ControlChangeRequestId | null;
      readonly now: number;
      readonly viewer: VerifiedPrincipalContext;
    },
  ): ControlChangeSameTerms => ({
    active: [
      ...activeGrantsWithTerms(context, {
        access: input.access,
        readers: input.activeGrants,
        terms: asked.terms,
        now: asked.now,
      }),
    ],
    pending: [...pendingRequestsWithTerms(context, { store, ...asked })],
    refusesWhileActive: CONTROL_CHANGE_GRANT_REFUSED_WHILE_ACTIVE[asked.terms.kind],
  });
  const withVisibleRequest = <Result>(
    principal: unknown,
    requestId: string,
    answer: (
      context: TransactionContext,
      request: ControlChangeRequest<Proposal>,
      row: RequestRow<Proposal>,
      time: ClockSample,
      viewer: VerifiedPrincipalContext,
    ) => Result,
  ): Effect.Effect<Result | { readonly kind: 'unknown' }, Error> =>
    Effect.gen(function* () {
      const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
      if (!parsedPrincipal.success) return { kind: 'unknown' as const };
      const time = yield* sampleClock(input.clock);
      return yield* input.resource.write((context) =>
        Effect.sync(() => {
          const opened = visible(context, work(time), parsedPrincipal.data, requestId);
          return 'request' in opened
            ? answer(context, opened.request, opened.row, time, parsedPrincipal.data)
            : { kind: 'unknown' as const };
        }),
      );
    });
  return {
    create: (request: {
      readonly principal: unknown;
      readonly body: unknown;
    }): Effect.Effect<ControlChangeCreateResult<Proposal>, Error> =>
      Effect.gen(function* () {
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(request.principal);
        const parsed = proposals.parseCreateInput(request.body);
        if (parsedPrincipal.success && parsed.kind === 'secret-material') {
          return {
            kind: 'rejected' as const,
            reason: 'invalid-request' as const,
            fieldIssues: parsed.fieldIssues,
          };
        }
        if (
          !parsedPrincipal.success ||
          parsed.kind !== 'parsed' ||
          !proposals.admits(principalIdentity(parsedPrincipal.data), parsed.input.proposal)
        ) {
          return { kind: 'rejected' as const, reason: 'invalid-request' as const };
        }
        const time = yield* sampleClock(input.clock);
        return yield* input.resource.write((context) =>
          Effect.sync(() =>
            createRequest(context, {
              ...work(time),
              principal: parsedPrincipal.data,
              body: parsed.input,
            }),
          ),
        );
      }),
    read: (
      principal: unknown,
      requestId: string,
    ): Effect.Effect<ControlChangeReadResult<Proposal>, Error> =>
      withVisibleRequest(principal, requestId, (_context, request) => ({
        kind: 'visible' as const,
        request,
      })),
    sameTerms: (
      principal: unknown,
      requestId: string,
    ): Effect.Effect<ControlChangeSameTerms | null, Error> =>
      Effect.map(
        withVisibleRequest(principal, requestId, (context, request, row, time, viewer) => {
          const terms = requestGrantTerms(row);
          if (request.state !== 'pending' || terms === null) {
            return { kind: 'none' as const };
          }
          return {
            kind: 'same-terms' as const,
            sameTerms: sameTermsOf(context, {
              terms,
              exclude: request.id,
              now: time.now,
              viewer,
            }),
          };
        }),
        (result) => (result.kind === 'same-terms' ? result.sameTerms : null),
      ),
    sameTermsForProposal: (
      principal: unknown,
      proposal: unknown,
    ): Effect.Effect<ControlChangeSameTermsPreview, Error> =>
      Effect.gen(function* () {
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
        if (!parsedPrincipal.success) return { kind: 'invalid-request' as const };
        if (parsedPrincipal.data.kind !== 'human-session') {
          return { kind: 'previewed' as const, sameTerms: null };
        }
        const parsed = proposals.parseCreateProposal(proposal);
        if (parsed.kind !== 'parsed') return { kind: 'invalid-request' as const };
        const identity = principalIdentity(parsedPrincipal.data);
        if (!proposals.admits(identity, parsed.proposal)) {
          return { kind: 'invalid-request' as const };
        }
        const terms = controlChangeGrantTerms({
          requester: { kind: identity.kind, id: identity.id },
          proposal: parsed.proposal,
        });
        if (terms === null) return { kind: 'previewed' as const, sameTerms: null };
        const time = yield* sampleClock(input.clock);
        return yield* input.resource.read((context) =>
          Effect.sync(() => ({
            kind: 'previewed' as const,
            sameTerms: sameTermsOf(context, {
              terms,
              exclude: null,
              now: time.now,
              viewer: parsedPrincipal.data,
            }),
          })),
        );
      }),
    credentialReceipt: (
      principal: unknown,
      requestId: string,
    ): Effect.Effect<ControlChangeCredentialReceipt, Error> =>
      withVisibleRequest(
        principal,
        requestId,
        (context, request): ControlChangeCredentialReceipt => {
          const { state } = request;
          if (state === 'pending') return { kind: 'pending' };
          if (state !== 'accepted' || request.proposal.kind !== 'issue_credential') {
            return { kind: 'not-issued', state };
          }
          const credentialId = issuedCredentialIdOfRow(
            input.access.queryRows(
              context,
              `SELECT credential_id FROM ${tables.decisions} WHERE request_id = ? AND outcome = 'accepted'`,
              [request.id],
            ).only,
          );
          return { kind: 'issued', credentialId };
        },
      ),
    countWaitingForHuman: (principal: HumanSessionPrincipalContext, time: TrustedTimeObservation) =>
      input.resource.read((context) =>
        Effect.sync(() => {
          const trusted = time.status === 'trusted';
          return countValue(
            context,
            input.access,
            `SELECT COUNT(*) AS count FROM ${tables.requests} AS requests
             WHERE requests.workspace_id = ? AND requests.state = 'pending'
               AND EXISTS (SELECT 1 FROM ${tables.assignments} AS assignments
                 WHERE assignments.request_id = requests.id
                   AND assignments.assigned_human_id = ? AND assignments.status = 'active')
               ${trusted ? 'AND requests.expires_at > ?' : ''}`,
            [
              principal.workspaceId,
              principal.humanId,
              ...(trusted ? [new Date(time.checkpoint.wallClockMilliseconds).toISOString()] : []),
            ],
          );
        }),
      ),
    listOwn: (principal: unknown): Effect.Effect<ControlChangeListResult<Proposal>, Error> =>
      Effect.gen(function* () {
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
        if (!parsedPrincipal.success) return { kind: 'invalid-request' as const };
        const identity = principalIdentity(parsedPrincipal.data);
        const time = yield* sampleClock(input.clock);
        return yield* input.resource.write((context) =>
          Effect.sync(() => ({
            kind: 'listed' as const,
            requests: input.access
              .queryRows(context, requesterRequestIdsSql(tables), [
                identity.kind,
                identity.id,
                identity.workspaceId,
              ])
              .map((row) => {
                const loaded = loadRequest(context, store, requestIdOfRow(row));
                if (loaded === null)
                  throw new TypeError('listed control-change request disappeared');
                return toRequest(context, input.access, expireIfDue(context, work(time), loaded));
              }),
          })),
        );
      }),
    listVisible: (
      principal: unknown,
      page: {
        readonly phase: 'pending' | 'terminal';
        readonly afterRowid: number | null;
        readonly limit: number;
      },
    ): Effect.Effect<ControlChangeVisiblePage<Proposal>, Error> =>
      Effect.gen(function* () {
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
        if (!parsedPrincipal.success) return { kind: 'invalid-request' as const };
        if (!Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 64) {
          return { kind: 'invalid-request' as const };
        }
        if (
          page.afterRowid !== null &&
          (!Number.isSafeInteger(page.afterRowid) || page.afterRowid < 1)
        ) {
          return { kind: 'invalid-request' as const };
        }
        const time = yield* sampleClock(input.clock);
        return yield* input.resource.write((context) =>
          Effect.sync(() => {
            const caller = parsedPrincipal.data;
            const current = work(time);
            const readRows = (
              phase: 'pending' | 'terminal',
              afterRowid: number | null,
              batchSize: number,
            ): { readonly id: string; readonly rowid: number }[] =>
              input.access
                .queryRows(context, visibleRequestPageSql(tables, phase), [
                  ...requestVisibilityParameters(caller),
                  afterRowid,
                  afterRowid,
                  batchSize,
                ])
                .map((row) => visibleRequestOfRow(row));
            const collect = (
              phase: 'pending' | 'terminal',
              afterRowid: number | null,
              want: number,
            ): {
              readonly entries: {
                readonly request: ControlChangeRequest<Proposal>;
                readonly rowid: number;
                readonly phase: 'pending' | 'terminal';
              }[];
              readonly exhausted: boolean;
            } => {
              const entries: {
                readonly request: ControlChangeRequest<Proposal>;
                readonly rowid: number;
                readonly phase: 'pending' | 'terminal';
              }[] = [];
              let cursor = afterRowid;
              let exhausted = false;
              while (entries.length < want) {
                const batchSize = want - entries.length + 1;
                const batch = readRows(phase, cursor, batchSize);
                if (batch.length === 0) {
                  exhausted = true;
                  break;
                }
                let stoppedFull = false;
                for (const row of batch) {
                  if (entries.length === want) {
                    stoppedFull = true;
                    break;
                  }
                  cursor = row.rowid;
                  const opened = visible(context, current, caller, row.id);
                  const include =
                    'request' in opened &&
                    (phase === 'pending'
                      ? opened.request.state === 'pending'
                      : opened.request.state !== 'pending');
                  if (!include || !('request' in opened)) continue;
                  entries.push({ request: opened.request, rowid: row.rowid, phase });
                }
                if (stoppedFull) break;
                if (batch.length < batchSize) {
                  exhausted = true;
                  break;
                }
              }
              return { entries, exhausted };
            };
            const entries: {
              readonly request: ControlChangeRequest<Proposal>;
              readonly rowid: number;
              readonly phase: 'pending' | 'terminal';
            }[] = [];
            let continuation: {
              readonly phase: 'pending' | 'terminal';
              readonly afterRowid: number | null;
            } | null = null;
            if (page.phase === 'pending') {
              const pending = collect('pending', page.afterRowid, page.limit);
              entries.push(...pending.entries);
              if (!pending.exhausted) {
                const last = pending.entries[pending.entries.length - 1];
                if (last !== undefined) {
                  continuation = { phase: 'pending', afterRowid: last.rowid };
                }
              } else if (entries.length === page.limit) {
                if (readRows('terminal', null, 1).length > 0) {
                  continuation = { phase: 'terminal', afterRowid: null };
                }
              } else {
                const terminal = collect('terminal', null, page.limit - entries.length);
                entries.push(...terminal.entries);
                if (!terminal.exhausted) {
                  const last = terminal.entries[terminal.entries.length - 1];
                  if (last !== undefined) {
                    continuation = { phase: 'terminal', afterRowid: last.rowid };
                  }
                }
              }
            } else {
              const terminal = collect('terminal', page.afterRowid, page.limit);
              entries.push(...terminal.entries);
              if (!terminal.exhausted) {
                const last = terminal.entries[terminal.entries.length - 1];
                if (last !== undefined) {
                  continuation = { phase: 'terminal', afterRowid: last.rowid };
                }
              }
            }
            return { kind: 'listed' as const, entries, continuation };
          }),
        );
      }),
    observeRecordVersion: (recordId: string): Effect.Effect<number, Error> =>
      input.resource.read((context) =>
        Effect.sync(() =>
          recordVersionOfRow(
            input.access.queryRows(
              context,
              `SELECT record_version FROM ${tables.requests} WHERE id = ?`,
              [recordId],
            ).only,
          ),
        ),
      ),
    recover: (request: {
      readonly principal: unknown;
      readonly body: unknown;
    }): Effect.Effect<ControlChangeRecoveryResult, Error> =>
      Effect.gen(function* () {
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(request.principal);
        const parsedBody = ControlChangeRecoveryInputSchema.safeParse(request.body);
        if (!parsedPrincipal.success || !parsedBody.success) return { kind: 'unknown' as const };
        const identity = principalIdentity(parsedPrincipal.data);
        const time = yield* sampleClock(input.clock);
        return yield* input.resource.write((context) =>
          Effect.sync(() => {
            const binding = findBinding(context, input.access, tables, identity, parsedBody.data);
            if (binding === null) return { kind: 'unknown' as const };
            const loaded = loadRequest(context, store, binding.requestId);
            if (loaded === null) throw new TypeError('idempotency binding has no request');
            const current = expireIfDue(context, work(time), loaded);
            return {
              kind: 'recovered' as const,
              requestId: current.id,
              recordVersion: current.recordVersion,
            };
          }),
        );
      }),
    withdraw: (
      principal: unknown,
      requestId: string,
    ): Effect.Effect<ControlChangeWithdrawalResult<Proposal>, Error> =>
      Effect.gen(function* () {
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
        if (!parsedPrincipal.success) return { kind: 'unknown' as const };
        const time = yield* sampleClock(input.clock);
        return yield* input.resource.write((context) =>
          Effect.sync(() =>
            withdrawRequest(context, {
              ...work(time),
              principal: parsedPrincipal.data,
              requestId,
            }),
          ),
        );
      }),
    retryRouting: (request: {
      readonly principal: unknown;
      readonly body: unknown;
    }): Effect.Effect<ControlChangeRetryResult<Proposal>, Error> =>
      Effect.gen(function* () {
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(request.principal);
        const parsedBody = ControlChangeRetryInputSchema.safeParse(request.body);
        if (!parsedPrincipal.success || !parsedBody.success) {
          return { kind: 'invalid-request' as const };
        }
        const time = yield* sampleClock(input.clock);
        return yield* input.resource.write((context) =>
          Effect.sync(() =>
            retryRouting(context, {
              ...work(time),
              principal: parsedPrincipal.data,
              requestId: parsedBody.data.requestId,
              expectedRecordVersion: parsedBody.data.expectedRecordVersion,
              expectedRevisionDigest: parsedBody.data.expectedRevisionDigest,
            }),
          ),
        );
      }),
    acceptControlChange: (
      principal: unknown,
      requestId: string,
    ): Effect.Effect<ControlChangeAcceptanceGate<Proposal>, Error> =>
      Effect.gen(function* () {
        const parsedPrincipal = VerifiedPrincipalContextSchema.safeParse(principal);
        if (!parsedPrincipal.success) return { kind: 'unknown' as const };
        const time = yield* sampleClock(input.clock);
        return yield* input.resource.write((context) =>
          Effect.sync(() => acceptanceGate(context, work(time), parsedPrincipal.data, requestId)),
        );
      }),
  };
};

export type ControlChangeOwner<Proposal extends ControlChangeProposalV2 = ControlChangeProposalV2> =
  ReturnType<typeof makeControlChangeOwner<Proposal>>;

export const createControlChangeOwner = (input: ControlChangeOwnerInput): ControlChangeOwner =>
  makeControlChangeOwner(input, m3Proposals);
