import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { appendAuditRecord, makeAuditPersistence } from '@stendar/control/audit/assembly';
import {
  CapabilityControlsDocumentSchema,
  DEFAULT_CAPABILITY_CONTROLS,
  type CapabilityControlsDocument,
  type CapabilityControlsChangeDocument,
} from '@stendar/control/authority/capability-controls';
import {
  CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS,
  narrowCapabilityControls,
  readCapabilityControls,
  type CapabilityControlsNarrowedAuditRecord,
} from '@stendar/control/authority/capability-controls/assembly';
import { createProviderAuthorityOperations } from '@stendar/control/authority/provider-operations';
import {
  readValuationSettings,
  disableValuationParity,
} from '@stendar/control/authority/valuation-settings/assembly';
import { parseDecimal, type OperationDefinition } from '@stendar/control/contracts';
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

const recordedAt = '2026-11-13T12:00:00.000Z';
const seededAt = '2026-11-12T08:00:00.000Z';
const binding = 'con_0123456789abcdef0123456789abcdef';
const secondBinding = 'con_fedcba9876543210fedcba9876543210';
const venueBinding = 'verification-venue';

const widened = CapabilityControlsDocumentSchema.parse({
  liveExecutionEnabled: true,
  allowLiveTrading: true,
  liveOrderTypes: ['limit', 'market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD', 'ETH-USD'] },
  limits: {
    perOrderNotional: { kind: 'value', notional: '100' },
    rollingNotional: { kind: 'value', notional: '1000', windowMilliseconds: 86_400_000 },
    rollingOrderCount: { kind: 'unbounded' },
  },
  weakRecovery: 'accepted',
  worstPriceMargin: '0.01',
});

const narrowed = CapabilityControlsDocumentSchema.parse({
  ...widened,
  liveOrderTypes: ['market'],
  instruments: { kind: 'list', instrumentIds: ['BTC-USD'] },
  limits: { ...widened.limits, perOrderNotional: { kind: 'value', notional: '25' } },
});

const withControlsDatabase = <A>(run: (financial: FinancialHarness) => Promise<A>): Promise<A> =>
  withFinancialDatabase(async (financial) => {
    await financial.write((context) => {
      for (const definition of CAPABILITY_CONTROLS_PERSISTENCE_DEFINITIONS) {
        financial.access.execute(context, definition.createStatement);
      }
    });
    return run(financial);
  });

const seedStoredDocument = (
  financial: FinancialHarness,
  input: {
    readonly bindingId: string;
    readonly workspaceId: string;
    readonly document: unknown;
    readonly version: number;
  },
) =>
  financial.execute(
    'INSERT INTO stendar_authority_capability_controls (binding_id, workspace_id, document_json, version, updated_at) VALUES (?, ?, ?, ?, ?)',
    [input.bindingId, input.workspaceId, JSON.stringify(input.document), input.version, seededAt],
  );

const appendAuditFor =
  (financial: FinancialHarness) =>
  (context: TransactionContext, record: CapabilityControlsNarrowedAuditRecord): void => {
    appendAuditRecord(context, {
      persistence: makeAuditPersistence({ resource: financial.resource, access: financial.access }),
      record,
    });
  };

const read = (
  financial: FinancialHarness,
  bindingIds: readonly string[],
  workspaceId = 'default',
) =>
  Effect.runPromise(
    financial.resource.read((context) =>
      Effect.sync(() =>
        readCapabilityControls(context, { access: financial.access, bindingIds, workspaceId }),
      ),
    ),
  );

const narrow = (
  financial: FinancialHarness,
  input: {
    readonly document: CapabilityControlsChangeDocument;
    readonly expectedVersion: number;
    readonly bindingId?: string;
    readonly workspaceId?: string;
    readonly recordedAt?: string;
  },
) =>
  financial.write((context) =>
    narrowCapabilityControls(context, {
      access: financial.access,
      bindingId: input.bindingId ?? binding,
      workspaceId: input.workspaceId ?? 'default',
      document: input.document,
      expectedVersion: input.expectedVersion,
      humanId: enrolledHuman,
      recordedAt: input.recordedAt ?? recordedAt,
      appendAudit: appendAuditFor(financial),
    }),
  );

