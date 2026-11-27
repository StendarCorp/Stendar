import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import cliPackage from '../package.json' with { type: 'json' };
import { acquireComposedDaemonStartLock } from '../src/integration/child-env.js';
import type { HostFacts } from '../src/integration/host-platform.js';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { matching } from '../../../tests/matchers.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const recordedBoot = '3aefaee4-d987-42b5-9c93-5f2f9627b829';
const laterBoot = '9b1c2d3e-4f50-4a6b-8c7d-8e9fa0b1c2d3';
const recordedPid = 4321;
const recordedTicks = '100';

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-run-state-'));
  roots.push(root);
  const stateDirectory = path.join(root, 'state');
  mkdirSync(path.join(root, 'home'), { mode: 0o700 });
  mkdirSync(stateDirectory, { mode: 0o700 });
  return {
    stateDirectory,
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
  input: { readonly boot: unknown; readonly end: unknown },
): string => {
  const contents = `${JSON.stringify({
    version: 'daemon-process.v1',
    boot: input.boot,
    pid: recordedPid,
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
  nodeVersion: () => 'v22.22.2',
  windowsProfileDirectory: async () => ({ kind: 'unavailable', reason: 'not used' }),
  wslVersion: async () => ({ kind: 'unavailable', reason: 'not used' }),
  bootIdentity: () => ({ kind: 'known', id: recordedBoot }),
  processStartTime: () => undefined,
  ...overrides,
});

const runWithStderr = async (
  argv: readonly string[],
  input: { readonly env: NodeJS.ProcessEnv; readonly host: HostFacts },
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
    env: input.env,
    platform: 'linux',
    stdinIsTTY: false,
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

const whileStartLockHeld = async <T>(stateDirectory: string, run: () => Promise<T>): Promise<T> => {
  const releaseLock = await acquireComposedDaemonStartLock(stateDirectory);
  try {
    return await run();
  } finally {
    await releaseLock();
  }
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
    return installed.env;
  };
  const stateDirectoryUnderAFile = () => {
    const installed = installation();
    const blocker = path.join(installed.stateDirectory, 'blocker');
    writeFileSync(blocker, '');
    return { ...installed.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: path.join(blocker, 'state') };
  };

  it.each([
    ['start', 'the start lock file is not valid JSON', unreadableLock, 'is not valid JSON'],
    ['stop', 'the start lock file is not valid JSON', unreadableLock, 'is not valid JSON'],
    [
      'start',
      'the state directory cannot be created',
      stateDirectoryUnderAFile,
      'daemon start lock could not be taken (ENOTDIR)',
    ],
    [
      'stop',
      'the state directory cannot be created',
      stateDirectoryUnderAFile,
      'daemon start lock could not be taken (ENOTDIR)',
    ],
  ] as const)(
    'stendar daemon %s exits 3 with start_lock_unavailable and writes only its message, with no stack trace, when %s',
    async (command, _cause, environment, detail) => {
      const outcome = await runWithStderr(['daemon', command], {
        env: environment(),
        host: host(),
      });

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
