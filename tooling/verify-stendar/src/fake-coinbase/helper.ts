import { execFile } from 'node:child_process';
import { aborted } from 'node:util';

import { childExit, childRunning } from '@stendar/control/resources/process-signal';

const unreleased = new WeakMap<Error, readonly number[]>();

export const unreleasedPids = (cause: unknown) =>
  cause instanceof Error ? unreleased.get(cause) : undefined;

export function withUnreleasedPids(failure: Error, pids: readonly number[]): Error {
  unreleased.set(failure, pids);
  return failure;
}

export async function runExchangeHelper(
  command: string,
  args: readonly string[],
  signal: AbortSignal | undefined,
  cleanupSignal = signal,
): Promise<void> {
  signal?.throwIfAborted();
  const completion = Promise.withResolvers<Error | null>();
  const child = execFile(command, args, { signal }, (cause) => completion.resolve(cause));
  const cause = await completion.promise;
  if (cause === null) return;
  if (child.pid === undefined || !childRunning(child)) throw cause;
  if (signal?.aborted === true && cleanupSignal && !cleanupSignal.aborted) {
    await Promise.race([childExit(child), aborted(cleanupSignal, child)]);
  }
  if (!childRunning(child)) throw cause;
  const failure = new Error(
    `could not confirm exit of fake Coinbase helper process ${String(child.pid)}`,
    { cause },
  );
  throw withUnreleasedPids(failure, [child.pid]);
}
