import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { publicRunState, type DaemonRunEnd } from '@stendar/client-protocol/installation';
import cliPackage from '../package.json' with { type: 'json' };
import { checkRecordedDaemon } from '../src/integration/daemon-launch.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { matching } from '../../../tests/matchers.js';
import { writeRunRecord } from './daemon-fixtures.js';
import { holdDaemonLock, type LockHolder } from './daemon-lock-holder.js';
import { leaveStaleSocket, listenOnSocket } from './daemon-socket-listener.js';
import { tlsIdentity, writeTrust } from './owned-human-harness.js';
import { TypedTerminal } from './passphrase-terminal-harness.js';
import { whileStartLockHeld } from './start-lock.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const recordedBoot = '3aefaee4-d987-42b5-9c93-5f2f9627b829';
const laterBoot = '9b1c2d3e-4f50-4a6b-8c7d-8e9fa0b1c2d3';
const recordedPid = 4_194_304;
const recordedTicks = '100';

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-run-state-'));
  roots.push(root);
  const stateDirectory = path.join(root, 'state');
  mkdirSync(path.join(root, 'home'), { mode: 0o700 });
  mkdirSync(path.join(stateDirectory, 'ipc'), { mode: 0o700, recursive: true });
  return {
    stateDirectory,
    configDirectory: path.join(root, 'config'),
    socketPath: path.join(stateDirectory, 'ipc', 'runtime.sock'),
    recordPath: path.join(stateDirectory, 'daemon-process.json'),
    env: {
      HOME: path.join(root, 'home'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
      STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory,
    } satisfies NodeJS.ProcessEnv,
  };
};

const known = (id: string) => ({ kind: 'known' as const, id });

const writeRecord = (
  recordPath: string,
  input: {
    readonly boot: ReturnType<typeof known> | { readonly kind: 'unknown' };
    readonly end: DaemonRunEnd;
    readonly pid?: number;
  },
): string => {
  const { boot, end, pid = recordedPid } = input;
  const startedAt = '2026-10-26T12:00:00.000Z';
  return writeRunRecord(
    path.dirname(recordPath),
    end.kind === 'failed_to_start'
      ? { version: 'daemon-process.v1', boot, startedAt, end }
      : {
          version: 'daemon-process.v2',
          boot,
          pid,
          startTimeTicks: recordedTicks,
          startedAt,
          end,
        },
  );
};

const lockHeldByRecordedProcess = async (
  stateDirectory: string,
  end: DaemonRunEnd = { kind: 'started' },
): Promise<LockHolder> => {
  const holder = await holdDaemonLock(stateDirectory);
  writeRunRecord(stateDirectory, {
    version: 'daemon-process.v2',
    boot: defaultHostFacts.bootIdentity(),
    pid: holder.pid,
    startTimeTicks: defaultHostFacts.processStartTime(holder.pid) ?? 'unknown',
    startedAt: '2026-10-26T12:00:00.000Z',
    end,
  });
  return holder;
};

const host = (overrides: Partial<HostFacts> = {}): HostFacts => ({
  kernelRelease: () => '6.8.0-45-generic',
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\n',
  linuxUser: () => 'ada',
  nodeVersion: () => 'v26.14.0',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'not used' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'not used' }),
  bootIdentity: () => known(recordedBoot),
  processStartTime: () => undefined,
  ...overrides,
});

const runWithStderr = async (
  argv: readonly string[],
  input: {
    readonly env: NodeJS.ProcessEnv;
    readonly host: HostFacts;
    readonly terminal?: TypedTerminal;
  },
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
    stdin: input.terminal ?? (Readable.from([]) as SecretInputStream),
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env: input.env,
    platform: 'linux',
    stdinIsTTY: input.terminal !== undefined,
    host: input.host,
    nodeEngineRange: cliPackage.engines.node,
  });
  const parsed: unknown = JSON.parse(out.trim().split('\n').at(-1) ?? '');
  const result =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return { code, result, err };
};

const run = async (
  argv: readonly string[],
  input: { readonly env: NodeJS.ProcessEnv; readonly host: HostFacts },
) => {
  const { code, result } = await runWithStderr(argv, input);
  return { code, result };
};

const daemonStatus = (input: { readonly env: NodeJS.ProcessEnv; readonly host: HostFacts }) =>
  run(['daemon', 'status'], input);

