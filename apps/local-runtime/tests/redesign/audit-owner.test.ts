import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect, Schema } from 'effect';
import { afterEach, assert, describe, expect, it } from 'vitest';
import { defineCoordinatedTransition } from '@stendar/control/coordination';
import { StorageTransactionError } from '@stendar/control/resources';
import { makeCoordinator } from '@stendar/control/coordination/assembly';
import {
  AuditExportError,
  AuditStateError,
  type AuditRecordInput,
  type AuditVerificationResult,
} from '@stendar/control/audit';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
  makeAuditService,
} from '@stendar/control/audit/assembly';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import {
  AUDIT_GOLDEN_FIXTURE_PATH,
  seedCommittedGoldenAuditChain,
} from '../fixtures/redesign/audit-chain.js';
import {
  COORDINATOR_FIXTURE_PERSISTENCE_DEFINITIONS,
  writeCoordinatorFixtureFirst,
} from '../fixtures/redesign/coordinator-participant.js';
import { matching } from '../../../../tests/matchers.js';

const tempDirectories: string[] = [];

const decodeExportedRecord = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }));

const exportedRecordId = (line: string): string => decodeExportedRecord(JSON.parse(line)).id;

const createDatabasePath = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-audit-owner-'));
  tempDirectories.push(directory);
  return path.join(directory, 'product.sqlite');
};

const withResource = <A>(
  databasePath: string,
  operation: (resource: SqliteProductDatabaseResource) => Effect.Effect<A, unknown>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(
        fs.existsSync(databasePath)
          ? Effect.void
          : initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
        () =>
          Effect.flatMap(
            openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
            (resource) =>
              resource.kind === 'healthy'
                ? operation(resource)
                : Effect.fail(new Error('expected a healthy fixture database')),
          ),
      ),
    ),
  );

const makePersistence = (resource: SqliteProductDatabaseResource) =>
  makeAuditPersistence({
    resource,
    access: {
      queryRows: (context, sql, parameters) =>
        resource.readTransaction(context).queryRows(sql, parameters),
      execute: (context, sql, parameters) =>
        resource.writeTransaction(context).execute(sql, parameters),
    },
  });

const prepareFixture = (resource: SqliteProductDatabaseResource) =>
  resource.write((context) =>
    Effect.sync(() => {
      for (const definition of [
        ...AUDIT_PERSISTENCE_DEFINITIONS,
        ...COORDINATOR_FIXTURE_PERSISTENCE_DEFINITIONS,
      ]) {
        resource.writeTransaction(context).execute(definition.createStatement);
      }
    }),
  );

const records = [
  {
    id: 'audit-1',
    recordedAt: '2026-09-14T01:00:00.000Z',
    scope: 'workspace-alpha',
    actorId: null,
    eventType: 'action.accepted',
    evidence: { actionId: 'action-1', amount: 25 },
  },
  {
    id: 'audit-2',
    recordedAt: '2026-09-14T01:00:01.000Z',
    scope: 'workspace-alpha',
    actorId: null,
    eventType: 'action.completed',
    evidence: { actionId: 'action-1', receipt: 'receipt-1' },
  },
  {
    id: 'audit-3',
    recordedAt: '2026-09-14T01:00:02.000Z',
    scope: 'workspace-beta',
    actorId: null,
    eventType: 'connector.observed',
    evidence: { connectorId: 'connector-1' },
  },
] as const satisfies readonly AuditRecordInput[];

const deeplyNestedEvidence = (): unknown => {
  let value: unknown = true;
  for (let depth = 0; depth < 34; depth += 1) {
    value = { value };
  }
  return value;
};

const sparseEvidence = (): unknown => {
  const value = new Array(1);
  return value;
};

const accessorEvidence = (): unknown =>
  Object.defineProperty({}, 'secret', {
    enumerable: true,
    get: () => 'derived',
  });

const appendTransactional = (resource: SqliteProductDatabaseResource, record: AuditRecordInput) => {
  const persistence = makePersistence(resource);
  return resource.write((context) =>
    Effect.sync(() => appendAuditRecord(context, { persistence, record })),
  );
};

const executeStatement = (resource: SqliteProductDatabaseResource, sql: string) =>
  resource.write((context) =>
    Effect.sync(() => {
      resource.writeTransaction(context).execute(sql);
    }),
  );

