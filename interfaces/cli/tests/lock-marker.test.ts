import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { custodyRecordPath } from '@stendar/client-protocol/installation';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';
import { matching } from '../../../tests/matchers.js';
import { executeSystemSetup } from '../src/integration/system-install.js';
import { failing } from './failing-call.js';
import {
  completed,
  fixturePassphrase,
  installedSystem,
  leaveLockMarker,
  leavesItsMarker,
  lockedSystem,
  onLook,
  run,
  startCalls,
  systemSetupRuntime,
  type FakeSystem,
} from './fake-system.js';

const reset = 'systemctl reset-failed stendar.service';
const start = 'systemctl start stendar.service';
const runsLocked = /runs? locked\.|running locked|started locked/u;

const isWithin = (directory: string) => (entry: string) =>
  entry === directory || entry.startsWith(`${directory}${path.sep}`);

const loopAt = (entry: string): void => {
  renameSync(entry, `${entry}-away`);
  symlinkSync(entry, entry);
};

const starts = {
  'daemon start': async () => {
    const system = leavesItsMarker(installedSystem());
    return { system, command: () => run(['daemon', 'start'], { system }) };
  },
  'daemon unlock': async () => {
    const system = leavesItsMarker(await lockedSystem());
    return {
      system,
      command: () => run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] }),
    };
  },
} as const;

const names = ['daemon start', 'daemon unlock'] as const;

describe('a lock marker that an earlier daemon left in place', () => {
  it.each(names)('is gone before %s starts the service, which then opens', async (name) => {
    const { system, command } = await starts[name]();
    system.starts = () => 'ready later';

    const outcome = await command();

    expect(outcome).toMatchObject({
      code: 0,
      result: { kind: name === 'daemon start' ? 'system-started' : 'system-unlocked' },
    });
    expect(outcome.stderr).not.toMatch(runsLocked);
    expect(startCalls(system)).toHaveLength(1);
  });

  it('is not what makes a start report a locked service: the new daemon writes its own', async () => {
    const { system, command } = await starts['daemon start']();
    system.starts = () => 'locked';

    expect(await command()).toMatchObject({ code: 0, result: { kind: 'system-locked' } });
  });

  const obstacles = {
    'the system refuses the removal': (system: FakeSystem) => {
      failing('rmSync', 'EPERM', (entry) => entry === system.paths.lockMarkerPath);
    },
    'its directory is a link': (system: FakeSystem) => {
      system.before = (line) => {
        const { runtimeDirectory } = system.paths;
        if (line !== reset) return;
        leaveLockMarker(system);
        renameSync(runtimeDirectory, `${runtimeDirectory}-real`);
        symlinkSync(`${runtimeDirectory}-real`, runtimeDirectory);
      };
    },
  } as const;

  it.each(
    names.flatMap((name) =>
      (['the system refuses the removal', 'its directory is a link'] as const).map((obstacle) => ({
        name,
        obstacle,
      })),
    ),
  )(
    'does not stop $name when $obstacle, which then cannot tell whether the service runs locked',
    async ({ name, obstacle }) => {
      const { system, command } = await starts[name]();
      system.starts = () => 'locked';
      obstacles[obstacle](system);

      const outcome = await command();

      expect(outcome).toMatchObject({
        code: 3,
        result: {
          kind: 'system-lock-unknown',
          detail: matching.stringContaining('it could not remove the lock marker'),
        },
      });
      expect(outcome.stderr).toContain(
        'Stendar asked systemd to start the service. Stendar cannot tell whether the service runs locked: ',
      );
      expect(outcome.stderr).not.toMatch(runsLocked);
      expect(startCalls(system)).toHaveLength(1);
    },
  );

  it('still lets a start see the service open when the marker could not be removed', async () => {
    const { system, command } = await starts['daemon start']();
    system.starts = () => 'ready later';
    failing(
      'rmSync',
      'EPERM',
      (entry) => entry === system.paths.lockMarkerPath && startCalls(system).length === 0,
    );

    expect(await command()).toMatchObject({ code: 0, result: { kind: 'system-started' } });
  });

  it.each(names)(
    'leaves nothing untrue behind when %s stops between the removal and the start',
    async (name) => {
      const { system, command } = await starts[name]();
      const before = system.before;
      system.before = async (line) => {
        await before(line);
        if (line === start) throw new TypeError('the command stopped here');
      };

      await expect(command()).rejects.toThrow('the command stopped here');

      expect(existsSync(system.paths.lockMarkerPath)).toBe(false);
      system.before = () => undefined;
      expect(await run(['daemon', 'status'], { system })).toMatchObject({
        code: 0,
        result: { service: 'inactive', locked: false },
      });
      expect(await run(['daemon', 'start'], { system })).toMatchObject({
        code: 0,
        result: { kind: 'system-started' },
      });
    },
  );
});