const controlRows = async (financial: FinancialHarness) =>
  (
    await financial.query(
      'SELECT binding_id, workspace_id, document_json, version, updated_at FROM stendar_authority_capability_controls ORDER BY binding_id',
    )
  ).map((row) => ({ ...row, document_json: JSON.parse(String(row.document_json)) as unknown }));

const auditRows = async (financial: FinancialHarness) =>
  (
    await financial.query(
      "SELECT scope, event_type, actor_id, recorded_at, evidence_json FROM stendar_audit_records WHERE event_type LIKE 'authority.capability-controls.%' ORDER BY ordinal",
    )
  ).map((row) => ({
    scope: row.scope,
    eventType: row.event_type,
    actorId: row.actor_id,
    recordedAt: row.recorded_at,
    evidence: JSON.parse(String(row.evidence_json)) as unknown,
  }));

const storedState = async (financial: FinancialHarness) => ({
  controls: await controlRows(financial),
  audit: await auditRows(financial),
});

afterEach(removeFinancialDatabases);

describe('capability controls reads', () => {
  it('a connection binding with no row reads as the defaults at version 0, a venue binding reads as none, in request order, and nothing is stored', async () => {
    await withControlsDatabase(async (financial) => {
      expect(await read(financial, [venueBinding, binding])).toStrictEqual([
        { kind: 'none', bindingId: venueBinding },
        {
          kind: 'controls',
          bindingId: binding,
          document: DEFAULT_CAPABILITY_CONTROLS,
          version: 0,
        },
      ]);
      expect(await storedState(financial)).toStrictEqual({ controls: [], audit: [] });
    });
  });

  it.each([
    'con_0123456789ABCDEF0123456789ABCDEF',
    'con_0123456789abcdef0123456789abcde',
    'con_0123456789abcdef0123456789abcdef0',
    'con-0123456789abcdef0123456789abcdef',
    'cer_0123456789abcdef0123456789abcdef',
    ' con_0123456789abcdef0123456789abcdef',
    '',
  ])('the binding %j is not a connection binding and reads as none', async (bindingId) => {
    await withControlsDatabase(async (financial) => {
      expect(await read(financial, [bindingId])).toStrictEqual([{ kind: 'none', bindingId }]);
    });
  });

  it("a stored document reads with its version in its own workspace, and another workspace reads the defaults at version 0 instead of that workspace's document", async () => {
    await withControlsDatabase(async (financial) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'desk-2',
        document: widened,
        version: 3,
      });

      expect(await read(financial, [binding], 'desk-2')).toStrictEqual([
        { kind: 'controls', bindingId: binding, document: widened, version: 3 },
      ]);
      expect(await read(financial, [binding], 'default')).toStrictEqual([
        {
          kind: 'controls',
          bindingId: binding,
          document: DEFAULT_CAPABILITY_CONTROLS,
          version: 0,
        },
      ]);
    });
  });

  it('a stored row written before the worst-price margin existed reads with the margin of 0.01', async () => {
    await withControlsDatabase(async (financial) => {
      const { worstPriceMargin: _margin, ...written } = widened;
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'default',
        document: written,
        version: 2,
      });

      expect(await read(financial, [binding])).toStrictEqual([
        {
          kind: 'controls',
          bindingId: binding,
          document: { ...written, worstPriceMargin: '0.01' },
          version: 2,
        },
      ]);
    });
  });

  it.each([
    ['a document missing its limits', { ...widened, limits: undefined }],
    ['a document with unsorted order types', { ...widened, liveOrderTypes: ['market', 'limit'] }],
    ['a document with an unknown field', { ...widened, explicitUserOptIn: true }],
  ])(
    'a stored row holding %s fails the read instead of reading as the defaults',
    async (_case, document) => {
      await withControlsDatabase(async (financial) => {
        await seedStoredDocument(financial, {
          bindingId: binding,
          workspaceId: 'default',
          document,
          version: 2,
        });

        await expect(read(financial, [binding])).rejects.toThrow();
      });
    },
  );
  it("a corrupt stored row in another workspace does not fail this workspace's read, which sees the defaults at version 0", async () => {
    await withControlsDatabase(async (financial) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'desk-2',
        document: { ...widened, limits: undefined },
        version: 2,
      });

      expect(await read(financial, [binding], 'default')).toStrictEqual([
        {
          kind: 'controls',
          bindingId: binding,
          document: DEFAULT_CAPABILITY_CONTROLS,
          version: 0,
        },
      ]);
      await expect(read(financial, [binding], 'desk-2')).rejects.toThrow();
    });
  });
});

