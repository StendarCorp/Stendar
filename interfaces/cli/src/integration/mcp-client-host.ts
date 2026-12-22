import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { nodeStateFileSystem } from '@stendar/control/resources/state-file';
import { startChildGroup, stopChildGroup } from '@stendar/control/resources/process-signal';
import { holdTermination, receivedSignal } from '@stendar/control/resources/termination';
import type { WindowsMounts } from './host-platform.js';
import { cursorConfigInHome, type ClientRun, type McpClientHost } from './mcp-client-config.js';

const childEnvironmentNames = [
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
] as const;

const defaultTimeoutMs = 30_000;

const outputLimit = 1_048_576;

const searchPath = (
  value: string | undefined,
  onWindowsMount: (location: string) => boolean,
): readonly string[] =>
  (value ?? '').split(':').filter((entry) => path.isAbsolute(entry) && !onWindowsMount(entry));

const runsAsProgram = (file: string): boolean => {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

const configured = (value: string | undefined): string | undefined =>
  value === undefined || value.length === 0 ? undefined : value;

const childEnvironment = (
  env: NodeJS.ProcessEnv,
  directories: readonly string[],
): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    childEnvironmentNames.flatMap((name) => {
      const value = configured(env[name]);
      return value === undefined ? [] : [[name, value]];
    }),
  ),
  PATH: directories.join(':'),
});

type Warnings = Pick<NodeJS.WritableStream, 'write'>;

const spawnClient =
  (env: NodeJS.ProcessEnv, timeoutMs: number, warnings: Warnings) =>
  (file: string, args: readonly string[]): Promise<ClientRun> =>
    new Promise((resolve) => {
      const signal = receivedSignal();
      if (signal !== undefined) {
        resolve({ kind: 'failed', message: `Stendar did not start it after ${signal}` });
        return;
      }
      const group = startChildGroup((mark) =>
        spawn(file, args, {
          env: { ...env, ...mark },
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
          windowsHide: true,
        }),
      );
      const { child } = group;
      let stdout = '';
      let stderr = '';
      let stopping = false;
      let settled = false;
      const settle = (run: ClientRun): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        held.release();
        resolve(run);
      };
      const stop = (reason: string): void => {
        if (stopping) return;
        stopping = true;
        child.stdout.destroy();
        child.stderr.destroy();
        const ended = (): void => {
          settle(
            child.exitCode === null
              ? { kind: 'failed', message: reason }
              : { kind: 'exited', code: child.exitCode, stdout, stderr },
          );
        };
        stopChildGroup(group, { signal: 'SIGKILL' }).then(ended, (cause: unknown) => {
          warnings.write(
            `Stendar could not stop everything ${file} started: ${cause instanceof Error ? cause.message : String(cause)}\n`,
          );
          ended();
        });
      };
      const timer = setTimeout(() => {
        stop(`it did not finish within ${String(timeoutMs / 1000)} seconds`);
      }, timeoutMs);
      const held = holdTermination((signal) => {
        stop(`Stendar stopped it on ${signal}`);
      });
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (stdout.length < outputLimit) stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        if (stderr.length < outputLimit) stderr += chunk;
      });
      child.on('error', (cause) => {
        settle({ kind: 'failed', message: cause.message });
      });
      child.on('close', (code, signal) => {
        if (stopping) return;
        settle(
          code === null
            ? { kind: 'failed', message: `it was stopped by ${signal ?? 'a signal'}` }
            : { kind: 'exited', code, stdout, stderr },
        );
      });
    });

export const nodeMcpClientHost = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly windowsMounts: WindowsMounts;
  readonly timeoutMs?: number;
  readonly stderr?: Warnings;
}): McpClientHost => {
  const home = configured(input.env.HOME) ?? homedir();
  const mounts = input.windowsMounts;
  const directories =
    mounts.kind === 'known' ? searchPath(input.env.PATH, mounts.onWindowsMount) : [];
  return {
    claudeCodeConfig: path.join(configured(input.env.CLAUDE_CONFIG_DIR) ?? home, '.claude.json'),
    cursorConfig: path.join(home, ...cursorConfigInHome),
    files: nodeStateFileSystem,
    locate: (program) => {
      if (mounts.kind === 'mount-table-unreadable') return { kind: 'mount-table-unreadable' };
      const found = directories
        .map((directory) => path.join(directory, program))
        .find((file) => runsAsProgram(file) && !mounts.onWindowsMount(file));
      return found === undefined ? { kind: 'not-found' } : { kind: 'found', path: found };
    },
    run: spawnClient(
      childEnvironment(input.env, directories),
      input.timeoutMs ?? defaultTimeoutMs,
      input.stderr ?? process.stderr,
    ),
  };
};
