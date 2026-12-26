import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { matching } from '../../tests/matchers.js';
import {
  LIFECYCLE_PERSISTENCE_DEFINITIONS,
  readTrustedClockCheckpoint,
  type LifecyclePersistenceAccess,
} from '../src/lifecycle/assembly.js';
import {
  isObservedTrustedClockCheckpoint,
  observeTrustedTime,
  type ObservedTrustedClockCheckpoint,
} from '../src/lifecycle/index.js';
import { writeTrustedClockCheckpoint } from '../src/lifecycle/trusted-clock-checkpoint.js';
import {
  monotonicEpoch,
  StoredRows,
  type TransactionContext,
  type TrustedClockCheckpoint,
} from '../src/resources/index.js';

const withCheckpointDatabase = (test: (database: DatabaseSync) => void): void => {
  const database = new DatabaseSync(':memory:');
  try {
    for (const definition of LIFECYCLE_PERSISTENCE_DEFINITIONS) {
      database.exec(definition.createStatement);
    }
    test(database);
  } finally {
    database.close();
  }
};

const sqliteParameters = (parameters: readonly unknown[]): SQLInputValue[] =>
  parameters.map((parameter) => {
    if (typeof parameter === 'number' || typeof parameter === 'string') return parameter;
    throw new TypeError('invalid checkpoint SQL parameter');
  });

const inCheckpointWrite = (
  database: DatabaseSync,
  test: (write: (checkpoint: ObservedTrustedClockCheckpoint) => void) => void,
): void => {
  const context = Object.freeze({});
  const isActiveContext = (candidate: object): candidate is TransactionContext =>
    candidate === context && database.isTransaction;
  database.exec('BEGIN IMMEDIATE');
  try {
    if (!isActiveContext(context)) throw new Error('checkpoint transaction did not start');
    const statementIn = (candidate: TransactionContext, sql: string) => {
      if (!isActiveContext(candidate)) throw new Error('checkpoint transaction is inactive');
      return database.prepare(sql);
    };
    const access: Pick<LifecyclePersistenceAccess, 'execute' | 'queryRows'> = {
      execute: (candidate, sql, parameters = []) => {
        statementIn(candidate, sql).run(...sqliteParameters(parameters));
      },
      queryRows: (candidate, sql, parameters = []) =>
        new StoredRows(candidate, statementIn(candidate, sql).all(...sqliteParameters(parameters))),
    };
    const previous = readTrustedClockCheckpoint(context, { access });
    test((checkpoint) => writeTrustedClockCheckpoint(context, { access, checkpoint, previous }));
    database.exec('COMMIT');
  } finally {
    if (database.isTransaction) database.exec('ROLLBACK');
  }
};

const seedCheckpoint = (
  database: DatabaseSync,
  checkpoint: TrustedClockCheckpoint,
  discontinuityCount: number,
): void => {
  database
    .prepare(
      'INSERT INTO stendar_lifecycle_trusted_time_checkpoints (singleton, wall_clock_milliseconds, monotonic_milliseconds, monotonic_epoch, status, last_trusted_wall_clock_milliseconds, discontinuity_count) VALUES (1, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      checkpoint.wallClockMilliseconds,
      checkpoint.monotonicMilliseconds,
      checkpoint.monotonicEpoch,
      checkpoint.status,
      checkpoint.lastTrustedWallClockMilliseconds,
      discontinuityCount,
    );
};

const persistedCheckpoint = (database: DatabaseSync) =>
  database
    .prepare(
      'SELECT wall_clock_milliseconds AS wallClockMilliseconds, monotonic_milliseconds AS monotonicMilliseconds, monotonic_epoch AS monotonicEpoch, status, last_trusted_wall_clock_milliseconds AS lastTrustedWallClockMilliseconds, discontinuity_count AS discontinuityCount FROM stendar_lifecycle_trusted_time_checkpoints WHERE singleton = 1',
    )
    .get();

const startWall = Date.UTC(2026, 10, 3, 12);
const originalEpoch = monotonicEpoch('original-epoch');
const restartedEpoch = monotonicEpoch('restarted-epoch');
const initialCheckpoint = {
  wallClockMilliseconds: startWall,
  monotonicMilliseconds: 5_000,
  monotonicEpoch: originalEpoch,
  status: 'trusted',
  lastTrustedWallClockMilliseconds: startWall,
} satisfies TrustedClockCheckpoint;

