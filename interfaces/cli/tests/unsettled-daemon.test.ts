import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { readProcessStartTime, writeEnrollmentClient } from '@stendar/client-protocol/installation';
import { processRunning, signalProcess } from '@stendar/control/resources/process-signal';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import {
  startCollectingStartupFailure,
  startRecordedDaemon,
} from '../src/integration/daemon-launch.js';
import type { HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { matching } from '../../../tests/matchers.js';
import { listenOnSocket } from './daemon-socket-listener.js';

const roots: string[] = [];
const inert: ChildProcess[] = [];

afterEach(() => {
  for (const child of inert.splice(0)) child.kill('SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const recordedBoot = '3aefaee4-d987-42b5-9c93-5f2f9627b829';
const launchedPid = 4_194_304;

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-unsettled-'));
  roots.push(root);
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  mkdirSync(path.join(root, 'home'), { mode: 0o700 });
  mkdirSync(path.join(state, 'ipc'), { mode: 0o700, recursive: true });
  writeEnrollmentClient(config, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_unsettled_daemon',
    receipt: { kind: 'enrolled' },
  });
  return {
    state,
    socketPath: path.join(state, 'ipc', 'runtime.sock'),
    recordPath: path.join(state, 'daemon-process.json'),
    leftoversPath: path.join(state, 'daemon-unsettled.json'),
    env: {
      HOME: path.join(root, 'home'),
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
    } satisfies NodeJS.ProcessEnv,
  };
};

type Installation = Omit<ReturnType<typeof installation>, 'env'> & {
  readonly env: NodeJS.ProcessEnv;
};

const inertProcess = async (): Promise<number> => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], {
    stdio: 'ignore',
  });
  inert.push(child);
  await once(child, 'spawn');
  if (child.pid === undefined) throw new Error('the inert process has no process ID');
  return child.pid;
};

const record = (installed: Installation, pid: number, end: unknown = { kind: 'started' }) => {
  const contents = `${JSON.stringify({
    version: 'daemon-process.v1',
    boot: { kind: 'known', id: recordedBoot },
    pid,
    startTimeTicks: '100',
    startedAt: '2026-11-15T06:00:00.000Z',
    end,
  })}\n`;
  writeFileSync(installed.recordPath, contents);
  return contents;
};

const host = (processStartTime: HostFacts['processStartTime'] = () => undefined): HostFacts => ({
  kernelRelease: () => '6.8.0-45-generic',
  mountTable: () => '/dev/sdc / ext4 rw,relatime 0 0\n',
  linuxUser: () => 'ada',
  nodeVersion: () => 'v26.15.1',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'not used' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'not used' }),
  bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
  processStartTime,
});

const run = async (
  argv: readonly string[],
  installed: Installation,
  processStartTime?: HostFacts['processStartTime'],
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
    stdin: Readable.from([]) as SecretInputStream,
    stdout: sink((chunk) => {
      out += chunk;
    }),
    stderr: sink((chunk) => {
      err += chunk;
    }),
    env: installed.env,
    platform: 'linux',
    stdinIsTTY: false,
    host: host(processStartTime),
    nodeEngineRange: cliPackage.engines.node,
  });
  const parsed: unknown = JSON.parse(out.trim().split('\n').at(-1) ?? 'null');
  const result =
    typeof parsed === 'object' && parsed !== null && 'result' in parsed ? parsed.result : parsed;
  return { code, result, err };
};

const child = (exits: boolean): ChildProcess => {
  const launched = Object.assign(new EventEmitter(), {
    pid: launchedPid,
    exitCode: null,
    signalCode: null,
    unref: vi.fn(),
    kill: vi.fn((signal: NodeJS.Signals) => {
      if (!exits) return true;
      setImmediate(() => {
        Object.assign(launched, { signalCode: signal });
        launched.emit('exit', null, signal);
      });
      return true;
    }),
  });
  return launched as unknown as ChildProcess;
};

const start = async (
  installed: Installation,
  input: {
    readonly launched?: ChildProcess;
    readonly ready?: boolean;
    readonly processStartTime?: HostFacts['processStartTime'];
  } = {},
) => {
  const launched = input.launched ?? child(true);
  const warnings: string[] = [];
  const spawnDaemon = vi.fn(() => Effect.succeed(startCollectingStartupFailure(launched)));
  const result = await Effect.runPromise(
    startRecordedDaemon({
      platform: 'linux',
      env: installed.env,
      host: host(input.processStartTime ?? ((pid) => (pid === launchedPid ? '7' : undefined))),
      readUnlockPassphrase: Effect.sync(() => ({
        kind: 'unlock' as const,
        bytes: Buffer.from('an-unlock-passphrase'),
      })),
      warnUnsettled: (unsettled) => {
        warnings.push(...unsettled.map(({ detail }) => detail));
      },
      dependencies: { spawnDaemon, waitForReady: () => Effect.succeed(input.ready ?? false) },
    }),
  );
  return { result, warnings, launched, launches: spawnDaemon.mock.calls.length };
};

