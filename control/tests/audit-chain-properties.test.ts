import { createHash, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { Effect } from 'effect';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  AuditExportError,
  AuditInputError,
  type AuditExportDirectory,
  type AuditRecordInput,
  type AuditRecordKind,
} from '@stendar/control/audit';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  makeAuditPersistence,
  makeAuditService,
  writeEvidenceSigningLineage,
} from '@stendar/control/audit/assembly';
import { canonicalJsonBytes } from '@stendar/control/contracts';
import {
  ProtectedSecretMissing,
  StoredRows,
  type ProductDatabaseResource,
  type ProtectedSecretCustodyResource,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  jsonKey,
  jsonObjectWith,
  jsonValueWith,
  referenceCanonicalJson,
  type Json,
} from './support/json-values.js';
import { assertProperty } from '../../sdk/core/tests/support/property-runs.js';
import { matching } from '../../tests/matchers.js';

const SIGNED_MANIFEST_DOMAIN_LINE = 'stendar:signed-artifact:v1:audit-evidence-manifest:v1\n';
const ATTRIBUTION_KEY = 'stendarAttribution';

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

type SqlValue = null | number | bigint | string | Uint8Array;

const openChainStore = () => {
  const database = new DatabaseSync(':memory:');
  for (const definition of AUDIT_PERSISTENCE_DEFINITIONS) {
    database.exec(definition.createStatement);
  }
  const persistence = makeAuditPersistence({
    access: {
      execute: (_context, sql, parameters = []) => {
        database.prepare(sql).run(...(parameters as SqlValue[]));
      },
      queryRows: (transaction, sql, parameters = []) =>
        new StoredRows(transaction, database.prepare(sql).all(...(parameters as SqlValue[]))),
    },
    resource,
  });
  return { database, persistence };
};

const identifier = fc.oneof(
  fc.string({ minLength: 1, maxLength: 16 }),
  fc.string({ minLength: 1, maxLength: 8, unit: 'grapheme' }),
  fc.constantFrom('a', 'audit-1', 'workspace_01', '\u00e9', 'e\u0301', '\ud83d\ude00'),
);

const loneSurrogate = fc.constantFrom('\ud800', '\udbff', '\udc00', '\udfff');

const illFormedIdentifier = fc
  .tuple(fc.oneof(fc.constant(''), identifier), loneSurrogate, fc.string({ maxLength: 4 }))
  .map((parts) => parts.join(''));

const anyIdentifier = fc.oneof(
  { arbitrary: identifier, weight: 8 },
  { arbitrary: illFormedIdentifier, weight: 1 },
);

const timestamp = fc
  .date({
    min: new Date('2000-01-01T00:00:00.000Z'),
    max: new Date('2100-01-01T00:00:00.000Z'),
  })
  .filter((date) => Number.isFinite(date.getTime()))
  .map((date) => date.toISOString());

const evidenceWith = (key: fc.Arbitrary<string>) =>
  jsonObjectWith(
    key.filter((candidate) => candidate !== ATTRIBUTION_KEY),
    jsonValueWith(key),
    4,
  );

const recordWith = (
  evidence: fc.Arbitrary<{ readonly [key: string]: Json }>,
  scope?: fc.Arbitrary<string>,
  text = identifier,
) =>
  fc.record({
    actorId: fc.option(text, { nil: null }),
    eventType: text,
    evidence,
    id: text,
    kind: fc.constantFrom<AuditRecordKind>('transactional', 'informational'),
    recordedAt: timestamp,
    scope: scope ?? text,
    subjectCredentialIds: fc.array(text, { maxLength: 3 }),
  });

type GeneratedRecord = AuditRecordInput & { readonly kind: AuditRecordKind };

const chainOf = (record: fc.Arbitrary<GeneratedRecord>) =>
  fc.uniqueArray(record, {
    minLength: 1,
    maxLength: 6,
    selector: (candidate) => candidate.id,
  });

const chain = chainOf(recordWith(evidenceWith(jsonKey)));

const appendChain = (records: readonly GeneratedRecord[]) => {
  const store = openChainStore();
  for (const { kind, ...input } of records) {
    store.persistence.append(context, input, kind);
  }
  return store;
};

const verifyChain = (store: ReturnType<typeof openChainStore>) =>
  Effect.runSync(store.persistence.verify());

type StoredRow = Readonly<Record<string, SqlValue>>;

const storedRow = (database: DatabaseSync, ordinal: number): StoredRow =>
  database
    .prepare('SELECT * FROM stendar_audit_records WHERE ordinal = ?')
    .get(ordinal) as StoredRow;

const textColumns = [
  'id',
  'recorded_at',
  'scope',
  'event_type',
  'evidence_json',
  'previous_hash',
  'record_hash',
  'actor_id',
  'subject_credential_ids_json',
] as const;

const jsonColumns = ['evidence_json', 'subject_credential_ids_json'] as const;

const reversedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(reversedKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value)
      .reverse()
      .map(([key, entry]) => [key, reversedKeys(entry)]),
  );
};

