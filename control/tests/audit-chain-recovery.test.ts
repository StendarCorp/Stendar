import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';
import type { AuditRecordInput } from '@stendar/control/audit';
import {
  AUDIT_PERSISTENCE_DEFINITIONS,
  lastAuditedInstant,
  makeAuditPersistence,
  makeAuditService,
} from '@stendar/control/audit/assembly';
import { auditVerifyContract, makeAuditVerifyOperation } from '@stendar/control/audit/operations';
import { exportSignedAudit } from './support/audit-chain.js';
import { matching } from '../../tests/matchers.js';
import {
  openSqliteTestDatabase,
  type AlterableTestDatabase,
} from './support/sqlite-test-database.js';

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

const recordNamed = (id: string, scope = 'workspace-alpha'): AuditRecordInput => ({
  id,
  recordedAt: '2026-09-14T01:00:00.000Z',
  scope,
  actorId: null,
  eventType: 'action.accepted',
  evidence: { actionId: id },
});

const openStore = (resource: AlterableTestDatabase) => {
  const access = {
    queryRows: (
      context: Parameters<typeof resource.readTransaction>[0],
      sql: string,
      parameters: readonly unknown[] = [],
    ) => resource.readTransaction(context).queryRows(sql, parameters),
    execute: (
      context: Parameters<typeof resource.writeTransaction>[0],
      sql: string,
      parameters: readonly unknown[] = [],
    ) => resource.writeTransaction(context).execute(sql, parameters),
  };
  const persistence = makeAuditPersistence({ resource, access });
  const service = makeAuditService({ resource, persistence });
  return {
    resource,
    access,
    service,
    persistence,
    exported: (scope: string) => {
      const stateDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-audit-recovery-'));
      directories.push(stateDirectory);
      return exportSignedAudit({ resource, access, stateDirectory, scope });
    },
    append: (id: string, scope?: string) =>
      Effect.runPromise(service.appendInformational(recordNamed(id, scope))),
    verify: () => Effect.runPromise(service.verify()),
    read: async () =>
      (await Effect.runPromise(persistence.readChain({ afterOrdinal: 0, limit: 200 }))).map(
        ({ ordinal, eventType, evidence, previousHash, hash }) => ({
          ordinal,
          eventType,
          evidence,
          previousHash,
          hash,
        }),
      ),
    disclosed: async (workspaceId: string) =>
      Effect.runPromise(
        service.readDisclosed({
          profile: 'human-workspace',
          principal: { kind: 'human', workspaceId },
          afterOrdinal: 0,
          limit: 50,
        }),
      ),
  };
};

const withThreeRecords = <A>(use: (store: ReturnType<typeof openStore>) => Promise<A>) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'stendar-audit-recovery-'));
  directories.push(directory);
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(openSqliteTestDatabase(path.join(directory, 'product.sqlite')), (resource) =>
        Effect.promise(async () => {
          resource.alter((database) => {
            for (const { createStatement } of AUDIT_PERSISTENCE_DEFINITIONS) {
              database.exec(createStatement);
            }
          });
          const store = openStore(resource);
          for (const id of ['audit-1', 'audit-2', 'audit-3']) await store.append(id);
          return use(store);
        }),
      ),
    ),
  );
};

const change = ({ resource }: ReturnType<typeof openStore>, sql: string) => {
  resource.alter((database) => {
    database.exec(
      `PRAGMA ignore_check_constraints = ON; ${sql}; PRAGMA ignore_check_constraints = OFF`,
    );
  });
};

const numbersStored = ({ resource }: ReturnType<typeof openStore>): readonly unknown[] =>
  resource.alter((database) =>
    database
      .prepare('SELECT ordinal FROM stendar_audit_records NOT INDEXED ORDER BY rowid')
      .pluck()
      .all(),
  );

const OTHER_HASH = 'f'.repeat(64);

