import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIONS_PERSISTENCE_DEFINITIONS,
  readActionRow,
  readStoredPlan,
  type ActionsPersistenceAccess,
} from '@stendar/control/actions/assembly';
import { ActionsReadInputError } from '@stendar/control/actions';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';

type Context = Parameters<ActionsPersistenceAccess['execute']>[0];
type Columns = Readonly<Record<string, unknown>>;

const directories: string[] = [];
const hex = (digit: string): string => digit.repeat(32);
const planIdentifier = `pln_${hex('a')}`;
const actionIdentifier = `act_${hex('b')}`;
const secondActionIdentifier = `act_${hex('c')}`;
const thirdActionIdentifier = `act_${hex('7')}`;
const secondPlanIdentifier = `pln_${hex('c')}`;
const thirdPlanIdentifier = `pln_${hex('7')}`;
const humanPrincipalId = 'human-owner';
const automationPrincipalId = 'automation-owner';
const submissionAttemptIdentifier = `att_${hex('d')}`;
const secondSubmissionAttemptIdentifier = `att_${hex('e')}`;
const cancellationAttemptIdentifier = `att_${hex('f')}`;
const cancellationRequestIdentifier = `acr_${hex('1')}`;
const secondCancellationRequestIdentifier = `acr_${hex('2')}`;
const thirdCancellationRequestIdentifier = `acr_${hex('8')}`;
const standingAuthorizationIdentifier = `sta_${hex('3')}`;
const agentPrincipalId = `nhp_${hex('4')}`;
const agentCredentialId = `ncr_${hex('5')}`;
const planDigest = 'a'.repeat(64);
const capabilityDigest = 'b'.repeat(64);
const createdAt = '2026-10-08T12:00:00.000Z';
const updatedAt = '2026-10-08T12:00:01.000Z';
const validUntil = '2026-10-08T12:15:00.000Z';

const effectFacts = {
  effectType: 'exchange',
  workspaceId: 'default',
  accountId: 'venue-account-1',
  instrumentIds: ['VTK-USD'],
  side: 'buy',
  executionPosture: 'verification_fixture',
  bindingId: 'verification-venue',
  bindingRevision: 1,
  capabilityDigest,
  recoveryStrength: 'conclusive_lookup',
  worstCaseNotional: '100.5',
  count: 1,
};
const envelope = { quantity: '10', side: 'buy' };
const preview = { estimatedFees: '0.5' };

const expectedTables = [
  'stendar_actions_plans',
  'stendar_actions_records',
  'stendar_actions_idempotency_bindings',
  'stendar_actions_attempts',
  'stendar_actions_outcome_evidence',
  'stendar_actions_cancellation_requests',
  'stendar_actions_claims',
  'stendar_actions_restart_hold',
];
const expectedIndexes = [
  'stendar_actions_cancellation_requests_open',
  'stendar_actions_records_principal',
  'stendar_actions_records_state',
];

const accessFor = (resource: SqliteProductDatabaseResource): ActionsPersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withDatabase = async <A>(
  operation: (input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly access: ActionsPersistenceAccess;
  }) => Promise<A>,
): Promise<A> => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-actions-persistence-'));
  directories.push(directory);
  const databasePath = join(directory, 'product.sqlite');
  await Effect.runPromise(
    initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
  );
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        const access = accessFor(resource);
        yield* installSchema(resource, access);
        return yield* Effect.promise(() => operation({ resource, access }));
      }),
    ),
  );
};

const installSchema = (resource: SqliteProductDatabaseResource, access: ActionsPersistenceAccess) =>
  resource.write((context) =>
    Effect.sync(() => {
      for (const definition of ACTIONS_PERSISTENCE_DEFINITIONS) {
        access.execute(context, definition.createStatement);
      }
    }),
  );

const insert = (
  access: ActionsPersistenceAccess,
  context: Context,
  table: string,
  columns: Columns,
): void => {
  const names = Object.keys(columns);
  access.execute(
    context,
    `INSERT INTO ${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`,
    Object.values(columns),
  );
};

