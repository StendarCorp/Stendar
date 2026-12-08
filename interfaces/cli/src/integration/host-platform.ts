import { spawn } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { release, userInfo } from 'node:os';
import path from 'node:path';
import {
  isWsl as isWslKernel,
  readHostBootIdentity,
  readProcessStartTime,
  type DaemonRunHost,
} from '@stendar/client-protocol/installation';
import { errnoCodeOf } from './errno.js';

interface WindowsLookupInput {
  readonly env: NodeJS.ProcessEnv;
  readonly mountTable: string;
}

type WindowsLookup<Found> =
  | ({ readonly kind: 'found' } & Found)
  | { readonly kind: 'unavailable'; readonly reason: string };

export type WindowsProfileLookup = WindowsLookup<{ readonly directory: string }>;

export type WslVersionLookup = WindowsLookup<{ readonly version: string }>;

export interface HostFacts extends DaemonRunHost {
  readonly kernelRelease: () => string;
  readonly mountTable: () => string;
  readonly linuxUser: () => string | undefined;
  readonly nodeVersion: () => string;
  readonly windowsProfileDirectory: (input: WindowsLookupInput) => Promise<WindowsProfileLookup>;
  readonly wslVersion: (input: WindowsLookupInput) => Promise<WslVersionLookup>;
}

export const hostFactsOf = (input: { readonly host?: HostFacts }): HostFacts =>
  input.host ?? defaultHostFacts;

export const isWsl = (platform: NodeJS.Platform, host: HostFacts): boolean =>
  isWslKernel({ platform, kernelRelease: host.kernelRelease() });

export type KeepAliveSupport =
  | { readonly kind: 'supported' }
  | { readonly kind: 'unsupported'; readonly version: string }
  | { readonly kind: 'unknown' };

export const idleTimeoutMinimumVersion = '2.5.4';

const versionFields = (version: string): readonly number[] => version.split('.').map(Number);

const honorsIdleTimeout = (version: string): boolean => {
  const fields = versionFields(version);
  for (const [index, required] of versionFields(idleTimeoutMinimumVersion).entries()) {
    const field = fields[index] ?? 0;
    if (field !== required) return field > required;
  }
  return true;
};

const supportUpdateLines = (support: KeepAliveSupport): readonly string[] => {
  switch (support.kind) {
    case 'supported':
      return [];
    case 'unsupported':
      return [
        `This WSL is version ${support.version}, which ignores the setting. Run wsl --update in Windows first.`,
      ];
    case 'unknown':
      return [
        'Run wsl --version in Windows to check the WSL version, and wsl --update to update it.',
      ];
  }
};

export const wslKeepAliveGuidance = (support: KeepAliveSupport): string =>
  [
    'WSL can stop this distribution after it goes idle with no Windows program using it. If it does, the daemon stops with it. WSL does not promise that a running daemon keeps the distribution from going idle.',
    'To keep the distribution running, add these lines to %USERPROFILE%\\.wslconfig:',
    '[general]',
    'instanceIdleTimeout=-1',
    `The setting needs WSL ${idleTimeoutMinimumVersion} or later. It takes effect after the next wsl --shutdown. With it, every WSL distribution stays running and keeps its memory until wsl --shutdown or a Windows restart.`,
    ...supportUpdateLines(support),
  ].join('\n');

const readMountTable = (host: HostFacts): string | undefined => {
  try {
    return host.mountTable();
  } catch {
    return undefined;
  }
};

const disablesIdleTimeout = (text: string): boolean => {
  let section: string | undefined;
  let disabled = false;
  for (const raw of text.replace(/^\uFEFF/u, '').split(/\r?\n/u)) {
    const line = raw.trim();
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1).trim();
      continue;
    }
    const separator = line.indexOf('=');
    if (section !== 'general' || separator < 0) continue;
    if (line.slice(0, separator).trim() !== 'instanceIdleTimeout') continue;
    disabled = line.slice(separator + 1).trim() === '-1';
  }
  return disabled;
};

export type WslConfigReport =
  | { readonly kind: 'read'; readonly idleTimeout: 'not-disabled' }
  | { readonly kind: 'read'; readonly idleTimeout: 'disabled'; readonly support: KeepAliveSupport }
  | { readonly kind: 'unreadable' };

const supportFrom = async (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostFacts;
  readonly mountTable: string;
}): Promise<KeepAliveSupport> => {
  const lookup = await input.host.wslVersion({ env: input.env, mountTable: input.mountTable });
  if (lookup.kind === 'unavailable') return { kind: 'unknown' };
  return honorsIdleTimeout(lookup.version)
    ? { kind: 'supported' }
    : { kind: 'unsupported', version: lookup.version };
};

