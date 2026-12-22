import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  readDaemonRunHistory,
  type DaemonRunHost,
  type LaunchedDaemonRunRecord,
} from '@stendar/client-protocol/installation';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acceptUnsettled,
  findingsOf,
  openRunLedger,
  reportQuiet,
  settleDaemon,
  spendGround,
  type DaemonPlace,
  type DaemonPresence,
  type NoDaemon,
  type ObserveListener,
  type SomeUnsettled,
} from '../src/integration/daemon-presence.js';
import type { HeldProcessLock } from '../src/integration/process-lock.js';
import { codesOf, diagnosticCodes } from './diagnostic-codes.js';
import { heldStartLock } from './start-lock.js';
import { compileDiagnostics } from './type-probe.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const place = (): DaemonPlace => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-daemon-presence-'));
  roots.push(root);
  const stateDirectory = path.join(root, 'state');
  mkdirSync(stateDirectory, { mode: 0o700 });
  return { stateDirectory, socketPath: path.join(root, 'daemon.sock') };
};

const boot = { kind: 'known', id: '3aefaee4-d987-42b5-9c93-5f2f9627b829' } as const;

const runOf = (
  pid: number,
  end: LaunchedDaemonRunRecord['end'] = { kind: 'started' },
): LaunchedDaemonRunRecord => ({
  version: 'daemon-process.v1',
  boot,
  pid,
  startTimeTicks: '100',
  startedAt: '2026-11-15T06:00:00.000Z',
  end,
});

const recordPath = ({ stateDirectory }: DaemonPlace): string =>
  path.join(stateDirectory, 'daemon-process.json');

const leftoversPath = ({ stateDirectory }: DaemonPlace): string =>
  path.join(stateDirectory, 'daemon-unsettled.json');

const unreadableCopies = ({ stateDirectory }: DaemonPlace): readonly string[] =>
  readdirSync(stateDirectory)
    .filter((entry) => entry.includes('.unreadable-'))
    .map((entry) => readFileSync(path.join(stateDirectory, entry), 'utf8'));

const record = (at: DaemonPlace, run: LaunchedDaemonRunRecord): void => {
  writeFileSync(recordPath(at), `${JSON.stringify(run)}\n`);
};

const processes = {
  gone: () => '101',
  there: () => '100',
  unconfirmed: () => undefined,
} as const satisfies Record<string, DaemonRunHost['processStartTime']>;

const hostSeeing = (seen: keyof typeof processes): DaemonRunHost => ({
  bootIdentity: () => boot,
  processStartTime: processes[seen],
});

const listeners = {
  absent: async () => ({ kind: 'absent' }),
  answers: async () => ({ kind: 'answers' }),
  unconfirmed: async () => ({ kind: 'unknown', detail: 'the connect failed (EACCES)' }),
} as const satisfies Record<string, ObserveListener>;

const underLock = async <T>(
  at: DaemonPlace,
  work: (lock: HeldProcessLock) => Promise<T>,
): Promise<T> => {
  const lock = await heldStartLock(at.stateDirectory);
  try {
    return await work(lock);
  } finally {
    await lock.release();
  }
};

const proofOf = (presence: DaemonPresence): NoDaemon => {
  if (presence.kind !== 'absent') throw new Error(`the daemon was ${presence.kind}`);
  return presence.proof;
};

const unsettledOf = (presence: DaemonPresence): SomeUnsettled => {
  if (presence.kind !== 'unsettled') throw new Error(`the daemon was ${presence.kind}`);
  return presence.unsettled;
};

const settled = (lock: HeldProcessLock, at: DaemonPlace) =>
  settleDaemon({ lock, place: at, host: hostSeeing('gone'), observeListener: listeners.absent });