const DAMAGED_ENDS = [
  {
    end: 'the number cannot be read',
    sql: "UPDATE stendar_audit_chain_state SET next_ordinal = 'garbage'",
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 0, lastRecord: 'as-named' },
    held: { nextOrdinal: { unreadable: 'text' } },
  },
  {
    end: 'the hash cannot be read',
    sql: "UPDATE stendar_audit_chain_state SET head_hash = x'80'",
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 'unknown', lastRecord: 'unknown' },
    held: { nextOrdinal: 4, headHash: { unreadable: 'bytes' } },
  },
  {
    end: 'the hash is gone',
    sql: 'UPDATE stendar_audit_chain_state SET head_hash = NULL',
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 'unknown', lastRecord: 'unknown' },
    held: { nextOrdinal: 4, headHash: null },
  },
  {
    end: 'the hash is another one',
    sql: `UPDATE stendar_audit_chain_state SET head_hash = '${OTHER_HASH}'`,
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 'unknown', lastRecord: 'not-as-named' },
    held: { nextOrdinal: 4, headHash: OTHER_HASH },
  },
  {
    end: 'the number is taken',
    sql: 'UPDATE stendar_audit_chain_state SET next_ordinal = 2',
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 0, lastRecord: 'as-named' },
    held: { nextOrdinal: 2 },
  },
  {
    end: 'the number is too high',
    sql: 'UPDATE stendar_audit_chain_state SET next_ordinal = 900',
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 0, lastRecord: 'as-named' },
    held: { nextOrdinal: 900 },
  },
  {
    end: 'neither can be read',
    sql: "UPDATE stendar_audit_chain_state SET next_ordinal = 'garbage', head_hash = 'garbage'",
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 'unknown', lastRecord: 'unknown' },
    held: { nextOrdinal: { unreadable: 'text' }, headHash: { unreadable: 'text' } },
  },
  {
    end: 'it is that of an earlier time',
    sql: `UPDATE stendar_audit_chain_state SET next_ordinal = 3, head_hash = (SELECT record_hash FROM stendar_audit_records WHERE ordinal = 2)`,
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 'unknown', lastRecord: 'not-as-named' },
    held: { nextOrdinal: 3 },
  },
  {
    end: 'it is missing',
    sql: 'DELETE FROM stendar_audit_chain_state',
    before: 'unmatched-end',
    recovery: { recordOrdinal: 4, afterOrdinal: 3, missing: 'unknown', lastRecord: 'unknown' },
    held: null,
  },
  {
    end: 'the last two records are cut off',
    sql: 'DELETE FROM stendar_audit_records WHERE ordinal > 1',
    before: 'removed-record',
    recovery: { recordOrdinal: 4, afterOrdinal: 1, missing: 'unknown', lastRecord: 'not-as-named' },
    held: { nextOrdinal: 4 },
  },
  {
    end: 'every record is cut off',
    sql: 'DELETE FROM stendar_audit_records',
    before: 'removed-record',
    recovery: { recordOrdinal: 4, afterOrdinal: 0, missing: 'unknown', lastRecord: 'not-as-named' },
    held: { nextOrdinal: 4 },
  },
] as const;

