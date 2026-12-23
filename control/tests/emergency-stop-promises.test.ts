import { isDeepStrictEqual } from 'node:util';
import { Effect } from 'effect';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { emergencyScopeKey } from '@stendar/control/authority/emergency';
import { canonicalJsonSha256, canonicalJsonStringify } from '@stendar/control/contracts';
import type { EmergencyStopResult } from '@stendar/control/coordination/emergency-stop';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  commitAttempt,
  dependencies,
  human,
  iso,
  propose,
} from './support/emergency-stop-fixtures.js';
import {
  resumeFrom,
  stoppingWith,
  SEEDED_ACTIONS,
  seedStops,
  STOP_ROUTES,
  type SeededStops,
  type StopRoute,
} from './support/emergency-stop-routes.js';
import type { AlterableTestDatabase } from './support/sqlite-test-database.js';

afterEach(removeFinancialDatabases);

const listed = async (harness: FinancialHarness) => {
  const list = await Effect.runPromise(
    makeFinancialAuthorityPrograms(dependencies(harness)).listEmergency(human),
  );
  return {
    stops: Object.fromEntries(list.restrictions.map(({ scopeKey, id }) => [scopeKey, String(id)])),
    unreadable: list.unreadableScopes.map((scope) =>
      scope === 'unreadable' ? null : emergencyScopeKey(scope),
    ),
  };
};

const startsHeldWork = async (harness: FinancialHarness, { claimed }: SeededStops) => {
  await commitAttempt(harness, claimed.action, claimed.claim).catch(() => undefined);
  return (await harness.query('SELECT id FROM stendar_actions_attempts')).length > 0;
};

const proposesIn = async (harness: FinancialHarness, { proposer }: StopRoute) => {
  try {
    const { record } = await propose(harness, proposer.principal, 'later', proposer.bindingId);
    return record.terminalCause ?? 'accepted';
  } catch {
    return 'refused';
  }
};

type Answer = EmergencyStopResult | Awaited<ReturnType<typeof resumeFrom>>;

const told = (answer: Answer): string => {
  if (answer.kind === 'stopped') return answer.replayed ? 'stopped again' : 'stopped';
  return answer.kind === 'needs_new_stop' ? answer.reason : answer.kind;
};

const stopThenResume = async (harness: FinancialHarness, route: StopRoute): Promise<Answer> => {
  await route.send(harness, 'fresh');
  return resumeFrom(harness, route.scope, 'unlock');
};

const otherScopeOf = ({ otherScope }: StopRoute) =>
  otherScope === null ? {} : { scope: otherScope };

const FLOWS: readonly {
  readonly name: string;
  readonly isStopped: boolean;
  readonly call: (harness: FinancialHarness, route: StopRoute) => Promise<Answer>;
  readonly answer: string;
  readonly holds: boolean;
  readonly writes: boolean;
}[] = [
  {
    name: 'a new stop',
    isStopped: false,
    call: (harness, route) => route.send(harness, 'fresh'),
    answer: 'stopped',
    holds: true,
    writes: true,
  },
  {
    name: 'a lifted stop sent again',
    isStopped: false,
    call: (harness, route) => route.send(harness, 'lifted'),
    answer: 'lifted',
    holds: false,
    writes: false,
  },
  {
    name: 'a resume with nothing stopped',
    isStopped: false,
    call: (harness, route) => resumeFrom(harness, route.scope, 'unlock'),
    answer: 'not_stopped',
    holds: false,
    writes: false,
  },
  {
    name: 'another stop',
    isStopped: true,
    call: (harness, route) => route.send(harness, 'fresh'),
    answer: 'stopped',
    holds: true,
    writes: true,
  },
  {
    name: 'the same stop again',
    isStopped: true,
    call: (harness, route) => route.send(harness, 'first'),
    answer: 'stopped again',
    holds: true,
    writes: false,
  },
  {
    name: 'an earlier lifted stop again',
    isStopped: true,
    call: (harness, route) => route.send(harness, 'lifted'),
    answer: 'stopped again',
    holds: true,
    writes: false,
  },
  {
    name: 'the key of the stop for another scope',
    isStopped: true,
    call: (harness, route) => route.send(harness, 'first', otherScopeOf(route)),
    answer: 'rejected',
    holds: true,
    writes: false,
  },
  {
    name: 'a resume',
    isStopped: true,
    call: (harness, route) => resumeFrom(harness, route.scope, 'unlock'),
    answer: 'resumed',
    holds: false,
    writes: true,
  },
  {
    name: 'a new stop and then a resume',
    isStopped: true,
    call: stopThenResume,
    answer: 'resumed',
    holds: false,
    writes: true,
  },
];

