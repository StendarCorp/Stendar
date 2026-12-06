import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import { defineCoordinatedTransition } from '@stendar/control/coordination';
import { makeCoordinator } from '@stendar/control/coordination/assembly';
import {
  StorageTransactionError,
  type ProtectedSecretCustodyResource,
} from '@stendar/control/resources';
import {
  AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX,
  AuditExportError,
  AuditExportForbidden,
  AuditStateError,
} from '@stendar/control/audit';
import type {
  AuditExportDirectory,
  AuditPersistence,
  AuditRecordInput,
  EvidenceSigningLineageRecord,
} from '@stendar/control/audit';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  createFilesystemAuditExportDirectory,
  makeAuditPersistence,
  makeAuditService,
  writeEvidenceSigningLineage,
} from '@stendar/control/audit/assembly';
import { createProtectedSecretCustodyResource } from '@stendar/control/resources/protected-secret-custody';
import type { ProtectedSecretValueStore } from '@stendar/control/resources/protected-secret-custody';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
} from '../../src/adapters/sqlite-product-database.js';
import type { SqliteProductDatabaseResource } from '../../src/adapters/sqlite-product-database.js';
import {
  AUDIT_GOLDEN_FIXTURE_PATH,
  seedCommittedGoldenAuditChain,
  writeEnrolledEvidenceSigningLineage,
} from '../fixtures/redesign/audit-chain.js';
import {
  COORDINATOR_FIXTURE_PERSISTENCE_DEFINITIONS,
  writeCoordinatorFixtureFirst,
} from '../fixtures/redesign/coordinator-participant.js';

const tempDirectories: string[] = [];

const createStateDirectory = (): string => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-audit-evidence-'));
  tempDirectories.push(directory);
  return directory;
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
          : initializeFreshSqliteProductDatabase({ busyTimeoutMs: 250, databasePath }),
        () =>
          Effect.flatMap(
            openSqliteProductDatabase({ busyTimeoutMs: 250, databasePath }),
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
    access: {
      execute: (context, sql, parameters) =>
        resource.writeTransaction(context).execute(sql, parameters),
      queryRows: (context, sql, parameters) =>
        resource.readTransaction(context).queryRows(sql, parameters),
    },
    resource,
  });

const rootCause = (error: unknown): unknown =>
  error instanceof Error && error.cause !== undefined ? rootCause(error.cause) : error;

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
    actorId: null,
    eventType: 'action.accepted',
    evidence: { actionId: 'action-1', amount: 25 },
    id: 'audit-1',
    recordedAt: '2026-09-14T01:00:00.000Z',
    scope: 'workspace-alpha',
  },
  {
    actorId: null,
    eventType: 'action.completed',
    evidence: { actionId: 'action-1', receipt: 'receipt-1' },
    id: 'audit-2',
    recordedAt: '2026-09-14T01:00:01.000Z',
    scope: 'workspace-alpha',
  },
  {
    actorId: null,
    eventType: 'connector.observed',
    evidence: { connectorId: 'connector-1' },
    id: 'audit-3',
    recordedAt: '2026-09-14T01:00:02.000Z',
    scope: 'workspace-beta',
  },
] as const satisfies readonly AuditRecordInput[];

const createStore = (): ProtectedSecretValueStore & { readonly values: Map<string, string> } => {
  const values = new Map<string, string>();
  return {
    get: (secretRef) => Effect.succeed(values.get(secretRef) ?? null),
    set: (secretRef, value) =>
      Effect.sync(() => {
        values.set(secretRef, value);
      }),
    remove: (secretRef) => Effect.sync(() => values.delete(secretRef)),
    values,
  };
};

const compareKeyByCodeUnit = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const independentCanonicalValue = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map((entry) => independentCanonicalValue(entry));
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entryValue]) => entryValue !== undefined)
        .sort(([left], [right]) => compareKeyByCodeUnit(left, right))
        .map(([key, entryValue]) => [key, independentCanonicalValue(entryValue)]),
    );
  }
  return value;
};

const independentCanonicalJson = (value: unknown): string =>
  JSON.stringify(independentCanonicalValue(value));

