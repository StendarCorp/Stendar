import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AuditEvidenceManifest,
  AuditPersistence,
  AuditRecord,
  EvidenceSigningLineageRecord,
} from '@stendar/control/audit';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  createFilesystemAuditExportDirectory,
  makeAuditPersistence,
  makeAuditService,
  writeEvidenceSigningLineage,
} from '@stendar/control/audit/assembly';
import { ProtectedSecretAlreadyExists, ProtectedSecretMissing } from '@stendar/control/resources';
import type {
  ProductDatabaseResource,
  ProtectedSecretCustodyResource,
  TransactionContext,
} from '@stendar/control/resources';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../../apps/local-runtime/src/adapters/sqlite-product-database.ts';
import { createCli } from '../src/cli.js';
import { verifyEvidenceManifestOffline } from '../src/evidence-verify.js';
import { matching } from '../../../tests/matchers.js';

const context = {} as TransactionContext;
const directories: string[] = [];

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

const goldenRecords = (): readonly AuditRecord[] => {
  const fixturePath = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../control/tests/fixtures/audit-owner-v1.golden.jsonl',
  );
  return readFileSync(fixturePath, 'utf8')
    .trimEnd()
    .split('\n')
    .map((line): AuditRecord => {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null) {
        throw new Error('golden audit record is not an object');
      }
      const record = parsed as Record<string, unknown>;
      if (
        typeof record.id !== 'string' ||
        typeof record.ordinal !== 'number' ||
        (record.kind !== 'transactional' && record.kind !== 'informational') ||
        typeof record.recordedAt !== 'string' ||
        typeof record.scope !== 'string' ||
        typeof record.eventType !== 'string' ||
        typeof record.hash !== 'string' ||
        !(record.previousHash === null || typeof record.previousHash === 'string')
      ) {
        throw new Error('golden audit record is missing export fields');
      }
      return {
        eventType: record.eventType,
        evidence: record.evidence,
        hash: record.hash,
        id: record.id as AuditRecord['id'],
        kind: record.kind,
        ordinal: record.ordinal,
        previousHash: record.previousHash,
        recordedAt: record.recordedAt,
        scope: record.scope,
      };
    });
};

const enrollEvidenceSigningLineage = (input: {
  readonly custody: ProtectedSecretCustodyResource;
  readonly persistence: AuditPersistence;
  readonly resource: ProductDatabaseResource;
  readonly createdAt: string;
}) =>
  Effect.flatMap(
    input.custody.generate({ purpose: 'evidence-signing', rotation: 'forbid' }),
    (material) => {
      const record: EvidenceSigningLineageRecord = {
        keyId: material.fingerprint,
        purpose: 'evidence-signing',
        generation: 1,
        createdAt: input.createdAt,
        publicKeyPem: material.publicKeyPem,
      };
      return Effect.as(
        input.resource.write((context) =>
          Effect.sync(() => {
            writeEvidenceSigningLineage(context, { persistence: input.persistence, record });
          }),
        ),
        record,
      );
    },
  );

const createCustody = (): ProtectedSecretCustodyResource => {
  let signingKey: {
    readonly publicKeyPem: string;
    readonly privateKey: KeyObject;
    readonly fingerprint: string;
  } | null = null;
  const publicMaterial = () => {
    if (signingKey === null) {
      throw new ProtectedSecretMissing({ purpose: 'evidence-signing' });
    }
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
        if (purpose !== 'evidence-signing') {
          throw new ProtectedSecretMissing({ purpose });
        }
        return publicMaterial();
      }),
    generate: (input) =>
      Effect.sync(() => {
        if (input.purpose !== 'evidence-signing') {
          throw new Error('fixture custody only signs evidence');
        }
        if (signingKey !== null) {
          throw new ProtectedSecretAlreadyExists({ purpose: 'evidence-signing' });
        }
        const pair = generateKeyPairSync('ed25519');
        const publicKeyPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
        signingKey = {
          publicKeyPem,
          privateKey: pair.privateKey,
          fingerprint: createHash('sha256')
            .update(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }))
            .digest('hex'),
        };
        return publicMaterial();
      }),
    listPurposes: () => Effect.succeed(signingKey === null ? [] : ['evidence-signing']),
    sign: ({ purpose, payload }) =>
      Effect.sync(() => {
        if (purpose !== 'evidence-signing' || signingKey === null) {
          throw new ProtectedSecretMissing({ purpose: 'evidence-signing' });
        }
        return new Uint8Array(sign(null, Buffer.from(payload), signingKey.privateKey));
      }),
    verify: () => Effect.succeed(false),
  };
};