describe('settling whether a daemon runs', () => {
  const records = ['none', 'unreadable', 'started', 'stopped', 'failed_to_start'] as const;
  const cases = records.flatMap((written) =>
    (written === 'none' || written === 'unreadable'
      ? (['gone'] as const)
      : (['gone', 'there', 'unconfirmed'] as const)
    ).flatMap((seen) =>
      (['absent', 'answers', 'unconfirmed'] as const).map((socket) => ({ written, seen, socket })),
    ),
  );

  it.each(cases)(
    'proves absence only from every source: record $written, process $seen, socket $socket',
    async ({ written, seen, socket }) => {
      const at = place();
      if (written === 'unreadable') writeFileSync(recordPath(at), '{');
      else if (written === 'failed_to_start')
        record(at, runOf(process.pid, { kind: written, reason: 'untyped' }));
      else if (written !== 'none') record(at, runOf(process.pid, { kind: written }));

      const presence = await underLock(at, (lock) =>
        settleDaemon({
          lock,
          place: at,
          host: hostSeeing(seen),
          observeListener: listeners[socket],
        }),
      );

      const findings = [
        ...(written === 'unreadable' ? ['record'] : []),
        ...(seen === 'gone' ? [] : [`process:${String(process.pid)}`]),
        ...(socket === 'absent' ? [] : ['socket']),
      ];
      if (written === 'started' && seen === 'there') {
        expect(presence).toMatchObject({ kind: 'runs', run: { pid: process.pid } });
      } else if (findings.length === 0) {
        expect(presence).toMatchObject({ kind: 'absent' });
      } else {
        expect(findingsOf(unsettledOf(presence))).toEqual(findings);
      }
    },
  );

  it('still finds a process that the caller saw when its record has gone', async () => {
    const at = place();

    const presence = await underLock(at, (lock) =>
      settleDaemon({
        lock,
        place: at,
        host: hostSeeing('unconfirmed'),
        observeListener: listeners.absent,
        seen: [runOf(process.pid)],
      }),
    );

    expect(findingsOf(unsettledOf(presence))).toEqual([`process:${String(process.pid)}`]);
  });

  it('counts a missing record as unchecked after a launch that had to write one', async () => {
    const at = place();

    const presence = await underLock(at, (lock) =>
      settleDaemon({
        lock,
        place: at,
        host: hostSeeing('gone'),
        observeListener: listeners.absent,
        recordExpected: true,
      }),
    );

    expect(unsettledOf(presence)).toMatchObject([
      { what: 'record', detail: `the run record ${recordPath(at)} is missing` },
    ]);
  });
});

describe('the value that proves that no daemon runs', () => {
  it('covers one act', async () => {
    const at = place();
    await underLock(at, async (lock) => {
      const proof = proofOf(await settled(lock, at));
      spendGround(lock, proof, at);

      expect(() => {
        spendGround(lock, proof, at);
      }).toThrow('no current check shows that no daemon runs');
    });
  });

  it('ends with the lock it was made under', async () => {
    const at = place();
    const lock = await heldStartLock(at.stateDirectory);
    const proof = proofOf(await settled(lock, at));
    await lock.release();

    expect(() => {
      spendGround(lock, proof, at);
    }).toThrow();
    await underLock(at, async (later) => {
      expect(() => {
        spendGround(later, proof, at);
      }).toThrow('no current check shows that no daemon runs');
    });
  });

  it.each(['stateDirectory', 'socketPath'] as const)(
    'covers only the installation it was made for, down to its %s',
    async (differing) => {
      const at = place();
      const other = { ...at, [differing]: place()[differing] };
      await underLock(at, async (lock) => {
        const proof = proofOf(await settled(lock, at));

        expect(() =>
          openRunLedger({ lock, place: other, ground: { kind: 'absent', proof } }),
        ).toThrow('no current check shows that no daemon runs');
        expect(existsSync(leftoversPath(other))).toBe(false);
      });
    },
  );
});

