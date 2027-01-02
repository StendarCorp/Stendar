import { Cause, Effect, Exit, Result } from 'effect';
import { afterEach, assert, describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ActionRow } from '@stendar/control/actions/assembly';
import { listActiveRestrictions } from '@stendar/control/authority/emergency/assembly';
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
import {
  makeEmergencyStop,
  type EmergencyStop,
} from '@stendar/control/coordination/emergency-stop';
import { nothingIsStored, StorageTransactionError } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  agent,
  dependencies,
  globalScope,
  grantHumanStop,
  human,
  iso,
  otherAgent,
  pendingAction,
  selfScope,
  stop,
  stopInput,
} from './support/emergency-stop-fixtures.js';
import { runInterrupted } from './support/transaction-promises-contract.js';

const evidenceSchema = z.looseObject({
  actionId: z.string().optional(),
  restrictionId: z.string(),
});

const channelId = MessagingChannelIdSchema.parse(`mch_${'d'.repeat(32)}`);

const pairPhone = (harness: FinancialHarness): Promise<void> =>
  harness.write((context) => {
    for (const { createStatement } of MESSAGING_PERSISTENCE_DEFINITIONS) {
      harness.access.execute(context, createStatement);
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

type Send = (stops: EmergencyStop, key: string) => ReturnType<EmergencyStop['emergencyStop']>;

const routes: readonly {
  readonly name: string;
  readonly scopeKey: string;
  readonly permissionTables: readonly string[];
  readonly send: Send;
}[] = [
  {
    name: 'a human stops everything',
    scopeKey: 'global',
    permissionTables: ['stendar_authority_emergency_grants'],
    send: (stops, key) => stops.emergencyStop(stopInput(human, globalScope, key)),
  },
  {
    name: 'an agent stops itself',
    scopeKey: 'self:agent:agent-1',
    permissionTables: [
      'stendar_identity_non_human_principals',
      'stendar_authority_self_stop_settings',
    ],
    send: (stops, key) => stops.emergencyStop(stopInput(agent, selfScope('agent-1'), key)),
  },
  {
    name: 'a phone stops everything',
    scopeKey: 'global',
    permissionTables: ['stendar_authority_messaging_channels'],
    send: (stops, key) =>
      stops.emergencyStopFromPairedPhone({
        humanId: enrolledHuman,
        messagingChannelId: channelId,
        phoneName: 'Phone',
        idempotencyKey: key,
        callerRequestId: `caller-${key}`,
      }),
  },
];

const withWaitingWork = (
  count: number,
  run: (harness: FinancialHarness, waiting: readonly ActionRow[]) => Promise<void>,
) =>
  withFinancialDatabase(async (harness) => {
    await grantHumanStop(harness, globalScope);
    await seedAgentInWorkspace(harness, 'agent-1', 'default');
    await pairPhone(harness);
    const waiting: ActionRow[] = [];
    for (let index = 0; index < count; index += 1) waiting.push(await pendingAction(harness));
    await run(harness, waiting);
  });

const activeScopes = async (harness: FinancialHarness) =>
  (
    await harness.write((context) => listActiveRestrictions(context, { access: harness.access }))
  ).map(({ scopeKey }) => scopeKey);

const statesOf = async (harness: FinancialHarness) =>
  new Map(
    (await harness.query('SELECT id, state FROM stendar_actions_records')).map(({ id, state }) => [
      id,
      state,
    ]),
  );

const countOf = async (harness: FinancialHarness, eventType: string) =>
  (await harness.query('SELECT id FROM stendar_audit_records WHERE event_type = ?', [eventType]))
    .length;

const evidenceOf = async (harness: FinancialHarness, eventType: string) =>
  (
    await harness.query(
      'SELECT evidence_json FROM stendar_audit_records WHERE event_type = ? ORDER BY ordinal',
      [eventType],
    )
  ).map(({ evidence_json: json }) => evidenceSchema.parse(JSON.parse(String(json))));

const recordedStops = async (harness: FinancialHarness) =>
  (
    await harness.query(
      "SELECT id, scope_key FROM stendar_authority_emergency_restrictions WHERE event = 'stop' ORDER BY sequence",
    )
  ).map(({ id, scope_key: scopeKey }) => ({ id, scopeKey }));

const auditedStops = async (harness: FinancialHarness) =>
  (await evidenceOf(harness, 'authority.emergency.stopped')).map(
    ({ restrictionId }) => restrictionId,
  );

const endingsIn = async (harness: FinancialHarness) =>
  (await evidenceOf(harness, 'action.execution.ended'))
    .map(({ actionId, restrictionId }) => ({ actionId, restrictionId }))
    .toSorted((left, right) => (String(left.actionId) < String(right.actionId) ? -1 : 1));

const cancelledIn = async (harness: FinancialHarness) =>
  [...(await statesOf(harness))]
    .filter(([, state]) => state === 'cancelled')
    .map(([id]) => id)
    .toSorted();

const usingOnly = (
  access: FinancialHarness['access'],
  allowed: { readonly reads: readonly string[]; readonly writes: readonly string[] },
): FinancialHarness['access'] => {
  const refuseOthers = (sql: string, tables: readonly string[]) => {
    for (const [name] of sql.matchAll(/stendar_\w+/gu)) {
      if (!tables.includes(name)) throw new Error(`${name} cannot be used`);
    }
  };
  return {
    queryRows: (context, sql, parameters) => {
      refuseOthers(sql, allowed.reads);
      return access.queryRows(context, sql, parameters);
    },
    execute: (context, sql, parameters) => {
      refuseOthers(sql, allowed.writes);
      access.execute(context, sql, parameters);
    },
  };
};

const failingRecord = (ending: 'ABORT' | 'ROLLBACK') =>
  `CREATE TRIGGER failing_record BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(${ending}, 'injected storage fault'); END`;

afterEach(removeFinancialDatabases);

describe('recording an emergency stop', () => {
  it.each(routes)(
    'needs only the stops, the audit log and the permission when $name',
    async ({ send, scopeKey, permissionTables }) => {
      await withWaitingWork(2, async (harness) => {
        const own = [
          'stendar_authority_emergency_restrictions',
          'stendar_audit_records',
          'stendar_audit_chain_state',
        ];
        const access = usingOnly(harness.access, {
          reads: [...own, ...permissionTables],
          writes: own,
        });

        const stopped = await Effect.runPromise(
          send(makeEmergencyStop({ ...dependencies(harness), access }), 'stop-key-1'),
        );

        expect(stopped).toMatchObject({ kind: 'stopped', replayed: false });
        expect(await activeScopes(harness)).toStrictEqual([scopeKey]);
        expect(await countOf(harness, 'authority.emergency.stopped')).toBe(1);
      });
    },
  );

  it.each([
    [
      'a change to it is refused',
      (id: string) =>
        `CREATE TRIGGER refuse_change BEFORE UPDATE ON stendar_actions_records WHEN NEW.id = '${id}' BEGIN SELECT RAISE(ABORT, 'refused'); END`,
    ],
    [
      'its plan cannot be read',
      (id: string) =>
        `UPDATE stendar_actions_plans SET preview_json = 'unreadable' WHERE id = (SELECT plan_id FROM stendar_actions_records WHERE id = '${id}')`,
    ],
    [
      'the connector cannot be read',
      (id: string) =>
        `UPDATE stendar_actions_plans SET effect_facts_json = 'unreadable' WHERE id = (SELECT plan_id FROM stendar_actions_records WHERE id = '${id}')`,
    ],
  ])('stands, and the other work is cancelled, when of one action %s', async (_name, damage) => {
    await withWaitingWork(3, async (harness, [first, damaged, last]) => {
      if (first === undefined || damaged === undefined || last === undefined) {
        throw new Error('expected three actions');
      }
      await harness.execute('PRAGMA ignore_check_constraints = ON');
      await harness.execute(damage(damaged.record.id));

      const [answer] = await Promise.allSettled([
        stop(harness, stopInput(human, globalScope, 'stop-key-1')),
      ]);

      const recorded = await recordedStops(harness);
      expect(recorded.map((entry) => entry.scopeKey)).toStrictEqual(['global']);
      expect(await auditedStops(harness)).toStrictEqual(recorded.map(({ id }) => id));
      expect(await statesOf(harness)).toStrictEqual(
        new Map([
          [first.record.id, 'cancelled'],
          [damaged.record.id, 'awaiting_approval'],
          [last.record.id, 'cancelled'],
        ]),
      );
      expect(answer).toMatchObject({
        status: 'fulfilled',
        value: {
          kind: 'stopped',
          cancelledActionIds: [last.record.id, first.record.id],
          coversUnlistedActions: true,
        },
      });
    });
  });

  it.each(routes)(
    'answers that nothing is recorded and changes nothing when $name and the write fails',
    async ({ send, scopeKey }) => {
      await withWaitingWork(2, async (harness, waiting) => {
        await harness.execute(failingRecord('ABORT'));
        const stops = makeEmergencyStop(dependencies(harness));

        expect(await Effect.runPromise(send(stops, 'stop-key-1'))).toStrictEqual({
          kind: 'nothing_recorded',
          scopeKey,
        });
        expect(await recordedStops(harness)).toStrictEqual([]);
        expect(await auditedStops(harness)).toStrictEqual([]);
        expect([...(await statesOf(harness)).values()]).toStrictEqual(
          waiting.map(({ record }) => record.state),
        );

        await harness.execute('DROP TRIGGER failing_record');
        expect(await Effect.runPromise(send(stops, 'stop-key-1'))).toMatchObject({
          kind: 'stopped',
          replayed: false,
        });
        expect(await activeScopes(harness)).toStrictEqual([scopeKey]);
      });
    },
  );

  it.each([
    { name: 'the same scope', scope: selfScope('agent-1'), active: 'self:agent:agent-1' },
    { name: 'a wider scope', scope: globalScope, active: 'global' },
  ])(
    'leaves an earlier stop at $name in force when a later stop is not recorded',
    async ({ scope, active }) => {
      await withWaitingWork(0, async (harness) => {
        await stop(harness, stopInput(human, scope, 'earlier-stop'));
        const earlier = await recordedStops(harness);
        await harness.execute(failingRecord('ABORT'));

        expect(
          await stop(harness, stopInput(agent, selfScope('agent-1'), 'later-stop')),
        ).toStrictEqual({ kind: 'nothing_recorded', scopeKey: 'self:agent:agent-1' });
        expect(await recordedStops(harness)).toStrictEqual(earlier);
        expect(await activeScopes(harness)).toStrictEqual([active]);
      });
    },
  );

  it.each(routes)(
    'does not claim that nothing is recorded when $name and the database ended the write itself',
    async ({ send }) => {
      await withWaitingWork(1, async (harness) => {
        await harness.execute(failingRecord('ROLLBACK'));

        const answer = await Effect.runPromise(
          Effect.result(send(makeEmergencyStop(dependencies(harness)), 'stop-key-1')),
        );

        assert(Result.isFailure(answer));
        expect(answer.failure).toBeInstanceOf(StorageTransactionError);
        expect(nothingIsStored(answer.failure)).toBe(false);
      });
    },
  );

  it('names no action and calls its list incomplete when the waiting work cannot be listed, and the next stop names all of it', async () => {
    await withWaitingWork(2, async (harness, waiting) => {
      const { access } = harness;
      let refused = 0;
      const unlisted = makeEmergencyStop({
        ...dependencies(harness),
        access: {
          ...access,
          queryRows: (context, sql, parameters) => {
            if (sql.includes('AS place, id FROM stendar_actions_records')) {
              refused += 1;
              throw new Error('refused');
            }
            return access.queryRows(context, sql, parameters);
          },
        },
      });

      expect(
        await Effect.runPromise(
          unlisted.emergencyStop(stopInput(human, globalScope, 'stop-key-1')),
        ),
      ).toMatchObject({ kind: 'stopped', cancelledActionIds: [], coversUnlistedActions: true });
      expect(refused).toBe(1);
      expect(await activeScopes(harness)).toStrictEqual(['global']);
      expect(new Set((await statesOf(harness)).values())).toStrictEqual(
        new Set(['awaiting_approval']),
      );

      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-2'))).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: waiting.map(({ record }) => record.id).toReversed(),
        coversUnlistedActions: false,
      });
    });
  });

  it.each(routes)(
    'leaves a whole stop or none when it is interrupted at any step, and $name again afterwards',
    async ({ send, scopeKey }) => {
      const interruptAt = async (step: number) => {
        let result = { taken: 0, wasInterrupted: false };
        await withWaitingWork(2, async (harness, waiting) => {
          const ids = waiting.map(({ record }) => record.id).toSorted();
          const stops = makeEmergencyStop(dependencies(harness));
          const { exit, taken } = await Effect.runPromise(
            runInterrupted(send(stops, 'stop-key-1'), step),
          );
          result = { taken, wasInterrupted: Exit.isFailure(exit) };
          if (Exit.isFailure(exit)) {
            expect(Cause.hasInterruptsOnly(exit.cause), `step ${String(step)}`).toBe(true);
          }
          const recorded = await recordedStops(harness);
          expect(recorded.length, `step ${String(step)}`).toBeLessThanOrEqual(1);
          if (Exit.isSuccess(exit)) expect(recorded).toHaveLength(1);
          expect(recorded.map((entry) => entry.scopeKey)).toStrictEqual(
            recorded.map(() => scopeKey),
          );
          expect(await auditedStops(harness)).toStrictEqual(recorded.map(({ id }) => id));
          const cancelled = await cancelledIn(harness);
          expect(await endingsIn(harness)).toStrictEqual(
            cancelled.map((actionId) => ({ actionId, restrictionId: recorded[0]?.id })),
          );

          expect(await Effect.runPromise(send(stops, 'stop-key-2'))).toMatchObject({
            kind: 'stopped',
            replayed: false,
          });

          const both = await recordedStops(harness);
          expect(both).toHaveLength(recorded.length + 1);
          expect(await auditedStops(harness)).toStrictEqual(both.map(({ id }) => id));
          expect(await activeScopes(harness)).toStrictEqual([scopeKey]);
          expect(await cancelledIn(harness)).toStrictEqual(ids);
          const endings = await endingsIn(harness);
          expect(endings.map(({ actionId }) => actionId)).toStrictEqual(ids);
          for (const { restrictionId } of endings) {
            expect(both.map(({ id }) => id)).toContain(restrictionId);
          }
        });
        return result;
      };
      const whole = await interruptAt(0);
      expect(whole.wasInterrupted).toBe(false);
      expect(whole.taken).toBeGreaterThan(1);
      let interruptions = 0;
      for (let step = 1; step <= whole.taken; step += 1) {
        if ((await interruptAt(step)).wasInterrupted) interruptions += 1;
      }
      expect(interruptions).toBeGreaterThan(0);
    },
    120_000,
  );

  it('names each of exactly 100 waiting actions once and says that its list is complete', async () => {
    await withWaitingWork(100, async (harness, waiting) => {
      const result = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(result).toMatchObject({ kind: 'stopped', coversUnlistedActions: false });
      expect(result).toHaveProperty(
        'cancelledActionIds',
        waiting.map(({ record }) => record.id).toReversed(),
      );
    });
  });

  it('says that its list is complete when it covers nothing and little other work waits', async () => {
    await withWaitingWork(101, async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-2', 'default');

      expect(
        await stop(harness, stopInput(otherAgent, selfScope('agent-2'), 'stop-key-1')),
      ).toMatchObject({ kind: 'stopped', cancelledActionIds: [], coversUnlistedActions: false });
    });
  });

  it('looks at 1,000 waiting actions at most, lets other work run meanwhile and says that more may wait', async () => {
    await withWaitingWork(1_001, async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-2', 'default');
      const { access } = harness;
      let looked = 0;
      const { emergencyStop } = makeEmergencyStop({
        ...dependencies(harness),
        access: {
          ...access,
          queryRows: (context, sql, parameters) => {
            const rows = access.queryRows(context, sql, parameters);
            if (sql.includes('AS place, id FROM stendar_actions_records')) {
              looked += rows.length;
            }
            return rows;
          },
        },
      });
      let turns = 0;
      const otherWork = Effect.forever(
        Effect.andThen(
          Effect.sync(() => {
            turns += 1;
          }),
          Effect.yieldNow,
        ),
      );

      const stopped = await Effect.runPromise(
        Effect.raceFirst(
          emergencyStop(stopInput(otherAgent, selfScope('agent-2'), 'stop-key-1')),
          otherWork,
        ),
      );

      expect(stopped).toMatchObject({
        kind: 'stopped',
        cancelledActionIds: [],
        coversUnlistedActions: true,
      });
      expect(looked).toBe(1_000);
      expect(turns).toBeGreaterThan(1);
    });
  }, 60_000);
});
