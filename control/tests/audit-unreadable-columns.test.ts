import { Cause, Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  appendAuditRecord,
  AUDIT_PERSISTENCE_DEFINITIONS,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import { openSqliteTestDatabase } from './support/sqlite-test-database.js';
import { watchedAccess, withUnreadable, type Answers } from './support/watched-rows.js';

const chain = 'SELECT next_ordinal, head_hash';
const records = 'SELECT id, ordinal';
const noChain: Answers = [[chain, () => []]];

const unreadable = (column: string) => new Error(`the column ${column} cannot be read`);
const crash = (column: string) => Exit.failCause(Cause.die(unreadable(column)));

const askAudit = <A, E>(
  answers: Answers,
  ask: (audit: ReturnType<typeof makeAuditPersistence>) => Effect.Effect<A, E>,
) =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const resource = yield* openSqliteTestDatabase(':memory:');
        const persistence = makeAuditPersistence({ resource, access: watchedAccess(resource) });
        yield* resource.write((context) =>
          Effect.sync(() => {
            for (const { createStatement } of AUDIT_PERSISTENCE_DEFINITIONS) {
              resource.writeTransaction(context).execute(createStatement);
            }
            appendAuditRecord(context, {
              persistence,
              record: {
                id: 'audit-1',
                recordedAt: '2026-09-24T12:00:00.000Z',
                scope: 'workspace',
                eventType: 'audit.observed',
                evidence: { marker: 'ok' },
                actorId: null,
              },
            });
          }),
        );
        return yield* Effect.exit(
          ask(makeAuditPersistence({ resource, access: watchedAccess(resource, answers) })),
        );
      }),
    ),
  );

const brokenAt = (record: { readonly id?: string; readonly ordinal: number }) =>
  Exit.succeed({
    ok: false,
    checkedRecords: 1,
    firstBreak: { kind: 'modified-record', expectedOrdinal: 1, record },
  });

const damagedRecord = { id: 'audit-1', ordinal: 1 };

const contents = [
  'kind',
  'evidence_json',
  'subject_credential_ids_json',
  'actor_id',
  'event_type',
  'recorded_at',
  'scope',
  'record_hash',
  'previous_hash',
];

const recordAnswers: readonly { readonly column: string; readonly answer: unknown }[] = [
  { column: 'id', answer: crash('id') },
  { column: 'ordinal', answer: crash('ordinal') },
  ...contents.map((column) => ({ column, answer: brokenAt(damagedRecord) })),
];

describe('an audit record or chain with a column that cannot be read', () => {
  it.each([
    { column: 'next_ordinal', answer: crash('next_ordinal') },
    { column: 'head_hash', answer: brokenAt({ ordinal: 1 }) },
  ])('gives the check of the chain its answer about $column', async ({ column, answer }) => {
    expect(await askAudit([[chain, withUnreadable([column])]], ({ verify }) => verify())).toEqual(
      answer,
    );
  });

  it.each(recordAnswers)(
    'gives the check of a record its answer about $column',
    async ({ column, answer }) => {
      expect(
        await askAudit([[records, withUnreadable([column])]], ({ verify }) => verify()),
      ).toEqual(answer);
    },
  );

  it.each(recordAnswers)(
    'gives the check of a record without a chain its answer about $column',
    async ({ column, answer }) => {
      expect(
        await askAudit([...noChain, [records, withUnreadable([column])]], ({ verify }) => verify()),
      ).toEqual(answer);
    },
  );

  it.each(contents)('names the record and the cause when %s ends a read', async (column) => {
    const exit = await askAudit([[records, withUnreadable([column])]], ({ readChain }) =>
      readChain({ afterOrdinal: 0, limit: 1 }),
    );
    expect(exit).toMatchObject({
      cause: {
        reasons: [
          {
            _tag: 'Fail',
            error: { _tag: 'AuditStateError', record: damagedRecord, cause: unreadable(column) },
          },
        ],
      },
    });
  });
});
