import Database from 'better-sqlite3';
import { Effect } from 'effect';
import { monotonicEpoch, type TrustedClockResource } from '@stendar/control/resources';
import {
  authorizeMigrations,
  PRODUCTION_PERSISTENCE_DEFINITIONS,
  productionMigrationDefinitions,
} from '../../../src/composition/daemon.js';
import { activateLifecycle } from '../../../src/composition/lifecycle-activation.js';

const RETIRED_M2_CONTROL_CHANGE_DEFINITIONS = [
  {
    factId: 'authority.control-change-requests',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_authority_control_change_requests (id TEXT PRIMARY KEY, requester_kind TEXT NOT NULL CHECK (requester_kind IN ('human', 'agent', 'automation')), requester_id TEXT NOT NULL, requester_credential_id TEXT, workspace_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('issue_credential', 'change_credential_scopes', 'change_route_management_grant')), category TEXT NOT NULL CHECK (category IN ('financial_authority', 'policy', 'human_security', 'integration_access', 'execution_controls')), proposed_revision_json TEXT NOT NULL, revision_digest TEXT NOT NULL CHECK (length(revision_digest) = 64), disclosure_json TEXT NOT NULL, disclosure_digest TEXT NOT NULL CHECK (length(disclosure_digest) = 64), target_credential_id TEXT, expires_at TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('pending', 'requester_withdrawn', 'approval_expired', 'accepted', 'rejected')), pending_reason TEXT, decision_epoch INTEGER NOT NULL CHECK (decision_epoch > 0), record_version INTEGER NOT NULL CHECK (record_version > 0), caller_request_id TEXT NOT NULL, runtime_instance_id TEXT NOT NULL, created_at TEXT NOT NULL, CHECK ((kind IN ('issue_credential', 'change_credential_scopes') AND category = 'integration_access') OR (kind = 'change_route_management_grant' AND category = 'financial_authority')), CHECK ((requester_kind = 'human' AND requester_credential_id IS NULL) OR (requester_kind IN ('agent', 'automation') AND requester_credential_id IS NOT NULL)), CHECK ((kind = 'change_credential_scopes' AND target_credential_id IS NOT NULL) OR (kind <> 'change_credential_scopes' AND target_credential_id IS NULL)), CHECK ((state = 'pending' AND pending_reason = 'approval_destination_unavailable') OR (state = 'pending' AND pending_reason IS NULL) OR (state <> 'pending' AND pending_reason IS NULL)))",
  },
  {
    factId: 'authority.idempotency-bindings',
    createStatement:
      'CREATE TABLE IF NOT EXISTS stendar_authority_control_change_bindings (principal_kind TEXT NOT NULL, principal_id TEXT NOT NULL, workspace_id TEXT NOT NULL, operation_id TEXT NOT NULL, operation_contract_digest TEXT NOT NULL, idempotency_key TEXT NOT NULL, intent_digest TEXT NOT NULL, request_id TEXT NOT NULL REFERENCES stendar_authority_control_change_requests(id), PRIMARY KEY (principal_kind, principal_id, workspace_id, operation_contract_digest, idempotency_key))',
  },
  {
    factId: 'authority.assignments',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_authority_control_change_assignments (request_id TEXT PRIMARY KEY REFERENCES stendar_authority_control_change_requests(id), assignment_version INTEGER NOT NULL CHECK (assignment_version = 1), request_version INTEGER NOT NULL CHECK (request_version > 0), revision_digest TEXT NOT NULL, decision_epoch INTEGER NOT NULL CHECK (decision_epoch > 0), selector_key TEXT NOT NULL, route_revision INTEGER NOT NULL CHECK (route_revision > 0), assigned_human_id TEXT NOT NULL, human_authority_epoch INTEGER NOT NULL CHECK (human_authority_epoch > 0), fallback_human_id TEXT, fallback_delay_ms INTEGER, runtime_instance_id TEXT NOT NULL, cause TEXT NOT NULL CHECK (cause IN ('initial_resolution', 'retry_routing')), assigned_at TEXT NOT NULL, status TEXT NOT NULL CHECK (status IN ('active', 'invalidated')), CHECK ((fallback_human_id IS NULL AND fallback_delay_ms IS NULL) OR (fallback_human_id IS NOT NULL AND fallback_delay_ms IS NOT NULL AND fallback_delay_ms > 0)))",
  },
  {
    factId: 'authority.decisions',
    createStatement:
      "CREATE TABLE IF NOT EXISTS stendar_authority_decisions (request_id TEXT PRIMARY KEY, outcome TEXT NOT NULL CHECK (outcome IN ('accepted', 'rejected')), record_version INTEGER NOT NULL CHECK (record_version > 0), revision_digest TEXT NOT NULL CHECK (length(revision_digest) = 64), assignment_version INTEGER NOT NULL CHECK (assignment_version > 0), decision_epoch INTEGER NOT NULL CHECK (decision_epoch > 0), human_id TEXT NOT NULL, session_id TEXT NOT NULL, credential_id TEXT, recorded_at TEXT NOT NULL)",
  },
] as const;

