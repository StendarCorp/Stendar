import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { Data } from 'effect';
import { afterEach, assert, describe, expect, it } from 'vitest';
import { cleanupLimitMilliseconds } from '@stendar/control/resources/termination';
import { OperationIdSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  LineagePostureMismatch,
  MigrationHistoryBlocker,
  OccupancyHeld,
} from '@stendar/control/lifecycle';
import {
  EXCHANGE_LIFECYCLE_PERSISTENCE_DEFINITIONS,
  ExecutionBindingPostureRejected,
} from '../../src/exchange-lifecycle/assembly.js';
import { resolveDaemonLayout } from '../../src/composition/daemon.js';
import {
  EARLIER_BUILD_PERSISTENCE_DEFINITIONS,
  M2_BUILD_PERSISTENCE_DEFINITIONS,
  createEarlierBuildLineage,
  createM2Lineage,
} from '../fixtures/redesign/m2-lineage.js';
import { EARLIER_BUILD_MIGRATION_UNITS } from '../fixtures/redesign/released-migration-sequence.js';
import {
  authedClient,
  authenticateHuman,
  children,
  cleanupCompositionHarness,
  invokeOperation,
  markerFreeProcessEnv,
  packageRoot,
  recordOf,
  startInProcessDaemon,
  temporaryLayout,
  type CompositionLayout,
  type InProcessDaemon,
  sendUnlockPassphrase,
  unlockDescriptorEnv,
} from './composition-harness.js';
import {
  recordingExecutionBindingAssembly,
  testCapabilityDigest,
} from './exchange-lifecycle-binding.js';
import { matching } from '../../../../tests/matchers.js';

afterEach(() => cleanupCompositionHarness());

const readyDaemonChild = async (
  layout: CompositionLayout,
  childFile: string,
): Promise<{
  readonly child: ChildProcess;
  readonly stdout: () => string;
  readonly exited: Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>;
}> => {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', path.join(packageRoot, 'tests/redesign', childFile)],
    {
      cwd: packageRoot,
      env: { ...markerFreeProcessEnv(), ...layout.env, ...unlockDescriptorEnv },
      stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  sendUnlockPassphrase(child);
  const { stdout: childStdout, stderr: childStderr } = child;
  assert(childStdout !== null && childStderr !== null);
  let stdout = '';
  let stderr = '';
  childStdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  const exited = new Promise<{
    readonly code: number | null;
    readonly signal: NodeJS.Signals | null;
  }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  await new Promise<void>((resolve, reject) => {
    childStderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.includes('"msg":"runtime ready ')) resolve();
    });
    void exited.then(({ code }) => {
      reject(new Error(`${childFile} exited ${String(code)} before ready\n${stderr}`));
    });
  });
  return { child, stdout: () => stdout, exited };
};

const M2_MIGRATION_COUNT = 35;

const M3_MIGRATION_COUNT = 40;

const INSTALLATION_IDENTITY_STAGING_MIGRATION_COUNT = 1;

const MESSAGING_MIGRATION_COUNT = 8;

const CONNECTION_LIFECYCLE_MIGRATION_COUNT = 10;

const COINBASE_EXCHANGE_MIGRATION_COUNT = 2;
const CREDENTIAL_OS_ACCOUNT_MIGRATION_COUNT = 1;

const CARD_APPROVAL_MIGRATION_COUNT = 2;

const RELAY_SETTINGS_MIGRATION_COUNT = 1;

const PAIRED_PHONE_CHALLENGE_MIGRATION_COUNT = 2;
const SAME_TERMS_MIGRATION_COUNT = 3;
const AGENT_CARD_APPROVALS_MIGRATION_COUNT = 1;
const EMERGENCY_RESUME_INDEX_MIGRATION_COUNT = 1;

const M2_BUILD_MIGRATION_COUNT = 39;

