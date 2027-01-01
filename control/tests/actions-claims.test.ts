import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import * as actionsContract from '@stendar/control/actions';
import {
  ACTIONS_PERSISTENCE_DEFINITIONS,
  claimAction,
  createActionRecord,
  grantActionScopedAccess,
  grantReadOnlyAccess,
  readActiveClaim,
  recordCancellationAttempt,
  recordSubmissionAttempt,
  mintSubmissionAuthorization,
  releaseClaim,
  storePlan,
  transitionAction,
  type ActionInitialState,
  type ActionRow,
  type ActionsPersistenceAccess,
} from '@stendar/control/actions/assembly';
import type { ActionAttempt, ActionClaim } from '@stendar/control/actions';
import { NonHumanCredentialPrincipalContextSchema } from '@stendar/control/contracts/domain-envelopes';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  advanceExecutionGeneration,
  commitAdmissionEpoch,
  type LifecyclePersistenceAccess,
} from '@stendar/control/lifecycle/assembly';
import { runtimeInstanceId, type TransactionContext } from '@stendar/control/resources';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import { matching } from '../../tests/matchers.js';
import { columnsOf } from './support/stored-columns.js';
import { checkNotStopped, createStopTables } from './support/stop-check.js';

const directories: string[] = [];
const hex = (digit: string): string => digit.repeat(32);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: `nhp_${hex('1')}`,
  principalKind: 'agent',
  credentialId: `ncr_${hex('1')}`,
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: ['actions:propose'],
});

const baseTime = Date.parse('2026-10-08T12:00:00.000Z');
const at = (seconds: number): string => new Date(baseTime + seconds * 1_000).toISOString();

const envelope = { side: 'buy', quantity: '10' };
const envelopeDigest = sha256('{"quantity":"10","side":"buy"}');

const effectFacts = {
  effectType: 'exchange',
  workspaceId: 'default',
  accountId: 'venue-account-1',
  instrumentIds: ['VTK-USD'],
  side: 'buy',
  executionPosture: 'verification_fixture',
  bindingId: 'verification-venue',
  bindingRevision: 1,
  capabilityDigest: 'b'.repeat(64),
  recoveryStrength: 'conclusive_lookup',
  worstCaseNotional: '100.5',
  count: 1,
};

const scheduled: ActionInitialState = {
  state: 'scheduled',
  terminalCause: null,
  pendingReason: null,
  coverage: { kind: 'policy_allow' },
};

const awaitingApproval: ActionInitialState = {
  state: 'awaiting_approval',
  terminalCause: null,
  pendingReason: null,
  coverage: { kind: 'human_approval' },
};

interface Database {
  readonly resource: SqliteTestDatabase;
  readonly access: ActionsPersistenceAccess;
  readonly lifecycle: LifecyclePersistenceAccess;
}

const withDatabase = async <A>(operation: (database: Database) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-actions-claims-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
        const lifecycle: LifecyclePersistenceAccess = {
          queryValue: (context, sql, parameters) =>
            resource.writeTransaction(context).queryValue(sql, parameters),
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        const access: ActionsPersistenceAccess = {
          queryRows: lifecycle.queryRows,
          execute: lifecycle.execute,
        };
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...LIFECYCLE_PERSISTENCE_DEFINITIONS,
              ...ACTIONS_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
            createStopTables(context, access);
          }),
        );
        return yield* Effect.promise(() => operation({ resource, access, lifecycle }));
      }),
    ),
  );
};

const read = <A>(database: Database, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(database.resource.read((context) => Effect.sync(() => operation(context))));

const write = <A>(database: Database, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(database.resource.write((context) => Effect.sync(() => operation(context))));

const startInstance = (database: Database, instanceId: string, recordedAt = at(0)) =>
  write(database, (context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: database.lifecycle,
      instanceId,
      recordedAt,
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: database.lifecycle,
      ownerId: runtimeInstanceId(instanceId),
      recordedAt,
    }),
  }));

