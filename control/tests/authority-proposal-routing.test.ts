import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUTHORITY_PERSISTENCE_DEFINITIONS,
  commitEnrollmentGlobalRoute,
} from '@stendar/control/authority/assembly';
import {
  ProposalAssignmentConflict,
  ProposalAssignmentStale,
  approvalClaimsFor,
  type ProposalRoute,
} from '@stendar/control/authority/proposals';
import {
  PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
  consumeProposalAssignment,
  insertProposalAssignment,
  invalidateProposalAssignments,
  listActiveProposalAssignmentsForHuman,
  proposalAssignmentEverExisted,
  readActiveProposalAssignment,
  readLatestProposalAssignment,
  resolveProposalRoute,
  type ProposalPersistenceAccess,
} from '@stendar/control/authority/proposals/assembly';
import { EffectFactsSchema } from '@stendar/control/contracts';
import { humanId } from '@stendar/control/identity';
import { ACTIONS_PERSISTENCE_DEFINITIONS } from '@stendar/control/actions/assembly';
import { IDENTITY_PERSISTENCE_DEFINITIONS } from '@stendar/control/identity/assembly';
import type { TransactionContext } from '@stendar/control/resources';
import { openSqliteTestDatabase, type SqliteTestDatabase } from './support/sqlite-test-database.js';
import { acceptWaitingAction, createStopTables } from './support/stop-check.js';
import { columnsOf } from './support/stored-columns.js';

const directories: string[] = [];
const firstActionId = `act_${'1'.repeat(32)}`;
const secondActionId = `act_${'2'.repeat(32)}`;
const thirdActionId = `act_${'3'.repeat(32)}`;
const fourthActionId = `act_${'4'.repeat(32)}`;
const primaryHuman = humanId('human-1');
const otherHuman = humanId('human-2');
const planDigest = 'a'.repeat(64);
const materialDigest = 'b'.repeat(64);
const material = { summary: 'Buy 10 VTK', consequences: ['debits venue-account-1'] };
const runtimeInstanceId = 'runtime-proposal-routing';

const effectFacts = EffectFactsSchema.parse({
  effectType: 'exchange',
  workspaceId: 'default',
  accountId: 'venue-account-1',
  instrumentIds: ['VTK-USD'],
  side: 'buy',
  executionPosture: 'verification_fixture',
  bindingId: 'verification-venue',
  bindingRevision: 1,
  capabilityDigest: 'c'.repeat(64),
  recoveryStrength: 'conclusive_lookup',
  worstCaseNotional: '100.5',
  count: 1,
});

const globalRoute: ProposalRoute = {
  selectorKey: 'global',
  revision: 1,
  humanId: primaryHuman,
  epoch: 3,
  fallback: { kind: 'none' },
};

interface Authority {
  readonly resource: SqliteTestDatabase;
  readonly access: ProposalPersistenceAccess;
}

const withAuthority = async <A>(operation: (authority: Authority) => Promise<A>): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-proposal-routing-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(databasePath);
        const access: ProposalPersistenceAccess = {
          queryRows: (context, sql, parameters) =>
            resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) =>
            resource.writeTransaction(context).execute(sql, parameters),
        };
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of [
              ...IDENTITY_PERSISTENCE_DEFINITIONS,
              ...AUTHORITY_PERSISTENCE_DEFINITIONS,
              ...PROPOSAL_ASSIGNMENT_PERSISTENCE_DEFINITIONS,
              ...ACTIONS_PERSISTENCE_DEFINITIONS,
            ]) {
              access.execute(context, definition.createStatement);
            }
            createStopTables(context, access);
            access.execute(
              context,
              "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-1', 'Avery', 'active', 3, '2026-09-23T00:00:00.000Z')",
            );
            access.execute(
              context,
              "INSERT INTO stendar_identity_humans (id, display_name, authority_state, authority_epoch, created_at) VALUES ('human-2', 'Other', 'active', 1, '2026-09-23T00:00:00.000Z')",
            );
          }),
        );
        return yield* Effect.promise(() => operation({ resource, access }));
      }),
    ),
  );
};