const sameValueRespellings = {
  indented: (text: string) => JSON.stringify(JSON.parse(text), null, 2),
  leadingSpace: (text: string) => ` ${text}`,
  trailingNewline: (text: string) => `${text}\n`,
  upperCaseEscapes: (text: string) =>
    text.replace(/\\(?:u[0-9a-f]{4}|.)/gu, (escape) =>
      escape[1] === 'u' ? `\\u${escape.slice(2).toUpperCase()}` : escape,
    ),
  upperCaseExponents: (text: string) =>
    text.replace(/"(?:[^"\\]|\\.)*"|(?<=\d)e(?=[+-]\d)/gu, (token) =>
      token === 'e' ? 'E' : token,
    ),
  reversedKeys: (text: string) => JSON.stringify(reversedKeys(JSON.parse(text))),
} as const;

const storedEdit = fc.oneof(
  fc.record({
    kind: fc.constant('byte' as const),
    column: fc.constantFrom(...textColumns),
    position: fc.nat(),
    xorMask: fc.integer({ min: 1, max: 255 }),
  }),
  fc.record({
    kind: fc.constant('respelling' as const),
    column: fc.constantFrom(...jsonColumns),
    respelling: fc.constantFrom(
      ...(Object.keys(sameValueRespellings) as (keyof typeof sameValueRespellings)[]),
    ),
  }),
);

type StoredEdit = typeof storedEdit extends fc.Arbitrary<infer T> ? T : never;

const applyEdit = (edit: StoredEdit, before: string) =>
  edit.kind === 'byte'
    ? changeOneByte(before, edit.position, edit.xorMask)
    : sameValueRespellings[edit.respelling](before);

const xorOneByte = (bytes: Buffer, position: number, xorMask: number): Buffer => {
  const changed = Buffer.from(bytes);
  const index = position % changed.byteLength;
  changed[index] = (changed[index] ?? 0) ^ xorMask;
  return changed;
};

const changeOneByte = (value: string, position: number, xorMask: number): string =>
  new TextDecoder('utf-8').decode(xorOneByte(Buffer.from(value, 'utf8'), position, xorMask));

const pickOrdinal = (records: readonly unknown[], pick: number): number =>
  (pick % records.length) + 1;

const isUniqueConstraintFailure = (error: unknown): boolean =>
  error instanceof Error && error.message.includes('UNIQUE constraint failed');

const sha256Hex = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex');

const storedCount = (database: DatabaseSync): unknown =>
  (database.prepare('SELECT COUNT(*) AS count FROM stendar_audit_records').get() as StoredRow)
    .count;

const rejectionOf = (operation: () => unknown): unknown => {
  try {
    operation();
    return 'accepted';
  } catch (error) {
    return error instanceof AuditInputError ? { field: error.field } : error;
  }
};