const RETIRED_CONTROL_CHANGE_COPY_DEFINITIONS = [
  {
    factId: 'authority.control-change-requests',
    createStatement:
      'INSERT INTO stendar_authority_control_change_requests_v2 (id, requester_kind, requester_id, requester_credential_id, workspace_id, kind, category, proposed_revision_json, revision_digest, disclosure_json, disclosure_digest, target_credential_id, expires_at, state, pending_reason, decision_epoch, record_version, caller_request_id, runtime_instance_id, created_at) SELECT id, requester_kind, requester_id, requester_credential_id, workspace_id, kind, category, proposed_revision_json, revision_digest, disclosure_json, disclosure_digest, target_credential_id, expires_at, state, pending_reason, decision_epoch, record_version, caller_request_id, runtime_instance_id, created_at FROM stendar_authority_control_change_requests',
  },
  {
    factId: 'authority.idempotency-bindings',
    createStatement:
      'INSERT INTO stendar_authority_control_change_bindings_v2 (principal_kind, principal_id, workspace_id, operation_id, operation_contract_digest, idempotency_key, intent_digest, request_id) SELECT principal_kind, principal_id, workspace_id, operation_id, operation_contract_digest, idempotency_key, intent_digest, request_id FROM stendar_authority_control_change_bindings',
  },
  {
    factId: 'authority.assignments',
    createStatement:
      'INSERT INTO stendar_authority_control_change_assignments_v2 (request_id, assignment_version, request_version, revision_digest, decision_epoch, selector_key, route_revision, assigned_human_id, human_authority_epoch, fallback_human_id, fallback_delay_ms, runtime_instance_id, cause, assigned_at, status) SELECT request_id, assignment_version, request_version, revision_digest, decision_epoch, selector_key, route_revision, assigned_human_id, human_authority_epoch, fallback_human_id, fallback_delay_ms, runtime_instance_id, cause, assigned_at, status FROM stendar_authority_control_change_assignments',
  },
  {
    factId: 'authority.decisions',
    createStatement:
      'INSERT INTO stendar_authority_decisions_v2 (request_id, outcome, record_version, revision_digest, assignment_version, decision_epoch, human_id, session_id, credential_id, recorded_at) SELECT request_id, outcome, record_version, revision_digest, assignment_version, decision_epoch, human_id, session_id, credential_id, recorded_at FROM stendar_authority_decisions',
  },
] as const;

