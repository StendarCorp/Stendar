import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  AuditEvidenceManifestSchema,
  AuditExportError,
  AuditInputError,
  AuditStateError,
  selectDisclosedAuditRecords,
} from '@stendar/control/audit';
import type { AuditPersistence, AuditRecord } from '@stendar/control/audit';
import { makeAuditPersistence, makeAuditService } from '@stendar/control/audit/assembly';
import {
  StoredRows,
  type ProductDatabaseResource,
  type TransactionContext,
} from '@stendar/control/resources';

const context = {} as TransactionContext;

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

const record = (ordinal: number): AuditRecord => ({
  eventType: 'audit.observed',
  evidence: { ordinal },
  hash: 'b'.repeat(64),
  id: `audit-${ordinal}` as AuditRecord['id'],
  kind: 'informational',
  ordinal,
  previousHash: ordinal === 1 ? null : 'a'.repeat(64),
  recordedAt: '2026-09-14T01:00:00.000Z',
  scope: 'workspace-alpha',
});

const persistenceWith = (
  records: readonly AuditRecord[],
  writePage?: (page: number) => void,
): AuditPersistence => ({
  append: () => {
    throw new Error('this fixture only reads and exports audit records');
  },
  countThrough: (ordinal) =>
    Effect.succeed(records.filter((candidate) => candidate.ordinal <= ordinal).length),
  exportHead: () => Effect.succeed(records.at(-1)?.ordinal ?? 0),
  read: () => Effect.succeed({ records: [], nextAfterOrdinal: null }),
  readChain: ({ afterOrdinal, limit }) =>
    Effect.succeed(records.filter((candidate) => candidate.ordinal > afterOrdinal).slice(0, limit)),
  readEvidenceManifests: () => Effect.succeed([]),
  readEvidenceSigningLineage: () => Effect.succeed(null),
  readExportPage: ({ afterOrdinal, throughOrdinal }) => {
    writePage?.(afterOrdinal);
    return Effect.succeed(
      records
        .filter(
          (candidate) => candidate.ordinal > afterOrdinal && candidate.ordinal <= throughOrdinal,
        )
        .slice(0, 200),
    );
  },
  verify: () => Effect.succeed({ ok: true, checkedRecords: records.length }),
  writeEvidenceManifest: () => undefined,
  writeEvidenceSigningLineage: () => undefined,
});