describe('audit chain properties', () => {
  it('verifies every appended chain of well-formed records and counts each record', () => {
    assertProperty(
      fc.property(chain, (records) => {
        expect(verifyChain(appendChain(records))).toEqual({
          checkedRecords: records.length,
          ok: true,
        });
      }),
    );
  });

  it('verifies the chain of the records it accepted when some record text is not well-formed Unicode', () => {
    assertProperty(
      fc.property(
        chainOf(recordWith(evidenceWith(jsonKey), undefined, anyIdentifier)),
        (records) => {
          const store = openChainStore();
          let accepted = 0;
          for (const { kind, ...input } of records) {
            const wellFormed = [
              input.id,
              input.eventType,
              input.scope,
              input.actorId ?? '',
              ...(input.subjectCredentialIds ?? []),
            ].every((text) => text.isWellFormed());
            const outcome = rejectionOf(() => store.persistence.append(context, input, kind));
            if (wellFormed) {
              expect(outcome).toBe('accepted');
              accepted += 1;
            } else {
              expect(outcome).toHaveProperty('field');
            }
            expect(storedCount(store.database)).toBe(accepted);
          }
          expect(verifyChain(store)).toEqual({ checkedRecords: accepted, ok: true });
        },
      ),
    );
  });

  it('links each record to the hash of the record before it', () => {
    assertProperty(
      fc.property(chain, (records) => {
        const { persistence } = appendChain(records);
        const chained = Effect.runSync(persistence.readChain({ afterOrdinal: 0, limit: 200 }));
        expect(chained.map((record) => record.ordinal)).toEqual(
          records.map((_, index) => index + 1),
        );
        expect(chained.map((record) => record.previousHash)).toEqual([
          null,
          ...chained.slice(0, -1).map((record) => record.hash),
        ]);
      }),
    );
  });

  it('fails verification at the record whose stored bytes changed, including a same-value respelling of its JSON', () => {
    assertProperty(
      fc.property(chain, fc.nat(), storedEdit, (records, pick, edit) => {
        const store = appendChain(records);
        const ordinal = pickOrdinal(records, pick);
        const before = storedRow(store.database, ordinal)[edit.column];
        fc.pre(typeof before === 'string' && before.length > 0);
        const after = applyEdit(edit, before);
        fc.pre(after !== before);
        try {
          store.database
            .prepare(`UPDATE stendar_audit_records SET ${edit.column} = ? WHERE ordinal = ?`)
            .run(after, ordinal);
        } catch (error) {
          fc.pre(!isUniqueConstraintFailure(error));
          throw error;
        }
        expect(verifyChain(store)).toMatchObject({
          firstBreak: { expectedOrdinal: ordinal, kind: 'modified-record' },
          ok: false,
        });
      }),
    );
  });

  it('fails verification at a record whose evidence was re-spelled with upper-case escapes and exponents', () => {
    const store = appendChain([
      {
        actorId: null,
        eventType: 'audit-1',
        evidence: { big: 1e21, note: '\u001f' },
        id: 'audit-1',
        kind: 'informational',
        recordedAt: '2026-01-01T00:00:00.000Z',
        scope: 'a',
        subjectCredentialIds: [],
      },
    ]);
    const before = storedRow(store.database, 1).evidence_json;
    expect(before).toContain('"big":1e+21');
    expect(before).toContain('"note":"\\u001f"');
    store.database
      .prepare('UPDATE stendar_audit_records SET evidence_json = ? WHERE ordinal = 1')
      .run(String(before).replace('1e+21', '1E+21').replace('\\u001f', '\\u001F'));

    expect(verifyChain(store)).toEqual({
      checkedRecords: 1,
      firstBreak: {
        expectedOrdinal: 1,
        kind: 'modified-record',
        record: { id: 'audit-1', ordinal: 1 },
      },
      ok: false,
      recoveries: [],
    });
  });

  it('fails verification at the ordinal a record was moved away from', () => {
    assertProperty(
      fc.property(chain, fc.nat(), fc.nat({ max: 1000 }), (records, pick, distance) => {
        const store = appendChain(records);
        const ordinal = pickOrdinal(records, pick);
        store.database
          .prepare('UPDATE stendar_audit_records SET ordinal = ? WHERE ordinal = ?')
          .run(records.length + 1 + distance, ordinal);
        expect(verifyChain(store)).toMatchObject({
          firstBreak: { expectedOrdinal: ordinal, kind: 'modified-record' },
          ok: false,
        });
      }),
    );
  });

  it('fails verification at the ordinal of a removed record', () => {
    assertProperty(
      fc.property(chain, fc.nat(), (records, pick) => {
        const store = appendChain(records);
        const ordinal = pickOrdinal(records, pick);
        store.database.prepare('DELETE FROM stendar_audit_records WHERE ordinal = ?').run(ordinal);
        expect(verifyChain(store)).toMatchObject({
          firstBreak: { expectedOrdinal: ordinal, kind: 'removed-record' },
          ok: false,
        });
      }),
    );
  });

  it('fails verification at the next record when a record is rewritten with a fresh valid hash', () => {
    assertProperty(
      fc.property(chain, fc.nat(), evidenceWith(jsonKey), (records, pick, evidence) => {
        const store = appendChain(records);
        const ordinal = pickOrdinal(records, pick);
        const row = storedRow(store.database, ordinal);
        const storedEvidence = JSON.parse(String(row.evidence_json)) as {
          [key: string]: Json;
        };
        const rewrittenEvidence = {
          ...evidence,
          [ATTRIBUTION_KEY]: storedEvidence[ATTRIBUTION_KEY] ?? null,
        };
        fc.pre(!isDeepStrictEqual(rewrittenEvidence, storedEvidence));
        const rewrittenHash = sha256Hex(
          referenceCanonicalJson({
            eventType: String(row.event_type),
            evidence: rewrittenEvidence,
            id: String(row.id),
            kind: String(row.kind),
            ordinal,
            previousHash: row.previous_hash === null ? null : String(row.previous_hash),
            recordedAt: String(row.recorded_at),
            scope: String(row.scope),
          }),
        );
        store.database
          .prepare(
            'UPDATE stendar_audit_records SET evidence_json = ?, record_hash = ? WHERE ordinal = ?',
          )
          .run(referenceCanonicalJson(rewrittenEvidence), rewrittenHash, ordinal);
        expect(verifyChain(store)).toMatchObject({
          firstBreak: { expectedOrdinal: ordinal + 1 },
          ok: false,
        });
      }),
    );
  });

  it('rejects evidence that JSON cannot carry exactly and writes nothing', () => {
    class Opaque {
      readonly value = 1;
    }
    const sparse: unknown[] = [];
    sparse[1] = 1;
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const unrepresentable = fc.constantFrom<readonly [string, () => unknown]>(
      ['NaN', () => Number.NaN],
      ['Infinity', () => Number.POSITIVE_INFINITY],
      ['-Infinity', () => Number.NEGATIVE_INFINITY],
      ['negative zero', () => -0],
      ['undefined', () => undefined],
      ['bigint', () => 1n],
      ['symbol', () => Symbol('evidence')],
      ['function', () => () => 1],
      ['date', () => new Date(0)],
      ['map', () => new Map([['a', 1]])],
      ['class instance', () => new Opaque()],
      ['sparse array', () => sparse],
      ['cycle', () => cyclic],
      ['symbol key', () => ({ [Symbol('key')]: 1 })],
      [
        'accessor',
        () =>
          Object.defineProperty({}, 'value', {
            enumerable: true,
            get: () => 1,
          }),
      ],
      ['nesting beyond 32 levels', () => Array.from({ length: 40 }).reduce((inner) => [inner], 1)],
    );
    assertProperty(
      fc.property(
        recordWith(evidenceWith(jsonKey)),
        unrepresentable,
        fc.array(jsonKey, { maxLength: 3 }),
        identifier.filter((candidate) => candidate !== ATTRIBUTION_KEY),
        (record, [label, make], path, leafKey) => {
          const { kind, evidence, ...input } = record;
          const nested = path.reduceRight<unknown>(
            (inner, key) => Object.fromEntries([[key, inner]]),
            make(),
          );
          const store = openChainStore();
          expect(
            rejectionOf(() =>
              store.persistence.append(
                context,
                { ...input, evidence: { ...evidence, [leafKey]: nested } },
                kind,
              ),
            ),
            label,
          ).toEqual({ field: 'evidence' });
          expect(
            store.database.prepare('SELECT COUNT(*) AS count FROM stendar_audit_records').get(),
          ).toEqual({ count: 0 });
        },
      ),
    );
  });

  it('rejects a record field that is not well-formed Unicode and writes nothing', () => {
    const illFormedField = fc.oneof(
      illFormedIdentifier.map((id) => ({ change: { id }, field: 'id' })),
      illFormedIdentifier.map((eventType) => ({ change: { eventType }, field: 'eventType' })),
      illFormedIdentifier.map((scope) => ({ change: { scope }, field: 'scope' })),
      illFormedIdentifier.map((actorId) => ({ change: { actorId }, field: 'attribution' })),
      fc
        .tuple(fc.array(identifier, { maxLength: 2 }), illFormedIdentifier)
        .map(([wellFormed, credentialId]) => ({
          change: { subjectCredentialIds: [...wellFormed, credentialId] },
          field: 'attribution',
        })),
    );
    assertProperty(
      fc.property(
        recordWith(evidenceWith(jsonKey)),
        illFormedField,
        (record, { change, field }) => {
          const { kind, ...input } = record;
          const store = openChainStore();
          expect(
            rejectionOf(() => store.persistence.append(context, { ...input, ...change }, kind)),
          ).toEqual({ field });
          expect(storedCount(store.database)).toBe(0);
        },
      ),
    );
  });
});

