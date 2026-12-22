import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { publicRunState } from '@stendar/client-protocol/installation';
import cliPackage from '../package.json' with { type: 'json' };
import { checkRecordedDaemon } from '../src/integration/daemon-launch.js';
import type { HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { matching } from '../../../tests/matchers.js';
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

const writeRecord = (
  recordPath: string,
  input: { readonly boot: unknown; readonly end: unknown; readonly pid?: number },
): string => {
  const contents = `${JSON.stringify({
    version: 'daemon-process.v1',
    boot: input.boot,
    pid: input.pid ?? recordedPid,
    startTimeTicks: recordedTicks,
    startedAt: '2026-10-26T12:00:00.000Z',
    end: input.end,
  })}\n`;
  writeFileSync(recordPath, contents);
  return contents;
};

const host = (overrides: Partial<HostFacts> = {}): HostFacts => ({
  kernelRelease: () => '6.8.0-45-generic',
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\n',
  linuxUser: () => 'ada',
  nodeVersion: () => 'v26.14.0',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'not used' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'not used' }),
  bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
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
  it('reports never_started when the launcher has written no run record', async () => {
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
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'started' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => ({ kind: 'known', id: laterBoot }) }),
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
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'failed_to_start', reason: 'untyped' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => ({ kind: 'known', id: laterBoot }) }),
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
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'stopped' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({ bootIdentity: () => ({ kind: 'known', id: laterBoot }) }),
    });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'stopped', bootIdentity: 'known' },
    });
  });

  it('reports stopped for a deliberate stop when the host boot ID cannot be read', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'failed_to_start', reason: 'untyped' },
    });

    const status = await daemonStatus({ env: installed.env, host: host() });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'failed_to_start', bootIdentity: 'known' },
    });
  });

  it('reports not_responding when the recorded process exists but does not answer liveness', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'started' },
    });

    const status = await daemonStatus({
      env: installed.env,
      host: host({
        processStartTime: (pid) => (pid === recordedPid ? recordedTicks : undefined),
      }),
    });

    expect(status).toEqual({
      code: 0,
      result: { kind: 'daemon-status', runState: 'not_responding', bootIdentity: 'known' },
    });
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
      boot: { kind: 'known', id: recordedBoot },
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
      host: host({ bootIdentity: () => ({ kind: 'known', id: laterBoot }) }),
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
  const [status, doctor, unlock] = await Promise.all([
    runWithStderr(['daemon', 'status'], input),
    runWithStderr(['doctor'], input),
    runWithStderr(['daemon', 'unlock'], { ...input, terminal }),
  ]);
  return { status, doctor, unlock, passphraseReads: terminal.rawModes };
};

const expectUnknownEverywhere = (
  told: Awaited<ReturnType<typeof everyRunStateCommand>>,
  runStateDetail: unknown,
) => {
  const { status, doctor, unlock } = told;
  expect(status.result).toEqual({
    kind: 'daemon-status',
    runState: 'unknown',
    runStateDetail,
    bootIdentity: 'known',
  });
  expect(status.code).toBe(3);
  expect(doctor.code).toBe(5);
  expect(doctor.result).toMatchObject({
    parts: matching.arrayContaining([
      {
        kind: 'run_state',
        state: 'unknown',
        cause: 'run_state_unknown',
        needsAction: true,
        step: 'Run `stendar daemon status` to see why Stendar could not tell whether the daemon runs. If the run state stays `unknown`, send this report to support.',
      },
    ]),
  });
  expect(unlock.code).toBe(3);
  expect(unlock.result).toMatchObject({ kind: 'command-failed', code: 'run_state_unknown' });
  expect(unlock.err).toContain('stendar doctor');
  expect(unlock.err).not.toContain('Unlock passphrase: ');
  for (const { result, err } of [status, doctor, unlock]) {
    const said = `${JSON.stringify(result)}${err}`;
    expect(said).not.toContain('never_started');
    expect(said).not.toContain('not running');
    expect(said).not.toMatch(/stendar daemon (?:start|stop)|stendar setup/u);
  }
};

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
      detail:
        'the installation trust record could not be read (ENOENT), so the daemon socket could not be identified',
    },
    {
      socket: 'a listener that never answers',
      answer: 'silent',
      trusted: true,
      detail: 'the daemon socket did not answer within 5 seconds',
    },
    {
      socket: 'a listener that closes at once',
      answer: 'closes',
      trusted: true,
      detail: matching.stringMatching(/^the daemon socket gave no answer: \S/u),
    },
  ] as const;

  it.each(answers)(
    'is unknown to stendar daemon status, stendar doctor and stendar daemon unlock, with no advice to start, when no run record exists and the daemon socket holds $socket',
    async ({ answer, trusted, detail }) => {
      const installed = installation();
      if (trusted) await writeTrust(installed.configDirectory, await tlsIdentity());
      const listener = await listenOnSocket(installed.socketPath, answer);

      try {
        const told = await everyRunStateCommand({ env: installed.env, host: host() });

        expectUnknownEverywhere(told, detail);
        expect(told.passphraseReads).toEqual([]);
        expect(listener.contacts()).toBe(3);
      } finally {
        await listener.close();
      }
    },
    30_000,
  );

  it.each([
    { record: 'a deliberate stop', bootId: recordedBoot, end: { kind: 'stopped' } },
    {
      record: 'a start that a wrong unlock passphrase failed',
      bootId: recordedBoot,
      end: { kind: 'failed_to_start', reason: 'unlock_passphrase_rejected' },
    },
    { record: 'a process that exited', bootId: recordedBoot, end: { kind: 'started' } },
    { record: 'a daemon from an earlier boot', bootId: laterBoot, end: { kind: 'started' } },
  ])(
    'is unknown rather than what the run record says when the record names $record and the daemon socket closes at once',
    async ({ bootId, end }) => {
      const installed = installation();
      await writeTrust(installed.configDirectory, await tlsIdentity());
      writeRecord(installed.recordPath, { boot: { kind: 'known', id: bootId }, end });
      const listener = await listenOnSocket(installed.socketPath, 'closes');

      try {
        const told = await everyRunStateCommand({ env: installed.env, host: host() });

        expectUnknownEverywhere(
          told,
          matching.stringMatching(/^the daemon socket gave no answer: \S/u),
        );
        expect(told.passphraseReads).toEqual([]);
      } finally {
        await listener.close();
      }
    },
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

describe('the run state when the start time of the recorded process cannot be read', () => {
  it('is unknown to stendar daemon status, stendar doctor and stendar daemon unlock while the kernel still knows the process ID', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'started' },
      pid: process.pid,
    });

    const told = await everyRunStateCommand({
      env: installed.env,
      host: host({ processStartTime: () => undefined }),
    });

    expectUnknownEverywhere(
      told,
      `the process table could not show whether daemon process ${String(process.pid)} from the run record still runs`,
    );
    expect(told.passphraseReads).toEqual([]);
  });
});