const advanceGeneration = (database: Database, instanceId: string) =>
  write(database, (context) =>
    advanceExecutionGeneration(context, {
      access: database.lifecycle,
      ownerId: runtimeInstanceId(instanceId),
      recordedAt: at(1),
    }),
  );

const propose = (database: Database, initial: ActionInitialState = scheduled): Promise<ActionRow> =>
  write(database, (context) => {
    const plan = storePlan(context, {
      access: database.access,
      plan: {
        principal: { kind: 'agent', id: agent.principalId },
        workspaceId: 'default',
        effectType: 'exchange',
        envelope,
        digest: envelopeDigest,
        effectFacts,
        preview: { summary: 'buy 10' },
        executionPosture: 'verification_fixture',
        validUntil: at(900),
      },
      recordedAt: at(0),
    });
    return createActionRecord(context, {
      access: database.access,
      plan,
      principal: agent,
      callerRequestId: 'request-1',
      coverageCutoff: 0,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial,
      recordedAt: at(0),
    });
  });

const claim = (
  database: Database,
  action: ActionRow,
  fence: { readonly admissionEpoch: number; readonly executionGeneration: number },
  instanceId = 'instance-1',
  recordedAt = at(2),
) =>
  write(database, (context) =>
    claimAction(context, {
      access: database.access,
      actionId: action.record.id,
      notStopped: checkNotStopped(context, {
        access: database.access,
        actionId: action.record.id,
      }),
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId,
      recordedAt,
    }),
  );

const claimed = async (
  database: Database,
  action: ActionRow,
  fence: { readonly admissionEpoch: number; readonly executionGeneration: number },
  instanceId = 'instance-1',
  recordedAt = at(2),
): Promise<ActionClaim> => {
  const result = await claim(database, action, fence, instanceId, recordedAt);
  if (result.kind !== 'claimed') throw new Error(`expected a claim, received ${result.kind}`);
  return result.claim;
};

const release = (database: Database, held: ActionClaim, recordedAt = at(3)) =>
  write(database, (context) =>
    releaseClaim(context, {
      access: database.access,
      claim: held,
      recordedAt,
    }),
  );

const submit = (database: Database, action: ActionRow, presented: ActionClaim) =>
  write(database, (context) =>
    recordSubmissionAttempt(context, {
      access: database.access,
      actionId: action.record.id,
      claim: presented,
      authorization: mintSubmissionAuthorization(
        context,
        checkNotStopped(context, { access: database.access, actionId: action.record.id }),
        action.record.id,
      ),
      recordedAt: at(3),
    }),
  );

const submitted = async (
  database: Database,
  action: ActionRow,
  presented: ActionClaim,
): Promise<ActionAttempt> => {
  const result = await submit(database, action, presented);
  if (result.kind !== 'recorded') throw new Error(`expected an attempt, received ${result.kind}`);
  return result.attempt;
};

const cancel = (database: Database, action: ActionRow, executionGeneration: number) =>
  write(database, (context) =>
    recordCancellationAttempt(context, {
      access: database.access,
      actionId: action.record.id,
      executionGeneration,
      recordedAt: at(4),
    }),
  );

const attemptRows = (database: Database) =>
  read(database, (context) =>
    columnsOf(
      database.access.queryRows(
        context,
        'SELECT id, kind, ordinal, correlation_id, admission_epoch, execution_generation, execution_posture, status FROM stendar_actions_attempts ORDER BY ordinal',
      ),
    ),
  );

const claimRows = (database: Database) =>
  read(database, (context) =>
    columnsOf(
      database.access.queryRows(
        context,
        'SELECT action_id, admission_epoch, execution_generation, instance_id, status FROM stendar_actions_claims',
      ),
    ),
  );

