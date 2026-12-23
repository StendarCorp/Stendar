import { constants, DatabaseSync } from 'node:sqlite';
import { Effect } from 'effect';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import type { ActionClaim } from '@stendar/control/actions';
import type { ActionRow } from '@stendar/control/actions/assembly';
import { configureSelfStop } from '@stendar/control/authority/emergency/assembly';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import {
  MessagingChannelIdSchema,
  PairedPhoneDeviceTokenHashSchema,
  PairedPhoneKeySchema,
  PairedPhoneNameSchema,
  RelayCredentialHandleSchema,
} from '@stendar/control/authority/messaging';
import {
  createPairedPhoneChannel,
  MESSAGING_PERSISTENCE_DEFINITIONS,
} from '@stendar/control/authority/messaging/assembly';
import { canonicalJsonStringify } from '@stendar/control/contracts';
import {
  makeEmergencyStop,
  type EmergencyStopResult,
} from '@stendar/control/coordination/emergency-stop';
import { financialAuditAppender } from '@stendar/control/coordination/financial-support';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  recordTrustedCheckpoint,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './coordination-financial-harness.js';
import {
  answerProblems,
  FLOWS,
  placesUnder,
  storesNothing,
  type Answer,
  type DamagedPart,
  type Flow,
  type StoredAction,
} from './damaged-stop-rules.js';
import {
  agent,
  claimScheduled,
  commitAttempt,
  createStandingGrant,
  dependencies,
  globalScope,
  grantHumanResume,
  grantHumanStop,
  human,
  installGlobalRoute,
  iso,
  operationContractDigest,
  otherAgent,
  pendingAction,
  propose,
  scheduledAction,
  selfScope,
  startWorker,
  stopInput,
  venueA,
  venueB,
} from './emergency-stop-fixtures.js';
import { matching } from '../../../tests/matchers.js';
import { ownerGrant } from './owner-decision.js';
import {
  withSnapshot,
  type AlterableTestDatabase,
  type SnapshotDatabase,
} from './sqlite-test-database.js';

const channelId = MessagingChannelIdSchema.parse(`mch_${'d'.repeat(32)}`);
const connector = (bindingId: string): EmergencyScope => ({ kind: 'connector', bindingId });

interface World {
  readonly harness: FinancialHarness;
  readonly access: FinancialHarness['access'];
}

interface Route {
  readonly name: string;
  readonly scope: EmergencyScope;
  readonly otherScope: EmergencyScope | null;
  readonly send: (
    world: World,
    key: string,
    options?: { readonly writes?: number; readonly scope?: EmergencyScope },
  ) => Promise<EmergencyStopResult>;
}

interface Seeded {
  readonly snapshot: Buffer;
  readonly claimed: { readonly action: ActionRow; readonly claim: ActionClaim };
  readonly stopId: string | null;
}

const stopping = ({ harness, access }: World, writes = Number.POSITIVE_INFINITY) => {
  let left = writes;
  return makeEmergencyStop({
    ...dependencies(harness),
    access,
    resource: {
      ...harness.resource,
      write: (operation) => {
        left -= 1;
        return left < 0
          ? Effect.fail(
              new StorageTransactionError({
                kind: 'operation-failed',
                cause: new Error('write refused'),
              }),
            )
          : harness.resource.write(operation);
      },
    },
  });
};

const byCaller = (
  name: string,
  principal: typeof human | typeof agent,
  scope: EmergencyScope,
  otherScope: EmergencyScope,
): Route => ({
  name,
  scope,
  otherScope,
  send: (world, key, options) =>
    Effect.runPromise(
      stopping(world, options?.writes).emergencyStop(
        stopInput(principal, options?.scope ?? scope, key),
      ),
    ),
});

