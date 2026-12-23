import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3-multiple-ciphers';
import { Effect } from 'effect';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import { AUDIT_EMERGENCY_INDEX_PERSISTENCE_DEFINITIONS } from '@stendar/control/audit/assembly';
import { stopRequestRecordId } from '@stendar/control/authority/emergency/audited-events';
import type { EmergencyScope } from '@stendar/control/authority/emergency';
import { MessagingChannelIdSchema } from '@stendar/control/authority/messaging';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import {
  financialAuditAppender,
  financialAuditRecord,
} from '@stendar/control/coordination/financial-support';
import {
  enrolledHuman,
  financialStart,
  removeFinancialDatabases,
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
  resume,
  selfScope,
  stop,
  stopInput,
  venueA,
  venueB,
} from './support/emergency-stop-fixtures.js';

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

const upgradedDatabase = (): Buffer => {
  const database = new Database(':memory:');
  try {
    database.pragma('foreign_keys = OFF');
    database.exec(
      z
        .array(z.string())
        .parse(
          JSON.parse(
            readFileSync(
              new URL('./fixtures/stops-before-request-records.json', import.meta.url),
              'utf8',
            ),
          ),
        )
        .join('\n'),
    );
    for (const { createStatement } of AUDIT_EMERGENCY_INDEX_PERSISTENCE_DEFINITIONS) {
      database.exec(createStatement);
    }
    return database.serialize();
  } finally {
    database.close();
  }
};

const storedKeys = (harness: FinancialHarness) =>
  harness.query(
    "SELECT id FROM stendar_authority_emergency_restrictions WHERE event = 'stop' ORDER BY sequence",
  );

describe('a stop recorded before an upgrade', () => {
  const byHuman = (key: string, bindingId: string) => (harness: FinancialHarness) =>
    stop(harness, stopInput(human, connector(bindingId), key));

  it.each([
    ['a human', 'stopped', byHuman('human-in-force', venueA)],
    [
      'an agent',
      'stopped',
      (harness: FinancialHarness) =>
        stop(harness, stopInput(agent, selfScope('agent-1'), 'agent-in-force')),
    ],
    ['a phone', 'stopped', (harness: FinancialHarness) => phoneStop(harness, 'phone-in-force')],
    ['a human', 'lifted', byHuman('human-lifted', venueB)],
    [
      'an agent',
      'lifted',
      (harness: FinancialHarness) =>
        stop(harness, stopInput(otherAgent, selfScope('agent-2'), 'agent-lifted')),
    ],
    ['a phone', 'lifted', (harness: FinancialHarness) => phoneStop(harness, 'phone-lifted')],
  ] as const)(
    'changes nothing when %s sends it again, and says that it is %s',
    async (_who, standing, sendAgain) => {
      await withFinancialDatabase(async (harness) => {
        const before = harness.resource.snapshot();

        const answer = await sendAgain(harness);

        expect(answer).toMatchObject(
          standing === 'stopped'
            ? { kind: 'stopped', replayed: true, cancelledActionIds: null }
            : { kind: 'needs_new_stop', reason: 'lifted' },
        );
        expect(harness.resource.snapshot().equals(before)).toBe(true);
      }, upgradedDatabase());
    },
  );

  it('does not keep a new stop from being recorded', async () => {
    await withFinancialDatabase(async (harness) => {
      const before = await storedKeys(harness);

      expect(await byHuman('human-again', venueB)(harness)).toMatchObject({
        kind: 'stopped',
        replayed: false,
      });
      expect(await storedKeys(harness)).toHaveLength(before.length + 1);
    }, upgradedDatabase());
  });
});

describe('the audit record of a stop request', () => {
  const request = {
    principal: { principalKind: 'human', principalId: enrolledHuman },
    workspaceId: 'default',
    idempotencyKey: 'stop-key-1',
  } as const;
  const plant = (
    harness: FinancialHarness,
    eventType: 'action.execution.ended' | 'authority.emergency.stopped',
    evidence: Readonly<Record<string, unknown>>,
  ) =>
    harness.write((context) => {
      financialAuditAppender(harness)(
        context,
        financialAuditRecord({
          id: stopRequestRecordId(request),
          scope: 'default',
          eventType,
          actorId: enrolledHuman,
          evidence,
          recordedAt: iso(financialStart),
        }),
      );
    });

  it('is a different one for each user, workspace and key', () => {
    const ids = [
      request,
      { ...request, idempotencyKey: 'stop-key-2' },
      { ...request, workspaceId: 'elsewhere' },
      { ...request, principal: { ...request.principal, principalId: 'human-2' } },
      { ...request, principal: { ...request.principal, principalKind: 'agent' as const } },
    ].map(stopRequestRecordId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('is written once, and a repeat after the row of the stop is lost still adds no second stop', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await resume(harness, globalScope, 'resume-key-1');
      harness.resource.alter((database) => {
        database.pragma('foreign_keys = OFF');
        database
          .prepare("DELETE FROM stendar_authority_emergency_restrictions WHERE event = 'stop'")
          .run();
      });
      const before = harness.resource.snapshot();

      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-1'))).toStrictEqual({
        kind: 'needs_new_stop',
        scopeKey: 'global',
        reason: 'unreadable',
      });
      expect(harness.resource.snapshot().equals(before)).toBe(true);
    });
  });

  it('when both records of a request are lost, treats a repeat as a new stop and stops the work again', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await stop(harness, stopInput(human, globalScope, 'stop-key-1'));
      await resume(harness, globalScope, 'resume-key-1');
      harness.resource.alter((database) => {
        database.pragma('foreign_keys = OFF');
        database
          .prepare("DELETE FROM stendar_authority_emergency_restrictions WHERE event = 'stop'")
          .run();
        database
          .prepare('UPDATE stendar_audit_records SET id = ? WHERE id = ?')
          .run('aud_lost', stopRequestRecordId(request));
      });

      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-1'))).toMatchObject({
        kind: 'stopped',
        replayed: false,
      });
    });
  });

  it('that another event already uses neither blocks nor hides the stop', async () => {
    await withFinancialDatabase(async (harness) => {
      await grantHumanStop(harness, globalScope);
      await plant(harness, 'action.execution.ended', { actionId: 'none' });

      const first = await stop(harness, stopInput(human, globalScope, 'stop-key-1'));

      expect(first).toMatchObject({ kind: 'stopped', replayed: false, cancelledActionIds: [] });
      expect(await stop(harness, stopInput(human, globalScope, 'stop-key-1'))).toMatchObject({
        kind: 'stopped',
        replayed: true,
      });
    });
  });
});