const memoryExportDirectory = (): AuditExportDirectory & {
  readonly files: Map<string, Uint8Array>;
} => {
  const files = new Map<string, Uint8Array>();
  return {
    acquire: () => Effect.succeed(undefined),
    files,
    readBytes: (name) => {
      const bytes = files.get(name);
      return bytes === undefined
        ? Effect.fail(new AuditExportError({ cause: new Error(`missing ${name}`) }))
        : Effect.succeed(bytes);
    },
    remove: (name) =>
      Effect.sync(() => {
        files.delete(name);
      }),
    runExclusive: (operation) => operation,
    writeBytes: (name, bytes) =>
      Effect.sync(() => {
        files.set(name, Uint8Array.from(bytes));
      }),
  };
};

const signingKeys = generateKeyPairSync('ed25519');
const signingPublicKeyPem = signingKeys.publicKey
  .export({ format: 'pem', type: 'spki' })
  .toString();

const custody: ProtectedSecretCustodyResource = {
  exportPublicMaterial: (purpose) =>
    purpose === 'evidence-signing'
      ? Effect.succeed({
          algorithm: 'ed25519' as const,
          fingerprint: createHash('sha256')
            .update(
              createPublicKey(signingPublicKeyPem).export({
                format: 'der',
                type: 'spki',
              }),
            )
            .digest('hex'),
          publicKeyPem: signingPublicKeyPem,
          purpose: 'evidence-signing' as const,
        })
      : Effect.fail(new ProtectedSecretMissing({ purpose })),
  generate: (input) => Effect.orDie(custody.exportPublicMaterial(input.purpose)),
  listPurposes: () => Effect.succeed(['evidence-signing']),
  sign: ({ purpose, payload }) =>
    purpose === 'evidence-signing'
      ? Effect.sync(() => new Uint8Array(sign(null, Buffer.from(payload), signingKeys.privateKey)))
      : Effect.fail(new ProtectedSecretMissing({ purpose })),
  verify: () => Effect.succeed(false),
};

const signedExportCase = fc
  .record({
    createdAt: timestamp,
    runtimeInstance: identifier,
    scope: identifier,
    stateLineage: identifier,
  })
  .chain((manifest) =>
    fc.record({
      manifest: fc.constant(manifest),
      records: chainOf(recordWith(evidenceWith(jsonKey), fc.constant(manifest.scope))),
    }),
  );

