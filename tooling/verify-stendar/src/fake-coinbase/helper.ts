import { execFile } from 'node:child_process';
import { aborted } from 'node:util';

import { childExit, childRunning } from '@stendar/control/resources/process-signal';

export class UnreleasedHelper extends Error {
  readonly pid: number;

  constructor(pid: number, cause: unknown) {
    super(`could not confirm exit of fake Coinbase helper process ${String(pid)}`, { cause });
    this.pid = pid;
  }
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
  if (childRunning(child)) throw new UnreleasedHelper(child.pid, cause);
  throw cause;
}
