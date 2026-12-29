import { spawn } from 'node:child_process';
import { addAbortListener } from 'node:events';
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
  const completion = Promise.withResolvers<Error | undefined>();
  const child = spawn(command, args, { signal, stdio: 'ignore' });
  child.once('error', completion.resolve);
  const ended = () => completion.resolve(undefined);
  child.once('exit', ended);
  using _cancelled = signal && addAbortListener(signal, ended);
  const cause = await completion.promise;
  const cancelled = signal?.aborted === true;
  if (!cancelled && cause === undefined && child.exitCode === 0) return;
  const status =
    child.pid !== undefined && child.exitCode !== null
      ? ` with exit code ${String(child.exitCode)}`
      : '';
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
  child.unref();
  throw reportExchangeFailure(unresolved, [child.pid]);
}