type SignedExportCase = typeof signedExportCase extends fc.Arbitrary<infer Case> ? Case : never;

const signExport = (
  persistence: ReturnType<typeof openChainStore>['persistence'],
  manifest: SignedExportCase['manifest'],
) => {
  const directory = memoryExportDirectory();
  const service = makeAuditService({
    custody,
    exportDirectory: directory,
    persistence,
    resource,
  });
  const exported = Effect.runSync(
    Effect.flatMap(
      Effect.flatMap(custody.exportPublicMaterial('evidence-signing'), (material) =>
        resource.write((context) =>
          Effect.sync(() => {
            writeEvidenceSigningLineage(context, {
              persistence,
              record: {
                keyId: material.fingerprint,
                purpose: 'evidence-signing',
                generation: 1,
                createdAt: manifest.createdAt,
                publicKeyPem: material.publicKeyPem,
              },
            });
          }),
        ),
      ),
      () =>
        service.exportSignedEvidence({
          ...manifest,
          caller: { kind: 'human' },
        }),
    ),
  );
  const { signature, ...body } = exported.manifest;
  const exportBytes = directory.files.get(exported.exportFileName);
  if (exportBytes === undefined) throw new Error('the signed export wrote no export file');
  return { body, exportBytes, exported, signature: Buffer.from(signature, 'base64') };
};

const exportSigned = ({ manifest, records }: SignedExportCase) =>
  signExport(appendChain(records).persistence, manifest);

type ManifestBody = ReturnType<typeof exportSigned>['body'];

const signedBytesUnder = (domainLine: string, body: object): Buffer =>
  Buffer.concat([
    Buffer.from(domainLine, 'utf8'),
    Buffer.from(referenceCanonicalJson(body as Json), 'utf8'),
  ]);

const signedBytes = (body: object): Buffer => signedBytesUnder(SIGNED_MANIFEST_DOMAIN_LINE, body);

const verifiesUnderSigningKey = (bytes: Uint8Array, signature: Uint8Array): boolean =>
  verify(null, bytes, signingKeys.publicKey, signature);

const shownWorkspace = 'workspace-shown';

const disclosureRuns = fc.array(
  fc.record({ shown: fc.boolean(), length: fc.integer({ min: 1, max: 210 }) }),
  { minLength: 1, maxLength: 3 },
);

type DisclosureRun = { readonly shown: boolean; readonly length: number };

const appendRuns = (runs: readonly DisclosureRun[]) => {
  const store = openChainStore();
  const scopes = runs.flatMap((run) =>
    Array.from({ length: run.length }, () => (run.shown ? shownWorkspace : 'authority')),
  );
  scopes.forEach((scope, index) => {
    store.persistence.append(
      context,
      {
        actorId: 'human-1',
        eventType: 'disclosure.case',
        evidence: {},
        id: `record-${index + 1}`,
        recordedAt: '2026-09-24T00:00:00.000Z',
        scope,
        subjectCredentialIds: [],
      },
      'informational',
    );
  });
  return {
    service: makeAuditService({ persistence: store.persistence, resource }),
    scopes,
  };
};

const readEveryHumanPage = (service: ReturnType<typeof appendRuns>['service'], limit: number) => {
  const pages: {
    readonly afterOrdinal: number;
    readonly ordinals: readonly number[];
    readonly withheldRecords: number | null;
    readonly nextAfterOrdinal: number | null;
  }[] = [];
  let afterOrdinal = 0;
  for (let read = 0; read < 2_000; read += 1) {
    const page = Effect.runSync(
      service.readDisclosed({
        profile: 'human-workspace',
        principal: { kind: 'human', workspaceId: shownWorkspace },
        afterOrdinal,
        limit,
      }),
    );
    pages.push({
      afterOrdinal,
      ordinals: page.records.map((record) => record.ordinal),
      withheldRecords: page.withheldRecords,
      nextAfterOrdinal: page.nextAfterOrdinal,
    });
    if (page.nextAfterOrdinal === null) return pages;
    afterOrdinal = page.nextAfterOrdinal;
  }
  throw new Error('human audit pages did not reach the end of the chain');
};

const pageAccounts = (pages: ReturnType<typeof readEveryHumanPage>) =>
  pages.map((page) => ({ ordinals: page.ordinals, withheldRecords: page.withheldRecords }));

const chainAccounts = (scopes: readonly string[], pages: ReturnType<typeof readEveryHumanPage>) =>
  pages.map((page) => {
    const spanEnd = page.nextAfterOrdinal ?? scopes.length;
    const span = scopes
      .map((scope, index) => ({ scope, ordinal: index + 1 }))
      .filter((entry) => entry.ordinal > page.afterOrdinal && entry.ordinal <= spanEnd);
    return {
      ordinals: span
        .filter((entry) => entry.scope === shownWorkspace)
        .map((entry) => entry.ordinal),
      withheldRecords: span.filter((entry) => entry.scope !== shownWorkspace).length,
    };
  });

