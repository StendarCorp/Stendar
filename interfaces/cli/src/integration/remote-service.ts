import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { posixCommand, posixWord } from '@stendar/control/contracts/shell-words';
import {
  AGENT_REMOTE_DEFAULT_HOST,
  AGENT_REMOTE_DEFAULT_PORT,
  type AgentCredentialName,
} from '@stendar/control/lifecycle';
import { replaceStateFileSync, requireReplaced } from '@stendar/control/resources/state-file';

type RemoteSecondLock =
  | { readonly kind: 'none' }
  | { readonly kind: 'cloudflare-access'; readonly target: string }
  | { readonly kind: 'tailscale-login'; readonly logins: readonly string[] };

export interface RemoteServerOptions {
  readonly port: number | undefined;
  readonly allowedHosts: readonly string[];
  readonly secondLock: RemoteSecondLock;
}

export const noRemoteServerOptions: RemoteServerOptions = {
  port: undefined,
  allowedHosts: [],
  secondLock: { kind: 'none' },
};

export const writeRemoteServiceFile = (file: string, contents: string): void => {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o755 });
  requireReplaced(replaceStateFileSync({ path: file, contents, mode: 0o644 }));
};

export const servedPort = (options: RemoteServerOptions): number =>
  options.port ?? AGENT_REMOTE_DEFAULT_PORT;

export const remoteServerArguments = (
  name: AgentCredentialName,
  options: RemoteServerOptions,
): readonly string[] => [
  '--credential',
  name,
  ...(options.port === undefined
    ? []
    : ['--listen', `${AGENT_REMOTE_DEFAULT_HOST}:${String(options.port)}`]),
  ...options.allowedHosts.flatMap((host) => ['--allowed-host', host]),
  ...(options.secondLock.kind === 'cloudflare-access'
    ? ['--cloudflare-access', options.secondLock.target]
    : []),
  ...(options.secondLock.kind === 'tailscale-login'
    ? options.secondLock.logins.flatMap((login) => ['--tailscale-login', login])
    : []),
];

export type RemoteServiceHost =
  | { readonly kind: 'systemd-user'; readonly home: string }
  | { readonly kind: 'launchd'; readonly home: string }
  | {
      readonly kind: 'systemd-system';
      readonly account: string;
      readonly home: string;
    };

export interface RemoteService {
  readonly path: string;
  readonly contents: string;
  readonly start: readonly string[];
  readonly stop: string;
}

export interface RemoteServiceInput {
  readonly host: RemoteServiceHost;
  readonly name: AgentCredentialName;
  readonly launcher: string;
  readonly options: RemoteServerOptions;
  readonly environment: Readonly<Record<string, string>>;
}

const controlCharacter = /[\u0000-\u001f\u007f]/u;

const plainSystemdWord = /^[A-Za-z0-9_./:=@+,-]+$/u;

