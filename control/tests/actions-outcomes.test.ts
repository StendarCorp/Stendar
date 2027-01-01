import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIONS_PERSISTENCE_DEFINITIONS,
  appendOutcomeEvidence,
  claimAction,
  createActionRecord,
  readEvidenceForAction,
  recordActionOutcome,
  recordCancellationAttempt,
  mintSubmissionAuthorization,
  recordSubmissionAttempt,
  storePlan,
  uncertainInterpretation,
  type ActionRow,
  type ActionsPersistenceAccess,
} from '@stendar/control/actions/assembly';
import {
  OutcomeEvidenceRejected,
  attemptId,
  type ActionAttempt,
  type ActionFinancialResult,
  type OutcomeInterpretation,
  type OutcomeStatus,
  type ProviderEvidence,
} from '@stendar/control/actions';
import { parseDecimal } from '@stendar/control/contracts';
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
import { checkNotStopped, createStopTables, moveAfterStopCheck } from './support/stop-check.js';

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

const sixOfTen: ActionFinancialResult = {
  filledQuantity: parseDecimal('6'),
  unfilledQuantity: parseDecimal('4'),
  incurredFees: parseDecimal('0.06'),
};

const tenOfTen: ActionFinancialResult = {
  filledQuantity: parseDecimal('10'),
  unfilledQuantity: parseDecimal('0'),
  incurredFees: parseDecimal('0.1'),
};

const interpretation = (
  status: OutcomeStatus,
  financialResult: ActionFinancialResult | null = sixOfTen,
  objectiveMet: boolean | null = false,
): OutcomeInterpretation => ({
  status,
  financialResult,
  objectiveMet,
  exposure: { kind: 'open' },
  cancellation: 'none',
  books: null,
  observations: null,
});

const evidence = (label: string, sourceSequence: number | null = null): ProviderEvidence => ({
  kind: 'fill',
  payload: { label },
  digest: sha256(`evidence:${label}`),
  executionPosture: 'verification_fixture',
  sourceSequence,
  observedAt: at(10),
});

interface Database {
  readonly resource: SqliteTestDatabase;
  readonly access: ActionsPersistenceAccess;
  readonly lifecycle: LifecyclePersistenceAccess;
}

const withDatabase = async <A>(operation: (database: Database) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-actions-outcomes-'));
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

const attemptWrite = <A>(database: Database, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(
    Effect.result(
      database.resource.write((context) =>
        Effect.try({ try: () => operation(context), catch: (cause) => cause }),
      ),
    ),
  );

const write = async <A>(
  database: Database,
  operation: (context: TransactionContext) => A,
): Promise<A> => {
  const result = await attemptWrite(database, operation);
  if (result._tag === 'Failure') throw new Error('expected the write to commit');
  return result.success;
};

const failure = async (database: Database, operation: (context: TransactionContext) => unknown) => {
  const result = await attemptWrite(database, operation);
  if (result._tag === 'Success') throw new Error('expected the write to fail');
  return result.failure;
};

const startInstance = (database: Database, instanceId: string) =>
  write(database, (context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: database.lifecycle,
      instanceId,
      recordedAt: at(0),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: database.lifecycle,
      ownerId: runtimeInstanceId(instanceId),
      recordedAt: at(0),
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

interface Executing {
  readonly action: ActionRow;
  readonly submission: ActionAttempt;
}

const executingAction = async (
  database: Database,
  fence: { readonly admissionEpoch: number; readonly executionGeneration: number },
): Promise<Executing> => {
  const proposed = await write(database, (context) => {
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
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'policy_allow' },
      },
      recordedAt: at(0),
    });
  });
  return write(database, (context) => {
    const claim = claimAction(context, {
      access: database.access,
      actionId: proposed.record.id,
      notStopped: checkNotStopped(context, {
        access: database.access,
        actionId: proposed.record.id,
      }),
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: 'instance-1',
      recordedAt: at(2),
    });
    if (claim.kind !== 'claimed') throw new Error(`expected a claim, received ${claim.kind}`);
    const attempt = recordSubmissionAttempt(context, {
      access: database.access,
      actionId: proposed.record.id,
      claim: claim.claim,
      authorization: mintSubmissionAuthorization(
        context,
        checkNotStopped(context, { access: database.access, actionId: proposed.record.id }),
        proposed.record.id,
      ),
      recordedAt: at(3),
    });
    if (attempt.kind !== 'recorded') {
      throw new Error(`expected an attempt, received ${attempt.kind}`);
    }
    const action = moveAfterStopCheck(context, {
      access: database.access,
      actionId: proposed.record.id,
      expectedVersion: 1,
      next: { state: 'executing', terminalCause: null, pendingReason: null },
      recordedAt: at(3),
    });
    return { action, submission: attempt.attempt };
  });
};