const alter = (
  harness: FinancialHarness<AlterableTestDatabase>,
  change: { readonly column: string; readonly value: string | number | Buffer },
) =>
  harness.resource.alter((database) => {
    const triggers = z
      .array(z.object({ name: z.string(), sql: z.string() }))
      .parse(
        database
          .prepare(
            "SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'stendar_authority_emergency_standings'",
          )
          .all(),
      );
    for (const { name } of triggers) database.exec(`DROP TRIGGER ${name}`);
    database.exec('PRAGMA foreign_keys = OFF; PRAGMA ignore_check_constraints = ON');
    const { changes } = database
      .prepare(`UPDATE stendar_authority_emergency_standings SET ${change.column} = ?`)
      .run(change.value);
    for (const { sql } of triggers) database.exec(sql);
    database.exec('PRAGMA foreign_keys = ON; PRAGMA ignore_check_constraints = OFF');
    expect(changes).toBe(1);
  });

const UNREADABLE = ['scope_key', 'stop_id', 'stop_number', 'lifted_by'].flatMap((column) =>
  [Buffer.from([0xff]), '', 'unreadable', -1].map((value) => ({ column, value })),
);

describe.each(STOP_ROUTES.map((route) => [route.name, route] as const))(
  'when %s',
  (_name, route) => {
    const scopeKey = emergencyScopeKey(route.scope);

    it('answers what holds, starts nothing that the stop held, and changes nothing for a request it knows', async () => {
      const seeds = {
        idle: await seedStops(route, { isInterrupted: false }),
        stopped: await seedStops(route, { isInterrupted: true }),
      };
      for (const flow of FLOWS) {
        if (flow.answer === 'rejected' && route.otherScope === null) continue;
        const seeded = flow.isStopped ? seeds.stopped : seeds.idle;
        await withFinancialDatabase(async (harness) => {
          const before = harness.resource.snapshot();
          const answer = await flow.call(harness, route);
          const outcome = {
            answer: told(answer),
            writes: !before.equals(harness.resource.snapshot()),
          };
          const list = await listed(harness);
          const wasHeld = (flow.isStopped || flow.holds) && route.covers.includes('claimed');

          expect({ flow: flow.name, ...outcome }).toStrictEqual({
            flow: flow.name,
            answer: flow.answer,
            writes: flow.writes,
          });
          expect(Object.keys(list.stops)).toStrictEqual(flow.holds ? [scopeKey] : []);
          if (answer.kind === 'stopped') {
            expect(list.stops[scopeKey]).toBe(answer.restriction.id);
          }
          expect(await proposesIn(harness, route)).toBe(flow.holds ? 'emergency_stop' : 'accepted');
          expect({ flow: flow.name, started: await startsHeldWork(harness, seeded) }).toStrictEqual(
            {
              flow: flow.name,
              started: !wasHeld,
            },
          );
        }, seeded.snapshot);
      }
    }, 120_000);

    it.each([
      ['stopped', true],
      ['lifted', false],
    ] as const)(
      'counts a %s scope as stopped while its row cannot be read, until a new stop replaces the row',
      async (_standing, isInterrupted) => {
        const seeded = await seedStops(route, { isInterrupted });
        for (const damage of UNREADABLE) {
          await withFinancialDatabase(async (harness) => {
            alter(harness, damage);
            const list = await listed(harness);

            expect({ damage, list }).toStrictEqual({
              damage,
              list: { stops: {}, unreadable: [damage.column === 'scope_key' ? null : scopeKey] },
            });
            expect(await proposesIn(harness, route)).toBe('refused');
            expect(await startsHeldWork(harness, seeded)).toBe(
              !route.covers.includes('claimed') && damage.column !== 'scope_key',
            );

            const answer = await route.send(harness, 'fresh');
            expect(told(answer)).toBe('stopped');
            expect(told(await resumeFrom(harness, route.scope, 'unlock'))).toBe('resumed');
            expect(await listed(harness)).toStrictEqual({
              stops: {},
              unreadable: damage.column === 'scope_key' ? [null] : [],
            });
          }, seeded.snapshot);
        }
      },
      120_000,
    );
  },
);

