import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ACTIONS_PERSISTENCE_DEFINITIONS,
  classifyIdempotency,
  insertIdempotencyBinding,
  lookupIdempotencyBinding,
  readStoredPlan,
  readStoredPlanForPrincipal,
  storePlan,
  type ActionsPersistenceAccess,
} from '@stendar/control/actions/assembly';
import {
  PlanRejected,
  actionId,
  cancellationRequestId,
  type ActionPrincipal,
  type IdempotencyBinding,
} from '@stendar/control/actions';
import { StorageTransactionError, type TransactionContext } from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';

const directories: string[] = [];
const hex = (digit: string): string => digit.repeat(32);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const firstAgent: ActionPrincipal = { kind: 'agent', id: `nhp_${hex('1')}` };
const secondAgent: ActionPrincipal = { kind: 'agent', id: `nhp_${hex('2')}` };
const recordedAt = '2026-10-08T12:00:00.000Z';

const envelope = { side: 'buy', quantity: '10', accountId: 'venue-account-1' };
const canonicalEnvelopeBytes = '{"accountId":"venue-account-1","quantity":"10","side":"buy"}';
const insertionOrderEnvelopeBytes = '{"side":"buy","quantity":"10","accountId":"venue-account-1"}';
const envelopeDigest = sha256(canonicalEnvelopeBytes);
const preview = { estimatedFees: '0.5', summary: 'Buy 10 VTK' };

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

const plan = (overrides: Readonly<Record<string, unknown>> = {}) => ({
  principal: firstAgent,
  workspaceId: 'default',
  effectType: 'exchange',
  envelope,
  digest: envelopeDigest,
  effectFacts,
  preview,
  executionPosture: 'verification_fixture',
  validUntil: '2026-10-08T12:15:00.000Z',
  ...overrides,
});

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
  const directory = mkdtempSync(join(tmpdir(), 'stendar-actions-plans-'));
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
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const definition of ACTIONS_PERSISTENCE_DEFINITIONS) {
              access.execute(context, definition.createStatement);
            }
          }),
        );
        return yield* Effect.promise(() => operation({ resource, access }));
      }),
    ),
  );
};

const read = <A>(
  resource: SqliteProductDatabaseResource,
  operation: (context: TransactionContext) => A,
) => Effect.runPromise(resource.read((context) => Effect.sync(() => operation(context))));

const attemptStore = (
  resource: SqliteProductDatabaseResource,
  access: ActionsPersistenceAccess,
  candidate: unknown,
  at: string = recordedAt,
) =>
  Effect.runPromise(
    Effect.result(
      resource.write((context) =>
        Effect.try({
          try: () => storePlan(context, { access, plan: candidate, recordedAt: at }),
          catch: (cause) => cause,
        }),
      ),
    ),
  );

const store = async (
  resource: SqliteProductDatabaseResource,
  access: ActionsPersistenceAccess,
  candidate: unknown,
  at: string = recordedAt,
) => {
  const result = await attemptStore(resource, access, candidate, at);
  if (result._tag === 'Failure') throw new Error('expected the plan to be stored');
  return result.success;
};

const rejectionReason = async (
  resource: SqliteProductDatabaseResource,
  access: ActionsPersistenceAccess,
  candidate: unknown,
  at: string = recordedAt,
) => {
  const result = await attemptStore(resource, access, candidate, at);
  if (result._tag === 'Success') throw new Error('expected the plan to be rejected');
  if (!(result.failure instanceof PlanRejected)) throw new Error('expected PlanRejected');
  return result.failure.reason;
};

const planCount = (resource: SqliteProductDatabaseResource, access: ActionsPersistenceAccess) =>
  read(resource, (context) =>
    access.queryRows(context, 'SELECT count(*) AS total FROM stendar_actions_plans'),
  );

const proposeContractDigest = 'c'.repeat(64);
const firstIntentDigest = 'e'.repeat(64);
const secondIntentDigest = 'f'.repeat(64);
const firstActionId = actionId(`act_${hex('a')}`);
const secondActionId = actionId(`act_${hex('b')}`);

const binding = (overrides: Partial<IdempotencyBinding> = {}): IdempotencyBinding => ({
  principal: firstAgent,
  workspaceId: 'default',
  operationId: 'action.propose',
  operationContractDigest: proposeContractDigest,
  idempotencyKey: 'proposal-key-1',
  intentDigest: firstIntentDigest,
  target: { kind: 'action', id: firstActionId },
  callerRequestId: 'request-1',
  createdAt: recordedAt,
  ...overrides,
});