const activeClaim = (database: Database, action: ActionRow) =>
  read(database, (context) =>
    readActiveClaim(context, { access: database.access, actionId: action.record.id }),
  );

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('advancement claims', () => {
  it('two claims at the same admission epoch and execution generation yield one claimed and one already_claimed', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);

      const results = await Promise.all([
        claim(database, action, fence, 'instance-1'),
        claim(database, action, fence, 'instance-1'),
      ]);

      expect(results.map((result) => result.kind)).toEqual(
        matching.arrayContaining(['already_claimed', 'claimed']),
      );
      expect(await claimRows(database)).toEqual([
        {
          action_id: action.record.id,
          admission_epoch: 1,
          execution_generation: 1,
          instance_id: 'instance-1',
          status: 'active',
        },
      ]);
    });
  });

  it('a claim at a newer execution generation replaces the active claim from an older generation', async () => {
    await withDatabase(async (database) => {
      await startInstance(database, 'instance-1');
      const action = await propose(database);
      await claimed(database, action, { admissionEpoch: 1, executionGeneration: 1 });
      await advanceGeneration(database, 'instance-2');

      const result = await claim(
        database,
        action,
        { admissionEpoch: 1, executionGeneration: 2 },
        'instance-2',
      );

      expect(result).toEqual({
        kind: 'claimed',
        claim: {
          actionId: action.record.id,
          admissionEpoch: 1,
          executionGeneration: 2,
          instanceId: 'instance-2',
          claimedAt: at(2),
        },
      });
      expect(await activeClaim(database, action)).toEqual({
        actionId: action.record.id,
        admissionEpoch: 1,
        executionGeneration: 2,
        instanceId: 'instance-2',
        claimedAt: at(2),
      });
    });
  });

  it('a released claim is no longer active and the next current claim replaces it', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const held = await claimed(database, action, fence);

      await release(database, held);
      const afterRelease = await activeClaim(database, action);
      const reclaim = await claim(database, action, fence, 'instance-1');

      expect(afterRelease).toBeNull();
      expect(reclaim.kind).toBe('claimed');
      expect(await claimRows(database)).toEqual([
        {
          action_id: action.record.id,
          admission_epoch: 1,
          execution_generation: 1,
          instance_id: 'instance-1',
          status: 'active',
        },
      ]);
    });
  });

  it('a claim presented with a superseded execution generation is not claimable and leaves the active claim in place', async () => {
    await withDatabase(async (database) => {
      await startInstance(database, 'instance-1');
      const action = await propose(database);
      await advanceGeneration(database, 'instance-2');
      await claimed(database, action, { admissionEpoch: 1, executionGeneration: 2 }, 'instance-2');

      const result = await claim(database, action, { admissionEpoch: 1, executionGeneration: 1 });

      expect(result).toEqual({ kind: 'not_claimable' });
      expect((await activeClaim(database, action))?.executionGeneration).toBe(2);
    });
  });

  it('an action that is not scheduled is not claimable and gains no claim row', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database, awaitingApproval);

      const result = await claim(database, action, fence);

      expect(result).toEqual({ kind: 'not_claimable' });
      expect(await claimRows(database)).toEqual([]);
    });
  });

  it('a caller refused with already_claimed cannot release the active claim and take it', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const holder = await claimed(database, action, fence, 'instance-1');
      const refused = await claim(database, action, fence, 'instance-2');

      await release(database, {
        actionId: action.record.id,
        admissionEpoch: fence.admissionEpoch,
        executionGeneration: fence.executionGeneration,
        instanceId: 'instance-2',
        claimedAt: at(9),
      });
      await release(database, { ...holder, claimedAt: at(8) });
      const second = await claim(database, action, fence, 'instance-2');

      expect(refused).toEqual({ kind: 'already_claimed' });
      expect(second).toEqual({ kind: 'already_claimed' });
      expect(await activeClaim(database, action)).toEqual(holder);
    });
  });
});