const planColumns = (overrides: Columns = {}): Columns => ({
  id: planIdentifier,
  principal_kind: 'agent',
  principal_id: agentPrincipalId,
  workspace_id: 'default',
  effect_type: 'exchange',
  envelope_json: JSON.stringify(envelope),
  digest: planDigest,
  effect_facts_json: JSON.stringify(effectFacts),
  preview_json: JSON.stringify(preview),
  execution_posture: 'verification_fixture',
  valid_until: validUntil,
  created_at: createdAt,
  ...overrides,
});

const recordColumns = (overrides: Columns = {}): Columns => ({
  id: actionIdentifier,
  plan_id: planIdentifier,
  plan_digest: planDigest,
  principal_kind: 'agent',
  principal_id: agentPrincipalId,
  proposer_credential_id: agentCredentialId,
  proposer_revocation_version: 1,
  workspace_id: 'default',
  effect_type: 'exchange',
  execution_posture: 'verification_fixture',
  state: 'scheduled',
  version: 1,
  coverage_kind: 'policy_allow',
  coverage_cutoff: 0,
  accepted_policy_revision: 1,
  caller_request_id: 'request-1',
  created_at: createdAt,
  updated_at: updatedAt,
  ...overrides,
});

const attemptColumns = (overrides: Columns = {}): Columns => ({
  id: submissionAttemptIdentifier,
  action_id: actionIdentifier,
  kind: 'submission',
  ordinal: 0,
  correlation_id: actionIdentifier,
  admission_epoch: 1,
  execution_generation: 1,
  execution_posture: 'verification_fixture',
  status: 'open',
  created_at: createdAt,
  ...overrides,
});

const cancellationRequestColumns = (overrides: Columns = {}): Columns => ({
  id: cancellationRequestIdentifier,
  action_id: actionIdentifier,
  requester_kind: 'agent',
  requester_id: agentPrincipalId,
  caller_request_id: 'request-2',
  state: 'awaiting_attempt',
  created_at: createdAt,
  updated_at: createdAt,
  ...overrides,
});

const write = (resource: SqliteProductDatabaseResource, operation: (context: Context) => void) =>
  Effect.runPromise(
    Effect.result(resource.write((context) => Effect.sync(() => operation(context)))),
  );

const count = (
  resource: SqliteProductDatabaseResource,
  access: ActionsPersistenceAccess,
  table: string,
): Promise<unknown> =>
  Effect.runPromise(
    resource.read((context) =>
      Effect.sync(() => access.queryRows(context, `SELECT count(*) AS total FROM ${table}`)[0]),
    ),
  );

const failureText = (result: { readonly _tag: string; readonly failure?: unknown }): string => {
  const parts: string[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (depth > 6 || value === undefined || value === null) return;
    if (value instanceof Error) parts.push(value.message);
    if (typeof value === 'object' && 'cause' in value) visit(value.cause, depth + 1);
  };
  visit(result.failure, 0);
  return parts.join('\n');
};

