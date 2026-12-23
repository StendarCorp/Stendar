import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { Effect } from 'effect';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import {
  EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS,
  stopHolding,
} from '@stendar/control/authority/emergency/assembly';
import { MessagingChannelIdSchema } from '@stendar/control/authority/messaging';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import {
  enrolledHuman,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import {
  agent,
  dependencies,
  globalScope,
  human,
  otherAgent,
  propose,
  resumeAnswer,
  selfScope,
  stop,
  stopInput,
  venueA,
  venueB,
} from './support/emergency-stop-fixtures.js';
import { preparePeople } from './support/emergency-stop-routes.js';

afterEach(removeFinancialDatabases);

const connector = (bindingId: string): EmergencyScope => ({ kind: 'connector', bindingId });

const phoneStop = (harness: FinancialHarness, key: string) =>
  Effect.runPromise(
    makeEmergencyStop(dependencies(harness)).emergencyStopFromPairedPhone({
      humanId: enrolledHuman,
      messagingChannelId: MessagingChannelIdSchema.parse(`mch_${'d'.repeat(32)}`),
      phoneName: 'Phone',
      idempotencyKey: key,
      callerRequestId: `caller-${key}`,
    }),
  );

const releasedStatements = z
  .array(z.string())
  .parse(
    JSON.parse(
      readFileSync(new URL('./fixtures/released-emergency-stops.json', import.meta.url), 'utf8'),
    ),
  );

const waitingWork = (): Promise<{
  readonly id: string;
  readonly rows: readonly (readonly [string, Readonly<Record<string, unknown>>])[];
}> =>
  withFinancialDatabase(async (harness) => {
    await preparePeople(harness);
    const { record } = await propose(harness, agent, 'waiting');
    const rows = await Promise.all(
      ['stendar_actions_plans', 'stendar_actions_records'].map(async (table) =>
        (await harness.query(`SELECT * FROM ${table}`)).map((row) => [table, row] as const),
      ),
    );
    return { id: record.id, rows: rows.flat() };
  });

const upgradedDatabase = async (): Promise<{
  readonly snapshot: Buffer;
  readonly waiting: string;
}> => {
  const waiting = await waitingWork();
  const database = new Database(':memory:');
  try {
    database.pragma('foreign_keys = OFF');
    database.exec(releasedStatements.join('\n'));
    for (const [table, row] of waiting.rows) {
      const columns = Object.keys(row);
      database
        .prepare(
          `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
        )
        .run(...Object.values(row));
    }
    for (const { statements } of EMERGENCY_STANDING_PERSISTENCE_DEFINITIONS) {
      for (const statement of statements) database.exec(statement);
    }
    expect(database.pragma('foreign_key_check(stendar_authority_emergency_restrictions)')).toEqual(
      [],
    );
    return { snapshot: database.serialize(), waiting: waiting.id };
  } finally {
    database.close();
  }
};

const byHuman = (key: string, bindingId: string) => (harness: FinancialHarness) =>
  stop(harness, stopInput(human, connector(bindingId), key));

describe('a database that already holds stops', () => {
  it('keeps every recorded stop and resume as it was, in order, and says which scopes are stopped', async () => {
    const released = new Database(':memory:');
    released.pragma('foreign_keys = OFF');
    released.exec(releasedStatements.join('\n'));
    const before = z
      .array(z.record(z.string(), z.unknown()))
      .parse(
        released
          .prepare('SELECT * FROM stendar_authority_emergency_restrictions ORDER BY sequence')
          .all(),
      );
    released.close();
    const { snapshot } = await upgradedDatabase();
    await withFinancialDatabase(async (harness) => {
      const after = await harness.query(
        'SELECT * FROM stendar_authority_emergency_restrictions ORDER BY sequence',
      );
      expect(before).toHaveLength(9);
      expect(after.map(({ lifts_stop_id: _lifts, ...row }) => row)).toEqual(before);
      expect(after.map((row) => row['lifts_stop_id'])).toEqual([
        null,
        before[0]?.['id'],
        null,
        before[2]?.['id'],
        null,
        before[4]?.['id'],
        null,
        null,
        null,
      ]);
      const list = await Effect.runPromise(
        makeFinancialAuthorityPrograms(dependencies(harness)).listEmergency(human),
      );
      expect(list.unreadableScopes).toEqual([]);
      expect(list.restrictions.map(({ id, scopeKey }) => [id, scopeKey])).toEqual(
        before.slice(6).map((row) => [row['id'], row['scope_key']]),
      );
    }, snapshot);
  });

  it.each([
    ['a human', 'stopped', byHuman('human-in-force', venueA)],
    [
      'an agent',
      'stopped',
      (harness: FinancialHarness) =>
        stop(harness, stopInput(agent, selfScope('agent-1'), 'agent-in-force')),
    ],
    ['a human', 'lifted', byHuman('human-lifted', venueB)],
    [
      'an agent',
      'lifted',
      (harness: FinancialHarness) =>
        stop(harness, stopInput(otherAgent, selfScope('agent-2'), 'agent-lifted')),
    ],
    ['a phone', 'stopped', (harness: FinancialHarness) => phoneStop(harness, 'phone-lifted')],
  ] as const)(
    'changes nothing when %s sends a stop from before the upgrade again, and says that it is %s',
    async (_who, standing, sendAgain) => {
      const { snapshot } = await upgradedDatabase();
      await withFinancialDatabase(async (harness) => {
        const before = harness.resource.snapshot();
        const answer = await sendAgain(harness);
        expect(answer).toMatchObject(
          standing === 'stopped'
            ? { kind: 'stopped', replayed: true, cancelledActionIds: null }
            : { kind: 'needs_new_stop', reason: 'lifted' },
        );
        expect(harness.resource.snapshot().equals(before)).toBe(true);
      }, snapshot);
    },
  );

  it('holds an action from before the upgrade while a stop covers it, and lets it go on once each of them is lifted', async () => {
    const { snapshot, waiting } = await upgradedDatabase();
    await withFinancialDatabase(async (harness) => {
      const holding = () =>
        harness.write((context) =>
          stopHolding(context, {
            access: harness.access,
            actionId: waiting,
            workspaceId: 'default',
            bindingId: venueA,
            principalKind: 'agent',
            principalId: 'agent-1',
          }),
        );
      for (const scope of [globalScope, connector(venueA), selfScope('agent-1')]) {
        expect(await holding()).toMatchObject({ isInForce: true });
        expect(await resumeAnswer(harness, scope, `lift-${scope.kind}`)).toMatchObject({
          kind: 'resumed',
        });
      }
      expect(await holding()).toBeNull();
      expect(await stop(harness, stopInput(human, connector(venueB), 'after'))).toMatchObject({
        kind: 'stopped',
        restriction: { sequence: 13 },
      });
    }, snapshot);
  });
});