const insertBinding = (
  resource: SqliteProductDatabaseResource,
  access: ActionsPersistenceAccess,
  value: IdempotencyBinding,
) =>
  Effect.runPromise(
    Effect.result(
      resource.write((context) =>
        Effect.sync(() => insertIdempotencyBinding(context, { access, binding: value })),
      ),
    ),
  );

const lookup = (
  resource: SqliteProductDatabaseResource,
  access: ActionsPersistenceAccess,
  key: {
    readonly principal?: ActionPrincipal;
    readonly workspaceId?: string;
    readonly operationId?: string;
    readonly idempotencyKey?: string;
  } = {},
) =>
  read(resource, (context) =>
    lookupIdempotencyBinding(context, {
      access,
      principal: key.principal ?? firstAgent,
      workspaceId: key.workspaceId ?? 'default',
      operationId: key.operationId ?? 'action.propose',
      idempotencyKey: key.idempotencyKey ?? 'proposal-key-1',
    }),
  );

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('actions plan storage', () => {
  it('stores a plan whose digest is the SHA-256 of the canonical envelope bytes and reads back the same plan', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const stored = await store(resource, access, plan());
      const readBack = await read(resource, (context) =>
        readStoredPlan(context, access, stored.id),
      );
      return { stored, readBack };
    });

    expect(result.stored).toEqual({
      id: result.stored.id,
      principalKind: 'agent',
      principalId: firstAgent.id,
      workspaceId: 'default',
      effectType: 'exchange',
      envelope,
      digest: envelopeDigest,
      effectFacts,
      preview,
      executionPosture: 'verification_fixture',
      validUntil: '2026-10-08T12:15:00.000Z',
      createdAt: recordedAt,
    });
    expect(result.readBack).toEqual(result.stored);
  });

  it('rejects the same envelope when one digest character changes and stores no plan', async () => {
    const lastCharacter = Number.parseInt(envelopeDigest.slice(-1), 16);
    const alteredDigest = `${envelopeDigest.slice(0, -1)}${(lastCharacter ^ 1).toString(16)}`;
    const result = await withDatabase(async ({ resource, access }) => ({
      reason: await rejectionReason(resource, access, plan({ digest: alteredDigest })),
      plans: await planCount(resource, access),
    }));

    expect(result.reason).toBe('digest_mismatch');
    expect(result.plans).toEqual([{ total: 0 }]);
  });

  it('rejects a digest of the envelope encoded in insertion order rather than canonical key order', async () => {
    const result = await withDatabase(async ({ resource, access }) =>
      rejectionReason(resource, access, plan({ digest: sha256(insertionOrderEnvelopeBytes) })),
    );

    expect(result).toBe('digest_mismatch');
  });

  it('rejects effect facts whose posture, workspace, or effect type disagrees with the plan and stores no plan', async () => {
    const result = await withDatabase(async ({ resource, access }) => ({
      posture: await rejectionReason(
        resource,
        access,
        plan({ effectFacts: { ...effectFacts, executionPosture: 'paper_mode' } }),
      ),
      workspace: await rejectionReason(
        resource,
        access,
        plan({ effectFacts: { ...effectFacts, workspaceId: 'other-workspace' } }),
      ),
      effectType: await rejectionReason(
        resource,
        access,
        plan({ effectFacts: { ...effectFacts, effectType: 'transfer' } }),
      ),
      plans: await planCount(resource, access),
    }));

    expect(result).toEqual({
      posture: 'execution_posture_mismatch',
      workspace: 'workspace_mismatch',
      effectType: 'effect_type_mismatch',
      plans: [{ total: 0 }],
    });
  });

  it('rejects effect facts that fail the effect facts schema', async () => {
    const withoutCount: Record<string, unknown> = { ...effectFacts };
    delete withoutCount.count;
    const result = await withDatabase(async ({ resource, access }) => ({
      missingCount: await rejectionReason(resource, access, plan({ effectFacts: withoutCount })),
      unsortedInstruments: await rejectionReason(
        resource,
        access,
        plan({ effectFacts: { ...effectFacts, instrumentIds: ['VTK-USD', 'ABC-USD'] } }),
      ),
      nonCanonicalNotional: await rejectionReason(
        resource,
        access,
        plan({ effectFacts: { ...effectFacts, worstCaseNotional: '100.50' } }),
      ),
    }));

    expect(result).toEqual({
      missingCount: 'invalid_effect_facts',
      unsortedInstruments: 'invalid_effect_facts',
      nonCanonicalNotional: 'invalid_effect_facts',
    });
  });

  it('accepts validity windows of exactly 60,000 and 86,400,000 milliseconds and rejects 59,999 and 86,400,001', async () => {
    const result = await withDatabase(async ({ resource, access }) => ({
      belowMinimum: await rejectionReason(
        resource,
        access,
        plan({ validUntil: '2026-10-08T12:00:59.999Z' }),
      ),
      minimum: (await store(resource, access, plan({ validUntil: '2026-10-08T12:01:00.000Z' })))
        .validUntil,
      maximum: (await store(resource, access, plan({ validUntil: '2026-10-09T12:00:00.000Z' })))
        .validUntil,
      aboveMaximum: await rejectionReason(
        resource,
        access,
        plan({ validUntil: '2026-10-09T12:00:00.001Z' }),
      ),
      plans: await planCount(resource, access),
    }));

    expect(result).toEqual({
      belowMinimum: 'validity_out_of_bounds',
      minimum: '2026-10-08T12:01:00.000Z',
      maximum: '2026-10-09T12:00:00.000Z',
      aboveMaximum: 'validity_out_of_bounds',
      plans: [{ total: 2 }],
    });
  });

  it('measures the validity window between instants when the expiry carries a time zone offset', async () => {
    const result = await withDatabase(async ({ resource, access }) => ({
      belowMinimum: await rejectionReason(
        resource,
        access,
        plan({ validUntil: '2026-10-08T13:00:59.999+01:00' }),
      ),
      minimum: (
        await store(resource, access, plan({ validUntil: '2026-10-08T13:01:00.000+01:00' }))
      ).validUntil,
      beforeCreation: await rejectionReason(
        resource,
        access,
        plan({ validUntil: '2026-10-08T11:59:00.000Z' }),
      ),
    }));

    expect(result).toEqual({
      belowMinimum: 'validity_out_of_bounds',
      minimum: '2026-10-08T13:01:00.000+01:00',
      beforeCreation: 'validity_out_of_bounds',
    });
  });

  it('rejects a malformed plan or recorded time before storing any plan', async () => {
    const result = await withDatabase(async ({ resource, access }) => ({
      arrayEnvelope: await rejectionReason(
        resource,
        access,
        plan({ envelope: ['buy', '10'], digest: sha256('["buy","10"]') }),
      ),
      unknownField: await rejectionReason(resource, access, plan({ selectedGrant: 'sta_any' })),
      malformedPrincipal: await rejectionReason(
        resource,
        access,
        plan({ principal: { kind: 'agent', id: 'agent with spaces' } }),
      ),
      unknownPrincipalKind: await rejectionReason(
        resource,
        access,
        plan({ principal: { kind: 'service', id: firstAgent.id } }),
      ),
      malformedExpiry: await rejectionReason(resource, access, plan({ validUntil: 'tomorrow' })),
      malformedRecordedAt: await rejectionReason(resource, access, plan(), 'yesterday'),
      plans: await planCount(resource, access),
    }));

    expect(result).toEqual({
      arrayEnvelope: 'invalid_plan',
      unknownField: 'invalid_plan',
      malformedPrincipal: 'invalid_plan',
      unknownPrincipalKind: 'invalid_plan',
      malformedExpiry: 'invalid_plan',
      malformedRecordedAt: 'invalid_recorded_at',
      plans: [{ total: 0 }],
    });
  });

  it('gives each stored plan its own generated plan identifier', async () => {
    const identifiers = await withDatabase(async ({ resource, access }) => [
      (await store(resource, access, plan())).id,
      (await store(resource, access, plan())).id,
    ]);

    expect(identifiers[0]).toMatch(/^pln_[0-9a-f]{32}$/u);
    expect(identifiers[1]).toMatch(/^pln_[0-9a-f]{32}$/u);
    expect(identifiers[0]).not.toBe(identifiers[1]);
  });
});