describe('the audit record goes on after its end was damaged, and says so', () => {
  it.each(DAMAGED_ENDS)('$end', ({ sql, before, recovery, held }) =>
    withThreeRecords(async (store) => {
      change(store, sql);
      expect(await store.verify()).toMatchObject({
        ok: false,
        firstBreak: { kind: before, expectedOrdinal: recovery.afterOrdinal + 1 },
        recoveries: [],
      });

      await store.append('audit-4');
      await store.append('audit-5');

      const chain = await store.read();
      expect(await store.verify()).toEqual({
        ok: false,
        checkedRecords: recovery.afterOrdinal + 3,
        firstBreak: null,
        recoveries: [
          {
            record: {
              id: matching.stringMatching(/^audit-recovery-/u),
              ordinal: recovery.recordOrdinal,
            },
            afterOrdinal: recovery.afterOrdinal,
            missingRecords: recovery.missing,
            lastRecord: recovery.lastRecord,
          },
        ],
      });
      expect(chain.slice(-3)).toMatchObject([
        {
          ordinal: recovery.recordOrdinal,
          eventType: 'audit.chain-recovered',
          evidence: {
            chainStateHeld: held,
            continuesFrom:
              recovery.afterOrdinal === 0
                ? null
                : { ordinal: recovery.afterOrdinal, recordHash: chain.at(-4)?.hash },
            missingRecords: recovery.missing,
            lastRecord: recovery.lastRecord,
          },
        },
        { evidence: { actionId: 'audit-4' } },
        { evidence: { actionId: 'audit-5' } },
      ]);
    }),
  );

  it.each([
    ['its content is changed', "SET evidence_json = '{}'", 'modified-record', 3, 0],
    ['its hash is damaged', "SET record_hash = 'garbage'", 'modified-record', 3, 1],
    ['its number is text', "SET ordinal = 'garbage'", 'modified-record', 3, 0],
    ['its number leaves no room', 'SET ordinal = 9007199254740991', 'modified-record', 3, 0],
    ['its number is another one', 'SET ordinal = 40', 'modified-record', 3, 0],
  ] as const)(
    'goes on after a last record that is itself damaged, and still reports the break where it stands: %s',
    (_, sql, kind, expectedOrdinal, recoveries) =>
      withThreeRecords(async (store) => {
        change(store, `UPDATE stendar_audit_records ${sql} WHERE ordinal = 3`);
        await store.append('audit-4');
        await store.append('audit-5');

        const verified = await store.verify();
        expect(verified).toMatchObject({ ok: false, firstBreak: { kind, expectedOrdinal } });
        expect(verified.ok ? [] : verified.recoveries).toHaveLength(recoveries);
      }),
  );

  it.each([
    { indexed: 2, chain: [1, 2, 3, 4], verified: { ok: true, checkedRecords: 4 } },
    {
      indexed: 4,
      chain: [1, 2, 3, 5, 6],
      verified: { ok: false, firstBreak: null, recoveries: [{ afterOrdinal: 3 }] },
    },
  ])(
    'gives no number twice when the index of the numbers holds $indexed for record 3',
    ({ indexed, chain, verified }) =>
      withThreeRecords(async (store) => {
        store.resource.alter((database) => {
          database.unsafeMode(true);
          database.exec(`
            CREATE TABLE other AS SELECT CASE ordinal WHEN 3 THEN ${indexed} ELSE ordinal END AS ordinal FROM stendar_audit_records;
            CREATE INDEX other_ordinal ON other (ordinal);
            PRAGMA writable_schema = ON;
            UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'other_ordinal')
              WHERE name = 'sqlite_autoindex_stendar_audit_records_2';
            PRAGMA writable_schema = RESET;
          `);
        });

        await store.append('audit-4');

        expect(numbersStored(store)).toEqual(chain);
        expect(await store.verify()).toMatchObject(verified);
      }),
  );

  it('shows a repair to every workspace, in what a person reads and in a signed export', () =>
    withThreeRecords(async (store) => {
      change(store, 'DELETE FROM stendar_audit_records WHERE ordinal = 3');
      await store.append('audit-4', 'workspace-beta');

      const disclosed = await store.disclosed('workspace-alpha');
      expect(disclosed.records.map(({ ordinal }) => ordinal)).toEqual([1, 2, 4]);
      expect(disclosed.withheldRecords).toBe(1);

      const exported = await store.exported('workspace-alpha');
      expect(exported.lines.map(({ ordinal, eventType }) => [ordinal, eventType])).toEqual([
        [1, 'action.accepted'],
        [2, 'action.accepted'],
        [4, 'audit.chain-recovered'],
      ]);
    }));

  it.each([2 ** 52, 2 ** 52 - 1, 2 ** 53 - 1, 5, 0, -1])(
    'keeps recording, with the numbers it would have given anyway, after an earlier record reads as number %d',
    (number) =>
      withThreeRecords(async (store) => {
        change(store, `UPDATE stendar_audit_records SET ordinal = ${number} WHERE ordinal = 2`);
        for (const id of ['audit-4', 'audit-5', 'audit-6', 'audit-7']) await store.append(id);

        const numbers = store.resource.alter((database) =>
          database
            .prepare(
              "SELECT ordinal FROM stendar_audit_records WHERE event_type = 'action.accepted'",
            )
            .pluck()
            .all(),
        );
        expect(numbers).toEqual(
          matching.arrayContaining(
            number === 5 ? [1, 3, 4, 5, 7, 8, 9] : [1, 3, 4, 5, 6, 7, number],
          ),
        );
        expect((await store.verify()).ok).toBe(false);
      }),
  );

  it.each([
    'UPDATE stendar_audit_records SET ordinal = ordinal + 1 WHERE ordinal = (SELECT max(ordinal) FROM stendar_audit_records)',
    "DELETE FROM stendar_audit_records WHERE ordinal = (SELECT max(ordinal) - 1 FROM stendar_audit_records); UPDATE stendar_audit_chain_state SET head_hash = 'x'",
    'DELETE FROM stendar_audit_records WHERE ordinal >= (SELECT max(ordinal) - 1 FROM stendar_audit_records)',
    'DELETE FROM stendar_audit_chain_state',
  ])('keeps recording far beyond the usual numbers, and after %s', (sql) =>
    withThreeRecords(async (store) => {
      change(
        store,
        `UPDATE stendar_audit_records SET ordinal = ${2 ** 52} WHERE ordinal = 3; DELETE FROM stendar_audit_chain_state`,
      );
      for (const id of ['audit-4', 'audit-5', 'audit-6']) await store.append(id);
      change(store, sql);
      for (const id of ['audit-7', 'audit-8', 'audit-9']) await store.append(id);

      expect((await store.verify()).ok).toBe(false);
    }),
  );

  it.each([0, -1])(
    'refuses a page and an export of another workspace when the number of a repair reads as %d',
    (number) =>
      withThreeRecords(async (store) => {
        change(store, 'DELETE FROM stendar_audit_records WHERE ordinal > 1');
        await store.append('audit-4', 'workspace-beta');
        change(
          store,
          `UPDATE stendar_audit_records SET ordinal = ${number} WHERE event_type = 'audit.chain-recovered'`,
        );

        await expect(store.disclosed('workspace-alpha')).rejects.toThrow();
        await expect(store.exported('workspace-alpha')).rejects.toThrow();
        expect(await store.verify()).toMatchObject({ firstBreak: { kind: 'modified-record' } });
      }),
  );

  it('counts no lost record among those that an export withholds', () =>
    withThreeRecords(async (store) => {
      await store.append('audit-4', 'workspace-beta');
      change(store, 'DELETE FROM stendar_audit_records WHERE ordinal IN (2, 3)');
      await store.append('audit-5');

      expect(await store.exported('workspace-alpha')).toMatchObject({
        recordCount: 2,
        withheldRecords: 1,
      });
    }));

  it('keeps recording when the last record is gone from the table but not from the index of the numbers', () =>
    withThreeRecords(async (store) => {
      store.resource.alter((database) => {
        database.unsafeMode(true);
        database.exec(`
          CREATE TABLE other AS SELECT ordinal FROM stendar_audit_records;
          CREATE INDEX other_ordinal ON other (ordinal);
          DELETE FROM stendar_audit_records WHERE ordinal = 3;
          CREATE TABLE roots AS SELECT name, rootpage FROM sqlite_schema
            WHERE name IN ('other_ordinal', 'sqlite_autoindex_stendar_audit_records_2');
          PRAGMA writable_schema = ON;
          UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM roots WHERE roots.name <> sqlite_schema.name)
            WHERE name IN (SELECT name FROM roots);
          PRAGMA writable_schema = RESET;
        `);
      });

      await store.append('audit-4');
      await store.append('audit-5');

      expect(await store.verify()).toMatchObject({
        ok: false,
        recoveries: matching.arrayContaining([
          matching.objectContaining({ afterOrdinal: 2, missingRecords: 'unknown' }),
        ]),
      });
    }));

  it('goes on after the numbers of the first loss and its repair when they are lost too', () =>
    withThreeRecords(async (store) => {
      change(store, 'DELETE FROM stendar_audit_records WHERE ordinal > 1');
      await store.append('audit-4');
      expect(await store.verify()).toMatchObject({
        recoveries: [{ record: { ordinal: 4 }, afterOrdinal: 1, missingRecords: 'unknown' }],
      });
      change(store, 'DELETE FROM stendar_audit_records WHERE ordinal > 1');
      await store.append('audit-5');

      expect(await store.verify()).toMatchObject({
        firstBreak: null,
        recoveries: [{ record: { ordinal: 6 }, afterOrdinal: 1, missingRecords: 'unknown' }],
      });
    }));

  it.each([
    ['another number', 'SET ordinal = 40'],
    ['other content', "SET evidence_json = '{}'"],
  ])('does not vouch for a last record that has %s but still its old hash', (_, record) =>
    withThreeRecords(async (store) => {
      change(
        store,
        `UPDATE stendar_audit_records ${record} WHERE ordinal = 3; UPDATE stendar_audit_chain_state SET next_ordinal = 'garbage'`,
      );
      await store.append('audit-4');

      expect(await store.verify()).toMatchObject({
        recoveries: [
          { afterOrdinal: 'unknown', missingRecords: 'unknown', lastRecord: 'not-as-named' },
        ],
      });
    }),
  );

  it.each([
    ['its words are edited', `evidence_json = replace(evidence_json, ':4', ':5')`],
    ['its words cannot be read', "evidence_json = 'garbage'"],
    ['its type is another one', "event_type = 'audit.chain-recoverex'"],
    ['its id is another one', "id = 'another'"],
  ])('names a repair without believing it when %s, and holds it in every export', (_, damage) =>
    withThreeRecords(async (store) => {
      change(store, 'DELETE FROM stendar_audit_records WHERE ordinal > 1');
      await store.append('audit-4', 'workspace-beta');
      change(
        store,
        `UPDATE stendar_audit_records SET ${damage} WHERE ordinal = 4; UPDATE stendar_audit_records SET scope = 'other' WHERE ordinal = 1`,
      );

      expect(await store.verify()).toMatchObject({
        firstBreak: { kind: 'modified-record', expectedOrdinal: 1 },
        recoveries: [
          {
            record: { ordinal: 4 },
            afterOrdinal: 'unknown',
            missingRecords: 'unknown',
            lastRecord: 'unknown',
          },
        ],
      });
      const disclosed = await store.disclosed('workspace-alpha').catch(() => 'refused');
      expect(
        disclosed === 'refused' ||
          (typeof disclosed === 'object' && disclosed.records.some(({ ordinal }) => ordinal === 4)),
      ).toBe(true);
    }),
  );

  it.each([2 ** 52 - 1, 2 ** 53 - 1])(
    'gives the numbers after the last one that can be proven when the last record reads as %d and the end is gone',
    (number) =>
      withThreeRecords(async (store) => {
        change(
          store,
          `UPDATE stendar_audit_records SET ordinal = ${number} WHERE ordinal = 3; DELETE FROM stendar_audit_chain_state`,
        );
        for (const id of ['audit-4', 'audit-5', 'audit-6', 'audit-7', 'audit-8']) {
          await store.append(id);
        }

        expect(numbersStored(store)).toEqual([1, 2, number, 4, 5, 6, 7, 8, 9]);
        expect(await store.verify()).toMatchObject({
          firstBreak: { kind: 'modified-record', expectedOrdinal: 3 },
          recoveries: [
            {
              record: { ordinal: 4 },
              afterOrdinal: 'unknown',
              missingRecords: 'unknown',
              lastRecord: 'unknown',
            },
          ],
        });
      }),
  );

  it('takes two free numbers when the end has another hash and its number is that of an earlier record', () =>
    withThreeRecords(async (store) => {
      change(
        store,
        `UPDATE stendar_audit_records SET ordinal = 4 WHERE ordinal = 2; UPDATE stendar_audit_chain_state SET head_hash = '${OTHER_HASH}'`,
      );
      await store.append('audit-4');
      await store.append('audit-5');

      expect(numbersStored(store)).toEqual([1, 4, 3, 5, 6, 7]);
    }));

  it('takes the number that the end names after a last record that no longer fits its hash, up to 2^32 ahead', () =>
    withThreeRecords(async (store) => {
      const changeContent = (ordinal: number) => {
        change(
          store,
          `UPDATE stendar_audit_records SET evidence_json = '{}' WHERE ordinal = ${ordinal}`,
        );
      };
      const furthest = 3 + 2 ** 32;
      changeContent(3);
      change(store, `UPDATE stendar_audit_chain_state SET next_ordinal = ${furthest}`);
      await store.append('audit-4');
      expect(numbersStored(store)).toEqual([1, 2, 3, furthest]);

      changeContent(furthest);
      change(store, `UPDATE stendar_audit_chain_state SET next_ordinal = ${5 + 2 ** 32}`);
      await store.append('audit-5');
      expect(numbersStored(store)).toEqual([1, 2, 3, furthest, 5, 6]);
    }));

  it('says that lost records are unknown when the end is gone with them', () =>
    withThreeRecords(async (store) => {
      change(
        store,
        'DELETE FROM stendar_audit_records WHERE ordinal > 1; DELETE FROM stendar_audit_chain_state',
      );
      await store.append('audit-4');

      expect(numbersStored(store)).toEqual([1, 2, 3]);
      expect(await store.verify()).toEqual({
        ok: false,
        checkedRecords: 3,
        firstBreak: null,
        recoveries: [
          {
            record: { id: matching.stringMatching(/^audit-recovery-/u), ordinal: 2 },
            afterOrdinal: 1,
            missingRecords: 'unknown',
            lastRecord: 'unknown',
          },
        ],
      });
    }));

  it('starts an empty record with number 1 and no repair', () =>
    withThreeRecords(async (store) => {
      change(store, 'DELETE FROM stendar_audit_records; DELETE FROM stendar_audit_chain_state');
      await store.append('audit-4');

      expect(numbersStored(store)).toEqual([1]);
      expect(await store.verify()).toEqual({ ok: true, checkedRecords: 1 });
    }));

  it('finds a last record that fits its hash however many damaged ones follow it', () =>
    withThreeRecords(async (store) => {
      for (let number = 4; number <= 450; number += 1) await store.append(`audit-${number}`);
      change(
        store,
        "UPDATE stendar_audit_records SET evidence_json = '{}' WHERE ordinal > 7; DELETE FROM stendar_audit_chain_state",
      );
      await store.append('audit-451');

      expect(numbersStored(store).slice(-3)).toEqual([450, 451, 452]);
    }));

  it('reports a record that is stored in another place as a broken link, not as removed', () =>
    withThreeRecords(async (store) => {
      change(
        store,
        'CREATE TABLE moved AS SELECT * FROM stendar_audit_records WHERE ordinal = 2; DELETE FROM stendar_audit_records WHERE ordinal = 2; INSERT INTO stendar_audit_records SELECT * FROM moved',
      );

      expect(numbersStored(store)).toEqual([1, 3, 2]);
      expect(await store.verify()).toMatchObject({
        firstBreak: { kind: 'broken-link', expectedOrdinal: 2, record: { ordinal: 3 } },
      });
    }));

  it('reports numbers that were skipped after a record that was damaged then and is whole again', () =>
    withThreeRecords(async (store) => {
      const swapContent = (from: string, to: string) => {
        change(
          store,
          `UPDATE stendar_audit_records SET evidence_json = replace(evidence_json, '${from}', '${to}') WHERE ordinal = 3`,
        );
      };
      swapContent('audit-3', 'audit-x');
      change(store, 'UPDATE stendar_audit_chain_state SET next_ordinal = 9');
      await store.append('audit-4');
      swapContent('audit-x', 'audit-3');

      expect(numbersStored(store)).toEqual([1, 2, 3, 9]);
      expect(await store.verify()).toMatchObject({
        firstBreak: { kind: 'removed-record', expectedOrdinal: 4 },
      });
    }));

  it('gives the clock the time of the record that was stored last, whatever number an earlier one shows', () =>
    withThreeRecords(async (store) => {
      const instant = () =>
        Effect.runPromise(
          store.resource.read((context) =>
            Effect.sync(() => lastAuditedInstant(context, { access: store.access })),
          ),
        );
      change(
        store,
        "UPDATE stendar_audit_records SET recorded_at = '2026-09-14T01:00:0' || ordinal || '.000Z'",
      );
      expect(await instant()).toBe(Date.parse('2026-09-14T01:00:03.000Z'));

      change(
        store,
        'UPDATE stendar_audit_records SET ordinal = 9007199254740991 WHERE ordinal = 1',
      );
      expect(await instant()).toBe(Date.parse('2026-09-14T01:00:03.000Z'));

      change(store, 'DELETE FROM stendar_audit_records');
      expect(await instant()).toBeUndefined();
    }));

  it('answers within its size however many repairs there are, and says how many', () =>
    withThreeRecords(async (store) => {
      for (let repair = 1; repair <= 150; repair += 1) {
        change(store, 'UPDATE stendar_audit_chain_state SET next_ordinal = 90000');
        await store.append(`again-${repair}`);
      }

      const answer = await makeAuditVerifyOperation({ service: store.service }).handler(
        {},
        undefined,
      );
      expect(answer).toMatchObject({ kind: 'recovered', recoveryCount: 150 });
      expect(answer).toHaveProperty('recoveries.99.recordOrdinal', 302);
      expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(
        auditVerifyContract.access.sizeBounds.outputBytes,
      );
    }));
});
