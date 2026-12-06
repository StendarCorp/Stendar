import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import { createProviderAuthorityOperations } from '@stendar/control/authority/provider-operations';
import {
  VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS,
  disableValuationParity,
  makeValuationBasisReader,
  readValuationSettings,
  valuationBasisOnContext,
  type ValuationParityAuditRecord,
} from '@stendar/control/authority/valuation-settings/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  describeScopedOperation,
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type InvocationDispatchResult,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import { makeSingleOwnerWrite } from '@stendar/control/coordination/owner-programs';
import type { TransactionContext } from '@stendar/control/resources';
import {
  enrolledHuman,
  financialEpoch,
  financialStart,
  removeFinancialDatabases,
  withFinancialDatabase,
  type FinancialHarness,
} from './support/coordination-financial-harness.js';

const recordedAt = '2026-11-12T12:00:00.000Z';

const parity = {
  kind: 'stablecoin_parity',
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  rate: '1',
} as const;

const withValuationDatabase = <A>(run: (financial: FinancialHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const definition of VALUATION_SETTINGS_PERSISTENCE_DEFINITIONS) {
        financial.access.execute(context, definition.createStatement);
      }
    });
    return run(financial);
  });

const appendAuditFor =
  (financial: FinancialHarness) =>
  (context: TransactionContext, record: ValuationParityAuditRecord): void => {
    appendAuditRecord(context, {
      persistence: makeAuditPersistence({ resource: financial.resource, access: financial.access }),
      record,
    });
  };

const readSetting = (financial: FinancialHarness) =>
  Effect.runPromise(
    financial.resource.read((context) =>
      Effect.sync(() => readValuationSettings(context, { access: financial.access })),
    ),
  );

const basisOf = (financial: FinancialHarness, asset: string, connectorId: string | null) =>
  Effect.runPromise(
    financial.resource.read((context) =>
      Effect.sync(() =>
        valuationBasisOnContext(context, { access: financial.access, asset, connectorId }),
      ),
    ),
  );

const disable = (financial: FinancialHarness, expectedVersion: number) =>
  financial.write((context) =>
    disableValuationParity(context, {
      access: financial.access,
      humanId: enrolledHuman,
      expectedVersion,
      recordedAt,
      appendAudit: appendAuditFor(financial),
    }),
  );

const settingRows = (financial: FinancialHarness) =>
  financial.query('SELECT * FROM stendar_authority_valuation_settings');

const auditRows = async (financial: FinancialHarness) =>
  (
    await financial.query(
      "SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records WHERE event_type LIKE 'authority.valuation-settings.%' ORDER BY ordinal",
    )
  ).map((row) => ({
    scope: row.scope,
    eventType: row.event_type,
    actorId: row.actor_id,
    recordedAt: row.recorded_at,
    evidence: JSON.parse(String(row.evidence_json)) as unknown,
  }));

afterEach(removeFinancialDatabases);

describe('valuation settings reads', () => {
  it('with no stored row, the read returns the built-in enabled USDC parity setting at version 0 and stores nothing', async () => {
    await withValuationDatabase(async (financial) => {
      expect(await readSetting(financial)).toStrictEqual({
        asset: 'USDC',
        connectorId: 'coinbase-advanced-trade',
        enabled: true,
        version: 0,
      });
      expect(await settingRows(financial)).toStrictEqual([]);
    });
  });

  it('values USD at the control currency on any connector and USDC at parity only on the Coinbase connector while parity is enabled', async () => {
    await withValuationDatabase(async (financial) => {
      expect(await basisOf(financial, 'USD', 'coinbase-advanced-trade')).toStrictEqual({
        kind: 'control_currency',
      });
      expect(await basisOf(financial, 'USD', null)).toStrictEqual({ kind: 'control_currency' });
      expect(await basisOf(financial, 'USDC', 'coinbase-advanced-trade')).toStrictEqual(parity);
      for (const [asset, connectorId] of [
        ['USDC', 'jupiter'],
        ['USDC', null],
        ['USDC', 'Coinbase-Advanced-Trade'],
        ['usdc', 'coinbase-advanced-trade'],
        ['USDT', 'coinbase-advanced-trade'],
        ['BTC', 'coinbase-advanced-trade'],
      ] as const) {
        expect(
          await basisOf(financial, asset, connectorId),
          `${asset} ${String(connectorId)}`,
        ).toBe(null);
      }
    });
  });
});