export const keepAliveSupport = async (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostFacts;
}): Promise<KeepAliveSupport> => {
  const mountTable = readMountTable(input.host);
  return mountTable === undefined ? { kind: 'unknown' } : supportFrom({ ...input, mountTable });
};

export const isMissingFile = (cause: unknown): boolean => errnoCodeOf(cause) === 'ENOENT';

const readWslConfig = async (input: {
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostFacts;
}): Promise<WslConfigReport> => {
  const mountTable = readMountTable(input.host);
  if (mountTable === undefined) return { kind: 'unreadable' };
  const profile = await input.host.windowsProfileDirectory({ env: input.env, mountTable });
  if (profile.kind === 'unavailable') return { kind: 'unreadable' };
  let text: string;
  try {
    text = readFileSync(path.posix.join(profile.directory, '.wslconfig'), 'utf8');
  } catch (cause) {
    return isMissingFile(cause)
      ? { kind: 'read', idleTimeout: 'not-disabled' }
      : { kind: 'unreadable' };
  }
  return disablesIdleTimeout(text)
    ? {
        kind: 'read',
        idleTimeout: 'disabled',
        support: await supportFrom({ ...input, mountTable }),
      }
    : { kind: 'read', idleTimeout: 'not-disabled' };
};

export type HostReport =
  | { readonly kind: 'native'; readonly platform: NodeJS.Platform }
  | {
      readonly kind: 'wsl';
      readonly distribution: string | null;
      readonly linuxUser: string | null;
      readonly wslConfig: WslConfigReport;
    };

export const reportHost = async (input: {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly host: HostFacts;
}): Promise<HostReport> => {
  if (!isWsl(input.platform, input.host)) return { kind: 'native', platform: input.platform };
  const distribution = input.env.WSL_DISTRO_NAME?.trim();
  return {
    kind: 'wsl',
    distribution: distribution === undefined || distribution.length === 0 ? null : distribution,
    linuxUser: input.host.linuxUser() ?? null,
    wslConfig: await readWslConfig(input),
  };
};

interface MountEntry {
  readonly source: string;
  readonly mountPoint: string;
  readonly fileSystem: string;
  readonly options: string;
}

const unescapeMountField = (field: string): string =>
  field.replace(/\\([0-7]{3})/gu, (_match, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8)),
  );

const parseMountTable = (table: string): readonly MountEntry[] =>
  table.split('\n').flatMap((line) => {
    const fields = line.trim().split(/\s+/u);
    const [source, mountPoint, fileSystem, options = ''] = fields.map(unescapeMountField);
    if (source === undefined || mountPoint === undefined || fileSystem === undefined) return [];
    if (!path.posix.isAbsolute(mountPoint)) return [];
    const normalized = path.posix.normalize(mountPoint);
    return [
      {
        source,
        mountPoint: normalized.length > 1 ? normalized.replace(/\/+$/u, '') : normalized,
        fileSystem,
        options,
      },
    ];
  });

const windowsFileSystems: ReadonlySet<string> = new Set(['drvfs', '9p', 'virtiofs']);
const windowsLocation = /^(?:[A-Za-z]:[\\/]|\\\\)/u;

const mountOptionValues = (
  entry: MountEntry,
): readonly { readonly key: string; readonly value: string }[] =>
  entry.options.split(/[,;]/u).flatMap((option) => {
    const separator = option.indexOf('=');
    return separator < 0
      ? []
      : [{ key: option.slice(0, separator), value: option.slice(separator + 1) }];
  });

const isWindowsBacked = (entry: MountEntry): boolean =>
  windowsFileSystems.has(entry.fileSystem) ||
  windowsLocation.test(entry.source) ||
  mountOptionValues(entry).some(
    ({ key, value }) => (key === 'aname' && value === 'drvfs') || windowsLocation.test(value),
  );

export const resolvedLocation = (
  directory: string,
  walksPast: (cause: unknown) => boolean = () => true,
): string => {
  const pending: string[] = [];
  let current = path.posix.isAbsolute(directory) ? directory : path.posix.resolve(directory);
  for (;;) {
    try {
      return path.posix.join(realpathSync.native(current), ...pending);
    } catch (cause) {
      if (!walksPast(cause)) throw cause;
      const parent = path.posix.dirname(current);
      if (parent === current) return path.posix.resolve(directory);
      pending.unshift(path.posix.basename(current));
      current = parent;
    }
  }
};

