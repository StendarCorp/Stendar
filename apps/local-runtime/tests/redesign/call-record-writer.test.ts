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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { callRecordPath, previousCallRecordPath } from '@stendar/client-protocol/installation';
import { createCallRecorder, type CallRecorder } from '../../src/adapters/call-record.js';
import type { ListenerCall } from '../../src/adapters/client-protocol-listener.js';

const roots: string[] = [];
const descriptors: number[] = [];
const recorders: CallRecorder[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const recorder of recorders.splice(0)) recorder.close();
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
  const recorder = createCallRecorder({
    stateDirectory: directory,
    onWriteFailure: (code) => {
      failures.push(code);
    },
    now: () => clock,
  });
  recorders.push(recorder);
  return {
    record: recorder.record,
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
  clientReceived: null,
});

const waitOn = (
  input: {
    readonly principalId?: string;
    readonly recordId?: string;
    readonly answer?: 'wait-ended' | 'changed';
    readonly durationMs?: number;
  } = {},
): ListenerCall => ({
  facility: 'wait',
  record: { recordType: 'control-change', recordId: input.recordId ?? 'record-1' },
  principal: { kind: 'agent', id: input.principalId ?? 'agent-1' },
  outcome: { kind: 'answered', answer: input.answer ?? 'wait-ended' },
  durationMs: input.durationMs ?? 1000,
  requestId: 'wait-request',
  traceId: null,
  clientReceived: null,
});

const writtenWait = (
  input: {
    readonly principalId?: string;
    readonly recordId?: string;
    readonly outcome?: string;
    readonly folded?: number;
    readonly durationMs?: number;
  } = {},
) => ({
  facility: 'wait',
  recordType: 'control-change',
  recordId: input.recordId ?? 'record-1',
  principalKind: 'agent',
  principalId: input.principalId ?? 'agent-1',
  outcome: input.outcome ?? 'wait-ended',
  durationMs: input.durationMs ?? 1000,
  requestId: 'wait-request',
  ...(input.folded === undefined ? {} : { folded: input.folded }),
});