const append = (database: Database, attempt: ActionAttempt, items: readonly ProviderEvidence[]) =>
  write(database, (context) =>
    appendOutcomeEvidence(context, {
      access: database.access,
      attemptId: attempt.id,
      evidence: items,
      recordedAt: at(11),
    }),
  );

const record = (
  database: Database,
  action: ActionRow,
  outcome: OutcomeInterpretation,
  executionGeneration: number,
  recordedAt = at(12),
) =>
  write(database, (context) =>
    recordActionOutcome(context, {
      access: database.access,
      actionId: action.record.id,
      expectedVersion: action.record.version,
      executionGeneration,
      interpretation: outcome,
      recordedAt,
    }),
  );

const evidenceRows = (database: Database) =>
  read(database, (context) =>
    columnsOf(
      database.access.queryRows(
        context,
        'SELECT attempt_id, sequence, evidence_digest FROM stendar_actions_outcome_evidence ORDER BY attempt_id, sequence',
      ),
    ),
  );

const actionRow = (database: Database, action: ActionRow) =>
  read(database, (context) =>
    columnsOf(
      database.access.queryRows(
        context,
        'SELECT state, terminal_cause, version, filled_quantity, unfilled_quantity, incurred_fees, objective_met FROM stendar_actions_records WHERE id = ?',
        [action.record.id],
      ),
    ),
  );

const storedVersion = async (database: Database, action: ActionRow) =>
  (await actionRow(database, action))[0]?.version;

const attemptStatuses = (database: Database, action: ActionRow) =>
  read(database, (context) =>
    columnsOf(
      database.access.queryRows(
        context,
        'SELECT kind, ordinal, status FROM stendar_actions_attempts WHERE action_id = ? ORDER BY ordinal',
        [action.record.id],
      ),
    ),
  );

