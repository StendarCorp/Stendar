import {
  createHash,
  createHmac,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import {
  lstatSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Effect } from 'effect';
import { afterEach, assert, describe, expect, it } from 'vitest';
import type {
  AuditPersistence,
  AuditRecord,
  EvidenceSigningLineageRecord,
} from '@stendar/control/audit';
import {
  createFilesystemAuditExportDirectory,
  makeAuditExportOperation,
  makeAuditReadOperation,
  makeAuditService,
  makeAuditVerifyOperation,
  writeEvidenceSigningLineage,
} from '@stendar/control/audit/assembly';
import {
  makeOperationDispatcher,
  makeOperationRegistry,
} from '@stendar/control/contracts/assembly';
import type { OperationDefinition } from '@stendar/control/contracts';
import {
  HumanSessionPrincipalContextSchema,
  NonHumanCredentialPrincipalContextSchema,
  OperationReferenceSchema,
  TraceCorrelationSchema,
  type OperationReference,
  type VerifiedPrincipalContext,
} from '@stendar/control/contracts/domain-envelopes';
import {
  ProtectedSecretAlreadyExists,
  ProtectedSecretMissing,
  StorageTransactionError,
  type ProductDatabaseResource,
  type ProtectedSecretCustodyResource,
  type TransactionContext,
} from '@stendar/control/resources';
import { matching } from '../../tests/matchers.js';

const context = {} as TransactionContext;
const directories: string[] = [];
const evidenceMarker = 'evidence-marker-not-for-protocol';
const cursorKey = Buffer.alloc(32, 7);

const resource: ProductDatabaseResource = {
  checkpoint: () => Effect.succeed({ busy: false, logFrames: 0, checkpointedFrames: 0 }),
  inspect: () => Effect.succeed({ integrity: 'ok', detail: 'ok' }),
  read: (operation) => operation(context),
  settings: {
    busyTimeoutMs: 250,
    foreignKeys: true,
    fullfsync: true,
    journalMode: 'wal',
    synchronous: 'full',
  },
  write: (operation) => operation(context),
};

const humanPrincipal = HumanSessionPrincipalContextSchema.parse({
  kind: 'human-session',
  humanId: 'human_01',
  authenticator: { methodClass: 'secret-knowledge', strength: 'single-factor' },
  runtimeInstanceId: 'runtime_01',
  sessionId: 'session_01',
  authenticatedAt: '2026-09-24T00:00:00.000Z',
  authorityEpoch: 1,
  workspaceId: 'workspace_01',
  scopes: ['audit:read', 'audit:verify'],
});

const agentPrincipal = NonHumanCredentialPrincipalContextSchema.parse({
  kind: 'non-human-credential',
  principalId: 'agent_01',
  principalKind: 'agent',
  credentialId: 'credential_01',
  expiresAt: '2026-09-25T00:00:00.000Z',
  revocationVersion: 1,
  workspaceId: 'workspace_01',
  scopes: ['audit:read', 'audit:verify'],
});

const unscopedAgent = NonHumanCredentialPrincipalContextSchema.parse({
  ...agentPrincipal,
  principalId: 'agent_unscoped',
  scopes: [],
});

const chainRecord = (
  ordinal: number,
  scope: string,
  actorId: string | null,
  subjectCredentialIds: readonly string[],
): AuditRecord => ({
  actorId,
  eventType: 'audit.observed',
  evidence: { marker: evidenceMarker, ordinal },
  hash: 'ab'.repeat(32),
  id: `audit-${ordinal}` as AuditRecord['id'],
  kind: 'informational',
  ordinal,
  previousHash: ordinal === 1 ? null : 'cd'.repeat(32),
  recordedAt: '2026-09-24T00:00:00.000Z',
  scope,
  subjectCredentialIds,
});

const disclosedChain = [
  chainRecord(1, 'workspace_other', 'other_actor', []),
  chainRecord(2, 'workspace_other', 'agent_01', []),
  chainRecord(3, 'workspace_01', null, ['credential_01']),
  chainRecord(4, 'workspace_01', 'human_01', []),
  chainRecord(5, 'workspace_02', 'human_01', ['credential_01']),
];

const persistenceFor = (
  records: readonly AuditRecord[],
  verify: AuditPersistence['verify'] = () =>
    Effect.succeed({ checkedRecords: records.length, ok: true }),
): AuditPersistence => {
  let lineage: EvidenceSigningLineageRecord | null = null;
  return {
    append: () => {
      throw new Error('this fixture only reads and exports audit records');
    },
    exportHead: (scope) =>
      Effect.succeed([...records].reverse().find((record) => record.scope === scope)?.ordinal ?? 0),
    read: () => Effect.succeed({ nextAfterOrdinal: null, records: [] }),
    readChain: ({ afterOrdinal, limit }) =>
      Effect.succeed(records.filter((record) => record.ordinal > afterOrdinal).slice(0, limit)),
    readEvidenceManifests: () => Effect.succeed([]),
    readEvidenceSigningLineage: () => Effect.succeed(lineage),
    readExportPage: ({ afterOrdinal, scope, throughOrdinal }) =>
      Effect.succeed(
        records
          .filter(
            (record) =>
              record.scope === scope &&
              record.ordinal > afterOrdinal &&
              record.ordinal <= throughOrdinal,
          )
          .slice(0, 200),
      ),
    verify,
    writeEvidenceManifest: () => undefined,
    writeEvidenceSigningLineage: (_context, record) => {
      lineage = record;
    },
  };
};

const enrollEvidenceSigningLineage = (input: {
  readonly custody: ProtectedSecretCustodyResource;
  readonly persistence: AuditPersistence;
  readonly createdAt: string;
}) =>
  Effect.flatMap(
    input.custody.generate({ purpose: 'evidence-signing', rotation: 'forbid' }),
    (material) =>
      resource.write((context) =>
        Effect.sync(() => {
          writeEvidenceSigningLineage(context, {
            persistence: input.persistence,
            record: {
              keyId: material.fingerprint,
              purpose: 'evidence-signing',
              generation: 1,
              createdAt: input.createdAt,
              publicKeyPem: material.publicKeyPem,
            },
          });
        }),
      ),
  );

const custody = (failSign = false): ProtectedSecretCustodyResource => {
  let signingKey: {
    readonly publicKeyPem: string;
    readonly privateKey: KeyObject;
    readonly fingerprint: string;
  } | null = null;
  const publicMaterial = () => {
    if (signingKey === null) throw new ProtectedSecretMissing({ purpose: 'evidence-signing' });
    return {
      algorithm: 'ed25519' as const,
      fingerprint: signingKey.fingerprint,
      publicKeyPem: signingKey.publicKeyPem,
      purpose: 'evidence-signing' as const,
    };
  };
  return {
    exportPublicMaterial: (purpose) =>
      Effect.sync(() => {
        if (purpose !== 'evidence-signing') throw new ProtectedSecretMissing({ purpose });
        return publicMaterial();
      }),
    generate: (input) =>
      Effect.sync(() => {
        if (input.purpose !== 'evidence-signing') {
          throw new Error('fixture custody only signs evidence');
        }
        if (signingKey !== null)
          throw new ProtectedSecretAlreadyExists({ purpose: 'evidence-signing' });
        const pair = generateKeyPairSync('ed25519');
        const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
        signingKey = {
          fingerprint: createHash('sha256')
            .update(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }))
            .digest('hex'),
          privateKey: pair.privateKey,
          publicKeyPem,
        };
        return publicMaterial();
      }),
    listPurposes: () => Effect.succeed(signingKey === null ? [] : ['evidence-signing']),
    sign: ({ payload, purpose }) =>
      failSign
        ? Effect.fail(new ProtectedSecretMissing({ purpose: 'evidence-signing' }))
        : Effect.sync(() => {
            if (purpose !== 'evidence-signing' || signingKey === null) {
              throw new ProtectedSecretMissing({ purpose: 'evidence-signing' });
            }
            return new Uint8Array(sign(null, Buffer.from(payload), signingKey.privateKey));
          }),
    verify: () => Effect.succeed(false),
  };
};