const signatureMatches = (body: unknown, signature: string, publicKeyPem: string): boolean =>
  verify(
    null,
    Buffer.concat([
      Buffer.from(`${AUDIT_EVIDENCE_MANIFEST_DOMAIN_PREFIX}\n`, 'utf8'),
      Buffer.from(independentCanonicalJson(body), 'utf8'),
    ]),
    createPublicKey(publicKeyPem),
    Buffer.from(signature, 'base64'),
  );

const lineageMaterial = (): EvidenceSigningLineageRecord => {
  const { publicKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  return {
    createdAt: '2026-09-14T04:00:00.000Z',
    generation: 1,
    keyId: createHash('sha256')
      .update(createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' }))
      .digest('hex'),
    publicKeyPem,
    purpose: 'evidence-signing',
  };
};

const auditWithLineage = (dependencies: {
  readonly custody: ProtectedSecretCustodyResource;
  readonly exportDirectory: AuditExportDirectory;
  readonly persistence: AuditPersistence;
  readonly resource: SqliteProductDatabaseResource;
}) => ({
  service: makeAuditService(dependencies),
  enrollLineage: (createdAt: string) =>
    writeEnrolledEvidenceSigningLineage({ ...dependencies, createdAt }),
});

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    fs.rmSync(directory, { force: true, recursive: true });
  }
});