const recordCancellation = async (database: Database, action: ActionRow) => {
  const result = await write(database, (context) =>
    recordCancellationAttempt(context, {
      access: database.access,
      actionId: action.record.id,
      executionGeneration: 1,
      recordedAt: at(4),
    }),
  );
  if (result.kind !== 'recorded') throw new Error('expected a cancellation attempt');
  return result.attempt;
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('provider outcome evidence', () => {
  it('appending the same three evidence items twice stores three rows and reports three duplicates the second time', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { submission } = await executingAction(database, fence);
      const items = [evidence('accepted', 1), evidence('fill-1', 2), evidence('fill-2', 3)];

      const first = await append(database, submission, items);
      const second = await append(database, submission, items);

      expect(first).toEqual({ appended: 3, duplicates: 0 });
      expect(second).toEqual({ appended: 0, duplicates: 3 });
      expect(await evidenceRows(database)).toEqual([
        { attempt_id: submission.id, sequence: 1, evidence_digest: sha256('evidence:accepted') },
        { attempt_id: submission.id, sequence: 2, evidence_digest: sha256('evidence:fill-1') },
        { attempt_id: submission.id, sequence: 3, evidence_digest: sha256('evidence:fill-2') },
      ]);
    });
  });

  it('an evidence item repeated inside one batch is stored once and counted as a duplicate', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { submission } = await executingAction(database, fence);

      const result = await append(database, submission, [
        evidence('fill-1'),
        evidence('fill-1'),
        evidence('fill-2'),
      ]);

      expect(result).toEqual({ appended: 2, duplicates: 1 });
      expect((await evidenceRows(database)).map((row) => row.sequence)).toEqual([1, 2]);
    });
  });

  it('evidence already stored for one attempt is stored again for another attempt of the same action', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { action, submission } = await executingAction(database, fence);
      const cancellation = await recordCancellation(database, action);
      await append(database, submission, [evidence('status')]);

      const result = await append(database, cancellation, [evidence('status')]);

      const rows = (await evidenceRows(database)).map((row) => [row.attempt_id, row.sequence]);
      expect(result).toEqual({ appended: 1, duplicates: 0 });
      expect(rows).toHaveLength(2);
      expect(rows).toEqual(
        matching.arrayContaining([
          [submission.id, 1],
          [cancellation.id, 1],
        ]),
      );
    });
  });

  it('evidence whose execution posture differs from its attempt is rejected and nothing from the batch is stored', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { submission } = await executingAction(database, fence);

      const rejected = await failure(database, (context) =>
        appendOutcomeEvidence(context, {
          access: database.access,
          attemptId: submission.id,
          evidence: [evidence('fill-1'), { ...evidence('fill-2'), executionPosture: 'paper_mode' }],
          recordedAt: at(11),
        }),
      );

      expect(rejected).toBeInstanceOf(OutcomeEvidenceRejected);
      expect(rejected).toMatchObject({ attemptId: submission.id, reason: 'posture_mismatch' });
      expect(await evidenceRows(database)).toEqual([]);
    });
  });

  it('evidence for an attempt that does not exist is rejected and nothing is stored', async () => {
    await withDatabase(async (database) => {
      await startInstance(database, 'instance-1');
      const unknown = attemptId(`att_${hex('f')}`);

      const rejected = await failure(database, (context) =>
        appendOutcomeEvidence(context, {
          access: database.access,
          attemptId: unknown,
          evidence: [evidence('fill-1')],
          recordedAt: at(11),
        }),
      );

      expect(rejected).toMatchObject({ attemptId: unknown, reason: 'unknown_attempt' });
      expect(await evidenceRows(database)).toEqual([]);
    });
  });

  it('evidence for an action reads the submission attempt before cancellation attempts, then by ordinal and sequence', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { action, submission } = await executingAction(database, fence);
      const firstCancellation = await recordCancellation(database, action);
      const secondCancellation = await recordCancellation(database, action);
      await append(database, secondCancellation, [evidence('second-cancel-a')]);
      await append(database, firstCancellation, [evidence('first-cancel-a')]);
      await append(database, submission, [evidence('submit-a', 1), evidence('submit-b', 2)]);
      await append(database, secondCancellation, [evidence('second-cancel-b')]);

      const recorded = await read(database, (context) =>
        readEvidenceForAction(context, { access: database.access, actionId: action.record.id }),
      );

      expect(
        recorded.map((item) => [
          item.attemptKind,
          item.attemptOrdinal,
          item.sequence,
          item.evidence,
        ]),
      ).toEqual([
        ['submission', 0, 1, evidence('submit-a', 1)],
        ['submission', 0, 2, evidence('submit-b', 2)],
        ['cancellation', 1, 1, evidence('first-cancel-a')],
        ['cancellation', 2, 1, evidence('second-cancel-a')],
        ['cancellation', 2, 2, evidence('second-cancel-b')],
      ]);
      expect(recorded.every((item) => item.recordedAt === at(11))).toBe(true);
    });
  });
});

