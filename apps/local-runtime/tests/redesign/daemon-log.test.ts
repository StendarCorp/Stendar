import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  ftruncateSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  daemonLogPath,
  daemonLogLockRetryMilliseconds,
} from '@stendar/client-protocol/installation';
import { disclosureDiagnosticsLockPath, OccupancyUnavailable } from '@stendar/control/lifecycle';
import { StateFileShortWrite } from '@stendar/control/resources/state-file';
import { readUnchangedDatabase } from '../../src/adapters/unchanged-database.js';
import { createDaemonLogger } from '../../src/composition/daemon.js';
import { logDaemonFailure } from '../../src/composition/executable-entry.js';
import { executableEntry, packageRoot } from './composition-harness.js';
import { isolatedChildEnvironment } from '../../../../tests/isolated-home.js';
import { matching } from '../../../../tests/matchers.js';

const mebibyte = 1_048_576;
const previousLogName = 'daemon-stderr.previous.log';
const workspaceRoot = path.resolve(fileURLToPath(import.meta.url), '../../../../..');

const roots: string[] = [];
const descriptors: number[] = [];
const holders: ChildProcess[] = [];

afterEach(() => {
  for (const holder of holders.splice(0)) holder.kill('SIGKILL');
  for (const descriptor of descriptors.splice(0)) closeSync(descriptor);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const installation = (prefix = 'stendar-daemon-log-') => {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  roots.push(root);
  const home = path.join(root, 'home');
  const state = path.join(root, 'state');
  const config = path.join(root, 'config');
  for (const directory of [home, state, config]) mkdirSync(directory, { mode: 0o700 });
  return {
    root,
    home,
    state,
    config,
    currentLog: daemonLogPath(state),
    previousLog: path.join(state, previousLogName),
    env: {
      HOME: home,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: state,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
    } satisfies NodeJS.ProcessEnv,
  };
};

type Installation = ReturnType<typeof installation>;

const launcherDescriptor = (file: string): number => {
  const descriptor = openSync(file, 'a', 0o600);
  descriptors.push(descriptor);
  return descriptor;
};

const daemonLogger = (
  installed: Installation,
  descriptor = launcherDescriptor(installed.currentLog),
) => createDaemonLogger({ env: installed.env, platform: 'linux', descriptor });

const lines = (file: string): readonly string[] =>
  existsSync(file)
    ? readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => line.length > 0)
    : [];

const messages = (file: string): readonly string[] =>
  lines(file).map((line) => {
    const parsed: unknown = JSON.parse(line);
    if (typeof parsed !== 'object' || parsed === null || !('msg' in parsed)) {
      throw new Error(`not a daemon log line: ${line}`);
    }
    return String(parsed.msg);
  });

const lineNumber = (message: string): number => Number(/^line (\d+) /u.exec(message)?.[1]);

const padding = 'pad '.repeat(225);

const writeLines = (logger: ReturnType<typeof daemonLogger>, from: number, to: number) => {
  for (let index = from; index < to; index += 1) logger.info(`line ${String(index)} ${padding}`);
};

describe('daemon log bound', () => {
  it('moves the log into the previous file and empties it before a line would take it past 1 MiB, losing no daemon line', () => {
    const installed = installation();
    const logger = daemonLogger(installed);
    const rotatedAt: number[] = [];
    const movedAtRotation: (readonly number[])[] = [];

    for (let index = 0; index < 3_000; index += 1) {
      const sizeBefore = statSync(installed.currentLog).size;
      writeLines(logger, index, index + 1);
      if (statSync(installed.currentLog).size < sizeBefore) {
        rotatedAt.push(index);
        movedAtRotation.push(messages(installed.previousLog).map(lineNumber));
      }
    }

    expect(rotatedAt.length).toBeGreaterThanOrEqual(2);
    expect(movedAtRotation).toEqual(
      rotatedAt.map((at, rotation) => {
        const from = rotatedAt[rotation - 1] ?? 0;
        return Array.from({ length: at - from }, (_, offset) => from + offset);
      }),
    );
    expect(statSync(installed.currentLog).size).toBeLessThanOrEqual(mebibyte);
    expect(statSync(installed.previousLog).size).toBeLessThanOrEqual(mebibyte);
    expect(statSync(installed.previousLog).mode & 0o777).toBe(0o600);
    const retained = [...messages(installed.previousLog), ...messages(installed.currentLog)].map(
      lineNumber,
    );
    expect(retained.at(-1)).toBe(2_999);
    expect(retained).toEqual(
      Array.from({ length: retained.length }, (_, offset) => 3_000 - retained.length + offset),
    );
    expect(retained.length).toBeGreaterThan(1_000);
  });

  it('keeps every line whole while another process appends to the same log through its own descriptor', async () => {
    const installed = installation();
    const logger = daemonLogger(installed);
    const writer = spawn(
      process.execPath,
      [
        '-e',
        `const fs = require('node:fs');
const fd = fs.openSync(process.argv[1], 'a');
let count = 0;
const timer = setInterval(() => {
  fs.writeSync(fd, JSON.stringify({ msg: 'other ' + count, other: 'o'.repeat(200) }) + '\\n');
  count += 1;
  if (count === 2000) { clearInterval(timer); fs.closeSync(fd); }
}, 1);`,
        installed.currentLog,
      ],
      { stdio: 'ignore' },
    );
    const exited = new Promise<void>((resolve) => {
      writer.once('exit', () => resolve());
    });

    let index = 0;
    while (writer.exitCode === null) {
      logger.info(`line ${String(index)} ${padding}`);
      index += 1;
      await new Promise((resolve) => {
        setImmediate(resolve);
      });
    }
    await exited;
    logger.info(`line ${String(index)} ${padding}`);

    const retained = [...messages(installed.previousLog), ...messages(installed.currentLog)];
    const daemonLines = retained.filter((message) => message.startsWith('line ')).map(lineNumber);
    expect(index).toBeGreaterThan(1_200);
    expect(daemonLines.at(-1)).toBe(index);
    expect(daemonLines).toEqual(
      Array.from(
        { length: daemonLines.length },
        (_, offset) => index - daemonLines.length + offset + 1,
      ),
    );
    expect(statSync(installed.previousLog).size).toBeLessThanOrEqual(mebibyte + 64 * 1_024);
    expect(statSync(installed.currentLog).size).toBeLessThanOrEqual(mebibyte + 64 * 1_024);
  }, 60_000);

  it('leaves a standard error that is not the installation daemon log, and the daemon log beside it, untouched past 1 MiB', () => {
    const installed = installation();
    const earlierRun = `${JSON.stringify({ msg: 'earlier detached run' })}\n`;
    writeFileSync(installed.currentLog, earlierRun, { mode: 0o600 });
    const elsewhere = path.join(installed.root, 'terminal.log');
    const logger = daemonLogger(installed, launcherDescriptor(elsewhere));

    writeLines(logger, 0, 1_500);

    expect(messages(elsewhere).map(lineNumber)).toEqual(
      Array.from({ length: 1_500 }, (_, index) => index),
    );
    expect(readFileSync(installed.currentLog, 'utf8')).toBe(earlierRun);
    expect(existsSync(installed.previousLog)).toBe(false);
  });

  it('never empties a standard error that is not the installation daemon log, even after that file is deleted', () => {
    const installed = installation();
    const elsewhere = path.join(installed.root, 'terminal.log');
    const descriptor = launcherDescriptor(elsewhere);
    const logger = daemonLogger(installed, descriptor);
    writeLines(logger, 0, 300);
    rmSync(elsewhere);

    writeLines(logger, 300, 1_500);

    expect(fstatSync(descriptor).size).toBeGreaterThan(mebibyte);
    expect(existsSync(installed.previousLog)).toBe(false);
  });

  const userFile = `${JSON.stringify({ msg: 'a file of the user' })}\n`;

  it.each([
    {
      change: 'deleted',
      apply: (installed: Installation) => {
        rmSync(installed.currentLog);
      },
      untouched: undefined,
    },
    {
      change: 'replaced by another file moved over its path',
      apply: (installed: Installation) => {
        const staged = path.join(installed.root, 'replacement.log');
        writeFileSync(staged, userFile, { mode: 0o600 });
        renameSync(staged, installed.currentLog);
      },
      untouched: (installed: Installation) => installed.currentLog,
    },
    {
      change: 'replaced by a symbolic link to another file',
      apply: (installed: Installation) => {
        const target = path.join(installed.root, 'link-target.log');
        writeFileSync(target, userFile, { mode: 0o600 });
        rmSync(installed.currentLog);
        symlinkSync(target, installed.currentLog);
      },
      untouched: (installed: Installation) => path.join(installed.root, 'link-target.log'),
    },
    {
      change: 'deleted with the whole state directory, so the diagnostics lock cannot be taken',
      apply: (installed: Installation) => {
        rmSync(installed.state, { recursive: true });
      },
      untouched: undefined,
    },
  ])(
    'empties the file the daemon writes in place before it passes 1 MiB, copying nothing, once its log is $change',
    ({ apply, untouched }) => {
      const installed = installation();
      const descriptor = launcherDescriptor(installed.currentLog);
      const logger = daemonLogger(installed, descriptor);
      writeLines(logger, 0, 300);
      apply(installed);

      writeLines(logger, 300, 3_300);

      expect(fstatSync(descriptor).size).toBeLessThanOrEqual(mebibyte);
      expect(existsSync(installed.previousLog)).toBe(false);
      if (untouched !== undefined)
        expect(readFileSync(untouched(installed), 'utf8')).toBe(userFile);
    },
  );

  it.each([
    { left: 'nothing', apply: (_installed: Installation, _moved: string) => undefined },
    {
      left: 'another regular file',
      apply: (installed: Installation) => {
        writeFileSync(installed.currentLog, userFile, { mode: 0o600 });
      },
    },
    {
      left: 'a named pipe',
      apply: (installed: Installation) => {
        execFileSync('mkfifo', ['-m', '600', installed.currentLog]);
      },
    },
    {
      left: 'a symbolic link to the moved log',
      apply: (installed: Installation, moved: string) => {
        symlinkSync(moved, installed.currentLog);
      },
    },
  ])(
    'leaves a moved daemon log whole, and $left at its old path untouched, because the user can still read it',
    ({ apply }) => {
      const installed = installation();
      const descriptor = launcherDescriptor(installed.currentLog);
      const logger = daemonLogger(installed, descriptor);
      writeLines(logger, 0, 300);
      const moved = path.join(installed.root, 'saved.log');
      renameSync(installed.currentLog, moved);
      apply(installed, moved);
      const left = lstatSync(installed.currentLog, { throwIfNoEntry: false });
      const leftContents =
        left?.isFile() === true ? readFileSync(installed.currentLog, 'utf8') : undefined;

      writeLines(logger, 300, 1_500);

      expect(messages(moved).map(lineNumber)).toEqual(
        Array.from({ length: 1_500 }, (_, index) => index),
      );
      expect(lstatSync(installed.currentLog, { throwIfNoEntry: false })?.ino).toBe(left?.ino);
      if (leftContents !== undefined)
        expect(readFileSync(installed.currentLog, 'utf8')).toBe(leftContents);
      expect(existsSync(installed.previousLog)).toBe(false);
    },
    30_000,
  );

  const olderPrevious = `${JSON.stringify({ msg: 'older previous' })}\n`;

  const wholeLinesTotalling = (bytes: number): { seeded: string; afterFirstLine: string } => {
    const later = Array.from(
      { length: 1_000 },
      (_, offset) => `${JSON.stringify({ msg: `line ${String(offset + 1)} ${padding}` })}\n`,
    ).join('');
    const firstLineFrame = Buffer.byteLength(`${JSON.stringify({ msg: 'line 0 ' })}\n`);
    const fill = bytes - Buffer.byteLength(later) - firstLineFrame;
    const first = `${JSON.stringify({ msg: `line 0 ${'p'.repeat(fill)}` })}\n`;
    return { seeded: `${first}${later}`, afterFirstLine: later };
  };

  it('moves a log of exactly 1 MiB of whole lines into the previous file whole', () => {
    const installed = installation();
    const { seeded } = wholeLinesTotalling(mebibyte);
    expect(Buffer.byteLength(seeded)).toBe(mebibyte);
    writeFileSync(installed.previousLog, olderPrevious, { mode: 0o600 });
    writeFileSync(installed.currentLog, seeded, { mode: 0o600 });
    const logger = daemonLogger(installed);

    writeLines(logger, 1_001, 1_002);

    expect(readFileSync(installed.previousLog, 'utf8')).toBe(seeded);
    expect(messages(installed.currentLog).map(lineNumber)).toEqual([1_001]);
  });

  it('moves only the newest whole lines that fit in 1 MiB when the log is exactly one byte over 1 MiB', () => {
    const installed = installation();
    const { seeded, afterFirstLine } = wholeLinesTotalling(mebibyte + 1);
    expect(Buffer.byteLength(seeded)).toBe(mebibyte + 1);
    writeFileSync(installed.previousLog, olderPrevious, { mode: 0o600 });
    writeFileSync(installed.currentLog, seeded, { mode: 0o600 });
    const logger = daemonLogger(installed);

    writeLines(logger, 1_001, 1_002);

    expect(readFileSync(installed.previousLog, 'utf8')).toBe(afterFirstLine);
    expect(messages(installed.currentLog).map(lineNumber)).toEqual([1_001]);
  });

  it('moves exactly 1 MiB of whole lines when the one byte before them is a line end', () => {
    const installed = installation();
    const { seeded } = wholeLinesTotalling(mebibyte);
    writeFileSync(installed.previousLog, olderPrevious, { mode: 0o600 });
    writeFileSync(installed.currentLog, `\n${seeded}`, { mode: 0o600 });
    const logger = daemonLogger(installed);

    writeLines(logger, 1_001, 1_002);

    expect(statSync(installed.previousLog).size).toBe(mebibyte);
    expect(readFileSync(installed.previousLog, 'utf8')).toBe(seeded);
    expect(messages(installed.currentLog).map(lineNumber)).toEqual([1_001]);
  });

  it('leaves out of the previous file a last line that another process is still appending', () => {
    const installed = installation();
    const unfinished = '{"msg":"other 0","other":"ooo';
    const { seeded } = wholeLinesTotalling(mebibyte - Buffer.byteLength(unfinished));
    writeFileSync(installed.currentLog, `${seeded}${unfinished}`, { mode: 0o600 });
    const logger = daemonLogger(installed);

    writeLines(logger, 1_001, 1_002);

    expect(readFileSync(installed.previousLog, 'utf8')).toBe(seeded);
    expect(messages(installed.currentLog).map(lineNumber)).toEqual([1_001]);
  });

  it('keeps the older previous file when the log is exactly one byte over 1 MiB and holds no line end', () => {
    const installed = installation();
    writeFileSync(installed.previousLog, olderPrevious, { mode: 0o600 });
    writeFileSync(installed.currentLog, 'x'.repeat(mebibyte + 1), { mode: 0o600 });
    const logger = daemonLogger(installed);

    writeLines(logger, 0, 1);

    expect(readFileSync(installed.previousLog, 'utf8')).toBe(olderPrevious);
    expect(messages(installed.currentLog).map(lineNumber)).toEqual([0]);
  });

  it('keeps the older previous file, and still empties the log, when the newest 1 MiB of the log holds no line end', () => {
    const installed = installation();
    writeFileSync(installed.previousLog, olderPrevious, { mode: 0o600 });
    writeFileSync(installed.currentLog, 'x'.repeat(mebibyte + 4_096), { mode: 0o600 });
    const logger = daemonLogger(installed);

    logger.info('line 0 after an unterminated megabyte');

    expect(readFileSync(installed.previousLog, 'utf8')).toBe(olderPrevious);
    expect(messages(installed.currentLog)).toEqual(['line 0 after an unterminated megabyte']);
  });

  it('keeps the daemon starting and copies only the newest whole lines within 1 MiB when an earlier log is over 2 GiB', () => {
    const installed = installation();
    const earlier = openSync(installed.currentLog, 'w', 0o600);
    ftruncateSync(earlier, 2 ** 31 + 4_096);
    closeSync(earlier);
    for (let index = 0; index < 1_200; index += 1)
      appendFileSync(
        installed.currentLog,
        `${JSON.stringify({ msg: `line ${String(index)} ${padding}` })}\n`,
      );
    const logger = daemonLogger(installed);

    expect(() => logger.info(`line 1200 ${padding}`)).not.toThrow();

    expect(statSync(installed.previousLog).size).toBeLessThanOrEqual(mebibyte);
    const previous = messages(installed.previousLog).map(lineNumber);
    expect(previous.at(-1)).toBe(1_199);
    expect(previous).toEqual(
      Array.from({ length: previous.length }, (_, offset) => 1_200 - previous.length + offset),
    );
    expect(messages(installed.currentLog).map(lineNumber)).toEqual([1_200]);
  });

  it('still empties the current log before it would pass 1 MiB when the previous file cannot be replaced, keeping the newest lines', () => {
    const installed = installation();
    mkdirSync(installed.previousLog);
    writeFileSync(path.join(installed.previousLog, 'occupied'), '');
    const logger = daemonLogger(installed);

    writeLines(logger, 0, 1_500);

    expect(statSync(installed.currentLog).size).toBeLessThanOrEqual(mebibyte);
    const retained = messages(installed.currentLog).map(lineNumber);
    expect(retained.at(-1)).toBe(1_499);
    expect(retained).toEqual(
      Array.from({ length: retained.length }, (_, offset) => 1_500 - retained.length + offset),
    );
    expect(retained.length).toBeLessThan(1_500);
  });

  it('never throws to the caller of the logger, even for a descriptor the bound cannot use', () => {
    const installed = installation();
    const logger = daemonLogger(installed, -1);

    expect(() => logger.info('line 0')).not.toThrow();
  });

  const holdingTheDiagnosticsLock = (installed: Installation) => {
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000_000)'], {
      stdio: 'ignore',
    });
    holders.push(holder);
    writeFileSync(
      disclosureDiagnosticsLockPath(installed.state),
      `${JSON.stringify({ pid: holder.pid })}\n`,
      { mode: 0o600 },
    );
  };

  const loggerOnClock = (installed: Installation, clock: { now: number }) =>
    createDaemonLogger({
      env: installed.env,
      platform: 'linux',
      descriptor: launcherDescriptor(installed.currentLog),
      now: () => clock.now,
    });

  it('waits for a lock another process holds at most once per retry period, not on every line past 1 MiB', () => {
    const installed = installation();
    holdingTheDiagnosticsLock(installed);
    const logger = loggerOnClock(installed, { now: 0 });
    writeLines(logger, 0, 1_100);

    const started = performance.now();
    writeLines(logger, 1_100, 1_200);
    const elapsed = performance.now() - started;

    expect(elapsed).toBeLessThan(2_000);
    expect(existsSync(installed.previousLog)).toBe(false);
    expect(statSync(installed.currentLog).size).toBeGreaterThan(mebibyte);
  }, 60_000);

  it('moves only the newest whole lines within 1 MiB into the previous file at the first attempt after the retry period once the lock is free', () => {
    const installed = installation();
    holdingTheDiagnosticsLock(installed);
    const clock = { now: 0 };
    const logger = loggerOnClock(installed, clock);
    writeLines(logger, 0, 1_200);
    rmSync(disclosureDiagnosticsLockPath(installed.state));

    writeLines(logger, 1_200, 1_201);
    expect(existsSync(installed.previousLog)).toBe(false);
    clock.now += daemonLogLockRetryMilliseconds;
    writeLines(logger, 1_201, 1_202);

    expect(statSync(installed.previousLog).size).toBeLessThanOrEqual(mebibyte);
    const previous = messages(installed.previousLog).map(lineNumber);
    expect(previous.at(-1)).toBe(1_200);
    expect(previous).toEqual(
      Array.from({ length: previous.length }, (_, offset) => 1_201 - previous.length + offset),
    );
    expect(messages(installed.currentLog).map(lineNumber)).toEqual([1_201]);
  }, 60_000);
});