const M3_FACT_IDS = [
  'lifecycle.lineage-posture',
  'authority.control-change-requests',
  'authority.idempotency-bindings',
  'authority.assignments',
  'authority.decisions',
  'authority.policy-revisions',
  'authority.policy-revisions',
  'authority.standing-authorizations',
  'authority.reservations',
  'authority.reservations',
  'authority.usage',
  'authority.emergency-restrictions',
  'authority.emergency-restrictions',
  'authority.emergency-grants',
  'authority.emergency-grants',
  'authority.emergency-grants',
  'authority.approval-settings',
  'authority.proposal-assignments',
  'authority.proposal-assignments',
  'authority.proposal-decisions',
  'actions.plans',
  'actions.records',
  'actions.records',
  'actions.records',
  'actions.idempotency-bindings',
  'actions.attempts',
  'actions.outcome-evidence',
  'actions.cancellation-requests',
  'actions.cancellation-requests',
  'actions.claims',
  'actions.restart-hold',
  'books.accounts',
  'books.instruments',
  'books.orders',
  'books.fills',
  'books.acquisitions',
  'books.fees',
  'books.observations',
  'books.observations',
  'books.contradictions',
];

const M3_TABLES = [
  'stendar_lifecycle_lineage_posture',
  'stendar_authority_control_change_requests_v2',
  'stendar_authority_control_change_bindings_v2',
  'stendar_authority_control_change_assignments_v2',
  'stendar_authority_decisions_v2',
  'stendar_authority_policy_revisions',
  'stendar_authority_active_policy',
  'stendar_authority_standing_authorizations',
  'stendar_authority_reservations',
  'stendar_authority_usage',
  'stendar_authority_emergency_restrictions',
  'stendar_authority_emergency_grants',
  'stendar_authority_self_stop_settings',
  'stendar_authority_approval_settings',
  'stendar_authority_proposal_assignments',
  'stendar_authority_proposal_decisions',
  'stendar_actions_plans',
  'stendar_actions_idempotency_bindings',
  'stendar_actions_records',
  'stendar_actions_attempts',
  'stendar_actions_outcome_evidence',
  'stendar_actions_cancellation_requests',
  'stendar_actions_claims',
  'stendar_actions_restart_hold',
  'stendar_books_accounts',
  'stendar_books_instruments',
  'stendar_books_orders',
  'stendar_books_fills',
  'stendar_books_acquisitions',
  'stendar_books_fees',
  'stendar_books_cash_observations',
  'stendar_books_holding_observations',
  'stendar_books_contradictions',
];

const M3_CAPABILITY_TABLE = [
  { family: 'identity', status: 'active', restoringUnit: null },
  { family: 'authority', status: 'active', restoringUnit: null },
  { family: 'governance-acknowledgment', status: 'active', restoringUnit: null },
  { family: 'audit', status: 'active', restoringUnit: null },
  { family: 'lifecycle', status: 'active', restoringUnit: null },
  { family: 'discovery', status: 'active', restoringUnit: null },
  { family: 'actions', status: 'active', restoringUnit: null },
  { family: 'workflows', status: 'unavailable', restoringUnit: 'M6' },
  { family: 'policy', status: 'active', restoringUnit: null },
  { family: 'standing-authorizations', status: 'active', restoringUnit: null },
  { family: 'books', status: 'active', restoringUnit: null },
  { family: 'exchange-execution', status: 'active', restoringUnit: null },
  { family: 'connector-sync', status: 'active', restoringUnit: null },
  { family: 'provider-credentials', status: 'active', restoringUnit: null },
  { family: 'agent-interfaces', status: 'active', restoringUnit: null },
  { family: 'access-review', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'holds', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'evidence-export-requests', status: 'unavailable', restoringUnit: 'M15' },
  { family: 'wallets', status: 'unavailable', restoringUnit: 'M7' },
];

const M3_OPERATION_IDS = [
  'exchange.plan',
  'action.propose',
  'action.read',
  'action.list',
  'action.cancel',
  'action.withdraw',
  'action.restart-hold.read',
  'action.restart-hold.set',
  'action.restart-hold.clear',
  'authority.proposal-decision.begin',
  'authority.proposal-decision.approve',
  'authority.proposal-decision.decline',
  'authority.proposal-routing.retry',
  'authority.proposal-assignments.list',
  'authority.emergency.stop',
  'authority.emergency.resume',
  'authority.emergency.list',
  'authority.emergency.self-stop.enable',
  'authority.emergency.self-stop.disable',
  'authority.emergency.grant.revoke',
  'authority.approval-settings.read',
  'authority.approval-settings.set',
  'authority.policy.read',
  'authority.standing-authorization.list',
  'authority.standing-authorization.revoke',
  'authority.card-approval-cap.read',
  'authority.card-approval-cap.set',
  'authority.agent-card-approvals.list',
  'authority.agent-card-approvals.set',
  'books.orders.list',
  'books.fills.list',
  'books.acquisitions.list',
  'books.fees.list',
  'books.observations.list',
];