const attempt = <A>(resource: SqliteTestDatabase, operation: (context: TransactionContext) => A) =>
  Effect.result(
    resource.write((context) =>
      Effect.try({ try: () => operation(context), catch: (cause) => cause }),
    ),
  );

const write = async <A>(
  resource: SqliteTestDatabase,
  operation: (context: TransactionContext) => A,
): Promise<A> => {
  const result = await Effect.runPromise(attempt(resource, operation));
  if (result._tag === 'Failure') throw new Error('expected the write to commit');
  return result.success;
};

const rejection = async (
  resource: SqliteTestDatabase,
  operation: (context: TransactionContext) => unknown,
): Promise<unknown> => {
  const result = await Effect.runPromise(attempt(resource, operation));
  if (result._tag === 'Success') throw new Error('expected the write to be rejected');
  return result.failure;
};

const read = <A>(
  resource: SqliteTestDatabase,
  operation: (context: TransactionContext) => A,
): Promise<A> =>
  Effect.runPromise(resource.read((context) => Effect.sync(() => operation(context))));

const installGlobalRoute = ({ resource, access }: Authority) =>
  write(resource, (context) =>
    commitEnrollmentGlobalRoute(context, {
      access,
      choice: 'global',
      humanId: primaryHuman,
      attemptId: 'enrollment-attempt-1',
    }),
  );

const installAccountRoute = ({ resource, access }: Authority) =>
  write(resource, (context) => {
    access.execute(
      context,
      `INSERT INTO stendar_authority_route_revisions (selector_key, revision, selector_json, mutation, primary_human_id, fallback_human_id, fallback_delay_ms, actor_human_id, challenge_id) VALUES ('account:venue-account-1', 1, '{"accountId":"venue-account-1","kind":"account"}', 'replace', 'human-2', NULL, NULL, 'human-1', 'hch_${'d'.repeat(32)}')`,
    );
    access.execute(
      context,
      "INSERT INTO stendar_authority_active_routes (selector_key, revision) VALUES ('account:venue-account-1', 1)",
    );
  });

const resolve = ({ resource, access }: Authority) =>
  read(resource, (context) =>
    resolveProposalRoute(context, { access, claims: approvalClaimsFor(effectFacts) }),
  );

const assignmentInput = (
  access: ProposalPersistenceAccess,
  overrides: {
    readonly actionId?: string;
    readonly route?: ProposalRoute;
    readonly recordedAt?: string;
  } = {},
) => ({
  access,
  actionId: overrides.actionId ?? firstActionId,
  actionVersion: 1,
  planDigest,
  material,
  materialDigest,
  route: overrides.route ?? globalRoute,
  cause: 'proposal_accepted' as const,
  runtimeInstanceId,
  recordedAt: overrides.recordedAt ?? '2026-10-08T12:00:00.000Z',
});

const assign = (
  { resource, access }: Authority,
  overrides?: Parameters<typeof assignmentInput>[1],
) =>
  write(resource, (context) => {
    const input = assignmentInput(access, overrides);
    acceptWaitingAction(context, access, input.actionId);
    return insertProposalAssignment(context, input);
  });

const invalidate = ({ resource, access }: Authority, actionId: string = firstActionId) =>
  write(resource, (context) =>
    invalidateProposalAssignments(context, {
      access,
      actionId,
      recordedAt: '2026-10-08T12:05:00.000Z',
    }),
  );

const storedVersions = ({ resource, access }: Authority) =>
  read(resource, (context) =>
    columnsOf(
      access.queryRows(
        context,
        'SELECT assignment_version, decision_epoch, status FROM stendar_authority_proposal_assignments WHERE action_id = ? ORDER BY assignment_version',
        [firstActionId],
      ),
    ),
  );

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('approval claims', () => {
  it('derive exactly one claim per proposal carrying its account, execution binding, effect type, and workspace', () => {
    expect(approvalClaimsFor(effectFacts)).toEqual([
      {
        accountId: 'venue-account-1',
        bindingId: 'verification-venue',
        effectType: 'exchange',
        workspaceId: 'default',
      },
    ]);
  });
});

