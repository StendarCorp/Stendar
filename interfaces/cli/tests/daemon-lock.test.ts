import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  daemonLockHolders,
  observeDaemonLock,
  recordEncryptedFileCustody,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import { processRunning, stopProcess } from '@stendar/control/resources/process-signal';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import { spawnEnrollmentDaemonAs, startRecordedDaemon } from '../src/integration/daemon-launch.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { matching } from '../../../tests/matchers.js';
import { holdDaemonLock, type LockHolder } from './daemon-lock-holder.js';
import { TypedTerminal } from './passphrase-terminal-harness.js';

const roots: string[] = [];
const holders: LockHolder[] = [];
const unlockPassphrase = 'stendar-daemon-lock-unlock-passphrase';

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-lock-'));
  roots.push(root);
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  for (const directory of [state, config, path.join(root, 'home'), path.join(root, 'tmp')]) {
    mkdirSync(directory, { mode: 0o700 });
  }
  recordEncryptedFileCustody(config);
  writeEnrollmentClient(config, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_daemon_lock',
    receipt: { kind: 'enrolled' },
  });
  return {
    root,
    state,
    lockPath: path.join(state, 'occupancy.sqlite'),
    recordPath: path.join(state, 'daemon-process.json'),
    env: {
      HOME: path.join(root, 'home'),
      TMPDIR: path.join(root, 'tmp'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(state, 'protected-secrets.enc.json'),
      PATH: process.env.PATH,
    } satisfies NodeJS.ProcessEnv,
  };
};

type Installation = ReturnType<typeof installation>;

const lockProcesses = (installed: Installation): readonly number[] => {
  const found = daemonLockHolders(installed.lockPath);
  return found.kind === 'listed' ? found.processes : [];
};