describe('trusted clock checkpoint persistence', () => {
  const { checkpoint } = observeTrustedTime({
    previous: null,
    wallClockMilliseconds: 3_000,
    monotonicMilliseconds: 12,
    monotonicEpoch: monotonicEpoch('copy-epoch'),
  });

  it('persists the sealed checkpoint in SQLite', () => {
    withCheckpointDatabase((database) => {
      expect(isObservedTrustedClockCheckpoint(checkpoint)).toBe(true);

      inCheckpointWrite(database, (write) => write(checkpoint));

      expect(persistedCheckpoint(database)).toEqual({
        wallClockMilliseconds: 3_000,
        monotonicMilliseconds: 12,
        monotonicEpoch: 'copy-epoch',
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 3_000,
        discontinuityCount: 0,
      });
    });
  });

  it('rejects a spread copy of an observed checkpoint and leaves the SQLite row unchanged', () => {
    withCheckpointDatabase((database) => {
      seedCheckpoint(
        database,
        {
          wallClockMilliseconds: 4_000,
          monotonicMilliseconds: 15,
          monotonicEpoch: originalEpoch,
          status: 'trusted',
          lastTrustedWallClockMilliseconds: 4_000,
        },
        0,
      );
      const before = persistedCheckpoint(database);
      const copy = { ...checkpoint };

      expect(isObservedTrustedClockCheckpoint(copy)).toBe(false);
      inCheckpointWrite(database, (write) => {
        expect(() => write(copy)).toThrow(
          matching.objectContaining({
            constructor: TypeError,
            message: 'trusted clock checkpoint was not observed',
          }),
        );
      });

      expect(persistedCheckpoint(database)).toEqual(before);
    });
  });

  it('records matching progress of sixty seconds as continuous and one millisecond more as a resume, in the same row format', () => {
    withCheckpointDatabase((database) => {
      seedCheckpoint(database, initialCheckpoint, 0);
      const continuous = observeTrustedTime({
        previous: initialCheckpoint,
        wallClockMilliseconds: startWall + 60_000,
        monotonicMilliseconds: 65_000,
        monotonicEpoch: originalEpoch,
      });
      expect(continuous.sessionsAndChallengesValid).toBe(true);

      inCheckpointWrite(database, (write) => write(continuous.checkpoint));

      expect(persistedCheckpoint(database)).toEqual({
        wallClockMilliseconds: startWall + 60_000,
        monotonicMilliseconds: 65_000,
        monotonicEpoch: 'original-epoch',
        status: 'trusted',
        lastTrustedWallClockMilliseconds: startWall + 60_000,
        discontinuityCount: 0,
      });

      const resumed = observeTrustedTime({
        previous: continuous.checkpoint,
        wallClockMilliseconds: startWall + 120_001,
        monotonicMilliseconds: 125_001,
        monotonicEpoch: originalEpoch,
      });
      expect(resumed.sessionsAndChallengesValid).toBe(false);

      inCheckpointWrite(database, (write) => write(resumed.checkpoint));

      expect(persistedCheckpoint(database)).toEqual({
        wallClockMilliseconds: startWall + 120_001,
        monotonicMilliseconds: 125_001,
        monotonicEpoch: 'original-epoch',
        status: 'trusted',
        lastTrustedWallClockMilliseconds: startWall + 120_001,
        discontinuityCount: 1,
      });
    });
  });

  it('keeps a stored high-water mark when a later checkpoint write is lower', () => {
    withCheckpointDatabase((database) => {
      seedCheckpoint(
        database,
        {
          wallClockMilliseconds: 5_000,
          monotonicMilliseconds: 10,
          monotonicEpoch: originalEpoch,
          status: 'trusted',
          lastTrustedWallClockMilliseconds: 5_000,
        },
        0,
      );
      const { checkpoint: incoming } = observeTrustedTime({
        previous: null,
        wallClockMilliseconds: 1_000,
        monotonicMilliseconds: 20,
        monotonicEpoch: restartedEpoch,
      });

      inCheckpointWrite(database, (write) => write(incoming));

      expect(persistedCheckpoint(database)).toMatchObject({
        wallClockMilliseconds: 1_000,
        monotonicMilliseconds: 20,
        status: 'trusted',
        lastTrustedWallClockMilliseconds: 5_000,
      });
    });
  });

  it.each([
    {
      event: 'ordinary clock progress',
      storedWallOffset: 20_000,
      storedMonotonic: 25_000,
      discontinuityCount: 0,
    },
    {
      event: 'a host resume',
      storedWallOffset: 71_000,
      storedMonotonic: 76_000,
      discontinuityCount: 1,
    },
  ])(
    'keeps the newer trusted checkpoint and discontinuity count when an older trusted sample follows $event',
    ({ storedWallOffset, storedMonotonic, discontinuityCount }) => {
      withCheckpointDatabase((database) => {
        const stored = {
          wallClockMilliseconds: startWall + storedWallOffset,
          monotonicMilliseconds: storedMonotonic,
          monotonicEpoch: originalEpoch,
          status: 'trusted',
          lastTrustedWallClockMilliseconds: startWall + storedWallOffset,
        } satisfies TrustedClockCheckpoint;
        seedCheckpoint(database, stored, discontinuityCount);
        const { checkpoint: incoming } = observeTrustedTime({
          previous: initialCheckpoint,
          wallClockMilliseconds: startWall + 10_000,
          monotonicMilliseconds: 15_000,
          monotonicEpoch: originalEpoch,
        });
        expect(incoming.status).toBe('trusted');

        inCheckpointWrite(database, (write) => write(incoming));

        expect(persistedCheckpoint(database)).toEqual({ ...stored, discontinuityCount });
      });
    },
  );

  it('counts a transient wall clock jump observed only by an older overlapping refresh', () => {
    withCheckpointDatabase((database) => {
      seedCheckpoint(
        database,
        {
          wallClockMilliseconds: startWall + 20_000,
          monotonicMilliseconds: 25_000,
          monotonicEpoch: originalEpoch,
          status: 'trusted',
          lastTrustedWallClockMilliseconds: startWall + 20_000,
        },
        0,
      );
      const { checkpoint: incoming } = observeTrustedTime({
        previous: initialCheckpoint,
        wallClockMilliseconds: startWall + 15_000,
        monotonicMilliseconds: 15_000,
        monotonicEpoch: originalEpoch,
      });
      expect(persistedCheckpoint(database)).toMatchObject({ discontinuityCount: 0 });

      inCheckpointWrite(database, (write) => write(incoming));

      expect(persistedCheckpoint(database)).toEqual({
        wallClockMilliseconds: startWall + 15_000,
        monotonicMilliseconds: 15_000,
        monotonicEpoch: originalEpoch,
        status: 'clock_uncertain',
        lastTrustedWallClockMilliseconds: startWall + 20_000,
        discontinuityCount: 1,
      });
    });
  });

  it.each([
    {
      race: 'an older trusted sample follows a lasting or reverted wall jump',
      storedWallOffset: 25_000,
      storedMonotonic: 25_000,
      storedEpoch: originalEpoch,
      incomingOffset: 10_000,
      expectedWallOffset: 25_000,
      expectedMonotonic: 25_000,
    },
    {
      race: 'a newer trusted sample missed an intervening wall jump in its own epoch',
      storedWallOffset: 15_000,
      storedMonotonic: 15_000,
      storedEpoch: originalEpoch,
      incomingOffset: 20_000,
      expectedWallOffset: 20_000,
      expectedMonotonic: 25_000,
    },
    {
      race: 'a trusted sample from the previous epoch follows a restart',
      storedWallOffset: 10_000,
      storedMonotonic: 15_000,
      storedEpoch: restartedEpoch,
      incomingOffset: 20_000,
      expectedWallOffset: 10_000,
      expectedMonotonic: 15_000,
    },
  ])(
    'retains uncertainty, raises the high-water mark and records a second discontinuity when $race',
    ({
      storedWallOffset,
      storedMonotonic,
      storedEpoch,
      incomingOffset,
      expectedWallOffset,
      expectedMonotonic,
    }) => {
      withCheckpointDatabase((database) => {
        seedCheckpoint(
          database,
          {
            wallClockMilliseconds: startWall + storedWallOffset,
            monotonicMilliseconds: storedMonotonic,
            monotonicEpoch: storedEpoch,
            status: 'clock_uncertain',
            lastTrustedWallClockMilliseconds: startWall,
          },
          1,
        );
        const { checkpoint: incoming } = observeTrustedTime({
          previous: initialCheckpoint,
          wallClockMilliseconds: startWall + incomingOffset,
          monotonicMilliseconds: 5_000 + incomingOffset,
          monotonicEpoch: originalEpoch,
        });
        expect(incoming.status).toBe('trusted');
        expect(persistedCheckpoint(database)).toMatchObject({
          status: 'clock_uncertain',
          discontinuityCount: 1,
        });

        inCheckpointWrite(database, (write) => write(incoming));

        expect(persistedCheckpoint(database)).toEqual({
          wallClockMilliseconds: startWall + expectedWallOffset,
          monotonicMilliseconds: expectedMonotonic,
          monotonicEpoch: storedEpoch,
          status: 'clock_uncertain',
          lastTrustedWallClockMilliseconds: startWall + incomingOffset,
          discontinuityCount: 2,
        });
      });
    },
  );
});