describe('plan privacy', () => {
  it("returns another principal's plan, or its creator's plan read from another workspace, exactly as an unknown plan and returns it to its creator", async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const stored = await store(resource, access, plan());
      return read(resource, (context) => ({
        stored,
        creator: readStoredPlanForPrincipal(context, {
          access,
          planId: stored.id,
          principal: firstAgent,
          workspaceId: 'default',
        }),
        otherWorkspace: readStoredPlanForPrincipal(context, {
          access,
          planId: stored.id,
          principal: firstAgent,
          workspaceId: 'workspace-other',
        }),
        otherAgent: readStoredPlanForPrincipal(context, {
          access,
          planId: stored.id,
          principal: secondAgent,
          workspaceId: 'default',
        }),
        otherKindSameId: readStoredPlanForPrincipal(context, {
          access,
          planId: stored.id,
          principal: { kind: 'automation', id: firstAgent.id },
          workspaceId: 'default',
        }),
        unknown: readStoredPlanForPrincipal(context, {
          access,
          planId: `pln_${hex('9')}`,
          principal: firstAgent,
          workspaceId: 'default',
        }),
      }));
    });

    expect(result.creator).toEqual(result.stored);
    expect(result.unknown).toBeNull();
    expect(result.otherAgent).toEqual(result.unknown);
    expect(result.otherKindSameId).toEqual(result.unknown);
    expect(result.otherWorkspace).toEqual(result.unknown);
  });
});