describe('daemon log placeholders', () => {
  it('shows the state, config, release and home directories as placeholders in messages and stack frames, with the workspace root as the release', () => {
    const installed = installation();
    const logger = daemonLogger(installed);
    const failure = new Error('read failed');

    logger.error(
      `opened ${installed.state}/product.sqlite ${installed.config}/custody.json ${installed.home}/.profile ${workspaceRoot}/package.json`,
      { stack: failure.stack },
    );

    const [line] = lines(installed.currentLog);
    expect(line).not.toContain(installed.root);
    expect(line).not.toContain(workspaceRoot);
    const parsed: unknown = JSON.parse(line ?? '');
    expect(parsed).toMatchObject({
      msg: 'opened <state>/product.sqlite <config>/custody.json <home>/.profile <release>/package.json',
      context: {
        stack: matching.stringContaining(
          '<release>/apps/local-runtime/tests/redesign/daemon-log.test.ts:',
        ),
      },
    });
  });

  it('shows a state override with a trailing slash as the state placeholder before the directory exists', () => {
    const installed = installation();
    const state = path.join(installed.root, 'state-not-created-yet');
    const logger = createDaemonLogger({
      env: { ...installed.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: `${state}/` },
      platform: 'linux',
      descriptor: launcherDescriptor(path.join(installed.root, 'terminal.log')),
    });

    logger.info(`listening on ${state}/ipc/runtime.sock`);

    const [line] = lines(path.join(installed.root, 'terminal.log'));
    expect(line).not.toContain(installed.root);
    expect(JSON.parse(line ?? '')).toMatchObject({ msg: 'listening on <state>/ipc/runtime.sock' });
  });

  it('shows the resolved path of a symbolically linked state directory as the state placeholder', () => {
    const installed = installation();
    const linked = path.join(installed.root, 'linked-state');
    symlinkSync(installed.state, linked);
    const logger = createDaemonLogger({
      env: { ...installed.env, STENDAR_LOCAL_RUNTIME_STATE_DIR: linked },
      platform: 'linux',
      descriptor: launcherDescriptor(installed.currentLog),
    });

    logger.info(`opened ${realpathSync(installed.state)}/product.sqlite`);

    const [line] = lines(installed.currentLog);
    expect(line).not.toContain(installed.root);
    expect(JSON.parse(line ?? '')).toMatchObject({ msg: 'opened <state>/product.sqlite' });
  });

  it('shows the file URL spelling of a state directory whose path has a space as the state placeholder', () => {
    const installed = installation('stendar daemon log ');
    const logger = daemonLogger(installed);

    logger.info(`loaded ${pathToFileURL(path.join(installed.state, 'module.js')).href}`);

    const [line] = lines(installed.currentLog);
    expect(line).not.toContain(pathToFileURL(installed.root).pathname);
    expect(JSON.parse(line ?? '')).toMatchObject({ msg: 'loaded file://<state>/module.js' });
  });
});