describe('proposal route resolution', () => {
  it('matches the global route with its revision, primary human, and that human authority epoch', async () => {
    await withAuthority(async (authority) => {
      await installGlobalRoute(authority);
      expect(await resolve(authority)).toEqual({
        kind: 'match',
        route: {
          selectorKey: 'global',
          revision: 1,
          humanId: 'human-1',
          epoch: 3,
          fallback: { kind: 'none' },
        },
      });
    });
  });

  it('ignores a narrower account route for another human and still resolves to the global route', async () => {
    await withAuthority(async (authority) => {
      await installGlobalRoute(authority);
      await installAccountRoute(authority);
      expect(await resolve(authority)).toEqual({
        kind: 'match',
        route: {
          selectorKey: 'global',
          revision: 1,
          humanId: 'human-1',
          epoch: 3,
          fallback: { kind: 'none' },
        },
      });
    });
  });

  it('is unavailable when no global route is active', async () => {
    await withAuthority(async (authority) => {
      expect(await resolve(authority)).toEqual({ kind: 'unavailable' });
    });
  });

  it('is unavailable when only a narrower account route is active', async () => {
    await withAuthority(async (authority) => {
      await installAccountRoute(authority);
      expect(await resolve(authority)).toEqual({ kind: 'unavailable' });
    });
  });

  it('is unavailable when the global route primary human is inactive', async () => {
    await withAuthority(async (authority) => {
      await installGlobalRoute(authority);
      await write(authority.resource, (context) =>
        authority.access.execute(
          context,
          "UPDATE stendar_identity_humans SET authority_state = 'inactive' WHERE id = 'human-1'",
        ),
      );
      expect(await resolve(authority)).toEqual({ kind: 'unavailable' });
    });
  });
});

