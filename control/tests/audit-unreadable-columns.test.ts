import { Effect, Exit } from 'effect';
import { describe, expect, it } from 'vitest';
import {
  appendAuditRecord,
  AUDIT_PERSISTENCE_DEFINITIONS,
  makeAuditPersistence,
} from '@stendar/control/audit/assembly';
import { openSqliteTestDatabase } from './support/sqlite-test-database.js';
import { watchedAccess, withColumns, type Answers } from './support/watched-rows.js';

const checked = 'SELECT rowid AS place, id, ordinal';
const listed = 'SELECT id, ordinal';
const noChain: Answers = [['SELECT next_ordinal, head_hash', () => []]];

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

const whole = { id: 'audit-1', ordinal: 1 };

const damagedColumns: readonly {
  readonly column: string;
  readonly record: { readonly id?: string; readonly ordinal: number };
}[] = [
  { column: 'id', record: { ordinal: 1 } },
  ...[
    'ordinal',
    'kind',
    'evidence_json',
    'subject_credential_ids_json',
    'actor_id',
    'event_type',
    'recorded_at',
    'scope',
    'record_hash',
    'previous_hash',
  ].map((column) => ({ column, record: whole })),
];

const damaged = (column: string) => withColumns({ [column]: Buffer.from([0x80]) });

describe('an audit record with a column that cannot be read', () => {
  it.each(damagedColumns)(
    'breaks the check of the chain at the record when $column is damaged, with the end of the chain or without it',
    async ({ column, record }) => {
      for (const end of [[], noChain]) {
        expect(
          await askAudit([...end, [checked, damaged(column)]], ({ verify }) => verify()),
        ).toMatchObject(
          Exit.succeed({
            ok: false,
            checkedRecords: 1,
            firstBreak: { kind: 'modified-record', expectedOrdinal: 1, record },
          }),
        );
      }
    },
  );

  it.each(damagedColumns)(
    'ends a read of the chain with the record it stands in when $column is damaged',
    async ({ column, record }) => {
      expect(
        await askAudit([[listed, damaged(column)]], ({ readChain }) =>
          readChain({ afterOrdinal: 0, limit: 1 }),
        ),
      ).toMatchObject({
        cause: { reasons: [{ _tag: 'Fail', error: { _tag: 'AuditStateError', record } }] },
      });
    },
  );
});
