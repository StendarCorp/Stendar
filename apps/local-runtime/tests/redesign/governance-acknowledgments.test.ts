import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  appendAuditRecord,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import {
  GOVERNANCE_PERSISTENCE_DEFINITIONS,
  makeGovernanceAcknowledgmentRecords,
  type GovernancePersistenceAccess,
} from '@stendar/control/governance/assembly';
import {
  GovernanceAcknowledgmentStateError,
  type AcknowledgmentRecord,
} from '@stendar/control/governance';
import { StorageTransactionError } from '@stendar/control/resources';
import {
  initializeFreshSqliteProductDatabase,
  openSqliteProductDatabase,
  type SqliteProductDatabaseResource,
} from '../../src/adapters/sqlite-product-database.js';
import { matching } from '../../../../tests/matchers.js';

const directories: string[] = [];
const children: ChildProcess[] = [];

const disclosureDigest = '52c41b144057e8cc1d17c4169f5706d494626752197fa1a9f2ffbad8a63739ca';
const declinedDigest = 'd87f084ccf6a2a1f00f8aa552dfce7fcfdaf737b89fd6acdfa917c1c88b65642';

const createDatabasePath = (): string => {
  const directory = mkdtempSync(join(tmpdir(), 'stendar-governance-acknowledgments-'));
  directories.push(directory);
  return join(directory, 'product.sqlite');
};

const accessFor = (resource: SqliteProductDatabaseResource): GovernancePersistenceAccess => ({
  queryRows: (context, sql, parameters) =>
    resource.readTransaction(context).queryRows(sql, parameters),
  execute: (context, sql, parameters) =>
    resource.writeTransaction(context).execute(sql, parameters),
});

const withRecords = async <A>(
  databasePath: string,
  operation: (input: {
    readonly resource: SqliteProductDatabaseResource;
    readonly records: ReturnType<typeof makeGovernanceAcknowledgmentRecords>;
    readonly audit: ReturnType<typeof makeAuditPersistence>;
  }) => Promise<A>,
  auditWriter: 'healthy' | 'failing' = 'healthy',
): Promise<A> => {
  if (!existsSync(databasePath)) {
    await Effect.runPromise(
      initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }),
    );
  }
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 });
        if (resource.kind !== 'healthy') throw new Error('expected a healthy database');
        const audit = makeAuditPersistence({ resource, access: accessFor(resource) });
        const records = makeGovernanceAcknowledgmentRecords({
          resource,
          access: accessFor(resource),
          appendAudit: (context, record) => {
            if (auditWriter === 'failing') {
              throw new StorageTransactionError({
                kind: 'operation-failed',
                cause: new Error('injected audit append failure'),
              });
            }
            return appendAuditRecord(context, { persistence: audit, record });
          },
        });
        return yield* Effect.promise(() => operation({ resource, records, audit }));
      }),
    ),
  );
};

const installSchema = (resource: SqliteProductDatabaseResource) =>
  resource.write((context) =>
    Effect.sync(() => {
      for (const definition of [
        ...AUDIT_PERSISTENCE_DEFINITIONS,
        ...GOVERNANCE_PERSISTENCE_DEFINITIONS,
      ]) {
        resource.writeTransaction(context).execute(definition.createStatement);
      }
    }),
  );

const acknowledgment = (
  id: string,
  humanId: string,
  subject: {
    readonly kind: 'setup_authority_disclosure';
    readonly explanationTextRevision: string;
  },
) => ({
  id,
  humanId,
  recordedAt: '2026-09-24T00:00:00.000Z',
  subject,
});

const stopChild = (child: ChildProcess): void => {
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
};

const waitForChildOutput = (child: ChildProcess, expected: string): Promise<void> =>
  new Promise((resolve, reject) => {
    let output = '';
    let errorOutput = '';
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(expected)) {
        cleanup();
        resolve();
      }
    };
    const onErrorData = (chunk: Buffer) => {
      errorOutput += chunk.toString();
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `child exited before readiness: code=${String(code)} signal=${String(signal)} stderr=${errorOutput}`,
        ),
      );
    };
    const cleanup = () => {
      child.stdout?.off('data', onData);
      child.stderr?.off('data', onErrorData);
      child.off('exit', onExit);
    };
    child.stdout?.on('data', onData);
    child.stderr?.on('data', onErrorData);
    child.on('exit', onExit);
  });

