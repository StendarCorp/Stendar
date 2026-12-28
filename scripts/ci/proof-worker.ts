import { fork } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import { closeSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

import {
  processRunning,
  processStat,
  stopProcess,
} from '../../control/src/resources/process-signal.ts';
import { holdTermination } from '../../control/src/resources/termination.ts';
import { ownerRecord, runInCheckout } from './run-static-checks.ts';

export async function runWorkspace(
  command: { readonly cwd: string; readonly args: readonly string[] },
  active: string,
  signal: AbortSignal,
): Promise<number> {
  signal.throwIfAborted();
  writeFileSync(active + '.owner', ownerRecord(), { mode: 0o600, flag: 'wx' });
  const start = () =>
    fork(import.meta.filename, [active, ...command.args], {
      cwd: command.cwd,
      stdio: ['ignore', 2, 2, 'ipc'],
      detached: true,
      execArgv: [],
    });
  let child: ReturnType<typeof start>;
  try {
    child = start();
  } catch (cause) {
    rmSync(active + '.owner');
    throw cause;
  }
  child.once('error', () => {
    if (child.pid === undefined) rmSync(active + '.owner');
  });
  let status: number | undefined;
  child.once('message', (value: unknown) => {
    if (typeof value === 'number') status = value;
  });
  using _abort = addAbortListener(signal, () => {
    if (child.connected) child.disconnect();
  });
  const closed = once(child, 'close');
  await Promise.race([closed, once(child, 'disconnect')]);
  if (status === undefined) child.unref();
  else await closed;
  signal.throwIfAborted();
  if (child.exitCode !== 0 || status === undefined)
    throw new Error('Workspace supervisor failed in ' + command.cwd);
  return status;
}

async function withDescendants(run: () => Promise<number | null>, drained: () => void) {
  if (process.platform !== 'linux') {
    const status = await run();
    drained();
    return status;
  }
  const { dlopen, getInt32 } = await import('node:ffi');
  using libc = dlopen(null, {
    prctl: { arguments: ['i32', 'u64', 'u64', 'u64', 'u64'], return: 'i32' },
    __errno_location: { arguments: [], return: 'pointer' },
    waitpid: { arguments: ['i32', 'pointer', 'i32'], return: 'i32' },
  });
  const setChildSubreaper = 36;
  if (libc.functions.prctl(setChildSubreaper, 1n, 0n, 0n, 0n) !== 0)
    throw new Error('Cannot take ownership of detached workspace fixtures');
  const errno = libc.functions.__errno_location();
  const reap = (mode: 'poll' | 'wait') => {
    const noHang = 1;
    const pid = libc.functions.waitpid(-1, null, mode === 'poll' ? noHang : 0);
    if (pid > 0) return 'reaped';
    if (pid === 0) return 'pending';
    const code = getInt32(errno);
    if (code === constants.errno.ECHILD) return 'empty';
    if (code === constants.errno.EINTR) return 'interrupted';
    throw new Error('Cannot verify workspace process cleanup, waitpid errno ' + String(code));
  };
  const drain = async () => {
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline) {
      const state = reap('poll');
      if (state === 'empty') return;
      if (state !== 'pending') continue;
      const adopted = [];
      for (const name of readdirSync('/proc')) {
        if (performance.now() >= deadline) break;
        const child = processStat(Number(name));
        if (child?.parentPid === process.pid && processRunning(child)) adopted.push(child);
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      const graceMilliseconds = Math.min(500, remaining / 2);
      const stopped = await Promise.allSettled(
        adopted.map((child) => stopProcess(child, { graceMilliseconds })),
      );
      if (stopped.some((result) => result.status === 'rejected' || !result.value))
        throw new Error('A detached workspace fixture is still running');
      if (!adopted.length) await delay(Math.min(10, remaining));
    }
    throw new Error('Workspace cleanup deadline expired');
  };
  const retainUntilEmpty = async (cause: unknown): Promise<never> => {
    if (process.connected && process.disconnect) {
      const disconnected = new Promise<void>((resolve) => {
        process.once('disconnect', resolve);
      });
      process.disconnect();
      await disconnected;
    }
    closeSync(1);
    closeSync(2);
    while (reap('wait') !== 'empty') continue;
    drained();
    throw cause;
  };
  try {
    return await run();
  } finally {
    await drain().catch(retainUntilEmpty);
    drained();
  }
}

if (import.meta.main) {
  const [active, ...args] = process.argv.slice(2);
  if (!active || !process.connected) throw new Error('Expected a proof coordinator');
  const controller = new AbortController();
  const stop = () => controller.abort();
  const hold = holdTermination(stop, { longerCleanupMilliseconds: 10000 });
  process.once('disconnect', stop);
  let needsDrain = false;
  try {
    const status = await withDescendants(
      () => {
        controller.signal.throwIfAborted();
        writeFileSync(active + '.owner', ownerRecord(), { mode: 0o600 });
        needsDrain = true;
        return runInCheckout({
          name: process.cwd(),
          command: 'corepack',
          args: ['pnpm', ...args],
          cwd: process.cwd(),
          env: process.env,
          active,
          signal: controller.signal,
          stdio: ['ignore', 2, 2],
        });
      },
      () => {
        needsDrain = false;
      },
    );
    controller.signal.throwIfAborted();
    if (status === null) throw new Error('A workspace test command did not exit normally');
    process.send?.(status);
  } finally {
    if (!needsDrain) rmSync(active + '.owner');
    process.off('disconnect', stop);
    hold.release();
  }
}