describe('submission attempts fenced by execution generation', () => {
  it('a claim from a superseded execution generation cannot record a submission attempt', async () => {
    await withDatabase(async (database) => {
      await startInstance(database, 'instance-1');
      const action = await propose(database);
      const stale = await claimed(database, action, { admissionEpoch: 1, executionGeneration: 1 });
      await advanceGeneration(database, 'instance-2');

      const result = await submit(database, action, stale);

      expect(result).toEqual({ kind: 'stale_claim' });
      expect(await attemptRows(database)).toEqual([]);
    });
  });

  it('a claim from a superseded admission epoch cannot record a submission attempt', async () => {
    await withDatabase(async (database) => {
      await startInstance(database, 'instance-1');
      const action = await propose(database);
      const stale = await claimed(database, action, { admissionEpoch: 1, executionGeneration: 1 });
      await write(database, (context) =>
        commitAdmissionEpoch(context, {
          access: database.lifecycle,
          instanceId: 'instance-2',
          recordedAt: at(1),
        }),
      );

      const result = await submit(database, action, stale);

      expect(result).toEqual({ kind: 'stale_claim' });
      expect(await attemptRows(database)).toEqual([]);
    });
  });

  it('a released claim cannot record a submission attempt', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const released = await claimed(database, action, fence);
      await release(database, released);

      const result = await submit(database, action, released);

      expect(result).toEqual({ kind: 'stale_claim' });
      expect(await attemptRows(database)).toEqual([]);
    });
  });

  it('a presented claim that differs from the stored active claim cannot record a submission attempt', async () => {
    await withDatabase(async (database) => {
      await startInstance(database, 'instance-1');
      const action = await propose(database);
      const superseded = await claimed(database, action, {
        admissionEpoch: 1,
        executionGeneration: 1,
      });
      await advanceGeneration(database, 'instance-2');
      await claimed(database, action, { admissionEpoch: 1, executionGeneration: 2 }, 'instance-2');

      const result = await submit(database, action, superseded);

      expect(result).toEqual({ kind: 'stale_claim' });
      expect(await attemptRows(database)).toEqual([]);
    });
  });

  it('a caller refused with already_claimed cannot record a submission attempt with another instance or another claimed time at the same fence', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const holder = await claimed(database, action, fence, 'instance-1');
      const refused = await claim(database, action, fence, 'instance-2');

      const differentInstance = await submit(database, action, {
        ...holder,
        instanceId: 'instance-2',
      });
      const differentClaimedAt = await submit(database, action, {
        ...holder,
        claimedAt: at(9),
      });

      expect(refused).toEqual({ kind: 'already_claimed' });
      expect(differentInstance).toEqual({ kind: 'stale_claim' });
      expect(differentClaimedAt).toEqual({ kind: 'stale_claim' });
      expect(await attemptRows(database)).toEqual([]);
    });
  });

  it('a released claim cannot record a submission attempt after a replacement claim at the same fence', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const released = await claimed(database, action, fence, 'instance-1');
      await release(database, released);
      const replacement = await claimed(database, action, fence, 'instance-2', at(4));

      const result = await submit(database, action, released);

      expect(replacement.instanceId).toBe('instance-2');
      expect(result).toEqual({ kind: 'stale_claim' });
      expect(await attemptRows(database)).toEqual([]);
      expect(await activeClaim(database, action)).toEqual(replacement);
    });
  });

  it('a current claim records the submission attempt with ordinal 0, the claim fence, and the action posture without changing action state', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const current = await claimed(database, action, fence);

      const attempt = await submitted(database, action, current);

      expect(attempt).toEqual({
        id: attempt.id,
        actionId: action.record.id,
        kind: 'submission',
        ordinal: 0,
        correlationId: action.record.id,
        admissionEpoch: 1,
        executionGeneration: 1,
        executionPosture: 'verification_fixture',
        status: 'open',
        createdAt: at(3),
      });
      expect(
        await read(database, (context) =>
          columnsOf(
            database.access.queryRows(
              context,
              'SELECT state, version FROM stendar_actions_records WHERE id = ?',
              [action.record.id],
            ),
          ),
        ),
      ).toEqual([{ state: 'scheduled', version: 1 }]);
    });
  });

  it('an action records at most one submission attempt', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const current = await claimed(database, action, fence);
      await submitted(database, action, current);

      const second = await submit(database, action, current);

      expect(second).toEqual({ kind: 'not_eligible' });
      expect((await attemptRows(database)).map((row) => row.kind)).toEqual(['submission']);
    });
  });

  it('an action that left scheduled after its claim records no submission attempt', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const current = await claimed(database, action, fence);
      await write(database, (context) =>
        transitionAction(context, {
          access: database.access,
          actionId: action.record.id,
          expectedVersion: 1,
          next: {
            state: 'cancelled',
            terminalCause: 'cancellation_requested',
            pendingReason: null,
          },
          recordedAt: at(2),
        }),
      );

      const result = await submit(database, action, current);

      expect(result).toEqual({ kind: 'not_eligible' });
      expect(await attemptRows(database)).toEqual([]);
    });
  });
});