describe('evidence-signing lineage and signed audit export', () => {
  it('rolls back the enrollment lineage write when the enrollment participant fails', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const record = lineageMaterial();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const transition = defineCoordinatedTransition({
          id: 'enrollment.evidence-signing-lineage',
          operations: [writeEvidenceSigningLineage, writeCoordinatorFixtureFirst] as const,
        });
        const injectParticipantFault = resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute(
                "CREATE TRIGGER enrollment_participant_fault AFTER INSERT ON stendar_coordinator_fixture_first_records BEGIN SELECT RAISE(ABORT, 'injected participant fault'); END",
              );
          }),
        );
        return Effect.flatMap(injectParticipantFault, () =>
          Effect.flatMap(
            Effect.result(
              makeCoordinator(resource).execute(transition, [
                { persistence, record },
                { id: 'enrollment-1', resource, value: 'human' },
              ]),
            ),
            (enrollment) =>
              Effect.map(persistence.readEvidenceSigningLineage(), (lineage) => ({
                enrollment,
                lineage,
              })),
          ),
        );
      }),
    );

    expect(result.enrollment._tag).toBe('Failure');
    if (result.enrollment._tag === 'Failure') {
      expect(result.enrollment.failure).toBeInstanceOf(StorageTransactionError);
      expect(rootCause(result.enrollment.failure)).toMatchObject({
        code: 'SQLITE_CONSTRAINT_TRIGGER',
        message: 'injected participant fault',
      });
    }
    expect(result.lineage).toBeNull();
  });

  it('exports the scoped golden chain with owner-only files and a manifest signed by the lineage key', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const store = createStore();
    const exported = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const { service, enrollLineage } = auditWithLineage({
          custody: createProtectedSecretCustodyResource(store),
          exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
          persistence,
          resource,
        });
        return Effect.gen(function* exported() {
          yield* enrollLineage('2026-09-14T04:00:00.000Z');
          yield* seedCommittedGoldenAuditChain(resource);
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[2], 'transactional')),
          );
          return yield* service.exportSignedEvidence({
            caller: { kind: 'human' },
            createdAt: '2026-09-14T04:00:01.000Z',
            runtimeInstance: 'runtime-1',
            scope: 'workspace-alpha',
            stateLineage: 'state-1',
          });
        });
      }),
    );
    const exportDirectory = path.join(stateDirectory, 'audit-exports');
    const exportBytes = fs.readFileSync(path.join(exportDirectory, exported.exportFileName));
    const { signature, ...body } = exported.manifest;

    expect(exportBytes).toEqual(fs.readFileSync(AUDIT_GOLDEN_FIXTURE_PATH));
    expect(exported.manifest.auditHead.ordinal).toBe(2);
    expect(signatureMatches(body, signature, exported.publicKeyPem)).toBe(true);
    expect(JSON.stringify(exported.manifest)).not.toContain('PRIVATE KEY');
    expect(JSON.stringify(exported.manifest)).not.toContain(exported.publicKeyPem);
    expect(fs.lstatSync(exportDirectory).isSymbolicLink()).toBe(false);
    if (process.platform !== 'win32') {
      expect((fs.statSync(exportDirectory).mode & 0o777) === 0o700).toBe(true);
    }
    for (const name of fs.readdirSync(exportDirectory)) {
      const metadata = fs.lstatSync(path.join(exportDirectory, name));
      expect(name.endsWith('.partial')).toBe(false);
      expect(metadata.isSymbolicLink()).toBe(false);
      if (process.platform !== 'win32') {
        expect((metadata.mode & 0o777) === 0o600).toBe(true);
        expect(metadata.uid).toBe(process.getuid?.());
      }
    }
  });

  it('refuses to read a stored manifest whose text was re-spelled without changing its value', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const { service, enrollLineage } = auditWithLineage({
          custody: createProtectedSecretCustodyResource(createStore()),
          exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
          persistence,
          resource,
        });
        return Effect.gen(function* result() {
          yield* enrollLineage('2026-09-14T04:00:00.000Z');
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[0], 'transactional')),
          );
          yield* service.exportSignedEvidence({
            caller: { kind: 'human' },
            createdAt: '2026-09-14T04:00:01.000Z',
            runtimeInstance: 'runtime-1',
            scope: 'workspace-alpha',
            stateLineage: 'state-1',
          });
          const before = yield* persistence.readEvidenceManifests('workspace-alpha');
          yield* resource.write((context) =>
            Effect.sync(() =>
              resource
                .writeTransaction(context)
                .execute(
                  "UPDATE stendar_audit_evidence_manifests SET manifest_json = manifest_json || ' '",
                ),
            ),
          );
          const after = yield* Effect.result(persistence.readEvidenceManifests('workspace-alpha'));
          return { after, before };
        });
      }),
    );

    expect(result.before).toHaveLength(1);
    expect(result.after._tag).toBe('Failure');
    if (result.after._tag === 'Failure') {
      expect(result.after.failure).toBeInstanceOf(AuditStateError);
    }
  });

  it('refuses a non-human export before creating an export directory', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () =>
        Effect.result(
          makeAuditService({
            custody: createProtectedSecretCustodyResource(createStore()),
            exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
            persistence: makePersistence(resource),
            resource,
          }).exportSignedEvidence({
            caller: { kind: 'non-human' },
            createdAt: '2026-09-14T04:00:01.000Z',
            runtimeInstance: 'runtime-1',
            scope: 'workspace-alpha',
            stateLineage: 'state-1',
          }),
        ),
      ),
    );

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(AuditExportForbidden);
    }
    expect(fs.existsSync(path.join(stateDirectory, 'audit-exports'))).toBe(false);
  });

  it('fails export and writes no manifest when custody signs with a key other than the stored lineage', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const store = createStore();
    const rogue = generateKeyPairSync('ed25519');
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const custody = createProtectedSecretCustodyResource(store);
        const { service, enrollLineage } = auditWithLineage({
          custody: {
            ...custody,
            sign: (input) =>
              input.purpose === 'evidence-signing'
                ? Effect.succeed(new Uint8Array(sign(null, input.payload, rogue.privateKey)))
                : custody.sign(input),
          },
          exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
          persistence,
          resource,
        });
        return Effect.gen(function* result() {
          yield* enrollLineage('2026-09-14T04:00:00.000Z');
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[0], 'transactional')),
          );
          const exportResult = yield* Effect.result(
            service.exportSignedEvidence({
              caller: { kind: 'human' },
              createdAt: '2026-09-14T04:00:01.000Z',
              runtimeInstance: 'runtime-1',
              scope: 'workspace-alpha',
              stateLineage: 'state-1',
            }),
          );
          const manifests = yield* persistence.readEvidenceManifests('workspace-alpha');
          const verification = yield* service.verify();
          return { exportResult, manifests, verification };
        });
      }),
    );
    const exportDirectory = path.join(stateDirectory, 'audit-exports');
    const names = fs.existsSync(exportDirectory) ? fs.readdirSync(exportDirectory) : [];

    expect(result.exportResult._tag).toBe('Failure');
    if (result.exportResult._tag === 'Failure') {
      expect(result.exportResult.failure).toBeInstanceOf(AuditExportError);
    }
    expect(result.manifests).toEqual([]);
    expect(result.verification).toEqual({ checkedRecords: 1, ok: true });
    expect(
      names.filter((name) => name.endsWith('.manifest.json') || name.endsWith('.jsonl')),
    ).toEqual([]);
  });

  it('leaves the chain readable and appendable and writes no manifest when manifest publication fails', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const store = createStore();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const directory = createFilesystemAuditExportDirectory(stateDirectory);
        const failingDirectory: AuditExportDirectory = {
          ...directory,
          writeBytes: (name, bytes) =>
            name.endsWith('.manifest.json')
              ? Effect.fail(
                  new AuditExportError({ cause: new Error('injected manifest write failure') }),
                )
              : directory.writeBytes(name, bytes),
        };
        const { service, enrollLineage } = auditWithLineage({
          custody: createProtectedSecretCustodyResource(store),
          exportDirectory: failingDirectory,
          persistence,
          resource,
        });
        return Effect.gen(function* result() {
          yield* enrollLineage('2026-09-14T04:00:00.000Z');
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[0], 'transactional')),
          );
          const exportResult = yield* Effect.result(
            service.exportSignedEvidence({
              caller: { kind: 'human' },
              createdAt: '2026-09-14T04:00:01.000Z',
              runtimeInstance: 'runtime-1',
              scope: 'workspace-alpha',
              stateLineage: 'state-1',
            }),
          );
          const before = yield* service.read({ limit: 10, scope: 'workspace-alpha' });
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[1], 'transactional')),
          );
          const verification = yield* service.verify();
          const manifests = yield* persistence.readEvidenceManifests('workspace-alpha');
          return { before, exportResult, manifests, verification };
        });
      }),
    );
    const names = fs.readdirSync(path.join(stateDirectory, 'audit-exports'));

    expect(result.exportResult._tag).toBe('Failure');
    if (result.exportResult._tag === 'Failure') {
      expect(result.exportResult.failure).toBeInstanceOf(AuditExportError);
    }
    expect(result.manifests).toEqual([]);
    expect(
      names.filter((name) => name.endsWith('.manifest.json') || name.endsWith('.partial')),
    ).toEqual([]);
    expect(result.before.records.map((record) => record.id)).toEqual(['audit-1']);
    expect(result.verification).toEqual({ checkedRecords: 2, ok: true });
  });

  it('removes export and manifest files when public-key publication fails', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const store = createStore();
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const directory = createFilesystemAuditExportDirectory(stateDirectory);
        const failingDirectory: AuditExportDirectory = {
          ...directory,
          writeBytes: (name, bytes) =>
            name.endsWith('.public-key.pem')
              ? Effect.fail(
                  new AuditExportError({ cause: new Error('injected public-key write failure') }),
                )
              : directory.writeBytes(name, bytes),
        };
        const { service, enrollLineage } = auditWithLineage({
          custody: createProtectedSecretCustodyResource(store),
          exportDirectory: failingDirectory,
          persistence,
          resource,
        });
        return Effect.gen(function* result() {
          yield* enrollLineage('2026-09-14T04:10:00.000Z');
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[0], 'transactional')),
          );
          const exportResult = yield* Effect.result(
            service.exportSignedEvidence({
              caller: { kind: 'human' },
              createdAt: '2026-09-14T04:10:01.000Z',
              runtimeInstance: 'runtime-1',
              scope: 'workspace-alpha',
              stateLineage: 'state-1',
            }),
          );
          const manifests = yield* persistence.readEvidenceManifests('workspace-alpha');
          return { exportResult, manifests };
        });
      }),
    );
    const names = fs.readdirSync(path.join(stateDirectory, 'audit-exports'));
    expect(result.exportResult._tag).toBe('Failure');
    expect(result.manifests).toEqual([]);
    expect(
      names.filter(
        (name) =>
          name.endsWith('.jsonl') ||
          name.endsWith('.manifest.json') ||
          name.endsWith('.public-key.pem') ||
          name.endsWith('.partial'),
      ),
    ).toEqual([]);
  });

  it('removes a partial export left by an abrupt stop before publishing the next manifest', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const { service, enrollLineage } = auditWithLineage({
          custody: createProtectedSecretCustodyResource(createStore()),
          exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
          persistence,
          resource,
        });
        return Effect.gen(function* () {
          yield* enrollLineage('2026-09-14T04:00:00.000Z');
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[0], 'transactional')),
          );
          yield* service.exportSignedEvidence({
            caller: { kind: 'human' },
            createdAt: '2026-09-14T04:00:01.000Z',
            runtimeInstance: 'runtime-1',
            scope: 'workspace-alpha',
            stateLineage: 'state-1',
          });
          fs.writeFileSync(
            path.join(stateDirectory, 'audit-exports', 'abandoned.jsonl.partial'),
            'partial',
            { mode: 0o600 },
          );
          return yield* service.exportSignedEvidence({
            caller: { kind: 'human' },
            createdAt: '2026-09-14T04:00:02.000Z',
            runtimeInstance: 'runtime-1',
            scope: 'workspace-alpha',
            stateLineage: 'state-1',
          });
        });
      }),
    );

    expect(
      fs
        .readdirSync(path.join(stateDirectory, 'audit-exports'))
        .some((name) => name.endsWith('.partial')),
    ).toBe(false);
  });

  it('publishes two concurrent exports without mixing their manifest bytes', async () => {
    const stateDirectory = createStateDirectory();
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const exported = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const { service, enrollLineage } = auditWithLineage({
          custody: createProtectedSecretCustodyResource(createStore()),
          exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
          persistence,
          resource,
        });
        return Effect.gen(function* exported() {
          yield* enrollLineage('2026-09-14T04:00:00.000Z');
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[0], 'transactional')),
          );
          return yield* Effect.all(
            [
              service.exportSignedEvidence({
                caller: { kind: 'human' },
                createdAt: '2026-09-14T04:00:01.000Z',
                runtimeInstance: 'runtime-1',
                scope: 'workspace-alpha',
                stateLineage: 'state-1',
              }),
              service.exportSignedEvidence({
                caller: { kind: 'human' },
                createdAt: '2026-09-14T04:00:02.000Z',
                runtimeInstance: 'runtime-1',
                scope: 'workspace-alpha',
                stateLineage: 'state-1',
              }),
            ],
            { concurrency: 2 },
          );
        });
      }),
    );
    const exportDirectory = path.join(stateDirectory, 'audit-exports');

    expect(new Set(exported.map((entry) => entry.manifestFileName)).size).toBe(2);
    for (const entry of exported) {
      const manifestBytes = fs.readFileSync(path.join(exportDirectory, entry.manifestFileName));
      const exportBytes = fs.readFileSync(path.join(exportDirectory, entry.exportFileName));
      expect(JSON.parse(manifestBytes.toString('utf8'))).toEqual(entry.manifest);
      expect(createHash('sha256').update(exportBytes).digest('hex')).toBe(
        entry.manifest.exportFile.sha256,
      );
    }
    expect(fs.readdirSync(exportDirectory).some((name) => name.endsWith('.partial'))).toBe(false);
  });

  it('does not follow a symbolic-link export directory', async () => {
    const stateDirectory = createStateDirectory();
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-audit-outside-'));
    tempDirectories.push(outside);
    fs.symlinkSync(outside, path.join(stateDirectory, 'audit-exports'));
    const databasePath = path.join(stateDirectory, 'product.sqlite');
    const result = await withResource(databasePath, (resource) =>
      Effect.flatMap(prepareFixture(resource), () => {
        const persistence = makePersistence(resource);
        const { service, enrollLineage } = auditWithLineage({
          custody: createProtectedSecretCustodyResource(createStore()),
          exportDirectory: createFilesystemAuditExportDirectory(stateDirectory),
          persistence,
          resource,
        });
        return Effect.gen(function* result() {
          yield* enrollLineage('2026-09-14T04:00:00.000Z');
          yield* resource.write((context) =>
            Effect.sync(() => persistence.append(context, records[0], 'transactional')),
          );
          return yield* Effect.result(
            service.exportSignedEvidence({
              caller: { kind: 'human' },
              createdAt: '2026-09-14T04:00:01.000Z',
              runtimeInstance: 'runtime-1',
              scope: 'workspace-alpha',
              stateLineage: 'state-1',
            }),
          );
        });
      }),
    );

    expect(result._tag).toBe('Failure');
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});
