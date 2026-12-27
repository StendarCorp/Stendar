import type BetterSqlite3 from 'better-sqlite3-multiple-ciphers';
import { makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  enrolledHuman,
  financialStart,
  withFinancialDatabase,
} from './coordination-financial-harness.js';
import {
  changeTelegramSettings,
  decideAtTerminal,
  openWorld,
  run,
  sendMessage,
  storedFacts,
  tablesReadBy,
  tapButtons,
  namesIn,
  type Button,
  type Item,
  type ItemName,
  type Owner,
  prepareWorld,
  type PreparedWorld,
  type Refusal,
  type Role,
  type World,
} from './damaged-values-world.js';
import {
  globalScope,
  human,
  iso,
  selfScope,
  stopInput,
  workerInstance,
} from './emergency-stop-fixtures.js';

const DAMAGED_VALUES = {
  garbage: 'gar\u0001bage',
  'an empty object': '{}',
  'the number 0': 0n,
  'the number 2': 2n,
  'a huge number': 9_007_199_254_740_990n,
  'a number that no program can hold': 2n ** 60n,
  'an empty text': '',
  'an impossible date': '2026-02-31T25:00:00.000Z',
  bytes: Buffer.from([0x80]),
  nothing: null,
} as const;

const NO_ROW = 'no row';

export type DamagedValue = keyof typeof DAMAGED_VALUES | typeof NO_ROW;

const isSame = (stored: unknown, value: unknown): boolean =>
  stored === value || (typeof value === 'bigint' && stored === Number(value));

const isDamagedValue = (name: string): name is keyof typeof DAMAGED_VALUES =>
  name in DAMAGED_VALUES;

const LOSES_ITS_ROW = 'stendar_audit_chain_state';

export interface Damage {
  readonly table: string;
  readonly column: string;
  readonly value: DamagedValue;
  readonly rowid: number;
  readonly item: ItemName | null;
  readonly keepsTheTableRules: boolean;
}

const MANY_ROWS = 6;

const someOf = <Row>(rows: readonly Row[]): readonly Row[] =>
  rows.length > MANY_ROWS ? rows.slice(-1) : rows;

type SqliteDatabase = BetterSqlite3.Database;

const rowsOf = (database: SqliteDatabase, sql: string, ...parameters: readonly unknown[]) =>
  database.prepare<unknown[], Readonly<Record<string, unknown>>>(sql).all(...parameters);

