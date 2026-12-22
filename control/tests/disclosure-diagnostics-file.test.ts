import type { ChildProcess } from 'node:child_process';
import {
  appendFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DisclosureDiagnosticSchema,
  type DisclosureDiagnostic,
} from '@stendar/control/contracts/domain-envelopes';
import {
  disclosureDiagnosticsLockPath,
  disclosureDiagnosticsPath,
} from '@stendar/control/lifecycle';
import {
  appendDisclosureDiagnostic,
  clearDisclosureDiagnostics,
  findDisclosureDiagnostic,
} from '@stendar/control/lifecycle/assembly';
import { matching } from '../../tests/matchers.js';
import { exitedProcess, neverAssignedPid, runningProcess } from '../../tests/processes.js';
import type { RecordedProcess } from '@stendar/control/resources/process-signal';

const disk = vi.hoisted(() => ({
  afterSync: (): void => undefined,
  beforeLink: (): void => undefined,
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    fsyncSync: (descriptor: number): void => {
      actual.fsyncSync(descriptor);
      disk.afterSync();
    },
    linkSync: (from: string, to: string): void => {
      disk.beforeLink();
      actual.linkSync(from, to);
    },
  };
});

const directories: string[] = [];
const holders: ChildProcess[] = [];

const stateDirectory = (): string => {
  const directory = mkdtempSync(path.join(tmpdir(), 'stendar-diagnostics-'));
  directories.push(directory);
  return directory;
};

const makeEachSyncTakeAMinute = (afterSync: () => void = () => undefined): void => {
  vi.useFakeTimers({ toFake: ['performance'] });
  disk.afterSync = () => {
    vi.advanceTimersByTime(60_000);
    afterSync();
  };
};

const failTheDiskAfterSyncs = (limit: number): void => {
  let syncs = 0;
  disk.afterSync = () => {
    syncs += 1;
    if (syncs > limit) throw new Error(`still trying after ${String(limit)} syncs`);
  };
};

afterEach(() => {
  disk.afterSync = () => undefined;
  disk.beforeLink = () => undefined;
  vi.useRealTimers();
  for (const holder of holders.splice(0)) holder.kill('SIGKILL');
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const runningHolder = async (): Promise<RecordedProcess> => {
  const { child, recorded } = await runningProcess();
  holders.push(child);
  return recorded;
};

const plantLock = (
  directory: string,
  holder: Pick<RecordedProcess, 'pid'> & Partial<Pick<RecordedProcess, 'startTime'>>,
  suffix = '',
): string => {
  const contents = `${JSON.stringify(holder)}\n`;
  writeFileSync(`${disclosureDiagnosticsLockPath(directory)}${suffix}`, contents, { mode: 0o600 });
  return contents;
};

const operations = {
  append: (directory: string) =>
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(9) }),
  clear: (directory: string) => clearDisclosureDiagnostics(directory),
} as const;

const recorded = (index: number): DisclosureDiagnostic =>
  DisclosureDiagnosticSchema.parse({
    revision: 'disclosure-diagnostic.v1',
    diagnosticReference: `diagnostic_${index.toString(16).padStart(32, '0')}`,
    operationId: 'identity.principals.list',
    contractVersion: 1,
    disclosureProfile: 'identity.principals.summary',
    outputDigest: 'a'.repeat(64),
    phase: 'secret-scan',
    fieldPaths: [['output', 'principals', 0, 'displayName']],
  });

const recordedEntries = (directory: string): readonly DisclosureDiagnostic[] =>
  readFileSync(disclosureDiagnosticsPath(directory), 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => DisclosureDiagnosticSchema.parse(JSON.parse(line)));

const clearFailure = (directory: string): unknown => {
  try {
    clearDisclosureDiagnostics(directory);
  } catch (cause) {
    return cause;
  }
  return undefined;
};