describe('stendar daemon status with the daemon down', () => {
  it('reports never_started when no daemon has written a run record', async () => {
    const installed = installation();

    const status = await daemonStatus({ env: installed.env, host: host() });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'never_started', bootIdentity: 'known' },
    });
  });

  it('reports not_started_since_restart when a started daemon was recorded under an earlier boot', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => known(laterBoot) }),
    });

    expect(status).toEqual({
      code: 0,
      result: {
        kind: 'daemon-status',
        runState: 'not_started_since_restart',
        bootIdentity: 'known',
      },
    });
  });

  it('reports not_started_since_restart instead of a start failure recorded under an earlier boot', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'failed_to_start', reason: 'untyped' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => known(laterBoot) }),
    });

    expect(status).toEqual({
      code: 0,
      result: {
        kind: 'daemon-status',
        runState: 'not_started_since_restart',
        bootIdentity: 'known',
      },
    });
  });

  it('reports stopped when stendar daemon stop ended the daemon in this boot', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'stopped' },
    });

    const status = await daemonStatus({ env: installed.env, host: host() });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'stopped', bootIdentity: 'known' },
    });
  });

  it('reports stopped for a deliberate stop recorded under an earlier boot', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'stopped' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => known(laterBoot) }),
    });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'stopped', bootIdentity: 'known' },
    });
  });

  it('reports stopped for a deliberate stop when the host boot ID cannot be read', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'stopped' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => ({ kind: 'unknown' }) }),
    });

    expect(status.result).toEqual({
      kind: 'daemon-status',
      runState: 'stopped',
      bootIdentity: 'unknown',
    });
  });

  it('reports exited_unexpectedly when the recorded running process no longer exists', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ processStartTime: () => undefined }),
    });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'exited_unexpectedly', bootIdentity: 'known' },
    });
  });

  it('reports exited_unexpectedly when the recorded process ID now belongs to a different process', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ processStartTime: (pid) => (pid === recordedPid ? '999' : undefined) }),
    });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'exited_unexpectedly', bootIdentity: 'known' },
    });
  });

  it('reports failed_to_start when the daemon exited during its start in this boot', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'failed_to_start', reason: 'untyped' },
    });

    const status = await daemonStatus({ env: installed.env, host: host() });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'failed_to_start', bootIdentity: 'known' },
    });
  });

  it('reports not_responding when the recorded process holds the daemon lock but does not answer liveness', async () => {
    const installed = installation();
    const holder = await lockHeldByRecordedProcess(installed.stateDirectory);

    const status = await daemonStatus({ env: installed.env, host: defaultHostFacts });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'not_responding', bootIdentity: 'known' },
    });
    expect(holder.runs()).toBe(true);
  });

  it('reports record_unreadable and exits 3 for a record in the old process-record shape', async () => {
    const installed = installation();
    writeFileSync(
      installed.recordPath,
      `${JSON.stringify({
        version: 'daemon-process.v1',
        pid: recordedPid,
        startTimeTicks: recordedTicks,
        startedAt: '2026-10-26T12:00:00.000Z',
      })}\n`,
    );

    const status = await daemonStatus({ env: installed.env, host: host() });

    expect(status).toEqual({
      code: 3,
      result: { kind: 'daemon-status', runState: 'record_unreadable', bootIdentity: 'known' },
    });
  });

  it('shows an unknown boot identity and skips the restart comparison when the host boot ID cannot be read', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => ({ kind: 'unknown' }) }),
    });

    expect(status.result).toEqual({
      kind: 'daemon-status',
      runState: 'exited_unexpectedly',
      bootIdentity: 'unknown',
    });
  });

  it('shows an unknown boot identity and skips the restart comparison when the record holds no boot ID', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, { boot: { kind: 'unknown' }, end: { kind: 'started' } });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => known(laterBoot) }),
    });

    expect(status.result).toEqual({
      kind: 'daemon-status',
      runState: 'exited_unexpectedly',
      bootIdentity: 'unknown',
    });
  });
});

interface Told {
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostFacts;
}

const everyRunStateCommand = async (input: Told) => {
  const terminal = new TypedTerminal(['an-unlock-passphrase-nobody-should-read']);
  const status = await runWithStderr(['daemon', 'status'], input);
  const doctor = await runWithStderr(['doctor'], input);
  const unlock = await runWithStderr(['daemon', 'unlock'], { ...input, terminal });
  return { status, doctor, unlock, passphraseReads: terminal.rawModes };
};