const quotedSystemdWord = (word: string, escaped: string): string =>
  plainSystemdWord.test(word)
    ? escaped
    : `"${escaped.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;

const execWord = (word: string): string =>
  quotedSystemdWord(word, word.replaceAll('%', '%%').replaceAll('$', '$$$$'));

const environmentWord = (word: string): string =>
  quotedSystemdWord(word, word.replaceAll('%', '%%'));

const systemdEnvironment = (environment: Readonly<Record<string, string>>): readonly string[] =>
  Object.entries(environment).map(
    ([key, value]) => `Environment=${environmentWord(`${key}=${value}`)}`,
  );

const unitPrefix = 'stendar-mcp-http-';

const unitName = (host: RemoteServiceHost, name: AgentCredentialName): string =>
  host.kind === 'systemd-system'
    ? `${unitPrefix}${name}_${host.account}.service`
    : `${unitPrefix}${name}.service`;

const systemdUnit = (input: RemoteServiceInput, system: boolean): string =>
  [
    '[Unit]',
    `Description=Stendar MCP server over HTTP for the remote agent ${input.name}`,
    ...(system ? ['Wants=network-online.target', 'After=network-online.target'] : []),
    '',
    '[Service]',
    'Type=simple',
    ...(input.host.kind === 'systemd-system'
      ? [`User=${input.host.account}`, `Environment=${environmentWord(`HOME=${input.host.home}`)}`]
      : []),
    ...systemdEnvironment(input.environment),
    `ExecStart=${[input.launcher, ...remoteServerArguments(input.name, input.options)]
      .map(execWord)
      .join(' ')}`,
    'UMask=0077',
    'NoNewPrivileges=yes',
    ...(system ? ['PrivateTmp=yes'] : []),
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    `WantedBy=${system ? 'multi-user.target' : 'default.target'}`,
    '',
  ].join('\n');

const xmlText = (value: string): string =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');

const launchdPrefix = 'com.stendar.mcp-http.';

const launchdLabel = (name: AgentCredentialName): string => `${launchdPrefix}${name}`;

const listenedPort = /--listen(?:<\/string>\s*<string>|\s+)"?[^\s:<"]*:(\d{1,5})/u;

const execStart = /^ExecStart=(.*)$/gmu;

export const portOfServiceFile = (contents: string): number => {
  const started = [...contents.matchAll(execStart)]
    .map((match) => match[1] ?? '')
    .findLast((line) => line.trim() !== '');
  const port = listenedPort.exec(started ?? contents)?.[1];
  return port === undefined ? AGENT_REMOTE_DEFAULT_PORT : Number(port);
};

export interface ServiceFile {
  readonly path: string;
  readonly contents: string;
}

interface ServiceDirectoryEntry {
  readonly name: string;
  readonly isFile: () => boolean;
  readonly isDirectory: () => boolean;
}

export interface ServiceDirectoryReader {
  readonly list: (directory: string) => readonly ServiceDirectoryEntry[];
  readonly read: (file: string) => string;
}

const missing = (cause: unknown): boolean =>
  typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ENOENT';

const nodeServiceDirectory: ServiceDirectoryReader = {
  list: (directory) => {
    try {
      return readdirSync(directory, { withFileTypes: true });
    } catch (cause) {
      if (missing(cause)) return [];
      throw cause;
    }
  },
  read: (file) => readFileSync(file, 'utf8'),
};

export const serviceDirectory = (host: RemoteServiceHost): string => {
  switch (host.kind) {
    case 'systemd-user':
      return path.posix.join(host.home, '.config', 'systemd', 'user');
    case 'systemd-system':
      return '/etc/systemd/system';
    case 'launchd':
      return path.posix.join(host.home, 'Library', 'LaunchAgents');
    default:
      return host satisfies never;
  }
};

const dropIns = (
  reader: ServiceDirectoryReader,
  directory: string,
  unit: string,
  entries: readonly ServiceDirectoryEntry[],
): readonly string[] => {
  const dropInName = `${unit}.d`;
  if (!entries.some((entry) => entry.name === dropInName && entry.isDirectory())) return [];
  const dropInDirectory = path.posix.join(directory, dropInName);
  return reader
    .list(dropInDirectory)
    .filter((entry) => entry.isFile() && entry.name.endsWith('.conf'))
    .map((entry) => entry.name)
    .toSorted()
    .map((name) => reader.read(path.posix.join(dropInDirectory, name)));
};

export const serviceFilesOf = (
  host: RemoteServiceHost,
  reader: ServiceDirectoryReader = nodeServiceDirectory,
): readonly ServiceFile[] => {
  const directory = serviceDirectory(host);
  const [prefix, suffix] =
    host.kind === 'launchd' ? [launchdPrefix, '.plist'] : [unitPrefix, '.service'];
  const entries = reader.list(directory);
  return entries
    .filter(
      (entry) => entry.isFile() && entry.name.startsWith(prefix) && entry.name.endsWith(suffix),
    )
    .map((entry) => {
      const file = path.posix.join(directory, entry.name);
      const overrides =
        host.kind === 'launchd' ? [] : dropIns(reader, directory, entry.name, entries);
      return { path: file, contents: [reader.read(file), ...overrides].join('\n') };
    });
};

const launchdPlist = (input: RemoteServiceInput, home: string): string =>
  [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${launchdLabel(input.name)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...[input.launcher, ...remoteServerArguments(input.name, input.options)].map(
      (word) => `    <string>${xmlText(word)}</string>`,
    ),
    '  </array>',
    ...(Object.keys(input.environment).length === 0
      ? []
      : [
          '  <key>EnvironmentVariables</key>',
          '  <dict>',
          ...Object.entries(input.environment).flatMap(([key, value]) => [
            `    <key>${xmlText(key)}</key>`,
            `    <string>${xmlText(value)}</string>`,
          ]),
          '  </dict>',
        ]),
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>Umask</key>',
    '  <integer>63</integer>',
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlText(path.posix.join(home, 'Library', 'Logs', `stendar-mcp-http-${input.name}.log`))}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');

const serviceWords = (input: RemoteServiceInput): readonly string[] => [
  input.launcher,
  input.host.home,
  ...(input.host.kind === 'systemd-system' ? [input.host.account] : []),
  ...remoteServerArguments(input.name, input.options),
  ...Object.entries(input.environment).flat(),
];

export const remoteServicePath = (host: RemoteServiceHost, name: AgentCredentialName): string =>
  path.posix.join(
    serviceDirectory(host),
    host.kind === 'launchd' ? `${launchdLabel(name)}.plist` : unitName(host, name),
  );

export const holdsControlCharacter = (input: RemoteServiceInput): boolean =>
  serviceWords(input).some((word) => controlCharacter.test(word));

export const remoteService = (input: RemoteServiceInput): RemoteService => {
  if (holdsControlCharacter(input)) {
    throw new TypeError('a service file word holds a control character');
  }
  const { host } = input;
  switch (host.kind) {
    case 'systemd-user':
      return {
        path: remoteServicePath(host, input.name),
        contents: systemdUnit(input, false),
        start: [
          posixCommand(['systemctl', '--user', 'daemon-reload']),
          posixCommand(['systemctl', '--user', 'enable', unitName(host, input.name)]),
          posixCommand(['systemctl', '--user', 'restart', unitName(host, input.name)]),
        ],
        stop: posixCommand(['systemctl', '--user', 'disable', '--now', unitName(host, input.name)]),
      };
    case 'systemd-system':
      return {
        path: remoteServicePath(host, input.name),
        contents: systemdUnit(input, true),
        start: [
          posixCommand(['sudo', 'systemctl', 'daemon-reload']),
          posixCommand(['sudo', 'systemctl', 'enable', unitName(host, input.name)]),
          posixCommand(['sudo', 'systemctl', 'restart', unitName(host, input.name)]),
        ],
        stop: posixCommand(['sudo', 'systemctl', 'disable', '--now', unitName(host, input.name)]),
      };
    case 'launchd': {
      const plist = remoteServicePath(host, input.name);
      return {
        path: plist,
        contents: launchdPlist(input, host.home),
        start: [
          `launchctl bootout gui/$(id -u)/${posixWord(launchdLabel(input.name))} 2>/dev/null || true`,
          `launchctl bootstrap gui/$(id -u) ${posixWord(plist)}`,
        ],
        stop: `launchctl bootout gui/$(id -u)/${posixWord(launchdLabel(input.name))}`,
      };
    }
    default:
      return host satisfies never;
  }
};