const exchangeLifecycleStartedPrefix = 'exchange lifecycle started ';

const logMessages = (daemon: InProcessDaemon): readonly string[] =>
  daemon.logLines().flatMap((line) => {
    const message = recordOf(JSON.parse(line))?.msg;
    return typeof message === 'string' ? [message] : [];
  });

const productionMigrationIds = (count: number): string[] =>
  Array.from({ length: count }, (_, index) => `production-composition-${String(index + 1)}`);

const productDatabasePath = (layout: CompositionLayout): string =>
  path.join(layout.stateDirectory, 'product.sqlite');

const readRows = (layout: CompositionLayout, sql: string): readonly unknown[] => {
  const database = new Database(productDatabasePath(layout), {
    readonly: true,
    fileMustExist: true,
  });
  try {
    return database.prepare(sql).all();
  } finally {
    database.close();
  }
};

const textColumn = (row: unknown, column: string): string => {
  const value = recordOf(row)?.[column];
  if (typeof value !== 'string') throw new TypeError(`expected ${column} in ${String(row)}`);
  return value;
};

const migrationIds = (layout: CompositionLayout): readonly string[] =>
  readRows(
    layout,
    'SELECT migration_id FROM stendar_lifecycle_migration_history ORDER BY ordinal',
  ).map((row) => textColumn(row, 'migration_id'));

const migrationUnitIds = (layout: CompositionLayout): readonly string[] =>
  readRows(layout, 'SELECT unit_id FROM stendar_lifecycle_migration_history ORDER BY ordinal').map(
    (row) => textColumn(row, 'unit_id'),
  );

const factOrder = (definitions: readonly { readonly factId: string }[]) =>
  definitions.map((definition, index) => ({
    unitId: `production-composition-${String(index + 1)}`,
    factId: definition.factId,
  }));

const tableNames = (layout: CompositionLayout): readonly string[] =>
  readRows(
    layout,
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).map((row) => textColumn(row, 'name'));

const latestCapabilityRows = (layout: CompositionLayout): readonly unknown[] =>
  readRows(
    layout,
    'SELECT family, status, restoring_unit AS restoringUnit FROM stendar_lifecycle_capability_activations WHERE admission_epoch = (SELECT MAX(epoch) FROM stendar_lifecycle_admission_epochs) ORDER BY family',
  );

const sortedByFamily = (
  table: readonly {
    readonly family: string;
    readonly status: string;
    readonly restoringUnit: string | null;
  }[],
) =>
  table
    .map((row) => ({ family: row.family, status: row.status, restoringUnit: row.restoringUnit }))
    .sort((left, right) => (left.family < right.family ? -1 : 1));

const executionGenerations = (layout: CompositionLayout): readonly unknown[] =>
  readRows(
    layout,
    'SELECT generations.generation AS generation, epochs.epoch AS epoch FROM stendar_lifecycle_execution_generations AS generations JOIN stendar_lifecycle_admission_epochs AS epochs ON epochs.instance_id = generations.owner_id ORDER BY generations.generation',
  );

const lineagePostures = (layout: CompositionLayout): readonly unknown[] =>
  readRows(layout, 'SELECT posture FROM stendar_lifecycle_lineage_posture');

const digestDirectory = (directory: string): readonly { path: string; sha256: string }[] =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const relativePath = path.relative(directory, path.join(entry.parentPath, entry.name));
      return {
        path: relativePath,
        sha256: createHash('sha256')
          .update(readFileSync(path.join(directory, relativePath)))
          .digest('hex'),
      };
    })
    .filter((entry) => !entry.path.startsWith(path.join('state', 'occupancy.sqlite')))
    .sort((left, right) => left.path.localeCompare(right.path));