const expectUnknownEverywhere = (
  told: Awaited<ReturnType<typeof everyRunStateCommand>>,
  runStateDetail: unknown,
  step: string,
) => {
  const { status, doctor, unlock } = told;
  expect(status.result).toEqual({
    kind: 'daemon-status',
    runState: 'unknown',
    runStateDetail,
    bootIdentity: 'known',
  });
  expect(status.code).toBe(3);
  expect(status.err).toMatch(/^A daemon may still run: /u);
  expect(status.err).toContain(`. ${step}.\n`);
  expect(doctor.code).toBe(5);
  expect(doctor.result).toMatchObject({
    parts: matching.arrayContaining([
      {
        kind: 'run_state',
        state: 'unknown',
        cause: 'run_state_unknown',
        needsAction: true,
        step: 'Run `stendar daemon status`. It names the process or file in the way and what to do about it.',
      },
    ]),
  });
  expect(unlock.code).toBe(3);
  expect(unlock.result).toMatchObject({ kind: 'command-failed', code: 'daemon_unconfirmed' });
  expect(unlock.err).toContain(`${step}, then run \`stendar daemon start\`.\n`);
  expect(unlock.err).not.toContain('Unlock passphrase: ');
  const startAfterTheStep = `${step}, then run \`stendar daemon start\``;
  const unlockSaid = `${JSON.stringify(unlock.result)}${unlock.err}`;
  for (const said of [
    `${JSON.stringify(status.result)}${status.err}`,
    `${JSON.stringify(doctor.result)}${doctor.err}`,
    unlockSaid.replaceAll(startAfterTheStep, ''),
  ]) {
    expect(said).not.toContain('never_started');
    expect(said).not.toContain('not running');
    expect(said).not.toMatch(/stendar daemon (?:start|stop)|stendar setup/u);
  }
};

const listenerSearch = (socketPath: string): string =>
  `Find the program that listens there with \`fuser ${socketPath}\` and stop it`;

const listenerFound = (socketPath: string): string =>
  `a program answers on the daemon socket ${socketPath}, but nothing holds the daemon lock`;

const holderSearch = (stateDirectory: string): string =>
  `Find that process with \`fuser ${path.join(stateDirectory, 'occupancy.sqlite')}\`. If no other stendar command runs, end it. If that shows no process, restart this computer`;

const failingLookup = {
  processStartTime: () => {
    throw Object.assign(new Error('the process entry could not be read'), { code: 'EACCES' });
  },
};

describe('the run state when the liveness check cannot tell', () => {
  const answers = [
    {
      socket: 'a listener it cannot identify because the trust record is missing',
      answer: 'silent',
      trusted: false,
      contacts: 4,
    },
    {
      socket: 'a listener that never answers',
      answer: 'silent',
      trusted: true,
      contacts: 7,
    },
    {
      socket: 'a listener that closes at once',
      answer: 'closes',
      trusted: true,
      contacts: 7,
    },
  ] as const;

  it.each(answers)(
    'is unknown to stendar daemon status, stendar doctor and stendar daemon unlock, with a start advised only after the step that ends what is in the way, when no run record exists and the daemon socket holds $socket',
    async ({ answer, trusted, contacts }) => {
      const installed = installation();
      if (trusted) await writeTrust(installed.configDirectory, await tlsIdentity());
      const listener = await listenOnSocket(installed.socketPath, answer);

      try {
        const told = await everyRunStateCommand({ env: installed.env, host: host() });

        expectUnknownEverywhere(
          told,
          listenerFound(installed.socketPath),
          listenerSearch(installed.socketPath),
        );
        expect(told.passphraseReads).toEqual([]);
        expect(listener.contacts()).toBe(contacts);
      } finally {
        await listener.close();
      }
    },
    30_000,
  );

  it.each([{ trusted: true }, { trusted: false }])(
    'stays never_started when nothing listens on the socket file a daemon left behind (trust record present: $trusted)',
    async ({ trusted }) => {
      const installed = installation();
      if (trusted) await writeTrust(installed.configDirectory, await tlsIdentity());
      await leaveStaleSocket(installed.socketPath);

      const told = await everyRunStateCommand({ env: installed.env, host: host() });

      expect(told.status).toMatchObject({ code: 0, result: { runState: 'never_started' } });
      expect(told.doctor.err).toContain('run_state never_started');
      expect(told.unlock).toMatchObject({ code: 2, result: { code: 'not_running' } });
    },
  );
});