describe('what a launch keeps', () => {
  it('keeps the process it could not check when the new record replaces the one that named it', async () => {
    const at = place();
    const first = runOf(process.pid);
    record(at, first);

    await underLock(at, async (lock) => {
      const unsettled = unsettledOf(
        await settleDaemon({
          lock,
          place: at,
          host: hostSeeing('unconfirmed'),
          observeListener: listeners.absent,
        }),
      );
      openRunLedger({ lock, place: at, ground: { kind: 'unsettled', unsettled } }).write(
        runOf(4_194_304, { kind: 'failed_to_start', reason: 'untyped' }),
      );
    });

    const { latest, leftovers } = readDaemonRunHistory(at.stateDirectory);
    expect(latest).toMatchObject({ record: { pid: 4_194_304 } });
    expect(leftovers).toMatchObject({ kind: 'present', leftovers: { runs: [first] } });
  });

  it('keeps the bytes of a record that it could not read', async () => {
    const at = place();
    writeFileSync(recordPath(at), 'not a run record');

    await underLock(at, async (lock) => {
      const unsettled = unsettledOf(await settled(lock, at));
      openRunLedger({ lock, place: at, ground: { kind: 'unsettled', unsettled } }).write(
        runOf(4_194_304),
      );
      expect(() => readFileSync(recordPath(at), 'utf8')).not.toThrow();
    });

    const [kept] = unreadableCopies(at);
    expect(kept).toBe('not a run record');
  });

  it('forgets a kept process once it is confirmed gone', async () => {
    const at = place();
    record(at, runOf(process.pid));
    await underLock(at, async (lock) => {
      const unsettled = unsettledOf(
        await settleDaemon({
          lock,
          place: at,
          host: hostSeeing('unconfirmed'),
          observeListener: listeners.absent,
        }),
      );
      openRunLedger({ lock, place: at, ground: { kind: 'unsettled', unsettled } });
      rmSync(recordPath(at));

      reportQuiet({ lock, proof: proofOf(await settled(lock, at)), value: { kind: 'quiet' } });
    });

    expect(readDaemonRunHistory(at.stateDirectory).leftovers).toMatchObject({
      leftovers: { runs: [] },
    });
  });

  it('records each choice to go on, and accepts none that names something else', async () => {
    const at = place();
    record(at, runOf(process.pid));
    await underLock(at, async (lock) => {
      const unsettled = unsettledOf(
        await settleDaemon({
          lock,
          place: at,
          host: hostSeeing('unconfirmed'),
          observeListener: listeners.unconfirmed,
        }),
      );
      const accept = (despite: readonly string[]) =>
        acceptUnsettled({ lock, place: at, unsettled, despite, command: 'install' });

      expect(accept(['socket'])).toBeUndefined();
      expect(existsSync(leftoversPath(at))).toBe(false);
      expect(accept([`process:${String(process.pid)}`, 'socket'])).toBeDefined();
    });

    expect(readDaemonRunHistory(at.stateDirectory).leftovers).toMatchObject({
      leftovers: {
        runs: [{ pid: process.pid }],
        choices: [
          { command: 'install', despite: `process:${String(process.pid)}` },
          { command: 'install', despite: 'socket' },
        ],
      },
    });
  });
});

const probes = compileDiagnostics(
  `import { openRunLedger, reportQuiet, type DaemonPlace, type NoDaemon, type Quiet } from './daemon-presence.js';
import type { HeldStopResult } from './daemon-launch.js';
import type { HeldProcessLock } from './process-lock.js';
declare const lock: HeldProcessLock;
declare const place: DaemonPlace;
declare const proof: NoDaemon;
declare const quiet: Quiet;`,
  {
    launchWithProof: `openRunLedger({ lock, place, ground: { kind: 'absent', proof } });`,
    launchWithForgery: `openRunLedger({ lock, place, ground: { kind: 'absent', proof: { place } } });`,
    launchWithNothingListed: `openRunLedger({ lock, place, ground: { kind: 'unsettled', unsettled: [] } });`,
    quietWithForgery: `reportQuiet({ lock, proof: { place }, value: { kind: 'stopped' } });`,
    stoppedWithProof: `export const result: HeldStopResult = { ...quiet, kind: 'stopped', pid: 1 };`,
    stoppedWithout: `export const result: HeldStopResult = { kind: 'stopped', pid: 1 };`,
    notRunningWithout: `export const result: HeldStopResult = { kind: 'not-running' };`,
  },
);

describe('an act that needs no daemon to run', () => {
  it('compiles with the proof', () => {
    expect(probes.launchWithProof).toEqual([]);
    expect(probes.stoppedWithProof).toEqual([]);
  });

  it.each([
    ['launchWithForgery', 'propertyMissing'],
    ['quietWithForgery', 'propertyMissing'],
    ['launchWithNothingListed', 'typeNotAssignable'],
    ['stoppedWithout', 'typeNotAssignable'],
    ['notRunningWithout', 'typeNotAssignable'],
  ] as const)('does not compile without it: %s', (probe, code) => {
    expect(codesOf(probes[probe])).toStrictEqual([diagnosticCodes[code]]);
  });
});
