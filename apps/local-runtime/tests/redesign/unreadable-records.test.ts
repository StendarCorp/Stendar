import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ActionsStoredFactError } from '@stendar/control/actions';
import { RefusedValueError } from '@stendar/control/contracts';
import {
  attemptPart,
  attemptRead,
  damaged,
  makeUnreadableLog,
  StorageTransactionError,
  type StoredRow,
  StoredRows,
  type StoredRecordKind,
  type TransactionContext,
} from '@stendar/control/resources';
import {
  createDaemonLogger,
  createRuntimeLogger,
  daemonLogLayer,
} from '../../src/composition/daemon.js';
import { daemonLogs } from './daemon-logs.js';

const hour = 3_600_000;

const actionId = (index: number): string => `act_${index.toString(16).padStart(32, '0')}`;
const channelId = `mch_${'a'.repeat(32)}`;
const referenceId = `mrf_${'b'.repeat(32)}`;

const unreadablePlan =
  'the plan of an action cannot be read, so nothing offers to decide it and it does not start';
const unreadableAction =
  'an action cannot be read, so nothing offers to decide it and it does not start';
const unreadableDelivery =
  'the delivery of a Telegram message cannot be read, so the message is not sent again';
const more = 'more stored records cannot be read than this log names';

type Row = readonly [record: StoredRecordKind, columns: Readonly<Record<string, unknown>>];

const newContext = (): TransactionContext => Object.freeze({}) as TransactionContext;

const fine = 'fine';
const damage = 7;

const recordedLog = () => {
  const logs = daemonLogs();
  const clock = { now: 0 };
  const log = makeUnreadableLog(() => clock.now);
  const during = (reads: (context: TransactionContext) => void): Promise<void> => {
    const context = newContext();
    reads(context);
    return Effect.runPromise(Effect.provide(log(context), logs.layer));
  };
  const transaction = (rows: readonly Row[]): Promise<void> =>
    during((context) => {
      for (const [record, columns] of rows) {
        new StoredRows(context, [columns]).each((row) => row.column(record, 'value', z.string()));
      }
    });
  return { during, transaction, clock, entries: logs.entries };
};

const plan = (index: number, value: unknown = damage): Row => [
  'plan',
  { action_id: actionId(index), value },
];
const plans = (count: number, first = 0): readonly Row[] =>
  Array.from({ length: count }, (_, index) => plan(first + index));

const line = (message: string, context: Readonly<Record<string, string>>) => ({
  level: 'warn',
  message,
  context: { ...context, error: 'StoredFactError' },
});
const planLine = (index: number) => line(unreadablePlan, { actionId: actionId(index) });
const planLines = (count: number, first = 0) =>
  Array.from({ length: count }, (_, index) => planLine(first + index));
const moreLine = { level: 'warn', message: more, context: {} };