const unsettledLookups = [
  { lookup: 'has no start time', processStartTime: () => undefined },
  { lookup: 'cannot be looked up', processStartTime: failingLookup.processStartTime },
];

const recordedEnds: readonly {
  readonly record: string;
  readonly end: DaemonRunEnd;
  readonly runState: string;
}[] = [
  { record: 'started', end: { kind: 'started' }, runState: 'exited_unexpectedly' },
  { record: 'stopped', end: { kind: 'stopped' }, runState: 'stopped' },
  {
    record: 'failed to start',
    end: { kind: 'failed_to_start', reason: 'unlock_passphrase_rejected' },
    runState: 'failed_to_start',
  },
];

describe('the run state when the run record cannot settle whether the daemon still runs', () => {
  it.each(
    unsettledLookups.flatMap((lookup) => recordedEnds.map((ended) => ({ ...lookup, ...ended }))),
  )(
    'comes from the daemon lock when the recorded process $lookup and the record says it $record',
    async ({ processStartTime, end, runState }) => {
      const installed = installation();
      const holder = await holdDaemonLock(installed.stateDirectory);
      writeRecord(installed.recordPath, { boot: known(recordedBoot), end, pid: holder.pid });
      const told = { env: installed.env, host: host({ processStartTime }) };

      const held = await everyRunStateCommand(told);
      await holder.end();
      const free = await everyRunStateCommand(told);

      expectUnknownEverywhere(
        held,
        `a process holds the daemon lock ${path.join(installed.stateDirectory, 'occupancy.sqlite')}, and the daemon run record does not name it`,
        holderSearch(installed.stateDirectory),
      );
      expect(held.unlock.err).toContain(holderSearch(installed.stateDirectory));
      expect(held.passphraseReads).toEqual([]);
      expect(free.status).toMatchObject({ code: 0, result: { runState } });
      expect(free.unlock).toMatchObject({ code: 2, result: { code: 'not_running' } });
    },
    30_000,
  );

  it('does not matter to a daemon that answers', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, { boot: known(recordedBoot), end: { kind: 'started' } });

    const { report } = await checkRecordedDaemon(
      { ...installed, trustRecordPath: path.join(installed.configDirectory, 'trust.json') },
      host(failingLookup),
      async () => ({ kind: 'responding' }),
    );

    expect(publicRunState(report)).toEqual({ runState: 'running' });
  });
});

describe('the run state when the recorded process still runs', () => {
  it.each(recordedEnds)(
    'comes from the daemon lock and not from that process when the record says it $record',
    async ({ end, runState }) => {
      const installed = installation();
      const holder = await lockHeldByRecordedProcess(installed.stateDirectory, end);
      const told = { env: installed.env, host: defaultHostFacts };

      const held = await everyRunStateCommand(told);
      const lock = path.join(installed.stateDirectory, 'occupancy.sqlite');
      renameSync(lock, `${lock}.elsewhere`);
      const free = await everyRunStateCommand(told);

      expect(held.status).toMatchObject({ code: 0, result: { runState: 'not_responding' } });
      expect(held.unlock).toMatchObject({ code: 3, result: { code: 'not_responding' } });
      expect(free.status).toMatchObject({ code: 0, result: { runState } });
      expect(free.unlock).toMatchObject({ code: 2, result: { code: 'not_running' } });
      expect([...held.passphraseReads, ...free.passphraseReads]).toEqual([]);
      expect(holder.runs()).toBe(true);
    },
  );
});

describe('a failed start in the run record while the run state is unknown', () => {
  it.each(['socket_in_use', 'installation_occupied', 'readiness_timeout'] as const)(
    'stays in the stendar doctor report as history, with no advice drawn from it, when the start failed with %s',
    async (reason) => {
      const installed = installation();
      await writeTrust(installed.configDirectory, await tlsIdentity());
      writeRecord(installed.recordPath, {
        boot: known(recordedBoot),
        end: { kind: 'failed_to_start', reason },
      });
      const listener = await listenOnSocket(installed.socketPath, 'closes');

      try {
        const told = await everyRunStateCommand({ env: installed.env, host: host() });

        expectUnknownEverywhere(
          told,
          listenerFound(installed.socketPath),
          listenerSearch(installed.socketPath),
        );
        expect(told.doctor.result).toMatchObject({
          parts: matching.arrayContaining([
            { kind: 'last_start', state: reason, cause: 'last_start_failed', needsAction: false },
          ]),
        });
        expect(told.doctor.err).not.toContain(reason);
      } finally {
        await listener.close();
      }
    },
  );
});

