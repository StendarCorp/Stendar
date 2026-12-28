import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIONS_PERSISTENCE_DEFINITIONS,
  createActionRecord,
  createActionsOwner,
  insertIdempotencyBinding,
  listNonTerminalActions,
  readActionVersion,
  storePlan,
  toActionRecordOutput,
  transitionAction,
  type ActionInitialState,
  type ActionRow,
  type ActionTransition,
  type ActionsPersistenceAccess,
} from '@stendar/control/actions/assembly';
import {
  ActionFinancialResultSchema,
  ActionMoveRejected,
  ActionPlanCallerRejected,
  ActionVersionConflict,
  ActionsReadInputError,
  attemptId,
  cancellationRequestId,
  type ActionAttempt,
  type ActionId,
  type ActionState,
  type IdempotencyBinding,
} from '@stendar/control/actions';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import type { TransactionContext } from '@stendar/control/resources';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import { EMERGENCY_TABLE_STATEMENTS } from './support/emergency-tables.js';
import { matching } from '../../tests/matchers.js';
import { columnsOf } from './support/stored-columns.js';

const directories: string[] = [];
const hex = (digit: string): string => digit.repeat(32);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
const withdrawalKey = ['withdraw', 'key', '1'].join('-');

const agentPrincipal = (digit: string, workspaceId = 'default') =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: `nhp_${hex(digit)}`,
    principalKind: 'agent',
    credentialId: `ncr_${hex(digit)}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId,
    scopes: ['actions:read'],
  });

const humanPrincipal = (workspaceId: string) =>
  HumanSessionPrincipalContextSchema.parse({
    kind: 'human-session',
    humanId: 'human-owner',
    authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
    runtimeInstanceId: 'runtime-1',
    sessionId: 'session-1',
    authenticatedAt: '2026-10-08T11:00:00.000Z',
    authorityEpoch: 1,
    workspaceId,
    scopes: [],
  });

const agentA = agentPrincipal('1');
const agentB = agentPrincipal('2');
const human = humanPrincipal('default');
const otherWorkspaceHuman = humanPrincipal('other');

const baseTime = Date.parse('2026-10-08T12:00:00.000Z');
const at = (seconds: number): string => new Date(baseTime + seconds * 1_000).toISOString();

const internalSentinel = 'internal-sentinel-7f3a';
const envelope = { side: 'buy', quantity: '10', note: internalSentinel };
const envelopeDigest = sha256(`{"note":"${internalSentinel}","quantity":"10","side":"buy"}`);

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

const awaitingApproval: ActionInitialState = {
  state: 'awaiting_approval',
  terminalCause: null,
  pendingReason: null,
  coverage: { kind: 'human_approval' },
};

const accessFor = (resource: SqliteTestDatabase): ActionsPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

interface Database {
  readonly resource: SqliteTestDatabase;
  readonly access: ActionsPersistenceAccess;
}

const withDatabase = async <A>(operation: (database: Database) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-actions-records-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
        const access = accessFor(resource);
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of ACTIONS_PERSISTENCE_DEFINITIONS) {
              access.execute(context, definition.createStatement);
            }
            for (const statement of EMERGENCY_TABLE_STATEMENTS) access.execute(context, statement);
          }),
        );
        return yield* Effect.promise(() => operation({ resource, access }));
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

const ownerPrincipal = (principal: VerifiedPrincipalContext) =>
  principal.kind === 'human-session'
    ? { kind: 'human' as const, id: principal.humanId }
    : { kind: principal.principalKind, id: principal.principalId };

interface ProposalInput {
  readonly principal?: VerifiedPrincipalContext;
  readonly initial?: ActionInitialState;
  readonly recordedAt?: string;
  readonly explanation?: ActionRow['explanation'];
}

const proposeIn = (
  context: TransactionContext,
  database: Database,
  input: ProposalInput,
): ActionRow => {
  const principal = input.principal ?? agentA;
  const recordedAt = input.recordedAt ?? at(0);
  const plan = storePlan(context, {
    access: database.access,
    plan: {
      principal: ownerPrincipal(principal),
      workspaceId: principal.workspaceId,
      effectType: 'exchange',
      envelope,
      digest: envelopeDigest,
      effectFacts: { ...effectFacts, workspaceId: principal.workspaceId },
      preview: { summary: internalSentinel },
      executionPosture: 'verification_fixture',
      validUntil: new Date(Date.parse(recordedAt) + 900_000).toISOString(),
    },
    recordedAt,
  });
  return createActionRecord(context, {
    access: database.access,
    plan,
    principal,
    callerRequestId: 'request-1',
    coverageCutoff: 0,
    acceptedPolicyRevision: 1,
    explanation: input.explanation ?? null,
    initial: input.initial ?? awaitingApproval,
    recordedAt,
  });
};

const propose = (database: Database, input: ProposalInput = {}): Promise<ActionRow> =>
  write(database, (context) => proposeIn(context, database, input));

const attemptScheduledFromPlan = async (
  database: Database,
  input: {
    readonly caller: VerifiedPrincipalContext;
    readonly planPrincipal: VerifiedPrincipalContext;
    readonly workspaceId: string;
    readonly callerRequestId: string;
  },
) => {
  const recordedAt = at(0);
  const plan = await write(database, (context) =>
    storePlan(context, {
      access: database.access,
      plan: {
        principal: ownerPrincipal(input.planPrincipal),
        workspaceId: input.workspaceId,
        effectType: 'exchange',
        envelope,
        digest: envelopeDigest,
        effectFacts: { ...effectFacts, workspaceId: input.workspaceId },
        preview: { summary: internalSentinel },
        executionPosture: 'verification_fixture',
        validUntil: new Date(Date.parse(recordedAt) + 900_000).toISOString(),
      },
      recordedAt,
    }),
  );
  const rejected = await failure(database, (context) =>
    createActionRecord(context, {
      access: database.access,
      plan,
      principal: input.caller,
      callerRequestId: input.callerRequestId,
      coverageCutoff: 0,
      acceptedPolicyRevision: 1,
      explanation: null,
      initial: {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'policy_allow' },
      },
      recordedAt,
    }),
  );
  const pending = await read(database, (context) =>
    listNonTerminalActions(context, { access: database.access }),
  );
  return { rejected, planId: plan.id, actionTotal: await actionCount(database), pending };
};

const transition = (
  database: Database,
  action: ActionId,
  expectedVersion: number,
  next: ActionTransition,
  recordedAt: string = at(60),
) =>
  write(database, (context) =>
    transitionAction(context, {
      access: database.access,
      actionId: action,
      expectedVersion,
      next,
      recordedAt,
    }),
  );

const scheduled: ActionTransition = {
  state: 'scheduled',
  terminalCause: null,
  pendingReason: null,
};
const executing: ActionTransition = {
  state: 'executing',
  terminalCause: null,
  pendingReason: null,
};
const succeeded: ActionTransition = {
  state: 'succeeded',
  terminalCause: null,
  pendingReason: null,
  financialResult: ActionFinancialResultSchema.parse({
    filledQuantity: '10',
    unfilledQuantity: '0',
    incurredFees: '0.5',
  }),
  objectiveMet: true,
};

const storedVersion = (database: Database, action: ActionId) =>
  read(database, (context) =>
    readActionVersion(context, { access: database.access, actionId: action }),
  );

const actionCount = (database: Database) =>
  read(
    database,
    (context) =>
      columnsOf(
        database.access.queryRows(context, 'SELECT count(*) AS total FROM stendar_actions_records'),
      )[0]?.total,
  );

const ownerFor = (database: Database) =>
  createActionsOwner({ resource: database.resource, access: database.access });

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('actions records versions', () => {
  it('each transition advances the version by one and stores the moved state', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      const second = await transition(database, created.record.id, 1, scheduled);
      const third = await transition(database, created.record.id, 2, executing);
      const fourth = await transition(database, created.record.id, 3, succeeded);

      expect([created.record.version, second.record.version, third.record.version]).toEqual([
        1, 2, 3,
      ]);
      expect(fourth.record).toMatchObject({
        version: 4,
        state: 'succeeded',
        financialResult: { filledQuantity: '10', unfilledQuantity: '0', incurredFees: '0.5' },
        objectiveMet: true,
      });
      expect([created, second, third].map((action) => action.record.state)).toEqual([
        'awaiting_approval',
        'scheduled',
        'executing',
      ]);
      expect(await storedVersion(database, created.record.id)).toBe(4);
    });
  });

  it('a transition from a stale expected version throws ActionVersionConflict and writes nothing', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      await transition(database, created.record.id, 1, scheduled);

      const stale = await failure(database, (context) =>
        transitionAction(context, {
          access: database.access,
          actionId: created.record.id,
          expectedVersion: 1,
          next: {
            state: 'cancelled',
            terminalCause: 'cancellation_requested',
            pendingReason: null,
          },
          recordedAt: at(120),
        }),
      );

      expect(stale).toBeInstanceOf(ActionVersionConflict);
      expect(stale).toMatchObject({ expectedVersion: 1, actualVersion: 2 });
      expect(await storedVersion(database, created.record.id)).toBe(2);
    });
  });

  it('concurrent transitions from the same version commit exactly one writer', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      const attempt = (next: ActionTransition) =>
        attemptWrite(database, (context) =>
          transitionAction(context, {
            access: database.access,
            actionId: created.record.id,
            expectedVersion: 1,
            next,
            recordedAt: at(60),
          }),
        );

      const results = await Promise.all([
        attempt(scheduled),
        attempt({ state: 'cancelled', terminalCause: 'requester_withdrawn', pendingReason: null }),
      ]);

      expect(results.filter((result) => result._tag === 'Success')).toHaveLength(1);
      const losers = results.flatMap((result) =>
        result._tag === 'Failure' ? [result.failure] : [],
      );
      expect(losers).toHaveLength(1);
      expect(losers[0]).toBeInstanceOf(ActionVersionConflict);
      expect(await storedVersion(database, created.record.id)).toBe(2);
    });
  });
});

describe('actions records allowed moves', () => {
  it('a move out of a terminal state throws ActionMoveRejected and writes nothing', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      await transition(database, created.record.id, 1, scheduled);
      await transition(database, created.record.id, 2, executing);
      await transition(database, created.record.id, 3, succeeded);

      const rejected = await failure(database, (context) =>
        transitionAction(context, {
          access: database.access,
          actionId: created.record.id,
          expectedVersion: 4,
          next: executing,
          recordedAt: at(240),
        }),
      );

      expect(rejected).toBeInstanceOf(ActionMoveRejected);
      expect(rejected).toMatchObject({ from: 'succeeded', to: 'executing', reason: 'state_move' });
      expect(await storedVersion(database, created.record.id)).toBe(4);
    });
  });

  it('a denial without a terminal cause throws ActionMoveRejected and writes nothing', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);

      const rejected = await failure(database, (context) =>
        transitionAction(context, {
          access: database.access,
          actionId: created.record.id,
          expectedVersion: 1,
          next: { state: 'denied', terminalCause: null, pendingReason: null },
          recordedAt: at(60),
        }),
      );

      expect(rejected).toBeInstanceOf(ActionMoveRejected);
      expect(rejected).toMatchObject({ to: 'denied', reason: 'terminal_cause' });
      expect(await storedVersion(database, created.record.id)).toBe(1);
    });
  });

  it('creating a record with an inconsistent initial cause or pending reason writes nothing', async () => {
    await withDatabase(async (database) => {
      const deniedWithoutCause = await failure(database, (context) =>
        proposeIn(context, database, {
          initial: {
            state: 'denied',
            terminalCause: null,
            pendingReason: null,
            coverage: { kind: 'pending_selection' },
          },
        }),
      );
      const scheduledWithPendingReason = await failure(database, (context) =>
        proposeIn(context, database, {
          initial: {
            state: 'scheduled',
            terminalCause: null,
            pendingReason: 'approval_destination_unavailable',
            coverage: { kind: 'policy_allow' },
          },
        }),
      );

      expect(deniedWithoutCause).toBeInstanceOf(ActionMoveRejected);
      expect(deniedWithoutCause).toMatchObject({
        from: null,
        to: 'denied',
        reason: 'terminal_cause',
      });
      expect(scheduledWithPendingReason).toBeInstanceOf(ActionMoveRejected);
      expect(scheduledWithPendingReason).toMatchObject({
        from: null,
        to: 'scheduled',
        reason: 'pending_reason',
      });
      expect(await actionCount(database)).toBe(0);
    });
  });

  it('omitted replacements keep stored values and explicit nulls clear them', async () => {
    await withDatabase(async (database) => {
      const blocker = { code: 'ROUTE_PENDING', message: 'awaiting a route', details: {} };
      const created = await propose(database, { initial: { ...awaitingApproval, blocker } });

      const pending = await transition(database, created.record.id, 1, {
        state: 'awaiting_approval',
        terminalCause: null,
        pendingReason: 'approval_destination_unavailable',
      });
      const approved = await transition(database, created.record.id, 2, {
        ...scheduled,
        blocker: null,
        approvalValidity: { kind: 'no_expiry' },
      });

      expect(pending.blocker).toEqual(blocker);
      expect(pending.record.coverage).toEqual({ kind: 'human_approval' });
      expect(pending.record.pendingReason).toBe('approval_destination_unavailable');
      expect(approved.blocker).toBeNull();
      expect(approved.approvalValidity).toEqual({ kind: 'no_expiry' });
      expect(approved.record.coverage).toEqual({ kind: 'human_approval' });
    });
  });
});

describe('actions records scoped reads', () => {
  it('a credential bound to one workspace cannot commit a scheduled action into another workspace', async () => {
    await withDatabase(async (database) => {
      const caller = agentPrincipal('1', 'workspace-a');
      const result = await attemptScheduledFromPlan(database, {
        caller,
        planPrincipal: caller,
        workspaceId: 'workspace-b',
        callerRequestId: 'request-cross-workspace',
      });

      expect(result.rejected).toBeInstanceOf(ActionPlanCallerRejected);
      expect(result.rejected).toMatchObject({ planId: result.planId });
      expect(result.actionTotal).toBe(0);
      expect(result.pending).toEqual([]);
    });
  });

  it('a credential cannot commit a scheduled action from another principal plan', async () => {
    await withDatabase(async (database) => {
      const result = await attemptScheduledFromPlan(database, {
        caller: agentPrincipal('1', 'workspace-a'),
        planPrincipal: agentPrincipal('2', 'workspace-a'),
        workspaceId: 'workspace-a',
        callerRequestId: 'request-other-principal',
      });

      expect(result.rejected).toBeInstanceOf(ActionPlanCallerRejected);
      expect(result.rejected).toMatchObject({ planId: result.planId });
      expect(result.actionTotal).toBe(0);
      expect(result.pending).toEqual([]);
    });
  });

  it('an agent reading another agent action gets the same unknown result as a random identifier', async () => {
    await withDatabase(async (database) => {
      const owned = await propose(database, { principal: agentB });
      const owner = ownerFor(database);

      const foreign = await Effect.runPromise(owner.read(agentA, owned.record.id));
      const random = await Effect.runPromise(owner.read(agentA, `act_${hex('9')}`));
      const malformed = await Effect.runPromise(owner.read(agentA, 'not-an-action'));

      expect(foreign).toEqual({ kind: 'unknown' });
      expect(foreign).toEqual(random);
      expect(foreign).toEqual(malformed);
      expect(await Effect.runPromise(owner.read(agentB, owned.record.id))).toMatchObject({
        kind: 'visible',
        action: { record: { id: owned.record.id } },
      });
    });
  });

  it('a human session reads every action in its workspace and none in another workspace', async () => {
    await withDatabase(async (database) => {
      const first = await propose(database, { principal: agentA });
      const second = await propose(database, { principal: agentB });
      const owner = ownerFor(database);

      const visible = await Promise.all(
        [first, second].map((action) => Effect.runPromise(owner.read(human, action.record.id))),
      );
      const elsewhere = await Effect.runPromise(owner.read(otherWorkspaceHuman, first.record.id));

      expect(visible.map((result) => result.kind)).toEqual(['visible', 'visible']);
      expect(elsewhere).toEqual({ kind: 'unknown' });
    });
  });

  it('an agent lists only its own actions while the human lists both', async () => {
    await withDatabase(async (database) => {
      const own = await propose(database, { principal: agentA, recordedAt: at(0) });
      const foreign = await propose(database, { principal: agentB, recordedAt: at(1) });
      const owner = ownerFor(database);

      const agentPage = await Effect.runPromise(owner.list(agentA, { cursor: null }));
      const humanPage = await Effect.runPromise(owner.list(human, { cursor: null }));

      if (agentPage.kind !== 'listed' || humanPage.kind !== 'listed') {
        throw new Error('expected listed pages');
      }
      expect(agentPage.actions.map((action) => action.record.id)).toEqual([own.record.id]);
      expect(humanPage.actions.map((action) => action.record.id)).toEqual([
        foreign.record.id,
        own.record.id,
      ]);
    });
  });

  it('counts reconciliation targets beyond a page within the workspace and principal kind', async () => {
    await withDatabase(async (database) => {
      const automation = NonHumanCredentialPrincipalContextSchema.parse({
        ...agentA,
        principalKind: 'automation',
      });
      const start = async (principal: VerifiedPrincipalContext) => {
        const { record } = await propose(database, { principal });
        await transition(database, record.id, 1, scheduled);
        await transition(database, record.id, 2, executing);
      };
      for (let i = 0; i < 101; i += 1) await start(agentA);
      await start(automation);
      await start(agentPrincipal('1', 'other'));
      const owner = ownerFor(database);
      const count = (principal: VerifiedPrincipalContext) =>
        Effect.runPromise(owner.countAwaitingReconciliation(principal));
      expect(await count(agentA)).toBe(101);
      expect(await count(agentB)).toBe(0);
      expect(await count(automation)).toBe(1);
      expect(await count(human)).toBe(102);
      expect(await count(otherWorkspaceHuman)).toBe(1);
    });
  });

  it('listing pages newest first with a default page of fifty and a continuation cursor', async () => {
    await withDatabase(async (database) => {
      const created: ActionId[] = [];
      for (let second = 0; second < 51; second += 1) {
        created.push((await propose(database, { recordedAt: at(second) })).record.id);
      }
      const owner = ownerFor(database);

      const first = await Effect.runPromise(owner.list(agentA, { cursor: null }));
      if (first.kind !== 'listed' || first.nextCursor === null) {
        throw new Error('expected a first page with a continuation');
      }
      const rest = await Effect.runPromise(owner.list(agentA, { cursor: first.nextCursor }));

      const newestFirst = [...created].reverse();
      expect(first.actions.map((action) => action.record.id)).toEqual(newestFirst.slice(0, 50));
      expect(rest).toEqual({
        kind: 'listed',
        actions: [
          matching.objectContaining({ record: matching.objectContaining({ id: created[0] }) }),
        ],
        nextCursor: null,
      });
    });
  });

  it('actions created at the same instant page by identifier, highest first', async () => {
    await withDatabase(async (database) => {
      const one = await propose(database, { recordedAt: at(5) });
      const two = await propose(database, { recordedAt: at(5) });
      const owner = ownerFor(database);
      const [higher, lower] = one.record.id > two.record.id ? [one, two] : [two, one];

      const first = await Effect.runPromise(owner.list(agentA, { cursor: null, limit: 1 }));
      if (first.kind !== 'listed') throw new Error('expected a listed page');
      const second = await Effect.runPromise(
        owner.list(agentA, { cursor: first.nextCursor, limit: 1 }),
      );
      if (second.kind !== 'listed') throw new Error('expected a listed page');

      expect(first.actions.map((action) => action.record.id)).toEqual([higher.record.id]);
      expect(second.actions.map((action) => action.record.id)).toEqual([lower.record.id]);
      expect(second.nextCursor).toBeNull();
    });
  });

  it('page limits outside one to one hundred are invalid requests', async () => {
    await withDatabase(async (database) => {
      await propose(database);
      const owner = ownerFor(database);
      const list = (limit: number) =>
        Effect.runPromise(owner.list(agentA, { cursor: null, limit }));

      expect(await list(0)).toEqual({ kind: 'invalid-request' });
      expect(await list(101)).toEqual({ kind: 'invalid-request' });
      expect(await list(1.5)).toEqual({ kind: 'invalid-request' });
      expect((await list(100)).kind).toBe('listed');
      expect((await list(1)).kind).toBe('listed');
    });
  });

  it('a cursor issued to one principal is an invalid request for any other principal', async () => {
    await withDatabase(async (database) => {
      await propose(database, { recordedAt: at(0) });
      await propose(database, { recordedAt: at(1) });
      const owner = ownerFor(database);
      const first = await Effect.runPromise(owner.list(agentA, { cursor: null, limit: 1 }));
      if (first.kind !== 'listed' || first.nextCursor === null) {
        throw new Error('expected a continuation cursor');
      }

      expect(
        await Effect.runPromise(owner.list(agentB, { cursor: first.nextCursor, limit: 1 })),
      ).toEqual({ kind: 'invalid-request' });
      expect(
        await Effect.runPromise(owner.list(human, { cursor: first.nextCursor, limit: 1 })),
      ).toEqual({ kind: 'invalid-request' });
    });
  });

  it('a states filter lists only matching actions and its cursor is invalid under another filter', async () => {
    await withDatabase(async (database) => {
      const scheduledInitial = {
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'policy_allow' },
      } as const;
      const older = await propose(database, { recordedAt: at(0), initial: scheduledInitial });
      await propose(database, { recordedAt: at(1) });
      const newer = await propose(database, { recordedAt: at(2), initial: scheduledInitial });
      const owner = ownerFor(database);

      const first = await Effect.runPromise(
        owner.list(agentA, { cursor: null, limit: 1, states: ['scheduled'] }),
      );
      if (first.kind !== 'listed' || first.nextCursor === null) {
        throw new Error('expected a filtered page with a continuation');
      }
      const rest = await Effect.runPromise(
        owner.list(agentA, { cursor: first.nextCursor, limit: 1, states: ['scheduled'] }),
      );

      expect(first.actions.map((action) => action.record.id)).toEqual([newer.record.id]);
      expect(rest).toMatchObject({
        kind: 'listed',
        actions: [{ record: { id: older.record.id } }],
        nextCursor: null,
      });
      expect(
        await Effect.runPromise(owner.list(agentA, { cursor: first.nextCursor, limit: 1 })),
      ).toEqual({ kind: 'invalid-request' });
      expect(
        await Effect.runPromise(
          owner.list(agentA, {
            cursor: first.nextCursor,
            limit: 1,
            states: ['scheduled', 'awaiting_approval'],
          }),
        ),
      ).toEqual({ kind: 'invalid-request' });
    });
  });

  it('an empty or repeated states filter is an invalid request', async () => {
    await withDatabase(async (database) => {
      await propose(database);
      const owner = ownerFor(database);
      const list = (states: readonly ActionState[]) =>
        Effect.runPromise(owner.list(agentA, { cursor: null, states }));

      expect(await list([])).toEqual({ kind: 'invalid-request' });
      expect(await list(['scheduled', 'scheduled'])).toEqual({ kind: 'invalid-request' });
    });
  });
});

describe('actions records recovery and worker reads', () => {
  const proposeContractDigest = 'c'.repeat(64);

  const bind = (
    database: Database,
    input: {
      readonly action: ActionId;
      readonly operationId: string;
      readonly operationContractDigest: string;
      readonly idempotencyKey: string;
    },
  ) =>
    write(database, (context) =>
      insertIdempotencyBinding(context, {
        access: database.access,
        binding: {
          principal: ownerPrincipal(agentA),
          workspaceId: 'default',
          operationId: input.operationId,
          operationContractDigest: input.operationContractDigest,
          idempotencyKey: input.idempotencyKey,
          intentDigest: envelopeDigest,
          target: { kind: 'action', id: input.action },
          callerRequestId: 'request-1',
          createdAt: at(0),
        },
      }),
    );

  it('recovery by operation and key returns the proposed action and its current version, with no contract digest to match', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      await bind(database, {
        action: created.record.id,
        operationId: 'action.propose',
        operationContractDigest: proposeContractDigest,
        idempotencyKey: 'proposal-key-1',
      });
      await transition(database, created.record.id, 1, scheduled);

      const recovered = await Effect.runPromise(
        ownerFor(database).recover({
          principal: agentA,
          body: { operationId: 'action.propose', idempotencyKey: 'proposal-key-1' },
        }),
      );

      expect(recovered).toEqual({ kind: 'recovered', actionId: created.record.id, version: 2 });
    });
  });

  it('recovery by a withdrawal binding returns the action under action.withdraw', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      const withdrawContractDigest = 'd'.repeat(64);
      await bind(database, {
        action: created.record.id,
        operationId: 'action.withdraw',
        operationContractDigest: withdrawContractDigest,
        idempotencyKey: withdrawalKey,
      });

      const recovered = await Effect.runPromise(
        ownerFor(database).recover({
          principal: agentA,
          body: { operationId: 'action.withdraw', idempotencyKey: withdrawalKey },
        }),
      );

      expect(recovered).toEqual({ kind: 'recovered', actionId: created.record.id, version: 1 });
    });
  });

  it('recovery returns unknown for another principal or an operation the binding does not name', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      const withdrawContractDigest = 'd'.repeat(64);
      await bind(database, {
        action: created.record.id,
        operationId: 'action.propose',
        operationContractDigest: proposeContractDigest,
        idempotencyKey: 'proposal-key-1',
      });
      await bind(database, {
        action: created.record.id,
        operationId: 'action.withdraw',
        operationContractDigest: withdrawContractDigest,
        idempotencyKey: withdrawalKey,
      });
      const owner = ownerFor(database);
      const recover = (principal: unknown, body: unknown) =>
        Effect.runPromise(owner.recover({ principal, body }));

      const results = await Promise.all([
        recover(agentB, { operationId: 'action.propose', idempotencyKey: 'proposal-key-1' }),
        recover(agentA, { operationId: 'action.propose', idempotencyKey: withdrawalKey }),
        recover(agentA, { operationId: 'action.withdraw', idempotencyKey: 'proposal-key-1' }),
        recover(agentA, {
          operationId: 'authority.control-change.create',
          idempotencyKey: 'proposal-key-1',
        }),
      ]);

      expect(results).toEqual([
        { kind: 'unknown' },
        { kind: 'unknown' },
        { kind: 'unknown' },
        { kind: 'unknown' },
      ]);
    });
  });

  it('recovery fails as stored-fact corruption, never unknown, when a binding names a record kind its operation cannot make', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      const bindTarget = (
        operationId: string,
        idempotencyKey: string,
        target: IdempotencyBinding['target'],
      ) =>
        write(database, (context) =>
          insertIdempotencyBinding(context, {
            access: database.access,
            binding: {
              principal: ownerPrincipal(agentA),
              workspaceId: 'default',
              operationId,
              operationContractDigest: proposeContractDigest,
              idempotencyKey,
              intentDigest: envelopeDigest,
              target,
              callerRequestId: 'request-1',
              createdAt: at(0),
            },
          }),
        );
      await bindTarget('action.propose', 'corrupt-propose-key', {
        kind: 'cancellation_request',
        id: cancellationRequestId(`acr_${hex('7')}`),
      });
      await bindTarget('action.cancel', 'corrupt-cancel-key', {
        kind: 'action',
        id: created.record.id,
      });
      const owner = ownerFor(database);
      const recover = (operationId: string, idempotencyKey: string) =>
        Effect.runPromise(
          owner.recover({ principal: agentA, body: { operationId, idempotencyKey } }),
        );

      await expect(recover('action.propose', 'corrupt-propose-key')).rejects.toMatchObject({
        _tag: 'ActionsStoredFactError',
        fact: 'idempotency_binding',
        id: 'corrupt-propose-key',
      });
      await expect(recover('action.cancel', 'corrupt-cancel-key')).rejects.toMatchObject({
        _tag: 'ActionsStoredFactError',
        fact: 'idempotency_binding',
        id: 'corrupt-cancel-key',
      });
    });
  });

  it('the worker list holds every non-terminal action oldest first', async () => {
    await withDatabase(async (database) => {
      const executingAction = await propose(database, { recordedAt: at(0) });
      const awaiting = await propose(database, { recordedAt: at(1) });
      await propose(database, {
        recordedAt: at(2),
        initial: {
          state: 'denied',
          terminalCause: 'policy_denied',
          pendingReason: null,
          coverage: { kind: 'pending_selection' },
        },
      });
      const scheduledAction = await propose(database, {
        recordedAt: at(3),
        initial: {
          state: 'scheduled',
          terminalCause: null,
          pendingReason: null,
          coverage: { kind: 'policy_allow' },
        },
      });
      await transition(database, executingAction.record.id, 1, scheduled);
      await transition(database, executingAction.record.id, 2, executing);

      const pending = await read(database, (context) =>
        listNonTerminalActions(context, { access: database.access }),
      );

      expect(pending.map((action) => [action.record.id, action.record.state])).toEqual([
        [executingAction.record.id, 'executing'],
        [awaiting.record.id, 'awaiting_approval'],
        [scheduledAction.record.id, 'scheduled'],
      ]);
    });
  });

  it('version observation reports the current version and fails for an unknown action', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database);
      await transition(database, created.record.id, 1, scheduled);
      const owner = ownerFor(database);

      const observed = await Effect.runPromise(owner.observeRecordVersion(created.record.id));
      const missing = await Effect.runPromise(
        Effect.result(owner.observeRecordVersion(`act_${hex('9')}`)),
      );

      expect(observed).toBe(2);
      expect(missing._tag).toBe('Failure');
      if (missing._tag === 'Failure') {
        expect(missing.failure).toBeInstanceOf(ActionsReadInputError);
      }
    });
  });
});

describe('actions records caller-visible output', () => {
  it('the output carries the record fields and no correlation, evidence, or envelope material', async () => {
    await withDatabase(async (database) => {
      const created = await propose(database, {
        explanation: { text: internalSentinel },
        initial: {
          state: 'scheduled',
          terminalCause: null,
          pendingReason: null,
          coverage: {
            kind: 'standing_authorization',
            standingAuthorizationId: `sta_${hex('3')}`,
            standingAuthorizationVersion: 3,
          },
        },
      });
      const attempts: ActionAttempt[] = [
        {
          id: attemptId(`att_${hex('a')}`),
          actionId: created.record.id,
          kind: 'submission',
          ordinal: 0,
          correlationId: `${internalSentinel}-submission`,
          admissionEpoch: 1,
          executionGeneration: 1,
          executionPosture: 'verification_fixture',
          status: 'resolved',
          createdAt: at(30),
        },
        {
          id: attemptId(`att_${hex('b')}`),
          actionId: created.record.id,
          kind: 'cancellation',
          ordinal: 1,
          correlationId: `${internalSentinel}-cancellation`,
          admissionEpoch: 1,
          executionGeneration: 1,
          executionPosture: 'verification_fixture',
          status: 'open',
          createdAt: at(40),
        },
      ];

      const output = toActionRecordOutput(created, attempts);

      expect(output).toEqual({
        id: created.record.id,
        version: 1,
        planId: created.record.planId,
        planDigest: envelopeDigest,
        state: 'scheduled',
        terminalCause: null,
        pendingReason: null,
        coverage: { kind: 'standing_authorization', standingAuthorizationId: `sta_${hex('3')}` },
        approvalValidity: { kind: 'none' },
        financialResult: null,
        objectiveMet: null,
        blocker: null,
        attempts: [
          { kind: 'submission', ordinal: 0, status: 'resolved', createdAt: at(30) },
          { kind: 'cancellation', ordinal: 1, status: 'open', createdAt: at(40) },
        ],
      });
      expect(JSON.stringify(output)).not.toContain(internalSentinel);
    });
  });
});
