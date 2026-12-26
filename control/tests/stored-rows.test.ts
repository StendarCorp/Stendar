import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { countIs, storedColumn, storedRecord, StoredRows } from '@stendar/control/resources';

const nameOfRow = storedColumn('person', 'name', (name): string => {
  if (typeof name !== 'string') throw new TypeError('invalid name');
  return name;
});

const people = (...names: readonly unknown[]): StoredRows =>
  new StoredRows(names.map((name) => ({ name })));

describe('sealed stored rows', () => {
  it('show no column to code that does not decode them', () => {
    const row = people('Ada').first;
    expect(Object.values(row ?? {})).not.toContain('Ada');
    expect(inspect(row, { showHidden: true, depth: null })).not.toContain('Ada');
  });

  it.each([
    ['a row', people('Ada').first],
    ['a list of rows', people('Ada')],
  ])('refuse to write out %s, so a search of the text never misses a value', (_name, sealed) => {
    expect(() => JSON.stringify({ sealed })).toThrow(
      new TypeError('a stored row is written out only through its decoder'),
    );
  });

  it('never pass for equal without being decoded', () => {
    expect(people('Ada')).not.toEqual(people('Ada'));
    expect(people('Ada').first).not.toEqual(people('Ada').first);
  });

  it('refuse a decoder that hands the columns back as they are stored', () => {
    const asStored = storedRecord('person', (columns) => columns);
    expect(() => people('Ada').allOrNone(asStored)).toThrow(new TypeError('undecoded person'));
  });

  it('give every row or the error of the first row that cannot be read', () => {
    expect(people('Ada', 'Grace').allOrNone(nameOfRow)).toEqual(['Ada', 'Grace']);
    expect(() => people('Ada', 7, 'Grace').allOrNone(nameOfRow)).toThrow(
      new TypeError('invalid name'),
    );
  });

  it('read no row beyond a limit, a filter or the first match', () => {
    expect(people('Ada', 7).upTo(1).allOrNone(nameOfRow)).toEqual(['Ada']);
    expect(people('Ada', 7).some((row) => nameOfRow(row) === 'Ada')).toBe(true);
    const isText = storedColumn('person', 'name', (name) => typeof name === 'string');
    expect(people(7, 'Ada').where(isText).allOrNone(nameOfRow)).toEqual(['Ada']);
  });

  it('match a count only by the number that storage reports', () => {
    const matches = (...counts: readonly unknown[]): boolean =>
      new StoredRows(counts.map((count) => ({ count }))).only(countIs(1));
    expect(matches(1)).toBe(true);
    expect([matches(0), matches('1'), matches(1n), matches(true), matches(null)]).not.toContain(
      true,
    );
    expect(matches()).toBe(false);
  });

  it('decode an absent row as one without columns', () => {
    expect(() => people().only(nameOfRow)).toThrow(new TypeError('invalid name'));
    expect(people('Ada').only(nameOfRow)).toBe('Ada');
  });
});