const createPersistence = (
  records: readonly AuditRecord[],
): AuditPersistence & {
  readonly manifests: AuditEvidenceManifest[];
} => {
  let lineage: EvidenceSigningLineageRecord | null = null;
  const manifests: AuditEvidenceManifest[] = [];
  return {
    append: () => {
      throw new Error('this fixture only reads and exports audit records');
    },
    countThrough: (ordinal) =>
      Effect.succeed(records.filter((record) => record.ordinal <= ordinal).length),
    exportHead: (scope) =>
      Effect.succeed(records.findLast((record) => record.scope === scope)?.ordinal ?? 0),
    manifests,
    read: () => Effect.succeed({ records: [], nextAfterOrdinal: null }),
    readChain: ({ afterOrdinal, limit }) =>
      Effect.succeed(records.filter((record) => record.ordinal > afterOrdinal).slice(0, limit)),
    readEvidenceManifests: (scope) =>
      Effect.succeed(manifests.filter((manifest) => manifest.scope === scope)),
    readEvidenceSigningLineage: () => Effect.succeed(lineage),
    readExportPage: ({ scope, afterOrdinal, throughOrdinal }) =>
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
    verify: () => Effect.succeed({ ok: true, checkedRecords: records.length }),
    writeEvidenceManifest: (_context, manifest) => {
      manifests.push(manifest);
    },
    writeEvidenceSigningLineage: (_context, record) => {
      lineage = record;
    },
  };
};

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

const exportGoldenChain = async (records: readonly AuditRecord[] = goldenRecords()) => {
  const stateDirectory = mkdtempSync(path.join(tmpdir(), 'stendar-audit-export-'));
  directories.push(stateDirectory);
  const persistence = createPersistence(records);
  const custody = createCustody();
  const service = makeAuditService({
    custody,
    exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
    persistence,
    resource,
  });
  const lineage = await Effect.runPromise(
    enrollEvidenceSigningLineage({
      custody,
      persistence,
      resource,
      createdAt: '2026-09-14T04:00:00.000Z',
    }),
  );
  const exported = await Effect.runPromise(
    service.exportSignedEvidence({
      caller: { kind: 'human' },
      createdAt: '2026-09-14T04:00:01.000Z',
      runtimeInstance: 'runtime-1',
      scope: 'workspace-alpha',
      stateLineage: 'state-1',
    }),
  );
  const exportPath = path.join(stateDirectory, 'audit-exports', exported.exportFileName);
  const manifestPath = path.join(stateDirectory, 'audit-exports', exported.manifestFileName);
  return {
    exportBytes: readFileSync(exportPath),
    exported,
    lineage,
    manifestPath,
    persistence,
  };
};

