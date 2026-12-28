import { fork } from 'node:child_process';
import { addAbortListener, once } from 'node:events';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { constants } from 'node:os';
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
  await once(child, 'close');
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
  const drain = async () => {
    const errno = libc.functions.__errno_location();
    const noHang = 1;
    for (;;) {
      const pid = libc.functions.waitpid(-1, null, noHang);
      if (pid < 0) {
        const code = getInt32(errno);
        if (code === constants.errno.ECHILD) break;
        throw new Error('Cannot verify workspace process cleanup, waitpid errno ' + String(code));
      }
      if (pid > 0) continue;
      const adopted = readdirSync('/proc').flatMap((name) => {
        const child = processStat(Number(name));
        return child?.parentPid === process.pid && processRunning(child) ? [child] : [];
      });
      const stopped = await Promise.all(
        adopted.map((child) => stopProcess(child, { graceMilliseconds: 500 })),
      );
      if (stopped.includes(false)) throw new Error('A detached workspace fixture is still running');
      if (!adopted.length) await delay(10);
    }
  };
  try {
    return await run();
  } finally {
    await drain();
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