const rootCause = (error: unknown): unknown =>
  error instanceof Error && error.cause !== undefined ? rootCause(error.cause) : error;

const readFixtureRows = (resource: SqliteProductDatabaseResource) =>
  resource.read((context) =>
    Effect.sync(() =>
      resource
        .readTransaction(context)
        .queryRows('SELECT id, value FROM stendar_coordinator_fixture_first_records'),
    ),
  );

const executeAuditAndFixtureTransition = (
  resource: SqliteProductDatabaseResource,
  persistence: ReturnType<typeof makePersistence>,
  record: AuditRecordInput,
) =>
  makeCoordinator(resource).execute(
    defineCoordinatedTransition({
      id: 'audit.fixture-owner-transition',
      operations: [appendAuditRecord, writeCoordinatorFixtureFirst] as const,
    }),
    [
      { persistence, record },
      { resource, id: 'fixture-1', value: 'committed' },
    ],
  );

const expectFirstBreak = (
  result: AuditVerificationResult,
  kind: 'modified-record' | 'removed-record' | 'broken-link',
  ordinal: number,
) => {
  expect(result).toEqual({
    ok: false,
    checkedRecords: ordinal,
    firstBreak: {
      kind,
      expectedOrdinal: ordinal,
      record: matching.objectContaining({ ordinal }),
    },
  });
  expect(JSON.stringify(result)).not.toContain('actionId');
  expect(JSON.stringify(result)).not.toContain('receipt');
};

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('audit owner', () => {
  it('rolls back the whole transition and keeps the verified head when the audit record insert fails', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(appendTransactional(resource, records[0]), () => {
          const persistence = makePersistence(resource);
          const auditService = makeAuditService({ resource, persistence });
          const observeAudit = Effect.all({
            read: auditService.read({ scope: 'workspace-alpha', limit: 10 }),
            verification: auditService.verify(),
          });
          return Effect.flatMap(observeAudit, (before) =>
            Effect.flatMap(
              executeStatement(
                resource,
                "CREATE TRIGGER audit_record_fault BEFORE INSERT ON stendar_audit_records BEGIN SELECT RAISE(ABORT, 'injected audit fault'); END",
              ),
              () =>
                Effect.flatMap(
                  Effect.result(
                    executeAuditAndFixtureTransition(resource, persistence, records[1]),
                  ),
                  (transition) =>
                    Effect.map(
                      Effect.all({ after: observeAudit, fixture: readFixtureRows(resource) }),
                      ({ after, fixture }) => ({ before, transition, after, fixture }),
                    ),
                ),
            ),
          );
        }),
      ),
    );

    expect(result.transition._tag).toBe('Failure');
    if (result.transition._tag === 'Failure') {
      expect(result.transition.failure).toBeInstanceOf(StorageTransactionError);
      expect(rootCause(result.transition.failure)).toMatchObject({
        code: 'SQLITE_CONSTRAINT_TRIGGER',
        message: 'injected audit fault',
      });
    }
    expect(result.before.verification).toEqual({ ok: true, checkedRecords: 1 });
    expect(result.before.read.records.map((record) => record.id)).toEqual(['audit-1']);
    expect(result.after).toEqual(result.before);
    expect(result.fixture).toEqual([]);
  });

  it.each([
    { faultPoint: 'before its insert', triggerTiming: 'BEFORE' },
    { faultPoint: 'after its insert', triggerTiming: 'AFTER' },
  ])(
    "leaves no audit record and no participant row when the next participant's write fails $faultPoint after the audit append",
    async ({ triggerTiming }) => {
      const databasePath = createDatabasePath();
      const result = await withResource(databasePath, (resource) =>
        Effect.flatMap(prepareFixture(resource), () => {
          const persistence = makePersistence(resource);
          return Effect.flatMap(
            executeStatement(
              resource,
              `CREATE TRIGGER fixture_participant_fault ${triggerTiming} INSERT ON stendar_coordinator_fixture_first_records BEGIN SELECT RAISE(ABORT, 'injected participant fault'); END`,
            ),
            () =>
              Effect.flatMap(
                Effect.result(executeAuditAndFixtureTransition(resource, persistence, records[0])),
                (transition) =>
                  Effect.map(
                    Effect.all({
                      audit: makeAuditService({ resource, persistence }).read({
                        scope: 'workspace-alpha',
                        limit: 10,
                      }),
                      fixture: readFixtureRows(resource),
                    }),
                    ({ audit, fixture }) => ({ transition, audit, fixture }),
                  ),
              ),
          );
        }),
      );

      expect(result.transition._tag).toBe('Failure');
      if (result.transition._tag === 'Failure') {
        expect(result.transition.failure).toBeInstanceOf(StorageTransactionError);
        expect(rootCause(result.transition.failure)).toMatchObject({
          code: 'SQLITE_CONSTRAINT_TRIGGER',
          message: 'injected participant fault',
        });
      }
      expect(result.audit.records).toEqual([]);
      expect(result.fixture).toEqual([]);
    },
  );

  it('commits an audit append and fixture-owner write in one coordinated transaction', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const transition = defineCoordinatedTransition({
          id: 'audit.fixture-owner-transition',
          operations: [appendAuditRecord, writeCoordinatorFixtureFirst] as const,
        });
        return Effect.flatMap(
          makeCoordinator(resource).execute(transition, [
            { persistence, record: records[0] },
            { resource, id: 'fixture-1', value: 'committed' },
          ]),
          () =>
            Effect.all({
              audit: makeAuditService({ resource, persistence }).read({
                scope: 'workspace-alpha',
                limit: 10,
              }),
              fixture: resource.read((context) =>
                Effect.sync(() =>
                  resource
                    .readTransaction(context)
                    .queryRows('SELECT id, value FROM stendar_coordinator_fixture_first_records'),
                ),
              ),
            }),
        );
      }),
    );

    expect(result.audit.records).toHaveLength(1);
    expect(result.audit.records[0]?.kind).toBe('transactional');
    expect(result.fixture).toEqual([{ id: 'fixture-1', value: 'committed' }]);
  });

  it('returns the chain ordinal that each transactional append takes', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        return Effect.flatMap(
          resource.write((context) =>
            Effect.sync(() =>
              records.map((record) => appendAuditRecord(context, { persistence, record })),
            ),
          ),
          (ordinals) =>
            Effect.map(persistence.readChain({ afterOrdinal: 0, limit: 10 }), (chain) => ({
              ordinals,
              chain: chain.map((record) => [record.id, record.ordinal]),
            })),
        );
      }),
    );

    expect(result.ordinals).toEqual([1, 2, 3]);
    expect(result.chain).toEqual([
      ['audit-1', 1],
      ['audit-2', 2],
      ['audit-3', 3],
    ]);
  });

  it('commits a standalone informational event and distinguishes it in scoped reads', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const service = makeAuditService({ resource, persistence });
        return Effect.flatMap(service.appendInformational(records[0]), () =>
          service.read({ scope: 'workspace-alpha', limit: 10 }),
        );
      }),
    );

    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      id: 'audit-1',
      ordinal: 1,
      kind: 'informational',
      scope: 'workspace-alpha',
    });
  });

  it('returns only records in the requested scope with bounded pagination', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(appendTransactional(resource, records[0]), () =>
          Effect.flatMap(appendTransactional(resource, records[1]), () =>
            Effect.flatMap(appendTransactional(resource, records[2]), () => {
              const service = makeAuditService({
                resource,
                persistence: makePersistence(resource),
              });
              return Effect.all({
                first: service.read({ scope: 'workspace-alpha', limit: 1 }),
                second: service.read({ scope: 'workspace-alpha', afterOrdinal: 1, limit: 10 }),
              });
            }),
          ),
        ),
      ),
    );

    expect(result.first.records.map((record) => record.id)).toEqual(['audit-1']);
    expect(result.first.nextAfterOrdinal).toBe(1);
    expect(result.second.records.map((record) => record.id)).toEqual(['audit-2']);
    expect(result.second.nextAfterOrdinal).toBeNull();
  });

  it.each([
    [
      'an actor and subject credentials',
      { actorId: 'human-1', subjectCredentialIds: ['ncr_2', 'ncr_1'] },
      { actorId: 'human-1', subjectCredentialIds: ['ncr_2', 'ncr_1'] },
    ],
    ['no attribution', {}, { actorId: null, subjectCredentialIds: [] }],
  ] as const)(
    'writes a new record with %s into its hashed evidence under stendarAttribution and its columns',
    async (_, attribution, expected) => {
      const databasePath = createDatabasePath();
      const result = await withResource(databasePath, (resource) =>
        Effect.flatMap(prepareFixture(resource), () =>
          Effect.flatMap(appendTransactional(resource, { ...records[0], ...attribution }), () => {
            const service = makeAuditService({ resource, persistence: makePersistence(resource) });
            return Effect.all({
              read: service.read({ scope: 'workspace-alpha', limit: 10 }),
              verification: service.verify(),
            });
          }),
        ),
      );

      expect(result.read.records).toEqual([
        matching.objectContaining({
          ...expected,
          evidence: { actionId: 'action-1', amount: 25, stendarAttribution: expected },
        }),
      ]);
      expect(result.verification).toEqual({ ok: true, checkedRecords: 1 });
    },
  );

  it.each([
    ['null evidence', null],
    ['array evidence', [{ actionId: 'action-1' }]],
    ['string evidence', 'action-1'],
    ['number evidence', 25],
    ['boolean evidence', true],
    [
      'evidence that already carries the reserved attribution key',
      {
        actionId: 'action-1',
        stendarAttribution: { actorId: 'human-2', subjectCredentialIds: [] },
      },
    ],
  ] as const)('rejects %s as evidence and leaves the chain unchanged', async (_, evidence) => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const service = makeAuditService({ resource, persistence: makePersistence(resource) });
        return Effect.flatMap(
          Effect.result(service.appendInformational({ ...records[0], evidence })),
          (appended) =>
            Effect.map(service.verify(), (verification) => ({ appended, verification })),
        );
      }),
    );

    expect(result.appended).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'AuditInputError', field: 'evidence' },
    });
    expect(result.verification).toEqual({ ok: true, checkedRecords: 0 });
  });

  it('rejects evidence at the 65,536-byte limit once the attribution key pushes it over and leaves the chain unchanged', async () => {
    const databasePath = createDatabasePath();
    const evidence = { value: 'x'.repeat(65_524) };
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const service = makeAuditService({ resource, persistence: makePersistence(resource) });
        return Effect.flatMap(
          Effect.result(service.appendInformational({ ...records[0], evidence })),
          (appended) =>
            Effect.map(service.verify(), (verification) => ({ appended, verification })),
        );
      }),
    );

    expect(Buffer.byteLength(JSON.stringify(evidence))).toBe(65_536);
    expect(result.appended).toMatchObject({
      _tag: 'Failure',
      failure: { _tag: 'AuditInputError', field: 'evidence' },
    });
    expect(result.verification).toEqual({ ok: true, checkedRecords: 0 });
  });

  it('passes verification for an untouched committed chain', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(appendTransactional(resource, records[0]), () =>
          Effect.flatMap(appendTransactional(resource, records[1]), () =>
            makeAuditService({ resource, persistence: makePersistence(resource) }).verify(),
          ),
        ),
      ),
    );

    expect(result).toEqual({ ok: true, checkedRecords: 2 });
  });

  it.each([
    ['empty record ID', { id: '' }],
    ['invalid timestamp', { recordedAt: 'not-a-timestamp' }],
    ['empty scope', { scope: '' }],
    ['empty event type', { eventType: '' }],
    ['non-JSON evidence', { evidence: BigInt(1) }],
    ['non-finite evidence', { evidence: { amount: Number.NaN } }],
    ['negative-zero evidence', { evidence: { amount: -0 } }],
    ['undefined-bearing evidence', { evidence: { missing: undefined } }],
    ['sparse array evidence', { evidence: sparseEvidence() }],
    ['accessor evidence', { evidence: accessorEvidence() }],
    ['symbol-keyed evidence', { evidence: { [Symbol('hidden')]: true } }],
    ['oversized record ID', { id: 'x'.repeat(257) }],
    ['oversized evidence', { evidence: { value: 'x'.repeat(65_537) } }],
    ['deeply nested evidence', { evidence: deeplyNestedEvidence() }],
  ] as const)('rejects malformed append input before persistence: %s', async (_, patch) => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const service = makeAuditService({
          resource,
          persistence: makePersistence(resource),
        });
        return Effect.result(service.appendInformational({ ...records[0], ...patch }));
      }),
    );

    expect(result._tag).toBe('Failure');
    const readResult = await withResource(databasePath, (resource) =>
      makeAuditService({ resource, persistence: makePersistence(resource) }).read({
        scope: 'workspace-alpha',
        limit: 10,
      }),
    );
    expect(readResult.records).toEqual([]);
  });

  it.each([
    [
      'modified record',
      'UPDATE stendar_audit_records SET evidence_json = \'{"changed":true}\' WHERE ordinal = 2',
      'modified-record',
      2,
    ],
    ['removed record', 'DELETE FROM stendar_audit_records WHERE ordinal = 2', 'removed-record', 2],
    [
      'relinked record',
      `UPDATE stendar_audit_records SET previous_hash = '${'f'.repeat(64)}' WHERE ordinal = 2`,
      'modified-record',
      2,
    ],
  ] as const)(
    'reports the first break for a %s with safe references only',
    async (_, sql, kind, ordinal) => {
      const databasePath = createDatabasePath();
      const result = await withResource(databasePath, (resource) =>
        Effect.flatMap(prepareFixture(resource), () =>
          Effect.flatMap(appendTransactional(resource, records[0]), () =>
            Effect.flatMap(appendTransactional(resource, records[1]), () =>
              Effect.flatMap(
                resource.write((context) =>
                  Effect.sync(() => resource.writeTransaction(context).execute(sql)),
                ),
                () =>
                  makeAuditService({
                    resource,
                    persistence: makePersistence(resource),
                  }).verify(),
              ),
            ),
          ),
        ),
      );

      expect(result.ok).toBe(false);
      expectFirstBreak(result, kind, ordinal);
    },
  );

  it.each([
    [
      'a changed actor',
      "UPDATE stendar_audit_records SET actor_id = 'human-2' WHERE ordinal = 2",
      2,
    ],
    ['a removed actor', 'UPDATE stendar_audit_records SET actor_id = NULL WHERE ordinal = 2', 2],
    [
      'a changed subject credential set',
      'UPDATE stendar_audit_records SET subject_credential_ids_json = \'["ncr_9"]\' WHERE ordinal = 2',
      2,
    ],
    [
      'reordered subject credentials',
      'UPDATE stendar_audit_records SET subject_credential_ids_json = \'["ncr_1","ncr_2"]\' WHERE ordinal = 2',
      2,
    ],
    [
      'an actor added to an unattributed record',
      "UPDATE stendar_audit_records SET actor_id = 'agent-1' WHERE ordinal = 3",
      3,
    ],
  ] as const)(
    'reports a modified record when its attribution columns disagree with its hashed attribution: %s',
    async (_, sql, ordinal) => {
      const databasePath = createDatabasePath();
      const result = await withResource(databasePath, (resource) =>
        Effect.flatMap(prepareFixture(resource), () =>
          Effect.flatMap(
            Effect.forEach(
              [
                records[0],
                { ...records[1], actorId: 'human-1', subjectCredentialIds: ['ncr_2', 'ncr_1'] },
                records[2],
              ],
              (record) => appendTransactional(resource, record),
              { concurrency: 1 },
            ),
            () =>
              Effect.flatMap(
                resource.write((context) =>
                  Effect.sync(() => resource.writeTransaction(context).execute(sql)),
                ),
                () =>
                  makeAuditService({ resource, persistence: makePersistence(resource) }).verify(),
              ),
          ),
        ),
      );

      expect(result.ok).toBe(false);
      expectFirstBreak(result, 'modified-record', ordinal);
    },
  );

  it('reports an interior removal without combining the missing ordinal with another record ID', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(appendTransactional(resource, records[0]), () =>
          Effect.flatMap(appendTransactional(resource, records[1]), () =>
            Effect.flatMap(appendTransactional(resource, records[2]), () =>
              Effect.flatMap(
                resource.write((context) =>
                  Effect.sync(() =>
                    resource
                      .writeTransaction(context)
                      .execute('DELETE FROM stendar_audit_records WHERE ordinal = 2'),
                  ),
                ),
                () =>
                  makeAuditService({
                    resource,
                    persistence: makePersistence(resource),
                  }).verify(),
              ),
            ),
          ),
        ),
      ),
    );

    expect(result).toEqual({
      ok: false,
      checkedRecords: 2,
      firstBreak: {
        kind: 'removed-record',
        expectedOrdinal: 2,
        record: { ordinal: 2 },
      },
    });
  });

  it('reports a validly rehashed record with a false predecessor as a broken link', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(seedCommittedGoldenAuditChain(resource), () =>
          Effect.flatMap(
            resource.write((context) =>
              Effect.sync(() => {
                const access = resource.writeTransaction(context);
                const previousHash = 'f'.repeat(64);
                access.execute(
                  'UPDATE stendar_audit_records SET previous_hash = ?, record_hash = ? WHERE ordinal = 2',
                  [
                    previousHash,
                    'cf8526052f46217c62c903a2442f5c126001df9f58f3a392ad7ac13d14f94b7a',
                  ],
                );
              }),
            ),
            () => makeAuditService({ resource, persistence: makePersistence(resource) }).verify(),
          ),
        ),
      ),
    );

    expect(result.ok).toBe(false);
    expectFirstBreak(result, 'broken-link', 2);
  });

  it('reports malformed persisted content as a modified record with safe references only', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(appendTransactional(resource, records[0]), () =>
          Effect.flatMap(
            resource.write((context) =>
              Effect.sync(() =>
                resource
                  .writeTransaction(context)
                  .execute(
                    "UPDATE stendar_audit_records SET evidence_json = '{' WHERE ordinal = 1",
                  ),
              ),
            ),
            () => makeAuditService({ resource, persistence: makePersistence(resource) }).verify(),
          ),
        ),
      ),
    );

    expect(result.ok).toBe(false);
    expectFirstBreak(result, 'modified-record', 1);
  });

  it.each(['read', 'export'] as const)(
    'returns a typed audit-state failure for malformed persisted content through %s',
    async (operation) => {
      const databasePath = createDatabasePath();
      const chunks: Buffer[] = [];
      const result = await withResource(databasePath, (resource) =>
        Effect.flatMap(prepareFixture(resource), () =>
          Effect.flatMap(appendTransactional(resource, records[0]), () =>
            Effect.flatMap(
              resource.write((context) =>
                Effect.sync(() =>
                  resource
                    .writeTransaction(context)
                    .execute(
                      "UPDATE stendar_audit_records SET evidence_json = '{' WHERE ordinal = 1",
                    ),
                ),
              ),
              () => {
                const service = makeAuditService({
                  resource,
                  persistence: makePersistence(resource),
                });
                return Effect.result(
                  operation === 'read'
                    ? Effect.asVoid(service.read({ scope: 'workspace-alpha', limit: 10 }))
                    : Effect.asVoid(
                        service.deriveJsonl({
                          scope: 'workspace-alpha',
                          write: (bytes) =>
                            Effect.sync(() => {
                              chunks.push(bytes);
                            }),
                        }),
                      ),
                );
              },
            ),
          ),
        ),
      );

      expect(result._tag).toBe('Failure');
      if (result._tag === 'Failure') {
        expect(result.failure).toBeInstanceOf(AuditStateError);
      }
      expect(chunks).toEqual([]);
    },
  );

  it('verifies the committed M1 golden chain and derives the named JSONL fixture byte-for-byte', async () => {
    const databasePath = createDatabasePath();
    const chunks: Buffer[] = [];
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(seedCommittedGoldenAuditChain(resource), () => {
          const service = makeAuditService({ resource, persistence: makePersistence(resource) });
          return Effect.all({
            derived: service.deriveJsonl({
              scope: 'workspace-alpha',
              write: (bytes) =>
                Effect.sync(() => {
                  chunks.push(bytes);
                }),
            }),
            verification: service.verify(),
          });
        }),
      ),
    );

    expect(result.verification).toEqual({ ok: true, checkedRecords: 2 });
    expect(result.derived).toEqual({
      recordCount: 2,
      byteCount: fs.readFileSync(AUDIT_GOLDEN_FIXTURE_PATH).byteLength,
    });
    expect(Buffer.concat(chunks)).toEqual(fs.readFileSync(AUDIT_GOLDEN_FIXTURE_PATH));
  });

  it('derives every committed record in the selected scope beyond the read page bound', async () => {
    const databasePath = createDatabasePath();
    const recordCount = 201;
    const chunks: Buffer[] = [];
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(
          Effect.forEach(
            Array.from({ length: recordCount }, (_, index) => ({
              id: `audit-export-${index + 1}`,
              recordedAt: new Date(Date.parse('2026-09-14T02:00:00.000Z') + index).toISOString(),
              scope: 'workspace-export',
              eventType: 'export.fixture',
              actorId: null,
              evidence: { index },
            })),
            (record) => appendTransactional(resource, record),
            { concurrency: 1 },
          ),
          () =>
            makeAuditService({ resource, persistence: makePersistence(resource) }).deriveJsonl({
              scope: 'workspace-export',
              write: (bytes) =>
                Effect.sync(() => {
                  chunks.push(bytes);
                }),
            }),
        ),
      ),
    );

    expect(result.recordCount).toBe(recordCount);
    expect(chunks).toHaveLength(2);
    expect(Buffer.concat(chunks).toString('utf8').trimEnd().split('\n')).toHaveLength(recordCount);
  });

  it('pins a paged export to committed state before same-scope appends', async () => {
    const databasePath = createDatabasePath();
    const initialRecordCount = 201;
    const firstExportChunks: Buffer[] = [];
    const secondExportChunks: Buffer[] = [];
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(
          Effect.forEach(
            Array.from({ length: initialRecordCount }, (_, index) => ({
              id: `audit-concurrent-${index + 1}`,
              recordedAt: new Date(Date.parse('2026-09-14T03:00:00.000Z') + index).toISOString(),
              scope: 'workspace-concurrent',
              eventType: 'export.concurrent-fixture',
              actorId: null,
              evidence: { index },
            })),
            (record) => appendTransactional(resource, record),
            { concurrency: 1 },
          ),
          () => {
            const service = makeAuditService({
              resource,
              persistence: makePersistence(resource),
            });
            let page = 0;
            return Effect.flatMap(
              service.deriveJsonl({
                scope: 'workspace-concurrent',
                write: (bytes) =>
                  Effect.flatMap(
                    Effect.sync(() => {
                      firstExportChunks.push(bytes);
                      page += 1;
                    }),
                    () =>
                      page === 1
                        ? appendTransactional(resource, {
                            id: 'audit-concurrent-202',
                            recordedAt: '2026-09-14T03:00:01.000Z',
                            scope: 'workspace-concurrent',
                            eventType: 'export.concurrent-append',
                            actorId: null,
                            evidence: { index: initialRecordCount },
                          })
                        : Effect.void,
                  ),
              }),
              (firstExport) =>
                Effect.map(
                  service.deriveJsonl({
                    scope: 'workspace-concurrent',
                    write: (bytes) =>
                      Effect.sync(() => {
                        secondExportChunks.push(bytes);
                      }),
                  }),
                  (secondExport) => ({ firstExport, secondExport }),
                ),
            );
          },
        ),
      ),
    );
    const firstLines = Buffer.concat(firstExportChunks).toString('utf8').trimEnd().split('\n');
    const secondLines = Buffer.concat(secondExportChunks).toString('utf8').trimEnd().split('\n');

    expect(result.firstExport.recordCount).toBe(initialRecordCount);
    expect(firstLines).toHaveLength(initialRecordCount);
    expect(firstLines.map(exportedRecordId)).toEqual(
      Array.from({ length: initialRecordCount }, (_, index) => `audit-concurrent-${index + 1}`),
    );
    expect(result.secondExport.recordCount).toBe(initialRecordCount + 1);
    expect(secondLines).toHaveLength(initialRecordCount + 1);
    const lastSecondLine = secondLines.at(-1);
    assert(lastSecondLine !== undefined);
    expect(exportedRecordId(lastSecondLine)).toBe('audit-concurrent-202');
  });

  it('leaves the authoritative chain readable and appendable after export write failure', async () => {
    const databasePath = createDatabasePath();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.flatMap(appendTransactional(resource, records[0]), () => {
          const persistence = makePersistence(resource);
          const service = makeAuditService({ resource, persistence });
          return Effect.flatMap(
            Effect.result(
              service.deriveJsonl({
                scope: 'workspace-alpha',
                write: () => Effect.fail(new Error('injected export failure')),
              }),
            ),
            (exportResult) =>
              Effect.flatMap(service.read({ scope: 'workspace-alpha', limit: 10 }), (before) =>
                Effect.flatMap(appendTransactional(resource, records[1]), () =>
                  Effect.map(service.verify(), (verification) => ({
                    exportResult,
                    before,
                    verification,
                  })),
                ),
              ),
          );
        }),
      ),
    );

    expect(result.exportResult._tag).toBe('Failure');
    if (result.exportResult._tag === 'Failure') {
      expect(result.exportResult.failure).toBeInstanceOf(AuditExportError);
    }
    expect(result.before.records.map((record) => record.id)).toEqual(['audit-1']);
    expect(result.verification).toEqual({ ok: true, checkedRecords: 2 });
  });
});