const accountedRecords = (pages: ReturnType<typeof readEveryHumanPage>) =>
  pages.reduce((total, page) => total + page.ordinals.length + (page.withheldRecords ?? 0), 0);

describe('audit disclosure accounting', () => {
  it('counts exactly the records each human page passes over, across storage pages of any mix', () => {
    assertProperty(
      fc.property(disclosureRuns, fc.integer({ min: 1, max: 50 }), (runs, limit) => {
        const { service, scopes } = appendRuns(runs);
        const pages = readEveryHumanPage(service, limit);
        expect(pageAccounts(pages)).toEqual(chainAccounts(scopes, pages));
        expect(accountedRecords(pages)).toBe(scopes.length);
      }),
    );
  });

  it('counts a fully withheld storage page between shown records and a withheld tail after the last one', () => {
    const { service, scopes } = appendRuns([
      { shown: true, length: 3 },
      { shown: false, length: 450 },
      { shown: true, length: 2 },
      { shown: false, length: 250 },
    ]);
    expect(readEveryHumanPage(service, 1).map((page) => page.withheldRecords)).toEqual([
      0, 0, 0, 450, 250,
    ]);
    expect(readEveryHumanPage(service, 3).map((page) => page.withheldRecords)).toEqual([0, 700]);
    expect(readEveryHumanPage(service, 50).map((page) => page.withheldRecords)).toEqual([700]);
    for (const limit of [1, 2, 4, 50]) {
      const pages = readEveryHumanPage(service, limit);
      expect(pageAccounts(pages)).toEqual(chainAccounts(scopes, pages));
      expect(accountedRecords(pages)).toBe(scopes.length);
    }
  });

  it('gives no count to an agent or to a caller whose principal does not match the profile', () => {
    const { service } = appendRuns([
      { shown: true, length: 2 },
      { shown: false, length: 3 },
    ]);
    const agent = {
      kind: 'non-human',
      principalId: 'human-1',
      credentialIds: [],
    } as const;
    const human = { kind: 'human', workspaceId: shownWorkspace } as const;
    const read = (
      profile: 'human-workspace' | 'non-human-self',
      principal: typeof agent | typeof human,
    ) =>
      Effect.runSync(
        service.readDisclosed({
          profile,
          principal,
          afterOrdinal: 0,
          limit: 50,
        }),
      );
    expect(read('non-human-self', agent)).toMatchObject({
      withheldRecords: null,
    });
    expect(read('non-human-self', agent).records).toHaveLength(5);
    expect(read('human-workspace', agent)).toEqual({
      records: [],
      nextAfterOrdinal: null,
      withheldRecords: null,
    });
    expect(read('non-human-self', human)).toEqual({
      records: [],
      nextAfterOrdinal: null,
      withheldRecords: null,
    });
  });
});

describe('signed audit evidence properties', () => {
  it('signs the domain line followed by the canonical manifest body that names the export digest', () => {
    assertProperty(
      fc.property(signedExportCase, (exportCase) => {
        const { body, exportBytes, signature } = exportSigned(exportCase);
        expect(body.exportFile).toEqual({
          byteCount: exportBytes.byteLength,
          sha256: sha256Hex(exportBytes),
        });
        expect(verifiesUnderSigningKey(signedBytes(body), signature)).toBe(true);
      }),
    );
  });

  it('rejects the signature after any one byte of the signed bytes changes', () => {
    assertProperty(
      fc.property(
        signedExportCase,
        fc.nat(),
        fc.integer({ min: 1, max: 255 }),
        (exportCase, position, xorMask) => {
          const { body, signature } = exportSigned(exportCase);
          expect(
            verifiesUnderSigningKey(xorOneByte(signedBytes(body), position, xorMask), signature),
          ).toBe(false);
        },
      ),
    );
  });

  it('rejects the signature over the same body under any other domain line', () => {
    assertProperty(
      fc.property(
        signedExportCase,
        fc.string({ maxLength: 80 }).filter((line) => `${line}\n` !== SIGNED_MANIFEST_DOMAIN_LINE),
        (exportCase, otherDomain) => {
          const { body, signature } = exportSigned(exportCase);
          expect(
            verifiesUnderSigningKey(signedBytesUnder(`${otherDomain}\n`, body), signature),
          ).toBe(false);
        },
      ),
    );
  });

  it('rejects the signature after any one manifest field changes', () => {
    const fieldChange = fc.constantFrom<readonly [string, (body: ManifestBody) => object]>(
      ['scope', (body) => ({ ...body, scope: `${body.scope}x` })],
      ['createdAt', (body) => ({ ...body, createdAt: `${body.createdAt} ` })],
      ['runtimeInstance', (body) => ({ ...body, runtimeInstance: `x${body.runtimeInstance}` })],
      ['audit head ordinal', (body) => ({ ...body, auditHead: { ...body.auditHead, ordinal: 0 } })],
      [
        'export byte count',
        (body) => ({
          ...body,
          exportFile: { ...body.exportFile, byteCount: body.exportFile.byteCount + 1 },
        }),
      ],
      ['sources', (body) => ({ ...body, sources: [] })],
      ['added field', (body) => ({ ...body, unsigned: true })],
    );
    assertProperty(
      fc.property(signedExportCase, fieldChange, (exportCase, [label, change]) => {
        const { body, signature } = exportSigned(exportCase);
        expect(verifiesUnderSigningKey(signedBytes(change(body)), signature), label).toBe(false);
      }),
    );
  });

  it('signs a manifest body to the same bytes and signature whatever order its fields were built in', () => {
    assertProperty(
      fc.property(signedExportCase, fc.boolean(), (exportCase, reverse) => {
        const { body, signature } = exportSigned(exportCase);
        const entries = Object.entries(body);
        const rebuilt = Object.fromEntries(
          reverse ? entries.reverse() : entries.slice(1).concat(entries.slice(0, 1)),
        );
        const rebuiltBytes = Buffer.concat([
          Buffer.from(SIGNED_MANIFEST_DOMAIN_LINE, 'utf8'),
          canonicalJsonBytes(rebuilt),
        ]);
        expect(rebuiltBytes).toEqual(signedBytes(body));
        expect(sign(null, rebuiltBytes, signingKeys.privateKey)).toEqual(signature);
      }),
    );
  });
});

