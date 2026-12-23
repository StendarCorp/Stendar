import { describe, expect, it } from 'vitest';
import {
  decideSqliteFiles,
  type SqliteFileEntry,
} from '../../src/adapters/owner-restricted-sqlite.js';

const files = [
  { role: 'database', path: 'product.sqlite' },
  { role: 'log', path: 'product.sqlite-wal' },
  { role: 'index', path: 'product.sqlite-shm' },
  { role: 'journal', path: 'product.sqlite-journal' },
] as const;

type Place = Omit<SqliteFileEntry, 'path' | 'role'>;

const placesOf = (own: string, earlier: readonly string[]): readonly (Place | undefined)[] => {
  const plain = { isRealFile: true, isOwned: true, identity: own, names: 1n, size: 1n };
  return [
    undefined,
    plain,
    { ...plain, size: 0n },
    { ...plain, names: 2n },
    { ...plain, isOwned: false },
    { ...plain, isRealFile: false },
    ...earlier.flatMap((identity) => [
      { ...plain, identity, names: 2n },
      { ...plain, identity },
    ]),
  ];
};

const everySet = files.reduce<readonly (readonly SqliteFileEntry[])[]>(
  (sets, file, index) => {
    const earlier = files.slice(0, index).map(({ path }) => path);
    return sets.flatMap((set) =>
      placesOf(file.path, earlier).map((place) =>
        place === undefined ? set : [...set, { ...file, ...place }],
      ),
    );
  },
  [[]],
);

const isPlain = ({ isRealFile, isOwned }: SqliteFileEntry): boolean => isRealFile && isOwned;
const areSeparate = (set: readonly SqliteFileEntry[]): boolean =>
  set.every((one) => set.every((other) => one === other || one.identity !== other.identity));
const isSafe = (set: readonly SqliteFileEntry[]): boolean =>
  set.every(isPlain) &&
  areSeparate(set) &&
  set.every(({ role, names }) => role !== 'index' || names === 1n);

const holds = {
  not_a_real_file: ({ isRealFile }: SqliteFileEntry) => !isRealFile,
  owned_by_another_user: ({ isOwned }: SqliteFileEntry) => !isOwned,
  same_file_as_another: (entry: SqliteFileEntry, set: readonly SqliteFileEntry[]) =>
    set.some((other) => other !== entry && other.identity === entry.identity),
  second_name: ({ role, names }: SqliteFileEntry) => role === 'index' && names > 1n,
};

describe('the decision over a set of SQLite files', () => {
  it('counts one identity with a single hard link as the same file', () => {
    const mounted = files.map((file) => ({
      ...file,
      isRealFile: true,
      isOwned: true,
      identity: file.role === 'index' ? 'product.sqlite' : file.path,
      names: 1n,
      size: 1n,
    }));

    expect(decideSqliteFiles(mounted)).toMatchObject({
      kind: 'unsafe',
      refusal: { path: 'product.sqlite-shm', fault: 'same_file_as_another' },
    });
  });

  it('lets a database be read only when every present file is real, owned and separate', () => {
    const wrong = everySet.filter((set) => {
      const database = set.find(({ role }) => role === 'database');
      const { kind } = decideSqliteFiles(set);
      if (database === undefined) return kind !== 'absent';
      if (!isSafe(set)) return kind !== 'unsafe';
      return kind !== (database.size === 0n ? 'empty' : 'stored');
    });

    expect(everySet.length).toBe(6 * 8 * 10 * 12);
    expect(wrong).toEqual([]);
  });

  it('names a file that has the fault it names, and names one in every unsafe set', () => {
    const wrong = everySet.filter((set) => {
      const decision = decideSqliteFiles(set);
      const refusal = 'refusal' in decision ? decision.refusal : undefined;
      if (refusal === undefined) return !isSafe(set);
      const named = set.find(({ path }) => path === refusal.path);
      return named === undefined || !holds[refusal.fault](named, set);
    });

    expect(wrong).toEqual([]);
  });

  it('names the first log or journal that stands without a database', () => {
    const wrong = everySet.filter((set) => {
      const decision = decideSqliteFiles(set);
      return (
        decision.kind === 'absent' &&
        decision.blockedBy !== set.find(({ role }) => role === 'log' || role === 'journal')?.path
      );
    });

    expect(wrong).toEqual([]);
  });
});
