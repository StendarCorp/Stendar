import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  daemonLogPath,
  previousDaemonLogPath,
  writeEnrollmentClient,
} from '@stendar/client-protocol/installation';
import { runIntegrationArgv, type SecretInputStream } from '../src/integration/index.js';
import { processRunning, signalProcess } from '@stendar/control/resources/process-signal';
import { recordCustody } from './daemon-fixtures.js';

const mebibyte = 1_048_576;
const workspaceRoot = path.resolve(fileURLToPath(import.meta.url), '../../../..');
const unlockPassphrase = 'stendar-daemon-log-unlock-passphrase';
const roots: string[] = [];
const daemons: string[] = [];

const stopDaemon = (recordPath: string): void => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(recordPath, 'utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'pid' in parsed &&
      'startTimeTicks' in parsed &&
      typeof parsed.startTimeTicks === 'string'
    ) {
      signalProcess({ pid: Number(parsed.pid), startTime: parsed.startTimeTicks }, 'SIGKILL');
    }
  } catch {
    return;
  }
};

afterEach(() => {
  for (const recordPath of daemons.splice(0)) stopDaemon(recordPath);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const installation = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-cli-daemon-log-'));
  roots.push(root);
  for (const directory of ['config', 'state', 'home', 'tmp']) {
    mkdirSync(path.join(root, directory), { mode: 0o700 });
  }
  const state = path.join(root, 'state');
  const env = {
    HOME: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: path.join(root, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
    STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(state, 'protected-secrets.enc.json'),
    PATH: process.env.PATH,
  } satisfies NodeJS.ProcessEnv;
  recordCustody(env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR);
  writeEnrollmentClient(env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, {
    version: 'enrollment-client.v1',
    attemptId: 'enr_daemon_log',
    receipt: { kind: 'enrolled' },
  });
  const recordPath = path.join(state, 'daemon-process.json');
  daemons.push(recordPath);
  return {
    root,
    state,
    env,
    recordPath,
    currentLog: daemonLogPath(state),
    previousLog: previousDaemonLogPath(state),
  };
};

type Installation = ReturnType<typeof installation>;

const run = async (argv: readonly string[], env: NodeJS.ProcessEnv) => {
  const text = { out: '', err: '' };
  const sink = (stream: 'out' | 'err') =>
    new Writable({
      write(chunk, _encoding, callback) {
        text[stream] += String(chunk);
        callback();
      },
    });
  const code = await runIntegrationArgv(argv, {
    stdin: Readable.from([]) as SecretInputStream,
    stdout: sink('out'),
    stderr: sink('err'),
    env,
    platform: 'linux',
    stdinIsTTY: false,
  });
  return { code, ...text };
};

const startWith = async (installed: Installation, env: NodeJS.ProcessEnv) => {
  const file = path.join(installed.root, `unlock-${String(Date.now())}`);
  writeFileSync(file, unlockPassphrase, { mode: 0o600 });
  return run(
    ['daemon', 'start', '--unlock-secret-fd', String(openSync(file, 'r')), '--automation'],
    env,
  );
};

const readinessLine = '"msg":"runtime ready ';
const readinessBoundMilliseconds = 60_000;

const startDaemon = async (installed: Installation) => {
  const started = await startWith(installed, installed.env);
  if (started.code !== 0) throw new Error(`daemon start failed: ${started.err}`);
  await expect
    .poll(() => readFileSync(installed.currentLog, 'utf8'), {
      timeout: readinessBoundMilliseconds,
    })
    .toContain(readinessLine);
};

const daemonRunning = (installed: Installation): boolean => {
  const parsed: unknown = JSON.parse(readFileSync(installed.recordPath, 'utf8'));
  if (typeof parsed !== 'object' || parsed === null || !('pid' in parsed)) return false;
  return processRunning(Number(parsed.pid));
};

const seedLine = (index: number): string =>
  `${JSON.stringify({ msg: `seed ${String(index)}`, filler: 'f'.repeat(1_000) })}\n`;

describe('the daemon log of a real daemon', () => {
  it('moves the newest whole lines of a log that would pass 1 MiB into the previous file when the daemon starts', async () => {
    const installed = installation();
    const seededLines = Array.from({ length: 1_040 }, (_, index) => seedLine(index));
    const seeded = seededLines.join('');
    writeFileSync(installed.currentLog, seeded, { mode: 0o600 });

    await startDaemon(installed);

    const previous = readFileSync(installed.previousLog, 'utf8');
    const newestWithinLimit = seededLines.findIndex(
      (_, index) => Buffer.byteLength(seededLines.slice(index).join('')) <= mebibyte,
    );
    expect(Buffer.byteLength(seeded)).toBeGreaterThan(mebibyte);
    expect(previous).toBe(seededLines.slice(newestWithinLimit).join(''));
    expect(statSync(installed.currentLog).size).toBeLessThanOrEqual(mebibyte);
    expect(readFileSync(installed.currentLog, 'utf8')).toContain(readinessLine);
  }, 180_000);

  it('shows the state directory as a placeholder and no installation path in the log of a daemon start', async () => {
    const installed = installation();

    await startDaemon(installed);

    const current = readFileSync(installed.currentLog, 'utf8');
    expect(current).toContain('runtime ready <state>/ipc/runtime.sock');
    expect(current).not.toContain(installed.root);
  }, 180_000);

  const failedStart = async (installed: Installation, payload: string) => {
    const notDirectory = path.join(installed.root, payload);
    writeFileSync(notDirectory, '');
    return startWith(installed, {
      ...installed.env,
      STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE: path.join(
        notDirectory,
        'protected-secrets.enc.json',
      ),
    });
  };

  it('keeps amounts, account identifiers and a provider payload carried by a failed start out of the current and previous log files', async () => {
    const installed = installation();
    const accountId = '7c1d9e2f-3a4b-4c5d-8e6f-9a0b1c2d3e4f';
    const amount = '24680.1357';
    const payload = JSON.stringify({ account_id: accountId, available_balance: amount });
    const seeded = Array.from({ length: 1_040 }, (_, index) => seedLine(index)).join('');
    writeFileSync(installed.currentLog, seeded, { mode: 0o600 });

    const started = await failedStart(installed, payload);

    expect(started.code).not.toBe(0);
    const current = readFileSync(installed.currentLog, 'utf8');
    const previous = readFileSync(installed.previousLog, 'utf8');
    expect(current).toContain('"level":"error"');
    for (const value of [accountId, amount, 'available_balance', installed.root, workspaceRoot]) {
      expect(current).not.toContain(value);
      expect(previous).not.toContain(value);
    }
  }, 180_000);

  it('shows the stack frames of a failed start under the release placeholder', async () => {
    const installed = installation();

    const started = await failedStart(installed, 'custody-under-a-file');

    expect(started.code).not.toBe(0);
    expect(readFileSync(installed.currentLog, 'utf8')).toMatch(
      /at [^\n]*<release>\/apps\/local-runtime\/dist\//u,
    );
  }, 180_000);

  it('is emptied, with its previous file deleted, by stendar diagnostics clear while the daemon runs, and the daemon keeps the same file', async () => {
    const installed = installation();
    await startDaemon(installed);
    writeFileSync(installed.previousLog, seedLine(0), { mode: 0o600 });
    const before = statSync(installed.currentLog);
    expect(before.size).toBeGreaterThan(0);

    const cleared = await run(['diagnostics', 'clear'], installed.env);

    expect(cleared.code, cleared.err).toBe(0);
    expect(JSON.parse(cleared.out)).toEqual({ kind: 'diagnostics-cleared' });
    const after = statSync(installed.currentLog);
    expect(after.size).toBe(0);
    expect(after.ino).toBe(before.ino);
    expect(existsSync(installed.previousLog)).toBe(false);
    expect(daemonRunning(installed)).toBe(true);
  }, 180_000);
});