describe('local disclosure diagnostics file', () => {
  it('finds a recorded diagnostic by its reference', () => {
    const directory = stateDirectory();
    const entry = recorded(7);

    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: entry });

    expect(
      findDisclosureDiagnostic({
        stateDirectory: directory,
        diagnosticReference: entry.diagnosticReference,
      }),
    ).toEqual({ kind: 'found', diagnostic: entry });
  });

  it('keeps only the newest 1,000 diagnostics', () => {
    const directory = stateDirectory();
    const find = (index: number) =>
      findDisclosureDiagnostic({
        stateDirectory: directory,
        diagnosticReference: recorded(index).diagnosticReference,
      });

    for (let index = 0; index <= 1000; index += 1) {
      appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(index) });
    }

    expect(find(0)).toEqual({ kind: 'absent' });
    expect(find(1)).toEqual({ kind: 'found', diagnostic: recorded(1) });
    expect(find(1000)).toEqual({ kind: 'found', diagnostic: recorded(1000) });
  }, 30_000);

  it('leaves the diagnostics file readable and writable only by its owner, even over a wider existing file', () => {
    const directory = stateDirectory();
    writeFileSync(disclosureDiagnosticsPath(directory), '', { mode: 0o644 });

    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });

    expect(lstatSync(disclosureDiagnosticsPath(directory)).mode & 0o777).toBe(0o600);
  });

  it('finds the diagnostics around a corrupt or foreign line and reports a missing reference as unreadable, not absent', () => {
    const directory = stateDirectory();
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });
    appendFileSync(
      disclosureDiagnosticsPath(directory),
      `{"truncated\n${JSON.stringify({ ...recorded(2), value: 'rejected' })}\n`,
    );
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(3) });

    const find = (index: number) =>
      findDisclosureDiagnostic({
        stateDirectory: directory,
        diagnosticReference: recorded(index).diagnosticReference,
      });
    expect(find(1)).toEqual({ kind: 'found', diagnostic: recorded(1) });
    expect(find(2)).toEqual({ kind: 'unreadable' });
    expect(find(3)).toEqual({ kind: 'found', diagnostic: recorded(3) });
  });

  it('finds nothing before any diagnostic is recorded', () => {
    expect(
      findDisclosureDiagnostic({
        stateDirectory: stateDirectory(),
        diagnosticReference: recorded(1).diagnosticReference,
      }),
    ).toEqual({ kind: 'absent' });
  });

  it('clears every recorded diagnostic and accepts a repeated clear', () => {
    const directory = stateDirectory();
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(2) });

    clearDisclosureDiagnostics(directory);
    clearDisclosureDiagnostics(directory);

    for (const index of [1, 2]) {
      expect(
        findDisclosureDiagnostic({
          stateDirectory: directory,
          diagnosticReference: recorded(index).diagnosticReference,
        }),
      ).toEqual({ kind: 'absent' });
    }
  });

  it('fails an append when the existing diagnostics cannot be read and writes nothing', () => {
    const directory = stateDirectory();
    mkdirSync(disclosureDiagnosticsPath(directory));
    writeFileSync(path.join(disclosureDiagnosticsPath(directory), 'occupied'), '');

    expect(() =>
      appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) }),
    ).toThrow();
    expect(readdirSync(directory)).toEqual([path.basename(disclosureDiagnosticsPath(directory))]);
  });

  it('fails a clear that overlaps an append which already read the file instead of reporting success while the append restores the earlier entries', () => {
    const directory = stateDirectory();
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(2) });
    let overlapping: unknown;

    appendDisclosureDiagnostic(
      { stateDirectory: directory, diagnostic: recorded(3) },
      {
        afterEntriesRead: () => {
          overlapping = clearFailure(directory);
        },
      },
    );

    expect(overlapping).toMatchObject({ code: 'DIAGNOSTICS_LOCK_HELD' });
    expect(recordedEntries(directory)).toEqual([recorded(1), recorded(2), recorded(3)]);
  });

  it('holds the diagnostics lock in a file readable and writable only by its owner during an append', () => {
    const directory = stateDirectory();
    let lockMode: number | undefined;

    appendDisclosureDiagnostic(
      { stateDirectory: directory, diagnostic: recorded(1) },
      {
        afterEntriesRead: () => {
          lockMode = lstatSync(disclosureDiagnosticsLockPath(directory)).mode & 0o777;
        },
      },
    );

    expect(lockMode).toBe(0o600);
  });

  it.each(['append', 'clear'] as const)(
    'lets %s proceed past a lock left by a holder process that has exited and removes that lock',
    async (operation) => {
      const directory = stateDirectory();
      plantLock(directory, await exitedProcess());

      operations[operation](directory);

      expect(readdirSync(directory)).not.toContain(
        path.basename(disclosureDiagnosticsLockPath(directory)),
      );
    },
  );

  it('lets an append proceed past a lock that names only a pid no process holds and removes that lock', () => {
    const directory = stateDirectory();
    plantLock(directory, { pid: neverAssignedPid() });

    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });

    expect(recordedEntries(directory)).toEqual([recorded(1)]);
    expect(readdirSync(directory)).toEqual([path.basename(disclosureDiagnosticsPath(directory))]);
  });

  it('lets an append proceed past a lock whose holder pid now names another running process that started at a different time', async () => {
    const directory = stateDirectory();
    const { pid, startTime } = await runningHolder();
    plantLock(directory, { pid, startTime: `${startTime}1` });

    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });

    expect(recordedEntries(directory)).toEqual([recorded(1)]);
    expect(readdirSync(directory)).toEqual([path.basename(disclosureDiagnosticsPath(directory))]);
  });

  it('lets an append proceed past a lock naming this process when this process does not hold it, as after a crashed holder whose pid was reused', () => {
    const directory = stateDirectory();
    plantLock(directory, { pid: process.pid });

    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });

    expect(recordedEntries(directory)).toEqual([recorded(1)]);
  });

  it.each(['append', 'clear'] as const)(
    'fails %s with DIAGNOSTICS_LOCK_HELD while a running process holds the lock and leaves the files untouched',
    async (operation) => {
      const directory = stateDirectory();
      appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });
      const held = plantLock(directory, await runningHolder());

      expect(() => operations[operation](directory)).toThrow(
        matching.objectContaining({ code: 'DIAGNOSTICS_LOCK_HELD' }),
      );
      expect(readFileSync(disclosureDiagnosticsLockPath(directory), 'utf8')).toBe(held);
      expect(recordedEntries(directory)).toEqual([recorded(1)]);
      expect(readdirSync(directory).toSorted()).toEqual(
        [disclosureDiagnosticsPath(directory), disclosureDiagnosticsLockPath(directory)]
          .map((file) => path.basename(file))
          .toSorted(),
      );
    },
  );

  it('lets an append proceed past an abandoned lock whose reclaim was abandoned by a crashed process and removes both', async () => {
    const directory = stateDirectory();
    plantLock(directory, await exitedProcess());
    plantLock(directory, await exitedProcess(), '.reclaim');

    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });

    expect(recordedEntries(directory)).toEqual([recorded(1)]);
    expect(readdirSync(directory)).toEqual([path.basename(disclosureDiagnosticsPath(directory))]);
  });

  it.each(['append', 'clear'] as const)(
    'lets %s proceed past an abandoned lock and an abandoned reclaim however long the disk takes to sync',
    async (operation) => {
      const directory = stateDirectory();
      plantLock(directory, await exitedProcess());
      plantLock(directory, await exitedProcess(), '.reclaim');
      makeEachSyncTakeAMinute();

      expect(() => operations[operation](directory)).not.toThrow();
      expect(readdirSync(directory)).toEqual(
        operation === 'append' ? [path.basename(disclosureDiagnosticsPath(directory))] : [],
      );
    },
  );

  it('lets an append proceed when a running holder releases the lock after a sync slower than the wait', async () => {
    const directory = stateDirectory();
    plantLock(directory, await runningHolder());
    let syncs = 0;
    makeEachSyncTakeAMinute(() => {
      syncs += 1;
      if (syncs === 2) rmSync(disclosureDiagnosticsLockPath(directory));
    });

    expect(() =>
      appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) }),
    ).not.toThrow();
    expect(recordedEntries(directory)).toEqual([recorded(1)]);
  });

  it('fails an append with DIAGNOSTICS_LOCK_HELD and leaves an abandoned lock alone while a running process is reclaiming it', async () => {
    const directory = stateDirectory();
    const abandoned = plantLock(directory, await exitedProcess());
    plantLock(directory, await runningHolder(), '.reclaim');

    expect(() =>
      appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) }),
    ).toThrow(matching.objectContaining({ code: 'DIAGNOSTICS_LOCK_HELD' }));
    expect(readFileSync(disclosureDiagnosticsLockPath(directory), 'utf8')).toBe(abandoned);
  });

  it.each(['append', 'clear'] as const)(
    'fails %s without reporting a running holder when the lock is a link to nothing, and keeps the diagnostics',
    (operation) => {
      const directory = stateDirectory();
      appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });
      symlinkSync(path.join(directory, 'missing'), disclosureDiagnosticsLockPath(directory));
      failTheDiskAfterSyncs(1_000);

      expect(() => operations[operation](directory)).toThrow(
        matching.objectContaining({ code: 'ELOOP' }),
      );
      expect(recordedEntries(directory)).toEqual([recorded(1)]);
    },
  );

  it('stops an append with DIAGNOSTICS_LOCK_UNSETTLED when every attempt finds a lock that is gone before it can be read, and keeps the diagnostics', () => {
    const directory = stateDirectory();
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });
    disk.beforeLink = () => {
      throw Object.assign(new Error('the lock exists'), { code: 'EEXIST' });
    };
    failTheDiskAfterSyncs(1_000);

    expect(() =>
      appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(2) }),
    ).toThrow(matching.objectContaining({ code: 'DIAGNOSTICS_LOCK_UNSETTLED' }));
    expect(recordedEntries(directory)).toEqual([recorded(1)]);
  });

  it('treats a lock file that names no holder process as abandoned', () => {
    const directory = stateDirectory();
    writeFileSync(disclosureDiagnosticsLockPath(directory), '{"truncated', { mode: 0o600 });

    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });

    expect(recordedEntries(directory)).toEqual([recorded(1)]);
  });

  it('leaves only whole diagnostic lines and no temporary or lock file after an append that a clear overlapped', () => {
    const directory = stateDirectory();
    appendDisclosureDiagnostic({ stateDirectory: directory, diagnostic: recorded(1) });

    appendDisclosureDiagnostic(
      { stateDirectory: directory, diagnostic: recorded(2) },
      {
        afterEntriesRead: () => {
          clearFailure(directory);
        },
      },
    );

    expect(readFileSync(disclosureDiagnosticsPath(directory), 'utf8')).toBe(
      `${JSON.stringify(recorded(1))}\n${JSON.stringify(recorded(2))}\n`,
    );
    expect(readdirSync(directory)).toEqual([path.basename(disclosureDiagnosticsPath(directory))]);
  });

  it('clears successfully when the state directory does not exist yet', () => {
    const missing = path.join(stateDirectory(), 'never-created');

    clearDisclosureDiagnostics(missing);

    expect(readdirSync(path.dirname(missing))).toEqual([]);
  });
});