describe('valuation parity disable', () => {
  it('a human disable stores parity off at version 1 with one audit record in the default workspace, after which USDC has no basis', async () => {
    await withValuationDatabase(async (financial) => {
      const disabled = {
        asset: 'USDC',
        connectorId: 'coinbase-advanced-trade',
        enabled: false,
        version: 1,
      };

      expect(await disable(financial, 0)).toStrictEqual({ kind: 'disabled', setting: disabled });
      expect(await readSetting(financial)).toStrictEqual(disabled);
      expect(await settingRows(financial)).toStrictEqual([
        {
          asset: 'USDC',
          connector_id: 'coinbase-advanced-trade',
          enabled: 0,
          version: 1,
          set_by_human_id: 'human-1',
          recorded_at: recordedAt,
        },
      ]);
      expect(await auditRows(financial)).toStrictEqual([
        {
          scope: 'default',
          eventType: 'authority.valuation-settings.parity-disabled',
          actorId: 'human-1',
          recordedAt,
          evidence: {
            asset: 'USDC',
            connectorId: 'coinbase-advanced-trade',
            version: 1,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
      ]);
      expect(await basisOf(financial, 'USDC', 'coinbase-advanced-trade')).toBe(null);
      expect(await basisOf(financial, 'USD', 'coinbase-advanced-trade')).toStrictEqual({
        kind: 'control_currency',
      });
    });
  });

  it('a second disable returns already_disabled, even when retried at the version read before the first, and writes nothing more', async () => {
    await withValuationDatabase(async (financial) => {
      await disable(financial, 0);
      const stored = await settingRows(financial);
      const disabled = {
        kind: 'already_disabled',
        setting: {
          asset: 'USDC',
          connectorId: 'coinbase-advanced-trade',
          enabled: false,
          version: 1,
        },
      };

      expect(await disable(financial, 1)).toStrictEqual(disabled);
      expect(await disable(financial, 0)).toStrictEqual(disabled);
      expect(await settingRows(financial)).toStrictEqual(stored);
      expect(await auditRows(financial)).toHaveLength(1);
    });
  });

  it('a stale expected version returns version_conflict with the built-in setting and writes no row and no audit record', async () => {
    await withValuationDatabase(async (financial) => {
      expect(await disable(financial, 3)).toStrictEqual({
        kind: 'version_conflict',
        setting: {
          asset: 'USDC',
          connectorId: 'coinbase-advanced-trade',
          enabled: true,
          version: 0,
        },
      });
      expect(await settingRows(financial)).toStrictEqual([]);
      expect(await auditRows(financial)).toStrictEqual([]);
      expect(await basisOf(financial, 'USDC', 'coinbase-advanced-trade')).toStrictEqual(parity);
    });
  });

  it('a disable time that is not an offset datetime is refused before any write', async () => {
    await withValuationDatabase(async (financial) => {
      await expect(
        financial.write((context) =>
          disableValuationParity(context, {
            access: financial.access,
            humanId: enrolledHuman,
            expectedVersion: 0,
            recordedAt: 'yesterday',
            appendAudit: appendAuditFor(financial),
          }),
        ),
      ).rejects.toThrow();
      expect(await settingRows(financial)).toStrictEqual([]);
      expect(await auditRows(financial)).toStrictEqual([]);
    });
  });

  it.each([
    ['the settings write', 'stendar_authority_valuation_settings'],
    ['the audit append', 'stendar_audit_records'],
  ])(
    'a storage fault at %s leaves parity enabled with no settings row and no audit record',
    async (_participant, table) => {
      await withValuationDatabase(async (financial) => {
        await financial.execute(
          `CREATE TRIGGER fail_valuation_disable BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );

        await expect(disable(financial, 0)).rejects.toThrow();

        expect(await readSetting(financial)).toStrictEqual({
          asset: 'USDC',
          connectorId: 'coinbase-advanced-trade',
          enabled: true,
          version: 0,
        });
        expect(await settingRows(financial)).toStrictEqual([]);
        expect(await auditRows(financial)).toStrictEqual([]);
        expect(await basisOf(financial, 'USDC', 'coinbase-advanced-trade')).toStrictEqual(parity);
      });
    },
  );
});

describe('valuation basis reader', () => {
  it('the injected reader gives the planner the same bases as the owner, and drops USDC parity once a human disables it', async () => {
    await withValuationDatabase(async (financial) => {
      const reader = makeValuationBasisReader({
        resource: financial.resource,
        access: financial.access,
      });
      const basisFor = (asset: string, connectorId: string | null) =>
        Effect.runPromise(reader.basisFor({ asset, connectorId }));

      expect(await basisFor('USD', null)).toStrictEqual({ kind: 'control_currency' });
      expect(await basisFor('USDC', 'coinbase-advanced-trade')).toStrictEqual(parity);
      expect(await basisFor('USDC', 'jupiter')).toBe(null);

      await disable(financial, 0);

      expect(await basisFor('USDC', 'coinbase-advanced-trade')).toBe(null);
      expect(await basisFor('USD', 'coinbase-advanced-trade')).toStrictEqual({
        kind: 'control_currency',
      });
    });
  });
});

const activeFamilies = [{ family: 'authority', status: 'active' as const, restoringUnit: null }];

const agent = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent-1',
  principalKind: 'agent',
  credentialId: 'credential-agent-1',
  expiresAt: '2027-01-01T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'default',
  scopes: [],
});

const human = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-valuation-settings',
  sessionId: 'session-human-1',
  authenticatedAt: new Date(financialStart).toISOString(),
  authorityEpoch: 1,
  workspaceId: 'default',
  scopes: [],
});

const withOperations = <A>(
  run: (harness: {
    readonly financial: FinancialHarness;
    readonly visible: (principal: VerifiedPrincipalContext, operationId: string) => boolean;
    readonly dispatch: (
      principal: VerifiedPrincipalContext,
      operationId: string,
      input: unknown,
    ) => Promise<InvocationDispatchResult>;
  }) => Promise<A>,
): Promise<A> =>
  withValuationDatabase(async (financial) => {
    const { access, resource } = financial;
    const runSingleOwnerWrite = makeSingleOwnerWrite({ resource, access, clock: financial.clock });
    const registry = makeOperationRegistry(
      createProviderAuthorityOperations({
        readValuationSettings: () =>
          resource.read((context) => Effect.sync(() => readValuationSettings(context, { access }))),
        disableValuationParity: (input) =>
          runSingleOwnerWrite({
            requireTrustedTime: false,
            write: (context, support) =>
              disableValuationParity(context, {
                access,
                ...input,
                recordedAt: support.recordedAt,
                appendAudit: support.appendAudit,
              }),
          }),
        readCapabilityControls: () =>
          Effect.die(new Error('valuation settings tests do not read capability controls')),
        narrowCapabilityControls: () =>
          Effect.die(new Error('valuation settings tests do not narrow capability controls')),
      }) as readonly OperationDefinition[],
    );
    const dispatcher = makeOperationDispatcher({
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
    return run({
      financial,
      visible: (principal, operationId) =>
        describeScopedOperation(registry, operationId, principal, activeFamilies) !== undefined,
      dispatch: async (principal, operationId, input) => {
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
              traceId: `trace-valuation-${String(traceNumber)}`,
              requestId: `request-valuation-${String(traceNumber)}`,
            }),
          }),
        );
      },
    });
  });

const disableRequest = (expectedVersion: number, idempotencyKey = 'parity-off-1') => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  expectedVersion,
});

const builtIn = {
  asset: 'USDC',
  connectorId: 'coinbase-advanced-trade',
  enabled: true,
  version: 0,
};

describe('valuation settings operations', () => {
  it('an agent with no scope sees and reads the valuation setting', async () => {
    await withOperations(async ({ visible, dispatch }) => {
      expect(visible(agent, 'authority.valuation-settings.read')).toBe(true);
      expect(await dispatch(agent, 'authority.valuation-settings.read', {})).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'setting', setting: builtIn },
      });
    });
  });

  it('the disable operation is unknown to an agent and leaves parity enabled', async () => {
    await withOperations(async ({ financial, visible, dispatch }) => {
      expect(visible(agent, 'authority.valuation-settings.disable-parity')).toBe(false);
      expect(
        await dispatch(agent, 'authority.valuation-settings.disable-parity', disableRequest(0)),
      ).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
      expect(await settingRows(financial)).toStrictEqual([]);
      expect(await auditRows(financial)).toStrictEqual([]);
      expect(await readSetting(financial)).toStrictEqual(builtIn);
    });
  });

  it('a human disables parity at the read version, a retried request converges on already_disabled, and the read shows version 1 off', async () => {
    await withOperations(async ({ financial, dispatch }) => {
      const off = { ...builtIn, enabled: false, version: 1 };

      expect(
        await dispatch(human, 'authority.valuation-settings.disable-parity', disableRequest(0)),
      ).toMatchObject({ kind: 'normalized-result', output: { kind: 'disabled', setting: off } });
      expect(
        await dispatch(human, 'authority.valuation-settings.disable-parity', disableRequest(0)),
      ).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'already_disabled', setting: off },
      });
      expect(await dispatch(agent, 'authority.valuation-settings.read', {})).toMatchObject({
        output: { kind: 'setting', setting: off },
      });
      expect(await auditRows(financial)).toHaveLength(1);
    });
  });

  it('while trusted time is uncertain, a human disable still turns parity off and records the checkpoint wall time', async () => {
    await withOperations(async ({ financial, dispatch }) => {
      const wallClockBehindCheckpoint = financialStart - 600_000;
      await financial.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      financial.readings.wallClockMilliseconds = wallClockBehindCheckpoint;
      financial.readings.monotonicMilliseconds = financialStart + 1_000;

      expect(
        await dispatch(human, 'authority.valuation-settings.disable-parity', disableRequest(0)),
      ).toMatchObject({ output: { kind: 'disabled' } });
      expect(
        await financial.query('SELECT recorded_at FROM stendar_authority_valuation_settings'),
      ).toStrictEqual([{ recorded_at: new Date(wallClockBehindCheckpoint).toISOString() }]);
      expect(await auditRows(financial)).toMatchObject([
        { recordedAt: new Date(wallClockBehindCheckpoint).toISOString() },
      ]);
    });
  });
});