describe('capability controls narrowing', () => {
  it('a narrower document stores the next version with one audit record in the input workspace naming the changed fields and holding the narrowed document', async () => {
    await withControlsDatabase(async (financial) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'desk-2',
        document: widened,
        version: 1,
      });

      expect(
        await narrow(financial, { document: narrowed, expectedVersion: 1, workspaceId: 'desk-2' }),
      ).toStrictEqual({ kind: 'narrowed', document: narrowed, version: 2 });

      expect(await read(financial, [binding], 'desk-2')).toStrictEqual([
        { kind: 'controls', bindingId: binding, document: narrowed, version: 2 },
      ]);
      expect(await controlRows(financial)).toStrictEqual([
        {
          binding_id: binding,
          workspace_id: 'desk-2',
          document_json: narrowed,
          version: 2,
          updated_at: recordedAt,
        },
      ]);
      expect(await auditRows(financial)).toStrictEqual([
        {
          scope: 'desk-2',
          eventType: 'authority.capability-controls.narrowed',
          actorId: 'human-1',
          recordedAt,
          evidence: {
            bindingId: binding,
            version: 2,
            fields: ['liveOrderTypes', 'instruments', 'limits.perOrderNotional'],
            document: narrowed,
            stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
          },
        },
      ]);
    });
  });

  it.each<[string, CapabilityControlsDocument['limits']]>([
    [
      'limits.perOrderNotional',
      { ...widened.limits, perOrderNotional: { kind: 'value', notional: parseDecimal('25') } },
    ],
    [
      'limits.rollingNotional',
      {
        ...widened.limits,
        rollingNotional: {
          kind: 'value',
          notional: parseDecimal('500'),
          windowMilliseconds: 86_400_000,
        },
      },
    ],
    [
      'limits.rollingOrderCount',
      {
        ...widened.limits,
        rollingOrderCount: { kind: 'value', count: 5, windowMilliseconds: 86_400_000 },
      },
    ],
  ])('narrowing only %s names that field alone in the audit record', async (field, limits) => {
    await withControlsDatabase(async (financial) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'default',
        document: widened,
        version: 1,
      });
      const document = CapabilityControlsDocumentSchema.parse({ ...widened, limits });

      expect(await narrow(financial, { document, expectedVersion: 1 })).toStrictEqual({
        kind: 'narrowed',
        document,
        version: 2,
      });
      expect(await auditRows(financial)).toMatchObject([
        { evidence: { version: 2, fields: [field] } },
      ]);
    });
  });

  it('turning live execution off on a binding with no row stores version 1 in the caller workspace from the defaults, and a second narrowing advances to version 2', async () => {
    await withControlsDatabase(async (financial) => {
      expect(
        await narrow(financial, { document: DEFAULT_CAPABILITY_CONTROLS, expectedVersion: 0 }),
      ).toStrictEqual({ kind: 'narrowed', document: DEFAULT_CAPABILITY_CONTROLS, version: 1 });
      expect(
        await narrow(financial, { document: DEFAULT_CAPABILITY_CONTROLS, expectedVersion: 1 }),
      ).toStrictEqual({ kind: 'narrowed', document: DEFAULT_CAPABILITY_CONTROLS, version: 2 });

      expect(await controlRows(financial)).toMatchObject([
        { binding_id: binding, workspace_id: 'default', version: 2 },
      ]);
      expect(await auditRows(financial)).toMatchObject([
        { scope: 'default', evidence: { bindingId: binding, version: 1, fields: [] } },
        { scope: 'default', evidence: { bindingId: binding, version: 2, fields: [] } },
      ]);
    });
  });

  it("a narrowing document that leaves out the worst-price margin keeps the binding's stored margin of 0.005", async () => {
    await withControlsDatabase(async (financial) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'default',
        document: { ...widened, worstPriceMargin: '0.005' },
        version: 1,
      });
      const { worstPriceMargin: _margin, ...withoutMargin } = narrowed;
      const kept = { ...narrowed, worstPriceMargin: '0.005' };

      expect(
        await narrow(financial, { document: withoutMargin, expectedVersion: 1 }),
      ).toStrictEqual({ kind: 'narrowed', document: kept, version: 2 });
      expect(await read(financial, [binding])).toStrictEqual([
        { kind: 'controls', bindingId: binding, document: kept, version: 2 },
      ]);
    });
  });

  it('narrowing one binding leaves another binding in the same workspace unchanged', async () => {
    await withControlsDatabase(async (financial) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'default',
        document: widened,
        version: 1,
      });
      await seedStoredDocument(financial, {
        bindingId: secondBinding,
        workspaceId: 'default',
        document: widened,
        version: 4,
      });

      await narrow(financial, { document: narrowed, expectedVersion: 1 });

      expect(await read(financial, [secondBinding, binding])).toStrictEqual([
        { kind: 'controls', bindingId: secondBinding, document: widened, version: 4 },
        { kind: 'controls', bindingId: binding, document: narrowed, version: 2 },
      ]);
    });
  });

  it.each<[string, CapabilityControlsDocument]>([
    [
      'turns weak recovery from refused to accepted',
      CapabilityControlsDocumentSchema.parse({ ...narrowed, weakRecovery: 'accepted' }),
    ],
    [
      'adds an instrument',
      CapabilityControlsDocumentSchema.parse({
        ...narrowed,
        instruments: { kind: 'list', instrumentIds: ['BTC-USD', 'SOL-USD'] },
      }),
    ],
    [
      'raises the per-order limit while lowering another',
      CapabilityControlsDocumentSchema.parse({
        ...narrowed,
        allowLiveTrading: false,
        limits: { ...narrowed.limits, perOrderNotional: { kind: 'value', notional: '25.01' } },
      }),
    ],
    [
      'shortens the rolling window',
      CapabilityControlsDocumentSchema.parse({
        ...narrowed,
        limits: {
          ...narrowed.limits,
          rollingNotional: { kind: 'value', notional: '1000', windowMilliseconds: 3_600_000 },
        },
      }),
    ],
  ])(
    'a document that %s returns not_narrower with the current document and writes nothing',
    async (_case, candidate) => {
      await withControlsDatabase(async (financial) => {
        await seedStoredDocument(financial, {
          bindingId: binding,
          workspaceId: 'default',
          document: CapabilityControlsDocumentSchema.parse({
            ...narrowed,
            weakRecovery: 'refused',
          }),
          version: 5,
        });
        const before = await storedState(financial);

        expect(await narrow(financial, { document: candidate, expectedVersion: 5 })).toStrictEqual({
          kind: 'not_narrower',
          document: CapabilityControlsDocumentSchema.parse({
            ...narrowed,
            weakRecovery: 'refused',
          }),
          version: 5,
        });
        expect(await storedState(financial)).toStrictEqual(before);
      });
    },
  );

  it('any narrowing of the defaults other than the defaults themselves returns not_narrower and stores no row', async () => {
    await withControlsDatabase(async (financial) => {
      expect(
        await narrow(financial, {
          document: CapabilityControlsDocumentSchema.parse({
            ...DEFAULT_CAPABILITY_CONTROLS,
            liveOrderTypes: ['market'],
          }),
          expectedVersion: 0,
        }),
      ).toStrictEqual({ kind: 'not_narrower', document: DEFAULT_CAPABILITY_CONTROLS, version: 0 });
      expect(await storedState(financial)).toStrictEqual({ controls: [], audit: [] });
    });
  });

  it.each([0, 1, 3])(
    'an expected version of %i against stored version 2 returns version_conflict with the current document and writes nothing, even for a widening document',
    async (expectedVersion) => {
      await withControlsDatabase(async (financial) => {
        await seedStoredDocument(financial, {
          bindingId: binding,
          workspaceId: 'default',
          document: narrowed,
          version: 2,
        });
        const before = await storedState(financial);

        for (const candidate of [DEFAULT_CAPABILITY_CONTROLS, widened]) {
          expect(await narrow(financial, { document: candidate, expectedVersion })).toStrictEqual({
            kind: 'version_conflict',
            document: narrowed,
            version: 2,
          });
        }
        expect(await storedState(financial)).toStrictEqual(before);
      });
    },
  );

  it("narrowing a binding whose row belongs to another workspace is refused and leaves that workspace's document unchanged", async () => {
    await withControlsDatabase(async (financial) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'desk-2',
        document: widened,
        version: 3,
      });
      const before = await storedState(financial);

      for (const expectedVersion of [0, 3]) {
        await expect(
          narrow(financial, { document: DEFAULT_CAPABILITY_CONTROLS, expectedVersion }),
        ).rejects.toThrow();
      }
      expect(await storedState(financial)).toStrictEqual(before);
      expect(await read(financial, [binding], 'desk-2')).toStrictEqual([
        { kind: 'controls', bindingId: binding, document: widened, version: 3 },
      ]);
    });
  });

  it.each([
    ['a venue binding', { bindingId: venueBinding }],
    ['an uppercase connection binding', { bindingId: 'con_0123456789ABCDEF0123456789ABCDEF' }],
    ['a narrowing time that is not an offset datetime', { recordedAt: 'yesterday' }],
    [
      'a document with unsorted instruments',
      {
        document: {
          ...DEFAULT_CAPABILITY_CONTROLS,
          instruments: { kind: 'list', instrumentIds: ['ETH-USD', 'BTC-USD'] },
        } as CapabilityControlsDocument,
      },
    ],
    [
      'a document with an unknown field',
      {
        document: {
          ...DEFAULT_CAPABILITY_CONTROLS,
          explicitUserOptIn: true,
        } as CapabilityControlsDocument,
      },
    ],
    ['a negative expected version', { expectedVersion: -1 }],
  ])('%s is refused before any write', async (_case, overrides) => {
    await withControlsDatabase(async (financial) => {
      await expect(
        narrow(financial, {
          document: DEFAULT_CAPABILITY_CONTROLS,
          expectedVersion: 0,
          ...overrides,
        }),
      ).rejects.toThrow();
      expect(await storedState(financial)).toStrictEqual({ controls: [], audit: [] });
    });
  });

  it.each([
    ['the first document write', 'INSERT', 'stendar_authority_capability_controls'],
    ['the audit append', 'INSERT', 'stendar_audit_records'],
  ])(
    'a storage fault at %s while narrowing a binding with no row leaves the defaults at version 0 and nothing stored',
    async (_participant, statement, table) => {
      await withControlsDatabase(async (financial) => {
        await financial.execute(
          `CREATE TRIGGER fail_capability_controls_narrowing BEFORE ${statement} ON ${table} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );

        await expect(
          narrow(financial, { document: DEFAULT_CAPABILITY_CONTROLS, expectedVersion: 0 }),
        ).rejects.toThrow();

        expect(await storedState(financial)).toStrictEqual({
          controls: [],
          audit: [],
        });
        expect(await read(financial, [binding])).toStrictEqual([
          {
            kind: 'controls',
            bindingId: binding,
            document: DEFAULT_CAPABILITY_CONTROLS,
            version: 0,
          },
        ]);
      });
    },
  );

  it.each([
    ['the document update', 'UPDATE', 'stendar_authority_capability_controls'],
    ['the audit append', 'INSERT', 'stendar_audit_records'],
  ])(
    'a storage fault at %s while narrowing a stored document leaves the previous version in place',
    async (_participant, statement, table) => {
      await withControlsDatabase(async (financial) => {
        await seedStoredDocument(financial, {
          bindingId: binding,
          workspaceId: 'default',
          document: widened,
          version: 1,
        });
        const before = await storedState(financial);
        await financial.execute(
          `CREATE TRIGGER fail_capability_controls_narrowing BEFORE ${statement} ON ${table} BEGIN SELECT RAISE(ABORT, 'injected storage fault'); END`,
        );

        await expect(
          narrow(financial, { document: narrowed, expectedVersion: 1 }),
        ).rejects.toThrow();

        expect(await storedState(financial)).toStrictEqual(before);
        expect(await read(financial, [binding])).toStrictEqual([
          { kind: 'controls', bindingId: binding, document: widened, version: 1 },
        ]);
      });
    },
  );
});

const activeFamilies = [{ family: 'authority', status: 'active' as const, restoringUnit: null }];

const agentIn = (workspaceId: string) =>
  NonHumanCredentialPrincipalContextSchema.parse({
    kind: 'non-human-credential',
    principalId: 'agent-1',
    principalKind: 'agent',
    credentialId: 'credential-agent-1',
    expiresAt: '2027-01-01T00:00:00.000Z',
    revocationVersion: 1,
    workspaceId,
    scopes: [],
  });

const agent = agentIn('default');

const human = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human-1',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime-capability-controls',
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
  withControlsDatabase(async (financial) => {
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
        readCapabilityControls: (input) =>
          resource.read((context) =>
            Effect.sync(() => readCapabilityControls(context, { access, ...input })),
          ),
        narrowCapabilityControls: (input) =>
          runSingleOwnerWrite({
            requireTrustedTime: false,
            write: (context, support) =>
              narrowCapabilityControls(context, {
                access,
                ...input,
                recordedAt: support.recordedAt,
                appendAudit: support.appendAudit,
              }),
          }),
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
              traceId: `trace-capability-controls-${String(traceNumber)}`,
              requestId: `request-capability-controls-${String(traceNumber)}`,
            }),
          }),
        );
      },
    });
  });

const narrowRequest = (
  document: CapabilityControlsDocument,
  expectedVersion: number,
  idempotencyKey = 'narrow-1',
) => ({
  idempotencyKey,
  callerRequestId: `caller-${idempotencyKey}`,
  bindingId: binding,
  document,
  expectedVersion,
});

describe('capability controls operations', () => {
  it('an agent with no scope sees the read and reads the defaults for a connection binding and none for a venue binding in its own workspace', async () => {
    await withOperations(async ({ financial, visible, dispatch }) => {
      await seedStoredDocument(financial, {
        bindingId: secondBinding,
        workspaceId: 'desk-2',
        document: widened,
        version: 2,
      });

      expect(visible(agent, 'authority.capability-controls.read')).toBe(true);
      expect(
        await dispatch(agent, 'authority.capability-controls.read', {
          bindingIds: [binding, venueBinding, secondBinding],
        }),
      ).toMatchObject({
        kind: 'normalized-result',
        output: {
          kind: 'controls',
          controls: [
            {
              kind: 'controls',
              bindingId: binding,
              document: DEFAULT_CAPABILITY_CONTROLS,
              version: 0,
            },
            { kind: 'none', bindingId: venueBinding },
            {
              kind: 'controls',
              bindingId: secondBinding,
              document: DEFAULT_CAPABILITY_CONTROLS,
              version: 0,
            },
          ],
        },
      });
      expect(
        await dispatch(agentIn('desk-2'), 'authority.capability-controls.read', {
          bindingIds: [secondBinding],
        }),
      ).toMatchObject({
        output: {
          controls: [{ kind: 'controls', bindingId: secondBinding, document: widened, version: 2 }],
        },
      });
    });
  });

  it.each([
    ['no binding IDs', { bindingIds: [] }],
    [
      '51 binding IDs',
      { bindingIds: Array.from({ length: 51 }, (_, index) => `venue-${String(index)}`) },
    ],
    ['an empty binding ID', { bindingIds: [''] }],
    ['an unknown input field', { bindingIds: [binding], workspaceId: 'desk-2' }],
  ])('the read refuses %s as invalid input', async (_case, input) => {
    await withOperations(async ({ dispatch }) => {
      expect(await dispatch(agent, 'authority.capability-controls.read', input)).toMatchObject({
        kind: 'invocation-rejected',
        code: 'INPUT_INVALID',
      });
    });
  });

  it('the read accepts 50 binding IDs', async () => {
    await withOperations(async ({ dispatch }) => {
      const bindingIds = Array.from({ length: 50 }, (_, index) => `venue-${String(index)}`);
      const result = await dispatch(agent, 'authority.capability-controls.read', { bindingIds });
      expect(result).toMatchObject({ kind: 'normalized-result' });
      expect(result.kind === 'normalized-result' ? result.output : null).toStrictEqual({
        kind: 'controls',
        controls: bindingIds.map((bindingId) => ({ kind: 'none', bindingId })),
      });
    });
  });

  it('the narrow operation is unknown to an agent and stores nothing', async () => {
    await withOperations(async ({ financial, visible, dispatch }) => {
      expect(visible(agent, 'authority.capability-controls.narrow')).toBe(false);
      expect(
        await dispatch(
          agent,
          'authority.capability-controls.narrow',
          narrowRequest(DEFAULT_CAPABILITY_CONTROLS, 0),
        ),
      ).toMatchObject({ kind: 'invocation-rejected', code: 'OPERATION_UNKNOWN' });
      expect(await storedState(financial)).toStrictEqual({ controls: [], audit: [] });
    });
  });

  it('a human narrows at the read version, a retry at the old version returns version_conflict without a second record, and an agent read shows the new version', async () => {
    await withOperations(async ({ financial, dispatch }) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'default',
        document: widened,
        version: 1,
      });

      expect(
        await dispatch(human, 'authority.capability-controls.narrow', narrowRequest(narrowed, 1)),
      ).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'narrowed', document: narrowed, version: 2 },
      });
      expect(
        await dispatch(human, 'authority.capability-controls.narrow', narrowRequest(narrowed, 1)),
      ).toMatchObject({
        kind: 'normalized-result',
        output: { kind: 'version_conflict', document: narrowed, version: 2 },
      });
      expect(
        await dispatch(agent, 'authority.capability-controls.read', { bindingIds: [binding] }),
      ).toMatchObject({
        output: { controls: [{ kind: 'controls', document: narrowed, version: 2 }] },
      });
      expect(await auditRows(financial)).toMatchObject([
        { scope: 'default', actorId: 'human-1', evidence: { version: 2 } },
      ]);
    });
  });

  it('the narrow operation refuses a document with unsorted order types without a result and stores nothing', async () => {
    await withOperations(async ({ financial, dispatch }) => {
      const result = await dispatch(human, 'authority.capability-controls.narrow', {
        ...narrowRequest(DEFAULT_CAPABILITY_CONTROLS, 0),
        document: { ...DEFAULT_CAPABILITY_CONTROLS, liveOrderTypes: ['market', 'limit'] },
      });
      expect(result.kind).not.toBe('normalized-result');
      expect(await storedState(financial)).toStrictEqual({ controls: [], audit: [] });
    });
  });

  it.each([
    ['a venue binding', { bindingId: venueBinding }],
    ['a missing idempotency key', { idempotencyKey: undefined }],
    ['a fractional expected version', { expectedVersion: 0.5 }],
  ])(
    'the narrow operation refuses %s as invalid input and stores nothing',
    async (_case, changes) => {
      await withOperations(async ({ financial, dispatch }) => {
        expect(
          await dispatch(human, 'authority.capability-controls.narrow', {
            ...narrowRequest(DEFAULT_CAPABILITY_CONTROLS, 0),
            ...changes,
          }),
        ).toMatchObject({ kind: 'invocation-rejected', code: 'INPUT_INVALID' });
        expect(await storedState(financial)).toStrictEqual({
          controls: [],
          audit: [],
        });
      });
    },
  );

  it('while trusted time is uncertain, a human narrowing still stores the next version and records the checkpoint wall time', async () => {
    await withOperations(async ({ financial, dispatch }) => {
      await seedStoredDocument(financial, {
        bindingId: binding,
        workspaceId: 'default',
        document: widened,
        version: 1,
      });
      const wallClockBehindCheckpoint = financialStart - 600_000;
      await financial.execute(
        'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds) VALUES (1, ?, ?, ?, ?, ?)',
        [financialStart, financialStart, financialEpoch, 'trusted', financialStart],
      );
      financial.readings.wallClockMilliseconds = wallClockBehindCheckpoint;
      financial.readings.monotonicMilliseconds = financialStart + 1_000;

      expect(
        await dispatch(human, 'authority.capability-controls.narrow', narrowRequest(narrowed, 1)),
      ).toMatchObject({ output: { kind: 'narrowed', version: 2 } });
      const expectedTime = new Date(wallClockBehindCheckpoint).toISOString();
      expect(await controlRows(financial)).toMatchObject([
        { version: 2, updated_at: expectedTime },
      ]);
      expect(await auditRows(financial)).toMatchObject([{ recordedAt: expectedTime }]);
    });
  });
});