const startupFailure = (pending: Promise<InProcessDaemon>): Promise<unknown> =>
  pending.then(
    () => {
      throw new Error('expected the daemon start to fail');
    },
    (failure: unknown) => (failure instanceof Error ? failure.cause : failure),
  );

const verificationLineage = (layout: CompositionLayout) => {
  const recorded = recordingExecutionBindingAssembly({
    bindingId: 'verification-venue',
    executionPosture: 'verification_fixture',
  });
  return startInProcessDaemon({
    layout,
    lineagePosture: 'verification_fixture',
    executionBindings: [recorded.assembly],
  });
};

const createFixtureLineage = (
  layout: CompositionLayout,
  create: typeof createEarlierBuildLineage,
): Promise<void> => {
  const resolved = resolveDaemonLayout({ platform: process.platform, env: layout.env });
  if (resolved.kind !== 'located') throw new Error('expected the daemon to locate the test layout');
  return create({
    stateDirectory: resolved.stateDirectory,
    productDatabasePath: resolved.productDatabasePath,
  });
};

const runOnce = async (layout: CompositionLayout): Promise<void> => {
  const daemon = await startInProcessDaemon({ layout });
  await daemon.stop();
};

class VenueStorageUnavailable extends Data.TaggedError('VenueStorageUnavailable')<{
  readonly bindingId: string;
}> {}