describe('daemon failure line', () => {
  const accountId = '9f6c2b1e-4d3a-4b8e-a1f0-7c5d3e2b1a90';
  const amount = '98765.4321';
  const orderAmount = '12345.67';
  const accountCode = 'ACCT_12345678';
  const providerPayload = JSON.stringify({
    account_id: accountId,
    available_balance: { value: amount, currency: 'USD' },
  });

  const providerFailure = (): Error => {
    const response = Object.assign(new Error(`Coinbase answered ${providerPayload}`), {
      code: 'ECONNRESET',
      body: providerPayload,
      accountId,
    });
    const failure = new TypeError(
      `order for ${orderAmount} USD on account ${accountId} was not placed`,
      { cause: response },
    );
    return failure;
  };

  it('keeps amounts, account identifiers and raw provider payloads of a daemon failure out of the current and the previous log', () => {
    const installed = installation();
    const logger = daemonLogger(installed);

    logDaemonFailure(logger, providerFailure());
    writeLines(logger, 0, 1_200);
    logDaemonFailure(logger, providerFailure());
    logDaemonFailure(logger, { accountId, amount, payload: providerPayload });
    logDaemonFailure(
      logger,
      Object.assign(new Error('provider defect'), {
        _tag: 'ProviderDefect',
        reason: `refused ${orderAmount} for ${accountId}`,
        code: accountCode,
      }),
    );

    const written = `${readFileSync(installed.previousLog, 'utf8')}${readFileSync(installed.currentLog, 'utf8')}`;
    expect(lines(installed.previousLog).length).toBeGreaterThan(0);
    for (const value of [
      accountId,
      amount,
      orderAmount,
      'available_balance',
      'Coinbase answered',
      accountCode,
    ]) {
      expect(written).not.toContain(value);
    }
  });

  it('records the error classes, their codes and the stack frames with placeholders for support', () => {
    const installed = installation();
    const logger = daemonLogger(installed);

    logDaemonFailure(logger, providerFailure());

    const [line] = lines(installed.currentLog);
    const parsed: unknown = JSON.parse(line ?? '');
    expect(parsed).toMatchObject({
      level: 'error',
      msg: 'DaemonStartupFailed',
      context: {
        errors: [{ error: 'TypeError' }, { error: 'Error', code: 'ECONNRESET' }],
        stack: matching.stringMatching(
          /^ {4}at providerFailure \(<release>\/apps\/local-runtime\/tests\/redesign\/daemon-log\.test\.ts:\d+:\d+\)/u,
        ),
      },
    });
    expect(line).not.toContain(workspaceRoot);
  });
  it('writes DaemonStartupFailed and Unclassified for a daemon failure whose tag and cause name are API-key-shaped, and never the names', () => {
    const installed = installation();
    const logger = daemonLogger(installed);
    const tag = `K${randomBytes(32).toString('hex').slice(1)}`;
    const causeName = `K${randomBytes(32).toString('hex').slice(1)}`;

    logDaemonFailure(
      logger,
      Object.assign(
        new Error('startup refused', {
          cause: Object.assign(new Error('custody refused'), { name: causeName }),
        }),
        { _tag: tag },
      ),
    );

    const [line] = lines(installed.currentLog);
    const written: unknown = JSON.parse(line ?? '');
    expect({
      written,
      named: [tag, causeName].filter((name) => line?.includes(name)),
    }).toMatchObject({
      written: {
        msg: 'DaemonStartupFailed',
        context: { errors: [{ error: 'Unclassified' }, { error: 'Unclassified' }] },
      },
      named: [],
    });
  });

  it('records the system, resolver, Node, SQLite and producer error codes of a daemon failure and leaves out any other code', () => {
    const installed = installation();
    const logger = daemonLogger(installed);
    const coded = (code: string, cause?: Error): Error =>
      Object.assign(new Error(`failed with ${code}`, cause === undefined ? {} : { cause }), {
        code,
      });

    logDaemonFailure(
      logger,
      coded(
        'ECONNRESET',
        coded(
          'ENOTFOUND',
          coded(
            'EAI_AGAIN',
            coded(
              'SQLITE_IOERR_WRITE',
              coded(
                'ERR_MODULE_NOT_FOUND',
                coded(
                  'ERR_UNLISTED_STARTUP_CODE',
                  coded('QWERTYUIOPASDFGHJKLZXCVBNM', new StateFileShortWrite(32, 64)),
                ),
              ),
            ),
          ),
        ),
      ),
    );

    const [line] = lines(installed.currentLog);
    expect(JSON.parse(line ?? '')).toMatchObject({
      context: {
        errors: [
          { error: 'Error', code: 'ECONNRESET' },
          { error: 'Error', code: 'ENOTFOUND' },
          { error: 'Error', code: 'EAI_AGAIN' },
          { error: 'Error', code: 'SQLITE_IOERR_WRITE' },
          { error: 'Error', code: 'ERR_MODULE_NOT_FOUND' },
          { error: 'Error' },
          { error: 'Error' },
          { error: 'StateFileShortWrite', code: 'ESHORTWRITE' },
        ],
      },
    });
    expect(line).not.toContain('ERR_UNLISTED_STARTUP_CODE');
    expect(line).not.toContain('QWERTYUIOPASDFGHJKLZXCVBNM');
  });
});