const storedRow = z.record(z.string(), z.unknown());

const CHAINED = ['next_ordinal', 'head_hash', 'previous_hash', 'record_hash', 'seq'];

const readTables = (harness: FinancialHarness<AlterableTestDatabase>) =>
  harness.resource.alter(
    (database) =>
      new Map(
        z
          .array(z.string())
          .parse(
            database.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").pluck().all(),
          )
          .map((table) => [
            table,
            new Map(
              z
                .array(storedRow.and(z.object({ row: z.number() })))
                .parse(database.prepare(`SELECT rowid AS row, * FROM ${table}`).all())
                .map(({ row, ...stored }) => [row, stored]),
            ),
          ]),
      ),
  );

type Tables = ReturnType<typeof readTables>;

const changesBetween = (before: Tables, after: Tables) =>
  [...after].flatMap(([table, rows]) => {
    const old = before.get(table) ?? new Map<number, Readonly<Record<string, unknown>>>();
    return [
      ...[...rows].flatMap(([row, stored]) => {
        const earlier = old.get(row);
        const changed = Object.entries(stored).filter(
          ([column, value]) =>
            !CHAINED.includes(column) &&
            (earlier === undefined || !isDeepStrictEqual(earlier[column], value)),
        );
        return changed.length === 0
          ? []
          : [
              {
                table: table.replace('stendar_', ''),
                ...(earlier === undefined ? {} : { of: stored['action_id'] ?? stored['id'] ?? '' }),
                ...Object.fromEntries(changed),
              },
            ];
      }),
      ...[...old.keys()].filter((row) => !rows.has(row)).map((row) => ({ table, gone: row })),
    ];
  });

const storedObject = (text: unknown) =>
  z.record(z.string(), z.unknown()).parse(JSON.parse(z.string().parse(text)));

const byText = (changes: readonly unknown[]) =>
  changes.map((change) => JSON.stringify(change)).toSorted();