describe('proposal assignments', () => {
  it('keep at most one active assignment per action and version the next one after invalidation', async () => {
    await withAuthority(async (authority) => {
      const first = await assign(authority);
      expect(first).toMatchObject({ assignmentVersion: 1, decisionEpoch: 1, status: 'active' });
      const conflict = await rejection(authority.resource, (context) =>
        insertProposalAssignment(context, assignmentInput(authority.access)),
      );
      expect(conflict).toBeInstanceOf(ProposalAssignmentConflict);
      expect(await storedVersions(authority)).toEqual([
        { assignment_version: 1, decision_epoch: 1, status: 'active' },
      ]);
      expect(await invalidate(authority)).toBe(1);
      const second = await assign(authority, { recordedAt: '2026-10-08T12:06:00.000Z' });
      expect(second).toMatchObject({ assignmentVersion: 2, decisionEpoch: 2, status: 'active' });
      expect(await storedVersions(authority)).toEqual([
        { assignment_version: 1, decision_epoch: 1, status: 'invalidated' },
        { assignment_version: 2, decision_epoch: 2, status: 'active' },
      ]);
    });
  });

  it('let exactly one of two concurrent inserts for one action become active', async () => {
    await withAuthority(async (authority) => {
      const results = await Effect.runPromise(
        Effect.all(
          [
            attempt(authority.resource, (context) =>
              insertProposalAssignment(context, assignmentInput(authority.access)),
            ),
            attempt(authority.resource, (context) =>
              insertProposalAssignment(context, assignmentInput(authority.access)),
            ),
          ],
          { concurrency: 'unbounded' },
        ),
      );
      const failures = results.flatMap((result) =>
        result._tag === 'Failure' ? [result.failure] : [],
      );
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(ProposalAssignmentConflict);
      expect(await storedVersions(authority)).toEqual([
        { assignment_version: 1, decision_epoch: 1, status: 'active' },
      ]);
    });
  });

  it('reject a storage write that would give one action a second active assignment', async () => {
    await withAuthority(async (authority) => {
      await assign(authority);
      await rejection(authority.resource, (context) =>
        authority.access.execute(
          context,
          `INSERT INTO stendar_authority_proposal_assignments (action_id, assignment_version, action_version, plan_digest, material_digest, material_json, decision_epoch, selector_key, route_revision, assigned_human_id, human_authority_epoch, cause, status, runtime_instance_id, assigned_at) VALUES ('${firstActionId}', 2, 1, '${planDigest}', '${materialDigest}', '{}', 2, 'global', 1, 'human-1', 3, 'retry_routing', 'active', '${runtimeInstanceId}', '2026-10-08T12:01:00.000Z')`,
        ),
      );
      expect(await storedVersions(authority)).toEqual([
        { assignment_version: 1, decision_epoch: 1, status: 'active' },
      ]);
    });
  });

  it('reject an action identifier that is not a generated action identifier', async () => {
    await withAuthority(async (authority) => {
      await rejection(authority.resource, (context) =>
        insertProposalAssignment(
          context,
          assignmentInput(authority.access, { actionId: 'act_not-generated' }),
        ),
      );
      expect(
        await read(authority.resource, (context) =>
          proposalAssignmentEverExisted(context, {
            access: authority.access,
            actionId: 'act_not-generated',
          }),
        ),
      ).toBe(false);
    });
  });

  it('refuse to consume an assignment version that is no longer active', async () => {
    await withAuthority(async (authority) => {
      await assign(authority);
      await invalidate(authority);
      await assign(authority, { recordedAt: '2026-10-08T12:06:00.000Z' });
      const stale = await rejection(authority.resource, (context) =>
        consumeProposalAssignment(context, {
          access: authority.access,
          actionId: firstActionId,
          assignmentVersion: 1,
          recordedAt: '2026-10-08T12:07:00.000Z',
        }),
      );
      expect(stale).toBeInstanceOf(ProposalAssignmentStale);
      expect(stale).toMatchObject({ actionId: firstActionId, assignmentVersion: 1 });
      expect(await storedVersions(authority)).toEqual([
        { assignment_version: 1, decision_epoch: 1, status: 'invalidated' },
        { assignment_version: 2, decision_epoch: 2, status: 'active' },
      ]);
    });
  });

  it('consume the active assignment once and keep it as the latest resolved assignment', async () => {
    await withAuthority(async (authority) => {
      await assign(authority);
      const consume = (context: TransactionContext) =>
        consumeProposalAssignment(context, {
          access: authority.access,
          actionId: firstActionId,
          assignmentVersion: 1,
          recordedAt: '2026-10-08T12:07:00.000Z',
        });
      await write(authority.resource, consume);
      expect(await rejection(authority.resource, consume)).toBeInstanceOf(ProposalAssignmentStale);
      const [active, latest] = await read(authority.resource, (context) => [
        readActiveProposalAssignment(context, {
          access: authority.access,
          actionId: firstActionId,
        }),
        readLatestProposalAssignment(context, {
          access: authority.access,
          actionId: firstActionId,
        }),
      ]);
      expect(active).toBeNull();
      expect(latest).toMatchObject({
        assignmentVersion: 1,
        status: 'consumed',
        resolvedAt: '2026-10-08T12:07:00.000Z',
      });
    });
  });

  it('report that an assignment ever existed only once one was recorded, including after invalidation', async () => {
    await withAuthority(async (authority) => {
      const everExisted = () =>
        read(authority.resource, (context) =>
          proposalAssignmentEverExisted(context, {
            access: authority.access,
            actionId: firstActionId,
          }),
        );
      expect(await everExisted()).toBe(false);
      await assign(authority);
      await invalidate(authority);
      expect(await everExisted()).toBe(true);
      expect(
        await read(authority.resource, (context) =>
          readActiveProposalAssignment(context, {
            access: authority.access,
            actionId: firstActionId,
          }),
        ),
      ).toBeNull();
    });
  });

  it('return the stored material, digests, authority epoch, and fallback with the full assignment', async () => {
    await withAuthority(async (authority) => {
      await assign(authority, {
        route: {
          ...globalRoute,
          fallback: { kind: 'human', humanId: otherHuman, delayMilliseconds: 60_000 },
        },
      });
      expect(
        await read(authority.resource, (context) =>
          readActiveProposalAssignment(context, {
            access: authority.access,
            actionId: firstActionId,
          }),
        ),
      ).toEqual({
        actionId: firstActionId,
        assignmentVersion: 1,
        actionVersion: 1,
        decisionEpoch: 1,
        selectorKey: 'global',
        routeRevision: 1,
        assignedHumanId: 'human-1',
        cause: 'proposal_accepted',
        status: 'active',
        assignedAt: '2026-10-08T12:00:00.000Z',
        planDigest,
        materialDigest,
        material: { summary: 'Buy 10 VTK', consequences: ['debits venue-account-1'] },
        humanAuthorityEpoch: 3,
        fallback: { kind: 'human', humanId: 'human-2', delayMilliseconds: 60_000 },
        runtimeInstanceId,
        resolvedAt: null,
      });
    });
  });

  const listFor = (
    authority: Authority,
    page: {
      readonly human?: typeof primaryHuman;
      readonly cursor?: string | null;
      readonly limit?: number;
    },
  ) =>
    read(authority.resource, (context) =>
      listActiveProposalAssignmentsForHuman(context, {
        access: authority.access,
        humanId: page.human ?? primaryHuman,
        cursor: page.cursor ?? null,
        limit: page.limit ?? 100,
      }),
    );

  it('list only the active assignments routed to one human, newest first, with their challenge epochs and material', async () => {
    await withAuthority(async (authority) => {
      await assign(authority, { actionId: firstActionId, recordedAt: '2026-10-08T12:02:00.000Z' });
      await assign(authority, { actionId: secondActionId, recordedAt: '2026-10-08T12:01:00.000Z' });
      await assign(authority, {
        actionId: thirdActionId,
        route: { ...globalRoute, humanId: otherHuman, epoch: 1 },
      });
      await assign(authority, { actionId: fourthActionId });
      await invalidate(authority, fourthActionId);
      expect(await listFor(authority, {})).toEqual({
        kind: 'listed',
        proposals: [
          {
            actionId: firstActionId,
            actionVersion: 1,
            assignmentVersion: 1,
            decisionEpoch: 1,
            humanAuthorityEpoch: 3,
            planDigest,
            materialDigest,
            material,
            assignedAt: '2026-10-08T12:02:00.000Z',
          },
          {
            actionId: secondActionId,
            actionVersion: 1,
            assignmentVersion: 1,
            decisionEpoch: 1,
            humanAuthorityEpoch: 3,
            planDigest,
            materialDigest,
            material,
            assignedAt: '2026-10-08T12:01:00.000Z',
          },
        ],
        nextCursor: null,
      });
    });
  });

  it('page the human list with a cursor that continues after the last listed assignment and is refused for another human', async () => {
    await withAuthority(async (authority) => {
      await assign(authority, { actionId: firstActionId, recordedAt: '2026-10-08T12:01:00.000Z' });
      await assign(authority, { actionId: secondActionId, recordedAt: '2026-10-08T12:02:00.000Z' });
      await assign(authority, { actionId: thirdActionId, recordedAt: '2026-10-08T12:02:00.000Z' });
      const first = await listFor(authority, { limit: 2 });
      if (first.kind !== 'listed' || first.nextCursor === null) {
        throw new Error('expected a continued first page');
      }
      expect(first.proposals.map((proposal) => proposal.actionId)).toEqual([
        thirdActionId,
        secondActionId,
      ]);
      const second = await listFor(authority, { cursor: first.nextCursor, limit: 2 });
      expect(second).toMatchObject({ kind: 'listed', nextCursor: null });
      expect(
        second.kind === 'listed' ? second.proposals.map((proposal) => proposal.actionId) : [],
      ).toEqual([firstActionId]);
      expect(await listFor(authority, { human: otherHuman, cursor: first.nextCursor })).toEqual({
        kind: 'invalid-request',
      });
      expect(await listFor(authority, { cursor: `${first.nextCursor}A` })).toEqual({
        kind: 'invalid-request',
      });
    });
  });

  it.each([0, 101, 1.5])('refuse a human list page of %s entries', async (limit) => {
    await withAuthority(async (authority) => {
      expect(await listFor(authority, { limit })).toEqual({ kind: 'invalid-request' });
    });
  });
});