describe('a recorded process that runs while the liveness check cannot tell', () => {
  it('is not_responding with the reason, and stendar doctor advises no restart', async () => {
    const installed = installation();
    await writeTrust(installed.configDirectory, await tlsIdentity());
    await lockHeldByRecordedProcess(installed.stateDirectory);
    const listener = await listenOnSocket(installed.socketPath, 'closes');

    try {
      const { status, doctor } = await everyRunStateCommand({
        env: installed.env,
        host: defaultHostFacts,
      });

      expect(status.result).toEqual({
        kind: 'daemon-status',
        runState: 'not_responding',
        runStateDetail: matching.stringMatching(/^the daemon socket gave no answer: \S/u),
        bootIdentity: 'known',
      });
      expect(doctor.err).toContain('run_state liveness_inconclusive: ');
      expect(doctor.err).not.toMatch(/stendar daemon (?:start|stop)/u);
    } finally {
      await listener.close();
    }
  });
});

describe('the run record under stendar daemon status and stendar doctor', () => {
  it('stays byte for byte unchanged after both commands report it', async () => {
    const installed = installation();
    const written = writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });
    const facts = host({ processStartTime: () => undefined });

    await daemonStatus({ env: installed.env, host: facts });
    await run(['doctor'], { env: installed.env, host: facts });

    expect(readFileSync(installed.recordPath, 'utf8')).toBe(written);
  });

  it('is reported by stendar doctor as a run-state part with the run state that stendar daemon status reports', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });
    const facts = host({ processStartTime: () => undefined });

    const status = await daemonStatus({ env: installed.env, host: facts });
    const doctor = await run(['doctor'], { env: installed.env, host: facts });

    expect(status.result).toMatchObject({ runState: 'exited_unexpectedly' });
    expect(doctor.result).toMatchObject({
      kind: 'doctor',
      parts: matching.arrayContaining([
        matching.objectContaining({
          kind: 'run_state',
          state: 'exited_unexpectedly',
          cause: 'exited_unexpectedly',
          needsAction: true,
        }),
      ]),
    });
  });
});

describe('stendar daemon stop with the daemon down', () => {
  it('reports a crashed daemon as not running on every call and keeps the record of the crash', async () => {
    const installed = installation();
    const written = writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });
    const facts = host({ processStartTime: () => undefined });

    const first = await run(['daemon', 'stop'], { env: installed.env, host: facts });
    const second = await run(['daemon', 'stop'], { env: installed.env, host: facts });

    expect([first, second]).toEqual([
      { code: 0, result: { kind: 'not-running' } },
      { code: 0, result: { kind: 'not-running' } },
    ]);
    expect(readFileSync(installed.recordPath, 'utf8')).toBe(written);
    expect((await daemonStatus({ env: installed.env, host: facts })).result).toMatchObject({
      runState: 'exited_unexpectedly',
    });
  });

  it('exits 3 with unavailable and keeps the record while a daemon start holds the start lock', async () => {
    const installed = installation();
    const written = writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });
    const stopped = await whileStartLockHeld(installed.stateDirectory, () =>
      run(['daemon', 'stop'], {
        env: installed.env,
        host: host({ processStartTime: () => undefined }),
      }),
    );

    expect(stopped).toEqual({
      code: 3,
      result: { kind: 'unavailable', detail: 'another daemon start is in progress' },
    });
    expect(readFileSync(installed.recordPath, 'utf8')).toBe(written);
  });

  it('exits 3 with start_in_progress and records nothing while another daemon start holds the start lock', async () => {
    const installed = installation();
    const written = writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'failed_to_start', reason: 'readiness_timeout' },
    });

    const started = await whileStartLockHeld(installed.stateDirectory, () =>
      run(['daemon', 'start'], { env: installed.env, host: host() }),
    );

    expect(started).toEqual({
      code: 3,
      result: matching.objectContaining({ kind: 'command-failed', code: 'start_in_progress' }),
    });
    expect(readFileSync(installed.recordPath, 'utf8')).toBe(written);
  });

  it('reports a daemon whose process ID now belongs to another process as not running', async () => {
    const installed = installation();
    const written = writeRecord(installed.recordPath, {
      boot: known(recordedBoot),
      end: { kind: 'started' },
    });

    const stopped = await run(['daemon', 'stop'], {
      env: installed.env,
      host: host({ processStartTime: (pid) => (pid === recordedPid ? '999' : undefined) }),
    });

    expect(stopped).toEqual({ code: 0, result: { kind: 'not-running' } });
    expect(readFileSync(installed.recordPath, 'utf8')).toBe(written);
  });
});

