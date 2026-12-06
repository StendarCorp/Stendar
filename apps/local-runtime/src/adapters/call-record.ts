import { constants, type Stats } from 'node:fs';
import { open, rename, type FileHandle } from 'node:fs/promises';
import { Data } from 'effect';
import { callRecordPath, previousCallRecordPath } from '@stendar/client-protocol/installation';
import { ConsoleLogger, type LogContext } from '@stendar/core/logger';
import type { CallOutcome, ListenerCall } from './client-protocol-listener.js';

export const callRecordByteLimit = 1_048_576;

const pendingLineLimit = 1_000;
const waitFoldMilliseconds = 60_000;
const foldedWaitKeyLimit = 256;
const ownerOnlyMode = 0o600;
const callRecordOpenFlags =
  constants.O_WRONLY |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

class CallRecordNotRegularFile extends Data.TaggedError('CallRecordNotRegularFile') {}

const failureCode = (cause: unknown): string => {
  if (cause instanceof CallRecordNotRegularFile) return cause._tag;
  return cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
    ? cause.code
    : 'unknown';
};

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

interface FoldedWaits {
  readonly writtenAt: number;
  readonly folded: number;
}

const appendLines = async (stateDirectory: string, lines: Buffer): Promise<void> => {
  const current = callRecordPath(stateDirectory);
  const withOwnerOnlyFile = async <T>(
    use: (handle: FileHandle, file: Stats) => T | Promise<T>,
  ): Promise<T> => {
    const handle = await open(current, callRecordOpenFlags, ownerOnlyMode);
    try {
      const file = await handle.stat();
      if (!file.isFile()) throw new CallRecordNotRegularFile();
      if ((file.mode & ~ownerOnlyMode & 0o777) !== 0) await handle.chmod(ownerOnlyMode);
      return await use(handle, file);
    } finally {
      await handle.close();
    }
  };
  const size = await withOwnerOnlyFile((_handle, file) => file.size);
  if (size > 0 && size + lines.byteLength > callRecordByteLimit) {
    await rename(current, previousCallRecordPath(stateDirectory));
  }
  await withOwnerOnlyFile((handle) => handle.appendFile(lines));
};

export const createCallRecorder = (input: {
  readonly stateDirectory: string;
  readonly onWriteFailure: (code: string) => void;
  readonly now?: () => number;
}): ((call: ListenerCall) => void) => {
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

  const folds = new Map<string, FoldedWaits>();
  const forgetOldFolds = (at: number): void => {
    if (folds.size <= foldedWaitKeyLimit) return;
    for (const [key, fold] of folds) {
      if (folds.size <= foldedWaitKeyLimit && at - fold.writtenAt < waitFoldMilliseconds) return;
      folds.delete(key);
    }
  };
  const write = (call: ListenerCall, folded: number): void => {
    logger.info('call', lineContext(call, folded));
  };

  return (call) => {
    const key = waitKey(call);
    if (key === undefined) {
      write(call, 0);
      return;
    }
    const fold = folds.get(key);
    const folded = fold?.folded ?? 0;
    if (!waitEnded(call.outcome)) {
      folds.delete(key);
      write(call, folded);
      return;
    }
    const at = now();
    if (fold !== undefined && at - fold.writtenAt < waitFoldMilliseconds) {
      folds.set(key, { writtenAt: fold.writtenAt, folded: folded + 1 });
      return;
    }
    folds.delete(key);
    folds.set(key, { writtenAt: at, folded: 0 });
    forgetOldFolds(at);
    write(call, folded);
  };
};