const referenceFor = (
  registry: ReturnType<typeof makeOperationRegistry>,
  operationId: string,
): OperationReference => {
  const operation = registry.snapshot.operations.find((entry) => entry.operationId === operationId);
  if (operation === undefined) throw new Error(`missing operation ${operationId}`);
  return OperationReferenceSchema.parse({
    contractDigest: operation.contractDigest,
    contractVersion: operation.contractVersion,
    inputDigest: operation.inputDigest,
    kind: 'operation-reference',
    operationId: operation.operationId,
    outputDigest: operation.outputDigest,
    revision: 'operation-reference.v1',
  });
};

const dispatchOperation = async (
  registry: ReturnType<typeof makeOperationRegistry>,
  dispatcher: ReturnType<typeof makeOperationDispatcher>,
  operationId: string,
  principal: VerifiedPrincipalContext,
  input: unknown,
) =>
  Effect.runPromise(
    dispatcher.dispatch({
      input,
      operation: referenceFor(registry, operationId),
      principal,
      trace: TraceCorrelationSchema.parse({
        kind: 'trace-correlation',
        requestId: 'request_01',
        revision: 'trace-correlation.v1',
        traceId: 'trace_01',
      }),
    }),
  );

const temporaryDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-audit-operations-'));
  directories.push(directory);
  return directory;
};

