import { constants, type Stats } from 'node:fs';
import { open, rename, type FileHandle } from 'node:fs/promises';
import { Data } from 'effect';
import {
  callRecordPath,
  fileErrorCode,
  previousCallRecordPath,
} from '@stendar/client-protocol/installation';
import { ConsoleLogger, type LogContext } from '@stendar/core/logger';
import type { CallOutcome, ListenerCall } from './client-protocol-listener.js';

const callRecordByteLimit = 1_048_576;

const pendingLineLimit = 1_000;
const foldedWaitKeyLimit = 256;
const ownerOnlyMode = 0o600;
const callRecordOpenFlags =
  constants.O_WRONLY |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

class CallRecordNotRegularFile extends Data.TaggedError('CallRecordNotRegularFile') {}

const failureCode = (cause: unknown): string =>
  cause instanceof CallRecordNotRegularFile ? cause._tag : (fileErrorCode(cause) ?? 'unknown');

const outcomeText = (outcome: CallOutcome): string => {
  switch (outcome.kind) {
    case 'answered':
      return outcome.answer;
    case 'refused':
      return outcome.code;
    case 'client-closed':
    case 'failed':
      return outcome.kind;
  }
};

const subjectContext = (call: ListenerCall): LogContext => {
  if (call.facility !== 'wait') return call.operation === null ? {} : { operation: call.operation };
  return call.record === null
    ? {}
    : { recordType: call.record.recordType, recordId: call.record.recordId };
};

const lineContext = (call: ListenerCall, folded: number): LogContext => ({
  facility: call.facility,
  ...subjectContext(call),
  principalKind: call.principal.kind,
  principalId: call.principal.id,
  outcome: outcomeText(call.outcome),
  durationMs: call.durationMs,
  ...(call.requestId === null ? {} : { requestId: call.requestId }),
  ...(call.traceId === null ? {} : { traceId: call.traceId }),
  ...(call.clientReceived === null ? {} : { clientReceived: call.clientReceived }),
  ...(folded === 0 ? {} : { folded }),
});

const waitKey = (call: ListenerCall): string | undefined =>
  call.facility === 'wait' && call.record !== null
    ? JSON.stringify([
        call.principal.kind,
        call.principal.id,
        call.record.recordType,
        call.record.recordId,
      ])
    : undefined;

const waitEnded = (outcome: CallOutcome): boolean =>
  outcome.kind === 'answered' && outcome.answer === 'wait-ended';

export interface CallRecorder {
  readonly record: (call: ListenerCall) => void;
  readonly close: () => void;
}

const heldWaitMilliseconds = 60_000;
const heldWaitCheckMilliseconds = 1_000;

interface HeldWaits {
  readonly openedAt: number;
  readonly held: { readonly count: number; readonly latest: ListenerCall } | undefined;
}

const lineEnd = 0x0a;

const lastByte = async (current: string, size: number): Promise<number | undefined> => {
  const reader = await open(
    current,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const last = Buffer.alloc(1);
    const { bytesRead } = await reader.read(last, 0, 1, size - 1);
    return bytesRead === 1 ? last[0] : undefined;
  } finally {
    await reader.close();
  }
};

const endsMidLine = async (current: string, size: number): Promise<boolean> => {
  if (size === 0) return false;
  const last = await lastByte(current, size).catch(() => undefined);
  return last !== undefined && last !== lineEnd;
};

const appendLines = async (stateDirectory: string, lines: Buffer): Promise<void> => {
  const current = callRecordPath(stateDirectory);
  const withOwnerOnlyFile = async <T>(
    use: (handle: FileHandle, file: Stats) => T | Promise<T>,
  ): Promise<T> => {
    const handle = await open(current, callRecordOpenFlags, ownerOnlyMode);
    try {
      const file = await handle.stat();
      if (!file.isFile()) throw new CallRecordNotRegularFile();
      if ((file.mode & 0o777) !== ownerOnlyMode) await handle.chmod(ownerOnlyMode);
      return await use(handle, file);
    } finally {
      await handle.close();
    }
  };
  const size = await withOwnerOnlyFile((_handle, file) => file.size);
  const lineStart = (await endsMidLine(current, size)) ? Buffer.of(lineEnd) : Buffer.alloc(0);
  const rotate = size > 0 && size + lineStart.byteLength + lines.byteLength > callRecordByteLimit;
  if (rotate) await rename(current, previousCallRecordPath(stateDirectory));
  await withOwnerOnlyFile((handle) =>
    handle.appendFile(rotate ? lines : Buffer.concat([lineStart, lines])),
  );
};

export const createCallRecorder = (input: {
  readonly stateDirectory: string;
  readonly onWriteFailure: (code: string) => void;
  readonly now?: () => number;
}): CallRecorder => {
  const now = input.now ?? (() => performance.now());
  const pending: Buffer[] = [];
  let draining = false;

  const takeBatch = (): Buffer => {
    let bytes = 0;
    let count = 0;
    for (const line of pending) {
      if (count > 0 && bytes + line.byteLength > callRecordByteLimit) break;
      bytes += line.byteLength;
      count += 1;
    }
    return Buffer.concat(pending.splice(0, count));
  };

  const drain = async (): Promise<void> => {
    while (pending.length > 0) {
      const batch = takeBatch();
      try {
        await appendLines(input.stateDirectory, batch);
      } catch (cause) {
        input.onWriteFailure(failureCode(cause));
      }
    }
    draining = false;
  };

  const logger = new ConsoleLogger(
    {},
    {
      write: (_level, payload) => {
        if (pending.length >= pendingLineLimit) {
          input.onWriteFailure('QUEUE_FULL');
          return;
        }
        pending.push(Buffer.from(`${payload}\n`));
        if (draining) return;
        draining = true;
        queueMicrotask(() => {
          void drain();
        });
      },
    },
  );

  const write = (call: ListenerCall, folded: number): void => {
    logger.info('call', lineContext(call, folded));
  };

  const windows = new Map<string, HeldWaits>();
  const close = (key: string, window: HeldWaits): void => {
    windows.delete(key);
    if (window.held !== undefined) write(window.held.latest, window.held.count - 1);
  };
  const closeEnded = (at: number): void => {
    for (const [key, window] of windows) {
      if (at - window.openedAt < heldWaitMilliseconds) continue;
      close(key, window);
      if (window.held !== undefined) windows.set(key, { openedAt: at, held: undefined });
    }
  };
  const closeOldestBeyondLimit = (): void => {
    for (const [key, window] of windows) {
      if (windows.size <= foldedWaitKeyLimit) return;
      close(key, window);
    }
  };
  const record = (call: ListenerCall): void => {
    closeEnded(now());
    const key = waitKey(call);
    if (key === undefined) {
      write(call, 0);
      return;
    }
    const window = windows.get(key);
    if (!waitEnded(call.outcome) || call.clientReceived !== null) {
      if (window !== undefined) close(key, window);
      write(call, 0);
      return;
    }
    if (window !== undefined) {
      windows.set(key, {
        openedAt: window.openedAt,
        held: { count: (window.held?.count ?? 0) + 1, latest: call },
      });
      return;
    }
    windows.set(key, { openedAt: now(), held: undefined });
    closeOldestBeyondLimit();
    write(call, 0);
  };

  const check = setInterval(() => {
    closeEnded(now());
  }, heldWaitCheckMilliseconds);

  return {
    record,
    close: () => {
      clearInterval(check);
    },
  };
};