it.each(STOP_ROUTES.map((route) => [route.name, route] as const))(
  'stores exactly the stop with what it cancelled, and then exactly the resume, when %s',
  async (_name, route) => {
    const seeded = await seedStops(route, { isInterrupted: false });
    await withFinancialDatabase(async (harness) => {
      const at = iso(financialStart);
      const scopeKey = emergencyScopeKey(route.scope);
      const [actorKind, actorId] = route.by;
      const idle = readTables(harness);
      const stopped = await route.send(harness, 'fresh');
      if (stopped.kind !== 'stopped') throw new Error(`expected a stop ${stopped.kind}`);
      const { id: stopId, authority, idempotency } = stopped.restriction;
      const afterStop = readTables(harness);
      const resumed = await resumeFrom(harness, route.scope, 'unlock');
      if (resumed.kind !== 'resumed') throw new Error(`expected a resume ${resumed.kind}`);
      const afterResume = readTables(harness);
      const ids = route.covers.map((name) => seeded.actionIds[name]);
      const anyText = '(any)';
      const withoutIds = (changes: ReturnType<typeof changesBetween>) =>
        byText(
          changes.map((change) =>
            'evidence_json' in change
              ? { ...change, id: anyText, evidence_json: storedObject(change.evidence_json) }
              : change,
          ),
        );
      const audited = (
        ordinal: number,
        record: { readonly type: string; readonly actor: string; readonly evidence: object },
      ) => ({
        table: 'audit_records',
        id: anyText,
        ordinal,
        kind: 'transactional',
        recorded_at: at,
        scope: 'default',
        event_type: record.type,
        evidence_json: storedObject(
          canonicalJsonStringify({
            ...record.evidence,
            stendarAttribution: { actorId: record.actor, subjectCredentialIds: [] },
          }),
        ),
        actor_id: record.actor,
        subject_credential_ids_json: '[]',
      });
      const recorded = (
        event: 'stop' | 'resume',
        fact: {
          readonly id: string;
          readonly sequence: number;
          readonly lifts: string | null;
          readonly by: readonly [string, string];
          readonly source: string;
          readonly grant: string | null;
          readonly phone: string | null;
          readonly contract: string;
          readonly key: string;
        },
      ) => ({
        table: 'authority_emergency_restrictions',
        sequence: fact.sequence,
        id: fact.id,
        lifts_stop_id: fact.lifts,
        event,
        scope_kind: route.scope.kind,
        scope_key: scopeKey,
        scope_json: canonicalJsonStringify(route.scope),
        actor_kind: fact.by[0],
        actor_id: fact.by[1],
        authority_source: fact.source,
        emergency_grant_id: fact.grant,
        messaging_channel_id: fact.phone,
        principal_kind: fact.by[0],
        principal_id: fact.by[1],
        workspace_id: 'default',
        operation_contract_digest: fact.contract,
        idempotency_key: fact.key,
        intent_digest: canonicalJsonSha256(
          event === 'stop' ? { scopeKey } : { scopeKey, event: 'resume' },
        ),
        caller_request_id: `caller-${fact.key}`,
        recorded_at: at,
      });
      const phoneId = authority.kind === 'paired_phone' ? authority.messagingChannelId : null;
      const nextOrdinal = [...(idle.get('stendar_audit_records') ?? [])].length + 1;
      const endedOrder = [...(afterStop.get('stendar_audit_records')?.values() ?? [])].flatMap(
        (record) => {
          const evidence = z
            .object({ actionId: z.string(), restrictionId: z.string() })
            .safeParse(storedObject(record['evidence_json']));
          return evidence.success ? [evidence.data.actionId] : [];
        },
      );

      expect(authority.kind).toBe(route.authority);
      expect(endedOrder.toSorted()).toStrictEqual(ids.toSorted());
      expect(withoutIds(changesBetween(idle, afterStop))).toStrictEqual(
        byText([
          recorded('stop', {
            id: stopId,
            sequence: 3,
            lifts: null,
            by: [actorKind, actorId],
            source: route.authority,
            grant: authority.kind === 'emergency_grant' ? authority.grantId : null,
            phone: phoneId,
            contract: idempotency.operationContractDigest,
            key: 'fresh',
          }),
          {
            table: 'authority_emergency_standings',
            of: '',
            stop_id: stopId,
            stop_number: 3,
            lifted_by: null,
          },
          audited(nextOrdinal, {
            type: 'authority.emergency.stopped',
            actor: actorId,
            evidence: {
              authoritySource: route.authority,
              restrictionId: stopId,
              scopeKey,
              ...(phoneId === null ? {} : { messagingChannelId: phoneId, phoneName: 'Phone' }),
            },
          }),
          ...endedOrder.map((actionId, index) =>
            audited(nextOrdinal + 1 + index, {
              type: 'action.execution.ended',
              actor: 'kernel',
              evidence: {
                actionId,
                executionPosture: 'verification_fixture',
                restrictionId: stopId,
                state: 'cancelled',
                terminalCause: 'emergency_stop',
              },
            }),
          ),
          ...ids.map((of) => ({
            table: 'actions_records',
            of,
            state: 'cancelled',
            terminal_cause: 'emergency_stop',
            version: 2,
          })),
          ...(route.covers.includes('claimed')
            ? [
                {
                  table: 'actions_claims',
                  of: seeded.actionIds.claimed,
                  status: 'released',
                  released_at: at,
                },
                {
                  table: 'authority_reservations',
                  of: seeded.actionIds.claimed,
                  status: 'released',
                  resolved_at: at,
                },
              ]
            : []),
          ...(route.covers.includes('proposed')
            ? [
                {
                  table: 'authority_proposal_assignments',
                  of: seeded.actionIds.proposed,
                  status: 'invalidated',
                  resolved_at: at,
                },
              ]
            : []),
        ]),
      );
      const { id: resumeId, authority: resumeAuthority } = resumed.restriction;
      expect(withoutIds(changesBetween(afterStop, afterResume))).toStrictEqual(
        byText([
          recorded('resume', {
            id: resumeId,
            sequence: 4,
            lifts: stopId,
            by: ['human', enrolledHuman],
            source: 'emergency_grant',
            grant: resumeAuthority.kind === 'emergency_grant' ? resumeAuthority.grantId : null,
            phone: null,
            contract: resumed.restriction.idempotency.operationContractDigest,
            key: 'unlock',
          }),
          { table: 'authority_emergency_standings', of: '', lifted_by: resumeId },
          audited(nextOrdinal + 1 + ids.length, {
            type: 'authority.emergency.resume',
            actor: enrolledHuman,
            evidence: { restrictionId: resumeId, scopeKey },
          }),
        ]),
      );
    }, seeded.snapshot);
  },
);