const spawnAcknowledgmentProcess = (
  databasePath: string,
  mode: 'commit' | 'hold',
): ChildProcess => {
  const adapterUrl = new URL('../../src/adapters/sqlite-product-database.ts', import.meta.url).href;
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '--eval',
      `
        import { Effect, Scope } from 'effect';
        import {
          AUDIT_PERSISTENCE_DEFINITIONS,
          appendAuditRecord,
          makeAuditPersistence,
        } from '@stendar/control/audit/assembly';
        import {
          GOVERNANCE_PERSISTENCE_DEFINITIONS,
          makeGovernanceAcknowledgmentRecords,
        } from '@stendar/control/governance/assembly';
        import {
          initializeFreshSqliteProductDatabase,
          openSqliteProductDatabase,
        } from ${JSON.stringify(adapterUrl)};
        const databasePath = ${JSON.stringify(databasePath)};
        const mode = ${JSON.stringify(mode)};
        await Effect.runPromise(initializeFreshSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }));
        const scope = await Effect.runPromise(Scope.make());
        const resource = await Effect.runPromise(
          openSqliteProductDatabase({ databasePath, busyTimeoutMs: 250 }).pipe(
            Effect.provideService(Scope.Scope, scope),
          ),
        );
        if (resource.kind !== 'healthy') throw new Error('expected healthy database');
        const access = {
          queryRows: (context, sql, parameters) => resource.readTransaction(context).queryRows(sql, parameters),
          execute: (context, sql, parameters) => resource.writeTransaction(context).execute(sql, parameters),
        };
        const audit = makeAuditPersistence({ resource, access });
        const records = makeGovernanceAcknowledgmentRecords({
          resource,
          access,
          appendAudit: (context, record) => appendAuditRecord(context, { persistence: audit, record }),
        });
        const draft = {
          id: 'ack-process',
          humanId: 'human-1',
          recordedAt: '2026-09-24T00:00:00.000Z',
          subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
        };
        await Effect.runPromise(resource.write((context) => Effect.sync(() => {
          for (const definition of [...AUDIT_PERSISTENCE_DEFINITIONS, ...GOVERNANCE_PERSISTENCE_DEFINITIONS]) {
            resource.writeTransaction(context).execute(definition.createStatement);
          }
        })));
        if (mode === 'commit') {
          await Effect.runPromise(resource.write((context) => Effect.sync(() => {
            records.recordAcknowledgment(context, draft);
          })));
          process.stdout.write('committed\\n');
        } else {
          await Effect.runPromise(resource.write((context) => Effect.gen(function* () {
            records.recordAcknowledgment(context, draft);
            process.stdout.write('holding\\n');
            yield* Effect.never;
          })));
        }
        setInterval(() => {}, 1000);
      `,
    ],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  children.push(child);
  return child;
};