describe('daemon uncaught failures', () => {
  const accountId = '0d4e6f8a-1b2c-4d3e-8f9a-0b1c2d3e4f5a';
  const amount = '45678.9012';

  const uncaughtIn = async (installed: Installation, failure: 'throw' | 'reject') => {
    const daemonModule = path.join(packageRoot, 'src/composition/daemon.ts');
    const script = `
const { createDaemonLogger } = await import(${JSON.stringify(daemonModule)});
const { reportUncaughtFailures } = await import(${JSON.stringify(executableEntry)});
reportUncaughtFailures(createDaemonLogger({ env: process.env, platform: process.platform, descriptor: process.stderr.fd }));
const failure = new TypeError(${JSON.stringify(`settled ${amount} on ${accountId} at ${installed.state}`)});
${failure === 'throw' ? 'setTimeout(() => { throw failure; }, 0);' : 'void Promise.reject(failure);'}
setTimeout(() => {}, 10_000);
`;
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: packageRoot,
        env: { ...isolatedChildEnvironment(), ...installed.env },
        stdio: ['ignore', 'ignore', launcherDescriptor(installed.currentLog)],
      },
    );
    return new Promise<number | null>((resolve) => {
      child.once('exit', (code) => resolve(code));
    });
  };

  it.each(['throw', 'reject'] as const)(
    'writes an uncaught failure (%s) as one classified line without its message, amounts, account identifiers or paths, and exits 1',
    async (failure) => {
      const installed = installation();

      const code = await uncaughtIn(installed, failure);

      expect(code).toBe(1);
      const written = readFileSync(installed.currentLog, 'utf8');
      for (const value of [accountId, amount, installed.root, workspaceRoot, 'settled']) {
        expect(written).not.toContain(value);
      }
      const [line, ...rest] = lines(installed.currentLog);
      expect(rest).toEqual([]);
      expect(JSON.parse(line ?? '')).toMatchObject({
        level: 'error',
        context: { errors: [{ error: 'TypeError' }] },
      });
    },
    60_000,
  );

  it('says what to do when the product database cannot be read', () => {
    const installed = installation();
    const databasePath = path.join(installed.state, 'product.sqlite');
    writeFileSync(databasePath, 'not a database');
    let refusal: unknown;
    try {
      readUnchangedDatabase(databasePath, (database) =>
        database.prepare('SELECT name FROM sqlite_schema').all(),
      );
    } catch (cause) {
      refusal = cause;
    }

    logDaemonFailure(
      daemonLogger(installed),
      new OccupancyUnavailable({ stateDirectory: installed.state, cause: refusal }),
    );

    const [line] = lines(installed.currentLog);
    expect(JSON.parse(line ?? '')).toMatchObject({
      level: 'error',
      msg: 'DatabaseReadRefused Close every program that has product.sqlite open, then start the daemon again. If it still does not start, keep the state directory as it is and contact support.',
      context: {
        errors: [
          { error: 'OccupancyUnavailable' },
          { error: 'DatabaseReadRefused' },
          { error: 'Error' },
        ],
      },
    });
  });
});