const containingMount = (
  entries: readonly MountEntry[],
  location: string,
): MountEntry | undefined => {
  let found: MountEntry | undefined;
  for (const entry of entries) {
    const contains =
      entry.mountPoint === '/' ||
      location === entry.mountPoint ||
      location.startsWith(`${entry.mountPoint}/`);
    if (contains && (found === undefined || entry.mountPoint.length >= found.mountPoint.length)) {
      found = entry;
    }
  }
  return found;
};

export type WindowsMounts =
  | { readonly kind: 'known'; readonly onWindowsMount: (location: string) => boolean }
  | { readonly kind: 'mount-table-unreadable' };

export const noWindowsMounts: WindowsMounts = { kind: 'known', onWindowsMount: () => false };

export const windowsMountedLocations = (input: {
  readonly platform: NodeJS.Platform;
  readonly host: HostFacts;
}): WindowsMounts => {
  if (!isWsl(input.platform, input.host)) return noWindowsMounts;
  const table = readMountTable(input.host);
  if (table === undefined) return { kind: 'mount-table-unreadable' };
  const entries = parseMountTable(table);
  return {
    kind: 'known',
    onWindowsMount: (location) => {
      const mount = containingMount(entries, resolvedLocation(location));
      return mount !== undefined && isWindowsBacked(mount);
    },
  };
};

export interface MountRefusal {
  readonly kind: 'windows-mounted-directory';
  readonly directory: 'state' | 'config';
  readonly path: string;
  readonly mountPoint: string;
  readonly fileSystem: string;
}

export const windowsMountRefusal = (input: {
  readonly platform: NodeJS.Platform;
  readonly layout: { readonly stateDirectory: string; readonly configDirectory: string };
  readonly host: HostFacts;
}): MountRefusal | undefined => {
  if (input.platform !== 'linux') return undefined;
  const table = readMountTable(input.host);
  if (table === undefined) return undefined;
  const entries = parseMountTable(table);
  const directories = [
    { directory: 'state', path: input.layout.stateDirectory },
    { directory: 'config', path: input.layout.configDirectory },
  ] as const;
  for (const candidate of directories) {
    const mount = containingMount(entries, resolvedLocation(candidate.path));
    if (mount !== undefined && isWindowsBacked(mount)) {
      return {
        kind: 'windows-mounted-directory',
        directory: candidate.directory,
        path: candidate.path,
        mountPoint: mount.mountPoint,
        fileSystem: mount.fileSystem,
      };
    }
  }
  return undefined;
};

const directoryOverrideVariables = {
  state: 'STENDAR_LOCAL_RUNTIME_STATE_DIR',
  config: 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR',
} as const satisfies Record<MountRefusal['directory'], string>;

export const describeMountRefusal = (
  refusal: MountRefusal,
): { readonly code: 'WINDOWS_MOUNTED_DIRECTORY'; readonly message: string } => ({
  code: 'WINDOWS_MOUNTED_DIRECTORY',
  message: `The ${refusal.directory} directory ${refusal.path} is on the ${refusal.fileSystem} mount ${refusal.mountPoint}, which cannot hold owner-only permissions. Choose a directory in the Linux file system and set ${directoryOverrideVariables[refusal.directory]} to it.`,
});

const powershellPath = ['Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'];
const profileScript =
  "[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; [Console]::Out.Write([Environment]::GetFolderPath('UserProfile'))";
const toolOutputLimit = 4096;

type ToolRun =
  | { readonly kind: 'exited'; readonly code: number | null; readonly stdout: Buffer }
  | { readonly kind: 'failed'; readonly reason: string };

const runTool = (input: {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly deadline: number;
}): Promise<ToolRun> =>
  new Promise((resolve) => {
    const child = spawn(input.command, input.args, {
      env: input.env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (result: ToolRun): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const stop = (reason: string): void => {
      child.kill('SIGTERM');
      finish({ kind: 'failed', reason });
    };
    const timer = setTimeout(
      () => stop(`${input.name} timed out`),
      Math.max(0, input.deadline - Date.now()),
    );
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > toolOutputLimit) stop(`${input.name} wrote too much output`);
      else chunks.push(chunk);
    });
    child.once('error', () => finish({ kind: 'failed', reason: `${input.name} could not start` }));
    child.once('close', (code) => finish({ kind: 'exited', code, stdout: Buffer.concat(chunks) }));
  });

type WindowsToolOutput =
  | { readonly kind: 'output'; readonly stdout: Buffer }
  | { readonly kind: 'unavailable'; readonly reason: string };