describe('the run state when looking up the recorded process fails', () => {
  it('is unknown with the reason to stendar daemon status, stendar doctor and stendar daemon unlock, and unlock asks for no passphrase', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'started' },
    });

    const told = await everyRunStateCommand({ env: installed.env, host: host(failingLookup) });

    expectUnknownEverywhere(told, 'the process entry could not be read (EACCES)');
    expect(told.passphraseReads).toEqual([]);
  });

  it('does not matter to a daemon that answers', async () => {
    const installed = installation();
    writeRecord(installed.recordPath, {
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'started' },
    });

    const { report } = await checkRecordedDaemon(
      { ...installed, trustRecordPath: path.join(installed.configDirectory, 'trust.json') },
      host(failingLookup),
      async () => ({ kind: 'responding' }),
    );

    expect(publicRunState(report)).toEqual({ runState: 'running' });
  });
});

describe('the run state when the run record says that the daemon ended and its process may still exist', () => {
  it.each([
    {
      ended: 'stopped',
      end: { kind: 'stopped' },
      process: 'cannot be told apart from an exit',
      lookup: () => undefined,
      detail: `the process table could not show whether daemon process ${String(process.pid)} from the run record still runs`,
    },
    {
      ended: 'stopped',
      end: { kind: 'stopped' },
      process: 'still runs',
      lookup: () => recordedTicks,
      detail: `daemon process ${String(process.pid)} still runs, though the run record says that it stopped`,
    },
    {
      ended: 'stopped',
      end: { kind: 'stopped' },
      process: 'cannot be looked up',
      lookup: failingLookup.processStartTime,
      detail: 'the process entry could not be read (EACCES)',
    },
    {
      ended: 'failed to start',
      end: { kind: 'failed_to_start', reason: 'unlock_passphrase_rejected' },
      process: 'cannot be told apart from an exit',
      lookup: () => undefined,
      detail: `the process table could not show whether daemon process ${String(process.pid)} from the run record still runs`,
    },
    {
      ended: 'failed to start',
      end: { kind: 'failed_to_start', reason: 'unlock_passphrase_rejected' },
      process: 'still runs',
      lookup: () => recordedTicks,
      detail: `daemon process ${String(process.pid)} from the last failed start has not exited`,
    },
  ] as const)(
    'is unknown, with no advice to start, when it $ended and that process $process',
    async (expected) => {
      const installed = installation();
      writeRecord(installed.recordPath, {
        boot: { kind: 'known', id: recordedBoot },
        end: expected.end,
        pid: process.pid,
      });

      const told = await everyRunStateCommand({
        env: installed.env,
        host: host({ processStartTime: expected.lookup }),
      });

      expectUnknownEverywhere(told, expected.detail);
      expect(told.passphraseReads).toEqual([]);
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
        boot: { kind: 'known', id: recordedBoot },
        end: { kind: 'failed_to_start', reason },
      });
      const listener = await listenOnSocket(installed.socketPath, 'closes');

      try {
        const told = await everyRunStateCommand({ env: installed.env, host: host() });

        expectUnknownEverywhere(
          told,
          matching.stringMatching(/^the daemon socket gave no answer: \S/u),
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
    writeRecord(installed.recordPath, {
      boot: { kind: 'known', id: recordedBoot },
      end: { kind: 'started' },
    });
    const listener = await listenOnSocket(installed.socketPath, 'closes');

    try {
      const { status, doctor } = await everyRunStateCommand({
        env: installed.env,
        host: host({ processStartTime: () => recordedTicks }),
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
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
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
      boot: { kind: 'known', id: recordedBoot },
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