const exportStoredChain = async (input: {
  readonly scopes: readonly string[];
  readonly tamper?: string;
  readonly afterwards?: readonly string[];
}) => {
  const stateDirectory = mkdtempSync(path.join(tmpdir(), 'stendar-audit-stored-'));
  directories.push(stateDirectory);
  const databasePath = path.join(stateDirectory, 'product.sqlite');
  const exported = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        yield* initializeFreshSqliteProductDatabase({ busyTimeoutMs: 250, databasePath });
        const database = yield* openSqliteProductDatabase({ busyTimeoutMs: 250, databasePath });
        if (database.kind !== 'healthy') throw new Error('expected a healthy database');
        const execute = (sql: string) =>
          database.write((transaction) =>
            Effect.sync(() => database.writeTransaction(transaction).execute(sql)),
          );
        for (const definition of AUDIT_PERSISTENCE_DEFINITIONS) {
          yield* execute(definition.createStatement);
        }
        const persistence = makeAuditPersistence({
          access: {
            execute: (transaction, sql, parameters) =>
              database.writeTransaction(transaction).execute(sql, parameters),
            queryRows: (transaction, sql, parameters) =>
              database.readTransaction(transaction).queryRows(sql, parameters),
          },
          resource: database,
        });
        const append = (index: number, scope: string) =>
          database.write((transaction) =>
            Effect.sync(() =>
              appendAuditRecord(transaction, {
                persistence,
                record: {
                  actorId: 'human-1',
                  eventType: 'action.accepted',
                  evidence: { actionId: `action-${index + 1}` },
                  id: `audit-${index + 1}`,
                  recordedAt: new Date(
                    Date.parse('2026-09-14T01:00:00.000Z') + index,
                  ).toISOString(),
                  scope,
                },
              }),
            ),
          );
        for (const [index, scope] of input.scopes.entries()) yield* append(index, scope);
        if (input.tamper !== undefined) {
          yield* execute(input.tamper);
        }
        for (const [index, scope] of (input.afterwards ?? []).entries()) {
          yield* append(input.scopes.length + index, scope);
        }
        const custody = createCustody();
        const service = makeAuditService({
          custody,
          exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
          persistence,
          resource: database,
        });
        yield* enrollEvidenceSigningLineage({
          custody,
          persistence,
          resource: database,
          createdAt: '2026-09-14T04:00:00.000Z',
        });
        return yield* service.exportSignedEvidence({
          caller: { kind: 'human' },
          createdAt: '2026-09-14T04:00:01.000Z',
          runtimeInstance: 'runtime-1',
          scope: 'workspace-alpha',
          stateLineage: 'state-1',
        });
      }),
    ),
  );
  const exportDirectory = path.join(stateDirectory, 'audit-exports');
  return {
    exportPath: path.join(exportDirectory, exported.exportFileName),
    manifestPath: path.join(exportDirectory, exported.manifestFileName),
    publicKeyPath: path.join(exportDirectory, exported.publicKeyFileName),
  };
};

