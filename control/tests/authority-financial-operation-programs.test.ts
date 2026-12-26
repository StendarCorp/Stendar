import { Buffer } from 'node:buffer';
import { Context, Effect, Scope } from 'effect';
import type { ActionRow } from '@stendar/control/actions/assembly';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS } from '@stendar/control/authority/approval-settings/assembly';
import {
  makeFinancialAuthorityOperationComposition,
  type ProposalOperationDependencies,
} from '@stendar/control/authority/financial-operations';
import {
  describeScopedOperation,
  makeOperationDispatcher,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type InvocationDispatchResult,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeEmergencyStop } from '@stendar/control/coordination/emergency-stop';
import { makeFinancialAuthorityPrograms } from '@stendar/control/coordination/owner-programs';
import {
  ControlChangeProposalV2Schema,
  controlChangeDisclosureDigest,
  controlChangeRequestId,
  controlChangeRevisionDigest,
} from '@stendar/control/authority/control-changes';
import { applyAcceptedPolicyChange } from '@stendar/control/authority/policy/assembly';
import { StandingAuthorizationDocumentSchema } from '@stendar/control/authority/standing-authorizations';
import { applyAcceptedStandingAuthorization } from '@stendar/control/authority/standing-authorizations/assembly';
import type { EmergencyCapability, EmergencyScope } from '@stendar/control/authority/emergency';
import { applyAcceptedEmergencyAuthority } from '@stendar/control/authority/emergency/assembly';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  seedAgentInWorkspace,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';
import { matching } from '../../tests/matchers.js';
import { pendingAction } from './support/emergency-stop-fixtures.js';
import type { AlterableTestDatabase } from './support/sqlite-test-database.js';
import { ownerDecidesEveryGrant } from './support/owner-decision.js';

const iso = (milliseconds: number): string => new Date(milliseconds).toISOString();
const day = 86_400_000;
const globalScope: EmergencyScope = { kind: 'global' };
const activeFamilies = ['authority', 'policy', 'standing-authorizations'].map((family) => ({
  family,
  status: 'active' as const,
  restoringUnit: null,
}));

const agentPrincipal = (principalId: string, scopes: readonly string[] = []) =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId,
    principalKind: 'agent',
    credentialId: `credential-${principalId}`,
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId: 'default',
    scopes,
  });

const agent = agentPrincipal('agent-1');

const human = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-financial-authority',
  sessionId: 'session-human-1',
  authenticatedAt: iso(financialStart),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: ['standing-authorizations:read'],
});

const selfScope = (principalId: string) => ({
  kind: 'self' as const,
  principalKind: 'agent' as const,
  principalId,
});

const unusedProposalPrograms = new Proxy({} as object, {
  get: () => () => {
    throw new Error('financial authority tests run no proposal program');
  },
}) as ProposalOperationDependencies;

interface OperationsHarness {
  readonly financial: FinancialHarness<AlterableTestDatabase>;
  readonly describe: (
    principal: VerifiedPrincipalContext,
    operationId: string,
  ) => ReturnType<typeof describeScopedOperation>;
  readonly dispatch: (
    principal: VerifiedPrincipalContext,
    operationId: string,
    input: unknown,
  ) => Promise<InvocationDispatchResult>;
  readonly invoke: (
    principal: VerifiedPrincipalContext,
    operationId: string,
    input: unknown,
  ) => Promise<unknown>;
}

const withOperations = <A>(run: (harness: OperationsHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const definition of APPROVAL_SETTINGS_PERSISTENCE_DEFINITIONS) {
        financial.access.execute(context, definition.createStatement);
      }
    });
    const dependencies = {
      resource: financial.resource,
      access: financial.access,
      clock: financial.clock,
      cancelling: Context.make(Scope.Scope, financial.scope),
    };
    const { registry } = makeFinancialAuthorityOperationComposition({
      proposal: unusedProposalPrograms,
      financial: {
        emergencyStop: makeEmergencyStop(dependencies).emergencyStop,
        ...makeFinancialAuthorityPrograms(dependencies),
        now: () => financial.readings.wallClockMilliseconds,
      },
    });
    const dispatcher = makeOperationDispatcher({
      grantAuthorization: ownerDecidesEveryGrant,
      registry,
      capabilityActivations: activeFamilies,
      disclosureProfiles: Object.fromEntries(
        registry.snapshot.operations.map((operation) => {
          const resolved = registry.resolve(operation.operationId);
          if (resolved === undefined)
            throw new Error(`the registry does not resolve ${operation.operationId}`);
          return [resolved.contract.access.disclosureProfile, (output: unknown) => output] as const;
        }),
      ),
    });
    let traceNumber = 0;
    const dispatch = async (
      principal: VerifiedPrincipalContext,
      operationId: string,
      input: unknown,
    ): Promise<InvocationDispatchResult> => {
      const published = registry.snapshot.operations.find(
        (entry) => entry.operationId === operationId,
      );
      if (published === undefined) throw new Error(`missing operation ${operationId}`);
      traceNumber += 1;
      return Effect.runPromise(
        dispatcher.dispatch({
          principal,
          operation: OperationReferenceSchema.parse({
            revision: 'operation-reference.v1',
            kind: 'operation-reference',
            operationId: published.operationId,
            contractVersion: published.contractVersion,
            inputDigest: published.inputDigest,
            outputDigest: published.outputDigest,
            contractDigest: published.contractDigest,
          }),
          input,
          trace: TraceCorrelationSchema.parse({
            revision: 'trace-correlation.v1',
            kind: 'trace-correlation',
            traceId: `trace-financial-${String(traceNumber)}`,
            requestId: `request-financial-${String(traceNumber)}`,
          }),
        }),
      );
    };
    const invoke = async (
      principal: VerifiedPrincipalContext,
      operationId: string,
      input: unknown,
    ): Promise<unknown> => {
      const result = await dispatch(principal, operationId, input);
      if (result.kind !== 'normalized-result') {
        throw new Error(`expected a normalized result ${JSON.stringify(result)}`);
      }
      return result.output;
    };
    return run({
      financial,
      describe: (principal, operationId) =>
        describeScopedOperation(registry, operationId, principal, activeFamilies),
      dispatch,
      invoke,
    });
  });

const stopRequest = (scope: unknown, idempotencyKey: string) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  scope,
});

let grantNumber = 0;