const exportedWorkspace = 'workspace-exported';

type DamagedNumber = { readonly is: SqlValue } | { readonly afterLast: number };

const damagedNumber = fc.oneof(
  fc
    .constantFrom<SqlValue>(1, 2, 3, 5, 7, 0, -1, 2.5, 'garbage', 2 ** 52, 2 ** 52 - 1, 2 ** 53 - 1)
    .map((is): DamagedNumber => ({ is })),
  fc
    .constantFrom(1, 2, 3, 4, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1)
    .map((afterLast): DamagedNumber => ({ afterLast })),
);

const chainStep = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.record({
      kind: fc.constant('write' as const),
      scope: fc.constantFrom(exportedWorkspace, 'workspace-other'),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant('number' as const),
      fromEnd: fc.nat({ max: 4 }),
      number: damagedNumber,
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constantFrom('hash' as const, 'content' as const),
      fromEnd: fc.nat({ max: 4 }),
    }),
  },
  {
    weight: 2,
    arbitrary: fc.record({
      kind: fc.constant('lose' as const),
      fromEnd: fc.nat({ max: 3 }),
      count: fc.integer({ min: 1, max: 3 }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({ kind: fc.constant('end number' as const), number: damagedNumber }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      kind: fc.constant('end hash' as const),
      hash: fc.constantFrom(null, 'garbage', 'f'.repeat(64)),
    }),
  },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('end gone' as const) }) },
);

interface KeptRecord {
  readonly id: string;
  readonly scope: string;
  readonly ordinal: number;
  readonly recovery: Readonly<Record<string, unknown>> | null;
  number: SqlValue;
  hasOwnHash: boolean;
  hasOwnContent: boolean;
}

const fitsItsHash = (kept: KeptRecord): boolean =>
  kept.hasOwnHash && kept.hasOwnContent && kept.number === kept.ordinal;

const canBeRead = ({ hasOwnHash, number }: KeptRecord): boolean =>
  hasOwnHash && Number.isSafeInteger(number) && Number(number) > 0;

const keptFrom = (row: StoredRow): KeptRecord => ({
  id: String(row.id),
  scope: String(row.scope),
  ordinal: Number(row.ordinal),
  recovery:
    row.event_type === 'audit.chain-recovered'
      ? (JSON.parse(String(row.evidence_json)) as Readonly<Record<string, unknown>>)
      : null,
  number: row.ordinal ?? null,
  hasOwnHash: true,
  hasOwnContent: true,
});