describe('audit service', () => {
  it('exports through bounded pages and reports the derived artifact size', async () => {
    const records = Array.from({ length: 201 }, (_, index) => record(index + 1));
    const requestedAfterOrdinals: number[] = [];
    const chunks: Buffer[] = [];
    const result = await Effect.runPromise(
      makeAuditService({
        persistence: persistenceWith(records, (afterOrdinal) => {
          requestedAfterOrdinals.push(afterOrdinal);
        }),
        resource,
      }).deriveJsonl({
        scope: 'workspace-alpha',
        write: (bytes) =>
          Effect.sync(() => {
            chunks.push(bytes);
          }),
      }),
    );

    expect(requestedAfterOrdinals).toEqual([0, 200, 201]);
    expect(chunks).toHaveLength(2);
    expect(result).toEqual({
      byteCount: Buffer.concat(chunks).byteLength,
      recordCount: 201,
    });
  });

  it('stops paging and returns a typed export error when the sink fails', async () => {
    const requestedAfterOrdinals: number[] = [];
    const result = await Effect.runPromise(
      Effect.result(
        makeAuditService({
          persistence: persistenceWith([record(1), record(2)], (afterOrdinal) => {
            requestedAfterOrdinals.push(afterOrdinal);
          }),
          resource,
        }).deriveJsonl({
          scope: 'workspace-alpha',
          write: () => Effect.fail(new Error('sink unavailable')),
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(AuditExportError);
    }
    expect(requestedAfterOrdinals).toEqual([0]);
  });

  it('rejects lossy evidence before invoking persistence writes', async () => {
    let writes = 0;
    const persistence = makeAuditPersistence({
      access: {
        execute: () => {
          writes += 1;
        },
        queryRows: (context) => new StoredRows(context, []),
      },
      resource,
    });
    const result = await Effect.runPromise(
      Effect.result(
        makeAuditService({ persistence, resource }).appendInformational({
          actorId: null,
          eventType: 'audit.observed',
          evidence: { amount: Number.NaN },
          id: 'audit-1',
          recordedAt: '2026-09-14T01:00:00.000Z',
          scope: 'workspace-alpha',
        }),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(AuditInputError);
    }
    expect(writes).toBe(0);
  });

  it('selects every record in the human workspace and only the non-human principal or its credentials', () => {
    const records = [
      {
        id: 'audit-1',
        actorId: 'agent-1',
        eventType: 'action.accepted',
        scope: 'workspace-alpha',
        subjectCredentialIds: ['credential-1'],
      },
      {
        id: 'audit-2',
        actorId: 'agent-2',
        eventType: 'action.accepted',
        scope: 'workspace-alpha',
        subjectCredentialIds: ['credential-2'],
      },
      {
        id: 'audit-3',
        actorId: 'agent-1',
        eventType: 'action.accepted',
        scope: 'workspace-beta',
        subjectCredentialIds: [],
      },
      {
        id: 'audit-4',
        actorId: null,
        eventType: 'action.accepted',
        scope: 'workspace-alpha',
        subjectCredentialIds: [],
      },
    ];

    expect(
      selectDisclosedAuditRecords(
        'human-workspace',
        { kind: 'human', workspaceId: 'workspace-alpha' },
        records,
      ).map((record) => record.actorId),
    ).toEqual(['agent-1', 'agent-2', null]);
    expect(
      selectDisclosedAuditRecords(
        'non-human-self',
        { credentialIds: ['credential-2'], kind: 'non-human', principalId: 'agent-1' },
        records,
      ).map((record) => [record.scope, record.actorId]),
    ).toEqual([
      ['workspace-alpha', 'agent-1'],
      ['workspace-alpha', 'agent-2'],
      ['workspace-beta', 'agent-1'],
    ]);
    expect(
      selectDisclosedAuditRecords(
        'human-workspace',
        { credentialIds: [], kind: 'non-human', principalId: 'agent-1' },
        records,
      ),
    ).toEqual([]);
    expect(
      selectDisclosedAuditRecords(
        'non-human-self',
        { kind: 'human', workspaceId: 'workspace-alpha' },
        records,
      ),
    ).toEqual([]);
  });

  it('rejects retired model-run and code-mode families in the evidence manifest schema', () => {
    const body = {
      auditHead: { hash: 'a'.repeat(64), ordinal: 1 },
      createdAt: '2026-09-14T01:00:00.000Z',
      exportFile: { byteCount: 2, sha256: 'b'.repeat(64) },
      lineage: { generation: 1, keyId: 'c'.repeat(64) },
      runtimeInstance: 'runtime-1',
      schemaVersion: 1,
      scope: 'workspace-alpha',
      signature: 'c2lnbmF0dXJl',
      sources: [{ family: 'audit-chain-export', sha256: 'b'.repeat(64), byteCount: 2 }],
      stateLineage: 'state-1',
    };

    expect(AuditEvidenceManifestSchema.safeParse(body).success).toBe(true);
    for (const family of ['model-run', 'code-mode', 'agent-run']) {
      expect(
        AuditEvidenceManifestSchema.safeParse({
          ...body,
          sources: [{ byteCount: 2, family, sha256: 'b'.repeat(64) }],
        }).success,
      ).toBe(false);
    }
    expect(
      AuditEvidenceManifestSchema.safeParse({
        ...body,
        lineage: { generation: 2, keyId: 'c'.repeat(64) },
      }).success,
    ).toBe(false);
  });

  it('keeps the parse cause when stored attribution JSON is malformed', async () => {
    const persistence = makeAuditPersistence({
      access: {
        execute: () => undefined,
        queryRows: (context) =>
          new StoredRows(context, [
            {
              actor_id: null,
              event_type: 'audit.observed',
              evidence_json: '{"marker":"ok"}',
              id: 'audit-1',
              kind: 'informational',
              ordinal: 1,
              previous_hash: null,
              record_hash: 'ab'.repeat(32),
              recorded_at: '2026-09-24T00:00:00.000Z',
              scope: 'workspace-alpha',
              subject_credential_ids_json: '{',
            },
          ]),
      },
      resource,
    });
    const result = await Effect.runPromise(
      Effect.result(persistence.readChain({ afterOrdinal: 0, limit: 1 })),
    );
    expect(result._tag).toBe('Failure');
    if (result._tag !== 'Failure') return;
    expect(result.failure).toBeInstanceOf(AuditStateError);
    if (!(result.failure instanceof AuditStateError)) return;
    expect(result.failure.cause).toBeInstanceOf(AuditInputError);
    if (!(result.failure.cause instanceof AuditInputError)) return;
    expect(result.failure.cause.field).toBe('attribution');
    expect(result.failure.cause.cause).toBeInstanceOf(SyntaxError);
  });
});
