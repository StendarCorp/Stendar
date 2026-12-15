import { spawnSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { delimiter, join } from 'node:path';

export const killCommand = 'kill';
export const namespaceCommands = ['unshare', 'mount', killCommand] as const;
const elevationCommand = 'sudo';
const elevationArguments = ['-n'] as const;
export const privilegedPath = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
const privilegedEnvironment = ['env', '-i', `PATH=${privilegedPath}`] as const;
const clockArgumentsKey = Symbol.for('stendar.test-clock.node-arguments');

export const elevationOptInVariable = 'STENDAR_VERIFY_ALLOW_SUDO';

export const elevationOptIn = (env: NodeJS.ProcessEnv = process.env): boolean =>
  env[elevationOptInVariable] === '1';

export type HostRedirectCapability =
  | { readonly kind: 'available'; readonly elevate: readonly string[] }
  | { readonly kind: 'unavailable'; readonly detail: string };

export const commandOnPath = (command: string, path = process.env.PATH ?? ''): boolean =>
  path
    .split(delimiter)
    .filter((directory) => directory !== '')
    .some((directory) => {
      try {
        accessSync(join(directory, command), constants.X_OK);
        return true;
      } catch {
        return false;
      }
    });

export const elevationAvailable = (): boolean =>
  spawnSync(elevationCommand, [...elevationArguments, 'true'], { stdio: 'ignore' }).status === 0;

export const hostRedirectCapability = (input: {
  readonly uid: number | undefined;
  readonly commands: readonly string[];
  readonly locate: (command: string) => boolean;
  readonly canElevate: () => boolean;
  readonly context: 'local' | 'ci';
  readonly optIn: boolean;
}): HostRedirectCapability => {
  if (input.uid === undefined) {
    return {
      kind: 'unavailable',
      detail: 'this platform has no user id, so it cannot hold a private mount namespace',
    };
  }
  const missing = input.commands.filter((command) => !input.locate(command));
  if (missing.length > 0) {
    return {
      kind: 'unavailable',
      detail: `${missing.join(' and ')} is not on PATH, and the fake Coinbase exchange needs it`,
    };
  }
  if (input.uid === 0) return { kind: 'available', elevate: [...privilegedEnvironment] };
  if (!input.locate(elevationCommand)) {
    return {
      kind: 'unavailable',
      detail: `a private mount namespace and the HTTPS port need root, and ${elevationCommand} is not on PATH`,
    };
  }
  if (input.context === 'local' && !input.optIn) {
    return {
      kind: 'unavailable',
      detail: `a private mount namespace and the HTTPS port need root, and this run would take it with ${elevationCommand} ${elevationArguments.join(' ')} on your own machine. Set ${elevationOptInVariable}=1 to let this run become root here.`,
    };
  }
  if (!input.canElevate()) {
    return {
      kind: 'unavailable',
      detail: `a private mount namespace and the HTTPS port need root, and ${elevationCommand} ${elevationArguments.join(' ')} cannot take it without a password`,
    };
  }
  return {
    kind: 'available',
    elevate: [elevationCommand, ...elevationArguments, ...privilegedEnvironment],
  };
};

export const dropPrivileges = (input: { readonly uid: number; readonly gid: number }): void => {
  if (process.getuid?.() === input.uid) return;
  process.setgroups?.([input.gid]);
  process.setgid?.(input.gid);
  process.setuid?.(input.uid);
  if (process.getuid?.() !== input.uid || process.getgid?.() !== input.gid) {
    throw new Error(`this process could not become uid ${input.uid} and gid ${input.gid}`);
  }
};

export const elevatedLaunch = (input: {
  readonly elevate: readonly string[];
  readonly command: string;
  readonly args: readonly string[];
}): { readonly command: string; readonly args: readonly string[] } => {
  const [elevation, ...rest] = input.elevate;
  return elevation === undefined
    ? { command: input.command, args: input.args }
    : { command: elevation, args: [...rest, input.command, ...input.args] };
};

const launcherClockArguments = (): readonly string[] => {
  const given: unknown = Reflect.get(Date, clockArgumentsKey);
  return Array.isArray(given) &&
    given.every((argument): argument is string => typeof argument === 'string')
    ? given
    : [];
};

export const nodeProgramCommand = (input: {
  readonly nodeExecutable: string;
  readonly program: string;
  readonly args: readonly string[];
}): readonly [string, ...string[]] => [
  input.nodeExecutable,
  ...launcherClockArguments(),
  input.program,
  ...input.args,
];