describe('stendar daemon start and stop when the start lock cannot be taken', () => {
  const unreadableLock = () => {
    const installed = installation();
    writeFileSync(path.join(installed.stateDirectory, 'composed-daemon-start.lock'), 'not-json');
    return { env: installed.env, detail: 'is not valid JSON' };
  };
  const stateDirectoryUnderAFile = () => {
    const installed = installation();
    const blocker = path.join(installed.stateDirectory, 'blocker');
    writeFileSync(blocker, '');
    const stateDirectory = path.join(blocker, 'state');
    return {
      env: { ...installed.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: stateDirectory },
      detail: `daemon start lock ${path.join(stateDirectory, 'composed-daemon-start.lock')} could not be taken (ENOTDIR)`,
    };
  };

  it.each([
    ['start', 'the start lock file is not valid JSON', unreadableLock],
    ['stop', 'the start lock file is not valid JSON', unreadableLock],
    ['start', 'the state directory cannot be created', stateDirectoryUnderAFile],
    ['stop', 'the state directory cannot be created', stateDirectoryUnderAFile],
  ] as const)(
    'stendar daemon %s exits 3 with start_lock_unavailable and writes only its message, with no stack trace, when %s',
    async (command, _cause, world) => {
      const { env, detail } = world();
      const outcome = await runWithStderr(['daemon', command], { env, host: host() });

      expect(outcome).toEqual({
        code: 3,
        result: {
          kind: 'command-failed',
          code: 'start_lock_unavailable',
          message: matching.stringContaining(detail),
        },
        err: matching.any(String),
      });
      const { result } = outcome;
      const message =
        typeof result === 'object' && result !== null && 'message' in result
          ? String(result.message)
          : undefined;
      expect(outcome.err).toBe(`${String(message)}\n`);
    },
  );
});

describe('a running daemon whose paths cannot be read', () => {
  const loops = [
    {
      at: 'the socket directory',
      part: (stateDirectory: string) => path.join(stateDirectory, 'ipc'),
    },
    { at: 'the state directory', part: (stateDirectory: string) => stateDirectory },
    { at: 'the parent of the state directory', part: path.dirname },
    {
      at: 'the lock file',
      part: (stateDirectory: string) => path.join(stateDirectory, 'occupancy.sqlite'),
    },
    {
      at: 'the lock marker',
      part: (stateDirectory: string) => path.join(stateDirectory, 'ipc', 'runtime-locked'),
    },
  ] as const;

  it.each(loops)(
    'still gets an answer from status and doctor, and is never called stopped or locked, when $at loops',
    async ({ part }) => {
      const installed = installation();
      const holder = await lockHeldByRecordedProcess(installed.stateDirectory);
      const socketDirectory = path.dirname(installed.socketPath);
      mkdirSync(socketDirectory, { recursive: true, mode: 0o700 });
      const broken = part(installed.stateDirectory);
      if (existsSync(broken)) renameSync(broken, `${broken}-away`);
      symlinkSync(broken, broken);

      const told = { env: installed.env, host: defaultHostFacts };
      const status = await runWithStderr(['daemon', 'status'], told);
      const doctor = await runWithStderr(['doctor'], told);

      expect(status.result).toMatchObject({
        kind: 'daemon-status',
        runState: matching.stringMatching(/^(?:not_responding|unknown)$/u),
      });
      expect(doctor.result).toMatchObject({ kind: 'doctor' });
      expect(`${status.err}${doctor.err}`).not.toMatch(/^\s+at /mu);
      expect(holder.runs()).toBe(true);
    },
  );

  it('is not called locked when the path to its lock marker cannot be read, and status says so', async () => {
    const installed = installation();
    await lockHeldByRecordedProcess(installed.stateDirectory);
    const socketDirectory = path.dirname(installed.socketPath);
    rmSync(socketDirectory, { recursive: true, force: true });
    symlinkSync(socketDirectory, socketDirectory);

    const status = await daemonStatus({ env: installed.env, host: defaultHostFacts });

    expect(status.result).toEqual({
      kind: 'daemon-status',
      runState: 'not_responding',
      runStateDetail: matching.stringMatching(
        /^Stendar cannot tell whether it runs locked \(ELOOP: /u,
      ),
      bootIdentity: 'known',
    });
  });
});
