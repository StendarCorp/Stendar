import type { ActionRow } from '@stendar/control/actions/assembly';
import { recordFixtureOwner } from './owner-decision.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Logger, type Layer, type Scope } from 'effect';
import { ACTIONS_PERSISTENCE_DEFINITIONS } from '@stendar/control/actions/assembly';
import { AUDIT_PERSISTENCE_DEFINITIONS } from '@stendar/control/audit/assembly';
import { AUTHORITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/assembly';
import {
  EMERGENCY_PERSISTENCE_DEFINITIONS,
  EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
  EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/emergency/assembly';
import { POLICY_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/policy/assembly';
import { PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/proposals/assembly';
import { RESERVATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/reservations/assembly';
import { STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/standing-authorizations/assembly';
import type { FinancialCoordinationAccess } from '@stendar/control/coordination/financial-support';
import { humanId } from '@stendar/control/identity';
import {
  IDENTITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentHuman,
} from '@stendar/control/identity/assembly';
import {
  CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
  CREDENTIAL_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/identity/credentials/assembly';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  type LifecyclePersistenceAccess,
} from '@stendar/control/lifecycle/assembly';
import {
  monotonicEpoch,
  type TransactionContext,
  type TrustedClockResource,
} from '@stendar/control/resources';
import {
  openSqliteTestDatabase,
  type AlterableTestDatabase,
  type SqliteTestDatabase,
} from './sqlite-test-database.js';
import { columnsOf } from './stored-columns.js';

export const financialStart = Date.UTC(2026, 9, 8, 12);
export const financialEpoch = 'financial-coordination-epoch';
export const enrolledHuman = humanId('human-1');

interface ClockReadings {
  wallClockMilliseconds: number;
  monotonicMilliseconds: number;
}

export interface FinancialHarness<Resource extends SqliteTestDatabase = SqliteTestDatabase> {
  readonly scope: Scope.Scope;
  readonly resource: Resource;
  readonly access: FinancialCoordinationAccess & Pick<LifecyclePersistenceAccess, 'queryValue'>;
  readonly clock: TrustedClockResource;
  readonly readings: ClockReadings;
  readonly logTo: (log: Layer.Layer<never>) => void;
  readonly write: <A>(operation: (context: TransactionContext) => A) => Promise<A>;
  readonly execute: (sql: string, parameters?: readonly unknown[]) => Promise<void>;
  readonly query: (
    sql: string,
    parameters?: readonly unknown[],
  ) => Promise<readonly Readonly<Record<string, unknown>>[]>;
}

export const seedAgentInWorkspace = (
  harness: FinancialHarness,
  principalId: string,
  workspace: string,
): Promise<void> =>
  harness.write((context) => {
    harness.access.execute(
      context,
      "INSERT INTO stendar_identity_workspaces (id, state) VALUES (?, 'open') ON CONFLICT (id) DO NOTHING",
      [workspace],
    );
    harness.access.execute(
      context,
      'INSERT INTO stendar_identity_non_human_principals (id, kind, display_name, deciding_human_id, decision_reference, created_at, revocation_version, workspace_id) VALUES (?, ?, ?, ?, ?, ?, 1, ?)',
      [
        principalId,
        'agent',
        'Agent',
        enrolledHuman,
        'decision-seeded',
        new Date(financialStart).toISOString(),
        workspace,
      ],
    );
  });

const directories: string[] = [];

export const removeFinancialDatabases = (): void => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
};

export const newDatabasePath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-financial-coordination-'));
  directories.push(directory);
  return join(directory, 'product.sqlite');
};

export const withFinancialResource = async <A, Resource extends SqliteTestDatabase>(
  {
    open,
    isSeeded,
  }: {
    readonly open: Effect.Effect<Resource, unknown, Scope.Scope>;
    readonly isSeeded: boolean;
  },
  run: (harness: FinancialHarness<Resource>) => Promise<A>,
): Promise<A> => {
  const readings: ClockReadings = {
    wallClockMilliseconds: financialStart,
    monotonicMilliseconds: financialStart,
  };
  const clock: TrustedClockResource = {
    monotonicEpoch: () => Effect.succeed(monotonicEpoch(financialEpoch)),
    monotonicNow: () => Effect.sync(() => readings.monotonicMilliseconds),
    wallClockNow: () => Effect.sync(() => readings.wallClockMilliseconds),
    withCheckpoint(observe) {
      return observe(() => this.readCheckpoint());
    },
    readCheckpoint: () => Effect.succeed(null),
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const scope = yield* Effect.scope;
        const loggers = new Set(yield* Logger.CurrentLoggers);
        const resource = yield* Effect.provideService(open, Logger.CurrentLoggers, loggers);
        const access: FinancialHarness['access'] = {
          queryValue: (context, sql, parameters) =>
            resource.readTransaction(context).queryValue(sql, parameters),
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        if (!isSeeded) {
          yield* resource.write((context) =>
            Effect.sync(() => {
              for (const definition of [
                ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
                ...IDENTITY_PERSISTENCE_DEFINITIONS,
                ...CREDENTIAL_PERSISTENCE_DEFINITIONS,
                ...CREDENTIAL_OS_ACCOUNT_PERSISTENCE_DEFINITIONS,
                ...ACTIONS_PERSISTENCE_DEFINITIONS,
                ...POLICY_PERSISTENCE_DEFINITIONS,
                ...RESERVATION_PERSISTENCE_DEFINITIONS,
                ...AUTHORITY_PERSISTENCE_DEFINITIONS,
                ...PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
                ...STANDING_AUTHORIZATION_PERSISTENCE_DEFINITIONS,
                ...EMERGENCY_PERSISTENCE_DEFINITIONS,
                ...EMERGENCY_RESUME_INDEX_PERSISTENCE_DEFINITIONS,
                ...AUDIT_PERSISTENCE_DEFINITIONS,
              ]) {
                access.execute(context, definition.createStatement);
              }
              for (const { statements } of EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS) {
                for (const statement of statements) access.execute(context, statement);
              }
              commitEnrollmentHuman(context, {
                access,
                human: {
                  id: enrolledHuman,
                  displayName: 'Avery',
                  createdAt: new Date(financialStart).toISOString(),
                },
              });
              recordFixtureOwner(context, { access, ownerId: enrolledHuman });
            }),
          );
        }
        return yield* Effect.promise(() =>
          run({
            scope,
            resource,
            access,
            clock,
            readings,
            logTo: (log) => {
              loggers.clear();
              for (const logger of Effect.runSync(Effect.provide(Logger.CurrentLoggers, log))) {
                loggers.add(logger);
              }
            },
            write: (operation) =>
              Effect.runPromise(resource.write((context) => Effect.sync(() => operation(context)))),
            execute: (sql, parameters) =>
              Effect.runPromise(
                resource.write((context) =>
                  Effect.sync(() => resource.writeTransaction(context).execute(sql, parameters)),
                ),
              ),
            query: (sql, parameters) =>
              Effect.runPromise(
                resource.read((context) =>
                  Effect.sync(() =>
                    columnsOf(resource.readTransaction(context).queryRows(sql, parameters)),
                  ),
                ),
              ),
          }),
        );
      }),
    ),
  );
};

export const withFinancialDatabase = <A>(
  run: (harness: FinancialHarness<AlterableTestDatabase>) => Promise<A>,
  snapshot?: Buffer,
): Promise<A> =>
  withFinancialResource(
    {
      open: openSqliteTestDatabase(snapshot ?? newDatabasePath(), 2_000),
      isSeeded: snapshot !== undefined,
    },
    run,
  );

export const recordTrustedCheckpoint = (financial: FinancialHarness): Promise<void> => {
  const { wallClockMilliseconds, monotonicMilliseconds } = financial.readings;
  return financial.execute(
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?) ON CONFLICT (singleton) DO UPDATE SET wall_clock_milliseconds = excluded.wall_clock_milliseconds, monotonic_milliseconds = excluded.monotonic_milliseconds, monotonic_epoch = excluded.monotonic_epoch, status = excluded.status, last_trusted_wall_clock_milliseconds = excluded.last_trusted_wall_clock_milliseconds',
    [
      wallClockMilliseconds,
      monotonicMilliseconds,
      financialEpoch,
      'trusted',
      wallClockMilliseconds,
    ],
  );
};

export const markTrustedTimeBehind = async (financial: FinancialHarness): Promise<void> => {
  await recordTrustedCheckpoint(financial);
  const { wallClockMilliseconds, monotonicMilliseconds } = financial.readings;
  financial.readings.wallClockMilliseconds = wallClockMilliseconds - 600_000;
  financial.readings.monotonicMilliseconds = monotonicMilliseconds + 1_000;
};

export const readableOnly = (
  access: FinancialHarness['access'],
  tables: readonly string[],
): FinancialHarness['access'] => {
  const refuseOthers = (sql: string) => {
    for (const [, table = ''] of sql.matchAll(/(?:FROM|JOIN|INTO|UPDATE)\s+(stendar_\w+)/gu)) {
      if (!tables.includes(table)) throw new Error(`${table} cannot be read`);
    }
  };
  return {
    ...access,
    queryValue: (context, sql, parameters) => {
      refuseOthers(sql);
      return access.queryValue(context, sql, parameters);
    },
    queryRows: (context, sql, parameters) => {
      refuseOthers(sql);
      return access.queryRows(context, sql, parameters);
    },
    execute: (context, sql, parameters) => {
      refuseOthers(sql);
      access.execute(context, sql, parameters);
    },
  };
};

export const withItsApproval = async (
  harness: FinancialHarness,
  action: ActionRow,
): Promise<ActionRow> => {
  if (action.record.state !== 'scheduled' || action.record.coverage.kind !== 'human_approval') {
    return action;
  }
  await harness.execute('UPDATE stendar_actions_records SET approval_no_expiry = 1 WHERE id = ?', [
    action.record.id,
  ]);
  return { ...action, approvalValidity: { kind: 'no_expiry' } };
};