describe('the log of stored records that cannot be read', () => {
  it.each([
    { what: 'the name of a record', rows: plans(1), lines: 1 },
    { what: 'the line about more records', rows: plans(101), lines: 101 },
  ])('writes $what again when the log broke on it, and then once', async ({ rows, lines }) => {
    const written: string[] = [];
    let tries = 0;
    const breaking = daemonLogLayer(
      createRuntimeLogger((_level, line) => {
        tries += 1;
        if (tries === lines) throw new Error('the log is full');
        written.push(line);
      }),
      () => undefined,
    );
    const log = makeUnreadableLog(() => 0);

    for (let turn = 0; turn < 3; turn += 1) {
      const context = newContext();
      for (const [record, columns] of rows) {
        new StoredRows(context, [columns]).each((row) => row.column(record, 'value', z.string()));
      }
      await Effect.runPromiseExit(Effect.provide(log(context), breaking));
    }

    expect(written).toHaveLength(lines);
    expect(tries).toBe(lines + 1);
  });

  it('names a record again when its line did not reach the log file, and then once', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'stendar-unreadable-records-'));
    const file = path.join(directory, 'daemon.log');
    writeFileSync(file, '');
    const readOnly = openSync(file, 'r');
    const writable = openSync(file, 'a');
    try {
      const logTo = (descriptor: number) =>
        daemonLogLayer(
          createDaemonLogger({ env: {}, platform: process.platform, descriptor }),
          () => undefined,
        );
      const log = makeUnreadableLog(() => 0);

      for (const descriptor of [readOnly, writable, writable]) {
        const context = newContext();
        const [record, columns] = plan(1);
        new StoredRows(context, [columns]).each((row) => row.column(record, 'value', z.string()));
        await Effect.runPromise(Effect.provide(log(context), logTo(descriptor)));
      }
    } finally {
      closeSync(readOnly);
      closeSync(writable);
    }

    const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
    rmSync(directory, { recursive: true });
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      msg: unreadablePlan,
      context: { actionId: actionId(1) },
    });
  });

  it('waits a minute after a log that took long to lose a line, so that it cannot hold up every transaction', async () => {
    const clock = { now: 0 };
    let tries = 0;
    const stuck = daemonLogLayer(
      createRuntimeLogger(() => {
        tries += 1;
        clock.now += 1_000;
        return 'lost';
      }),
      () => undefined,
    );
    const log = makeUnreadableLog(() => clock.now);
    const transaction = async () => {
      const context = newContext();
      for (const [record, columns] of plans(10)) {
        new StoredRows(context, [columns]).each((row) => row.column(record, 'value', z.string()));
      }
      await Effect.runPromise(Effect.provide(log(context), stuck));
    };

    for (let turn = 0; turn < 10; turn += 1) await transaction();
    expect(tries).toBe(1);
    clock.now += 60_000;
    await transaction();

    expect(tries).toBe(2);
  });

  it('names a damaged record once in an hour, and once more when an hour has passed', async () => {
    const { transaction, clock, entries } = recordedLog();

    for (let turn = 0; turn < 60; turn += 1) {
      await transaction([plan(1)]);
      clock.now += 1_000;
    }
    clock.now = hour - 1;
    await transaction([plan(1)]);
    expect(entries).toEqual([planLine(1)]);
    clock.now = hour;
    await transaction([plan(1)]);
    await transaction([plan(1)]);

    expect(entries).toEqual([planLine(1), planLine(1)]);
  });

  it('names a damaged record once when one transaction reads it more than once', async () => {
    const { transaction, entries } = recordedLog();

    await transaction([plan(1), plan(1), plan(1)]);

    expect(entries).toEqual([planLine(1)]);
  });

  it('writes nothing about records that can be read', async () => {
    const { transaction, entries } = recordedLog();

    await transaction([plan(1, fine), plan(2, fine)]);

    expect(entries).toEqual([]);
  });

  it('names a damaged record whichever readable ones the same transaction reads', async () => {
    const { transaction, entries } = recordedLog();

    for (let turn = 0; turn < 60; turn += 1) {
      await transaction([plan(1), plan(1, fine), plan(2, fine), plan(2)]);
    }

    expect(entries).toEqual([planLine(1), planLine(2)]);
  });

  it('names one record once for each kind that it is read as', async () => {
    const { transaction, entries } = recordedLog();
    const columns = { action_id: actionId(1), value: damage };

    for (let turn = 0; turn < 60; turn += 1) {
      await transaction([
        ['plan', columns],
        ['action', columns],
      ]);
    }

    expect(entries).toEqual([planLine(1), line(unreadableAction, { actionId: actionId(1) })]);
  });

  it('names both of two damaged rows of one chat', async () => {
    const { transaction, entries } = recordedLog();
    const deliveries: readonly Row[] = ['first', 'second'].map((subject) => [
      'delivery',
      { channel_id: channelId, subject, value: damage },
    ]);

    for (let turn = 0; turn < 60; turn += 1) await transaction(deliveries);

    expect(entries).toEqual([
      line(unreadableDelivery, { channelId }),
      line(unreadableDelivery, { channelId }),
    ]);
  });

  it('names an action once for one kind of record, however else that record is damaged later', async () => {
    const { transaction, entries } = recordedLog();

    await transaction([plan(1, 7)]);
    await transaction([plan(1, 8)]);

    expect(entries).toEqual([planLine(1)]);
  });

  it('names a hundred of sixteen hundred, and says in one line that there are more', async () => {
    const { transaction, clock, entries } = recordedLog();

    for (let turn = 0; turn < 90; turn += 1) {
      await transaction(plans(1_600));
      clock.now += 1_000;
    }

    expect(entries).toEqual([...planLines(100), moreLine]);
  });

  it('names a hundred of a kind however many of another kind it named', async () => {
    const { transaction, entries } = recordedLog();
    await transaction(plans(101));
    entries.splice(0);

    await transaction(
      Array.from({ length: 101 }, (_, index) => [
        'action',
        { action_id: actionId(index), value: damage },
      ]),
    );

    expect(entries).toEqual([
      ...Array.from({ length: 100 }, (_, index) =>
        line(unreadableAction, { actionId: actionId(index) }),
      ),
      moreLine,
    ]);
  });

  it('names a new one, and says again that there are more, only once an hour has passed', async () => {
    const { transaction, clock, entries } = recordedLog();
    await transaction(plans(101));
    entries.splice(0);

    clock.now = hour - 1;
    await transaction(plans(101, 200));
    expect(entries).toEqual([]);
    clock.now = hour;
    await transaction(plans(101, 200));

    expect(entries).toEqual([...planLines(100, 200), moreLine]);
  });

  it.each([
    ['button', { channel_id: channelId }, { channelId }],
    [
      'button',
      { reference_id: referenceId, channel_id: channelId, action_id: actionId(1) },
      { actionId: actionId(1), channelId, referenceId },
    ],
    ['stop record', { human_id: 'human-1' }, {}],
    ['stop permission', { grant_id: `egr_${'a'.repeat(32)}` }, {}],
    ['stop', { ordinal: 17 }, {}],
    ['stop', { action_id: `${actionId(1)} and more` }, {}],
    ['stop', { action_id: actionId(1) }, { actionId: actionId(1) }],
  ] as const)(
    'names a damaged %s with %o by its identifiers and nothing else that it holds',
    async (record, columns, context) => {
      const { transaction, entries } = recordedLog();

      await transaction([[record, { ...columns, value: damage }]]);

      expect(entries.map((entry) => entry.context)).toEqual([
        { ...context, error: 'StoredFactError' },
      ]);
    },
  );

  it('names what the reader knows about a damaged record whose own row does not say it', async () => {
    const { during, entries } = recordedLog();
    const planOf = (row: StoredRow) => row.column('plan', 'value', z.string());

    await during((context) => {
      attemptRead(
        () => planOf(new StoredRows(context, [{ channel_id: channelId, value: damage }]).only),
        { actionId: actionId(1), channelId: `mch_${'c'.repeat(32)}` },
      );
    });

    expect(entries).toEqual([line(unreadablePlan, { actionId: actionId(1), channelId })]);
  });
});

