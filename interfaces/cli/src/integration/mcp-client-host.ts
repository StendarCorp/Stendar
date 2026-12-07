import { spawn } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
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

const windowsDrives = '/mnt/';

const defaultTimeoutMs = 30_000;

const outputLimit = 1_048_576;

const searchPath = (value: string | undefined, wsl: boolean): readonly string[] =>
  (value ?? '')
    .split(':')
    .filter((entry) => path.isAbsolute(entry) && !(wsl && `${entry}/`.startsWith(windowsDrives)));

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

const spawnClient =
  (env: NodeJS.ProcessEnv, timeoutMs: number) =>
  (file: string, args: readonly string[]): Promise<ClientRun> =>
    new Promise((resolve) => {
      const child = spawn(file, args, {
        env,
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (stdout.length < outputLimit) stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        if (stderr.length < outputLimit) stderr += chunk;
      });
      child.on('error', (cause) => {
        resolve({ kind: 'failed', message: cause.message });
      });
      child.on('close', (code, signal) => {
        if (code !== null) {
          resolve({ kind: 'exited', code, stdout, stderr });
          return;
        }
        resolve({
          kind: 'failed',
          message: child.killed
            ? `it did not finish within ${String(timeoutMs / 1000)} seconds`
            : `it was stopped by ${signal ?? 'a signal'}`,
        });
      });
    });

export const nodeMcpClientHost = (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly wsl: boolean;
  readonly timeoutMs?: number;
}): McpClientHost => {
  const home = configured(input.env.HOME) ?? homedir();
  const directories = searchPath(input.env.PATH, input.wsl);
  return {
    claudeCodeConfig: path.join(configured(input.env.CLAUDE_CONFIG_DIR) ?? home, '.claude.json'),
    cursorConfig: path.join(home, ...cursorConfigInHome),
    locate: (program) =>
      directories.map((directory) => path.join(directory, program)).find(runsAsProgram),
    run: spawnClient(childEnvironment(input.env, directories), input.timeoutMs ?? defaultTimeoutMs),
  };
};
