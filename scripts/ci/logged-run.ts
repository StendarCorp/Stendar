import { spawnSync } from 'node:child_process';
import type { SpawnSyncReturns } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { callerEnvironment } from '../../formal/environment.ts';

export function runLogged<R extends object>({
  log,
  run,
  append = false,
}: {
  readonly log: string;
  readonly run: (descriptor: number) => R;
  readonly append?: boolean | undefined;
}): R & { readonly log: string } {
  const descriptor = openSync(log, append ? 'a' : 'w', 0o600);
  try {
    return { ...run(descriptor), log };
  } finally {
    closeSync(descriptor);
  }
}

export const frozenInstall = ({
  cwd,
  descriptor,
}: {
  readonly cwd: string;
  readonly descriptor: number;
}): SpawnSyncReturns<Buffer> =>
  spawnSync('corepack', ['pnpm', 'install', '--frozen-lockfile'], {
    cwd,
    env: callerEnvironment(),
    stdio: ['ignore', descriptor, descriptor],
  });