const unconfirmed = (pid: number): string =>
  `the process table could not show whether daemon process ${String(pid)} from the run record still runs`;

const statusOf = async (installed: Installation) =>
  (await run(['daemon', 'status'], installed)).result;

const runStatesIn = (report: unknown): readonly unknown[] => {
  const parts =
    typeof report === 'object' && report !== null && 'parts' in report ? report.parts : undefined;
  if (!Array.isArray(parts)) return [];
  return parts.flatMap((part: unknown) =>
    typeof part === 'object' &&
    part !== null &&
    'kind' in part &&
    part.kind === 'run_state' &&
    'state' in part
      ? [part.state]
      : [],
  );
};

const mayStillRun = (pid: number) => ({
  kind: 'daemon-status',
  runState: 'unknown',
  runStateDetail: unconfirmed(pid),
  bootIdentity: 'known',
});

describe('stendar daemon stop when it cannot tell whether the recorded daemon runs', () => {
  it('says so, sends no signal, changes nothing and names the way to go on', async () => {
    const installed = installation();
    const pid = await inertProcess();
    const before = record(installed, pid);

    const stopped = await run(['daemon', 'stop'], installed);

    expect(stopped.code).toBe(3);
    expect(stopped.result).toMatchObject({ kind: 'command-failed', code: 'run_state_unknown' });
    expect(stopped.err).toContain(unconfirmed(pid));
    expect(stopped.err).toContain(`stendar daemon stop --despite process:${String(pid)}`);
    expect(processRunning(pid)).toBe(true);
    expect(readFileSync(installed.recordPath, 'utf8')).toBe(before);
  });

  it('stops exactly the process that --despite names and records the choice', async () => {
    const installed = installation();
    const pid = await inertProcess();
    record(installed, pid);

    const stopped = await run(['daemon', 'stop', '--despite', `process:${String(pid)}`], installed);

    expect(stopped).toMatchObject({ code: 0, result: { kind: 'stopped', pid } });
    expect(processRunning(pid)).toBe(false);
    expect(JSON.parse(readFileSync(installed.leftoversPath, 'utf8'))).toMatchObject({
      runs: [],
      choices: [{ command: 'stop', despite: `process:${String(pid)}`, at: matching.any(String) }],
    });
  });

  it('stops again when --despite names another process than the one it cannot check', async () => {
    const installed = installation();
    const pid = await inertProcess();
    record(installed, pid);

    const stopped = await run(['daemon', 'stop', '--despite', 'process:1'], installed);

    expect(stopped).toMatchObject({ code: 3, result: { code: 'run_state_unknown' } });
    expect(stopped.err).toContain(`--despite process:${String(pid)}`);
    expect(processRunning(pid)).toBe(true);
  });

  it('refuses a finding it never prints', async () => {
    const stopped = await run(['daemon', 'stop', '--despite', 'everything'], installation());

    expect(stopped.code).toBe(2);
    expect(stopped.err).toContain('--despite <finding>');
  });

  it('does not say that a daemon stopped when it can no longer read the start time after the signal', async () => {
    const installed = installation();
    const pid = await inertProcess();
    record(installed, pid);
    signalProcess({ pid, startTime: readProcessStartTime(pid) ?? '' }, 'SIGSTOP');
    let lookups = 0;
    const vanishing = () => {
      lookups += 1;
      return lookups === 1 ? '100' : undefined;
    };

    const stopped = await run(['daemon', 'stop'], installed, vanishing);

    expect(stopped).toMatchObject({ code: 3, result: { code: 'run_state_unknown' } });
    expect(await statusOf(installed)).toEqual(mayStillRun(pid));
  }, 30_000);

  it('names a process that a failed start left running, which the run record says never started', async () => {
    const installed = installation();
    const pid = await inertProcess();
    record(installed, pid, { kind: 'failed_to_start', reason: 'readiness_timeout' });

    const stopped = await run(['daemon', 'stop'], installed);

    expect(stopped).toMatchObject({ code: 3, result: { code: 'run_state_unknown' } });
    expect(stopped.err).toContain(`process:${String(pid)}`);
  });

  it('says that it cannot read the run record and changes nothing', async () => {
    const installed = installation();
    writeFileSync(installed.recordPath, 'not a run record');

    const stopped = await run(['daemon', 'stop'], installed);

    expect(stopped).toMatchObject({ code: 3, result: { code: 'run_state_unknown' } });
    expect(stopped.err).toContain(`the run record ${installed.recordPath} cannot be read`);
    expect(readFileSync(installed.recordPath, 'utf8')).toBe('not a run record');
  });

  it('does not say that nothing runs while something answers on the daemon socket', async () => {
    const installed = installation();
    const listener = await listenOnSocket(installed.socketPath, 'closes');
    try {
      const stopped = await run(['daemon', 'stop'], installed);

      expect(stopped).toMatchObject({ code: 3, result: { code: 'run_state_unknown' } });
      expect(stopped.err).toContain(installed.socketPath);
    } finally {
      await listener.close();
    }
  });
});