afterEach(async () => {
  for (const holder of holders.splice(0)) await holder.end();
  for (const root of roots.splice(0)) {
    for (const directory of readdirSync(root)) {
      const found = daemonLockHolders(path.join(root, directory, 'occupancy.sqlite'));
      if (found.kind === 'unlisted') continue;
      for (const pid of found.processes) {
        const startTime = defaultHostFacts.processStartTime(pid);
        if (startTime !== undefined) await stopProcess({ pid, startTime });
      }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

const run = async (
  argv: readonly string[],
  installed: Installation,
  input: { readonly host?: HostFacts; readonly stdin?: SecretInputStream } = {},
) => {
  let out = '';
  let err = '';
  const sink = (append: (chunk: string) => void) =>
    new Writable({
      write(chunk, _encoding, callback) {
        append(String(chunk));
        callback();
      },
    });
  const code = await runIntegrationArgv(argv, {
    stdin: input.stdin ?? (Readable.from([]) as SecretInputStream),
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env: installed.env,
    platform: 'linux',
    stdinIsTTY: input.stdin !== undefined,
    ...(input.host === undefined ? {} : { host: input.host }),
    nodeEngineRange: cliPackage.engines.node,
  });
  const parsed: unknown = JSON.parse(out.trim().split('\n').at(-1) ?? 'null');
  const result =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return { code, result, err };
};

const startLocked = async (installed: Installation): Promise<number> => {
  const started = await run(['daemon', 'start', '--locked'], installed);
  expect(started, started.err).toMatchObject({ code: 0, result: { kind: 'locked' } });
  const [pid] = lockProcesses(installed);
  if (pid === undefined) throw new Error('the locked daemon holds no lock');
  return pid;
};

const startUnlocked = async (installed: Installation): Promise<number> => {
  const secret = path.join(installed.root, 'unlock-passphrase');
  writeFileSync(secret, unlockPassphrase, { mode: 0o600 });
  const started = await run(
    ['daemon', 'start', '--unlock-secret-fd', String(openSync(secret, 'r')), '--automation'],
    installed,
  );
  expect(started, started.err).toMatchObject({ code: 0, result: { kind: 'started' } });
  const [pid] = lockProcesses(installed);
  if (pid === undefined) throw new Error('the unlocked daemon holds no lock');
  return pid;
};

const unlock = (installed: Installation, typed: string) =>
  run(['daemon', 'unlock'], installed, { stdin: new TypedTerminal([typed]) });

const heldByAnother = async (installed: Installation): Promise<LockHolder> => {
  const holder = await holdDaemonLock(installed.state);
  holders.push(holder);
  return holder;
};

const recordOf = (pid: number): string =>
  `${JSON.stringify({
    version: 'daemon-process.v1',
    boot: defaultHostFacts.bootIdentity(),
    pid,
    startTimeTicks: '1',
    startedAt: '2026-11-15T06:00:00.000Z',
    end: { kind: 'started' },
  })}\n`;

const hidingStartTimes: HostFacts = { ...defaultHostFacts, processStartTime: () => undefined };

const records = [
  ['no run record', () => undefined],
  [
    'a run record that names a process with another start time',
    (installed: Installation, pid: number) => {
      writeFileSync(installed.recordPath, recordOf(pid));
    },
  ],
  [
    'a run record that cannot be read',
    (installed: Installation) => {
      writeFileSync(installed.recordPath, '{');
    },
  ],
] as const;

describe('a daemon lock that another process holds', { timeout: 60_000 }, () => {
  it.each(
    records.flatMap(([label, write]) =>
      [['stop'], ['start', '--locked'], ['unlock']].map((command) => ({
        label,
        write,
        command,
        named: command.join(' '),
      })),
    ),
  )(
    'makes stendar daemon $named name that process and touch nothing with $label',
    async ({ write, command }) => {
      const installed = installation();
      const holder = await heldByAnother(installed);
      write(installed, holder.pid);
      const recordBefore = existsSync(installed.recordPath)
        ? readFileSync(installed.recordPath, 'utf8')
        : undefined;

      const refused = await run(['daemon', ...command], installed);

      expect(refused).toMatchObject({
        code: 3,
        result: { kind: 'command-failed', code: 'daemon_unconfirmed' },
        err: matching.stringMatching(
          new RegExp(
            `^Process ${String(holder.pid)} holds the daemon lock ${installed.lockPath}, .*end it with \`kill ${String(holder.pid)}\``,
            'u',
          ),
        ),
      });
      expect(holder.runs()).toBe(true);
      expect(
        existsSync(installed.recordPath) ? readFileSync(installed.recordPath, 'utf8') : undefined,
      ).toBe(recordBefore);
    },
  );

  it('lets the same commands through once that process has ended as the message says', async () => {
    const installed = installation();
    const holder = await heldByAnother(installed);
    writeFileSync(installed.recordPath, recordOf(holder.pid));
    await holder.end();

    const stopped = await run(['daemon', 'stop'], installed);
    const pid = await startLocked(installed);

    expect(stopped).toMatchObject({ code: 0, result: { kind: 'not-running' } });
    expect(processRunning(pid)).toBe(true);
  });

  it.each([
    [
      'has a damaged header',
      (file: string) => writeFileSync(file, 'x'.repeat(100), { flag: 'r+' }),
    ],
    ['was emptied', (file: string) => truncateSync(file)],
    ['was overwritten', (file: string) => writeFileSync(file, 'not a database '.repeat(900))],
  ])('stays held when the file %s afterwards', async (_label, damage) => {
    const installed = installation();
    const holder = await heldByAnother(installed);
    damage(installed.lockPath);

    const refused = await run(['daemon', 'stop'], installed);

    expect(observeDaemonLock(installed.state)).toEqual({ kind: 'held', path: installed.lockPath });
    expect(refused.err).toContain(`Process ${String(holder.pid)} holds the daemon lock`);
  });
});

describe('a daemon lock that nobody holds', { timeout: 60_000 }, () => {
  it.each(records.slice(1))('settles that no daemon runs beside %s', async (_label, write) => {
    const installed = installation();
    write(installed, process.pid);

    const stopped = await run(['daemon', 'stop'], installed, { host: hidingStartTimes });

    expect(stopped).toMatchObject({ code: 0, result: { kind: 'not-running' } });
    expect(readdirSync(installed.state)).toEqual(['daemon-process.json']);
  });

  it('refuses a damaged file, names the way out, and works again after it', async () => {
    const installed = installation();
    writeFileSync(installed.lockPath, 'not a database '.repeat(900), { mode: 0o600 });

    for (const command of [['stop'], ['unlock'], ['start', '--locked']]) {
      expect(await run(['daemon', ...command], installed)).toMatchObject({
        code: 3,
        err: matching.stringMatching(
          new RegExp(
            `^The daemon lock ${installed.lockPath} could not be opened .*check with \`fuser ${installed.lockPath}\` that no process has it open, then remove it`,
            'u',
          ),
        ),
      });
    }

    rmSync(installed.lockPath);
    const stopped = await run(['daemon', 'stop'], installed);
    const pid = await startLocked(installed);

    expect(stopped).toMatchObject({ code: 0, result: { kind: 'not-running' } });
    expect(lockProcesses(installed)).toEqual([pid]);
  });
});

describe('the lock of a running daemon', { timeout: 120_000 }, () => {
  it('stays with the recorded process when a locked daemon unlocks and when it locks again', async () => {
    const installed = installation();
    const pids = [await startUnlocked(installed)];
    expect(await run(['daemon', 'stop'], installed)).toMatchObject({ code: 0 });
    expect(observeDaemonLock(installed.state)).toEqual({ kind: 'free' });
    pids.push(await startLocked(installed));

    expect(await unlock(installed, 'a-wrong-unlock-passphrase')).toMatchObject({
      result: { kind: 'unlock-failed', relocked: true },
    });
    pids.push(...lockProcesses(installed));
    expect(await unlock(installed, unlockPassphrase)).toMatchObject({
      code: 0,
      result: { kind: 'unlocked', pid: lockProcesses(installed)[0] },
    });
    pids.push(...lockProcesses(installed));

    expect(new Set(pids).size).toBe(4);
    expect(pids.map((pid) => processRunning(pid))).toEqual([false, false, false, true]);
  });

  it.each([
    ['locked', startLocked],
    ['unlocked', startUnlocked],
  ] as const)(
    'comes back within seconds after its file is removed or replaced under a %s daemon',
    async (_label, start) => {
      const installed = installation();
      const pid = await start(installed);

      rmSync(installed.lockPath);
      await vi.waitFor(() => expect(lockProcesses(installed)).toEqual([pid]), 5_000);
      copyFileSync(installed.lockPath, `${installed.lockPath}.copy`);
      renameSync(`${installed.lockPath}.copy`, installed.lockPath);
      await vi.waitFor(() => expect(lockProcesses(installed)).toEqual([pid]), 5_000);

      expect(await run(['daemon', 'stop'], installed)).toMatchObject({
        code: 0,
        result: { kind: 'stopped', pid },
      });
    },
  );

  it('survives every other read of the state directory, because the daemon opens the file once', async () => {
    const installed = installation();
    const pid = await startUnlocked(installed);

    await run(['daemon', 'status'], installed);
    await run(['doctor'], installed);
    await run(['support-bundle'], installed);

    const opened = readdirSync(`/proc/${String(pid)}/fd`).filter((entry) => {
      try {
        return readlinkSync(`/proc/${String(pid)}/fd/${entry}`) === installed.lockPath;
      } catch {
        return false;
      }
    });
    expect(opened).toHaveLength(1);
    expect(lockProcesses(installed)).toEqual([pid]);
  });

  it('goes to one daemon when a second one takes it between the check and the launch', async () => {
    const installed = installation();
    const spawnDaemon = spawnEnrollmentDaemonAs(undefined);
    const result = await Effect.runPromise(
      startRecordedDaemon({
        platform: 'linux',
        env: installed.env,
        locked: true,
        dependencies: {
          spawnLockedDaemon: (input) =>
            Effect.gen(function* () {
              yield* spawnDaemon(input);
              yield* Effect.promise(() =>
                vi.waitFor(() => expect(lockProcesses(installed)).toHaveLength(1), 20_000),
              );
              return yield* spawnDaemon(input);
            }),
        },
      }),
    );
    const [first] = lockProcesses(installed);

    expect(result).toEqual({ kind: 'start-failed', reason: 'installation_occupied' });
    expect(first).toBeDefined();
    expect(await run(['daemon', 'start', '--locked'], installed)).toMatchObject({
      code: 3,
      err: matching.stringMatching(
        new RegExp(`^Process ${String(first)} holds the daemon lock`, 'u'),
      ),
    });
    expect(lockProcesses(installed)).toEqual([first]);
  });
});