const grantEmergency = (
  financial: FinancialHarness,
  capability: EmergencyCapability,
  scope: EmergencyScope,
) => {
  grantNumber += 1;
  return financial.write((context) =>
    applyAcceptedEmergencyAuthority(context, {
      appendAudit: () => undefined,
      access: financial.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${grantNumber.toString(16).padStart(32, '0')}`),
        requester: { kind: 'human', id: 'human-1' },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'execution_controls',
        proposal: { kind: 'grant_emergency_authority', capability, scope },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: `caller-emergency-grant-${String(grantNumber)}`,
        assignment: null,
      },
    }),
  );
};

const grantDocument = (principalId: string, grant = 0) =>
  StandingAuthorizationDocumentSchema.parse({
    subject: { principalKind: 'agent', principalId },
    workspaceId: 'default',
    effectType: 'exchange',
    accounts: { kind: 'list', values: ['venue-account-1', `venue-account-grant-${String(grant)}`] },
    instruments: { kind: 'list', values: ['VTK-USD'] },
    sides: { kind: 'any' },
    executionPostures: { kind: 'list', values: ['verification_fixture'] },
    executionBindings: { kind: 'any' },
    perActionNotional: { kind: 'bounded', amount: '10' },
    rollingNotional: { kind: 'bounded', amount: '100', windowMilliseconds: day },
    rollingCount: { kind: 'bounded', count: 10, windowMilliseconds: day },
    expiry: { kind: 'no_expiry' },
    composition: { kind: 'standalone_only' },
    uncertainty: { kind: 'none' },
  });

const createStandingGrant = async (
  financial: FinancialHarness,
  principalId: string,
  document = grantDocument(principalId, grantNumber + 1),
) => {
  grantNumber += 1;
  await financial.write((context) =>
    applyAcceptedStandingAuthorization(context, {
      appendAudit: () => undefined,
      access: financial.access,
      humanId: enrolledHuman,
      recordedAt: iso(financialStart),
      request: {
        id: controlChangeRequestId(`ccr_${grantNumber.toString(16).padStart(32, '0')}`),
        requester: { kind: 'agent', id: principalId },
        requesterDisplayName: null,
        workspaceId: 'default',
        category: 'financial_authority',
        proposal: { kind: 'create_standing_authorization', document },
        revisionDigest: 'ab'.repeat(32),
        disclosureDigest: 'cd'.repeat(32),
        expiresAt: iso(financialStart + day),
        state: 'accepted',
        pendingReason: null,
        decisionEpoch: 1,
        recordVersion: 2,
        callerRequestId: `caller-standing-grant-${String(grantNumber)}`,
        assignment: null,
      },
    }),
  );
  const rows = await financial.query(
    'SELECT id FROM stendar_authority_standing_authorizations WHERE subject_id = ? ORDER BY sequence DESC LIMIT 1',
    [principalId],
  );
  return String(rows[0]?.id);
};

const standingList = 'authority.standing-authorization.list';

const ListedPageSchema = z.object({
  kind: z.literal('listed'),
  grants: z.array(z.object({ id: z.string(), status: z.string(), version: z.number() }).loose()),
  nextCursor: z.string().nullable(),
});

const listedPage = (value: unknown) => ListedPageSchema.parse(value);

const grantIds = (value: unknown) => listedPage(value).grants.map((grant) => grant.id);

const clockBehindCheckpoint = financialStart - 600_000;

const makeTimeUncertain = async (financial: FinancialHarness) => {
  await financial.execute(
    'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
    [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
  );
  financial.readings.wallClockMilliseconds = clockBehindCheckpoint;
  financial.readings.monotonicMilliseconds = financialStart + 1_000;
};

afterEach(removeFinancialDatabases);

const humanOnlyCalls = [
  ['authority.emergency.resume', stopRequest(globalScope, 'agent-resume')],
  [
    'authority.emergency.self-stop.enable',
    { principalKind: 'agent', principalId: 'agent-1', expectedVersion: 0 },
  ],
  [
    'authority.emergency.self-stop.disable',
    { principalKind: 'agent', principalId: 'agent-1', expectedVersion: 0 },
  ],
  ['authority.approval-settings.read', {}],
  [
    'authority.approval-settings.set',
    { settingKey: 'global', value: { kind: 'no_expiry' }, expectedVersion: 0 },
  ],
  ['authority.standing-authorization.revoke', { id: `sta_${'0'.repeat(32)}`, expectedVersion: 1 }],
  ['authority.emergency.grant.revoke', { capability: 'resume', scope: globalScope }],
] as const;

describe('financial authority operations over the coordination programs and SQLite', () => {
  it('hides every human-only operation from an agent in discovery and dispatch while a human sees it available', async () => {
    await withOperations(async ({ describe: describeFor, dispatch }) => {
      for (const [operationId, input] of humanOnlyCalls) {
        expect(describeFor(agent, operationId), operationId).toBeUndefined();
        expect(await dispatch(agent, operationId, input), operationId).toMatchObject({
          kind: 'invocation-rejected',
          code: 'OPERATION_UNKNOWN',
        });
        expect(describeFor(human, operationId), operationId).toMatchObject({
          availability: 'available',
        });
      }
    });
  });

  describe('authority.emergency.stop', () => {
    it('lets an agent stop its own self scope with no issued scope and replays the same key without cancelling again', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await seedAgentInWorkspace(financial, 'agent-1', 'default');
        const first = await invoke(
          agent,
          'authority.emergency.stop',
          stopRequest(selfScope('agent-1'), 'self-stop-1'),
        );
        const replay = await invoke(
          agent,
          'authority.emergency.stop',
          stopRequest(selfScope('agent-1'), 'self-stop-1'),
        );

        expect(first).toStrictEqual({
          kind: 'stopped',
          restrictionId: matching.stringMatching(/^emr_[0-9a-f]{32}$/u),
          scopeKey: 'self:agent:agent-1',
          cancelledActionIds: [],
          cancelledActionCount: 0,
          replayed: false,
        });
        expect(replay).toStrictEqual({
          ...(first as object),
          cancelledActionIds: null,
          cancelledActionCount: null,
          replayed: true,
        });
      });
    });

    const waitUnder = async (financial: FinancialHarness, count: number) => {
      await grantEmergency(financial, 'stop', globalScope);
      const waiting: ActionRow[] = [];
      for (let index = 0; index < count; index += 1) waiting.push(await pendingAction(financial));
      return waiting;
    };

    it.each([
      [2, true],
      [1_000, true],
      [1_001, false],
    ])(
      'gives the number of the %i actions it cancelled, and names them unless there are more than it lists',
      async (count, isListed) => {
        await withOperations(async ({ financial, invoke }) => {
          const waiting = await waitUnder(financial, count);

          expect(
            await invoke(human, 'authority.emergency.stop', stopRequest(globalScope, 'stop-1')),
          ).toStrictEqual({
            kind: 'stopped',
            restrictionId: matching.stringMatching(/^emr_[0-9a-f]{32}$/u),
            scopeKey: 'global',
            cancelledActionIds: isListed
              ? waiting.map((action) => action.record.id).toSorted()
              : null,
            cancelledActionCount: count,
            replayed: false,
          });
        });
      },
      60_000,
    );

    it('gives no number and names nothing when it cannot tell whether a waiting action was covered', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const [damaged] = await waitUnder(financial, 2);
        await financial.execute(
          "UPDATE stendar_actions_plans SET effect_facts_json = json_remove(effect_facts_json, '$.bindingId') WHERE id = ?",
          [String(damaged?.record.planId)],
        );

        expect(
          await invoke(human, 'authority.emergency.stop', stopRequest(globalScope, 'stop-1')),
        ).toMatchObject({
          kind: 'stopped',
          cancelledActionIds: null,
          cancelledActionCount: null,
          replayed: false,
        });
      });
    });

    it('gives no number for a repeat of a stop that cancelled something', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await waitUnder(financial, 2);
        const request = stopRequest(globalScope, 'stop-1');
        const first = await invoke(human, 'authority.emergency.stop', request);

        expect(first).toMatchObject({ cancelledActionCount: 2 });
        expect(await invoke(human, 'authority.emergency.stop', request)).toStrictEqual({
          ...(first as object),
          cancelledActionIds: null,
          cancelledActionCount: null,
          replayed: true,
        });
      });
    });

    it('rejects a stop key reused for a different scope as an idempotency mismatch', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await grantEmergency(financial, 'stop', globalScope);
        await invoke(human, 'authority.emergency.stop', stopRequest(globalScope, 'stop-1'));

        expect(
          await invoke(
            human,
            'authority.emergency.stop',
            stopRequest({ kind: 'connector', bindingId: 'venue-a' }, 'stop-1'),
          ),
        ).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      });
    });

    it('refuses a scope outside the emergency scope schema at the dispatcher and records no restriction', async () => {
      await withOperations(async ({ financial, dispatch }) => {
        for (const scope of [
          { kind: 'pairing', pairingId: 'pairing-1' },
          { kind: 'self', principalKind: 'human', principalId: 'human-1' },
          { kind: 'global', extra: true },
        ]) {
          expect(
            await dispatch(agent, 'authority.emergency.stop', stopRequest(scope, 'hostile-stop')),
            JSON.stringify(scope),
          ).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
        }
        expect(
          await financial.query('SELECT id FROM stendar_authority_emergency_restrictions'),
        ).toStrictEqual([]);
      });
    });

    it('forbids a human without a covering stop grant', async () => {
      await withOperations(async ({ invoke }) => {
        expect(
          await invoke(human, 'authority.emergency.stop', stopRequest(globalScope, 'stop-1')),
        ).toStrictEqual({ kind: 'forbidden' });
      });
    });

    it("answers unknown when an agent targets another agent's self scope", async () => {
      await withOperations(async ({ invoke }) => {
        expect(
          await invoke(
            agent,
            'authority.emergency.stop',
            stopRequest(selfScope('agent-2'), 'other-stop-1'),
          ),
        ).toStrictEqual({ kind: 'unknown' });
      });
    });

    it('stops the global scope for a human holding a global stop grant while trusted time is uncertain', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await grantEmergency(financial, 'stop', globalScope);
        await makeTimeUncertain(financial);

        expect(
          await invoke(
            human,
            'authority.emergency.stop',
            stopRequest(globalScope, 'global-stop-1'),
          ),
        ).toMatchObject({ kind: 'stopped', scopeKey: 'global', replayed: false });
        expect(
          await financial.query(
            'SELECT scope_key, recorded_at FROM stendar_authority_emergency_restrictions',
          ),
        ).toStrictEqual([{ scope_key: 'global', recorded_at: iso(clockBehindCheckpoint) }]);
      });
    });
  });

  describe('authority.emergency.list', () => {
    const humanScopes: readonly EmergencyScope[] = [
      globalScope,
      { kind: 'workspace', workspaceId: 'default' },
      { kind: 'workspace', workspaceId: 'other-workspace' },
      { kind: 'connector', bindingId: 'venue-a' },
    ];

    const stopEverywhere = async (harness: OperationsHarness) => {
      for (const [index, scope] of humanScopes.entries()) {
        await grantEmergency(harness.financial, 'stop', scope);
        await harness.invoke(
          human,
          'authority.emergency.stop',
          stopRequest(scope, `human-stop-${String(index)}`),
        );
      }
      await seedAgentInWorkspace(harness.financial, 'agent-1', 'default');
      await seedAgentInWorkspace(harness.financial, 'agent-2', 'default');
      await harness.invoke(
        agent,
        'authority.emergency.stop',
        stopRequest(selfScope('agent-1'), 'agent-1-stop'),
      );
      await harness.invoke(
        agentPrincipal('agent-2'),
        'authority.emergency.stop',
        stopRequest(selfScope('agent-2'), 'agent-2-stop'),
      );
    };

    const scopeKeys = (listed: unknown) =>
      (listed as { restrictions: { scopeKey: string }[] }).restrictions
        .map((restriction) => restriction.scopeKey)
        .sort();

    it("shows an agent the global, own-workspace, connector, and own self restrictions but not another agent's self or another workspace, with no grants", async () => {
      await withOperations(async (harness) => {
        await stopEverywhere(harness);

        const listed = await harness.invoke(agent, 'authority.emergency.list', {});

        expect(scopeKeys(listed)).toStrictEqual([
          'connector:venue-a',
          'global',
          'self:agent:agent-1',
          'workspace:default',
        ]);
        expect(listed).toMatchObject({
          kind: 'emergency',
          grants: [],
          selfStop: { enabled: true },
        });
        expect((listed as { restrictions: unknown[] }).restrictions).toContainEqual({
          restrictionId: matching.stringMatching(/^emr_[0-9a-f]{32}$/u),
          scopeKey: 'self:agent:agent-1',
          scope: selfScope('agent-1'),
          stoppedAt: iso(financialStart),
        });
      });
    });

    it('shows a human every active restriction and its own active grants with no self-stop setting', async () => {
      await withOperations(async (harness) => {
        await stopEverywhere(harness);

        const listed = await harness.invoke(human, 'authority.emergency.list', {});

        expect(scopeKeys(listed)).toStrictEqual([
          'connector:venue-a',
          'global',
          'self:agent:agent-1',
          'self:agent:agent-2',
          'workspace:default',
          'workspace:other-workspace',
        ]);
        expect(listed).toMatchObject({ kind: 'emergency', selfStop: null });
        expect(
          (listed as { grants: { capability: string; scopeKey: string }[] }).grants.map(
            (grant) => `${grant.capability}@${grant.scopeKey}`,
          ),
        ).toStrictEqual([
          'stop@global',
          'stop@workspace:default',
          'stop@workspace:other-workspace',
          'stop@connector:venue-a',
        ]);
      });
    });

    const allowDamage = 'PRAGMA ignore_check_constraints = ON; PRAGMA foreign_keys = OFF';
    const connectorStop = "scope_key = 'connector:venue-a'";
    const stoppedScopes = [
      { scopeKey: 'global', stoppedAt: iso(financialStart) },
      { scopeKey: 'connector:venue-a', stoppedAt: iso(financialStart) },
    ];
    const grantsOf = ['global', 'connector:venue-a'].map((scopeKey) => ({
      capability: 'stop',
      scopeKey,
    }));

    it.each([
      [
        'the record of one stop is lost',
        `DROP TRIGGER stendar_authority_emergency_restrictions_kept_delete; DELETE FROM stendar_authority_emergency_restrictions WHERE ${connectorStop}`,
        human,
        [stoppedScopes[0], { scopeKey: 'connector:venue-a', stoppedAt: null }],
        { grants: grantsOf, unreadableGrantCount: 0, selfStop: null },
      ],
      [
        'the record of one stop is damaged',
        `DROP TRIGGER stendar_authority_emergency_restrictions_kept_update; UPDATE stendar_authority_emergency_restrictions SET recorded_at = 'yesterday' WHERE ${connectorStop}`,
        human,
        [stoppedScopes[0], { scopeKey: 'connector:venue-a', stoppedAt: null }],
        { grants: grantsOf, unreadableGrantCount: 0, selfStop: null },
      ],
      [
        'the read of the stop records fails',
        'ALTER TABLE stendar_authority_emergency_restrictions RENAME TO elsewhere',
        human,
        stoppedScopes.map(({ scopeKey }) => ({ scopeKey, stoppedAt: null })),
        { grants: grantsOf, unreadableGrantCount: 0, selfStop: null },
      ],
      [
        'one grant is damaged',
        `UPDATE stendar_authority_emergency_grants SET scope_json = '{}' WHERE ${connectorStop}`,
        human,
        stoppedScopes,
        { grants: grantsOf.slice(0, 1), unreadableGrantCount: 1, selfStop: null },
      ],
      [
        'the read of the grants fails',
        'ALTER TABLE stendar_authority_emergency_grants RENAME TO elsewhere',
        human,
        stoppedScopes,
        { grants: null, unreadableGrantCount: null, selfStop: null },
      ],
      [
        'the self-stop setting is damaged',
        "UPDATE stendar_authority_self_stop_settings SET enabled = 'perhaps'",
        agent,
        stoppedScopes,
        { grants: [], selfStop: { enabled: null } },
      ],
      [
        'the read of the self-stop setting fails',
        'ALTER TABLE stendar_authority_self_stop_settings RENAME TO elsewhere',
        agent,
        stoppedScopes,
        { grants: [], selfStop: { enabled: null } },
      ],
    ])(
      'still lists every stop, and says what is not available, when %s',
      async (_name, damage, principal, restrictions, rest) => {
        await withOperations(async ({ financial, invoke }) => {
          await seedAgentInWorkspace(financial, 'agent-1', 'default');
          await invoke(human, 'authority.emergency.self-stop.enable', {
            principalKind: 'agent',
            principalId: 'agent-1',
            expectedVersion: 0,
          });
          for (const [scope, key] of [
            [globalScope, 'global-stop'],
            [{ kind: 'connector', bindingId: 'venue-a' }, 'connector-stop'],
          ] as const) {
            await grantEmergency(financial, 'stop', scope);
            await invoke(human, 'authority.emergency.stop', stopRequest(scope, key));
          }
          financial.resource.alter((database) => {
            database.exec(`${allowDamage}; ${damage}`);
          });

          expect(await invoke(principal, 'authority.emergency.list', {})).toMatchObject({
            restrictions,
            unreadableStops: [],
            ...rest,
          });
        });
      },
    );

    it('lists a readable stop, one without its record and one that it cannot read side by side', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await grantEmergency(financial, 'stop', globalScope);
        for (const bindingId of ['venue-a', 'venue-b', 'venue-c']) {
          await invoke(
            human,
            'authority.emergency.stop',
            stopRequest({ kind: 'connector', bindingId }, `stop-${bindingId}`),
          );
        }
        financial.resource.alter((database) => {
          database.exec(
            `${allowDamage}; DROP TRIGGER stendar_authority_emergency_restrictions_kept_delete; DELETE FROM stendar_authority_emergency_restrictions WHERE scope_key = 'connector:venue-b'; DROP TRIGGER stendar_authority_emergency_standings_follows_records; UPDATE stendar_authority_emergency_standings SET stop_number = 'none' WHERE scope_key = 'connector:venue-c'`,
          );
        });

        expect(await invoke(human, 'authority.emergency.list', {})).toMatchObject({
          restrictions: [
            { scopeKey: 'connector:venue-a', stoppedAt: iso(financialStart) },
            { scopeKey: 'connector:venue-b', stoppedAt: null },
          ],
          unreadableStops: [{ scopeKey: 'connector:venue-c' }],
        });
      });
    });

    it('answers no list at all when it cannot read which scopes are stopped', async () => {
      await withOperations(async ({ financial, dispatch }) => {
        financial.resource.alter((database) => {
          database.exec('ALTER TABLE stendar_authority_emergency_standings RENAME TO elsewhere');
        });

        expect((await dispatch(human, 'authority.emergency.list', {})).kind).not.toBe(
          'normalized-result',
        );
      });
    });
  });

  describe('authority.emergency.self-stop enable and disable', () => {
    const agentOne = { principalKind: 'agent', principalId: 'agent-1' };
    const disabled = { ...agentOne, enabled: false };

    it('refuses a principal that no identity record knows with the typed unknown output and stores no setting', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const result = await invoke(human, 'authority.emergency.self-stop.disable', {
          ...agentOne,
          expectedVersion: 0,
        });

        expect(result).toStrictEqual({ kind: 'unknown' });
        expect(
          await financial.query('SELECT * FROM stendar_authority_self_stop_settings'),
        ).toStrictEqual([]);
      });
    });

    it("disables an agent's derived self-stop at version 1 so its self-stop answers unknown", async () => {
      await withOperations(async ({ financial, invoke }) => {
        await seedAgentInWorkspace(financial, 'agent-1', 'default');
        expect(
          await invoke(human, 'authority.emergency.self-stop.disable', {
            ...agentOne,
            expectedVersion: 0,
          }),
        ).toStrictEqual({ kind: 'set', setting: { ...disabled, version: 1 } });
        expect(
          await invoke(
            agent,
            'authority.emergency.stop',
            stopRequest(selfScope('agent-1'), 'disabled-self-stop'),
          ),
        ).toStrictEqual({ kind: 'unknown' });
        expect(await invoke(agent, 'authority.emergency.list', {})).toMatchObject({
          selfStop: { enabled: false },
        });
      });
    });

    it("enables a disabled agent's derived self-stop at version 2 through the enable operation", async () => {
      await withOperations(async ({ financial, invoke }) => {
        await seedAgentInWorkspace(financial, 'agent-1', 'default');
        await invoke(human, 'authority.emergency.self-stop.disable', {
          ...agentOne,
          expectedVersion: 0,
        });

        expect(
          await invoke(human, 'authority.emergency.self-stop.enable', {
            ...agentOne,
            expectedVersion: 1,
          }),
        ).toStrictEqual({ kind: 'set', setting: { ...agentOne, enabled: true, version: 2 } });
        expect(await invoke(agent, 'authority.emergency.list', {})).toMatchObject({
          selfStop: { enabled: true },
        });
      });
    });

    it('the disable operation cannot enable self-stop, so only the enable operation grants it', async () => {
      await withOperations(async ({ financial, dispatch, invoke }) => {
        await seedAgentInWorkspace(financial, 'agent-1', 'default');
        await invoke(human, 'authority.emergency.self-stop.disable', {
          ...agentOne,
          expectedVersion: 0,
        });

        expect(
          await dispatch(human, 'authority.emergency.self-stop.disable', {
            ...agentOne,
            enabled: true,
            expectedVersion: 1,
          }),
        ).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
        expect(await invoke(agent, 'authority.emergency.list', {})).toMatchObject({
          selfStop: { enabled: false },
        });
      });
    });

    it('answers a stale expected version with the current setting and keeps it unchanged', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await seedAgentInWorkspace(financial, 'agent-1', 'default');
        await invoke(human, 'authority.emergency.self-stop.disable', {
          ...agentOne,
          expectedVersion: 0,
        });

        expect(
          await invoke(human, 'authority.emergency.self-stop.enable', {
            ...agentOne,
            expectedVersion: 0,
          }),
        ).toStrictEqual({ kind: 'version_conflict', setting: { ...disabled, version: 1 } });
      });
    });

    const damageSetting = (financial: FinancialHarness<AlterableTestDatabase>, column: string) => {
      financial.resource.alter((database) => {
        database.exec(
          `PRAGMA ignore_check_constraints = ON; UPDATE stendar_authority_self_stop_settings SET ${column} = 'perhaps'; PRAGMA ignore_check_constraints = OFF`,
        );
      });
    };

    const settingAudits = async (financial: FinancialHarness) =>
      (
        await financial.query(
          "SELECT json_extract(evidence_json, '$.enabled') AS enabled FROM stendar_audit_records WHERE event_type = 'authority.emergency.self-stop.configure' ORDER BY ordinal",
        )
      ).map(({ enabled }) => enabled === 1);

    describe.each(['enabled', 'version'])('over a stored setting whose %s is damaged', (column) => {
      it.each([
        ['enable', true, 'stopped'],
        ['disable', false, 'unknown'],
      ] as const)(
        '%s works and is audited each time, also twice in a row',
        async (change, enabled, answer) => {
          await withOperations(async ({ financial, invoke }) => {
            const set = (operation: string, expectedVersion: number) =>
              invoke(human, `authority.emergency.self-stop.${operation}`, {
                ...agentOne,
                expectedVersion,
              });
            await seedAgentInWorkspace(financial, 'agent-1', 'default');
            await set(enabled ? 'disable' : 'enable', 0);

            for (const time of [1, 2]) {
              damageSetting(financial, column);
              expect(await invoke(agent, 'authority.emergency.list', {})).toMatchObject({
                selfStop: { enabled: null },
              });
              expect(await set(change, 0), `time ${String(time)}`).toMatchObject({
                kind: 'set',
                setting: { ...agentOne, enabled },
              });
              expect(await invoke(agent, 'authority.emergency.list', {})).toMatchObject({
                selfStop: { enabled },
              });
            }

            expect(await settingAudits(financial)).toEqual([!enabled, enabled, enabled]);
            expect(
              await invoke(
                agent,
                'authority.emergency.stop',
                stopRequest(selfScope('agent-1'), 'after-repair'),
              ),
            ).toMatchObject({ kind: answer });
          });
        },
      );
    });

    it('can be changed again as usual after a damaged setting was replaced', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const set = (operation: string, expectedVersion: number) =>
          invoke(human, `authority.emergency.self-stop.${operation}`, {
            ...agentOne,
            expectedVersion,
          });
        await seedAgentInWorkspace(financial, 'agent-1', 'default');
        await set('disable', 0);
        await set('enable', 1);
        damageSetting(financial, 'enabled');
        await set('disable', 0);

        expect(await set('enable', 1)).toMatchObject({ kind: 'set', setting: { enabled: true } });
        expect(await settingAudits(financial)).toEqual([false, true, false, true]);
      });
    });

    it('stores the setting at the checkpoint time while trusted time is uncertain', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await seedAgentInWorkspace(financial, 'agent-1', 'default');
        await makeTimeUncertain(financial);

        expect(
          await invoke(human, 'authority.emergency.self-stop.disable', {
            ...agentOne,
            expectedVersion: 0,
          }),
        ).toMatchObject({ kind: 'set' });
        expect(
          await financial.query('SELECT recorded_at FROM stendar_authority_self_stop_settings'),
        ).toStrictEqual([{ recorded_at: iso(clockBehindCheckpoint) }]);
      });
    });
  });

  describe('authority.approval-settings', () => {
    const exchangeSetting = {
      settingKey: 'effect_type:exchange',
      value: { kind: 'milliseconds', milliseconds: 60_000 },
    };

    it('stores an effect-type validity at version 1 and reads it back beside the fifteen-minute default', async () => {
      await withOperations(async ({ invoke }) => {
        const set = await invoke(human, 'authority.approval-settings.set', {
          ...exchangeSetting,
          expectedVersion: 0,
        });

        expect(set).toStrictEqual({ kind: 'set', setting: { ...exchangeSetting, version: 1 } });
        expect(await invoke(human, 'authority.approval-settings.read', {})).toStrictEqual({
          kind: 'settings',
          settings: [{ ...exchangeSetting, version: 1 }],
          defaultMilliseconds: 900_000,
        });
      });
    });

    it('answers a stale expected version with the current setting and keeps it unchanged', async () => {
      await withOperations(async ({ invoke }) => {
        await invoke(human, 'authority.approval-settings.set', {
          ...exchangeSetting,
          expectedVersion: 0,
        });

        expect(
          await invoke(human, 'authority.approval-settings.set', {
            settingKey: 'effect_type:exchange',
            value: { kind: 'no_expiry' },
            expectedVersion: 0,
          }),
        ).toStrictEqual({
          kind: 'version_conflict',
          setting: { ...exchangeSetting, version: 1 },
        });
      });
    });

    it('answers invalid_key for an effect-type key with no effect name and stores nothing', async () => {
      await withOperations(async ({ invoke }) => {
        expect(
          await invoke(human, 'authority.approval-settings.set', {
            settingKey: 'effect_type:',
            value: { kind: 'no_expiry' },
            expectedVersion: 0,
          }),
        ).toStrictEqual({ kind: 'invalid_key' });
        expect(await invoke(human, 'authority.approval-settings.read', {})).toMatchObject({
          settings: [],
        });
      });
    });
  });

  describe('authority.policy.read', () => {
    const builtInDocument = { defaultDecision: 'approval_required', rules: [] };
    const denyDocument = { defaultDecision: 'deny', rules: [] };

    const storeSecondRevision = (financial: FinancialHarness) =>
      financial.write((context) => {
        const proposal = ControlChangeProposalV2Schema.parse({
          kind: 'change_policy',
          expectedRevision: 1,
          document: denyDocument,
        });
        if (proposal.kind !== 'change_policy') throw new Error('expected a policy change');
        applyAcceptedPolicyChange(context, {
          appendAudit: () => undefined,
          access: financial.access,
          humanId: enrolledHuman,
          recordedAt: iso(financialStart),
          request: {
            id: controlChangeRequestId(`ccr_${'c'.repeat(32)}`),
            requester: { kind: 'human', id: 'human-1' },
            requesterDisplayName: null,
            workspaceId: 'default',
            category: 'policy',
            proposal,
            revisionDigest: controlChangeRevisionDigest(proposal),
            disclosureDigest: controlChangeDisclosureDigest(proposal),
            expiresAt: iso(financialStart + day),
            state: 'accepted',
            pendingReason: null,
            decisionEpoch: 1,
            recordVersion: 2,
            callerRequestId: 'caller-policy-change',
            assignment: null,
          },
        });
      });

    it('reads the built-in revision 1 as active with an approval_required default when no revision is stored', async () => {
      await withOperations(async ({ invoke }) => {
        expect(await invoke(agent, 'authority.policy.read', {})).toStrictEqual({
          kind: 'policy',
          revision: 1,
          active: true,
          document: builtInDocument,
        });
      });
    });

    it('answers unknown for a revision that does not exist', async () => {
      await withOperations(async ({ invoke }) => {
        expect(await invoke(agent, 'authority.policy.read', { revision: 9 })).toStrictEqual({
          kind: 'unknown',
        });
      });
    });

    it('reads a superseded revision as inactive once a later revision is stored', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await storeSecondRevision(financial);

        expect(await invoke(human, 'authority.policy.read', {})).toStrictEqual({
          kind: 'policy',
          revision: 2,
          active: true,
          document: denyDocument,
        });
        expect(await invoke(human, 'authority.policy.read', { revision: 1 })).toStrictEqual({
          kind: 'policy',
          revision: 1,
          active: false,
          document: builtInDocument,
        });
      });
    });
  });

  describe('authority.standing-authorization.list', () => {
    const reader = agentPrincipal('agent-1', ['standing-authorizations:read']);

    it('shows an agent holding standing-authorizations:read only the grants whose subject is that agent', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const own = await createStandingGrant(financial, 'agent-1', grantDocument('agent-1'));
        await createStandingGrant(financial, 'agent-2');

        expect(await invoke(reader, 'authority.standing-authorization.list', {})).toStrictEqual({
          kind: 'listed',
          nextCursor: null,
          grants: [
            {
              id: own,
              version: 1,
              status: 'active',
              document: grantDocument('agent-1'),
              remaining: {
                notional: { kind: 'bounded', amount: '100' },
                count: { kind: 'bounded', count: 10 },
              },
              reservations: [],
            },
          ],
        });
      });
    });

    it('returns both expiry forms to an agent that reads its own grants', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const ending = StandingAuthorizationDocumentSchema.parse({
          ...grantDocument('agent-1'),
          expiry: { kind: 'at', expiresAt: iso(financialStart + 30 * day) },
        });
        await createStandingGrant(financial, 'agent-1', ending);
        await createStandingGrant(financial, 'agent-1');

        const listed = (await invoke(reader, 'authority.standing-authorization.list', {})) as {
          readonly grants: readonly { readonly document: { readonly expiry: unknown } }[];
        };
        const expiries = listed.grants.map((grant) => grant.document.expiry);

        expect(expiries).toHaveLength(2);
        expect(expiries).toEqual(
          matching.arrayContaining([
            { kind: 'at', expiresAt: iso(financialStart + 30 * day) },
            { kind: 'no_expiry' },
          ]),
        );
      });
    });

    it('pages an agent only through the grants whose subject is that agent', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const older = await createStandingGrant(financial, 'agent-1');
        await createStandingGrant(financial, 'agent-2');
        const newer = await createStandingGrant(financial, 'agent-1');
        await createStandingGrant(financial, 'agent-2');

        const first = listedPage(await invoke(reader, standingList, { limit: 1 }));
        const second = listedPage(
          await invoke(reader, standingList, { limit: 1, cursor: first.nextCursor }),
        );

        expect(first.grants.map((grant) => grant.id)).toEqual([newer]);
        expect(second.grants.map((grant) => grant.id)).toEqual([older]);
        expect(second.nextCursor).toBeNull();
      });
    });

    it('pages the workspace grants newest first and continues from the returned cursor until nextCursor is null', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const oldest = await createStandingGrant(financial, 'agent-1');
        const middle = await createStandingGrant(financial, 'agent-2');
        const newest = await createStandingGrant(financial, 'agent-1');

        const first = listedPage(await invoke(human, standingList, { limit: 2 }));
        expect(first.grants.map((grant) => grant.id)).toEqual([newest, middle]);
        expect(first.nextCursor).toEqual(matching.any(String));

        const second = listedPage(
          await invoke(human, standingList, { limit: 2, cursor: first.nextCursor }),
        );
        expect(second.grants.map((grant) => grant.id)).toEqual([oldest]);
        expect(second.nextCursor).toBeNull();
      });
    });

    it('answers invalid-request for a cursor whose claims or seal were altered', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await createStandingGrant(financial, 'agent-1');
        await createStandingGrant(financial, 'agent-1');
        const issued = listedPage(await invoke(human, standingList, { limit: 1 })).nextCursor;
        if (issued === null) throw new Error('expected a continuation cursor');
        const [payload = '', seal = ''] = issued.split('.');
        const claims = z
          .record(z.string(), z.unknown())
          .parse(JSON.parse(Buffer.from(payload, 'hex').toString('utf8')));
        const forgedPayload = Buffer.from(
          JSON.stringify({ ...claims, sequence: 1_000 }),
          'utf8',
        ).toString('hex');
        const flippedSeal = `${seal.slice(0, -1)}${seal.endsWith('0') ? '1' : '0'}`;

        for (const cursor of [
          `${forgedPayload}.${seal}`,
          `${payload}.${flippedSeal}`,
          payload,
          'not-a-cursor',
        ]) {
          expect(await invoke(human, standingList, { cursor }), cursor).toStrictEqual({
            kind: 'invalid-request',
          });
        }
      });
    });

    it('honours a cursor until 600 seconds after it was issued and answers invalid-request from then on', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const older = await createStandingGrant(financial, 'agent-1');
        await createStandingGrant(financial, 'agent-1');
        const cursor = listedPage(await invoke(human, standingList, { limit: 1 })).nextCursor;
        const advance = (milliseconds: number) => {
          financial.readings.wallClockMilliseconds += milliseconds;
          financial.readings.monotonicMilliseconds += milliseconds;
        };

        advance(599_999);
        expect(grantIds(await invoke(human, standingList, { limit: 1, cursor }))).toEqual([older]);

        advance(1);
        expect(await invoke(human, standingList, { limit: 1, cursor })).toStrictEqual({
          kind: 'invalid-request',
        });
      });
    });

    it('answers invalid-request when a principal presents a cursor issued to another principal', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const otherReader = agentPrincipal('agent-2', ['standing-authorizations:read']);
        await createStandingGrant(financial, 'agent-1');
        await createStandingGrant(financial, 'agent-2');
        await createStandingGrant(financial, 'agent-1');
        await createStandingGrant(financial, 'agent-2');
        const humanCursor = listedPage(await invoke(human, standingList, { limit: 1 })).nextCursor;
        const agentCursor = listedPage(await invoke(reader, standingList, { limit: 1 })).nextCursor;

        for (const [principal, cursor] of [
          [reader, humanCursor],
          [otherReader, agentCursor],
          [human, agentCursor],
        ] as const) {
          expect(await invoke(principal, standingList, { cursor })).toStrictEqual({
            kind: 'invalid-request',
          });
        }
      });
    });

    it('shrinks each page below the 65,536-byte output bound and continues with the grants it left out', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const wide = (grant: number) =>
          StandingAuthorizationDocumentSchema.parse({
            ...grantDocument('agent-1', grant),
            instruments: {
              kind: 'list',
              values: Array.from(
                { length: 300 },
                (_, index) => `INSTRUMENT-${String(index).padStart(4, '0')}`,
              ),
            },
          });
        const created: string[] = [];
        for (let index = 0; index < 30; index += 1) {
          created.push(await createStandingGrant(financial, 'agent-1', wide(index)));
        }

        const pages: z.infer<typeof ListedPageSchema>[] = [];
        let cursor: string | null | undefined;
        do {
          const page = listedPage(
            await invoke(human, standingList, cursor === undefined ? {} : { cursor }),
          );
          pages.push(page);
          cursor = page.nextCursor;
        } while (cursor !== null);

        expect(pages.length).toBeGreaterThan(1);
        for (const page of pages) {
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(65_536);
        }
        expect(pages.flatMap((page) => page.grants.map((grant) => grant.id))).toEqual(
          [...created].reverse(),
        );
      });
    });

    it('returns the 50 newest grants with a continuation cursor when the caller sends no limit', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const created: string[] = [];
        for (let index = 0; index < 51; index += 1) {
          created.push(await createStandingGrant(financial, 'agent-1'));
        }

        const first = listedPage(await invoke(human, standingList, {}));
        const second = listedPage(await invoke(human, standingList, { cursor: first.nextCursor }));

        expect(first.grants.map((grant) => grant.id)).toEqual(created.slice(1).reverse());
        expect(second.grants.map((grant) => grant.id)).toEqual([created[0]]);
        expect(second.nextCursor).toBeNull();
      });
    });

    it('accepts a limit from 1 to 100 and rejects 0 and 101 as invalid input', async () => {
      await withOperations(async ({ financial, dispatch, invoke }) => {
        await createStandingGrant(financial, 'agent-1');

        for (const limit of [1, 100]) {
          expect(listedPage(await invoke(human, standingList, { limit })).grants).toHaveLength(1);
        }
        for (const limit of [0, 101]) {
          expect(await dispatch(human, standingList, { limit }), String(limit)).toMatchObject({
            kind: 'invocation-rejected',
            code: 'INPUT_INVALID',
          });
        }
      });
    });

    it('keeps a revoked grant in the list with its revoked status and version', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const active = await createStandingGrant(financial, 'agent-1');
        const revoked = await createStandingGrant(financial, 'agent-1');
        await invoke(human, 'authority.standing-authorization.revoke', {
          id: revoked,
          expectedVersion: 1,
        });

        expect(
          listedPage(await invoke(human, standingList, {})).grants.map(
            ({ id, status, version }) => ({ id, status, version }),
          ),
        ).toEqual([
          { id: revoked, status: 'revoked', version: 2 },
          { id: active, status: 'active', version: 1 },
        ]);
      });
    });

    it('reports limited availability with MISSING_SCOPE to an agent without standing-authorizations:read and refuses its call', async () => {
      await withOperations(async ({ describe: describeFor, dispatch }) => {
        expect(describeFor(agent, 'authority.standing-authorization.list')).toMatchObject({
          availability: 'limited',
          blocker: { code: 'MISSING_SCOPE' },
        });
        expect(await dispatch(agent, 'authority.standing-authorization.list', {})).toMatchObject({
          kind: 'invocation-rejected',
          code: 'MISSING_SCOPE',
        });
      });
    });

    it('answers clock_uncertain instead of remaining capacity while trusted time is uncertain', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await createStandingGrant(financial, 'agent-1');
        await makeTimeUncertain(financial);

        expect(await invoke(reader, 'authority.standing-authorization.list', {})).toMatchObject({
          kind: 'clock_uncertain',
          clock: { state: 'behind-last-trusted' },
        });
      });
    });
  });

  describe('authority.standing-authorization.revoke', () => {
    it('revokes a grant at its version and answers already_revoked when the revocation repeats', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const id = await createStandingGrant(financial, 'agent-1');

        const revoked = await invoke(human, 'authority.standing-authorization.revoke', {
          id,
          expectedVersion: 1,
        });
        const repeated = await invoke(human, 'authority.standing-authorization.revoke', {
          id,
          expectedVersion: 1,
        });

        expect(revoked).toStrictEqual({ kind: 'revoked', id, version: 2, status: 'revoked' });
        expect(repeated).toStrictEqual({
          kind: 'already_revoked',
          id,
          version: 2,
          status: 'revoked',
        });
      });
    });

    it('answers version_conflict with the still-active grant when the expected version is stale', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const id = await createStandingGrant(financial, 'agent-1');

        expect(
          await invoke(human, 'authority.standing-authorization.revoke', {
            id,
            expectedVersion: 7,
          }),
        ).toStrictEqual({ kind: 'version_conflict', id, version: 1, status: 'active' });
        expect(
          await financial.query(
            'SELECT status, version FROM stendar_authority_standing_authorizations WHERE id = ?',
            [id],
          ),
        ).toStrictEqual([{ status: 'active', version: 1 }]);
      });
    });

    it('rolls back the revocation and keeps the grant active when the audit append fails', async () => {
      await withOperations(async ({ financial, dispatch }) => {
        const id = await createStandingGrant(financial, 'agent-1');
        await financial.execute(
          "CREATE TRIGGER fail_audit BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END",
        );

        const result = await dispatch(human, 'authority.standing-authorization.revoke', {
          id,
          expectedVersion: 1,
        });

        expect(result.kind).not.toBe('normalized-result');
        expect(
          await financial.query(
            'SELECT status, version FROM stendar_authority_standing_authorizations WHERE id = ?',
            [id],
          ),
        ).toStrictEqual([{ status: 'active', version: 1 }]);
      });
    });

    it('answers unknown for a grant identifier that does not exist', async () => {
      await withOperations(async ({ invoke }) => {
        expect(
          await invoke(human, 'authority.standing-authorization.revoke', {
            id: `sta_${'0'.repeat(32)}`,
            expectedVersion: 1,
          }),
        ).toStrictEqual({ kind: 'unknown' });
      });
    });
  });

  describe('authority.emergency.grant.revoke', () => {
    const secondHuman = HumanSessionPrincipalContextSchema.parse({
      ...human,
      humanId: 'human-2',
      sessionId: 'session-human-2',
    });
    const grantRows = (financial: FinancialHarness) =>
      financial.query(
        'SELECT holder_human_id, capability, status FROM stendar_authority_emergency_grants ORDER BY capability',
      );
    const revokeAudit = async (financial: FinancialHarness) =>
      (
        await financial.query(
          "SELECT actor_id, evidence_json FROM stendar_audit_records WHERE event_type = 'authority.emergency.grant.revoke' ORDER BY ordinal",
        )
      ).map((row) => ({
        actorId: row.actor_id,
        evidence: z.record(z.string(), z.unknown()).parse(JSON.parse(String(row.evidence_json))),
      }));

    it('revokes a grant the caller holds when no holder is named, and audits the caller as both revoker and holder', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await grantEmergency(financial, 'stop', globalScope);
        await grantEmergency(financial, 'resume', globalScope);

        expect(
          await invoke(human, 'authority.emergency.grant.revoke', {
            capability: 'resume',
            scope: globalScope,
          }),
        ).toStrictEqual({ kind: 'revoked', revokedCount: 1 });
        expect(await grantRows(financial)).toStrictEqual([
          { holder_human_id: 'human-1', capability: 'resume', status: 'revoked' },
          { holder_human_id: 'human-1', capability: 'stop', status: 'active' },
        ]);
        expect(await revokeAudit(financial)).toMatchObject([
          { actorId: 'human-1', evidence: { holderHumanId: 'human-1', capability: 'resume' } },
        ]);
      });
    });

    it('revokes a grant the named holder holds when another human calls it, and audits that human as the revoker', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await grantEmergency(financial, 'resume', globalScope);

        expect(
          await invoke(secondHuman, 'authority.emergency.grant.revoke', {
            holderHumanId: 'human-1',
            capability: 'resume',
            scope: globalScope,
          }),
        ).toStrictEqual({ kind: 'revoked', revokedCount: 1 });
        expect(await grantRows(financial)).toStrictEqual([
          { holder_human_id: 'human-1', capability: 'resume', status: 'revoked' },
        ]);
        expect(await revokeAudit(financial)).toMatchObject([
          { actorId: 'human-2', evidence: { holderHumanId: 'human-1', capability: 'resume' } },
        ]);
      });
    });

    it('refuses a holder that is not a human ID at the input boundary and revokes nothing', async () => {
      await withOperations(async ({ financial, dispatch }) => {
        await grantEmergency(financial, 'resume', globalScope);

        const result = await dispatch(human, 'authority.emergency.grant.revoke', {
          holderHumanId: 'h'.repeat(200),
          capability: 'resume',
          scope: globalScope,
        });

        expect(result).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
        expect(await grantRows(financial)).toStrictEqual([
          { holder_human_id: 'human-1', capability: 'resume', status: 'active' },
        ]);
      });
    });
  });

  describe('authority.emergency.resume', () => {
    it('forbids resume to a human who holds only a stop grant and leaves the restriction active', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await grantEmergency(financial, 'stop', globalScope);
        await invoke(human, 'authority.emergency.stop', stopRequest(globalScope, 'stop-1'));

        expect(
          await invoke(human, 'authority.emergency.resume', stopRequest(globalScope, 'resume-1')),
        ).toStrictEqual({ kind: 'forbidden' });
        expect(
          await financial.query('SELECT event FROM stendar_authority_emergency_restrictions'),
        ).toStrictEqual([{ event: 'stop' }]);
      });
    });

    it('resumes a stopped scope for a human holding a resume grant', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await grantEmergency(financial, 'stop', globalScope);
        await grantEmergency(financial, 'resume', globalScope);
        const stopped = await invoke(
          human,
          'authority.emergency.stop',
          stopRequest(globalScope, 'stop-1'),
        );

        const resumed = await invoke(
          human,
          'authority.emergency.resume',
          stopRequest(globalScope, 'resume-1'),
        );

        expect(resumed).toStrictEqual({
          kind: 'resumed',
          restrictionId: matching.stringMatching(/^emr_[0-9a-f]{32}$/u),
          scopeKey: 'global',
        });
        expect(resumed).not.toMatchObject({
          restrictionId: (stopped as { restrictionId: string }).restrictionId,
        });
      });
    });

    it('hides resume from an agent so its call is indistinguishable from an unknown operation', async () => {
      await withOperations(async ({ dispatch }) => {
        expect(
          await dispatch(agent, 'authority.emergency.resume', stopRequest(globalScope, 'resume-1')),
        ).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
      });
    });

    it('rejects a resume key reused for a different scope as an idempotency mismatch', async () => {
      await withOperations(async ({ financial, invoke }) => {
        const workspaceScope: EmergencyScope = { kind: 'workspace', workspaceId: 'default' };
        for (const scope of [globalScope, workspaceScope]) {
          await grantEmergency(financial, 'stop', scope);
          await grantEmergency(financial, 'resume', scope);
          await invoke(human, 'authority.emergency.stop', stopRequest(scope, `stop-${scope.kind}`));
        }
        await invoke(human, 'authority.emergency.resume', stopRequest(globalScope, 'resume-1'));

        expect(
          await invoke(
            human,
            'authority.emergency.resume',
            stopRequest(workspaceScope, 'resume-1'),
          ),
        ).toStrictEqual({ kind: 'rejected', reason: 'idempotency-mismatch' });
      });
    });

    it('answers not_stopped when the scope has no active stop', async () => {
      await withOperations(async ({ financial, invoke }) => {
        await grantEmergency(financial, 'resume', globalScope);

        expect(
          await invoke(human, 'authority.emergency.resume', stopRequest(globalScope, 'resume-1')),
        ).toStrictEqual({ kind: 'not_stopped' });
      });
    });
  });
});