const damageRoutes = {
  everything: byCaller('a human stops everything', human, globalScope, connector(venueB)),
  phone: {
    name: 'a phone stops everything',
    scope: globalScope,
    otherScope: null,
    send: (world, key, options) =>
      Effect.runPromise(
        stopping(world, options?.writes).emergencyStopFromPairedPhone({
          humanId: enrolledHuman,
          messagingChannelId: channelId,
          phoneName: 'Phone',
          idempotencyKey: key,
          callerRequestId: `caller-${key}`,
        }),
      ),
  },
  agent: byCaller('an agent stops itself', agent, selfScope('agent-1'), selfScope('agent-2')),
  otherAgent: byCaller(
    'an agent with other work stops itself',
    otherAgent,
    selfScope('agent-2'),
    selfScope('agent-1'),
  ),
  connector: byCaller('a human stops one connector', human, connector(venueA), globalScope),
  otherConnector: byCaller(
    'a human stops a connector that no action uses',
    human,
    connector(venueB),
    globalScope,
  ),
} satisfies Readonly<Record<string, Route>>;

const resumeIn = ({ harness, access }: World, scope: EmergencyScope, key: string) =>
  Effect.runPromise(
    makeFinancialAuthorityPrograms({ ...dependencies(harness), access }).resumeScope({
      principal: human,
      scope,
      idempotencyKey: key,
      callerRequestId: `caller-${key}`,
      operationContractDigest,
      grant: ownerGrant(enrolledHuman, 'authority.emergency.resume'),
    }),
  );

const seed = (route: Route, interrupted: boolean): Promise<Seeded> =>
  withFinancialDatabase(async (harness) => {
    const world = { harness, access: harness.access };
    await grantHumanStop(harness, globalScope);
    await grantHumanStop(harness, connector(venueB), '4');
    await grantHumanResume(harness, globalScope);
    for (const name of ['agent-1', 'agent-2']) await seedAgentInWorkspace(harness, name, 'default');
    await installGlobalRoute(harness);
    await recordTrustedCheckpoint(harness);
    await harness.write((context) => {
      for (const principalId of ['agent-1', 'agent-2']) {
        configureSelfStop(context, {
          access: harness.access,
          humanId: enrolledHuman,
          principalKind: 'agent',
          principalId,
          enabled: true,
          expectedVersion: 0,
          recordedAt: iso(financialStart),
          appendAudit: financialAuditAppender(harness),
        });
      }
      for (const definition of MESSAGING_PERSISTENCE_DEFINITIONS) {
        harness.access.execute(context, definition.createStatement);
      }
      createPairedPhoneChannel(context, {
        access: harness.access,
        channelId,
        humanId: enrolledHuman,
        name: PairedPhoneNameSchema.parse('Phone'),
        link: {
          phoneKey: PairedPhoneKeySchema.parse(`${'a'.repeat(42)}A`),
          deviceTokenHash: PairedPhoneDeviceTokenHashSchema.parse(`${'b'.repeat(42)}A`),
          relayCredentialHandle: RelayCredentialHandleSchema.parse(`rcr_${'c'.repeat(32)}`),
        },
        recordedAt: iso(financialStart),
      });
    });
    await route.send(world, 'lifted');
    expect(await resumeIn(world, route.scope, 'lift')).toMatchObject({ kind: 'resumed' });
    const fence = await startWorker(harness);
    await propose(harness, agent, 'proposal');
    const action = await scheduledAction(harness, await createStandingGrant(harness));
    const claim = await claimScheduled(harness, fence, action);
    await pendingAction(harness);
    await pendingAction(harness, { principal: otherAgent });
    const first = interrupted ? await route.send(world, 'first', { writes: 1 }) : null;
    return {
      snapshot: harness.resource.snapshot(),
      claimed: { action, claim },
      stopId: first?.kind === 'stopped' ? first.restriction.id : null,
    };
  });

const recording = (harness: FinancialHarness, statements: Set<string>): FinancialHarness => ({
  ...harness,
  access: {
    queryRows: (context, sql, parameters) => {
      statements.add(sql);
      return harness.access.queryRows(context, sql, parameters);
    },
    execute: (context, sql, parameters) => {
      statements.add(sql);
      harness.access.execute(context, sql, parameters);
    },
  },
});

