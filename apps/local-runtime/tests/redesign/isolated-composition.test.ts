import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { DurableRecordReferenceSchema } from '@stendar/control/contracts/domain-envelopes';
import { createClientProtocolClient } from '@stendar/client-protocol';
import {
  FixtureDurableAcceptanceSchema,
  fixtureDurableOperation,
} from '../fixtures/redesign/client-protocol-fixture.js';
import { startIsolatedRedesignComposition } from '../fixtures/redesign/isolated-composition.js';
import type { TlsLocalIpcTestListener } from '../fixtures/redesign/tls-local-ipc-listener.js';

const tempDirectories: string[] = [];

const createDatabasePath = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-isolated-composition-'));
  tempDirectories.push(directory);
  return path.join(directory, 'product.sqlite');
};

const clientFor = (listener: TlsLocalIpcTestListener) =>
  createClientProtocolClient({
    protocolMajor: 1,
    transport: listener.transport({
      kind: 'non-human-credential',
      secret: 'fixture-token',
    }),
  });

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('isolated redesign composition', () => {
  it('commits durable acceptance and its audit record through one protocol transition', async () => {
    const composition = await startIsolatedRedesignComposition({
      databasePath: createDatabasePath(),
    });
    try {
      const result = await clientFor(composition.listener).invoke({
        operation: fixtureDurableOperation,
        input: { amount: 25 },
        requestId: 'atomic-request',
        idempotencyKey: 'atomic-intent',
      });

      expect(result.kind).toBe('normalized-result');
      expect(await composition.readFixtureRecords()).toHaveLength(1);
      await expect(composition.readAudit()).resolves.toMatchObject({
        records: [
          {
            kind: 'transactional',
            eventType: 'fixture.action.accepted',
            evidence: {
              amount: 25,
              idempotencyKey: 'atomic-intent',
            },
          },
        ],
      });
    } finally {
      await composition.close();
    }
  });

  it('returns one durable reference when matching protocol retries overlap', async () => {
    const composition = await startIsolatedRedesignComposition({
      databasePath: createDatabasePath(),
    });
    try {
      const request = {
        operation: fixtureDurableOperation,
        input: { amount: 25 },
        idempotencyKey: 'overlapping-intent',
      } as const;
      const [first, second] = await Promise.all([
        clientFor(composition.listener).invoke({
          ...request,
          requestId: 'overlapping-request-1',
        }),
        clientFor(composition.listener).invoke({
          ...request,
          requestId: 'overlapping-request-2',
        }),
      ]);

      expect(first.kind).toBe('normalized-result');
      expect(second.kind).toBe('normalized-result');
      expect(second).toMatchObject({
        output: first.kind === 'normalized-result' ? first.output : undefined,
      });
      await expect(composition.readFixtureRecords()).resolves.toHaveLength(1);
      await expect(composition.readAudit()).resolves.toMatchObject({
        records: [{ eventType: 'fixture.action.accepted' }],
      });
    } finally {
      await composition.close();
    }
  });

  it('accepts identical intent under distinct idempotency keys as independent records', async () => {
    const composition = await startIsolatedRedesignComposition({
      databasePath: createDatabasePath(),
    });
    try {
      const client = clientFor(composition.listener);
      const first = await client.invoke({
        operation: fixtureDurableOperation,
        input: { amount: 25 },
        requestId: 'independent-request-1',
        idempotencyKey: 'independent-intent-1',
      });
      const second = await client.invoke({
        operation: fixtureDurableOperation,
        input: { amount: 25 },
        requestId: 'independent-request-2',
        idempotencyKey: 'independent-intent-2',
      });

      expect(first.kind).toBe('normalized-result');
      expect(second.kind).toBe('normalized-result');
      expect(second).not.toMatchObject({
        output: first.kind === 'normalized-result' ? first.output : undefined,
      });
      await expect(composition.readFixtureRecords()).resolves.toHaveLength(2);
      await expect(composition.readAudit()).resolves.toMatchObject({
        records: [
          { evidence: { idempotencyKey: 'independent-intent-1' } },
          { evidence: { idempotencyKey: 'independent-intent-2' } },
        ],
      });
    } finally {
      await composition.close();
    }
  });

  it('leaves no durable acceptance or audit record when storage fails before commit', async () => {
    const databasePath = createDatabasePath();
    const composition = await startIsolatedRedesignComposition({ databasePath });
    try {
      const faultInjector = new Database(databasePath);
      try {
        faultInjector.exec(
          "CREATE TRIGGER fixture_acceptance_fault BEFORE INSERT ON stendar_fixture_durable_acceptances BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
        );
      } finally {
        faultInjector.close();
      }
      await expect(
        clientFor(composition.listener).invoke({
          operation: fixtureDurableOperation,
          input: { amount: 25 },
          requestId: 'fault-request',
          idempotencyKey: 'fault-intent',
        }),
      ).resolves.toMatchObject({ kind: 'disclosure-failure', code: 'DISCLOSURE_FAILED' });

      await expect(composition.readFixtureRecords()).resolves.toEqual([]);
      await expect(composition.readAudit()).resolves.toEqual({
        records: [],
        nextAfterOrdinal: null,
      });
    } finally {
      await composition.close();
    }
  });

  it('recovers the same durable reference with a valid audit chain after restart', async () => {
    const databasePath = createDatabasePath();
    const first = await startIsolatedRedesignComposition({ databasePath });
    let accepted;
    try {
      const result = await clientFor(first.listener).invoke({
        operation: fixtureDurableOperation,
        input: { amount: 25 },
        requestId: 'restart-request',
        idempotencyKey: 'restart-intent',
      });
      if (result.kind !== 'normalized-result') {
        throw new Error('fixture durable invocation was not accepted');
      }
      accepted = FixtureDurableAcceptanceSchema.parse(result.output);
    } finally {
      await first.close();
    }

    const restarted = await startIsolatedRedesignComposition({ databasePath });
    try {
      await expect(
        clientFor(restarted.listener).recover({
          operationId: fixtureDurableOperation.operationId,
          idempotencyKey: 'restart-intent',
          requestId: 'restart-recovery',
        }),
      ).resolves.toEqual({
        kind: 'record-recovered',
        record: accepted.record,
        version: accepted.version,
      });
      await expect(restarted.verifyAudit()).resolves.toEqual({
        ok: true,
        checkedRecords: 1,
      });
      await expect(restarted.readFixtureRecords()).resolves.toHaveLength(1);
    } finally {
      await restarted.close();
    }
  });

  it('returns an unchanged wait with the last observed version when the acceptance does not advance', async () => {
    const composition = await startIsolatedRedesignComposition({
      databasePath: createDatabasePath(),
    });
    try {
      const result = await clientFor(composition.listener).invoke({
        operation: fixtureDurableOperation,
        input: { amount: 25 },
        requestId: 'wait-unchanged-request',
        idempotencyKey: 'wait-unchanged-intent',
      });
      if (result.kind !== 'normalized-result') {
        throw new Error('fixture durable invocation was not accepted');
      }
      const accepted = FixtureDurableAcceptanceSchema.parse(result.output);

      await expect(
        clientFor(composition.listener).wait({
          record: DurableRecordReferenceSchema.parse(accepted.record),
          lastObservedVersion: accepted.version,
          durationMs: 20,
          requestId: 'wait-unchanged',
        }),
      ).resolves.toEqual({
        kind: 'record-unchanged',
        record: accepted.record,
        version: accepted.version,
        continuationAfterMs: 20,
      });
    } finally {
      await composition.close();
    }
  });
});
