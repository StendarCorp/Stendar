import { afterEach, describe, expect, it } from 'vitest';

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

function run(
  source: string,
  options: {
    readonly input?: string;
    readonly descriptorInput?: string;
    readonly timeoutMs?: number;
  } = {},
) {
  return runProductCommand({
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
      const announced = /^pid (\d+)$/m.exec(text);
      const owned = announced === null ? undefined : recordProcess(Number(announced[1]));
      if (owned !== undefined) startedProcesses.push(owned);
    },
    signal: new AbortController().signal,
  });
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
          "fs.writeSync(1, 'pid ' + process.pid + '\\n');",
          'fs.closeSync(3);',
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
    const started = Date.now();
    const result = await run(
      [
        "process.on('SIGTERM', () => undefined);",
        "require('node:fs').writeSync(1, 'pid ' + process.pid + '\\n');",
        'setInterval(() => {}, 1000);',
      ].join(' '),
      { timeoutMs: 300 },
    );

    expect(result.status).toBeNull();
    expect(Date.now() - started).toBeLessThan(300 + terminationGraceMs + 3_000);
    expect(startedProcesses).toHaveLength(1);
    expect(processRunning(startedProcesses[0]!)).toBe(false);
  });

  it('stops a background process holding stdout after a slow command starts and exits', async () => {
    const result = await run(
      [
        'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 450);',
        "const kept = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'] });",
        "require('node:fs').writeSync(1, 'pid ' + kept.pid + '\\n');",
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
});