const humanReadDispatcher = (now: () => number, records = disclosedChain) => {
  const service = makeAuditService({
    persistence: persistenceFor(records),
    resource,
  });
  const registry = makeOperationRegistry([
    makeAuditReadOperation({ cursorKey, now, service }),
  ] as readonly OperationDefinition[]);
  const dispatcher = makeOperationDispatcher({
    capabilityActivations: [{ family: 'audit', restoringUnit: null, status: 'active' }],
    disclosureProfiles: { 'audit.read.scoped': (output) => output },
    registry,
  });
  return { dispatcher, registry };
};

const humanReadCursor = async (now: () => number) => {
  const { dispatcher, registry } = humanReadDispatcher(now);
  const page = (await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
    limit: 1,
  })) as { output: { nextCursor: string } };
  return { cursor: page.output.nextCursor, dispatcher, registry };
};

const preparedExport = async (input: {
  readonly activations?: boolean;
  readonly createdAt: string;
  readonly custodyResource: ProtectedSecretCustodyResource;
  readonly now: () => number;
  readonly stateDirectory: string;
  readonly records?: readonly AuditRecord[];
}) => {
  const persistence = persistenceFor(
    input.records ?? [chainRecord(1, 'workspace_01', 'human_01', [])],
  );
  const service = makeAuditService({
    custody: input.custodyResource,
    exportDirectory: createFilesystemAuditExportDirectory(input.stateDirectory),
    persistence,
    resource,
  });
  await Effect.runPromise(
    enrollEvidenceSigningLineage({
      custody: input.custodyResource,
      persistence,
      createdAt: input.createdAt,
    }),
  );
  const registry = makeOperationRegistry([
    makeAuditExportOperation({ now: input.now, service, stateLineage: 'lineage-1' }),
  ] as readonly OperationDefinition[]);
  const dispatcher = makeOperationDispatcher({
    ...(input.activations === true
      ? {
          capabilityActivations: [
            { family: 'audit' as const, restoringUnit: null, status: 'active' as const },
          ],
        }
      : {}),
    disclosureProfiles: { 'audit.export.reference': (output) => output },
    registry,
  });
  return { dispatcher, registry };
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe('audit operation contracts', () => {
  it('rejects audit read and verify when the non-human principal lacks the required scope', async () => {
    const now = Date.parse('2026-09-24T00:00:00.000Z');
    const service = makeAuditService({
      persistence: persistenceFor(disclosedChain),
      resource,
    });
    const registry = makeOperationRegistry([
      makeAuditReadOperation({ cursorKey, now: () => now, service }),
      makeAuditVerifyOperation({ service }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      capabilityActivations: [{ family: 'audit', restoringUnit: null, status: 'active' }],
      disclosureProfiles: {
        'audit.read.scoped': (output) => output,
        'audit.verify.result': (output) => output,
      },
      registry,
    });
    await expect(
      dispatchOperation(registry, dispatcher, 'audit.read', unscopedAgent, { limit: 1 }),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'MISSING_SCOPE' });
    await expect(
      dispatchOperation(registry, dispatcher, 'audit.verify', unscopedAgent, {}),
    ).resolves.toMatchObject({ kind: 'invocation-rejected', code: 'MISSING_SCOPE' });
  });

  it('pages a non-human principal through only actor or credential records, including other scopes', async () => {
    const now = Date.parse('2026-09-24T00:00:00.000Z');
    const service = makeAuditService({
      persistence: persistenceFor(disclosedChain),
      resource,
    });
    const registry = makeOperationRegistry([
      makeAuditReadOperation({ cursorKey, now: () => now, service }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      capabilityActivations: [{ family: 'audit', restoringUnit: null, status: 'active' }],
      disclosureProfiles: { 'audit.read.scoped': (output) => output },
      registry,
    });
    const first = await dispatchOperation(registry, dispatcher, 'audit.read', agentPrincipal, {
      limit: 1,
    });
    expect(first).toMatchObject({
      kind: 'normalized-result',
      output: {
        accepted: true,
        records: [{ ordinal: 2, scope: 'workspace_other', actorId: 'agent_01' }],
      },
    });
    const cursor = (first as { output: { nextCursor: string } }).output.nextCursor;
    const second = await dispatchOperation(registry, dispatcher, 'audit.read', agentPrincipal, {
      cursor,
      limit: 2,
    });
    expect(second).toMatchObject({
      output: {
        accepted: true,
        nextCursor: null,
        records: [
          { ordinal: 3, subjectCredentialIds: ['credential_01'] },
          { ordinal: 5, scope: 'workspace_02' },
        ],
      },
    });
    expect(JSON.stringify(second)).not.toContain(evidenceMarker);
    expect((first as { output: object }).output).not.toHaveProperty('withheldRecords');
    expect((second as { output: object }).output).not.toHaveProperty('withheldRecords');
  });

  it('counts the records each human page passes over, so the pages account for every chain record', async () => {
    const now = Date.parse('2026-09-24T00:00:00.000Z');
    const { dispatcher, registry } = humanReadDispatcher(() => now);
    const first = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
      limit: 1,
    });
    expect(first).toMatchObject({
      output: { accepted: true, records: [{ ordinal: 3 }], withheldRecords: 2 },
    });
    const second = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
      cursor: (first as { output: { nextCursor: string } }).output.nextCursor,
      limit: 1,
    });
    expect(second).toMatchObject({
      output: { accepted: true, nextCursor: null, records: [{ ordinal: 4 }], withheldRecords: 1 },
    });
    const whole = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
      limit: 50,
    });
    expect(whole).toMatchObject({
      output: { nextCursor: null, records: [{ ordinal: 3 }, { ordinal: 4 }], withheldRecords: 3 },
    });
  });

  it('names the method of each decided proposal, and says so when it cannot read one', async () => {
    const decided = (ordinal: number, evidence: AuditRecord['evidence']): AuditRecord => ({
      ...chainRecord(ordinal, 'workspace_01', 'human_01', []),
      eventType: 'authority.proposal-decision.decided',
      evidence,
    });
    const { dispatcher, registry } = humanReadDispatcher(
      () => Date.parse('2026-09-24T00:00:00.000Z'),
      [
        chainRecord(1, 'workspace_01', 'human_01', []),
        decided(2, { methodClass: 'agent-app-card' }),
        decided(3, {}),
        decided(4, { methodClass: 'a-method-from-elsewhere' }),
      ],
    );
    const page = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
      limit: 50,
    });
    expect(page).toMatchObject({
      output: {
        records: [
          { ordinal: 1, decisionMethod: null },
          { ordinal: 2, decisionMethod: 'agent-app-card' },
          { ordinal: 3, decisionMethod: null },
          { ordinal: 4, decisionMethod: 'unreadable' },
        ],
      },
    });
  });

  it('returns only the human session workspace', async () => {
    const now = Date.parse('2026-09-24T00:00:00.000Z');
    const { dispatcher, registry } = humanReadDispatcher(() => now);
    const page = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
      limit: 50,
    });
    expect(page).toMatchObject({
      output: {
        accepted: true,
        nextCursor: null,
        records: [{ ordinal: 3 }, { ordinal: 4 }],
      },
    });
  });

  it('rejects a cursor bound to another principal', async () => {
    const now = Date.parse('2026-09-24T00:00:00.000Z');
    const { cursor, dispatcher, registry } = await humanReadCursor(() => now);
    const foreign = await dispatchOperation(registry, dispatcher, 'audit.read', agentPrincipal, {
      cursor,
      limit: 10,
    });
    expect(foreign).toMatchObject({
      output: { accepted: false, nextCursor: null, records: [] },
    });
  });

  it('rejects a cursor rebound to another workspace', async () => {
    const now = Date.parse('2026-09-24T00:00:00.000Z');
    const { dispatcher, registry } = humanReadDispatcher(() => now);
    const payload = Buffer.from(
      JSON.stringify({
        afterOrdinal: 0,
        credentialId: null,
        expiresAt: now + 1_000,
        principalId: humanPrincipal.humanId,
        profile: 'human-workspace',
        workspaceId: 'workspace_02',
      }),
    ).toString('hex');
    const mac = createHmac('sha256', cursorKey).update(payload).digest('hex');
    const rebound = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
      cursor: `${payload}.${mac}`,
      limit: 10,
    });
    expect(rebound).toMatchObject({ output: { accepted: false, records: [] } });
  });

  it('discloses every continuation cursor, never mistaking its random seal for a recovery code', async () => {
    let now = Date.parse('2026-09-24T00:00:00.000Z');
    const { dispatcher, registry } = humanReadDispatcher(() => now);
    const cursors = new Set<string>();
    for (let read = 0; read < 6_000; read += 1) {
      now += 1;
      const page = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
        limit: 1,
      });
      if (page.kind !== 'normalized-result') throw new Error(JSON.stringify(page));
      const { nextCursor } = page.output as { nextCursor: unknown };
      if (typeof nextCursor !== 'string') throw new Error('expected a continuation cursor');
      cursors.add(nextCursor);
    }
    expect(cursors.size).toBe(6_000);
  }, 120_000);

  it('rejects an expired cursor', async () => {
    let now = Date.parse('2026-09-24T00:00:00.000Z');
    const { cursor, dispatcher, registry } = await humanReadCursor(() => now);
    now += 600_001;
    const expired = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
      cursor,
      limit: 10,
    });
    expect(expired).toMatchObject({ output: { accepted: false, records: [] } });
  });

  it('rejects a tampered cursor', async () => {
    const now = Date.parse('2026-09-24T00:00:00.000Z');
    const { cursor, dispatcher, registry } = await humanReadCursor(() => now);
    const tampered = `${cursor.startsWith('A') ? 'B' : 'A'}${cursor.slice(1)}`;
    expect(tampered).not.toBe(cursor);
    const altered = await dispatchOperation(registry, dispatcher, 'audit.read', humanPrincipal, {
      cursor: tampered,
      limit: 10,
    });
    expect(altered).toMatchObject({ output: { accepted: false, records: [] } });
  });

  it('returns safe verification references without evidence or hashes', async () => {
    const modified = disclosedChain[1];
    assert(modified !== undefined);
    const verified = makeAuditService({
      persistence: persistenceFor(disclosedChain, () =>
        Effect.succeed({
          checkedRecords: 1,
          firstBreak: {
            expectedOrdinal: 2,
            kind: 'modified-record',
            record: { id: modified.id, ordinal: 2 },
          },
          ok: false,
        }),
      ),
      resource,
    });
    const verifiedRegistry = makeOperationRegistry([
      makeAuditVerifyOperation({ service: verified }),
    ] as readonly OperationDefinition[]);
    const broken = await dispatchOperation(
      verifiedRegistry,
      makeOperationDispatcher({
        disclosureProfiles: { 'audit.verify.result': (output: unknown) => output },
        registry: verifiedRegistry,
      }),
      'audit.verify',
      agentPrincipal,
      {},
    );
    expect(broken).toMatchObject({
      output: {
        firstBreak: {
          expectedOrdinal: 2,
          kind: 'modified-record',
          recordId: 'audit-2',
          recordOrdinal: 2,
        },
        kind: 'broken',
        ok: false,
      },
    });
    expect(JSON.stringify(broken)).not.toContain(evidenceMarker);
    expect(JSON.stringify(broken)).not.toContain('ab'.repeat(32));
  });

  it('returns a closed unavailable result when verification storage fails', async () => {
    const unavailable = makeAuditService({
      persistence: persistenceFor(disclosedChain, () =>
        Effect.fail(new StorageTransactionError({ kind: 'operation-failed' })),
      ),
      resource,
    });
    const unavailableRegistry = makeOperationRegistry([
      makeAuditVerifyOperation({ service: unavailable }),
    ] as readonly OperationDefinition[]);
    const failed = await dispatchOperation(
      unavailableRegistry,
      makeOperationDispatcher({
        disclosureProfiles: { 'audit.verify.result': (output: unknown) => output },
        registry: unavailableRegistry,
      }),
      'audit.verify',
      agentPrincipal,
      {},
    );
    expect(failed).toMatchObject({ output: { kind: 'verification-unavailable' } });
  });

  it('hides export from a non-human principal', async () => {
    const stateDirectory = temporaryDirectory();
    const now = Date.parse('2026-09-24T01:00:00.000Z');
    const { dispatcher, registry } = await preparedExport({
      activations: true,
      createdAt: '2026-09-24T01:00:00.000Z',
      custodyResource: custody(),
      now: () => now,
      stateDirectory,
    });
    const hidden = await dispatchOperation(
      registry,
      dispatcher,
      'audit.export',
      agentPrincipal,
      {},
    );
    expect(hidden).toMatchObject({ code: 'OPERATION_UNKNOWN', kind: 'invocation-rejected' });
    expect(readdirSync(stateDirectory)).toEqual([]);
  });

  it('writes owner-only export references for a human session', async () => {
    const stateDirectory = temporaryDirectory();
    const now = Date.parse('2026-09-24T01:00:00.000Z');
    const { dispatcher, registry } = await preparedExport({
      activations: true,
      createdAt: '2026-09-24T01:00:00.000Z',
      custodyResource: custody(),
      now: () => now,
      stateDirectory,
    });
    const exported = await dispatchOperation(
      registry,
      dispatcher,
      'audit.export',
      humanPrincipal,
      {},
    );
    expect(exported).toMatchObject({
      output: {
        byteCount: matching.any(Number),
        digest: matching.stringMatching(/^[a-f0-9]{64}$/),
        kind: 'exported',
      },
    });
    const output = (
      exported as {
        output: {
          exportFileReference: string;
          manifestReference: string;
          publicKeyReference: string;
        };
      }
    ).output;
    expect(JSON.stringify(exported)).not.toContain(evidenceMarker);
    expect(JSON.stringify(exported)).not.toContain('PRIVATE KEY');
    const exportRoot = path.join(stateDirectory, 'audit-exports');
    const exportFile = path.join(exportRoot, output.exportFileReference);
    expect(lstatSync(exportRoot).mode & 0o777).toBe(0o700);
    expect(lstatSync(exportFile).mode & 0o777).toBe(0o600);
    expect(lstatSync(path.join(exportRoot, output.manifestReference)).mode & 0o777).toBe(0o600);
    expect(lstatSync(path.join(exportRoot, output.publicKeyReference)).mode & 0o777).toBe(0o600);
    expect(readFileSync(exportFile, 'utf8')).toContain(evidenceMarker);
  });

  it('reports a finished export through the dispatcher when the state folder name has the shape of a recovery code, and counts the earlier records it leaves out', async () => {
    const stateDirectory = path.join(temporaryDirectory(), 'ABCD1234EFGH5678JKMN');
    mkdirSync(stateDirectory);
    const now = Date.parse('2026-09-24T01:00:00.000Z');
    const { dispatcher, registry } = await preparedExport({
      activations: true,
      createdAt: '2026-09-24T01:00:00.000Z',
      custodyResource: custody(),
      now: () => now,
      records: [
        chainRecord(1, 'authority', 'human_01', []),
        chainRecord(2, 'workspace_01', 'human_01', []),
        chainRecord(3, 'authority', 'human_01', []),
        chainRecord(4, 'workspace_01', 'human_01', []),
        chainRecord(5, 'authority', 'human_01', []),
      ],
      stateDirectory,
    });
    const exported = await dispatchOperation(
      registry,
      dispatcher,
      'audit.export',
      humanPrincipal,
      {},
    );
    expect(exported).toMatchObject({
      kind: 'normalized-result',
      output: { kind: 'exported', recordCount: 2, withheldRecords: 2 },
    });
    const output = (exported as { output: Record<string, unknown> }).output;
    expect(output).not.toHaveProperty('exportDirectory');
    const exportDirectory = path.join(stateDirectory, 'audit-exports');
    expect(
      readFileSync(path.join(exportDirectory, String(output.exportFileReference)), 'utf8')
        .trimEnd()
        .split('\n'),
    ).toHaveLength(2);
    expect(readdirSync(exportDirectory).sort()).toEqual(
      [output.exportFileReference, output.manifestReference, output.publicKeyReference].sort(),
    );
  });

  it('rejects an undeclared export scope field', async () => {
    const stateDirectory = temporaryDirectory();
    const now = Date.parse('2026-09-24T01:00:00.000Z');
    const { dispatcher, registry } = await preparedExport({
      activations: true,
      createdAt: '2026-09-24T01:00:00.000Z',
      custodyResource: custody(),
      now: () => now,
      stateDirectory,
    });
    const extra = await dispatchOperation(registry, dispatcher, 'audit.export', humanPrincipal, {
      scope: 'workspace_02',
    });
    expect(extra).toMatchObject({ code: 'INPUT_INVALID', kind: 'invocation-rejected' });
  });

  it('holds export ownership until the first signer releases it', async () => {
    const stateDirectory = temporaryDirectory();
    let now = Date.parse('2026-09-24T02:00:00.000Z');
    const signGate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const baseCustody = custody();
    const signingCustody: ProtectedSecretCustodyResource = {
      ...baseCustody,
      sign: (input) =>
        Effect.promise(async () => {
          entered.resolve();
          await signGate.promise;
          return Effect.runPromise(baseCustody.sign(input));
        }),
    };
    const persistence = persistenceFor([chainRecord(1, 'workspace_01', 'human_01', [])]);
    const service = makeAuditService({
      custody: signingCustody,
      exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
      persistence,
      resource,
    });
    await Effect.runPromise(
      enrollEvidenceSigningLineage({
        custody: signingCustody,
        persistence,
        createdAt: '2026-09-24T02:00:00.000Z',
      }),
    );
    const registry = makeOperationRegistry([
      makeAuditExportOperation({
        now: () => {
          now += 1000;
          return now;
        },
        service,
        stateLineage: 'lineage-1',
      }),
    ] as readonly OperationDefinition[]);
    const dispatcher = makeOperationDispatcher({
      disclosureProfiles: { 'audit.export.reference': (output) => output },
      registry,
    });
    const first = dispatchOperation(registry, dispatcher, 'audit.export', humanPrincipal, {});
    await entered.promise;
    const exportRoot = path.join(stateDirectory, 'audit-exports');
    expect(lstatSync(exportRoot).mode & 0o777).toBe(0o700);
    expect(readdirSync(exportRoot).filter((name) => name.endsWith('.jsonl'))).toHaveLength(1);
    let secondSettled = false;
    const second = dispatchOperation(registry, dispatcher, 'audit.export', humanPrincipal, {}).then(
      (result) => {
        secondSettled = true;
        return result;
      },
    );
    await new Promise((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(secondSettled).toBe(false);
    signGate.resolve();
    const completed = await Promise.all([first, second]);
    expect(completed.every((result) => result.kind === 'normalized-result')).toBe(true);
    expect(readdirSync(exportRoot).filter((name) => name.endsWith('.partial'))).toEqual([]);
    expect(readdirSync(exportRoot).filter((name) => name.endsWith('.jsonl'))).toHaveLength(2);
  });

  it('removes the export file when signing fails', async () => {
    const failedDirectory = temporaryDirectory();
    const now = Date.parse('2026-09-24T02:10:00.000Z');
    const { dispatcher, registry } = await preparedExport({
      createdAt: '2026-09-24T02:10:00.000Z',
      custodyResource: custody(true),
      now: () => now,
      stateDirectory: failedDirectory,
    });
    const failed = await dispatchOperation(
      registry,
      dispatcher,
      'audit.export',
      humanPrincipal,
      {},
    );
    expect(failed).toMatchObject({ output: { kind: 'export-failed' } });
    expect(
      readdirSync(path.join(failedDirectory, 'audit-exports')).filter((name) =>
        name.endsWith('.jsonl'),
      ),
    ).toEqual([]);
  });

  it('removes a partial file left by an exited writer', async () => {
    const orphanDirectory = temporaryDirectory();
    const orphanRoot = path.join(orphanDirectory, 'audit-exports');
    mkdirSync(orphanRoot, { mode: 0o700 });
    const child = spawnSync(
      process.execPath,
      [
        '-e',
        'require("node:fs").writeFileSync(process.argv[1], "orphan-partial");',
        path.join(orphanRoot, 'orphan.jsonl.partial'),
      ],
      { encoding: 'utf8' },
    );
    expect(child.status).toBe(0);
    const now = Date.parse('2026-09-24T02:20:00.000Z');
    const { dispatcher, registry } = await preparedExport({
      createdAt: '2026-09-24T02:20:00.000Z',
      custodyResource: custody(),
      now: () => now,
      stateDirectory: orphanDirectory,
    });
    await dispatchOperation(registry, dispatcher, 'audit.export', humanPrincipal, {});
    expect(readdirSync(orphanRoot)).not.toContain('orphan.jsonl.partial');
  });

  it('fails closed when the export directory is a symlink', async () => {
    const linkedDirectory = temporaryDirectory();
    const linkTarget = temporaryDirectory();
    symlinkSync(linkTarget, path.join(linkedDirectory, 'audit-exports'));
    const now = Date.parse('2026-09-24T02:30:00.000Z');
    const { dispatcher, registry } = await preparedExport({
      createdAt: '2026-09-24T02:30:00.000Z',
      custodyResource: custody(),
      now: () => now,
      stateDirectory: linkedDirectory,
    });
    const linked = await dispatchOperation(
      registry,
      dispatcher,
      'audit.export',
      humanPrincipal,
      {},
    );
    expect(linked).toMatchObject({ output: { kind: 'export-failed' } });
    expect(readdirSync(linkTarget)).toEqual([]);
  });
});