describe('the call record writer', () => {
  it('writes the first wait-ended line of a principal and record at once, then one line a minute for a client that keeps waiting, each the latest wait with the count of the others', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    for (let second = 0; second <= 120; second += 1) {
      calls.at(second * 1000);
      calls.record(waitOn({ durationMs: second }));
    }

    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(3);
    expect(recordedLines(directory)).toEqual([
      writtenWait({ durationMs: 0 }),
      writtenWait({ durationMs: 59, folded: 58 }),
      writtenWait({ durationMs: 119, folded: 59 }),
    ]);
  });

  it('writes the held waits of a principal and record within a second of the end of their minute when no call follows', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record(waitOn({ durationMs: 0 }));
    for (let second = 1; second <= 10; second += 1) {
      calls.at(second * 1000);
      calls.record(waitOn({ durationMs: second }));
    }
    calls.at(59_999);
    vi.advanceTimersByTime(2001);
    await expect.poll(() => recordedLines(directory)).toEqual([writtenWait({ durationMs: 0 })]);
    calls.at(60_000);
    vi.advanceTimersByTime(1000);

    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(2);
    expect(recordedLines(directory)).toEqual([
      writtenWait({ durationMs: 0 }),
      writtenWait({ durationMs: 10, folded: 9 }),
    ]);
  });

  it('writes the first wait-ended line at once again for a principal and record whose last minute held no waits', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record(waitOn({ durationMs: 0 }));
    calls.at(1000);
    calls.record(waitOn({ durationMs: 1 }));
    calls.at(60_000);
    vi.advanceTimersByTime(1000);
    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(2);
    calls.at(120_000);
    vi.advanceTimersByTime(1000);
    calls.at(121_000);
    calls.record(waitOn({ durationMs: 121 }));

    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(3);
    expect(recordedLines(directory)).toEqual([
      writtenWait({ durationMs: 0 }),
      writtenWait({ durationMs: 1 }),
      writtenWait({ durationMs: 121 }),
    ]);
  });

  it('writes the held waits before any other wait outcome on the same record, and writes that outcome on its own line', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record(waitOn({ durationMs: 0 }));
    calls.at(1000);
    calls.record(waitOn({ durationMs: 1 }));
    calls.at(2000);
    calls.record(waitOn({ durationMs: 2 }));
    calls.at(3000);
    calls.record(waitOn({ answer: 'changed', durationMs: 3 }));
    calls.at(4000);
    calls.record(waitOn({ durationMs: 4 }));

    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(4);
    expect(recordedLines(directory)).toEqual([
      writtenWait({ durationMs: 0 }),
      writtenWait({ durationMs: 2, folded: 1 }),
      writtenWait({ outcome: 'changed', durationMs: 3 }),
      writtenWait({ durationMs: 4 }),
    ]);
  });

  it('never holds a wait whose client received a protocol error instead of its answer, so its line keeps the mark', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record(waitOn({ durationMs: 0 }));
    calls.at(1000);
    calls.record({ ...waitOn({ durationMs: 1 }), clientReceived: 'REQUEST_TIMEOUT' });

    await expect.poll(() => recordedLines(directory).length).toBeGreaterThanOrEqual(2);
    expect(recordedLines(directory)).toEqual([
      writtenWait({ durationMs: 0 }),
      { ...writtenWait({ durationMs: 1 }), clientReceived: 'REQUEST_TIMEOUT' },
    ]);
  });

  it('holds the waits of 256 principal and record pairs, and writes the held waits of the oldest pair when a 257th opens its minute', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record(waitOn({ recordId: 'record-first', durationMs: 0 }));
    calls.at(1);
    calls.record(waitOn({ recordId: 'record-first', durationMs: 1 }));
    for (let index = 0; index < 255; index += 1) {
      calls.at(2 + index);
      calls.record(waitOn({ recordId: `record-${index}`, durationMs: 2 }));
    }
    calls.record(invocation('request-after-256'));
    await expect
      .poll(() => recordedLines(directory).map((line) => line.requestId))
      .toContain('request-after-256');
    expect(recordedLines(directory).filter((line) => line.recordId === 'record-first')).toEqual([
      writtenWait({ recordId: 'record-first', durationMs: 0 }),
    ]);
    calls.at(257);
    calls.record(waitOn({ recordId: 'record-255', durationMs: 2 }));

    await expect
      .poll(() => recordedLines(directory).filter((line) => line.recordId === 'record-first'))
      .toEqual([
        writtenWait({ recordId: 'record-first', durationMs: 0 }),
        writtenWait({ recordId: 'record-first', durationMs: 1 }),
      ]);
    expect(
      recordedLines(directory).filter(
        (line) => line.recordId !== 'record-first' && line.facility === 'wait',
      ),
    ).toEqual(
      Array.from({ length: 256 }, (_, index) =>
        writtenWait({ recordId: `record-${index}`, durationMs: 2 }),
      ),
    );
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

  it.each([0o644, 0o200])(
    'sets a call record with mode %o to owner read and write only and keeps its lines',
    async (mode) => {
      const directory = stateDirectory();
      writeFileSync(
        callRecordPath(directory),
        `${JSON.stringify({ level: 'info', msg: 'call', context: { requestId: 'earlier' } })}\n`,
      );
      chmodSync(callRecordPath(directory), mode);
      const calls = recorder(directory);
      calls.record(invocation('request-1'));

      await expect.poll(() => recordedLines(directory).length).toBe(2);
      expect(statSync(callRecordPath(directory)).mode & 0o777).toBe(0o600);
      expect(recordedLines(directory).map((line) => line.requestId)).toEqual([
        'earlier',
        'request-1',
      ]);
    },
  );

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

  it('writes the protocol error a client received instead of its answer, and leaves the field off every other line', async () => {
    const directory = stateDirectory();
    const calls = recorder(directory);
    calls.record({ ...invocation('request-late'), clientReceived: 'REQUEST_TIMEOUT' });
    calls.record({ ...invocation('request-too-large'), clientReceived: 'MALFORMED_RESPONSE' });
    calls.record(invocation('request-on-time'));

    await expect.poll(() => recordedLines(directory).length).toBe(3);
    expect(recordedLines(directory).map((line) => line.clientReceived)).toEqual([
      'REQUEST_TIMEOUT',
      'MALFORMED_RESPONSE',
      undefined,
    ]);
  });

  it('starts the next line on a new line when the file ends partway through a line that a failed write or a stop cut short', async () => {
    const directory = stateDirectory();
    writeFileSync(callRecordPath(directory), '{"context":{"facility":"inv', { mode: 0o600 });
    const calls = recorder(directory);
    const fileLines = () => readFileSync(callRecordPath(directory), 'utf8').split('\n');
    calls.record(invocation('request-after-cut'));
    await expect.poll(fileLines).toHaveLength(3);
    calls.record(invocation('request-next'));

    await expect.poll(fileLines).toHaveLength(4);
    const [cut, ...lines] = readFileSync(callRecordPath(directory), 'utf8').split('\n');
    expect(cut).toBe('{"context":{"facility":"inv');
    expect(
      lines.map((line) =>
        line === '' ? '' : LineSchema.parse(JSON.parse(line)).context.requestId,
      ),
    ).toEqual(['request-after-cut', 'request-next', '']);
  });

  it('counts the new line that ends a cut line toward the size limit, so a record that would pass 1 MiB by that byte rotates and the new file holds only the next line', async () => {
    const scratch = stateDirectory();
    const measured = recorder(scratch);
    measured.record(invocation('request-measured'));
    await expect.poll(() => recordedLines(scratch).length).toBe(1);
    const line = readFileSync(callRecordPath(scratch));
    const directory = stateDirectory();
    const cut = '{'.repeat(1_048_576 - line.byteLength);
    writeFileSync(callRecordPath(directory), cut, { mode: 0o600 });
    const calls = recorder(directory);
    calls.record(invocation('request-measured'));

    await expect.poll(() => existsSync(previousCallRecordPath(directory))).toBe(true);
    await expect.poll(() => recordedLines(directory).length).toBe(1);
    expect(readFileSync(previousCallRecordPath(directory), 'utf8')).toBe(cut);
    expect(readFileSync(callRecordPath(directory)).byteLength).toBe(line.byteLength);
    expect(recordedLines(directory).map((written) => written.requestId)).toEqual([
      'request-measured',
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