const RETIRED_ACTIONS_RECORD_VERSIONS_DEFINITION = {
  factId: 'actions.records',
  createStatement:
    "CREATE TABLE IF NOT EXISTS stendar_actions_record_versions (action_id TEXT NOT NULL REFERENCES stendar_actions_records (id) CHECK (length(action_id) = 36 AND action_id GLOB 'act_[0-9a-f]*' AND substr(action_id, 5) NOT GLOB '*[^0-9a-f]*'), version INTEGER NOT NULL CHECK (typeof(version) = 'integer' AND version > 0), state TEXT NOT NULL CHECK (state IN ('awaiting_approval', 'scheduled', 'executing', 'succeeded', 'partially_succeeded', 'failed', 'denied', 'cancelled', 'reconciliation_required', 'plan_stale')), terminal_cause TEXT, pending_reason TEXT, coverage_kind TEXT NOT NULL CHECK (coverage_kind IN ('pending_selection', 'policy_allow', 'standing_authorization', 'human_approval')), event TEXT NOT NULL CHECK (length(event) BETWEEN 1 AND 128 AND event GLOB '[A-Za-z0-9]*' AND event NOT GLOB '*[^A-Za-z0-9._:@-]*'), recorded_at TEXT NOT NULL CHECK (length(recorded_at) > 0), PRIMARY KEY (action_id, version), CHECK ((state = 'awaiting_approval' AND terminal_cause IS NULL) OR (state = 'scheduled' AND terminal_cause IS NULL) OR (state = 'executing' AND terminal_cause IS NULL) OR (state = 'succeeded' AND terminal_cause IS NULL) OR (state = 'partially_succeeded' AND terminal_cause IS NULL) OR (state = 'failed' AND terminal_cause IS NOT NULL AND terminal_cause IN ('provider_rejected')) OR (state = 'denied' AND terminal_cause IS NOT NULL AND terminal_cause IN ('policy_denied', 'emergency_stop', 'rejected', 'changes_requested')) OR (state = 'cancelled' AND terminal_cause IS NOT NULL AND terminal_cause IN ('emergency_stop', 'approval_expired', 'requester_withdrawn', 'cancellation_requested')) OR (state = 'reconciliation_required' AND terminal_cause IS NULL) OR (state = 'plan_stale' AND terminal_cause IS NOT NULL AND terminal_cause IN ('plan_expired', 'plan_out_of_envelope'))), CHECK (pending_reason IS NULL OR (state = 'awaiting_approval' AND pending_reason IN ('approval_route_conflict', 'approval_destination_unavailable'))))",
} as const;

const M2_CONTROL_CHANGE_ROWS: Readonly<
  Record<string, readonly Readonly<Record<string, string | number | null>>[]>