describe('the stored standing of a scope', () => {
  it.each([
    ['removes it', 'DELETE FROM stendar_authority_emergency_standings'],
    ['moves it', "UPDATE stendar_authority_emergency_standings SET scope_key = 'workspace:other'"],
    [
      'lifts it by the resume of an earlier stop',
      "UPDATE stendar_authority_emergency_standings SET lifted_by = (SELECT id FROM stendar_authority_emergency_restrictions WHERE event = 'resume')",
    ],
    ['lifts it by a stop', 'UPDATE stendar_authority_emergency_standings SET lifted_by = stop_id'],
    [
      'puts it back to an earlier stop',
      "UPDATE stendar_authority_emergency_standings SET (stop_id, stop_number) = (SELECT id, sequence FROM stendar_authority_emergency_restrictions WHERE event = 'stop' ORDER BY sequence LIMIT 1)",
    ],
    ['changes its number', 'UPDATE stendar_authority_emergency_standings SET stop_number = 99'],
    [
      'replaces it by a lifted one',
      "INSERT OR REPLACE INTO stendar_authority_emergency_standings SELECT scope_key, stop_id, stop_number, (SELECT id FROM stendar_authority_emergency_restrictions WHERE event = 'resume') FROM stendar_authority_emergency_standings",
    ],
    [
      'rewrites a recorded stop',
      "UPDATE stendar_authority_emergency_restrictions SET event = 'resume' WHERE event = 'stop'",
    ],
    ['removes a recorded stop', 'DELETE FROM stendar_authority_emergency_restrictions'],
    [
      'moves the number of an accepted action',
      'UPDATE stendar_authority_emergency_action_numbers SET accepted_after = 99',
    ],
    [
      'removes the number of an accepted action',
      'DELETE FROM stendar_authority_emergency_action_numbers',
    ],
  ])('refuses a write that %s', async (_name, sql) => {
    const [route] = STOP_ROUTES;
    if (route === undefined) throw new Error('expected a route');
    const seeded = await seedStops(route, { isInterrupted: true });
    await withFinancialDatabase(async (harness) => {
      const before = harness.resource.snapshot();
      await expect(harness.execute(sql)).rejects.toThrow();
      expect(before.equals(harness.resource.snapshot())).toBe(true);
    }, seeded.snapshot);
  });
});

it('lets work accepted after a resume go on, also when the records of older stops are gone', async () => {
  const [route] = STOP_ROUTES;
  if (route === undefined) throw new Error('expected a route');
  const seeded = await seedStops(route, { isInterrupted: false });
  await withFinancialDatabase(async (harness) => {
    await route.send(harness, 'fresh');
    await resumeFrom(harness, route.scope, 'unlock');
    harness.resource.alter((database) => {
      database.pragma('foreign_keys = OFF');
      database.exec(
        'DROP TRIGGER stendar_authority_emergency_restrictions_kept_delete; DELETE FROM stendar_authority_emergency_restrictions',
      );
    });
    const { proposer } = route;
    const { record } = await propose(harness, proposer.principal, 'later', proposer.bindingId);
    await Effect.runPromise(stoppingWith(harness).endStoppedWork);
    expect(record.terminalCause).toBeNull();
    expect(
      await harness.query('SELECT terminal_cause FROM stendar_actions_records WHERE id = ?', [
        record.id,
      ]),
    ).toStrictEqual([{ terminal_cause: null }]);
  }, seeded.snapshot);
});

it('covers every seeded action by some route', () => {
  expect(new Set(STOP_ROUTES.flatMap(({ covers }) => covers))).toStrictEqual(
    new Set(SEEDED_ACTIONS),
  );
});
