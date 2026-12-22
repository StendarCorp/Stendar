import { addAbortListener } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { requireLane } from '../../../tests/applicability.js';
import { inheritedProcessEnvironment } from '../src/process-environment.js';
import { runProductCommand, terminationGraceMs } from '../src/product-command.js';
import {
  processRunning,
  recordProcess,
  signalProcess,
  type RecordedProcess,
} from '@stendar/control/resources/process-signal';

const startedProcesses: RecordedProcess[] = [];

afterEach(() => {
  for (const owned of startedProcesses.splice(0)) {
    signalProcess(owned, 'SIGKILL');
  }
});

const socketPairReason = 'an unread close of a Linux socket-pair stdio channel resets the writer';

async function run(
  source: string,
  options: {
    readonly input?: string;
    readonly descriptorInput?: string;
    readonly timeoutMs?: number;
  } = {},
) {
  const watchdog =
    options.timeoutMs === undefined ? new AbortController().signal : AbortSignal.timeout(10_000);
  const expired = Promise.withResolvers<never>();
  let resumeOnAbort: Disposable | undefined;
  let output = '';
  let readyAt: number | undefined;
  const startClock = () => {
    vi.setTimerTickMode('interval');
  };
  if (options.timeoutMs !== undefined) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    resumeOnAbort = addAbortListener(watchdog, () => {
      startClock();
      expired.reject(new Error('the command had not ended after 10 seconds'));
    });
  }
  try {
    const command = runProductCommand({
      command: process.execPath,
      args: ['-e', source],
      cwd: process.cwd(),
      env: inheritedProcessEnvironment(),
      ...(options.input === undefined ? {} : { input: options.input }),
      ...(options.descriptorInput === undefined
        ? {}
        : { descriptor: { kind: 'input' as const, content: options.descriptorInput } }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      onStdout: (text) => {
        if (options.timeoutMs === undefined || readyAt !== undefined) return;
        output += text;
        const announced = /^pid (\d+)\n/m.exec(output);
        if (!announced) return;
        const owned = recordProcess(Number(announced[1]));
        if (owned === undefined) return;
        startedProcesses.push(owned);
        readyAt = performance.now();
        startClock();
      },
      signal: watchdog,
    });
    const result = await Promise.race([command, expired.promise]);
    watchdog.throwIfAborted();
    return {
      ...result,
      elapsedSinceReady: readyAt === undefined ? undefined : performance.now() - readyAt,
    };
  } finally {
    if (resumeOnAbort) {
      resumeOnAbort[Symbol.dispose]();
      vi.useRealTimers();
    }
  }
}

async function withUncaughtExceptions<T>(
  action: () => Promise<T>,
): Promise<{ readonly value: T; readonly uncaught: readonly unknown[] }> {
  const uncaught: unknown[] = [];
  const record = (error: unknown): void => {
    uncaught.push(error);
  };
  process.on('uncaughtExceptionMonitor', record);
  try {
    return { value: await action(), uncaught };
  } finally {
    process.off('uncaughtExceptionMonitor', record);
  }
}