> = {
  stendar_authority_control_change_requests: [
    {
      id: 'ccr_27812de08c0db8706b02498cb0711906',
      requester_kind: 'agent',
      requester_id: 'agent-1',
      requester_credential_id: 'credential-agent-1',
      workspace_id: 'default',
      kind: 'issue_credential',
      category: 'integration_access',
      proposed_revision_json:
        '{"displayName":"Reader","expiresAt":"2027-01-01T00:00:00.000Z","kind":"issue_credential","principalKind":"agent","scopes":["books.read"]}',
      revision_digest: '422f9ad49e7f2814537391ec05ddda96a11a5ffc1b5f054982d7a72fddb8af17',
      disclosure_json:
        '{"category":"integration_access","proposal":{"displayName":"Reader","expiresAt":"2027-01-01T00:00:00.000Z","kind":"issue_credential","principalKind":"agent","scopes":["books.read"]}}',
      disclosure_digest: '4436c559e53b2918aa4bddeaf698cca08fe4d2ed5067f216eaa5c48d677ac1ef',
      target_credential_id: null,
      expires_at: '2026-10-09T00:00:00.000Z',
      state: 'accepted',
      pending_reason: null,
      decision_epoch: 2,
      record_version: 2,
      caller_request_id: 'caller-idem-copy-first',
      runtime_instance_id: 'runtime-control-change-v2',
      created_at: '2026-10-08T00:00:00.000Z',
    },
    {
      id: 'ccr_c64fa8d65216fd70149fcb2d4221304a',
      requester_kind: 'agent',
      requester_id: 'agent-1',
      requester_credential_id: 'credential-agent-1',
      workspace_id: 'default',
      kind: 'change_credential_scopes',
      category: 'integration_access',
      proposed_revision_json:
        '{"credentialId":"credential-agent-2","expectedCredentialVersion":1,"kind":"change_credential_scopes","scopes":["books.read"]}',
      revision_digest: '0b3c98b947a4eee367df62a714a97cfb6527acf5ea7f62c50ed1a214c94e798d',
      disclosure_json:
        '{"category":"integration_access","proposal":{"credentialId":"credential-agent-2","expectedCredentialVersion":1,"kind":"change_credential_scopes","scopes":["books.read"]}}',
      disclosure_digest: 'e56aab5a66c7d0f9ce28e7ea769422b6939ebea8fccc3bbe3b9d1fafbca80b68',
      target_credential_id: 'credential-agent-2',
      expires_at: '2026-10-09T00:00:00.000Z',
      state: 'pending',
      pending_reason: null,
      decision_epoch: 1,
      record_version: 1,
      caller_request_id: 'caller-idem-copy-second',
      runtime_instance_id: 'runtime-control-change-v2',
      created_at: '2026-10-08T00:00:00.000Z',
    },
  ],
  stendar_authority_control_change_bindings: [
    {
      principal_kind: 'agent',
      principal_id: 'agent-1',
      workspace_id: 'default',
      operation_id: 'authority.control-change.create',
      operation_contract_digest: 'abababababababababababababababababababababababababababababababab',
      idempotency_key: 'idem-copy-first',
      intent_digest: '422f9ad49e7f2814537391ec05ddda96a11a5ffc1b5f054982d7a72fddb8af17',
      request_id: 'ccr_27812de08c0db8706b02498cb0711906',
    },
    {
      principal_kind: 'agent',
      principal_id: 'agent-1',
      workspace_id: 'default',
      operation_id: 'authority.control-change.create',
      operation_contract_digest: 'abababababababababababababababababababababababababababababababab',
      idempotency_key: 'idem-copy-second',
      intent_digest: '0b3c98b947a4eee367df62a714a97cfb6527acf5ea7f62c50ed1a214c94e798d',
      request_id: 'ccr_c64fa8d65216fd70149fcb2d4221304a',
    },
  ],
  stendar_authority_control_change_assignments: [
    {
      request_id: 'ccr_27812de08c0db8706b02498cb0711906',
      assignment_version: 1,
      request_version: 1,
      revision_digest: '422f9ad49e7f2814537391ec05ddda96a11a5ffc1b5f054982d7a72fddb8af17',
      decision_epoch: 1,
      selector_key: 'global',
      route_revision: 1,
      assigned_human_id: 'human-1',
      human_authority_epoch: 1,
      fallback_human_id: null,
      fallback_delay_ms: null,
      runtime_instance_id: 'runtime-control-change-v2',
      cause: 'initial_resolution',
      assigned_at: '2026-10-08T00:00:00.000Z',
      status: 'invalidated',
    },
    {
      request_id: 'ccr_c64fa8d65216fd70149fcb2d4221304a',
      assignment_version: 1,
      request_version: 1,
      revision_digest: '0b3c98b947a4eee367df62a714a97cfb6527acf5ea7f62c50ed1a214c94e798d',
      decision_epoch: 1,
      selector_key: 'global',
      route_revision: 1,
      assigned_human_id: 'human-1',
      human_authority_epoch: 1,
      fallback_human_id: null,
      fallback_delay_ms: null,
      runtime_instance_id: 'runtime-control-change-v2',
      cause: 'initial_resolution',
      assigned_at: '2026-10-08T00:00:00.000Z',
      status: 'active',
    },
  ],
  stendar_authority_decisions: [
    {
      request_id: 'ccr_27812de08c0db8706b02498cb0711906',
      outcome: 'accepted',
      record_version: 2,
      revision_digest: '422f9ad49e7f2814537391ec05ddda96a11a5ffc1b5f054982d7a72fddb8af17',
      assignment_version: 1,
      decision_epoch: 2,
      human_id: 'human-1',
      session_id: 'hse_39ee88c4fc396324e730491aa8430276',
      credential_id: 'ncr_980ddb0093867fabe2775177637cf9e7',
      recorded_at: '2026-10-08T00:00:00.000Z',
    },
  ],
};

const clock = (
  wallClockMilliseconds: number,
  monotonicMilliseconds: number,
  previous: {
    readonly wallClockMilliseconds: number;
    readonly monotonicMilliseconds: number;
    readonly monotonicEpoch: ReturnType<typeof monotonicEpoch>;
    readonly status: 'trusted' | 'clock_uncertain';
    readonly lastTrustedWallClockMilliseconds: number;
  } | null = null,
  epoch = 'fixture-monotonic-epoch',
): TrustedClockResource => ({
  monotonicEpoch: () => Effect.succeed(monotonicEpoch(epoch)),
  wallClockNow: () => Effect.succeed(wallClockMilliseconds),
  monotonicNow: () => Effect.succeed(monotonicMilliseconds),
  withCheckpoint(observe) {
    return observe(() => this.readCheckpoint());
  },
  readCheckpoint: () => Effect.succeed(previous),
});