describe('what counts as a stored record that cannot be read', () => {
  const failWith = (cause: unknown) => () => {
    throw cause;
  };

  it.each([
    ['a failed check of a stored fact', new ActionsStoredFactError({ fact: 'plan', id: 'id' })],
    ['a stored value of another shape', z.string().safeParse(1).error],
    ['a stored value that its reader refuses', new RefusedValueError('invalid size')],
    ['stored text that is no JSON', new SyntaxError('unexpected end')],
  ])('is %s, met while its row is decoded', async (_name, cause) => {
    const { during, entries } = recordedLog();

    await during((context) => {
      const [read] = new StoredRows(context, [{ action_id: actionId(1) }]).each((row) =>
        row.decode('plan', failWith(cause)),
      );
      expect(read).toMatchObject({ kind: 'unreadable', subject: { actionId: actionId(1) } });
    });

    expect(entries).toMatchObject([
      { message: unreadablePlan, context: { actionId: actionId(1) } },
    ]);
  });

  it('is a record that contradicts the other records of its transaction', async () => {
    const { during, entries } = recordedLog();

    await during((context) => {
      const contradiction = new ActionsStoredFactError({ fact: 'plan', id: actionId(1) });
      const read = attemptRead(
        failWith(damaged(context, 'plan', contradiction, { actionId: actionId(1) })),
      );
      expect(read).toMatchObject({ kind: 'unreadable', subject: { actionId: actionId(1) } });
    });

    expect(entries).toMatchObject([
      { message: unreadablePlan, context: { actionId: actionId(1) } },
    ]);
  });

  it.each([
    [
      'a storage failure',
      new StorageTransactionError({
        kind: 'operation-failed',
        cause: new Error('the disk is gone'),
      }),
    ],
    ['a mistake in the program', new TypeError('cannot read properties of undefined')],
    ['a value outside its range', new RangeError('invalid time value')],
    ['anything that is no error', 'damaged'],
  ])('is never %s, which goes on as it is and writes no line', async (_name, cause) => {
    const { during, entries } = recordedLog();
    let caught: unknown;

    await during(() => {
      try {
        attemptRead(failWith(cause), { actionId: actionId(1) });
      } catch (thrown) {
        caught = thrown;
      }
    });

    expect(caught).toBe(cause);
    expect(entries).toEqual([]);
  });

  it('is a part that the storage failed to give, named once, while the failure itself stays a storage failure', async () => {
    const { during, entries } = recordedLog();
    const failure = new StorageTransactionError({
      kind: 'operation-failed',
      cause: new Error('the disk is gone'),
    });
    let caught: unknown;

    await during((context) => {
      const reads = [1, 2].map(() => attemptPart(context, 'stop permission', failWith(failure)));
      expect(reads).toMatchObject([
        { kind: 'unreadable', subject: {} },
        { kind: 'unreadable', subject: {} },
      ]);
      try {
        attemptRead(failWith(failure));
      } catch (thrown) {
        caught = thrown;
      }
    });

    expect(caught).toBe(failure);
    expect(entries).toEqual([
      {
        level: 'warn',
        message: 'a permission to stop or resume cannot be read, so it allows nothing',
        context: { error: 'StorageTransactionError', errorCause: 'Error' },
      },
    ]);
  });
});
