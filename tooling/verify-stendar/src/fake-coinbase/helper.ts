import { execFile, type ExecException } from 'node:child_process';
import { aborted } from 'node:util';

import { childExit, childRunning } from '@stendar/control/resources/process-signal';

import { cleanupDetailLimit } from '../types.js';

const reports = new WeakMap<Error, { detail: string; pids: readonly number[] | undefined }>();

export const exchangeReport = (cause: unknown) =>
  cause instanceof Error ? reports.get(cause) : undefined;

export function reportExchangeFailure(failure: Error, pids?: readonly number[]): Error {
  reports.set(failure, { detail: failure.message.slice(0, cleanupDetailLimit), pids });
  return failure;
}

export const exchangeError = (detail: string, cause?: unknown) =>
  reportExchangeFailure(new Error(detail, { cause }));

export async function runExchangeHelper(
  operation: 'certificate preparation' | 'stop command',
  command: string,
  args: readonly string[],
  signal: AbortSignal | undefined,
  cleanupSignal = signal,
): Promise<void> {
  signal?.throwIfAborted();
  const completion = Promise.withResolvers<ExecException | null>();
  const child = execFile(command, args, { signal }, (cause) => completion.resolve(cause));
  const cause = await completion.promise;
  if (cause === null) return;
  const cancelled = signal?.aborted === true;
  const status = typeof cause.code === 'number' ? ` with exit code ${String(cause.code)}` : '';
  const reason = cancelled ? `${operation} was cancelled` : `${operation} failed${status}`;
  const failure = new Error(reason, { cause });
  if (child.pid === undefined || !childRunning(child)) throw reportExchangeFailure(failure);
  if (cancelled && cleanupSignal && !cleanupSignal.aborted) {
    await Promise.race([childExit(child), aborted(cleanupSignal, child)]);
  }
  if (!childRunning(child)) throw reportExchangeFailure(failure);
  const unresolved = new Error(
    `${reason}. The verifier could not confirm exit of fake Coinbase helper process ${String(child.pid)}`,
    { cause },
  );
  throw reportExchangeFailure(unresolved, [child.pid]);
}