const openDamagedChain = () => {
  const { database, persistence } = openChainStore();
  database.exec('PRAGMA ignore_check_constraints = ON');
  const kept: KeptRecord[] = [];
  const everGiven = new Set<number>();
  let writes = 0;
  let isEndDamaged = false;
  let wasEndDamagedAtAWrite = false;
  let isLastLost = false;
  let isAnyLost = false;
  const change = (sql: string, ...parameters: SqlValue[]) => {
    database.prepare(sql).run(...parameters);
  };
  const valueOf = (number: DamagedNumber): SqlValue =>
    'is' in number ? number.is : Number(kept.at(-1)?.ordinal ?? 0) + number.afterLast;
  const write = (scope: string) => {
    const last = kept.at(-1);
    const isAsLeft =
      !isEndDamaged &&
      !isLastLost &&
      (last === undefined || fitsItsHash(last)) &&
      !kept.some(({ number }) => number === (last?.ordinal ?? 0) + 1);
    wasEndDamagedAtAWrite ||= isEndDamaged;
    writes += 1;
    const id = `record-${writes}`;
    persistence.append(
      context,
      {
        actorId: null,
        eventType: 'property.written',
        evidence: { writes },
        id,
        recordedAt: '2026-09-24T00:00:00.000Z',
        scope,
      },
      'transactional',
    );
    const stored = database
      .prepare('SELECT * FROM stendar_audit_records ORDER BY rowid')
      .all() as StoredRow[];
    expect(stored.slice(0, kept.length).map((row) => row.id)).toEqual(kept.map(({ id }) => id));
    const added = stored.slice(kept.length).map(keptFrom);
    expect(added.map((record) => (record.recovery === null ? record.id : 'repair'))).toEqual(
      isAsLeft || added.length === 1 ? [id] : ['repair', id],
    );
    const highestProven = Math.max(0, ...kept.filter(fitsItsHash).map(({ ordinal }) => ordinal));
    for (const { ordinal, recovery } of added) {
      expect(Number.isSafeInteger(ordinal)).toBe(true);
      expect(ordinal).toBeGreaterThan(highestProven);
      if (!wasEndDamagedAtAWrite) expect(everGiven).not.toContain(ordinal);
      if (recovery === null) continue;
      if (isLastLost) expect(recovery.missingRecords).toBe('unknown');
      expect(recovery.continuesFrom).toEqual(
        last === undefined
          ? null
          : matching.objectContaining({ ordinal: fitsItsHash(last) ? last.ordinal : 'unknown' }),
      );
    }
    kept.push(...added);
    for (const { ordinal } of added) everGiven.add(ordinal);
    isEndDamaged = false;
    isLastLost = false;
  };
  const damage = (
    step: Exclude<typeof chainStep extends fc.Arbitrary<infer T> ? T : never, { kind: 'write' }>,
  ) => {
    switch (step.kind) {
      case 'number': {
        const record = kept.at(-1 - step.fromEnd);
        const number = valueOf(step.number);
        if (record === undefined || kept.some((other) => other.number === number)) return;
        change('UPDATE stendar_audit_records SET ordinal = ? WHERE id = ?', number, record.id);
        record.number = number;
        return;
      }
      case 'hash':
      case 'content': {
        const record = kept.at(-1 - step.fromEnd);
        if (record === undefined) return;
        if (step.kind === 'hash') {
          change(
            "UPDATE stendar_audit_records SET record_hash = 'garbage' WHERE id = ?",
            record.id,
          );
          record.hasOwnHash = false;
        } else {
          change("UPDATE stendar_audit_records SET evidence_json = '{}' WHERE id = ?", record.id);
          record.hasOwnContent = false;
        }
        return;
      }
      case 'lose': {
        const until = Math.max(0, kept.length - step.fromEnd);
        const lost = kept.splice(Math.max(0, until - step.count), Math.min(until, step.count));
        for (const { id } of lost) change('DELETE FROM stendar_audit_records WHERE id = ?', id);
        isAnyLost ||= lost.length > 0;
        isLastLost ||= lost.length > 0 && step.fromEnd === 0;
        return;
      }
      case 'end number':
        change('UPDATE stendar_audit_chain_state SET next_ordinal = ?', valueOf(step.number));
        break;
      case 'end hash':
        change('UPDATE stendar_audit_chain_state SET head_hash = ?', step.hash);
        break;
      case 'end gone':
        change('DELETE FROM stendar_audit_chain_state');
        break;
    }
    isEndDamaged = true;
  };
  return { persistence, kept, write, damage, isAnyLost: () => isAnyLost };
};

describe('audit chain after generated damage and losses', () => {
  it('keeps every write, gives no proven number again, and answers verification and export from what is stored', () => {
    assertProperty(
      fc.property(fc.array(chainStep, { minLength: 4, maxLength: 24 }), (steps) => {
        const chain = openDamagedChain();
        const { kept, persistence } = chain;
        for (const step of [...steps, { kind: 'write' as const, scope: exportedWorkspace }]) {
          if (step.kind !== 'write') {
            chain.damage(step);
            continue;
          }
          chain.write(step.scope);
          const verified = Effect.runSync(persistence.verify());
          if (!kept.every(fitsItsHash)) expect(verified.ok).toBe(false);
          if (!verified.ok && verified.firstBreak?.kind === 'removed-record') {
            expect(chain.isAnyLost()).toBe(true);
          }
        }
        const own = kept.filter(
          ({ scope, recovery }) => scope === exportedWorkspace || recovery !== null,
        );
        const exportAll = () =>
          signExport(persistence, {
            createdAt: '2026-09-24T00:00:00.000Z',
            runtimeInstance: 'runtime-1',
            scope: exportedWorkspace,
            stateLineage: 'state-1',
          });
        if (!own.every(canBeRead)) {
          expect(exportAll).toThrow();
          return;
        }
        const { exported, exportBytes } = exportAll();
        const exportedIds = Buffer.from(exportBytes)
          .toString('utf8')
          .trimEnd()
          .split('\n')
          .map((line) => (JSON.parse(line) as { readonly id: string }).id);
        expect(exportedIds).toEqual(own.map(({ id }) => id));
        expect(exported.recordCount + exported.withheldRecords).toBe(kept.length);
      }),
    );
  });
});