describe('exchange lifecycle composition', () => {
  it('appends the M3 migrations after the M2 list in the canonical fact order and records the ordinary posture and execution generation 1 on a fresh lineage started with no lineage fields', async () => {
    const layout = temporaryLayout();
    await runOnce(layout);

    expect(
      EXCHANGE_LIFECYCLE_PERSISTENCE_DEFINITIONS.map((definition) => definition.factId),
    ).toEqual(M3_FACT_IDS);
    expect(migrationIds(layout)).toEqual(
      productionMigrationIds(
        M2_MIGRATION_COUNT +
          M3_MIGRATION_COUNT +
          INSTALLATION_IDENTITY_STAGING_MIGRATION_COUNT +
          MESSAGING_MIGRATION_COUNT +
          CONNECTION_LIFECYCLE_MIGRATION_COUNT +
          COINBASE_EXCHANGE_MIGRATION_COUNT +
          CARD_APPROVAL_MIGRATION_COUNT +
          CREDENTIAL_OS_ACCOUNT_MIGRATION_COUNT +
          RELAY_SETTINGS_MIGRATION_COUNT +
          PAIRED_PHONE_CHALLENGE_MIGRATION_COUNT +
          SAME_TERMS_MIGRATION_COUNT +
          AGENT_CARD_APPROVALS_MIGRATION_COUNT +
          EMERGENCY_RESUME_INDEX_MIGRATION_COUNT,
      ),
    );
    expect(tableNames(layout)).toEqual(matching.arrayContaining(M3_TABLES));
    expect(lineagePostures(layout)).toEqual([{ posture: 'ordinary' }]);
    expect(executionGenerations(layout)).toEqual([{ generation: 1, epoch: 1 }]);
    expect(latestCapabilityRows(layout)).toEqual(sortedByFamily(M3_CAPABILITY_TABLE));
  }, 180_000);

  it('reports exchange-execution and the restored families active through lifecycle.status and discovery when started with no lineage fields', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon);
    const status = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'lifecycle.status',
      {},
      'ordinary-status',
    );
    expect(status).toMatchObject({
      kind: 'normalized-result',
      output: { families: M3_CAPABILITY_TABLE },
    });
    for (const operationId of ['action.propose', 'authority.policy.read']) {
      const described = await authedClient(
        daemon,
        human.privateKey,
        human.session,
        Buffer.from('{}'),
        `describe-${operationId}`,
      ).describe(OperationIdSchema.parse(operationId));
      expect(described).toMatchObject({
        kind: 'operation-described',
        availability: 'available',
        restoringUnit: null,
        blocker: null,
      });
    }
  }, 180_000);

  it('lists the 31 M3 operations and neither replaced placeholder in human discovery when started with no lineage fields', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const human = await authenticateHuman(daemon, 'global');
    const discovered = (
      await authedClient(
        daemon,
        human.privateKey,
        human.session,
        Buffer.from('{}'),
        'default-discovery',
      ).capabilities()
    ).operations.map((operation) => operation.operationId);

    expect(discovered).toEqual(matching.arrayContaining(M3_OPERATION_IDS));
    expect(discovered).not.toContain('action.proposal');
    expect(discovered).not.toContain('policy.evaluation');
  }, 180_000);

  it('logs exchange lifecycle started once with the action-worker and reconciliation-loop fibers when started with no lineage fields', async () => {
    const daemon = await startInProcessDaemon({ layout: temporaryLayout() });
    const started = logMessages(daemon).filter((message) =>
      message.startsWith(exchangeLifecycleStartedPrefix),
    );
    expect(started).toHaveLength(1);
    expect(
      recordOf(JSON.parse(started[0]?.slice(exchangeLifecycleStartedPrefix.length) ?? '{}')),
    ).toMatchObject({ ownedFibers: ['action-worker', 'reconciliation-loop'] });
  }, 180_000);

  it('refuses a database created by the build before the M2 lineage retirement with MigrationChecksumChanged at the first retired unit on every start and leaves the directory unchanged', async () => {
    const layout = temporaryLayout();
    await createFixtureLineage(layout, createEarlierBuildLineage);
    const earlierBuild = factOrder(EARLIER_BUILD_PERSISTENCE_DEFINITIONS);
    expect(earlierBuild.slice(0, EARLIER_BUILD_MIGRATION_UNITS.length)).toStrictEqual(
      EARLIER_BUILD_MIGRATION_UNITS,
    );
    expect(migrationUnitIds(layout)).toEqual(earlierBuild.map((unit) => unit.unitId));
    const before = digestDirectory(layout.root);

    for (const attempt of ['first start', 'second start']) {
      const failure = await startupFailure(startInProcessDaemon({ layout }));
      expect(failure, attempt).toBeInstanceOf(MigrationHistoryBlocker);
      expect(failure, attempt).toMatchObject({
        kind: 'MigrationChecksumChanged',
        unitId: 'production-composition-28',
      });
    }

    expect(digestDirectory(layout.root)).toEqual(before);
  }, 240_000);

  it('refuses a database created by the M2 build and holding an M2 control-change decision with MigrationChecksumChanged at the first retired unit before any migration runs and leaves the directory unchanged', async () => {
    const layout = temporaryLayout();
    await createFixtureLineage(layout, createM2Lineage);
    const m2Build = EARLIER_BUILD_MIGRATION_UNITS.slice(0, M2_BUILD_MIGRATION_COUNT);
    expect(factOrder(M2_BUILD_PERSISTENCE_DEFINITIONS)).toStrictEqual(m2Build);
    expect(migrationUnitIds(layout)).toEqual(m2Build.map((unit) => unit.unitId));
    expect(readRows(layout, 'SELECT request_id FROM stendar_authority_decisions')).toHaveLength(1);
    const before = digestDirectory(layout.root);

    const failure = await startupFailure(startInProcessDaemon({ layout }));

    expect(failure).toBeInstanceOf(MigrationHistoryBlocker);
    expect(failure).toMatchObject({
      kind: 'MigrationChecksumChanged',
      unitId: 'production-composition-28',
    });
    expect(digestDirectory(layout.root)).toEqual(before);
  }, 240_000);

  it('acquires a verification binding once with the state directory after activation and closes it once at shutdown', async () => {
    const layout = temporaryLayout();
    const posturesAtAcquire: unknown[] = [];
    const recorded = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
      onAcquire: () => {
        posturesAtAcquire.push(...lineagePostures(layout));
      },
    });
    const daemon = await startInProcessDaemon({
      layout,
      lineagePosture: 'verification_fixture',
      executionBindings: [recorded.assembly],
    });
    expect(recorded.calls.acquired).toEqual([layout.stateDirectory]);
    expect(posturesAtAcquire).toEqual([{ posture: 'verification_fixture' }]);
    expect(recorded.calls.closed).toBe(0);

    await daemon.stop();

    expect(recorded.calls.acquired).toEqual([layout.stateDirectory]);
    expect(recorded.calls.closed).toBe(1);
  }, 180_000);

  it('reports exchange-execution active and audits the assembly of a verification binding with its configuration digest in the default workspace, where the human reads it', async () => {
    const layout = temporaryLayout();
    const configurationDigest = 'f0'.repeat(32);
    const recorded = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
      configurationDigest,
    });
    const daemon = await startInProcessDaemon({
      layout,
      lineagePosture: 'verification_fixture',
      executionBindings: [recorded.assembly],
    });
    const human = await authenticateHuman(daemon);
    const status = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'lifecycle.status',
      {},
      'verification-status',
    );
    expect(status).toMatchObject({
      kind: 'normalized-result',
      output: {
        families: M3_CAPABILITY_TABLE.map((row) =>
          row.family === 'exchange-execution'
            ? { family: 'exchange-execution', status: 'active', restoringUnit: null }
            : row,
        ),
      },
    });
    const assembled = readRows(
      layout,
      "SELECT kind, scope, actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'lifecycle.execution-binding.assembled'",
    );
    expect(assembled).toHaveLength(1);
    expect(assembled[0]).toMatchObject({
      kind: 'informational',
      scope: 'default',
      actor_id: 'kernel',
    });
    const humanAudit = await invokeOperation(
      daemon,
      human.privateKey,
      human.session,
      'audit.read',
      { limit: 50 },
      'verification-audit-read',
    );
    expect(humanAudit).toMatchObject({
      kind: 'normalized-result',
      output: {
        accepted: true,
        records: matching.arrayContaining([
          matching.objectContaining({
            eventType: 'lifecycle.execution-binding.assembled',
            scope: 'default',
          }),
        ]),
      },
    });
    expect(JSON.parse(textColumn(assembled[0], 'evidence_json'))).toEqual({
      bindingId: 'verification-venue',
      revision: 3,
      capabilityDigest: testCapabilityDigest,
      configurationDigest,
      executionPosture: 'verification_fixture',
      stendarAttribution: { actorId: 'kernel', subjectCredentialIds: [] },
    });
  }, 180_000);

  it('refuses a verification lineage started as ordinary with LineagePostureMismatch before acquiring a binding and leaves the directory unchanged', async () => {
    const layout = temporaryLayout();
    await (await verificationLineage(layout)).stop();
    const before = digestDirectory(layout.root);
    const recorded = recordingExecutionBindingAssembly({
      bindingId: 'ordinary-binding',
      executionPosture: 'local_simulation',
    });

    const failure = await startupFailure(
      startInProcessDaemon({
        layout,
        lineagePosture: 'ordinary',
        executionBindings: [recorded.assembly],
      }),
    );

    expect(failure).toBeInstanceOf(LineagePostureMismatch);
    expect(failure).toMatchObject({ requested: 'ordinary', recorded: 'verification_fixture' });
    expect(recorded.calls.acquired).toEqual([]);
    expect(digestDirectory(layout.root)).toEqual(before);
  }, 180_000);

  it('refuses an ordinary lineage started as verification_fixture with LineagePostureMismatch before acquiring a binding and leaves the directory unchanged', async () => {
    const layout = temporaryLayout();
    await runOnce(layout);
    const before = digestDirectory(layout.root);
    const recorded = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
    });

    const failure = await startupFailure(
      startInProcessDaemon({
        layout,
        lineagePosture: 'verification_fixture',
        executionBindings: [recorded.assembly],
      }),
    );

    expect(failure).toBeInstanceOf(LineagePostureMismatch);
    expect(failure).toMatchObject({ requested: 'verification_fixture', recorded: 'ordinary' });
    expect(recorded.calls.acquired).toEqual([]);
    expect(digestDirectory(layout.root)).toEqual(before);
  }, 180_000);

  it('refuses a verification lineage started by the default composition with LineagePostureMismatch and leaves the directory unchanged', async () => {
    const layout = temporaryLayout();
    await (await verificationLineage(layout)).stop();
    const before = digestDirectory(layout.root);

    const failure = await startupFailure(startInProcessDaemon({ layout }));

    expect(failure).toBeInstanceOf(LineagePostureMismatch);
    expect(failure).toMatchObject({ requested: 'ordinary', recorded: 'verification_fixture' });
    expect(digestDirectory(layout.root)).toEqual(before);
  }, 180_000);

  it('rejects an ordinary input with a verification_fixture binding with ExecutionBindingPostureRejected before creating any file', async () => {
    const layout = temporaryLayout();
    const recorded = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
    });

    const failure = await startupFailure(
      startInProcessDaemon({
        layout,
        lineagePosture: 'ordinary',
        executionBindings: [recorded.assembly],
      }),
    );

    expect(failure).toBeInstanceOf(ExecutionBindingPostureRejected);
    expect(failure).toMatchObject({
      bindingId: 'verification-venue',
      reason: 'lineage-posture-mismatch',
    });
    expect(recorded.calls.acquired).toEqual([]);
    expect(readdirSync(layout.stateDirectory)).toEqual([]);
    expect(readdirSync(layout.configDirectory)).toEqual(['custody.json']);
  }, 60_000);

  it('rejects a static binding whose ID has the shape of a connection ID with ExecutionBindingPostureRejected before creating any file, so it can never shadow a connection binding', async () => {
    const layout = temporaryLayout();
    const bindingId = `con_${'e'.repeat(32)}`;
    const shadowing = recordingExecutionBindingAssembly({
      bindingId,
      executionPosture: 'verification_fixture',
    });

    const failure = await startupFailure(
      startInProcessDaemon({
        layout,
        lineagePosture: 'verification_fixture',
        executionBindings: [shadowing.assembly],
      }),
    );

    expect(failure).toBeInstanceOf(ExecutionBindingPostureRejected);
    expect(failure).toMatchObject({ bindingId, reason: 'connection-binding-id' });
    expect(shadowing.calls.acquired).toEqual([]);
    expect(readdirSync(layout.stateDirectory)).toEqual([]);
    expect(readdirSync(layout.configDirectory)).toEqual(['custody.json']);
  }, 60_000);

  it('rejects a verification input whose two bindings share an ID with ExecutionBindingPostureRejected before creating any file', async () => {
    const layout = temporaryLayout();
    const first = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
    });
    const second = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
    });

    const failure = await startupFailure(
      startInProcessDaemon({
        layout,
        lineagePosture: 'verification_fixture',
        executionBindings: [first.assembly, second.assembly],
      }),
    );

    expect(failure).toBeInstanceOf(ExecutionBindingPostureRejected);
    expect(failure).toMatchObject({
      bindingId: 'verification-venue',
      reason: 'duplicate-binding-id',
    });
    expect([...first.calls.acquired, ...second.calls.acquired]).toEqual([]);
    expect(readdirSync(layout.stateDirectory)).toEqual([]);
    expect(readdirSync(layout.configDirectory)).toEqual(['custody.json']);
  }, 60_000);

  it.each([
    {
      reason: 'acquired-binding-id-mismatch',
      acquiredBinding: {
        bindingId: 'another-venue',
        executionPosture: 'verification_fixture' as const,
      },
    },
    {
      reason: 'acquired-execution-posture-mismatch',
      acquiredBinding: {
        bindingId: 'verification-venue',
        executionPosture: 'local_simulation' as const,
      },
    },
  ])(
    'fails startup with ExecutionBindingPostureRejected and closes the binding when the acquired binding differs from its assembly ($reason)',
    async ({ reason, acquiredBinding }) => {
      const recorded = recordingExecutionBindingAssembly({
        bindingId: 'verification-venue',
        executionPosture: 'verification_fixture',
        acquiredBinding,
      });

      const failure = await startupFailure(
        startInProcessDaemon({
          layout: temporaryLayout(),
          lineagePosture: 'verification_fixture',
          executionBindings: [recorded.assembly],
        }),
      );

      expect(failure).toBeInstanceOf(ExecutionBindingPostureRejected);
      expect(failure).toMatchObject({ bindingId: 'verification-venue', reason });
      expect(recorded.calls.acquired).toHaveLength(1);
      expect(recorded.calls.closed).toBe(1);
    },
    180_000,
  );

  it('closes every acquired binding and fails startup with the acquisition error when a later binding fails to acquire', async () => {
    const first = recordingExecutionBindingAssembly({
      bindingId: 'first-venue',
      executionPosture: 'verification_fixture',
    });
    const second = recordingExecutionBindingAssembly({
      bindingId: 'second-venue',
      executionPosture: 'verification_fixture',
      acquireFailure: new VenueStorageUnavailable({ bindingId: 'second-venue' }),
    });

    const failure = await startupFailure(
      startInProcessDaemon({
        layout: temporaryLayout(),
        lineagePosture: 'verification_fixture',
        executionBindings: [first.assembly, second.assembly],
      }),
    );

    expect(failure).toBeInstanceOf(VenueStorageUnavailable);
    expect(first.calls).toEqual({ acquired: [matching.any(String)], closed: 1 });
    expect(second.calls).toEqual({ acquired: [matching.any(String)], closed: 0 });
  }, 180_000);

  it('refuses a second daemon on a held layout with OccupancyHeld before acquiring its binding while the first keeps its binding open', async () => {
    const layout = temporaryLayout();
    const holder = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
    });
    await startInProcessDaemon({
      layout,
      lineagePosture: 'verification_fixture',
      executionBindings: [holder.assembly],
    });
    const contender = recordingExecutionBindingAssembly({
      bindingId: 'verification-venue',
      executionPosture: 'verification_fixture',
    });

    const failure = await startupFailure(
      startInProcessDaemon({
        layout,
        lineagePosture: 'verification_fixture',
        executionBindings: [contender.assembly],
      }),
    );

    expect(failure).toBeInstanceOf(OccupancyHeld);
    expect(contender.calls.acquired).toEqual([]);
    expect(holder.calls).toEqual({ acquired: [layout.stateDirectory], closed: 0 });
  }, 180_000);

  it('releases the layout of a killed verification daemon so the next start acquires its binding under the next execution generation', async () => {
    const layout = temporaryLayout();
    const started = await readyDaemonChild(layout, 'exchange-lifecycle-crash-child.ts');
    expect(started.stdout()).toBe(`acquired ${layout.stateDirectory}\n`);
    started.child.kill('SIGKILL');
    await started.exited;

    const restarted = recordingExecutionBindingAssembly({
      bindingId: 'crash-binding',
      executionPosture: 'verification_fixture',
    });
    const daemon = await startInProcessDaemon({
      layout,
      lineagePosture: 'verification_fixture',
      executionBindings: [restarted.assembly],
    });
    await daemon.stop();

    expect(restarted.calls).toEqual({ acquired: [layout.stateDirectory], closed: 1 });
    expect(executionGenerations(layout)).toEqual([
      { generation: 1, epoch: 1 },
      { generation: 2, epoch: 2 },
    ]);
    expect(
      readRows(
        layout,
        "SELECT COUNT(*) AS count FROM stendar_audit_records WHERE event_type = 'lifecycle.execution-binding.assembled'",
      ),
    ).toEqual([{ count: 2 }]);
  }, 240_000);

  it('ends a verification daemon whose shutdown hangs with the signal exit status once the cleanup limit after SIGTERM passes, and the next start acquires its binding under the next execution generation', async () => {
    const layout = temporaryLayout();
    const started = await readyDaemonChild(layout, 'exchange-lifecycle-hung-shutdown-child.ts');
    const signalled = performance.now();
    started.child.kill('SIGTERM');
    const status = await started.exited;
    const waited = performance.now() - signalled;

    const restarted = recordingExecutionBindingAssembly({
      bindingId: 'hung-binding',
      executionPosture: 'verification_fixture',
    });
    const daemon = await startInProcessDaemon({
      layout,
      lineagePosture: 'verification_fixture',
      executionBindings: [restarted.assembly],
    });
    await daemon.stop();

    expect({
      status,
      cutAfterLimit: waited >= cleanupLimitMilliseconds,
      stdout: started.stdout(),
      restarted: restarted.calls,
      generations: executionGenerations(layout),
    }).toEqual({
      status: { code: 143, signal: null },
      cutAfterLimit: true,
      stdout: `acquired ${layout.stateDirectory}\nclosing\n`,
      restarted: { acquired: [layout.stateDirectory], closed: 1 },
      generations: [
        { generation: 1, epoch: 1 },
        { generation: 2, epoch: 2 },
      ],
    });
  }, 240_000);
});