const RETIRED_M2_TABLES_POSITION = 27;
const PRODUCTION_M2_LIST_LENGTH = 35;
const RETIRED_COPIES_POSITION = 40;
const RETIRED_ACTIONS_RECORD_VERSIONS_POSITION = 59;
const POST_M3_LIST_LENGTH = 84;
const POST_M4_LIST_LENGTH = 94;

export const M2_BUILD_PERSISTENCE_DEFINITIONS = [
  ...PRODUCTION_PERSISTENCE_DEFINITIONS.slice(0, RETIRED_M2_TABLES_POSITION),
  ...RETIRED_M2_CONTROL_CHANGE_DEFINITIONS,
  ...PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
    RETIRED_M2_TABLES_POSITION,
    PRODUCTION_M2_LIST_LENGTH,
  ),
];

export const EARLIER_BUILD_PERSISTENCE_DEFINITIONS = [
  ...M2_BUILD_PERSISTENCE_DEFINITIONS,
  ...PRODUCTION_PERSISTENCE_DEFINITIONS.slice(PRODUCTION_M2_LIST_LENGTH, RETIRED_COPIES_POSITION),
  ...RETIRED_CONTROL_CHANGE_COPY_DEFINITIONS,
  ...PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
    RETIRED_COPIES_POSITION,
    RETIRED_ACTIONS_RECORD_VERSIONS_POSITION,
  ),
  RETIRED_ACTIONS_RECORD_VERSIONS_DEFINITION,
  ...PRODUCTION_PERSISTENCE_DEFINITIONS.slice(
    RETIRED_ACTIONS_RECORD_VERSIONS_POSITION,
    POST_M3_LIST_LENGTH,
  ),
];

export const activateBuild = async (input: {
  readonly stateDirectory: string;
  readonly productDatabasePath: string;
  readonly definitions: Parameters<typeof productionMigrationDefinitions>[0];
  readonly instanceId?: string;
}): Promise<void> => {
  await Effect.runPromise(
    Effect.scoped(
      activateLifecycle({
        stateDirectory: input.stateDirectory,
        productDatabasePath: input.productDatabasePath,
        busyTimeoutMs: 1_000,
        migrationDefinitions: (resource) =>
          productionMigrationDefinitions(input.definitions, resource),
        authorizeMigrations,
        clock: clock(Date.UTC(2026, 8, 21), 1_000),
        mintInstanceId: () => input.instanceId ?? 'earlier-build-fixture',
      }),
    ),
  );
};

export const createM2Lineage = async (input: {
  readonly stateDirectory: string;
  readonly productDatabasePath: string;
}): Promise<void> => {
  await activateBuild({ ...input, definitions: M2_BUILD_PERSISTENCE_DEFINITIONS });
  const database = new Database(input.productDatabasePath, { fileMustExist: true });
  try {
    database.transaction(() => {
      for (const [table, rows] of Object.entries(M2_CONTROL_CHANGE_ROWS)) {
        for (const row of rows) {
          const columns = Object.keys(row);
          database
            .prepare(
              `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
            )
            .run(...Object.values(row));
        }
      }
    })();
  } finally {
    database.close();
  }
};

export const createEarlierBuildLineage = (input: {
  readonly stateDirectory: string;
  readonly productDatabasePath: string;
}): Promise<void> =>
  activateBuild({ ...input, definitions: EARLIER_BUILD_PERSISTENCE_DEFINITIONS });

export const createPostM3Lineage = (input: {
  readonly stateDirectory: string;
  readonly productDatabasePath: string;
}): Promise<void> =>
  activateBuild({
    ...input,
    definitions: PRODUCTION_PERSISTENCE_DEFINITIONS.slice(0, POST_M3_LIST_LENGTH),
  });

export const createPostM4Lineage = (input: {
  readonly stateDirectory: string;
  readonly productDatabasePath: string;
}): Promise<void> =>
  activateBuild({
    ...input,
    definitions: PRODUCTION_PERSISTENCE_DEFINITIONS.slice(0, POST_M4_LIST_LENGTH),
  });