describe('a new lock marker beside a service that systemd does not call active', () => {
  it.each(names)('does not make %s say that the service runs locked', async (name) => {
    const { system, command } = await starts[name]();
    system.starts = () => 'locked';
    const looks = onLook(1, () => {
      system.service = 'activating';
    });
    system.before = async (line) => {
      if (startCalls(system).length > 0) await looks(line);
    };

    const outcome = await command();

    expect(outcome).toMatchObject({ code: 3, result: { kind: 'system-lock-unknown' } });
    expect(outcome.stderr).toContain(
      'Stendar cannot tell whether the service runs locked: systemd reports the service as activating.',
    );
    expect(outcome.stderr).not.toMatch(runsLocked);
  });
});

describe('a service whose paths cannot be read', () => {
  const unreadable = {
    'the runtime directory loops': ({ paths }: FakeSystem) => loopAt(paths.runtimeDirectory),
    'the state directory is a link that loops': ({ paths }: FakeSystem) =>
      loopAt(paths.stateDirectory),
    ...Object.fromEntries(
      ['EACCES', 'EIO', 'ENAMETOOLONG'].map((code) => [
        `the runtime directory answers ${code}`,
        ({ paths }: FakeSystem) => failing('lstatSync', code, isWithin(paths.runtimeDirectory)),
      ]),
    ),
  };

  it.each(Object.entries(unreadable))(
    'gets an answer from every command, and is never called locked or unlocked, when %s',
    async (_name, breaks) => {
      const system = await lockedSystem();
      breaks(system);
      const calls = system.calls.length;

      const status = await run(['daemon', 'status'], { system });
      const doctor = await run(['doctor'], { system });
      const started = await run(['daemon', 'start'], { system });
      const unlocked = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

      expect(status).toMatchObject({ code: 0 });
      expect(status.result).toEqual({
        kind: 'daemon-status',
        profile: 'system',
        service: 'active',
      });
      expect(doctor.result).toMatchObject({
        parts: matching.arrayContaining([
          matching.objectContaining({ kind: 'service', cause: 'service_unknown' }),
        ]),
      });
      for (const { result, code } of [started, unlocked]) {
        expect({ code, kind: result?.kind }).toEqual({ code: 3, kind: 'system-lock-unknown' });
      }
      for (const { stderr } of [status, started, unlocked]) {
        expect(stderr).toContain('Stendar cannot tell whether the service runs locked: ');
        expect(stderr).not.toMatch(runsLocked);
        expect(stderr).not.toMatch(/^\s+at /mu);
      }
      expect(
        system.calls.slice(calls).filter((line) => /^systemctl (?:start|stop|reset)/u.test(line)),
      ).toEqual([]);
    },
  );
});