const runEvidenceVerify = async (files: Awaited<ReturnType<typeof exportStoredChain>>) => {
  const output = { error: vi.fn(), log: vi.fn(), warn: vi.fn() };
  const outcome = await createCli({ output })
    .parseAsync(
      [
        'evidence',
        'verify',
        files.manifestPath,
        '--public-key',
        files.publicKeyPath,
        '--export',
        files.exportPath,
      ],
      { from: 'user' },
    )
    .then(
      () => null,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
  return {
    failure: outcome,
    result: JSON.parse(String(output.log.mock.calls[0]?.[0])) as {
      readonly issues: unknown;
    },
  };
};

describe('stored audit chain, signed export, and the evidence verify command', () => {
  it('accepts a scope-filtered export whose records link to ordinals outside the file', async () => {
    const verified = await runEvidenceVerify(
      await exportStoredChain({ scopes: ['workspace-alpha', 'workspace-beta', 'workspace-alpha'] }),
    );

    expect(verified).toEqual({ failure: null, result: matching.objectContaining({ issues: [] }) });
  });

  it.each([
    [
      'evidence_json',
      'UPDATE stendar_audit_records SET evidence_json = \'{"actionId":"action-9"}\' WHERE ordinal = 2',
    ],
    [
      'previous_hash',
      `UPDATE stendar_audit_records SET previous_hash = '${'f'.repeat(64)}' WHERE ordinal = 2`,
    ],
  ])(
    'exports a chain whose stored %s changed and the evidence verify command fails naming that ordinal',
    async (_, tamper) => {
      const verified = await runEvidenceVerify(
        await exportStoredChain({ scopes: ['workspace-alpha', 'workspace-alpha'], tamper }),
      );

      expect(verified).toEqual({
        failure: 'Evidence manifest verification failed: record hash mismatch at ordinal 2',
        result: matching.objectContaining({ issues: ['record hash mismatch at ordinal 2'] }),
      });
    },
  );
});

describe('an export of an audit record that was repaired', () => {
  it.each([
    ['UPDATE stendar_audit_chain_state SET next_ordinal = 9', 3, 2, 0, 'as-named'],
    ['DELETE FROM stendar_audit_records WHERE ordinal = 2', 3, 1, 1, 'not-as-named'],
    ['DELETE FROM stendar_audit_chain_state', 3, 2, 'unknown', 'unknown'],
    [
      `UPDATE stendar_audit_chain_state SET head_hash = '${'f'.repeat(64)}'`,
      3,
      2,
      'unknown',
      'not-as-named',
    ],
  ])(
    'names the repair after %s, also when another workspace caused it',
    async (tamper, recordOrdinal, afterOrdinal, missingRecords, lastRecord) => {
      const verified = await runEvidenceVerify(
        await exportStoredChain({
          scopes: ['workspace-alpha', 'workspace-alpha'],
          tamper,
          afterwards: ['workspace-beta'],
        }),
      );

      expect(verified).toEqual({
        failure: null,
        result: {
          auditHead: matching.objectContaining({ ordinal: recordOrdinal }),
          issues: [],
          recoveries: [{ recordOrdinal, afterOrdinal, missingRecords, lastRecord }],
          valid: true,
        },
      });
    },
  );
});

describe('signed audit export and the CLI offline verifier', () => {
  it('exports the committed golden chain and verifies the untouched pair', async () => {
    const { exportBytes, exported, lineage, manifestPath, persistence } = await exportGoldenChain();
    const fixturePath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../control/tests/fixtures/audit-owner-v1.golden.jsonl',
    );

    expect(exportBytes).toEqual(readFileSync(fixturePath));
    expect(exported.manifest.lineage).toEqual({ generation: 1, keyId: lineage.keyId });
    expect(JSON.stringify(exported.manifest)).not.toContain(lineage.publicKeyPem);
    expect(JSON.stringify(exported.manifest)).not.toContain('PRIVATE KEY');
    expect(lineage.publicKeyPem).not.toContain('PRIVATE KEY');
    expect(
      verifyEvidenceManifestOffline({
        exportFileBytes: exportBytes,
        manifest: JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown,
        publicKeyPem: lineage.publicKeyPem,
      }),
    ).toEqual({
      auditHead: exported.manifest.auditHead,
      issues: [],
      recoveries: [],
      valid: true,
    });
    expect(persistence.manifests).toHaveLength(1);
  });

  it('reports an export digest mismatch after one byte of the export file changes', async () => {
    const { exportBytes, exported, lineage } = await exportGoldenChain();
    const tamperedExport = Buffer.from(exportBytes);
    tamperedExport[0] = tamperedExport[0] === 0x7b ? 0x5b : 0x7b;
    const result = verifyEvidenceManifestOffline({
      exportFileBytes: tamperedExport,
      manifest: exported.manifest,
      publicKeyPem: lineage.publicKeyPem,
    });

    expect(result.issues).toContain('export digest mismatch');
    expect(result.issues).not.toContain('signature failure');
  });

  it('names the ordinal whose stored evidence changed after the signer exported and signed it', async () => {
    const [first, second] = goldenRecords();
    if (first === undefined || second === undefined) throw new Error('expected two golden records');
    const { exportBytes, exported, lineage } = await exportGoldenChain([
      first,
      { ...second, evidence: { changed: true } },
    ]);

    expect(
      verifyEvidenceManifestOffline({
        exportFileBytes: exportBytes,
        manifest: exported.manifest,
        publicKeyPem: lineage.publicKeyPem,
      }),
    ).toEqual({
      auditHead: exported.manifest.auditHead,
      issues: ['record hash mismatch at ordinal 2'],
      recoveries: [],
      valid: false,
    });
  });

  it('names the ordinal whose validly rehashed record links to a predecessor other than the previous line', async () => {
    const [first, second] = goldenRecords();
    if (first === undefined || second === undefined) throw new Error('expected two golden records');
    const { exportBytes, exported, lineage } = await exportGoldenChain([
      first,
      {
        ...second,
        hash: 'cf8526052f46217c62c903a2442f5c126001df9f58f3a392ad7ac13d14f94b7a',
        previousHash: 'f'.repeat(64),
      },
    ]);

    expect(
      verifyEvidenceManifestOffline({
        exportFileBytes: exportBytes,
        manifest: exported.manifest,
        publicKeyPem: lineage.publicKeyPem,
      }).issues,
    ).toEqual(['broken link at ordinal 2']);
  });

  it('reports a signature failure after the manifest body changes', async () => {
    const { exportBytes, exported, lineage } = await exportGoldenChain();
    const result = verifyEvidenceManifestOffline({
      exportFileBytes: exportBytes,
      manifest: { ...exported.manifest, scope: 'workspace-beta' },
      publicKeyPem: lineage.publicKeyPem,
    });

    expect(result.issues).toContain('signature failure');
    expect(result.issues).not.toContain('export digest mismatch');
  });
});