afterEach(() => {
  for (const child of children.splice(0)) stopChild(child);
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe('governance acknowledgment records', () => {
  it('records each M2 kind with its subject digest and reads it by id and human', async () => {
    const databasePath = createDatabasePath();
    const listed = await withRecords(databasePath, async ({ resource, records }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            records.recordAcknowledgment(
              context,
              acknowledgment('ack-disclosure', 'human-1', {
                kind: 'setup_authority_disclosure',
                explanationTextRevision: 'authority-explanation.v1',
              }),
            );
            records.recordAcknowledgment(context, {
              id: 'ack-declined',
              humanId: 'human-1',
              recordedAt: '2026-09-24T00:00:02.000Z',
              subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
            });
          }),
        ),
      );
      const disclosure = await Effect.runPromise(records.readAcknowledgment('ack-disclosure'));
      const declined = await Effect.runPromise(records.readAcknowledgment('ack-declined'));
      const humanRecords = await Effect.runPromise(records.listAcknowledgments('human-1'));
      return { disclosure, declined, humanRecords };
    });

    expect(listed.disclosure?.subjectDigest).toBe(disclosureDigest);
    expect(listed.declined?.subjectDigest).toBe(declinedDigest);
    expect(listed.humanRecords.map((record) => record.id)).toEqual([
      'ack-disclosure',
      'ack-declined',
    ]);
    expect(listed.humanRecords.map((record) => record.subjectDigest)).toEqual([
      disclosureDigest,
      declinedDigest,
    ]);
  });

  it('still reads a passphrase strength override that an earlier build stored', async () => {
    const databasePath = createDatabasePath();
    const overrideDigest = 'af042324503d36b54ba39d7fda4c1c864b04cda57accbe551ba523ab822682f4';
    const stored = await withRecords(databasePath, async ({ resource, records }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute(
                'INSERT INTO stendar_governance_acknowledgments (id, human_id, kind, subject_digest, recorded_at, audit_ordinal) VALUES (?, ?, ?, ?, ?, ?)',
                [
                  'ack-earlier-override',
                  'human-1',
                  'passphrase_strength_override',
                  overrideDigest,
                  '2026-09-24T00:00:01.000Z',
                  1,
                ],
              );
          }),
        ),
      );
      return Effect.runPromise(records.listAcknowledgments('human-1'));
    });

    expect(stored).toEqual([
      matching.objectContaining({
        id: 'ack-earlier-override',
        kind: 'passphrase_strength_override',
        subjectDigest: overrideDigest,
      }),
    ]);
  });

  it('lists acknowledgments only for the requested human', async () => {
    const databasePath = createDatabasePath();
    const lists = await withRecords(databasePath, async ({ resource, records }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            records.recordAcknowledgment(
              context,
              acknowledgment('ack-human-1', 'human-1', {
                kind: 'setup_authority_disclosure',
                explanationTextRevision: 'authority-explanation.v1',
              }),
            );
            records.recordAcknowledgment(
              context,
              acknowledgment('ack-human-2', 'human-2', {
                kind: 'setup_authority_disclosure',
                explanationTextRevision: 'authority-explanation.v1',
              }),
            );
          }),
        ),
      );
      return {
        first: await Effect.runPromise(records.listAcknowledgments('human-1')),
        second: await Effect.runPromise(records.listAcknowledgments('human-2')),
        missing: await Effect.runPromise(records.readAcknowledgment('ack-missing')),
      };
    });

    expect(lists.first.map((record) => record.id)).toEqual(['ack-human-1']);
    expect(lists.second.map((record) => record.id)).toEqual(['ack-human-2']);
    expect(lists.missing).toBeNull();
  });

  it('keeps the original acknowledgment and its one audit record when a later write reuses its id', async () => {
    const databasePath = createDatabasePath();
    const original = await withRecords(databasePath, async ({ resource, records, audit }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            records.recordAcknowledgment(context, {
              id: 'ack-once',
              humanId: 'human-1',
              recordedAt: '2026-09-24T00:00:00.000Z',
              subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
            });
          }),
        ),
      );
      const duplicate = await Effect.runPromise(
        Effect.result(
          resource.write((context) =>
            Effect.sync(() => {
              records.recordAcknowledgment(context, {
                id: 'ack-once',
                humanId: 'human-1',
                recordedAt: '2026-09-24T00:01:00.000Z',
                subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-2' },
              });
            }),
          ),
        ),
      );
      const stored = await Effect.runPromise(records.readAcknowledgment('ack-once'));
      const chain = await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 10 }));
      return { duplicate, stored, chain };
    });

    expect(original.duplicate._tag).toBe('Failure');
    expect(original.stored).toMatchObject({
      auditOrdinal: 1,
      subjectDigest: declinedDigest,
      recordedAt: '2026-09-24T00:00:00.000Z',
    });
    expect(original.chain.map((record) => record.ordinal)).toEqual([1]);
  });

  it('carries each acknowledgment in its own default-workspace audit record that names its kind, subject digest, and id', async () => {
    const databasePath = createDatabasePath();
    const result = await withRecords(databasePath, async ({ resource, records, audit }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            records.recordAcknowledgment(
              context,
              acknowledgment('ack-disclosure', 'human-1', {
                kind: 'setup_authority_disclosure',
                explanationTextRevision: 'authority-explanation.v1',
              }),
            );
            records.recordAcknowledgment(context, {
              id: 'ack-declined',
              humanId: 'human-1',
              recordedAt: '2026-09-24T00:00:02.000Z',
              subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
            });
          }),
        ),
      );
      return {
        acknowledgments: await Effect.runPromise(records.listAcknowledgments('human-1')),
        chain: await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 10 })),
      };
    });

    const carriers = result.acknowledgments.map((stored) => {
      const carrier = result.chain.find((record) => record.ordinal === stored.auditOrdinal);
      return {
        acknowledgmentId: stored.id,
        recordedAt: carrier?.recordedAt,
        scope: carrier?.scope,
        eventType: carrier?.eventType,
        actorId: carrier?.actorId,
        evidence: carrier?.evidence,
      };
    });
    expect(result.chain).toHaveLength(2);
    expect(carriers).toEqual([
      {
        acknowledgmentId: 'ack-disclosure',
        recordedAt: '2026-09-24T00:00:00.000Z',
        scope: 'default',
        eventType: 'governance.acknowledgment.recorded',
        actorId: 'human-1',
        evidence: {
          acknowledgmentId: 'ack-disclosure',
          kind: 'setup_authority_disclosure',
          subjectDigest: disclosureDigest,
          stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
        },
      },
      {
        acknowledgmentId: 'ack-declined',
        recordedAt: '2026-09-24T00:00:02.000Z',
        scope: 'default',
        eventType: 'governance.acknowledgment.recorded',
        actorId: 'human-1',
        evidence: {
          acknowledgmentId: 'ack-declined',
          kind: 'recovery_codes_declined',
          subjectDigest: declinedDigest,
          stendarAttribution: { actorId: 'human-1', subjectCredentialIds: [] },
        },
      },
    ]);
  });

  it('leaves neither an acknowledgment nor an audit record when the audit writer fails', async () => {
    const databasePath = createDatabasePath();
    const result = await withRecords(
      databasePath,
      async ({ resource, records, audit }) => {
        await Effect.runPromise(installSchema(resource));
        const write = await Effect.runPromise(
          Effect.result(
            resource.write((context) =>
              Effect.sync(() => {
                records.recordAcknowledgment(context, {
                  id: 'ack-unaudited',
                  humanId: 'human-1',
                  recordedAt: '2026-09-24T00:00:00.000Z',
                  subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
                });
              }),
            ),
          ),
        );
        return {
          write,
          stored: await Effect.runPromise(records.readAcknowledgment('ack-unaudited')),
          chain: await Effect.runPromise(audit.readChain({ afterOrdinal: 0, limit: 10 })),
        };
      },
      'failing',
    );

    expect(result.write._tag).toBe('Failure');
    expect(result.stored).toBeNull();
    expect(result.chain).toEqual([]);
  });

  it('leaves no acknowledgment when the write transaction fails after the insert', async () => {
    const databasePath = createDatabasePath();
    let failed = false;
    const stored = await withRecords(databasePath, async ({ resource, records }) => {
      await Effect.runPromise(installSchema(resource));
      try {
        await Effect.runPromise(
          resource.write((context) =>
            Effect.sync(() => {
              records.recordAcknowledgment(context, {
                id: 'ack-rolled-back',
                humanId: 'human-1',
                recordedAt: '2026-09-24T00:00:00.000Z',
                subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
              });
              throw new Error('injected failure after acknowledgment insert');
            }),
          ),
        );
      } catch (cause) {
        failed = cause instanceof Error;
      }
      return Effect.runPromise(records.readAcknowledgment('ack-rolled-back'));
    });

    expect(failed).toBe(true);
    expect(stored).toBeNull();
  });

  it('reads a committed acknowledgment after the database scope is released and opened again', async () => {
    const databasePath = createDatabasePath();
    await withRecords(databasePath, async ({ resource, records }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            records.recordAcknowledgment(context, {
              id: 'ack-durable',
              humanId: 'human-1',
              recordedAt: '2026-09-24T00:00:00.000Z',
              subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
            });
          }),
        ),
      );
    });

    const stored = await withRecords(databasePath, async ({ records }) =>
      Effect.runPromise(records.readAcknowledgment('ack-durable')),
    );

    expect(stored?.subjectDigest).toBe(declinedDigest);
    expect(stored?.humanId).toBe('human-1');
  });

  it('keeps both acknowledgments when two writes commit concurrently', async () => {
    const databasePath = createDatabasePath();
    const stored = await withRecords(databasePath, async ({ resource, records }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        Effect.all(
          [
            resource.write((context) =>
              Effect.sync(() => {
                records.recordAcknowledgment(
                  context,
                  acknowledgment('ack-concurrent-1', 'human-1', {
                    kind: 'setup_authority_disclosure',
                    explanationTextRevision: 'authority-explanation.v1',
                  }),
                );
              }),
            ),
            resource.write((context) =>
              Effect.sync(() => {
                records.recordAcknowledgment(context, {
                  id: 'ack-concurrent-2',
                  humanId: 'human-2',
                  recordedAt: '2026-09-24T00:00:00.000Z',
                  subject: { kind: 'recovery_codes_declined', enrollmentAttemptId: 'attempt-1' },
                });
              }),
            ),
          ],
          { concurrency: 2 },
        ),
      );
      return Effect.runPromise(records.listAcknowledgments('human-1'));
    });
    const second = await withRecords(databasePath, async ({ records }) =>
      Effect.runPromise(records.listAcknowledgments('human-2')),
    );

    expect(stored.map((record: AcknowledgmentRecord) => record.id)).toEqual(['ack-concurrent-1']);
    expect(second.map((record) => record.subjectDigest)).toEqual([declinedDigest]);
  });

  it('fails a read when a stored acknowledgment time is not a timestamp', async () => {
    const databasePath = createDatabasePath();
    const result = await withRecords(databasePath, async ({ resource, records }) => {
      await Effect.runPromise(installSchema(resource));
      await Effect.runPromise(
        resource.write((context) =>
          Effect.sync(() => {
            resource
              .writeTransaction(context)
              .execute(
                'INSERT INTO stendar_governance_acknowledgments (id, human_id, kind, subject_digest, recorded_at, audit_ordinal) VALUES (?, ?, ?, ?, ?, ?)',
                [
                  'ack-bad-time',
                  'human-1',
                  'setup_authority_disclosure',
                  disclosureDigest,
                  'not-a-time',
                  1,
                ],
              );
          }),
        ),
      );
      return Effect.runPromise(Effect.result(records.readAcknowledgment('ack-bad-time')));
    });

    expect(result._tag).toBe('Failure');
    if (result._tag === 'Failure') {
      expect(result.failure).toBeInstanceOf(GovernanceAcknowledgmentStateError);
    }
  });

  it('reads an acknowledgment committed before the writing process is killed', async () => {
    const databasePath = createDatabasePath();
    const child = spawnAcknowledgmentProcess(databasePath, 'commit');
    try {
      await waitForChildOutput(child, 'committed');
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
    } finally {
      stopChild(child);
    }

    const stored = await withRecords(databasePath, async ({ records }) =>
      Effect.runPromise(records.readAcknowledgment('ack-process')),
    );

    expect(stored?.subjectDigest).toBe(declinedDigest);
  }, 30_000);

  it('leaves no acknowledgment when the writing process is killed before commit', async () => {
    const databasePath = createDatabasePath();
    const child = spawnAcknowledgmentProcess(databasePath, 'hold');
    try {
      await waitForChildOutput(child, 'holding');
      child.kill('SIGKILL');
      await new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
      });
    } finally {
      stopChild(child);
    }

    const stored = await withRecords(databasePath, async ({ records }) =>
      Effect.runPromise(records.readAcknowledgment('ack-process')),
    );

    expect(stored).toBeNull();
  }, 30_000);
});
