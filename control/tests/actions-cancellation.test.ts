import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Exit } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import {
  ACTIONS_PERSISTENCE_DEFINITIONS,
  checkWithdrawal,
  claimAction,
  createActionRecord,
  listOpenCancellationRequests,
  markCancellationAttemptRecorded,
  readRestartHold,
  readUnresolvedCancellationRequest,
  recordCancellationAttempt,
  recordCancellationRequest,
  mintSubmissionAuthorization,
  recordSubmissionAttempt,
  resolveCancellationRequest,
  setRestartHold,
  storePlan,
  transitionAction,
  type ActionInitialState,
  type ActionRow,
  type ActionsPersistenceAccess,
} from '@stendar/control/actions/assembly';
import type {
  ActionAttempt,
  CancellationRequest,
  CancellationRequestOutcome,
} from '@stendar/control/actions';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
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

const directories: string[] = [];
const hex = (digit: string): string => digit.repeat(32);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const agentPrincipal = (digit: string) =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: `nhp_${hex(digit)}`,
    principalKind: 'agent',
    credentialId: `ncr_${hex(digit)}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId: 'default',
    scopes: ['actions:propose', 'actions:cancel'],
  });

const humanPrincipal = (humanId: string, workspaceId: string) =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId,
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: 'runtime-1',
    sessionId: `session-${humanId}`,
    authenticatedAt: '2026-10-08T11:00:00.000Z',
    authorityEpoch: 1,
    workspaceId,
    scopes: [],
  });

const agentA = agentPrincipal('1');
const agentB = agentPrincipal('2');
const human = humanPrincipal('human-owner', 'default');
const otherWorkspaceHuman = humanPrincipal('human-elsewhere', 'other-workspace');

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

interface Fence {
  readonly admissionEpoch: number;
  readonly executionGeneration: number;
}

interface Database {
  readonly resource: SqliteTestDatabase;
  readonly access: ActionsPersistenceAccess;
  readonly lifecycle: LifecyclePersistenceAccess;
  readonly appendAudit: (
    context: TransactionContext,
    record: Parameters<typeof appendAuditRecord>[1]['record'],
  ) => void;
}

const withDatabase = async <A>(operation: (database: Database) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-actions-cancellation-'));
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
              ...AUDIT_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
          }),
        );
        const persistence = makeAuditPersistence({ resource, access });
        return yield* Effect.promise(() =>
          operation({
            resource,
            access,
            lifecycle,
            appendAudit: (context, record) => {
              appendAuditRecord(context, { persistence, record });
            },
          }),
        );
      }),
    ),
  );
};

const read = <A>(database: Database, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(database.resource.read((context) => Effect.sync(() => operation(context))));

const write = <A>(database: Database, operation: (context: TransactionContext) => A) =>
  Effect.runPromise(database.resource.write((context) => Effect.sync(() => operation(context))));

const writeExit = <A>(database: Database, operation: (context: TransactionContext) => A) =>
  Effect.runPromiseExit(
    database.resource.write((context) => Effect.sync(() => operation(context))),
  );

const startInstance = (database: Database): Promise<Fence> =>
  write(database, (context) => ({
    admissionEpoch: commitAdmissionEpoch(context, {
      access: database.lifecycle,
      instanceId: 'instance-1',
      recordedAt: at(0),
    }).epoch,
    executionGeneration: advanceExecutionGeneration(context, {
      access: database.lifecycle,
      ownerId: runtimeInstanceId('instance-1'),
      recordedAt: at(0),
    }),
  }));

const propose = (
  database: Database,
  initial: ActionInitialState,
  proposer: VerifiedPrincipalContext = agentA,
  recordedAt = at(0),
): Promise<ActionRow> =>
  write(database, (context) => {
    const plan = storePlan(context, {
      access: database.access,
      plan: {
        principal:
          proposer.kind === 'human-session'
            ? { kind: 'human', id: proposer.humanId }
            : { kind: proposer.principalKind, id: proposer.principalId },
        workspaceId: 'default',
        effectType: 'exchange',
        envelope,
        digest: envelopeDigest,
        effectFacts,
        preview: { summary: 'buy 10' },
        executionPosture: 'verification_fixture',
        validUntil: at(900),
      },
      recordedAt,
    });
    return createActionRecord(context, {
      access: database.access,
      plan,
      principal: proposer,
      callerRequestId: 'propose-1',
      coverageCutoff: 0,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial,
      recordedAt,
    });
  });

const submitted = async (
  database: Database,
  action: ActionRow,
  fence: Fence,
): Promise<ActionAttempt> => {
  const claimed = await write(database, (context) =>
    claimAction(context, {
      access: database.access,
      actionId: action.record.id,
      admissionEpoch: fence.admissionEpoch,
      executionGeneration: fence.executionGeneration,
      instanceId: 'instance-1',
      recordedAt: at(2),
    }),
  );
  if (claimed.kind !== 'claimed') throw new Error(`expected a claim, received ${claimed.kind}`);
  const recorded = await write(database, (context) =>
    recordSubmissionAttempt(context, {
      access: database.access,
      actionId: action.record.id,
      claim: claimed.claim,
      authorization: mintSubmissionAuthorization(context, action.record.id),
      recordedAt: at(3),
    }),
  );
  if (recorded.kind !== 'recorded') {
    throw new Error(`expected a submission attempt, received ${recorded.kind}`);
  }
  return recorded.attempt;
};

const move = (database: Database, action: ActionRow, state: 'executing' | 'succeeded') =>
  write(database, (context) =>
    transitionAction(context, {
      access: database.access,
      actionId: action.record.id,
      expectedVersion: action.record.version,
      next: { state, terminalCause: null, pendingReason: null },
      recordedAt: at(4),
    }),
  );

const executing = async (
  database: Database,
  fence: Fence,
  recordedAt = at(0),
): Promise<{ readonly action: ActionRow; readonly attempt: ActionAttempt }> => {
  const proposed = await propose(database, scheduled, agentA, recordedAt);
  const attempt = await submitted(database, proposed, fence);
  return { action: await move(database, proposed, 'executing'), attempt };
};

const requestCancellation = (
  database: Database,
  action: ActionRow,
  requester: VerifiedPrincipalContext,
  recordedAt = at(10),
  actionId: unknown = action.record.id,
) =>
  write(database, (context) =>
    recordCancellationRequest(context, {
      access: database.access,
      actionId,
      requester,
      callerRequestId: 'cancel-1',
      recordedAt,
    }),
  );

const awaitingRequest = async (
  database: Database,
  action: ActionRow,
  recordedAt = at(10),
): Promise<CancellationRequest> => {
  const result = await requestCancellation(database, action, agentA, recordedAt);
  if (result.kind !== 'after_attempt') {
    throw new Error(`expected an after-attempt request, received ${result.kind}`);
  }
  return result.request;
};

const cancellationAttempt = async (
  database: Database,
  action: ActionRow,
  fence: Fence,
): Promise<ActionAttempt> => {
  const result = await write(database, (context) =>
    recordCancellationAttempt(context, {
      access: database.access,
      actionId: action.record.id,
      executionGeneration: fence.executionGeneration,
      recordedAt: at(11),
    }),
  );
  if (result.kind !== 'recorded') {
    throw new Error(`expected a cancellation attempt, received ${result.kind}`);
  }
  return result.attempt;
};

const markAttempt = (database: Database, request: CancellationRequest, attempt: ActionAttempt) =>
  write(database, (context) =>
    markCancellationAttemptRecorded(context, {
      access: database.access,
      requestId: request.id,
      attemptId: attempt.id,
      recordedAt: at(12),
    }),
  );

const resolve = (
  database: Database,
  request: CancellationRequest,
  outcome: CancellationRequestOutcome,
  recordedAt = at(13),
) =>
  write(database, (context) =>
    resolveCancellationRequest(context, {
      access: database.access,
      requestId: request.id,
      outcome,
      recordedAt,
    }),
  );

const attemptRecordedRequest = async (
  database: Database,
  action: ActionRow,
  fence: Fence,
  recordedAt = at(10),
): Promise<CancellationRequest> => {
  const request = await awaitingRequest(database, action, recordedAt);
  const attempt = await cancellationAttempt(database, action, fence);
  const marked = await markAttempt(database, request, attempt);
  if (marked.kind !== 'recorded') throw new Error('expected the attempt to be recorded');
  return marked.request;
};

const unresolved = (database: Database, action: ActionRow) =>
  read(database, (context) =>
    readUnresolvedCancellationRequest(context, {
      access: database.access,
      actionId: action.record.id,
    }),
  );

const listOpen = (database: Database) =>
  read(database, (context) => listOpenCancellationRequests(context, { access: database.access }));

const cancellationRows = (database: Database) =>
  read(database, (context) =>
    columnsOf(
      database.access.queryRows(
        context,
        'SELECT id, action_id, requester_kind, requester_id, state, attempt_id FROM stendar_actions_cancellation_requests ORDER BY created_at, id',
      ),
    ),
  );

const withdrawal = (database: Database, action: ActionRow, principal: VerifiedPrincipalContext) =>
  read(database, (context) =>
    checkWithdrawal(context, {
      access: database.access,
      principal,
      actionId: action.record.id,
    }),
  );

const setHold = (database: Database, held: boolean, expectedVersion: number, recordedAt = at(20)) =>
  write(database, (context) =>
    setRestartHold(context, {
      access: database.access,
      held,
      expectedVersion,
      humanId: 'human-owner',
      recordedAt,
      appendAudit: database.appendAudit,
    }),
  );

const readHold = (database: Database) =>
  read(database, (context) => readRestartHold(context, { access: database.access }));

const restartHoldAuditRows = (database: Database) =>
  read(database, (context) =>
    columnsOf(
      database.access.queryRows(
        context,
        "SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records WHERE event_type = 'action.restart-hold.set' ORDER BY ordinal",
      ),
    ).map((row) => ({
      scope: row.scope,
      eventType: row.event_type,
      actorId: row.actor_id,
      recordedAt: row.recorded_at,
      evidence: JSON.parse(String(row.evidence_json)) as unknown,
    })),
  );

const restartHoldRows = (database: Database) =>
  read(database, (context) =>
    columnsOf(
      database.access.queryRows(
        context,
        'SELECT held, version, set_by_human_id, recorded_at FROM stendar_actions_restart_hold',
      ),
    ),
  );

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('cancellation request authority', () => {
  it("an agent's cancellation of another agent's action is unknown and records no request", async () => {
    await withDatabase(async (database) => {
      const action = await propose(database, awaitingApproval, agentA);

      const result = await requestCancellation(database, action, agentB);

      expect(result).toEqual({ kind: 'unknown' });
      expect(await cancellationRows(database)).toEqual([]);
    });
  });

  it("a human session outside the action's workspace gets unknown and records no request", async () => {
    await withDatabase(async (database) => {
      const action = await propose(database, awaitingApproval, agentA);

      const result = await requestCancellation(database, action, otherWorkspaceHuman);

      expect(result).toEqual({ kind: 'unknown' });
      expect(await cancellationRows(database)).toEqual([]);
    });
  });

  it("a human session in the action's workspace may cancel an agent's action and is recorded as the requester", async () => {
    await withDatabase(async (database) => {
      const action = await propose(database, awaitingApproval, agentA);

      const result = await requestCancellation(database, action, human);

      expect(result.kind).toBe('before_attempt');
      expect(await cancellationRows(database)).toEqual([
        {
          id: matching.stringMatching(/^acr_[0-9a-f]{32}$/u),
          action_id: action.record.id,
          requester_kind: 'human',
          requester_id: 'human-owner',
          state: 'stopped_before_attempt',
          attempt_id: null,
        },
      ]);
    });
  });

  it('a malformed or nonexistent action ID is unknown and records no request', async () => {
    await withDatabase(async (database) => {
      const action = await propose(database, awaitingApproval, agentA);

      const malformed = await requestCancellation(database, action, human, at(10), 'not-an-id');
      const missing = await requestCancellation(database, action, human, at(10), `act_${hex('f')}`);

      expect([malformed, missing]).toEqual([{ kind: 'unknown' }, { kind: 'unknown' }]);
      expect(await cancellationRows(database)).toEqual([]);
    });
  });
});

describe('cancellation request lifecycle', () => {
  it('a request before any submission attempt stops the action before the attempt and leaves nothing open', async () => {
    await withDatabase(async (database) => {
      const action = await propose(database, scheduled, agentA);

      const result = await requestCancellation(database, action, agentA);

      expect(result).toEqual({
        kind: 'before_attempt',
        request: {
          id: matching.stringMatching(/^acr_[0-9a-f]{32}$/u),
          actionId: action.record.id,
          requesterKind: 'agent',
          requesterId: agentA.principalId,
          callerRequestId: 'cancel-1',
          state: 'stopped_before_attempt',
          attemptId: null,
          createdAt: at(10),
          updatedAt: at(10),
        },
      });
      expect(await listOpen(database)).toEqual([]);
    });
  });

  it('a request after the submission attempt awaits one cancellation attempt and a second request returns the open one', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);

      const first = await requestCancellation(database, action, agentA, at(10));
      const second = await requestCancellation(database, action, human, at(11));

      expect(first.kind).toBe('after_attempt');
      if (first.kind !== 'after_attempt') return;
      expect(first.request.state).toBe('awaiting_attempt');
      expect(first.request.attemptId).toBeNull();
      expect(second).toEqual({ kind: 'already_open', request: first.request });
      expect((await cancellationRows(database)).map((row) => row.id)).toEqual([first.request.id]);
    });
  });

  it('a cancellation of a succeeded action is terminal and records no request', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);
      const succeeded = await move(database, action, 'succeeded');

      const result = await requestCancellation(database, succeeded, agentA);

      expect(result).toEqual({ kind: 'terminal', action: succeeded });
      expect(await cancellationRows(database)).toEqual([]);
    });
  });

  it('recording the cancellation attempt moves an awaiting request to attempt_recorded with that attempt', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);
      const request = await awaitingRequest(database, action);
      const attempt = await cancellationAttempt(database, action, fence);

      const result = await markAttempt(database, request, attempt);

      expect(result).toEqual({
        kind: 'recorded',
        request: {
          ...request,
          state: 'attempt_recorded',
          attemptId: attempt.id,
          updatedAt: at(12),
        },
      });
    });
  });

  it("a submission attempt or another action's cancellation attempt cannot be recorded against a request", async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action, attempt: submission } = await executing(database, fence);
      const other = await executing(database, fence, at(1));
      const request = await awaitingRequest(database, action);
      const foreign = await cancellationAttempt(database, other.action, fence);

      const results = [
        await markAttempt(database, request, submission),
        await markAttempt(database, request, foreign),
      ];

      expect(results).toEqual([{ kind: 'not_eligible' }, { kind: 'not_eligible' }]);
      expect(await listOpen(database)).toEqual([request]);
    });
  });

  it('a pending outcome keeps the request open so a new request returns it', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);
      const recorded = await attemptRecordedRequest(database, action, fence);

      const resolved = await resolve(database, recorded, 'pending');
      const repeated = await requestCancellation(database, action, agentA, at(14));

      const pending = { ...recorded, state: 'pending', updatedAt: at(13) };
      expect(resolved).toEqual({ kind: 'resolved', request: pending });
      expect(repeated).toEqual({ kind: 'already_open', request: pending });
      expect(await listOpen(database)).toEqual([pending]);
    });
  });

  it('a confirmed outcome closes the request so it is no longer listed and a new request may open', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);
      const recorded = await attemptRecordedRequest(database, action, fence);
      await resolve(database, recorded, 'pending');

      const resolved = await resolve(database, recorded, 'confirmed', at(15));
      const listed = await listOpen(database);
      const next = await requestCancellation(database, action, agentA, at(16));

      expect(resolved).toEqual({
        kind: 'resolved',
        request: { ...recorded, state: 'confirmed', updatedAt: at(15) },
      });
      expect(listed).toEqual([]);
      expect(next.kind).toBe('after_attempt');
    });
  });

  it('a request still awaiting its cancellation attempt resolves too_late without an attempt and leaves nothing open', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);
      const request = await awaitingRequest(database, action);

      const result = await resolve(database, request, 'too_late');

      expect(result).toEqual({
        kind: 'resolved',
        request: { ...request, state: 'too_late', attemptId: null, updatedAt: at(13) },
      });
      expect(await listOpen(database)).toEqual([]);
    });
  });

  it('an ambiguous request settles confirmed when later evidence resolves it', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);
      const recorded = await attemptRecordedRequest(database, action, fence);
      await resolve(database, recorded, 'ambiguous');

      const settled = await resolve(database, recorded, 'confirmed', at(15));

      expect(settled).toEqual({
        kind: 'resolved',
        request: { ...recorded, state: 'confirmed', updatedAt: at(15) },
      });
    });
  });

  it('a confirmed or too_late request cannot be resolved again, except that conflicting answers make an attempted one ambiguous', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const confirmedAction = (await executing(database, fence, at(0))).action;
      const tooLateAction = (await executing(database, fence, at(1))).action;
      const confirmed = await attemptRecordedRequest(database, confirmedAction, fence);
      const tooLate = await awaitingRequest(database, tooLateAction, at(20));
      await resolve(database, confirmed, 'confirmed');
      await resolve(database, tooLate, 'too_late');

      const results = [
        await resolve(database, confirmed, 'rejected', at(30)),
        await resolve(database, tooLate, 'confirmed', at(31)),
        await resolve(database, tooLate, 'ambiguous', at(32)),
        await resolve(database, confirmed, 'ambiguous', at(33)),
      ];

      expect(results).toEqual([
        { kind: 'not_eligible' },
        { kind: 'not_eligible' },
        { kind: 'not_eligible' },
        {
          kind: 'resolved',
          request: { ...confirmed, state: 'ambiguous', updatedAt: at(33) },
        },
      ]);
      expect((await cancellationRows(database)).map((row) => row.state)).toEqual([
        'ambiguous',
        'too_late',
      ]);
    });
  });

  it("an action's unresolved request is its newest awaiting, recorded, pending, or ambiguous request and none once all are resolved", async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);
      const older = await attemptRecordedRequest(database, action, fence, at(10));
      await resolve(database, older, 'ambiguous', at(13));
      const ambiguous = { ...older, state: 'ambiguous', updatedAt: at(13) };
      const onlyAmbiguous = await unresolved(database, action);
      const newer = await awaitingRequest(database, action, at(20));

      const newest = await unresolved(database, action);
      await resolve(database, newer, 'too_late', at(21));
      await resolve(database, older, 'confirmed', at(22));
      const none = await unresolved(database, action);

      expect(onlyAmbiguous).toEqual(ambiguous);
      expect(newest).toEqual(newer);
      expect(none).toBeNull();
    });
  });

  it('open requests list only those awaiting an attempt or pending, oldest first', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const awaiting = (await executing(database, fence, at(0))).action;
      const pending = (await executing(database, fence, at(1))).action;
      const inFlight = (await executing(database, fence, at(2))).action;
      const closed = (await executing(database, fence, at(3))).action;
      const awaitingRequestRow = await awaitingRequest(database, awaiting, at(30));
      const pendingRecorded = await attemptRecordedRequest(database, pending, fence, at(20));
      await attemptRecordedRequest(database, inFlight, fence, at(21));
      const closedRecorded = await attemptRecordedRequest(database, closed, fence, at(22));
      await resolve(database, pendingRecorded, 'pending', at(40));
      await resolve(database, closedRecorded, 'ambiguous', at(41));

      const listed = await listOpen(database);

      expect(listed.map((request) => [request.actionId, request.state])).toEqual([
        [pending.record.id, 'pending'],
        [awaiting.record.id, 'awaiting_attempt'],
      ]);
      expect(listed[1]).toEqual(awaitingRequestRow);
    });
  });
});

describe('creator withdrawal eligibility', () => {
  it('the creator may withdraw an action awaiting approval and the check writes nothing', async () => {
    await withDatabase(async (database) => {
      const action = await propose(database, awaitingApproval, agentA);

      const result = await withdrawal(database, action, agentA);

      expect(result).toEqual({ kind: 'allowed', action });
      expect(
        await read(database, (context) =>
          columnsOf(
            database.access.queryRows(
              context,
              'SELECT version FROM stendar_actions_records WHERE id = ?',
              [action.record.id],
            ),
          ),
        ),
      ).toEqual([{ version: 1 }]);
      expect(await cancellationRows(database)).toEqual([]);
    });
  });

  it('any principal other than the creator gets unknown, including a human in the workspace', async () => {
    await withDatabase(async (database) => {
      const action = await propose(database, awaitingApproval, agentA);

      const results = [
        await withdrawal(database, action, agentB),
        await withdrawal(database, action, human),
      ];

      expect(results).toEqual([{ kind: 'unknown' }, { kind: 'unknown' }]);
    });
  });

  it('a scheduled action is withdrawable only until its submission attempt is recorded', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const action = await propose(database, scheduled, agentA);

      const before = await withdrawal(database, action, agentA);
      await submitted(database, action, fence);
      const after = await withdrawal(database, action, agentA);

      expect(before).toEqual({ kind: 'allowed', action });
      expect(after).toEqual({ kind: 'not_withdrawable', action });
    });
  });

  it('an executing action is not withdrawable', async () => {
    await withDatabase(async (database) => {
      const fence = await startInstance(database);
      const { action } = await executing(database, fence);

      const result = await withdrawal(database, action, agentA);

      expect(result).toEqual({ kind: 'not_withdrawable', action });
    });
  });
});

describe('restart hold', () => {
  it('with no stored hold the hold reads as not held at version 0', async () => {
    await withDatabase(async (database) => {
      expect(await readHold(database)).toEqual({ held: false, version: 0 });
    });
  });

  it('setting the hold twice with current versions yields versions 1 and 2 and one audit record each in the default workspace', async () => {
    await withDatabase(async (database) => {
      const first = await setHold(database, true, 0, at(20));
      const second = await setHold(database, false, 1, at(21));

      expect([first, second]).toEqual([
        { kind: 'set', hold: { held: true, version: 1 } },
        { kind: 'set', hold: { held: false, version: 2 } },
      ]);
      expect(await readHold(database)).toEqual({ held: false, version: 2 });
      expect(await restartHoldAuditRows(database)).toEqual([
        {
          scope: 'default',
          eventType: 'action.restart-hold.set',
          actorId: 'human-owner',
          recordedAt: at(20),
          evidence: {
            held: true,
            version: 1,
            stendarAttribution: { actorId: 'human-owner', subjectCredentialIds: [] },
          },
        },
        {
          scope: 'default',
          eventType: 'action.restart-hold.set',
          actorId: 'human-owner',
          recordedAt: at(21),
          evidence: {
            held: false,
            version: 2,
            stendarAttribution: { actorId: 'human-owner', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it('a stale expected version returns version_conflict with the current hold and writes no audit', async () => {
    await withDatabase(async (database) => {
      await setHold(database, true, 0, at(20));

      const stale = await setHold(database, false, 0, at(21));

      expect(stale).toEqual({ kind: 'version_conflict', hold: { held: true, version: 1 } });
      expect(await restartHoldRows(database)).toEqual([
        { held: 1, version: 1, set_by_human_id: 'human-owner', recorded_at: at(20) },
      ]);
      expect((await restartHoldAuditRows(database)).length).toBe(1);
    });
  });

  it('a storage fault at the audit append leaves neither the hold row nor an audit record', async () => {
    await withDatabase(async (database) => {
      await Effect.runPromise(
        database.resource.write((context) =>
          Effect.sync(() =>
            database.resource
              .writeTransaction(context)
              .execute(
                "CREATE TRIGGER restart_hold_audit_fault BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
              ),
          ),
        ),
      );

      const exit = await writeExit(database, (context) =>
        setRestartHold(context, {
          access: database.access,
          held: true,
          expectedVersion: 0,
          humanId: 'human-owner',
          recordedAt: at(20),
          appendAudit: database.appendAudit,
        }),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      expect(await restartHoldRows(database)).toEqual([]);
      expect(await restartHoldAuditRows(database)).toEqual([]);
      expect(await readHold(database)).toEqual({ held: false, version: 0 });
    });
  });
});