describe('actions idempotency bindings', () => {
  it('classifies a key with no binding as new', async () => {
    const found = await withDatabase(async ({ resource, access }) => lookup(resource, access));

    expect(found).toBeNull();
    expect(
      classifyIdempotency(found, {
        operationContractDigest: proposeContractDigest,
        intentDigest: firstIntentDigest,
      }),
    ).toEqual({ kind: 'new' });
  });

  it('replays the first target for the same key and intent digest', async () => {
    const cancellationTarget = {
      kind: 'cancellation_request',
      id: cancellationRequestId(`acr_${hex('c')}`),
    } as const;
    const result = await withDatabase(async ({ resource, access }) => {
      await insertBinding(resource, access, binding());
      await insertBinding(
        resource,
        access,
        binding({
          operationId: 'action.cancel',
          operationContractDigest: 'd'.repeat(64),
          intentDigest: secondIntentDigest,
          target: cancellationTarget,
        }),
      );
      return {
        proposal: await lookup(resource, access),
        cancellation: await lookup(resource, access, { operationId: 'action.cancel' }),
      };
    });

    expect(result.proposal).toEqual(binding());
    expect(
      classifyIdempotency(result.proposal, {
        operationContractDigest: proposeContractDigest,
        intentDigest: firstIntentDigest,
      }),
    ).toEqual({
      kind: 'replay',
      target: { kind: 'action', id: firstActionId },
    });
    expect(
      classifyIdempotency(result.cancellation, {
        operationContractDigest: 'd'.repeat(64),
        intentDigest: secondIntentDigest,
      }),
    ).toEqual({
      kind: 'replay',
      target: cancellationTarget,
    });
  });

  it('classifies the same key with another intent digest as a conflict', async () => {
    const found = await withDatabase(async ({ resource, access }) => {
      await insertBinding(resource, access, binding());
      return lookup(resource, access);
    });

    expect(
      classifyIdempotency(found, {
        operationContractDigest: proposeContractDigest,
        intentDigest: secondIntentDigest,
      }),
    ).toEqual({ kind: 'conflict' });
  });

  it('classifies the same key and intent under another operation contract digest as a conflict, so a repeat after an upgrade makes no second record', async () => {
    const found = await withDatabase(async ({ resource, access }) => {
      await insertBinding(resource, access, binding());
      return lookup(resource, access);
    });

    expect(
      classifyIdempotency(found, {
        operationContractDigest: 'd'.repeat(64),
        intentDigest: firstIntentDigest,
      }),
    ).toEqual({ kind: 'conflict' });
  });

  it('scopes a key to its principal and workspace', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      await insertBinding(resource, access, binding());
      return {
        otherAgent: await lookup(resource, access, { principal: secondAgent }),
        otherKindSameId: await lookup(resource, access, {
          principal: { kind: 'automation', id: firstAgent.id },
        }),
        otherWorkspace: await lookup(resource, access, { workspaceId: 'other-workspace' }),
      };
    });

    expect(result).toEqual({ otherAgent: null, otherKindSameId: null, otherWorkspace: null });
  });

  it('fails a second binding for the same key with a storage transaction error and keeps the first target', async () => {
    const result = await withDatabase(async ({ resource, access }) => {
      const first = await insertBinding(resource, access, binding());
      const second = await insertBinding(
        resource,
        access,
        binding({
          intentDigest: secondIntentDigest,
          target: { kind: 'action', id: secondActionId },
        }),
      );
      return { first, second, found: await lookup(resource, access) };
    });

    expect(result.first._tag).toBe('Success');
    expect(result.second).toMatchObject({
      _tag: 'Failure',
      failure: matching.any(StorageTransactionError),
    });
    expect(result.found).toEqual(binding());
  });
});