interface TableRead {
  readonly columns: Set<string>;
  readonly statements: Set<string>;
}

const tablesReadBy = (snapshot: Buffer, statements: ReadonlySet<string>) => {
  const read = new Map<string, TableRead>();
  let preparing = '';
  const schema = withSnapshot(snapshot, (database) =>
    database
      .prepare("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type = 'table' DESC")
      .pluck()
      .all(),
  );
  const database = new DatabaseSync(':memory:');
  try {
    for (const statement of schema) database.exec(String(statement));
    database.setAuthorizer((action, table, column) => {
      if (
        action === constants.SQLITE_READ &&
        table?.startsWith('stendar_') === true &&
        column !== null &&
        !['', 'ROWID'].includes(column)
      ) {
        const known = read.get(table) ?? { columns: new Set(), statements: new Set() };
        known.columns.add(column);
        known.statements.add(preparing);
        read.set(table, known);
      }
      return constants.SQLITE_OK;
    });
    for (const statement of statements) {
      preparing = statement;
      database.prepare(statement);
    }
  } finally {
    database.close();
  }
  return read;
};

const storedRow = z.record(z.string(), z.union([z.null(), z.number(), z.string()]));
type Stored = z.infer<typeof storedRow>[string] | Buffer;

interface Damage {
  readonly table: string;
  readonly row: number;
  readonly column: string | null;
  readonly value: Stored;
}

const jsonObject = (value: Stored) => {
  try {
    return z.record(z.string(), z.json()).parse(JSON.parse(String(value)));
  } catch {
    return null;
  }
};

const wrongJson = (current: Stored, others: readonly Stored[]): readonly string[] => {
  const own = jsonObject(current);
  const other = others.map(jsonObject).find((value) => value !== null) ?? {};
  return Object.keys(own ?? {}).flatMap((key) => {
    const { [key]: _removed, ...rest } = own ?? {};
    return [rest, ...(other[key] === undefined ? [] : [{ ...rest, [key]: other[key] }])].map(
      (value) => canonicalJsonStringify(value),
    );
  });
};

const wrongValues = (
  current: Stored,
  others: readonly Stored[],
  allowed: readonly string[],
): readonly Stored[] => {
  if (typeof current === 'number') {
    return [current + 1, current - 1, current + 1_000, Number.MAX_SAFE_INTEGER, ...others];
  }
  const json = wrongJson(current, others);
  if (typeof current !== 'string' || json.length > 0) return [...others, ...json];
  return /^\d{4}-\d\d-\d\dT/u.test(current)
    ? ['2001-01-01T00:00:00.000Z', '2999-01-01T00:00:00.000Z']
    : [...allowed, ...others, `${current.slice(0, -1)}${current.endsWith('0') ? '1' : '0'}`];
};

const damagesTo = (snapshot: Buffer, table: string, columns: ReadonlySet<string>) =>
  withSnapshot(snapshot, (database): readonly Damage[] => {
    const sql = String(
      database.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').pluck().get(table),
    );
    const rows = z
      .array(storedRow.and(z.object({ row: z.number() })))
      .parse(database.prepare(`SELECT rowid AS row, * FROM ${table} ORDER BY rowid`).all());
    const kindOf = (stored: (typeof rows)[number]) =>
      String(
        stored[
          { stendar_actions_records: 'state', stendar_audit_records: 'event_type' }[table] ?? 'row'
        ],
      );
    const isFirstOfItsKind = (stored: (typeof rows)[number], index: number) =>
      kindOf(stored).startsWith('authority.emergency.') ||
      rows.findIndex((other) => kindOf(other) === kindOf(stored)) === index;
    return rows.filter(isFirstOfItsKind).flatMap(({ row, ...stored }) => [
      { table, row, column: null, value: null },
      ...[...columns].flatMap((column) => {
        const current = stored[column] ?? null;
        const others = new Set(rows.map((other) => other[column] ?? null));
        others.delete(current);
        const allowed =
          new RegExp(`\\b${column} IN \\(([^)]*)\\)`, 'u')
            .exec(sql)?.[1]
            ?.matchAll(/'([^']*)'/gu) ?? [];
        const values = new Set<Stored>([
          Buffer.from([0xff]),
          null,
          ...wrongValues(
            current,
            [...others].slice(0, 2),
            [...allowed].map(([, value = '']) => value),
          ),
        ]);
        values.delete(current);
        return [...values].map((value) => ({ table, row, column, value }));
      }),
    ]);
  });

