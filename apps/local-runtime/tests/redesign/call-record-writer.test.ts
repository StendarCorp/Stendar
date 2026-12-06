import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { callRecordPath } from '@stendar/client-protocol/installation';
import { createCallRecorder } from '../../src/adapters/call-record.js';
import type { ListenerCall } from '../../src/adapters/client-protocol-listener.js';

const roots: string[] = [];
const descriptors: number[] = [];

afterEach(() => {
  for (const descriptor of descriptors.splice(0)) closeSync(descriptor);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const stateDirectory = (): string => {
  const root = mkdtempSync(path.join(tmpdir(), 'stendar-call-record-'));
  roots.push(root);
  return root;
};

const LineSchema = z.object({
  level: z.literal('info'),
  msg: z.literal('call'),
  context: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

const recordedLines = (directory: string) =>
  (existsSync(callRecordPath(directory)) ? readFileSync(callRecordPath(directory), 'utf8') : '')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => LineSchema.parse(JSON.parse(line)).context);

const recorder = (directory: string) => {
  let clock = 0;
  const failures: string[] = [];
  const record = createCallRecorder({
    stateDirectory: directory,
    onWriteFailure: (code) => {
      failures.push(code);
    },
    now: () => clock,
  });
  return {
    record,
    failures,
    at: (milliseconds: number) => {
      clock = milliseconds;
    },
  };
};

const invocation = (requestId: string): ListenerCall => ({
  facility: 'invoke',
  operation: 'audit.read',
  principal: { kind: 'agent', id: 'agent-1' },
  outcome: { kind: 'answered', answer: 'ok' },
  durationMs: 3,
  requestId,
  traceId: `trace-${requestId}`,
  answeredByDeadline: false,
});

const waitOn = (
  input: {
    readonly principalId?: string;
    readonly recordId?: string;
    readonly answer?: 'wait-ended' | 'changed';
  } = {},
): ListenerCall => ({
  facility: 'wait',
  record: { recordType: 'control-change', recordId: input.recordId ?? 'record-1' },
  principal: { kind: 'agent', id: input.principalId ?? 'agent-1' },
  outcome: { kind: 'answered', answer: input.answer ?? 'wait-ended' },
  durationMs: 1000,
  requestId: 'wait-request',
  traceId: null,
  answeredByDeadline: false,
});

const writtenWait = (
  input: {
    readonly principalId?: string;
    readonly recordId?: string;
    readonly outcome?: string;
    readonly folded?: number;
  } = {},
) => ({
  facility: 'wait',
  recordType: 'control-change',
  recordId: input.recordId ?? 'record-1',
  principalKind: 'agent',
  principalId: input.principalId ?? 'agent-1',
  outcome: input.outcome ?? 'wait-ended',
  durationMs: 1000,
  requestId: 'wait-request',
  ...(input.folded === undefined ? {} : { folded: input.folded }),
});

describe('the call record writer', () => {
  it('writes one wait-ended line per principal and record each 60 seconds and puts the count of the waits it folded on the next line it writes for them', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    for (let second = 0; second <= 60; second += 1) {
      calls.at(second * 1000);
      calls.record(waitOn());
    }

    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(2);
    expect(recordedLines(directory)).toEqual([writtenWait(), writtenWait({ folded: 59 })]);
  });

  it('writes the next other wait outcome with the folded count, then writes the following wait-ended at once', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record(waitOn());
    calls.at(1000);
    calls.record(waitOn());
    calls.at(2000);
    calls.record(waitOn({ answer: 'changed' }));
    calls.at(3000);
    calls.record(waitOn());

    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(3);
    expect(recordedLines(directory)).toEqual([
      writtenWait(),
      writtenWait({ outcome: 'changed', folded: 1 }),
      writtenWait(),
    ]);
  });

  it('folds the waits of each principal and record apart from every other', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record(waitOn());
    calls.at(1000);
    calls.record(waitOn({ principalId: 'agent-2' }));
    calls.at(2000);
    calls.record(waitOn({ recordId: 'record-2' }));
    calls.at(3000);
    calls.record(waitOn());

    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(3);
    expect(recordedLines(directory)).toEqual([
      writtenWait(),
      writtenWait({ principalId: 'agent-2' }),
      writtenWait({ recordId: 'record-2' }),
    ]);
  });

  it('keeps at most 1,000 lines waiting to be written, drops the calls recorded beyond them and reports QUEUE_FULL', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    for (let index = 0; index < 1200; index += 1) calls.record(invocation(`request-${index}`));
    expect(calls.failures).toEqual(Array.from({ length: 200 }, () => 'QUEUE_FULL'));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    calls.record(invocation('request-sentinel'));

    await expect
      .poll(() => recordedLines(directory).at(-1)?.requestId, { timeout: 10_000 })
      .toBe('request-sentinel');
    expect(recordedLines(directory).map((line) => line.requestId)).toEqual([
      ...Array.from({ length: 1000 }, (_, index) => `request-${index}`),
      'request-sentinel',
    ]);
  });

  it('narrows a call record that others can read to owner-only and keeps its lines', async () => {
    const directory = stateDirectory();
    writeFileSync(
      callRecordPath(directory),
      `${JSON.stringify({ level: 'info', msg: 'call', context: { requestId: 'earlier' } })}\n`,
    );
    chmodSync(callRecordPath(directory), 0o644);
    const calls = recorder(directory);
    calls.record(invocation('request-1'));

    await expect.poll(() => recordedLines(directory).length).toBe(2);
    expect(statSync(callRecordPath(directory)).mode & 0o777).toBe(0o600);
    expect(recordedLines(directory).map((line) => line.requestId)).toEqual([
      'earlier',
      'request-1',
    ]);
  });

  it('refuses to write through a symbolic link at the call record path and reports ELOOP', async () => {
    const directory = stateDirectory();
    const target = path.join(directory, 'elsewhere.jsonl');
    writeFileSync(target, 'kept\n');
    symlinkSync(target, callRecordPath(directory));
    const calls = recorder(directory);
    calls.record(invocation('request-1'));

    await expect.poll(() => calls.failures).toEqual(['ELOOP']);
    expect(readFileSync(target, 'utf8')).toBe('kept\n');
  });

  it('refuses a call record path that is not a regular file', async () => {
    const directory = stateDirectory();
    expect(spawnSync('mkfifo', [callRecordPath(directory)]).status).toBe(0);
    descriptors.push(
      openSync(callRecordPath(directory), constants.O_RDONLY | constants.O_NONBLOCK),
    );
    const calls = recorder(directory);
    calls.record(invocation('request-1'));

    await expect.poll(() => calls.failures).toEqual(['CallRecordNotRegularFile']);
  });

  it('reports ENXIO for a pipe at the call record path that no process reads, without waiting for a reader, and writes the next call once the pipe is gone', async () => {
    const directory = stateDirectory();
    expect(spawnSync('mkfifo', [callRecordPath(directory)]).status).toBe(0);
    const calls = recorder(directory);
    calls.record(invocation('request-lost'));
    await expect.poll(() => calls.failures).toEqual(['ENXIO']);
    rmSync(callRecordPath(directory));
    calls.record(invocation('request-kept'));

    await expect
      .poll(() => recordedLines(directory).map((line) => line.requestId))
      .toEqual(['request-kept']);
  });

  it('marks the line of a call that the handler deadline answered first, and leaves the mark off every other line', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record({ ...invocation('request-late'), answeredByDeadline: true });
    calls.record(invocation('request-on-time'));

    await expect.poll(() => recordedLines(directory).length).toBe(2);
    expect(recordedLines(directory).map((line) => line.answeredByDeadline)).toEqual([
      true,
      undefined,
    ]);
  });

  it('drops a batch it cannot write and writes the calls recorded after it', async () => {
    const directory = stateDirectory();
    mkdirSync(callRecordPath(directory));
    const calls = recorder(directory);
    calls.record(invocation('request-lost'));
    await expect.poll(() => calls.failures).toEqual(['EISDIR']);
    rmSync(callRecordPath(directory), { recursive: true });
    calls.record(invocation('request-kept'));

    await expect.poll(() => recordedLines(directory).length).toBe(1);
    expect(recordedLines(directory)).toEqual([
      {
        facility: 'invoke',
        operation: 'audit.read',
        principalKind: 'agent',
        principalId: 'agent-1',
        outcome: 'ok',
        durationMs: 3,
        requestId: 'request-kept',
        traceId: 'trace-request-kept',
      },
    ]);
  });
});
