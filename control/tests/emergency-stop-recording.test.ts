import { Effect, Exit } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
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
          reads: [...own, 'stendar_authority_emergency_restrictions_resume', ...permissionTables],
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
      'awaiting_approval',
    ],
    [
      'its plan cannot be read',
      (id: string) =>
        `UPDATE stendar_actions_plans SET preview_json = 'unreadable' WHERE id = (SELECT plan_id FROM stendar_actions_records WHERE id = '${id}')`,
      'cancelled',
    ],
  ])(
    'stands, and the other work is cancelled, when of one action %s',
    async (_name, damage, state) => {
      await withWaitingWork(3, async (harness, [first, damaged, last]) => {
        if (first === undefined || damaged === undefined || last === undefined) {
          throw new Error('expected three actions');
        }
        await harness.execute('PRAGMA ignore_check_constraints = ON');
        await harness.execute(damage(damaged.record.id));

        expect(await stop(harness, stopInput(human, globalScope, 'stop-key-1'))).toMatchObject({
          kind: 'stopped',
        });
        expect(await activeScopes(harness)).toStrictEqual(['global']);
        expect(await statesOf(harness)).toStrictEqual(
          new Map([
            [first.record.id, 'cancelled'],
            [damaged.record.id, state],
            [last.record.id, 'cancelled'],
          ]),
        );
      });
    },
  );

  it.each(routes)(
    'leaves a whole stop or none when it is interrupted at any step, and $name again afterwards',
    async ({ send, scopeKey }) => {
      const interruptAt = async (step: number): Promise<number> => {
        let steps = 0;
        await withWaitingWork(2, async (harness) => {
          const stops = makeEmergencyStop(dependencies(harness));
          const { exit, taken } = await Effect.runPromise(
            runInterrupted(send(stops, 'stop-key-1'), step),
          );
          steps = taken;
          const recorded = await activeScopes(harness);
          expect([[], [scopeKey]], `step ${String(step)}`).toContainEqual(recorded);
          expect(await countOf(harness, 'authority.emergency.stopped')).toBe(recorded.length);
          if (Exit.isSuccess(exit)) expect(recorded).toStrictEqual([scopeKey]);
          const cancelled = [...(await statesOf(harness)).values()].filter(
            (state) => state === 'cancelled',
          );
          expect(await countOf(harness, 'action.execution.ended')).toBe(cancelled.length);
          if (recorded.length === 0) {
            expect([...(await statesOf(harness)).values()]).toStrictEqual([
              'awaiting_approval',
              'awaiting_approval',
            ]);
          }
          expect(await Effect.runPromise(send(stops, 'stop-key-2'))).toMatchObject({
            kind: 'stopped',
          });
          expect(await activeScopes(harness)).toStrictEqual([scopeKey]);
          expect([...(await statesOf(harness)).values()]).toStrictEqual(['cancelled', 'cancelled']);
        });
        return steps;
      };
      const steps = await interruptAt(0);
      expect(steps).toBeGreaterThan(1);
      for (let step = 1; step <= steps; step += 1) await interruptAt(step);
    },
    120_000,
  );

  it('says that its list is complete when it covers nothing, however much other work waits', async () => {
    await withWaitingWork(101, async (harness) => {
      await seedAgentInWorkspace(harness, 'agent-2', 'default');

      expect(
        await stop(harness, stopInput(otherAgent, selfScope('agent-2'), 'stop-key-1')),
      ).toMatchObject({ kind: 'stopped', cancelledActionIds: [], coversUnlistedActions: false });
    });
  });
});