describe('a start over a daemon that it cannot check', () => {
  it('warns, goes on, and leaves that daemon visible after the new one failed', async () => {
    const installed = installation();
    const pid = await inertProcess();
    record(installed, pid);

    const started = await start(installed);

    expect(started).toMatchObject({
      result: { kind: 'start-failed', reason: 'readiness_timeout' },
      warnings: [unconfirmed(pid)],
      launches: 1,
    });
    expect(await statusOf(installed)).toEqual(mayStillRun(pid));
    expect((await run(['daemon', 'stop'], installed)).err).toContain(`process:${String(pid)}`);
  });

  it('leaves that daemon visible when the start found the socket in use', async () => {
    const installed = installation();
    const pid = await inertProcess();
    record(installed, pid);
    const listener = await listenOnSocket(installed.socketPath, 'closes');
    try {
      expect((await start(installed)).result).toEqual({
        kind: 'start-failed',
        reason: 'socket_in_use',
      });
    } finally {
      await listener.close();
    }

    expect(await statusOf(installed)).toEqual(mayStillRun(pid));
  });

  it('warns about a run record that it cannot read and keeps its bytes', async () => {
    const installed = installation();
    writeFileSync(installed.recordPath, 'not a run record');

    const started = await start(installed, { ready: true });

    expect(started).toMatchObject({
      result: { kind: 'started', pid: launchedPid },
      warnings: [`the run record ${installed.recordPath} cannot be read`],
    });
    const kept = readdirSync(installed.state).filter((entry) => entry.includes('.unreadable-'));
    expect(kept.map((entry) => readFileSync(path.join(installed.state, entry), 'utf8'))).toEqual([
      'not a run record',
    ]);
  });

  it('stops its own child when the start time of that child can no longer be read', async () => {
    const installed = installation();
    let lookups = 0;

    const { launched } = await start(installed, {
      processStartTime: () => {
        lookups += 1;
        return lookups === 1 ? '7' : undefined;
      },
    });

    expect(launched.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('a report about an installation that changes while Stendar checks it', () => {
  const changingInstallation = () => {
    const observed = installation();
    const next = installation();
    record(next, launchedPid);
    let state = observed.state;
    const env: NodeJS.ProcessEnv = { ...observed.env };
    Object.defineProperty(env, 'STENDAR_LOCAL_RUNTIME_STATE_DIR', {
      enumerable: true,
      get: () => {
        const current = state;
        setImmediate(() => {
          state = next.state;
        });
        return current;
      },
    });
    return { observed, next, changing: { ...observed, env } };
  };

  it('gives no run state of either installation in stendar doctor', async () => {
    const { changing } = changingInstallation();

    const { result } = await run(['doctor'], changing);

    expect(runStatesIn(result)).toEqual(['unknown']);
  });

  it('gives no run state and no audit reason of either installation in the support bundle', async () => {
    const { changing, observed } = changingInstallation();
    const file = path.join(path.dirname(observed.state), 'bundle.json');

    await run(['support-bundle', file], changing);

    const bundle: unknown = JSON.parse(readFileSync(file, 'utf8'));
    expect(bundle).toMatchObject({ audit: { kind: 'not_read', reason: 'daemon_state_unknown' } });
    expect(
      runStatesIn(
        typeof bundle === 'object' && bundle !== null && 'doctor' in bundle
          ? bundle.doctor
          : undefined,
      ),
    ).toEqual(['unknown']);
  });
});