const seedAction = (
  resource: SqliteProductDatabaseResource,
  access: ActionsPersistenceAccess,
  record: Columns = {},
) =>
  write(resource, (context) => {
    insert(access, context, 'stendar_actions_plans', planColumns());
    insert(access, context, 'stendar_actions_records', recordColumns(record));
  });

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('actions persistence definitions', () => {
  it('creates every actions table and index on a fresh database and keeps them when applied again', async () => {
    const names = await withDatabase(async ({ resource, access }) => {
      await Effect.runPromise(installSchema(resource, access));
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            access
              .queryRows(
                context,
                "SELECT type, name FROM sqlite_master WHERE name LIKE 'stendar_actions_%' ORDER BY type, name",
              )
              .map((row) => `${String(row.type)}:${String(row.name)}`),
          ),
        ),
      );
    });

    expect(names).toEqual([
      ...expectedIndexes.map((name) => `index:${name}`),
      ...[...expectedTables].sort().map((name) => `table:${name}`),
    ]);
  });

  it('rejects a denied action record without a terminal cause and keeps one denied by policy', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const uncaused = await seedAction(resource, access, { state: 'denied' });
      const records = await count(resource, access, 'stendar_actions_records');
      const caused = await seedAction(resource, access, {
        state: 'denied',
        terminal_cause: 'policy_denied',
      });
      return { uncaused, records, caused };
    });

    expect(result.uncaused._tag).toBe('Failure');
    expect(failureText(result.uncaused)).toContain('CHECK constraint failed');
    expect(result.records).toEqual({ total: 0 });
    expect(result.caused._tag).toBe('Success');
  });

  it('rejects a pending reason on a scheduled action record and accepts it while awaiting approval', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const scheduled = await seedAction(resource, access, {
        state: 'scheduled',
        pending_reason: 'approval_destination_unavailable',
      });
      const awaiting = await seedAction(resource, access, {
        state: 'awaiting_approval',
        coverage_kind: 'human_approval',
        pending_reason: 'approval_destination_unavailable',
      });
      return { scheduled, awaiting };
    });

    expect(result.scheduled._tag).toBe('Failure');
    expect(failureText(result.scheduled)).toContain('CHECK constraint failed');
    expect(result.awaiting._tag).toBe('Success');
  });

  it('rejects standing authorization coverage that names no grant identifier or version', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const withoutId = await seedAction(resource, access, {
        coverage_kind: 'standing_authorization',
        standing_authorization_version: 1,
      });
      const withGrant = await seedAction(resource, access, {
        coverage_kind: 'standing_authorization',
        standing_authorization_id: standingAuthorizationIdentifier,
        standing_authorization_version: 1,
      });
      return { withoutId, withGrant };
    });

    expect(result.withoutId._tag).toBe('Failure');
    expect(failureText(result.withoutId)).toContain('CHECK constraint failed');
    expect(result.withGrant._tag).toBe('Success');
  });

  it('rejects a second submission attempt for one action while its first cancellation attempt is accepted', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      await seedAction(resource, access, { state: 'executing' });
      const first = await write(resource, (context) => {
        insert(access, context, 'stendar_actions_attempts', attemptColumns());
      });
      const second = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_attempts',
          attemptColumns({
            id: secondSubmissionAttemptIdentifier,
            correlation_id: `${actionIdentifier}:retry`,
          }),
        );
      });
      const cancellation = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_attempts',
          attemptColumns({
            id: cancellationAttemptIdentifier,
            kind: 'cancellation',
            ordinal: 1,
            correlation_id: `${actionIdentifier}:1`,
          }),
        );
      });
      const attempts = await count(resource, access, 'stendar_actions_attempts');
      return { first, second, cancellation, attempts };
    });

    expect(result.first._tag).toBe('Success');
    expect(result.second._tag).toBe('Failure');
    expect(failureText(result.second)).toContain('UNIQUE constraint failed');
    expect(result.cancellation._tag).toBe('Success');
    expect(result.attempts).toEqual({ total: 2 });
  });

  it('rejects a second action record for one plan and keeps the first', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const first = await seedAction(resource, access);
      const second = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_records',
          recordColumns({ id: secondActionIdentifier }),
        );
      });
      const records = await count(resource, access, 'stendar_actions_records');
      return { first: first._tag, second: second._tag, records };
    });

    expect(result).toStrictEqual({ first: 'Success', second: 'Failure', records: { total: 1 } });
  });

  it('rejects a second open cancellation request for one action and accepts one after the first closes', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      await seedAction(resource, access, { state: 'executing' });
      await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns(),
        );
      });
      const secondOpen = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({ id: secondCancellationRequestIdentifier, state: 'pending' }),
        );
      });
      const afterClose = await write(resource, (context) => {
        access.execute(
          context,
          "UPDATE stendar_actions_cancellation_requests SET state = 'rejected' WHERE id = ?",
          [cancellationRequestIdentifier],
        );
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({ id: secondCancellationRequestIdentifier }),
        );
      });
      return { secondOpen, afterClose };
    });

    expect(result.secondOpen._tag).toBe('Failure');
    expect(failureText(result.secondOpen)).toContain('UNIQUE constraint failed');
    expect(result.afterClose._tag).toBe('Success');
  });

  it('rejects identifiers outside their generated prefix and lowercase hexadecimal pattern', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const uppercasePlan = await write(resource, (context) => {
        insert(access, context, 'stendar_actions_plans', planColumns({ id: `pln_${hex('A')}` }));
      });
      const wrongPrefixAction = await write(resource, (context) => {
        insert(access, context, 'stendar_actions_plans', planColumns());
        insert(
          access,
          context,
          'stendar_actions_records',
          recordColumns({ id: `acr_${hex('b')}` }),
        );
      });
      const shortAttempt = await write(resource, (context) => {
        insert(access, context, 'stendar_actions_plans', planColumns());
        insert(access, context, 'stendar_actions_records', recordColumns());
        insert(
          access,
          context,
          'stendar_actions_attempts',
          attemptColumns({ id: `att_${'d'.repeat(31)}` }),
        );
      });
      const plans = await count(resource, access, 'stendar_actions_plans');
      return { uppercasePlan, wrongPrefixAction, shortAttempt, plans };
    });

    for (const failure of [result.uppercasePlan, result.wrongPrefixAction, result.shortAttempt]) {
      expect(failure._tag).toBe('Failure');
      expect(failureText(failure)).toContain('CHECK constraint failed');
    }
    expect(result.plans).toEqual({ total: 0 });
  });

  it('reads a stored plan and action row with the record a caller sees', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      await seedAction(resource, access, {
        id: secondActionIdentifier,
        state: 'partially_succeeded',
        version: 4,
        coverage_kind: 'standing_authorization',
        standing_authorization_id: standingAuthorizationIdentifier,
        standing_authorization_version: 2,
        coverage_cutoff: 7,
        filled_quantity: '6',
        unfilled_quantity: '4',
        incurred_fees: '0.06',
        objective_met: 0,
      });
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => ({
            plan: readStoredPlan(context, access, planIdentifier),
            action: readActionRow(context, access, secondActionIdentifier),
            missing: readActionRow(context, access, actionIdentifier),
          })),
        ),
      );
    });

    expect(result.plan).toEqual({
      id: planIdentifier,
      principalKind: 'agent',
      principalId: agentPrincipalId,
      workspaceId: 'default',
      effectType: 'exchange',
      envelope,
      digest: planDigest,
      effectFacts,
      preview,
      executionPosture: 'verification_fixture',
      validUntil,
      createdAt,
    });
    expect(result.action?.record).toEqual({
      id: secondActionIdentifier,
      version: 4,
      planId: planIdentifier,
      planDigest,
      state: 'partially_succeeded',
      terminalCause: null,
      pendingReason: null,
      coverage: {
        kind: 'standing_authorization',
        standingAuthorizationId: standingAuthorizationIdentifier,
        standingAuthorizationVersion: 2,
      },
      financialResult: { filledQuantity: '6', unfilledQuantity: '4', incurredFees: '0.06' },
      objectiveMet: false,
    });
    expect(result.action?.proposerCredential).toEqual({
      credentialId: agentCredentialId,
      revocationVersion: 1,
    });
    expect(result.action?.coverageCutoff).toBe(7);
    expect(result.action?.approvalValidity).toEqual({ kind: 'none' });
    expect(result.missing).toBeNull();
  });

  it('rejects a malformed plan or action identifier before reading', async () => {
    const result = await withDatabase(async ({ resource, access }) =>
      Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => {
            const caught = (read: () => unknown): unknown => {
              try {
                read();
                return null;
              } catch (cause) {
                return cause;
              }
            };
            return {
              plan: caught(() => readStoredPlan(context, access, `pln_${hex('g')}`)),
              action: caught(() => readActionRow(context, access, 42)),
            };
          }),
        ),
      ),
    );

    expect(result.plan).toBeInstanceOf(ActionsReadInputError);
    expect(result.action).toBeInstanceOf(ActionsReadInputError);
  });

  it('rejects an approval that is both expiring and permanent and reads none, expiry, and no-expiry', async () => {
    const contradictory = await withDatabase(async ({ resource, access }) => {
      const inserted = await seedAction(resource, access, {
        coverage_kind: 'human_approval',
        approval_valid_until: validUntil,
        approval_no_expiry: 1,
      });
      const records = await count(resource, access, 'stendar_actions_records');
      return { inserted, records };
    });
    const shapes = await withDatabase(async ({ resource, access }) => {
      await write(resource, (context) => {
        insert(access, context, 'stendar_actions_plans', planColumns());
        insert(access, context, 'stendar_actions_plans', planColumns({ id: secondPlanIdentifier }));
        insert(access, context, 'stendar_actions_plans', planColumns({ id: thirdPlanIdentifier }));
        insert(
          access,
          context,
          'stendar_actions_records',
          recordColumns({
            coverage_kind: 'human_approval',
            approval_no_expiry: 0,
            approval_valid_until: null,
          }),
        );
        insert(
          access,
          context,
          'stendar_actions_records',
          recordColumns({
            id: secondActionIdentifier,
            plan_id: secondPlanIdentifier,
            coverage_kind: 'human_approval',
            approval_no_expiry: 0,
            approval_valid_until: validUntil,
          }),
        );
        insert(
          access,
          context,
          'stendar_actions_records',
          recordColumns({
            id: thirdActionIdentifier,
            plan_id: thirdPlanIdentifier,
            coverage_kind: 'human_approval',
            approval_no_expiry: 1,
            approval_valid_until: null,
          }),
        );
      });
      return Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => ({
            none: readActionRow(context, access, actionIdentifier),
            expires: readActionRow(context, access, secondActionIdentifier),
            noExpiry: readActionRow(context, access, thirdActionIdentifier),
          })),
        ),
      );
    });

    expect(contradictory.inserted._tag).toBe('Failure');
    expect(failureText(contradictory.inserted)).toContain('CHECK constraint failed');
    expect(contradictory.records).toEqual({ total: 0 });
    expect(shapes.none?.approvalValidity).toEqual({ kind: 'none' });
    expect(shapes.expires?.approvalValidity).toEqual({ kind: 'expires', validUntil });
    expect(shapes.noExpiry?.approvalValidity).toEqual({ kind: 'no_expiry' });
  });

  it('rejects a partial financial result and reads an absent result and a complete triple', async () => {
    const partial = await withDatabase(async ({ resource, access }) => {
      const onlyFilled = await seedAction(resource, access, { filled_quantity: '6' });
      const pairWithoutFees = await seedAction(resource, access, {
        id: secondActionIdentifier,
        filled_quantity: '6',
        unfilled_quantity: '4',
      });
      const records = await count(resource, access, 'stendar_actions_records');
      return { onlyFilled, pairWithoutFees, records };
    });
    const stored = await withDatabase(async ({ resource, access }) => {
      const absent = await seedAction(resource, access, {
        filled_quantity: null,
        unfilled_quantity: null,
        incurred_fees: null,
      });
      const complete = await write(resource, (context) => {
        insert(access, context, 'stendar_actions_plans', planColumns({ id: secondPlanIdentifier }));
        insert(
          access,
          context,
          'stendar_actions_records',
          recordColumns({
            id: secondActionIdentifier,
            plan_id: secondPlanIdentifier,
            state: 'partially_succeeded',
            filled_quantity: '6',
            unfilled_quantity: '4',
            incurred_fees: '0.06',
          }),
        );
      });
      const rows = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => ({
            absent: readActionRow(context, access, actionIdentifier),
            complete: readActionRow(context, access, secondActionIdentifier),
          })),
        ),
      );
      return { absent, complete, rows };
    });

    expect(partial.onlyFilled._tag).toBe('Failure');
    expect(failureText(partial.onlyFilled)).toContain('CHECK constraint failed');
    expect(partial.pairWithoutFees._tag).toBe('Failure');
    expect(failureText(partial.pairWithoutFees)).toContain('CHECK constraint failed');
    expect(partial.records).toEqual({ total: 0 });
    expect(stored.absent._tag).toBe('Success');
    expect(stored.complete._tag).toBe('Success');
    expect(stored.rows.absent?.record.financialResult).toBeNull();
    expect(stored.rows.complete?.record.financialResult).toEqual({
      filledQuantity: '6',
      unfilledQuantity: '4',
      incurredFees: '0.06',
    });
  });

  it('rejects an agent or automation action without a proposer credential and a human action that carries one, and reads a human action with no credential', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const matchedPrincipal = (
        principalKind: 'human' | 'agent' | 'automation',
        principalId: string,
        record: Columns,
      ) =>
        write(resource, (context) => {
          insert(
            access,
            context,
            'stendar_actions_plans',
            planColumns({ principal_kind: principalKind, principal_id: principalId }),
          );
          insert(
            access,
            context,
            'stendar_actions_records',
            recordColumns({
              principal_kind: principalKind,
              principal_id: principalId,
              ...record,
            }),
          );
        });
      const agentWithoutCredential = await seedAction(resource, access, {
        proposer_credential_id: null,
        proposer_revocation_version: null,
      });
      const automationWithoutCredential = await matchedPrincipal(
        'automation',
        automationPrincipalId,
        {
          proposer_credential_id: null,
          proposer_revocation_version: null,
        },
      );
      const humanWithCredential = await matchedPrincipal('human', humanPrincipalId, {
        proposer_credential_id: agentCredentialId,
        proposer_revocation_version: 1,
      });
      const records = await count(resource, access, 'stendar_actions_records');
      const human = await matchedPrincipal('human', humanPrincipalId, {
        proposer_credential_id: null,
        proposer_revocation_version: null,
      });
      const row = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => readActionRow(context, access, actionIdentifier)),
        ),
      );
      return {
        agentWithoutCredential,
        automationWithoutCredential,
        humanWithCredential,
        records,
        human,
        row,
      };
    });

    expect(result.agentWithoutCredential._tag).toBe('Failure');
    expect(failureText(result.agentWithoutCredential)).toContain('CHECK constraint failed');
    expect(result.automationWithoutCredential._tag).toBe('Failure');
    expect(failureText(result.automationWithoutCredential)).toContain('CHECK constraint failed');
    expect(result.humanWithCredential._tag).toBe('Failure');
    expect(failureText(result.humanWithCredential)).toContain('CHECK constraint failed');
    expect(result.records).toEqual({ total: 0 });
    expect(result.human._tag).toBe('Success');
    expect(result.row?.principalKind).toBe('human');
    expect(result.row?.principalId).toBe(humanPrincipalId);
    expect(result.row?.proposerCredential).toBeNull();
  });

  it('rejects a plan whose effect facts disagree with its effect type, workspace, or posture, including a missing effect type, and reads an aligned plan', async () => {
    const { effectType: _omitted, ...factsWithoutEffectType } = effectFacts;
    const result = await withDatabase(async ({ resource, access }) => {
      const disagreedEffectType = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_plans',
          planColumns({
            effect_facts_json: JSON.stringify({ ...effectFacts, effectType: 'transfer' }),
          }),
        );
      });
      const disagreedWorkspace = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_plans',
          planColumns({
            effect_facts_json: JSON.stringify({ ...effectFacts, workspaceId: 'other-workspace' }),
          }),
        );
      });
      const disagreedPosture = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_plans',
          planColumns({
            effect_facts_json: JSON.stringify({
              ...effectFacts,
              executionPosture: 'paper_mode',
            }),
          }),
        );
      });
      const missingEffectType = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_plans',
          planColumns({ effect_facts_json: JSON.stringify(factsWithoutEffectType) }),
        );
      });
      const plans = await count(resource, access, 'stendar_actions_plans');
      const aligned = await write(resource, (context) => {
        insert(access, context, 'stendar_actions_plans', planColumns());
      });
      const plan = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => readStoredPlan(context, access, planIdentifier)),
        ),
      );
      return {
        disagreedEffectType,
        disagreedWorkspace,
        disagreedPosture,
        missingEffectType,
        plans,
        aligned,
        plan,
      };
    });

    for (const failure of [
      result.disagreedEffectType,
      result.disagreedWorkspace,
      result.disagreedPosture,
      result.missingEffectType,
    ]) {
      expect(failure._tag).toBe('Failure');
      expect(failureText(failure)).toContain('CHECK constraint failed');
    }
    expect(result.plans).toEqual({ total: 0 });
    expect(result.aligned._tag).toBe('Success');
    expect(result.plan?.effectType).toBe('exchange');
    expect(result.plan?.workspaceId).toBe('default');
    expect(result.plan?.executionPosture).toBe('verification_fixture');
    expect(result.plan?.effectFacts).toEqual(effectFacts);
  });

  it('rejects an action whose principal, workspace, effect, digest, or posture disagrees with its plan and reads one aligned action', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const principalKind = await seedAction(resource, access, {
        principal_kind: 'human',
        principal_id: agentPrincipalId,
        proposer_credential_id: null,
        proposer_revocation_version: null,
      });
      const principalId = await seedAction(resource, access, { principal_id: 'someone-else' });
      const workspace = await seedAction(resource, access, { workspace_id: 'elsewhere' });
      const effectType = await seedAction(resource, access, { effect_type: 'transfer' });
      const digest = await seedAction(resource, access, { plan_digest: 'c'.repeat(64) });
      const posture = await seedAction(resource, access, { execution_posture: 'paper_mode' });
      const records = await count(resource, access, 'stendar_actions_records');
      const aligned = await seedAction(resource, access);
      const action = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() => readActionRow(context, access, actionIdentifier)),
        ),
      );
      return {
        principalKind,
        principalId,
        workspace,
        effectType,
        digest,
        posture,
        records,
        aligned,
        action,
      };
    });

    for (const failure of [
      result.principalKind,
      result.principalId,
      result.workspace,
      result.effectType,
      result.digest,
      result.posture,
    ]) {
      expect(failure._tag).toBe('Failure');
      expect(failureText(failure)).toContain('FOREIGN KEY constraint failed');
    }
    expect(result.records).toEqual({ total: 0 });
    expect(result.aligned._tag).toBe('Success');
    expect(result.action?.record.planId).toBe(planIdentifier);
    expect(result.action?.record.planDigest).toBe(planDigest);
    expect(result.action?.principalKind).toBe('agent');
    expect(result.action?.principalId).toBe(agentPrincipalId);
    expect(result.action?.workspaceId).toBe('default');
    expect(result.action?.effectType).toBe('exchange');
    expect(result.action?.executionPosture).toBe('verification_fixture');
  });

  it('rejects an attempt whose posture disagrees with its action and accepts one that matches', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      await seedAction(resource, access, { state: 'executing' });
      const mismatched = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_attempts',
          attemptColumns({ execution_posture: 'paper_mode' }),
        );
      });
      const attempts = await count(resource, access, 'stendar_actions_attempts');
      const matched = await write(resource, (context) => {
        insert(access, context, 'stendar_actions_attempts', attemptColumns());
      });
      return { mismatched, attempts, matched };
    });

    expect(result.mismatched._tag).toBe('Failure');
    expect(failureText(result.mismatched)).toContain('FOREIGN KEY constraint failed');
    expect(result.attempts).toEqual({ total: 0 });
    expect(result.matched._tag).toBe('Success');
  });

  it("rejects a cancellation request that records another action's attempt and accepts no attempt or that action's own attempt", async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      await write(resource, (context) => {
        insert(access, context, 'stendar_actions_plans', planColumns());
        insert(access, context, 'stendar_actions_plans', planColumns({ id: secondPlanIdentifier }));
        insert(access, context, 'stendar_actions_records', recordColumns({ state: 'executing' }));
        insert(
          access,
          context,
          'stendar_actions_records',
          recordColumns({
            id: secondActionIdentifier,
            plan_id: secondPlanIdentifier,
            state: 'executing',
          }),
        );
        insert(access, context, 'stendar_actions_attempts', attemptColumns());
        insert(
          access,
          context,
          'stendar_actions_attempts',
          attemptColumns({
            id: secondSubmissionAttemptIdentifier,
            action_id: secondActionIdentifier,
            correlation_id: secondActionIdentifier,
          }),
        );
      });
      const crossed = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({
            action_id: secondActionIdentifier,
            state: 'attempt_recorded',
            attempt_id: submissionAttemptIdentifier,
          }),
        );
      });
      const requestsAfterCross = await count(
        resource,
        access,
        'stendar_actions_cancellation_requests',
      );
      const withoutAttempt = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({
            action_id: secondActionIdentifier,
            state: 'awaiting_attempt',
          }),
        );
      });
      const recorded = await write(resource, (context) => {
        access.execute(
          context,
          "UPDATE stendar_actions_cancellation_requests SET state = 'rejected' WHERE id = ?",
          [cancellationRequestIdentifier],
        );
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({
            id: secondCancellationRequestIdentifier,
            action_id: secondActionIdentifier,
            state: 'attempt_recorded',
            attempt_id: secondSubmissionAttemptIdentifier,
          }),
        );
      });
      const rows = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            access.queryRows(
              context,
              'SELECT id, action_id, state, attempt_id FROM stendar_actions_cancellation_requests ORDER BY id',
            ),
          ),
        ),
      );
      return { crossed, requestsAfterCross, withoutAttempt, recorded, rows };
    });

    expect(result.crossed._tag).toBe('Failure');
    expect(failureText(result.crossed)).toContain('FOREIGN KEY constraint failed');
    expect(result.requestsAfterCross).toEqual({ total: 0 });
    expect(result.withoutAttempt._tag).toBe('Success');
    expect(result.recorded._tag).toBe('Success');
    expect(result.rows).toEqual([
      {
        id: cancellationRequestIdentifier,
        action_id: secondActionIdentifier,
        state: 'rejected',
        attempt_id: null,
      },
      {
        id: secondCancellationRequestIdentifier,
        action_id: secondActionIdentifier,
        state: 'attempt_recorded',
        attempt_id: secondSubmissionAttemptIdentifier,
      },
    ]);
  });

  it("rejects a cancellation request whose state contradicts the attempt it names and accepts an absent attempt or that action's own attempt", async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      await write(resource, (context) => {
        insert(access, context, 'stendar_actions_plans', planColumns());
        insert(access, context, 'stendar_actions_records', recordColumns({ state: 'executing' }));
        insert(access, context, 'stendar_actions_attempts', attemptColumns());
      });
      const recordedWithoutAttempt = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({ state: 'attempt_recorded' }),
        );
      });
      const stoppedWithAttempt = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({
            state: 'stopped_before_attempt',
            attempt_id: submissionAttemptIdentifier,
          }),
        );
      });
      const awaitingWithAttempt = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({
            state: 'awaiting_attempt',
            attempt_id: submissionAttemptIdentifier,
          }),
        );
      });
      const requestsAfterContradictions = await count(
        resource,
        access,
        'stendar_actions_cancellation_requests',
      );
      const awaitingWithoutAttempt = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns(),
        );
      });
      const recorded = await write(resource, (context) => {
        access.execute(
          context,
          "UPDATE stendar_actions_cancellation_requests SET state = 'rejected' WHERE id = ?",
          [cancellationRequestIdentifier],
        );
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({
            id: secondCancellationRequestIdentifier,
            state: 'attempt_recorded',
            attempt_id: submissionAttemptIdentifier,
          }),
        );
      });
      const confirmedWithAttempt = await write(resource, (context) => {
        insert(
          access,
          context,
          'stendar_actions_cancellation_requests',
          cancellationRequestColumns({
            id: thirdCancellationRequestIdentifier,
            state: 'confirmed',
            attempt_id: submissionAttemptIdentifier,
          }),
        );
      });
      const rows = await Effect.runPromise(
        resource.read((context) =>
          Effect.sync(() =>
            access.queryRows(
              context,
              'SELECT id, state, attempt_id FROM stendar_actions_cancellation_requests ORDER BY id',
            ),
          ),
        ),
      );
      return {
        recordedWithoutAttempt,
        stoppedWithAttempt,
        awaitingWithAttempt,
        requestsAfterContradictions,
        awaitingWithoutAttempt,
        recorded,
        confirmedWithAttempt,
        rows,
      };
    });

    for (const failure of [
      result.recordedWithoutAttempt,
      result.stoppedWithAttempt,
      result.awaitingWithAttempt,
    ]) {
      expect(failure._tag).toBe('Failure');
      expect(failureText(failure)).toContain('CHECK constraint failed');
    }
    expect(result.requestsAfterContradictions).toEqual({ total: 0 });
    expect(result.awaitingWithoutAttempt._tag).toBe('Success');
    expect(result.recorded._tag).toBe('Success');
    expect(result.confirmedWithAttempt._tag).toBe('Success');
    expect(result.rows).toEqual([
      {
        id: cancellationRequestIdentifier,
        state: 'rejected',
        attempt_id: null,
      },
      {
        id: secondCancellationRequestIdentifier,
        state: 'attempt_recorded',
        attempt_id: submissionAttemptIdentifier,
      },
      {
        id: thirdCancellationRequestIdentifier,
        state: 'confirmed',
        attempt_id: submissionAttemptIdentifier,
      },
    ]);
  });
});