const tablesOf = (database: SqliteDatabase): readonly string[] =>
  rowsOf(
    database,
    "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).map(({ name }) => String(name));

const itemsOf = (row: string, items: readonly Pick<Item, 'name' | 'ids'>[]): readonly ItemName[] =>
  items.flatMap(({ name, ids }) => (ids.some((id) => row.includes(id)) ? [name] : []));

const succeeds = (step: () => unknown): boolean => {
  try {
    return step() !== 'damaged';
  } catch {
    return false;
  }
};

export const damagesTo = (
  database: SqliteDatabase,
  table: string,
  items: readonly Pick<Item, 'name' | 'ids'>[],
): readonly Damage[] => {
  const rows = rowsOf(database, `SELECT rowid AS place, * FROM ${table} ORDER BY rowid`).map(
    (row) => ({ row, item: itemsOf(JSON.stringify(row), items)[0] ?? null }),
  );
  const check = database.prepare(`PRAGMA quick_check(${table})`).pluck();
  const chosen = [
    ...someOf(rows.filter(({ item }) => item?.startsWith('damaged') === true)),
    ...someOf(rows.filter(({ item }) => item === null)),
  ];
  const missing =
    table === LOSES_ITS_ROW
      ? chosen.map(
          ({ row, item }): Damage => ({
            table,
            column: 'the row',
            value: NO_ROW,
            rowid: Number(row['place']),
            item,
            keepsTheTableRules: true,
          }),
        )
      : [];
  const changed = rowsOf(database, 'SELECT name FROM pragma_table_info(?)', table).flatMap(
    ({ name }) => {
      const column = String(name);
      const update = database.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`);
      return chosen.flatMap(({ row, item }) =>
        Object.entries(DAMAGED_VALUES).flatMap(([value, stored]) => {
          if (isSame(row[column], stored) || !isDamagedValue(value)) return [];
          const rowid = Number(row['place']);
          database.exec('SAVEPOINT trial; PRAGMA ignore_check_constraints = ON');
          const isWritten = succeeds(() => update.run(stored, rowid));
          database.exec('PRAGMA ignore_check_constraints = OFF');
          const keepsTheTableRules = succeeds(() => (check.get() === 'ok' ? 'ok' : 'damaged'));
          database.exec('ROLLBACK TO trial; RELEASE trial');
          return isWritten ? [{ table, column, value, rowid, item, keepsTheTableRules }] : [];
        }),
      );
    },
  );
  return [...changed, ...missing];
};

const everyDamage = (prepared: PreparedWorld): Promise<readonly Damage[]> =>
  withFinancialDatabase(
    ({ resource }) =>
      Promise.resolve(
        resource.alter((database) => {
          database.exec('PRAGMA foreign_keys = OFF');
          return tablesOf(database).flatMap((table) => damagesTo(database, table, prepared.items));
        }),
      ),
    prepared.snapshot,
  );

export const damageValue = (
  database: SqliteDatabase,
  { table, column, value, rowid }: Damage,
): void => {
  database.exec('PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF');
  const { changes } =
    value === NO_ROW
      ? database.prepare(`DELETE FROM ${table} WHERE rowid = ?`).run(rowid)
      : database
          .prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ?`)
          .run(DAMAGED_VALUES[value], rowid);
  if (changes !== 1) throw new Error(`nothing in ${table}.${column} was damaged`);
  database.exec('PRAGMA ignore_check_constraints = OFF; PRAGMA foreign_keys = ON');
};

export const withoutTriggers = <A>(database: SqliteDatabase, step: () => A): A => {
  const triggers = rowsOf(database, "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'");
  for (const { name } of triggers) database.exec(`DROP TRIGGER ${String(name)}`);
  try {
    return step();
  } finally {
    for (const { sql } of triggers) database.exec(String(sql));
  }
};

type Answers = Partial<Readonly<Record<ItemName, string>>>;

interface Told {
  readonly answer: string;
  readonly items?: Answers;
  readonly allowed?: readonly string[];
}

interface Step {
  readonly about?: Role;
  readonly signsIn?: boolean;
  readonly before?: (world: World, damage: Damage | null) => void;
  readonly take: (world: World) => Promise<Told>;
  readonly asksTheAudit?: true;
  readonly goesOnAfter?: (world: World, told: Told) => Promise<readonly string[]>;
}

const withRole = ({ prepared }: World, role: string) =>
  prepared.items.filter(({ name }) => name.endsWith(role));

const answersFor = (items: readonly Item[], answers: readonly string[]): Answers =>
  Object.fromEntries(items.map(({ name }, index) => [name, answers[index] ?? 'no answer']));

const failureOf = (cause: unknown): string => {
  const names: string[] = [];
  for (let at = cause; at instanceof Error && names.length < 5; at = at.cause) names.push(at.name);
  return `failed: ${names.join(' < ')}`;
};

const attempt = async (step: () => Promise<string>): Promise<string> => {
  try {
    return await step();
  } catch (cause) {
    return failureOf(cause);
  }
};

const tapBoth =
  (buttons: Readonly<Record<Owner, Button>>) =>
  async (world: World): Promise<Told> => {
    const taps = withRole(world, 'waiting').map((item) => ({
      item,
      button: buttons[item.name.startsWith('damaged') ? 'damaged' : 'healthy'],
    }));
    const answers = await tapButtons(world, taps);
    return {
      answer: 'answered',
      items: answersFor(
        taps.map(({ item }) => item),
        answers,
      ),
      allowed: taps.flatMap(({ item, button }, index) =>
        answers[index] === 'decided' && button === 'approve' ? [`approve ${item.name}`] : [],
      ),
    };
  };

const approveBoth = tapBoth({ damaged: 'approve', healthy: 'approve' });

const decideBoth = (outcome: 'approved_once' | 'rejected') => async (world: World) => {
  const items = withRole(world, 'waiting');
  const answers: string[] = [];
  for (const item of items) {
    answers.push(
      await attempt(async () => {
        const facts = await storedFacts(world.db, item);
        return facts === null
          ? 'not shown'
          : decideAtTerminal(world, item.actionId, facts, outcome);
      }),
    );
  }
  return {
    answer: 'answered',
    items: answersFor(items, answers),
    allowed: items.flatMap(({ name }, index) =>
      answers[index] === 'decided' && outcome === 'approved_once' ? [`approve ${name}`] : [],
    ),
  };
};

const listed = (world: World, proposals: readonly { readonly actionId: string }[]): Told => {
  const items = withRole(world, 'waiting');
  return {
    answer: 'listed',
    items: answersFor(
      items,
      items.map(({ actionId }) =>
        JSON.stringify(proposals.find((proposal) => proposal.actionId === actionId) ?? 'left out'),
      ),
    ),
  };
};

const undelivered = ({ db, prepared }: World, damage: Damage | null) =>
  db.resource.alter((database) => {
    for (const { name, actionId } of prepared.items) {
      if (damage?.table.startsWith('stendar_authority_messaging_') && name.startsWith('damaged')) {
        continue;
      }
      for (const table of ['deliveries', 'references']) {
        database
          .prepare(`DELETE FROM stendar_authority_messaging_${table} WHERE action_id = ?`)
          .run(actionId);
      }
    }
  });

const deliverAll = async (world: World): Promise<Told> => {
  const { deliveries } = world.programs;
  const answers: Record<string, string> = {};
  let number = 500;
  for (const work of await run(deliveries.deliveryWork())) {
    const { actionId } = work.subject;
    if (work.kind !== 'send') {
      answers[actionId] = work.kind;
      continue;
    }
    number += 1;
    answers[actionId] = await attempt(async () => {
      await sendMessage(world, work, number);
      return `${work.offer.kind} button sent`;
    });
  }
  const items = withRole(world, 'waiting');
  return {
    answer: 'delivered',
    items: answersFor(
      items,
      items.map(({ actionId }) => answers[actionId] ?? 'left out'),
    ),
  };
};

const workerPass = async ({ programs, prepared, venue }: World): Promise<Told> => {
  const { fence } = prepared;
  await run(
    programs.worker.runActionWorkerPass({
      ...fence,
      instanceId: workerInstance,
      activatedAt: iso(financialStart + 1),
    }),
  );
  return {
    answer: 'passed',
    items: Object.fromEntries(
      prepared.items.flatMap(({ name, actionId }) => [
        ...(venue.submitted.includes(actionId) ? [[name, 'started'] as const] : []),
        ...(venue.cancelled.includes(actionId) ? [[name, 'asked to cancel'] as const] : []),
      ]),
    ),
    allowed: venue.submitted.map(
      (id) => `start ${prepared.items.find(({ actionId }) => actionId === id)?.name ?? id}`,
    ),
  };
};

const thenStart =
  (approve: Step['take']): Step['take'] =>
  async (world) => {
    await approve(world);
    return workerPass(world);
  };

const laterBy =
  (milliseconds: number, step: Step['take']): Step['take'] =>
  async (world) => {
    world.db.readings.wallClockMilliseconds += milliseconds;
    world.db.readings.monotonicMilliseconds += milliseconds;
    return step(world);
  };

const stopAs = (world: World, by: 'user' | 'agent') =>
  run(
    world.programs.stop.emergencyStop(
      by === 'user'
        ? stopInput(human, globalScope, 'next-stop')
        : stopInput(world.prepared.agent, selfScope('agent-1'), 'next-stop'),
    ),
  );

const isUnfinished = ({ db, prepared }: World): boolean =>
  Object.values(db.resource.alter((database) => statesOf(database, prepared))).some((state) =>
    /^(?:awaiting_approval|scheduled) /u.test(state),
  );

const stopThatHolds =
  (by: 'user' | 'agent') =>
  async (world: World): Promise<Told> => {
    const { kind } = await stopAs(world, by);
    return { answer: kind, allowed: kind === 'stopped' ? ['stop'] : [] };
  };

const goesOnAfterStop: Step['goesOnAfter'] = async (world, { answer }) => {
  if (!answer.endsWith('stopped') || !isUnfinished(world)) return [];
  const goingOn: string[] = [];
  for (const step of [approveBoth, workerPass]) {
    const { allowed = [] } = await step(world).catch((): Told => ({ answer: 'failed' }));
    goingOn.push(...allowed);
  }
  return goingOn;
};

const limitChange =
  (cap: string) =>
  async (world: World): Promise<Told> => {
    const answer = await changeTelegramSettings(world, cap);
    return { answer, allowed: answer === 'changed' ? [`a limit of ${cap}`] : [] };
  };

const restartThenStop = async (world: World): Promise<Told> => {
  const { restart } = world.programs;
  const { executionGeneration } = world.prepared.fence;
  const classified = await attempt(async () => {
    await run(restart.classifyAtStartup({ executionGeneration: executionGeneration + 1 }));
    return 'classified';
  });
  const stopped = await attempt(async () => (await stopAs(world, 'user')).kind);
  return { answer: `${classified}, then ${stopped}` };
};

const STEPS = {
  'approve two in Telegram': { about: 'waiting', take: approveBoth },
  'approve two in Telegram, then start': { about: 'waiting', take: thenStart(approveBoth) },
  'approve one and reject the other in Telegram': {
    about: 'waiting',
    take: tapBoth({ damaged: 'approve', healthy: 'reject' }),
  },
  'approve at the terminal': {
    about: 'waiting',
    signsIn: true,
    take: decideBoth('approved_once'),
  },
  'approve at the terminal, then start': {
    about: 'waiting',
    signsIn: true,
    take: thenStart(decideBoth('approved_once')),
  },
  'reject at the terminal': { about: 'waiting', signsIn: true, take: decideBoth('rejected') },
  'list on the phone': {
    about: 'waiting',
    take: async (world) => {
      const { prepared, programs } = world;
      const page = await run(programs.phones.listWaitingProposals({ channelId: prepared.phoneId }));
      return page.kind === 'read' ? listed(world, page.value.proposals) : { answer: page.kind };
    },
  },
  'list at the terminal': {
    about: 'waiting',
    take: async (world) => {
      const page = await run(
        world.programs.terminalList.list({ humanId: enrolledHuman, cursor: null, limit: 50 }),
      );
      return page.kind === 'listed' ? listed(world, page.proposals) : { answer: page.kind };
    },
  },
  'deliver to Telegram': { about: 'waiting', before: undelivered, take: deliverAll },
  'lower the Telegram limit': { about: 'waiting', signsIn: true, take: limitChange('30') },
  'raise the Telegram limit without approval': {
    about: 'waiting',
    signsIn: true,
    take: limitChange('2000'),
  },
  'stop everything': {
    take: stopThatHolds('user'),
    asksTheAudit: true,
    goesOnAfter: goesOnAfterStop,
  },
  'stop an agent by itself': {
    take: stopThatHolds('agent'),
    asksTheAudit: true,
    goesOnAfter: goesOnAfterStop,
  },
  'clean up after a stop': {
    take: async ({ programs }) => {
      await run(programs.stop.endStoppedWork);
      return { answer: 'cleaned up' };
    },
  },
  'start scheduled work': { take: workerPass },
  'expire old work': {
    take: laterBy(1_000_000, async ({ programs }) => ({
      answer: (await run(programs.expiry.expireOnce())).kind,
    })),
  },
  'look up unfinished work': {
    take: async ({ programs, prepared }) => {
      await run(programs.reconciliation.reconcileOnce(prepared.fence));
      return { answer: 'looked up' };
    },
  },
  'restart, then stop everything': {
    take: restartThenStop,
    asksTheAudit: true,
    goesOnAfter: goesOnAfterStop,
  },
} as const satisfies Readonly<Record<string, Step>>;

export type StepName = keyof typeof STEPS;

interface Observation {
  readonly answer: string;
  readonly items: Readonly<Record<string, string>>;
  readonly allowed: readonly string[];
  readonly goesOn: readonly string[];
  readonly changed: Readonly<Record<string, string>>;
  readonly audit: string;
}

const BUTTONS: ReadonlySet<string> = new Set([
  'stendar_authority_messaging_deliveries',
  'stendar_authority_messaging_references',
]);

const CHANGED_BY_EVERY_POLL = 'stendar_authority_messaging_poll_positions';

type Contents = ReadonlyMap<string, readonly string[]>;

const contentsOf = (database: SqliteDatabase, tables: readonly string[]): Contents =>
  new Map(
    tables.map((table) => [
      table,
      rowsOf(database, `SELECT * FROM ${table}`).map((row) => `${table} ${JSON.stringify(row)}`),
    ]),
  );

const statesOf = (database: SqliteDatabase, { items }: PreparedWorld) =>
  Object.fromEntries(
    items.map(({ name, rowid }) => {
      const [row] = rowsOf(
        database,
        'SELECT state, terminal_cause FROM stendar_actions_records WHERE rowid = ?',
        rowid,
      );
      return [name, `${String(row?.['state'])} ${String(row?.['terminal_cause'])}`];
    }),
  );

const changedTables = (
  { items }: PreparedWorld,
  before: Contents,
  after: Contents,
): Observation['changed'] => {
  const changed = new Map<string, Set<string>>();
  for (const [table, rows] of after) {
    if (table === CHANGED_BY_EVERY_POLL) continue;
    const known = before.get(table) ?? [];
    const differing = [
      ...known.filter((row) => !rows.includes(row)),
      ...rows.filter((row) => !known.includes(row)),
    ];
    for (const row of differing) {
      const owners = itemsOf(row, items);
      for (const owner of owners.length === 0 ? ['shared'] : owners) {
        changed.set(owner, (changed.get(owner) ?? new Set()).add(table));
      }
    }
  }
  return Object.fromEntries(
    ['shared', ...items.map(({ name }) => name)].map((owner) => [
      owner,
      [...(changed.get(owner) ?? [])].join(' '),
    ]),
  );
};

const partOf = (database: SqliteDatabase, contents: Contents, isPart: (table: string) => boolean) =>
  contentsOf(database, [...contents.keys()].filter(isPart));

const auditOf = async ({ db: { resource, access } }: World): Promise<string> => {
  const verified = await run(makeAuditPersistence({ resource, access }).verify());
  if (verified.ok) return 'verified';
  if (verified.firstBreak !== null) return `broken by a ${verified.firstBreak.kind}`;
  return verified.recoveries
    .map(({ missingRecords }) => `recovered, ${missingRecords} missing`)
    .join(' and ');
};

const tablesWritten = ({ db: { resource }, prepared }: World): ReadonlySet<string> => {
  const written = new Set(resource.tablesInWrites);
  for (const table of written) {
    for (const trigger of prepared.triggers) {
      if (trigger.includes(table)) for (const name of namesIn(trigger)) written.add(name);
    }
  }
  return written;
};

const observe = (
  prepared: PreparedWorld,
  step: Step,
  { damage, contents }: { readonly damage: Damage | null; readonly contents: Contents },
): Promise<Observation> =>
  openWorld(
    { prepared, signsIn: step.signsIn === true },
    (world) => {
      step.before?.(world, damage);
      if (damage !== null) {
        world.db.resource.alter((database) => damageValue(database, damage));
      }
    },
    async (world) => {
      const look = <A>(read: (database: SqliteDatabase) => A) => world.db.resource.alter(read);
      const before = look((database) =>
        partOf(
          database,
          contents,
          (table) => table === damage?.table || (step.before !== undefined && BUTTONS.has(table)),
        ),
      );
      const told = await step
        .take(world)
        .catch((cause: unknown): Told => ({ answer: failureOf(cause) }));
      const states = look((database) => statesOf(database, prepared));
      const isWritten = tablesWritten(world);
      const after = look((database) =>
        partOf(database, contents, (table) => before.has(table) || isWritten.has(table)),
      );
      const goesOn = (await step.goesOnAfter?.(world, told)) ?? [];
      return {
        answer: told.answer,
        items: Object.fromEntries(
          prepared.items.map(({ name }) => [
            name,
            `${told.items?.[name] ?? told.answer}; ${states[name] ?? 'gone'}`,
          ]),
        ),
        allowed: told.allowed ?? [],
        goesOn,
        changed: changedTables(prepared, new Map([...contents, ...before]), after),
        audit: step.asksTheAudit === true ? await auditOf(world) : 'not asked',
      };
    },
  );

export interface Trials {
  readonly undamaged: Observation;
  readonly damaged: readonly { readonly damage: Damage; readonly seen: Observation }[];
}

const ONE_OF_EACH_KIND: ReadonlySet<DamagedValue> = new Set([
  'garbage',
  'the number 2',
  'bytes',
  'nothing',
]);

const isAbout = (
  { about }: Step,
  all: readonly Damage[],
  { table, item }: Pick<Damage, 'table' | 'item'>,
): boolean =>
  about === undefined ||
  item === null ||
  item === `damaged.${about}` ||
  !all.some((damage) => damage.table === table && damage.item === `damaged.${about}`);

export const tryEveryDamage = async (
  name: StepName,
  {
    refusals = [],
    comparesContents = true,
    isTried = () => true,
  }: {
    readonly refusals?: readonly Refusal[];
    readonly comparesContents?: boolean;
    readonly isTried?: (table: string) => boolean;
  } = {},
): Promise<Trials> => {
  const step: Step = STEPS[name];
  const prepared = await prepareWorld(refusals);
  const read = await tablesReadBy(prepared, step.take);
  const contents = await openWorld(
    { prepared, signsIn: step.signsIn === true },
    () => undefined,
    ({ db: { resource } }) =>
      Promise.resolve(
        resource.alter((database) =>
          contentsOf(database, comparesContents ? tablesOf(database) : []),
        ),
      ),
  );
  const all = await everyDamage(prepared);
  const damages = all.filter(
    ({ table, item, value, keepsTheTableRules }) =>
      read.has(table) &&
      isTried(table) &&
      isAbout(step, all, { table, item }) &&
      (keepsTheTableRules || ONE_OF_EACH_KIND.has(value)),
  );
  const damaged: { readonly damage: Damage; readonly seen: Observation }[] = [];
  for (const damage of damages) {
    damaged.push({ damage, seen: await observe(prepared, step, { damage, contents }) });
  }
  const undamaged = await observe(prepared, step, { damage: null, contents });
  return { undamaged, damaged };
};

const sorted = (names: readonly string[]): readonly string[] => [...new Set(names)].toSorted();

const placeOf = ({ table, column }: Damage): string => `${table}.${column}`;

export const permittedByDamage = ({ undamaged, damaged }: Trials) =>
  sorted(
    damaged.flatMap(({ damage, seen }) =>
      seen.allowed.some((effect) => !undamaged.allowed.includes(effect))
        ? [`${placeOf(damage)} = ${damage.value}`]
        : [],
    ),
  );

export const stopsPrevented = ({ undamaged, damaged }: Trials) =>
  sorted(
    damaged.flatMap(({ damage, seen }) =>
      seen.answer.endsWith(undamaged.answer.split(', then ').at(-1) ?? '') ? [] : [placeOf(damage)],
    ),
  );

export const auditSaysOf = ({ damaged }: Trials) =>
  Object.fromEntries(
    [
      ...Map.groupBy(
        damaged.filter(({ damage }) => damage.table.startsWith('stendar_audit_')),
        ({ damage }) => (damage.table === LOSES_ITS_ROW ? placeOf(damage) : damage.table),
      ),
    ].map(([place, trials]) => [place, sorted(trials.map(({ seen }) => seen.audit))]),
  );

export const auditSaysNothingOf = ({ damaged }: Trials) =>
  damaged.flatMap(({ damage, seen }) =>
    (seen.audit === 'verified') === damage.table.startsWith('stendar_audit_')
      ? [`${placeOf(damage)} = ${damage.value}: ${seen.audit}`]
      : [],
  );

export const goesOnAfterAStop = ({ damaged }: Trials) =>
  damaged.flatMap(({ damage, seen }) =>
    seen.goesOn.map((effect) => `${placeOf(damage)} = ${damage.value}: ${effect}`),
  );

export const reachesOtherItems = ({ undamaged, damaged }: Trials) => {
  const reaching = damaged.filter(({ seen }) =>
    Object.entries(seen.items).some(
      ([name, outcome]) => name.startsWith('healthy') && outcome !== undamaged.items[name],
    ),
  );
  const tables = (isShared: boolean) =>
    sorted(
      reaching.flatMap(({ damage }) => ((damage.item === null) === isShared ? [damage.table] : [])),
    );
  return { fromSharedRecords: tables(true), fromAnotherItem: tables(false) };
};

const DECIDES_NOTHING = /^(?:failed|unreadable|clock_uncertain|begin: )(?!.*then stopped)/u;

const isHalfDone = (outcome: string, changed: string, whole: string): boolean => {
  const tables = changed.split(' ').filter((table) => table !== '' && !BUTTONS.has(table));
  if (tables.length === 0) return false;
  return (
    DECIDES_NOTHING.test(outcome) ||
    (changed !== whole && !tables.includes('stendar_audit_records'))
  );
};

export const halfDone = ({ undamaged, damaged }: Trials) =>
  damaged.flatMap(({ damage, seen }) =>
    Object.entries({ ...seen.items, shared: seen.answer }).flatMap(([name, outcome]) => {
      const changed = seen.changed[name] ?? '';
      const isPartial =
        name === 'shared'
          ? DECIDES_NOTHING.test(outcome) && changed !== ''
          : isHalfDone(outcome, changed, undamaged.changed[name] ?? '');
      return isPartial
        ? [`${placeOf(damage)} = ${damage.value}: ${name} ${outcome} changed ${changed}`]
        : [];
    }),
  );

const columnsOfTables = `SELECT owner.name || '.' || part.name AS place FROM sqlite_schema AS owner, pragma_table_info(owner.name) AS part WHERE owner.type = 'table' AND owner.name NOT LIKE 'sqlite_%'`;

export const placesOf = (database: SqliteDatabase): readonly string[] =>
  rowsOf(database, columnsOfTables).map(({ place }) => String(place));

export const placesInTheWorld = async (): Promise<readonly string[]> =>
  withFinancialDatabase(
    ({ resource }) => Promise.resolve(resource.alter(placesOf)),
    (await prepareWorld([])).snapshot,
  );

export const tablesWithoutRows = async (): Promise<readonly string[]> =>
  withFinancialDatabase(
    ({ resource }) =>
      Promise.resolve(
        resource.alter((database) =>
          tablesOf(database).filter(
            (table) => rowsOf(database, `SELECT 1 FROM ${table} LIMIT 1`).length === 0,
          ),
        ),
      ),
    (await prepareWorld([])).snapshot,
  );
