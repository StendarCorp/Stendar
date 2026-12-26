import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ActionsStoredFactError } from '@stendar/control/actions';
import {
  attemptRead,
  makeUnreadableLog,
  StorageTransactionError,
  StoredFactError,
  type TransactionContext,
} from '@stendar/control/resources';
import { daemonLogs } from './daemon-logs.js';

const actionId = (index: number): string => `act_${index.toString(16).padStart(32, '0')}`;

const damaged = new StoredFactError({ message: 'damaged' });
const failWith = (cause: unknown) => () => {
  throw cause;
};
const damage = failWith(damaged);
const fine = () => 'fine';

const unreadablePlan =
  'the plan of an action cannot be read, so nothing offers to decide it and it does not start';
const more = 'more stored records cannot be read than this log names';

type Fact = Parameters<typeof attemptRead>[1];
type Read = readonly [fact: Fact, id: string, read: () => unknown];

const newContext = (): TransactionContext => Object.freeze({}) as TransactionContext;

const recordedLog = () => {
  const logs = daemonLogs();
  const clock = { now: 0 };
  const log = makeUnreadableLog(() => clock.now);
  const transaction = (reads: readonly Read[]): Promise<void> => {
    const context = newContext();
    for (const [fact, id, read] of reads) attemptRead(context, fact, id, read);
    return Effect.runPromise(Effect.provide(log(context), logs.layer));
  };
  return { transaction, clock, entries: logs.entries };
};

const planLine = (index: number) => ({
  level: 'warn',
  message: unreadablePlan,
  context: { actionId: actionId(index), error: 'StoredFactError' },
});
const moreLine = { level: 'warn', message: more, context: {} };

const plans = (count: number, first = 0): readonly Read[] =>
  Array.from({ length: count }, (_, index) => ['plan', actionId(first + index), damage] as const);

describe('the log of stored records that cannot be read', () => {
  it('names one once over sixty passes, and once more only after it was read in between', async () => {
    const { transaction, entries } = recordedLog();
    const pass = (read: () => unknown) => transaction([['plan', actionId(1), read]]);

    for (let turn = 0; turn < 60; turn += 1) await pass(damage);
    expect(entries).toEqual([planLine(1)]);
    await pass(fine);
    expect(entries).toEqual([planLine(1)]);
    for (let turn = 0; turn < 60; turn += 1) await pass(damage);

    expect(entries).toEqual([planLine(1), planLine(1)]);
  });

  it('does not repeat a line because another fact about the same action is read each time', async () => {
    const { transaction, entries } = recordedLog();

    for (let turn = 0; turn < 60; turn += 1) {
      await transaction([
        ['proposal', actionId(1), fine],
        ['plan', actionId(1), damage],
        ['stop', actionId(1), fine],
      ]);
    }

    expect(entries).toEqual([planLine(1)]);
  });

  it('keeps the failure of a fact that the same transaction read before or after it', async () => {
    const { transaction, entries } = recordedLog();

    for (let turn = 0; turn < 60; turn += 1) {
      await transaction([
        ['plan', actionId(1), damage],
        ['plan', actionId(1), fine],
        ['plan', actionId(2), fine],
        ['plan', actionId(2), damage],
      ]);
    }

    expect(entries).toEqual([planLine(1), planLine(2)]);
  });

  it('names a hundred of sixteen hundred, and says in one line that there are more', async () => {
    const { transaction, clock, entries } = recordedLog();

    for (let turn = 0; turn < 90; turn += 1) {
      await transaction(plans(1_600));
      clock.now += 1_000;
    }

    expect(entries).toEqual([
      ...Array.from({ length: 100 }, (_, index) => planLine(index)),
      moreLine,
    ]);
  });

  it('names a new one once a hundred named ones have not been met for more than a minute', async () => {
    const { transaction, clock, entries } = recordedLog();
    await transaction(plans(100));
    entries.splice(0);

    clock.now += 60_000;
    await transaction(plans(1, 200));
    expect(entries).toEqual([moreLine]);
    clock.now += 1;
    await transaction(plans(1, 200));

    expect(entries).toEqual([moreLine, planLine(200)]);
  });

  it('gives up the name that was not met for the longest time, and keeps the ones that are still met', async () => {
    const { transaction, clock, entries } = recordedLog();
    await transaction(plans(100));
    entries.splice(0);

    for (let turn = 0; turn < 90; turn += 1) {
      clock.now += 1_000;
      await transaction(plans(99, 1));
    }
    await transaction([...plans(99, 1), ...plans(1, 200)]);

    expect(entries).toEqual([planLine(200)]);
  });

  it('says again that there are more once a named one was read', async () => {
    const { transaction, entries } = recordedLog();
    await transaction(plans(101));
    entries.splice(0);

    await transaction([['plan', actionId(0), fine], ...plans(100, 1)]);
    await transaction(plans(100, 2));

    expect(entries).toEqual([planLine(100), moreLine]);
  });

  it.each([
    ['button', `mch_${'a'.repeat(32)}`, { channelId: `mch_${'a'.repeat(32)}` }],
    ['stop list', 'human-1', {}],
    ['stop permission', `egr_${'a'.repeat(32)}`, {}],
    ['stop', '17', {}],
    ['stop', actionId(1), { actionId: actionId(1) }],
  ] as const)('names %s %s by an identifier only when it is one', async (fact, id, context) => {
    const { transaction, entries } = recordedLog();

    await transaction([[fact, id, damage]]);

    expect(entries).toMatchObject([{ context: { ...context, error: 'StoredFactError' } }]);
    expect(Object.keys(entries[0]?.context ?? {})).toHaveLength(Object.keys(context).length + 1);
  });
});

describe('what counts as a stored record that cannot be read', () => {
  const read = (fact: Fact, cause: unknown) =>
    attemptRead(newContext(), fact, 'id', failWith(cause));
  const disk = new StorageTransactionError({
    kind: 'operation-failed',
    cause: new Error('the disk is gone'),
  });

  it.each([
    ['a failed check of a stored fact', new ActionsStoredFactError({ fact: 'plan', id: 'id' })],
    ['a stored value of another shape', z.string().safeParse(1).error],
    ['stored text that is no JSON', new SyntaxError('unexpected end')],
  ])('is %s', (_name, cause) => {
    expect(read('plan', cause)).toMatchObject({ kind: 'unreadable' });
  });

  it.each([
    ['a storage failure', disk],
    ['a mistake in the program', new TypeError('cannot read properties of undefined')],
    ['a value outside its range', new RangeError('invalid time value')],
    ['anything that is no error', 'damaged'],
  ])('is never %s, which goes on as it is', (_name, cause) => {
    let caught: unknown;
    try {
      read('plan', cause);
    } catch (thrown) {
      caught = thrown;
    }

    expect(caught).toBe(cause);
  });

  it('is a storage failure too in the list of emergency stops, which shows the rest', () => {
    expect(read('stop list', disk)).toMatchObject({ kind: 'unreadable' });
    expect(() => read('stop list', new TypeError('a mistake'))).toThrow(TypeError);
  });
});
