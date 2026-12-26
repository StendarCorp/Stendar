import fs from 'node:fs';
import path from 'node:path';
import { Effect } from 'effect';
import { expect } from 'vitest';
import {
  AuditInputError,
  type AuditPersistence,
  type AuditRecord,
  type EvidenceSigningLineageRecord,
} from '@stendar/control/audit';
import {
  createFilesystemAuditExportDirectory,
  makeAuditPersistence,
  makeAuditService,
  writeEvidenceSigningLineage,
  type AuditPersistenceAccess,
} from '@stendar/control/audit/assembly';
import type {
  ProductDatabaseResource,
  ProtectedSecretCustodyResource,
} from '@stendar/control/resources';
import { createProtectedSecretCustodyResource } from '@stendar/control/resources/protected-secret-custody';
import type { SqliteTestDatabase } from './sqlite-test-database.js';

export const writeEnrolledEvidenceSigningLineage = (input: {
  readonly custody: ProtectedSecretCustodyResource;
  readonly persistence: AuditPersistence;
  readonly resource: ProductDatabaseResource;
  readonly createdAt: string;
}) =>
  Effect.flatMap(
    input.custody
      .generate({ purpose: 'evidence-signing', rotation: 'forbid' })
      .pipe(
        Effect.catchTag('ProtectedSecretAlreadyExists', () =>
          input.custody.exportPublicMaterial('evidence-signing'),
        ),
      ),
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

export const AUDIT_GOLDEN_FIXTURE_PATH = path.join(
  import.meta.dirname,
  '..',
  'fixtures',
  'audit-owner-v1.golden.jsonl',
);

export const seedCommittedGoldenAuditChain = (resource: SqliteTestDatabase) =>
  resource.write((context) =>
    Effect.sync(() => {
      const access = resource.writeTransaction(context);
      const lines = fs
        .readFileSync(AUDIT_GOLDEN_FIXTURE_PATH, 'utf8')
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line) as Readonly<Record<string, unknown>>);
      for (const line of lines) {
        access.execute(
          'INSERT INTO stendar_audit_records (id, ordinal, kind, recorded_at, scope, event_type, evidence_json, previous_hash, record_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [
            line.id,
            line.ordinal,
            line.kind,
            line.recordedAt,
            line.scope,
            line.eventType,
            JSON.stringify(line.evidence),
            line.previousHash,
            line.hash,
          ],
        );
      }
      access.execute(
        'INSERT INTO stendar_audit_chain_state (singleton, next_ordinal, head_hash) VALUES (1, ?, ?)',
        [lines.length + 1, lines.at(-1)?.hash],
      );
    }),
  );

export const exportSignedAudit = async (input: {
  readonly resource: SqliteTestDatabase;
  readonly access: AuditPersistenceAccess;
  readonly stateDirectory: string;
  readonly scope: string;
}) => {
  const secrets = new Map<string, string>();
  const custody = createProtectedSecretCustodyResource({
    get: (secretRef) => Effect.succeed(secrets.get(secretRef) ?? null),
    set: (secretRef, value) =>
      Effect.sync(() => {
        secrets.set(secretRef, value);
      }),
    remove: (secretRef) => Effect.sync(() => secrets.delete(secretRef)),
  });
  const persistence = makeAuditPersistence({ access: input.access, resource: input.resource });
  const audit = makeAuditService({
    custody,
    exportDirectory: createFilesystemAuditExportDirectory(input.stateDirectory),
    persistence,
    resource: input.resource,
  });
  const exported = await Effect.runPromise(
    Effect.flatMap(
      writeEnrolledEvidenceSigningLineage({
        custody,
        persistence,
        resource: input.resource,
        createdAt: '2026-09-14T04:00:00.000Z',
      }),
      () =>
        audit.exportSignedEvidence({
          caller: { kind: 'human' },
          createdAt: '2026-09-14T04:00:01.000Z',
          runtimeInstance: 'runtime-1',
          scope: input.scope,
          stateLineage: 'state-1',
        }),
    ),
  );
  return {
    ...exported,
    lines: fs
      .readFileSync(
        path.join(input.stateDirectory, 'audit-exports', exported.exportFileName),
        'utf8',
      )
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as Readonly<Record<string, unknown>>),
  };
};