describe('action outcome recording', () => {
  it('each interpretation status records the action state and cause the outcome mapping assigns', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const statuses: readonly OutcomeStatus[] = [
        'working',
        'succeeded',
        'partially_succeeded',
        'failed_before_acceptance',
        'cancelled_before_fill',
        'uncertain',
      ];

      const recorded: (string | null)[][] = [];
      for (const status of statuses) {
        const { action } = await executingAction(database, fence);
        const result = await record(database, action, interpretation(status), 1);
        if (result.kind !== 'recorded') throw new Error(`expected ${status} to be recorded`);
        recorded.push([status, result.action.record.state, result.action.record.terminalCause]);
      }

      expect(recorded).toEqual([
        ['working', 'executing', null],
        ['succeeded', 'succeeded', null],
        ['partially_succeeded', 'partially_succeeded', null],
        ['failed_before_acceptance', 'failed', 'provider_rejected'],
        ['cancelled_before_fill', 'cancelled', 'cancellation_requested'],
        ['uncertain', 'reconciliation_required', null],
      ]);
    });
  });

  it('recording the same interpretation twice returns recorded then unchanged and advances the version once', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { action } = await executingAction(database, fence);
      const outcome = interpretation('partially_succeeded', sixOfTen, false);

      const first = await record(database, action, outcome, 1);
      const replay = await record(database, action, outcome, 1, at(20));

      expect(first).toMatchObject({ kind: 'recorded', previousState: 'executing' });
      expect(replay.kind).toBe('unchanged');
      expect(await actionRow(database, action)).toEqual([
        {
          state: 'partially_succeeded',
          terminal_cause: null,
          version: 3,
          filled_quantity: '6',
          unfilled_quantity: '4',
          incurred_fees: '0.06',
          objective_met: 0,
        },
      ]);
      expect(await storedVersion(database, action)).toBe(3);
    });
  });

  it('a changed financial result in the same state records a new version', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { action } = await executingAction(database, fence);
      const first = await record(database, action, interpretation('working', sixOfTen, null), 1);
      if (first.kind !== 'recorded') throw new Error('expected the first outcome to be recorded');

      const second = await record(
        database,
        first.action,
        interpretation('working', tenOfTen, null),
        1,
      );

      expect(second).toMatchObject({ kind: 'recorded', previousState: 'executing' });
      expect((await actionRow(database, action))[0]).toMatchObject({
        state: 'executing',
        version: 4,
        filled_quantity: '10',
      });
    });
  });

  it('an outcome presented with a superseded execution generation returns stale_generation and leaves the action and attempts unchanged', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { action } = await executingAction(database, fence);
      await advanceGeneration(database, 'instance-2');
      const before = await actionRow(database, action);

      const result = await record(database, action, interpretation('succeeded', tenOfTen, true), 1);

      expect(result).toEqual({ kind: 'stale_generation' });
      expect(await actionRow(database, action)).toEqual(before);
      expect(await storedVersion(database, action)).toBe(2);
      expect(await attemptStatuses(database, action)).toEqual([
        { kind: 'submission', ordinal: 0, status: 'open' },
      ]);
    });
  });

  it('a terminal status resolves every open attempt of the action', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { action } = await executingAction(database, fence);
      await recordCancellation(database, action);

      await record(database, action, interpretation('partially_succeeded'), 1);

      expect(await attemptStatuses(database, action)).toEqual([
        { kind: 'submission', ordinal: 0, status: 'resolved' },
        { kind: 'cancellation', ordinal: 1, status: 'resolved' },
      ]);
    });
  });

  it('a working or uncertain status leaves every attempt open', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const working = await executingAction(database, fence);
      const uncertain = await executingAction(database, fence);

      await record(database, working.action, interpretation('working'), 1);
      await record(database, uncertain.action, interpretation('uncertain'), 1);

      expect(await attemptStatuses(database, working.action)).toEqual([
        { kind: 'submission', ordinal: 0, status: 'open' },
      ]);
      expect(await attemptStatuses(database, uncertain.action)).toEqual([
        { kind: 'submission', ordinal: 0, status: 'open' },
      ]);
    });
  });
});

describe('uncertainty is not failure', () => {
  it('recording uncertainInterpretation on an executing action moves it to reconciliation_required with no cause and keeps its financial result and objective', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { action } = await executingAction(database, fence);
      const partial = await record(database, action, interpretation('working', sixOfTen, false), 1);
      if (partial.kind !== 'recorded') throw new Error('expected the partial fill to be recorded');

      const outcome = uncertainInterpretation(partial.action);
      const result = await record(database, partial.action, outcome, 1, at(30));

      expect(outcome).toMatchObject({
        status: 'uncertain',
        exposure: { kind: 'open' },
        books: null,
        observations: null,
      });
      expect(result).toMatchObject({ kind: 'recorded', previousState: 'executing' });
      expect(await actionRow(database, action)).toEqual([
        {
          state: 'reconciliation_required',
          terminal_cause: null,
          version: 4,
          filled_quantity: '6',
          unfilled_quantity: '4',
          incurred_fees: '0.06',
          objective_met: 0,
        },
      ]);
    });
  });

  it('recording uncertainInterpretation on an executing action with no fills keeps the financial result empty', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database, 'instance-1');
      const { action } = await executingAction(database, fence);

      const result = await record(database, action, uncertainInterpretation(action), 1);

      expect(result).toMatchObject({ kind: 'recorded', previousState: 'executing' });
      expect(await actionRow(database, action)).toEqual([
        {
          state: 'reconciliation_required',
          terminal_cause: null,
          version: 3,
          filled_quantity: null,
          unfilled_quantity: null,
          incurred_fees: null,
          objective_met: null,
        },
      ]);
    });
  });
});