describe('runProductCommand input channels', () => {
  it('returns the command status and output without an uncaught stream error when the command exits without reading its descriptor input', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: socketPairReason,
    });

    const { value, uncaught } = await withUncaughtExceptions(() =>
      run("require('node:fs').writeSync(1, JSON.stringify({ kind: 'already-running' }) + '\\n');", {
        descriptorInput: 'descriptor input the command never reads\n',
      }),
    );

    expect(uncaught).toEqual([]);
    expect(value).toMatchObject({ status: 0, stdout: '{"kind":"already-running"}\n' });
  });

  it('returns the command status without an uncaught stream error when the command closes stdin before its input is written', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: socketPairReason,
    });

    const { value, uncaught } = await withUncaughtExceptions(() =>
      run("require('node:fs').closeSync(0); process.exitCode = 3;", {
        input: 'x'.repeat(8 * 1_048_576),
      }),
    );

    expect(uncaught).toEqual([]);
    expect(value.status).toBe(3);
  });

  it('reaps a command that closes its descriptor input unread and keeps running once its time bound ends', async (context) => {
    requireLane(context, {
      lane: 'ubuntu-latest',
      condition: process.platform === 'linux',
      reason: socketPairReason,
    });

    const { value, uncaught } = await withUncaughtExceptions(() =>
      run(
        [
          "const fs = require('node:fs');",
          'fs.closeSync(3);',
          "fs.writeSync(1, 'pid ' + process.pid + '\\n');",
          'setInterval(() => {}, 1000);',
        ].join(' '),
        { descriptorInput: 'descriptor input the command never reads\n', timeoutMs: 1_000 },
      ),
    );

    expect(uncaught).toEqual([]);
    expect(value.status).toBeNull();
    expect(startedProcesses).toHaveLength(1);
    expect(processRunning(startedProcesses[0]!)).toBe(false);
  });

  it('returns the command result when the command reads its descriptor input before exiting', async () => {
    const result = await run(
      "const fs = require('node:fs'); fs.writeSync(1, fs.readFileSync(3, 'utf8').toUpperCase());",
      { descriptorInput: 'descriptor input\n' },
    );

    expect(result).toMatchObject({ status: 0, stdout: 'DESCRIPTOR INPUT\n' });
  });

  it('escalates to SIGKILL within the termination grace when a command ignores SIGTERM after its timeout', async () => {
    const result = await run(
      [
        "process.on('SIGTERM', () => require('node:fs').writeSync(2, 'ignored SIGTERM'));",
        "require('node:fs').writeSync(1, 'pid ' + process.pid + '\\n');",
        'setInterval(() => {}, 1000);',
      ].join(' '),
      { timeoutMs: 300 },
    );

    expect(result.status).toBeNull();
    expect(result.stderr).toContain('ignored SIGTERM');
    expect(result.elapsedSinceReady).toBeLessThan(300 + terminationGraceMs + 3_000);
    expect(startedProcesses).toHaveLength(1);
    expect(processRunning(startedProcesses[0]!)).toBe(false);
  });

  it('stops a background process holding stdout after a slow command starts and exits', async () => {
    const background = `
      function announceAfterExit() {
        if (process.ppid === Number(process.argv[1])) return setTimeout(announceAfterExit, 10);
        console.log('pid', process.pid);
      }
      announceAfterExit();
      setInterval(() => {}, 1000);
    `;
    const result = await run(
      [
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 450);',
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(background)}, String(process.pid)], { stdio: ['ignore', 'inherit', 'ignore'] });`,
        'process.exit(0);',
      ].join(' '),
      { timeoutMs: 300 },
    );

    expect({
      status: result.status,
      started: startedProcesses.length,
      running: startedProcesses.map((owned) => processRunning(owned)),
    }).toEqual({ status: 0, started: 1, running: [false] });
  });

  it.each([
    { left: 'stays quiet', print: '', reason: 'did not finish within 300 ms' },
    {
      left: 'prints too much',
      print: "process.stdout.write('x'.repeat(2 * 1_048_576));",
      reason: 'output exceeded the byte limit',
    },
  ])(
    'reports why it stopped the command, and what it left running, when a process it cannot recognize $left and holds stdout',
    async ({ print, reason }) => {
      const background = `
        function announceAfterExit() {
          if (process.ppid === Number(process.argv[1])) return setTimeout(announceAfterExit, 10);
          console.log('pid', process.pid);
          setTimeout(() => { ${print} }, 50);
        }
        announceAfterExit();
        setInterval(() => {}, 1000);
      `;
      const command = run(
        [
          'const env = { ...process.env };',
          'delete env.STENDAR_PROCESS_GROUP;',
          `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(background)}, String(process.pid)], { env, stdio: ['ignore', 'inherit', 'ignore'] });`,
          'process.exit(0);',
        ].join(' '),
        { timeoutMs: 300 },
      );

      await expect(command).rejects.toThrow(
        new RegExp(`${reason}.*could not be stopped.*left them running`, 'u'),
      );
      expect(startedProcesses.map((owned) => processRunning(owned))).toEqual([true]);
    },
  );

  it('ends with the reason it stopped the command, and sends nothing to a process outside the group that holds stdout', async () => {
    const outside = `
      process.on('SIGTERM', () => {});
      function announceAfterExit() {
        if (process.ppid === Number(process.argv[1])) return setTimeout(announceAfterExit, 10);
        console.log('pid', process.pid);
      }
      announceAfterExit();
      setInterval(() => {}, 1000);
    `;
    const command = run(
      [
        `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(outside)}, String(process.pid)], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }).unref();`,
        'process.exit(0);',
      ].join(' '),
      { timeoutMs: 300 },
    );

    await expect(command).rejects.toThrow(
      /did not finish within 300 ms.*a process outside its group kept its output open.*left running/u,
    );
    expect(startedProcesses.map((owned) => processRunning(owned))).toEqual([true]);
  });
});