const runWindowsTool = async (input: {
  readonly name: string;
  readonly pathSegments: readonly string[];
  readonly args: readonly string[];
  readonly lookup: WindowsLookupInput;
  readonly deadline: number;
}): Promise<WindowsToolOutput> => {
  const drive = systemDriveMount(input.lookup.mountTable);
  if (drive === undefined) return { kind: 'unavailable', reason: 'the C: drive is not mounted' };
  const interop = input.lookup.env.WSL_INTEROP;
  const run = await runTool({
    name: input.name,
    command: path.posix.join(drive, ...input.pathSegments),
    args: input.args,
    env: interop === undefined ? {} : { WSL_INTEROP: interop },
    deadline: input.deadline,
  });
  if (run.kind === 'failed') return { kind: 'unavailable', reason: run.reason };
  if (run.code !== 0) {
    return { kind: 'unavailable', reason: `${input.name} exited with code ${String(run.code)}` };
  }
  return { kind: 'output', stdout: run.stdout };
};

const singleLine = (output: string): string =>
  output.replace(/^\uFEFF/u, '').replace(/\r?\n$/u, '');

const systemDriveMount = (table: string): string | undefined =>
  parseMountTable(table).findLast(
    (entry) =>
      isWindowsBacked(entry) &&
      (/^C:\\$/iu.test(entry.source) ||
        mountOptionValues(entry).some(
          ({ key, value }) => key === 'path' && /^C:\\$/iu.test(value),
        )),
  )?.mountPoint;

export const createWindowsProfileLookup =
  (tools: {
    readonly wslpath: string;
    readonly timeoutMilliseconds: number;
  }): HostFacts['windowsProfileDirectory'] =>
  async (input) => {
    const deadline = Date.now() + tools.timeoutMilliseconds;
    const profile = await runWindowsTool({
      name: 'PowerShell',
      pathSegments: powershellPath,
      args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', profileScript],
      lookup: input,
      deadline,
    });
    if (profile.kind === 'unavailable') return profile;
    const windowsPath = singleLine(profile.stdout.toString('utf8'));
    if (!/^[A-Za-z]:\\[^\r\n\0]*$/u.test(windowsPath)) {
      return { kind: 'unavailable', reason: 'PowerShell did not print one Windows path' };
    }
    const converted = await runTool({
      name: 'wslpath',
      command: tools.wslpath,
      args: ['-u', windowsPath],
      env: {},
      deadline,
    });
    if (converted.kind === 'failed') return { kind: 'unavailable', reason: converted.reason };
    if (converted.code !== 0) {
      return { kind: 'unavailable', reason: `wslpath exited with code ${String(converted.code)}` };
    }
    const directory = singleLine(converted.stdout.toString('utf8'));
    if (!path.posix.isAbsolute(directory) || /[\r\n\0]/u.test(directory)) {
      return { kind: 'unavailable', reason: 'wslpath did not print one absolute Linux path' };
    }
    return { kind: 'found', directory };
  };

const wslExePath = ['Windows', 'System32', 'wsl.exe'];
const versionToken = /(?<![\d.])\d{1,9}(?:\.\d{1,9}){2,3}(?![\d.])/gu;

const consoleText = (output: Buffer): string =>
  (output.includes(0) ? output.toString('utf16le') : output.toString('utf8')).replace(
    /^\uFEFF/u,
    '',
  );

const reportedWslVersion = (output: Buffer): string | undefined => {
  const [firstLine = ''] = consoleText(output).split(/\r?\n/u);
  const versions = firstLine.match(versionToken) ?? [];
  return versions.length === 1 ? versions[0] : undefined;
};

export const createWslVersionLookup =
  (tools: { readonly timeoutMilliseconds: number }): HostFacts['wslVersion'] =>
  async (input) => {
    const run = await runWindowsTool({
      name: 'wsl.exe',
      pathSegments: wslExePath,
      args: ['--version'],
      lookup: input,
      deadline: Date.now() + tools.timeoutMilliseconds,
    });
    if (run.kind === 'unavailable') return run;
    const version = reportedWslVersion(run.stdout);
    return version === undefined
      ? { kind: 'unavailable', reason: 'wsl.exe did not print a WSL version' }
      : { kind: 'found', version };
  };

const currentLinuxUser = (): string | undefined => {
  try {
    return userInfo().username;
  } catch {
    return undefined;
  }
};

export const defaultHostFacts: HostFacts = {
  kernelRelease: release,
  mountTable: () => readFileSync('/proc/self/mounts', 'utf8'),
  linuxUser: currentLinuxUser,
  nodeVersion: () => process.version,
  bootIdentity: readHostBootIdentity,
  processStartTime: readProcessStartTime,
  windowsProfileDirectory: createWindowsProfileLookup({
    wslpath: '/usr/bin/wslpath',
    timeoutMilliseconds: 10_000,
  }),
  wslVersion: createWslVersionLookup({ timeoutMilliseconds: 10_000 }),
};