export const exportSignedAuditLines = async (
  input: Parameters<typeof exportSignedAudit>[0],
): Promise<readonly Readonly<Record<string, unknown>>[]> => (await exportSignedAudit(input)).lines;

export interface HumanWorkspaceAuditView {
  readonly disclosed: readonly AuditRecord[];
  readonly exported: readonly Readonly<Record<string, unknown>>[];
  readonly chain: readonly AuditRecord[];
}

export const readHumanWorkspaceAuditView = async (input: {
  readonly resource: SqliteTestDatabase;
  readonly access: AuditPersistenceAccess;
  readonly stateDirectory: string;
  readonly workspaceId: string;
}): Promise<HumanWorkspaceAuditView> => {
  const persistence = makeAuditPersistence({ access: input.access, resource: input.resource });
  const audit = makeAuditService({ persistence, resource: input.resource });
  const disclosed: AuditRecord[] = [];
  let afterOrdinal = 0;
  for (;;) {
    const page = await Effect.runPromise(
      audit.readDisclosed({
        profile: 'human-workspace',
        principal: { kind: 'human', workspaceId: input.workspaceId },
        afterOrdinal,
        limit: 50,
      }),
    );
    disclosed.push(...page.records);
    if (page.nextAfterOrdinal === null) break;
    afterOrdinal = page.nextAfterOrdinal;
  }
  const { lines: exported } = await exportSignedAudit({
    ...input,
    scope: input.workspaceId,
  }).catch((cause: unknown) => {
    if (cause instanceof AuditInputError && cause.field === 'export') return { lines: [] };
    throw cause;
  });
  const chain: AuditRecord[] = [];
  for (;;) {
    const page = await Effect.runPromise(
      persistence.readChain({ afterOrdinal: chain.at(-1)?.ordinal ?? 0, limit: 50 }),
    );
    chain.push(...page);
    if (page.length < 50) break;
  }
  return { disclosed, exported, chain };
};

const evidenceRecord = (record: {
  readonly evidence?: unknown;
}): Readonly<Record<string, unknown>> =>
  record.evidence !== null && typeof record.evidence === 'object'
    ? Object.fromEntries(Object.entries(record.evidence))
    : {};

export const expectOneWorkspaceCopyOfAuthorityRecord = (
  view: HumanWorkspaceAuditView,
  expected: {
    readonly workspaceId: string;
    readonly eventType: string;
    readonly evidence: Readonly<Record<string, unknown>>;
    readonly authorityEvidenceKeys: readonly string[];
  },
): void => {
  const selects = (record: { readonly eventType?: unknown; readonly evidence?: unknown }) =>
    record.eventType === expected.eventType &&
    Object.entries(expected.evidence).every(
      ([key, value]) => evidenceRecord(record)[key] === value,
    );
  const read = view.disclosed.filter(selects);
  expect(read, expected.eventType).toHaveLength(1);
  const [copy] = read;
  if (copy === undefined) return;
  expect(copy.scope).toBe(expected.workspaceId);
  expect(view.exported.filter(selects).map((line) => line.id)).toEqual([copy.id]);
  const { authorityRecordId, ...copiedEvidence } = evidenceRecord(copy);
  const authority = view.chain.find((record) => record.id === authorityRecordId);
  expect(authority, `${expected.eventType} authority record`).toMatchObject({
    scope: 'authority',
    eventType: expected.eventType,
    actorId: copy.actorId,
    subjectCredentialIds: copy.subjectCredentialIds,
  });
  expect(Object.keys(evidenceRecord(authority ?? {})).sort()).toEqual(
    [...expected.authorityEvidenceKeys].sort(),
  );
  expect(authority?.evidence).toEqual(copiedEvidence);
};