describe('a system command that would change what it cannot read', () => {
  const loopWithin = (entry: string): void => {
    rmSync(entry, { recursive: true, force: true });
    mkdirSync(path.dirname(entry), { recursive: true });
    symlinkSync(entry, entry);
  };

  it.each([
    { what: 'the program directory', entryOf: ({ paths }: FakeSystem) => paths.programDirectory },
    { what: 'the unit file', entryOf: ({ paths }: FakeSystem) => paths.unitPath },
    {
      what: 'the releases',
      entryOf: ({ paths }: FakeSystem) => path.join(paths.programDirectory, 'releases'),
    },
  ])(
    'says to repair first and leaves the service alone, when uninstall cannot read $what',
    async ({ entryOf }) => {
      const system = await lockedSystem();
      const entry = entryOf(system);
      loopWithin(entry);

      const refused = await run(['uninstall', '--system'], { system });

      expect(refused).toMatchObject({
        code: 2,
        result: { kind: 'system-uninstall-refused', reason: 'unexpected-entry', path: entry },
      });
      expect(refused.stderr).toContain(
        'Repair that path, then run sudo stendar uninstall --system again.',
      );
      expect(system.service).toBe('active');
    },
  );

  it.each([
    { what: 'the program directory', entryOf: ({ paths }: FakeSystem) => paths.programDirectory },
    {
      what: 'the custody record',
      entryOf: ({ paths }: FakeSystem) => custodyRecordPath(paths.configDirectory),
    },
  ])('says to repair first and asks nothing, when setup cannot read $what', async ({ entryOf }) => {
    const system = installedSystem();
    const entry = entryOf(system);
    loopWithin(entry);
    const { runtime, stderr, result } = systemSetupRuntime(system);
    let ran = false;

    const code = await Effect.runPromise(
      executeSystemSetup(
        runtime,
        () => {
          ran = true;
          return Effect.succeed(completed());
        },
        { requested: undefined, choose: Effect.succeed('passphrase') },
      ),
    );

    expect(code).toBe(2);
    expect(ran).toBe(false);
    expect(result()).toMatchObject({ reason: 'unexpected-entry', path: entry });
    expect(stderr()).toContain('Repair that path, then run sudo stendar setup --system again.');
  });
});

describe('what a failed unlock says about the service now', () => {
  it('is never locked when only the marker that could not be removed says so', async () => {
    const system = await lockedSystem();
    system.starts = (credential) => (credential === undefined ? 'locked' : 'failed');
    system.before = (line) => {
      if (line === reset && startCalls(system).length === 1) leaveLockMarker(system);
    };
    failing('rmSync', 'EPERM', (entry) => entry === system.paths.lockMarkerPath);

    const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

    expect(outcome.result).toMatchObject({
      kind: 'system-unlock-failed',
      relocked: false,
      relockDetail: matching.stringContaining('it could not remove the lock marker'),
    });
    expect(outcome.stderr).toContain('Stendar cannot tell whether the service runs locked: ');
    expect(outcome.stderr).not.toMatch(runsLocked);
  });

  it.each([
    { fate: 'ends', relocked: false, now: 'inactive' },
    { fate: 'stays', relocked: true, now: 'active' },
  ] as const)(
    'comes from the last look at it, when the service that started locked $fate',
    async ({ fate, relocked, now }) => {
      const system = await lockedSystem();
      system.starts = (credential) => (credential === undefined ? 'locked' : 'failed');
      const afterRelock = onLook(2, async () => {
        if (fate === 'ends') await system.halt();
      });
      system.before = async (line) => {
        if (startCalls(system).length === 2) await afterRelock(line);
      };

      const outcome = await run(['daemon', 'unlock'], { system, typed: [fixturePassphrase] });

      expect(outcome.result).toEqual({
        kind: 'system-unlock-failed',
        state: 'failed',
        detail: 'the service did not become ready, and systemd reports it as failed',
        relocked,
        ...(relocked ? {} : { relockDetail: 'the service does not run' }),
      });
      expect(outcome.stderr.includes('It runs locked.')).toBe(relocked);
      expect(system.service).toBe(now);
    },
  );
});