const actionsNamedBy = (database: SnapshotDatabase, { table, row, value }: Damage) => {
  const own =
    {
      stendar_actions_plans: 'SELECT id FROM stendar_actions_records WHERE plan_id = stored.id',
      stendar_actions_records: 'stored.id',
    }[table] ?? 'stored.action_id';
  const perAction = database
    .prepare("SELECT 1 FROM pragma_table_info(?) WHERE name IN ('action_id', 'plan_digest')")
    .get(table);
  return new Set(
    perAction === undefined && table !== 'stendar_actions_plans'
      ? []
      : [
          database
            .prepare(`SELECT (${own}) FROM ${table} AS stored WHERE rowid = ?`)
            .pluck()
            .get(row),
          value,
        ].map(String),
  );
};

const store = (harness: FinancialHarness<AlterableTestDatabase>, damage: Damage) =>
  harness.resource.alter((database) => {
    const { table, row, column, value } = damage;
    const spared = actionsNamedBy(database, damage);
    database.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
    const triggers = z
      .array(z.object({ name: z.string(), sql: z.string() }))
      .parse(
        database
          .prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ?")
          .all(table),
      );
    for (const { name } of triggers) database.exec(`DROP TRIGGER ${name}`);
    try {
      if (column === null) {
        database.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(row);
      } else {
        database.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`).run(value, row);
      }
    } catch {
      return { stored: false, spared };
    }
    for (const { sql } of triggers) database.exec(sql);
    database.exec('PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = OFF');
    return { stored: true, spared };
  });

const settled = async <A>(attempt: () => Promise<A>): Promise<A | null> => {
  try {
    return await attempt();
  } catch {
    return null;
  }
};

const partOf = (snapshot: Buffer, { table, row, column }: Damage): DamagedPart => {
  if (
    table.startsWith('stendar_identity_') ||
    [
      'stendar_authority_emergency_grants',
      'stendar_authority_self_stop_settings',
      'stendar_authority_messaging_channels',
    ].includes(table)
  ) {
    return 'who may act';
  }
  if (table === 'stendar_audit_chain_state') return 'the end of the audit log';
  if (table === 'stendar_audit_records' && column === 'ordinal')
    return 'the order of the audit log';
  const byKey = { first: 'the stop', lifted: 'the lifted stop', lift: 'the resume' } as const;
  const keyed = (key: unknown) =>
    key === 'first' || key === 'lifted' || key === 'lift' ? byKey[key] : null;
  return withSnapshot(snapshot, (database): DamagedPart => {
    if (table === 'stendar_authority_emergency_restrictions') {
      const key = database
        .prepare(`SELECT idempotency_key FROM ${table} WHERE rowid = ?`)
        .pluck()
        .get(row);
      return keyed(key) ?? 'something else';
    }
    if (table === 'stendar_audit_records') {
      const key = database
        .prepare(
          "SELECT idempotency_key FROM stendar_authority_emergency_restrictions WHERE id = (SELECT json_extract(evidence_json, '$.restrictionId') FROM stendar_audit_records WHERE rowid = ? AND event_type LIKE 'authority.emergency.%')",
        )
        .pluck()
        .get(row);
      const part = keyed(key);
      return part === null ? 'something else' : `the audit record of ${part}`;
    }
    return table.startsWith('stendar_actions_') || table.startsWith('stendar_authority_')
      ? 'an action'
      : 'something else';
  });
};

const actionsIn = (
  harness: FinancialHarness<AlterableTestDatabase>,
  { table, column }: Damage,
  damaged: ReadonlySet<string>,
): readonly StoredAction[] =>
  harness.resource.alter((database) =>
    z
      .array(z.record(z.string(), z.unknown()))
      .parse(
        database
          .prepare(
            "SELECT record.*, CASE WHEN json_valid(plan.effect_facts_json) THEN json_extract(plan.effect_facts_json, '$.bindingId') END AS connector FROM stendar_actions_records AS record LEFT JOIN stendar_actions_plans AS plan ON plan.id = record.plan_id ORDER BY record.rowid",
          )
          .all(),
      )
      .map((row) => ({
        id: row.id,
        state: row.state,
        workspaceId: row.workspace_id,
        principalKind: row.principal_kind,
        principalId: row.principal_id,
        connector: row.connector,
        isDamaged: damaged.has(String(row.id)),
        isPlanDamaged:
          damaged.has(String(row.id)) &&
          (table === 'stendar_actions_plans' || column === 'plan_id'),
      })),
  );

type Rows = ReadonlyMap<string, readonly string[]>;

const rowsOf = (snapshot: Buffer): Rows =>
  withSnapshot(snapshot, (database) => {
    const tables = z
      .array(z.string())
      .parse(database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all());
    return new Map(
      tables.map((table) => [
        table,
        database
          .prepare(`SELECT * FROM ${table}`)
          .all()
          .map((row) => JSON.stringify(row)),
      ]),
    );
  });

const changedRows = (before: Rows, after: Rows) =>
  [...after].flatMap(([table, rows]) => {
    const old = new Set(before.get(table));
    const now = new Set(rows);
    return [
      ...rows.filter((row) => !old.has(row)).map((row) => ({ table, row, is: 'new' })),
      ...[...old].filter((row) => !now.has(row)).map((row) => ({ table, row, is: 'gone' })),
    ];
  });

const unexpectedChanges = (before: Rows, after: Rows, ended: readonly string[]) => {
  const changes = changedRows(before, after);
  const added = (table: string) =>
    changes.filter((change) => change.table === table && change.is === 'new').length;
  const isExpected = ({ table, row, is }: (typeof changes)[number]): boolean => {
    switch (table) {
      case 'stendar_authority_emergency_restrictions':
      case 'stendar_audit_records':
        return is === 'new';
      case 'stendar_audit_chain_state':
      case 'stendar_lifecycle_trusted_time_checkpoints':
        return true;
      default: {
        const stored = z.record(z.string(), z.unknown()).parse(JSON.parse(row));
        const id = table === 'stendar_actions_records' ? stored.id : stored.action_id;
        return ended.includes(String(id));
      }
    }
  };
  return [
    ...changes
      .filter((change) => !isExpected(change))
      .map(({ table, is }) => `changed a row it should not: ${table} ${is}`),
    ...(added('stendar_authority_emergency_restrictions') === 1 ? [] : ['did not add one stop']),
    ...(added('stendar_audit_records') === 1 + ended.length
      ? []
      : ['did not add one audit record for the stop and each ended action']),
  ];
};

const endedUnder = async (harness: FinancialHarness, restrictionId: string) =>
  (
    await harness.query(
      "SELECT json_extract(evidence_json, '$.actionId') AS id FROM stendar_audit_records WHERE event_type = 'action.execution.ended' AND json_extract(evidence_json, '$.restrictionId') = ?",
      [restrictionId],
    )
  ).map(({ id }) => String(id));

type Resumed = Awaited<ReturnType<typeof resumeIn>>;

const answerOf = (result: EmergencyStopResult | Resumed | null): Answer => {
  if (result === null) return { kind: 'failed' };
  switch (result.kind) {
    case 'stopped':
      return {
        kind: 'stopped',
        replayed: result.replayed,
        restrictionId: result.restriction.id,
        cancelled: result.cancelledActionIds,
      };
    case 'needs_new_stop':
      return { kind: 'needs_new_stop', reason: result.reason };
    case 'work_waiting':
      return {
        kind: 'work_waiting',
        waiting: result.waitingActionIds,
        unreadable: result.unreadableActionIds,
        unreadableCount: result.unreadableActionCount,
        unplacedCount: result.unplacedActionCount,
      };
    case 'idempotency_conflict':
      return { kind: 'rejected' };
    case 'resumed':
    case 'not_stopped':
    case 'forbidden':
    case 'unknown':
    case 'rejected':
      return { kind: result.kind };
  }
};

const startedWork = async (
  harness: FinancialHarness,
  { claimed }: Seeded,
  scope: EmergencyScope,
) => {
  const covers = placesUnder(scope, {
    id: claimed.action.record.id,
    state: 'scheduled',
    workspaceId: 'default',
    principalKind: 'agent',
    principalId: 'agent-1',
    connector: venueA,
    isDamaged: false,
    isPlanDamaged: false,
  }).includes('inside');
  if (!covers) return [];
  await settled(() => commitAttempt(harness, claimed.action, claimed.claim));
  const attempts = await harness.query('SELECT id FROM stendar_actions_attempts');
  const proposed = await settled(() => propose(harness, agent, 'later'));
  return [
    ...(attempts.length === 0 ? [] : ['held work started']),
    ...(proposed === null || proposed.record.state === 'denied'
      ? []
      : [`a proposal was ${proposed.record.state}`]),
  ];
};

const send = (route: Route, world: World, flow: Flow): Promise<Answer> => {
  const stop = (key: string, scope?: EmergencyScope) =>
    settled(() => route.send(world, key, { ...(scope === undefined ? {} : { scope }) })).then(
      answerOf,
    );
  switch (flow) {
    case 'a new stop':
    case 'another stop':
      return stop('fresh');
    case 'the same stop again':
      return stop('first');
    case 'the lifted stop again':
      return stop('lifted');
    case 'the key of the stop for another scope':
      return stop('first', route.otherScope ?? route.scope);
    case 'a resume':
      return settled(() => resumeIn(world, route.scope, 'unlock')).then(answerOf);
    case 'a new stop and then a resume':
      return settled(async () => {
        await route.send(world, 'fresh');
        return resumeIn(world, route.scope, 'unlock');
      }).then(answerOf);
  }
};

const problemsWith = (
  route: Route,
  {
    flow,
    seeded,
    damage,
  }: { readonly flow: Flow; readonly seeded: Seeded; readonly damage: Damage },
): Promise<readonly string[] | null> =>
  withFinancialDatabase(async (harness) => {
    const { stored, spared } = store(harness, damage);
    if (!stored) return null;
    const { scope } = route;
    const part = partOf(seeded.snapshot, damage);
    const bytes = harness.resource.snapshot();
    const before = actionsIn(harness, damage, spared);
    const answer = await send(route, { harness, access: harness.access }, flow);
    const after = actionsIn(harness, damage, spared);
    const ended =
      answer.kind === 'stopped' && !answer.replayed
        ? await endedUnder(harness, answer.restrictionId)
        : [];
    const facts = {
      flow,
      part,
      scope,
      before,
      after,
      stopId: seeded.stopId ?? '',
      endedByNewStop: ended,
    };
    return [
      ...answerProblems(answer, facts),
      ...(storesNothing(flow, answer) && !bytes.equals(harness.resource.snapshot())
        ? [`answers ${answer.kind} and changes what is stored`]
        : []),
      ...(answer.kind === 'stopped' && !answer.replayed
        ? unexpectedChanges(rowsOf(bytes), rowsOf(harness.resource.snapshot()), ended)
        : []),
      ...(answer.kind === 'stopped' || flow === 'a resume'
        ? await startedWork(harness, seeded, scope)
        : []),
    ];
  }, seeded.snapshot);

const described = ({ table, row, column, value }: Damage) =>
  `${table}[${String(row)}]${
    column === null
      ? ' missing'
      : `.${column} ${Buffer.isBuffer(value) ? 'unreadable' : `= ${String(value)}`}`
  }`;

const readWhile = async (route: Route, seeds: Readonly<Record<'before' | 'during', Seeded>>) => {
  const statements = new Set<string>();
  for (const flow of FLOWS) {
    const seeded = flow === 'a new stop' ? seeds.before : seeds.during;
    await withFinancialDatabase(async (harness) => {
      const recorded = recording(harness, statements);
      await send(route, { harness, access: recorded.access }, flow);
      await startedWork(recorded, seeded, globalScope);
    }, seeded.snapshot);
  }
  await withFinancialDatabase(async (harness) => {
    await startedWork(recording(harness, statements), seeds.before, globalScope);
  }, seeds.before.snapshot);
  return tablesReadBy(seeds.during.snapshot, statements);
};

const seedsOf = async (route: Route) => ({
  before: await seed(route, false),
  during: await seed(route, true),
});

const dependsOnTheRoute = (table: string): boolean =>
  table.startsWith('stendar_actions_') ||
  table.startsWith('stendar_audit_') ||
  [
    'stendar_authority_emergency_restrictions',
    'stendar_authority_reservations',
    'stendar_authority_proposal_assignments',
  ].includes(table);

const damageProblems = async (route: Route) => {
  const seeds = await seedsOf(route);
  const first = damageRoutes.everything;
  const covered = route === first ? null : await readWhile(first, await seedsOf(first));
  const isCovered = (table: string, { statements }: TableRead) =>
    !dependsOnTheRoute(table) &&
    [...statements].every((statement) => covered?.get(table)?.statements.has(statement) === true);
  const problems: string[] = [];
  const untried: string[] = [];
  for (const [table, read] of await readWhile(route, seeds)) {
    if (isCovered(table, read)) continue;
    const { columns } = read;
    const stored = new Set<string | null>();
    for (const flow of FLOWS) {
      if (flow === 'the key of the stop for another scope' && route.otherScope === null) continue;
      const seeded = flow === 'a new stop' ? seeds.before : seeds.during;
      for (const damage of damagesTo(seeded.snapshot, table, columns)) {
        const found = await problemsWith(route, { flow, seeded, damage });
        if (found === null) continue;
        stored.add(damage.column);
        problems.push(...found.map((problem) => `${described(damage)}, ${flow}: ${problem}`));
      }
    }
    const missed = [...columns].filter((column) => !stored.has(column));
    untried.push(
      ...(missed.length === columns.size ? [table] : missed.map((column) => `${table}.${column}`)),
    );
  }
  return { problems, untried: untried.toSorted() };
};

const TABLES_WITHOUT_A_ROW = [
  'stendar_actions_attempts',
  'stendar_authority_active_policy',
  'stendar_authority_policy_revisions',
  'stendar_authority_usage',
  'stendar_lifecycle_activation_records',
  'stendar_lifecycle_installation_identity_generations',
  'stendar_lifecycle_migration_history',
];

export const describeDamagedStops = (name: keyof typeof damageRoutes): void => {
  const route: Route = damageRoutes[name];
  afterEach(removeFinancialDatabases);
  describe('a stop over damaged records', () => {
    it(`gives the one right answer, and stores only what it says, whatever one stored value is damaged when ${route.name}`, async () => {
      const { problems, untried } = await damageProblems(route);

      expect(problems).toStrictEqual([]);
      expect(TABLES_WITHOUT_A_ROW).toEqual(matching.arrayContaining(untried));
    }, 900_000);
  });
};