describe('cancellation attempts and correlation IDs', () => {
  it('submission access carries the action ID and the first and second cancellation attempts carry <actionId>:1 and <actionId>:2', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const submission = await submitted(database, action, await claimed(database, action, fence));

      const first = await cancel(database, action, 1);
      const second = await cancel(database, action, 1);
      if (first.kind !== 'recorded' || second.kind !== 'recorded') {
        throw new Error('expected both cancellation attempts to be recorded');
      }

      expect(grantActionScopedAccess(submission, 'verification-venue').correlationId).toBe(
        action.record.id,
      );
      expect(grantActionScopedAccess(first.attempt, 'verification-venue').correlationId).toBe(
        `${action.record.id}:1`,
      );
      expect(grantActionScopedAccess(second.attempt, 'verification-venue').correlationId).toBe(
        `${action.record.id}:2`,
      );
      expect(
        (await attemptRows(database)).map((row) => [row.kind, row.ordinal, row.correlation_id]),
      ).toEqual([
        ['submission', 0, action.record.id],
        ['cancellation', 1, `${action.record.id}:1`],
        ['cancellation', 2, `${action.record.id}:2`],
      ]);
    });
  });

  it('a cancellation attempt at a superseded execution generation returns stale_generation and records nothing', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      await submitted(database, action, await claimed(database, action, fence));
      await advanceGeneration(database, 'instance-2');

      const result = await cancel(database, action, 1);

      expect(result).toEqual({ kind: 'stale_generation' });
      expect((await attemptRows(database)).map((row) => row.kind)).toEqual(['submission']);
    });
  });

  it('a cancellation attempt requires a recorded submission attempt', async () => {
    await withDatabase(async (database) => {
      await startInstance(database, 'instance-1');
      const action = await propose(database);

      const result = await cancel(database, action, 1);

      expect(result).toEqual({ kind: 'not_eligible' });
      expect(await attemptRows(database)).toEqual([]);
    });
  });
});

describe('execution-binding access minting', () => {
  it('the actions contract entrypoint exports neither access grant function', () => {
    const exported: readonly string[] = Object.keys(actionsContract);

    expect(exported).not.toContain('grantActionScopedAccess');
    expect(exported).not.toContain('grantReadOnlyAccess');
  });

  it('granted access objects are frozen and carry the binding and attempt identities', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const action = await propose(database);
      const submission = await submitted(database, action, await claimed(database, action, fence));

      const scoped = grantActionScopedAccess(submission, 'verification-venue');
      const readOnly = grantReadOnlyAccess('verification-venue');

      expect(Object.isFrozen(scoped)).toBe(true);
      expect(Object.isFrozen(readOnly)).toBe(true);
      expect({ ...scoped }).toEqual({
        actionId: action.record.id,
        bindingId: 'verification-venue',
        correlationId: action.record.id,
      });
      expect({ ...readOnly }).toEqual({ bindingId: 'verification-venue' });
    });
  });
});
