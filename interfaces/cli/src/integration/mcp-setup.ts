import {
  systemInstallationPresent,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import path from 'node:path';
import type { Command } from 'commander';
import {
  MESSAGING_CHANNELS_READ_OPERATION,
  RELAY_STATUS_READ_OPERATION,
  RelayStatusViewSchema,
} from '@stendar/control/authority/messaging';
import {
  ACTIONS_APPROVE_ON_CARD_SCOPE,
  holdsCardScope,
  NO_OFF_HOST_APPROVAL_ROUTE_NOTICE,
  offHostApprovalRoute,
  type ApprovalRouteChannel,
  type ApprovalRouteChannelKind,
} from '@stendar/control/authority/proposals';
import {
  posixCommand,
  posixWord,
  powerShellCommand,
  type CommandWords,
} from '@stendar/control/contracts/shell-words';
import {
  DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS,
  OS_ACCOUNT_NAME_PATTERN,
} from '@stendar/control/identity';
import {
  agentCredentialFile,
  parseAgentCredentialName,
  SYSTEM_INSTALLATION,
  systemAgentConfigDirectory,
  unreadableProfileRecordText,
  type AgentCredentialFile,
  type AgentCredentialName,
  type InstallationProfile,
} from '@stendar/control/lifecycle';
import { Effect } from 'effect';
import {
  changeState,
  type CuratedBinder,
  type CuratedConnection,
  descriptor,
  durationText,
  output,
  record,
  type RecordValue,
  text,
} from './curated-support.js';
import {
  agentClientDefaultScopes,
  agentClientScopes,
  ownerDecisionScopes,
  failure,
  issuedExitCode,
  requestedLifetime,
  requestedScopes,
  runAgentCredentialIssuance,
  type AgentIssuance,
  type AgentIssuanceRuntime,
  replacementReport,
  type IssuedAgentCredential,
} from './agent-credential-issuance.js';
import { firstFailure, integrationExitCodes } from './execute.js';
import { isWsl, type HostFacts } from './host-platform.js';
import type { CredentialStore } from './credential-store.js';
import { mcpLauncherLink, requireReleaseLauncherConfig } from './release-install.js';
import { admitAgentAccount, type AgentAccounts, type CredentialAccount } from './agent-account.js';
import type { ConsentTerminal } from './consent-prompt.js';
import { readChoice } from './ceremony.js';
import { localWork } from './local-work.js';
import {
  issuedCardApprovals,
  issuedCardApprovalsExitCode,
  issuedCardApprovalsView,
  newCredentialCardApprovalsText,
  readAgentCardApprovals,
  type IssuedCardApprovals,
} from './agent-card-approvals.js';
import {
  applyClientConfig,
  checkClientConfig,
  claudeAddArgs,
  clientConfigFailureCodes,
  clientConfigSummary,
  codexAddArgs,
  cursorConfigInHome,
  mcpClientNames,
  mcpClients,
  mcpServerName,
  planClientConfig,
  type ClientConfigFailure,
  type ClientConfigOutcome,
  type ClientConfigPlan,
  type McpClient,
  type McpClientHost,
  type ServerEntry,
} from './mcp-client-config.js';

export type McpSetupHost =
  | { readonly kind: 'linux' }
  | { readonly kind: 'wsl'; readonly distribution: string; readonly linuxUser: string };

interface McpSetupAccountRequest {
  readonly name: string;
  readonly acceptPrivileged: boolean;
}

export type McpClientAttendance = 'watched' | 'unattended';

type McpAttendanceRequest =
  | { readonly kind: 'given'; readonly attendance: McpClientAttendance }
  | { readonly kind: 'ask' };

interface McpSshDestination {
  readonly user: string;
  readonly host: string;
}

export interface McpSetupCommand {
  readonly kind: 'mcp-setup';
  readonly client: McpClient;
  readonly name: AgentCredentialName;
  readonly scopes: readonly string[];
  readonly scopesRequested: boolean;
  readonly ownerDecisions: boolean;
  readonly attendance: McpAttendanceRequest;
  readonly ssh?: McpSshDestination;
  readonly lifetimeMilliseconds: number;
  readonly credentialFile: AgentCredentialFile;
  readonly launcher: string;
  readonly host: McpSetupHost;
  readonly target: McpSetupTarget;
  readonly printOnly: boolean;
}

interface OwnAccountTarget {
  readonly kind: 'own-account';
}

interface NamedAccountTarget {
  readonly kind: 'named-account';
  readonly request: McpSetupAccountRequest;
}

interface AgentAccountTarget {
  readonly kind: 'agent-account';
  readonly request: McpSetupAccountRequest;
  readonly account: CredentialAccount;
}

type McpSetupTarget = OwnAccountTarget | NamedAccountTarget | AgentAccountTarget;

type ResolvedMcpSetupCommand = Omit<McpSetupCommand, 'target' | 'attendance'> & {
  readonly target: OwnAccountTarget | AgentAccountTarget;
  readonly attendance: McpClientAttendance;
};

type McpEntrySource = Pick<McpSetupCommand, 'client' | 'name' | 'launcher' | 'host' | 'ssh'>;

type AttendedMcpSetupCommand = Omit<McpSetupCommand, 'attendance'> & {
  readonly attendance: McpClientAttendance;
};

export interface McpSetupRuntime extends AgentIssuanceRuntime {
  readonly credentialStore: (command: ResolvedMcpSetupCommand) => CredentialStore;
  readonly accounts?: AgentAccounts;
  readonly input?: ConsentTerminal;
  readonly clientConfig: McpClientHost;
}

const isMcpClient = (value: unknown): value is McpClient =>
  mcpClients.some((client) => client === value);

const accountRequest = (
  system: boolean,
  source: Readonly<Record<string, unknown>>,
): McpSetupAccountRequest | undefined => {
  const forUser = source.forUser === undefined ? undefined : (text(source.forUser) ?? '');
  const acceptPrivileged = source.acceptPrivilegedAccount === true;
  if (!system) {
    if (forUser !== undefined || acceptPrivileged) {
      throw new Error(
        '--for-user and --accept-privileged-account need a system install. Install one with sudo stendar install --system.',
      );
    }
    return undefined;
  }
  if (forUser === undefined) {
    throw new Error(
      'On a system install, run sudo stendar mcp setup <client> --for-user <account>, so the credential goes to the account the agent runs as.',
    );
  }
  if (!OS_ACCOUNT_NAME_PATTERN.test(forUser)) {
    throw new Error('--for-user must name a Linux account.');
  }
  return { name: forUser, acceptPrivileged };
};

const requestedAttendance = (
  profile: InstallationProfile,
  source: Readonly<Record<string, unknown>>,
  scopes: readonly string[],
  scopesRequested: boolean,
): McpAttendanceRequest => {
  const watched = source.watched === true;
  const unattended = source.unattended === true;
  if (watched && unattended) throw new Error('Use --watched or --unattended, not both.');
  const cardScopeRequested = scopesRequested && holdsCardScope(scopes);
  if (profile === 'agent-computer') {
    if (watched || cardScopeRequested) throw new Error(agentComputerCardScopeMessage);
    return { kind: 'given', attendance: 'unattended' };
  }
  if (unattended && cardScopeRequested) {
    throw new Error(unattendedCardScopeMessage);
  }
  if (watched) return { kind: 'given', attendance: 'watched' };
  if (unattended) return { kind: 'given', attendance: 'unattended' };
  return profile === 'system' ? { kind: 'ask' } : { kind: 'given', attendance: 'watched' };
};

const agentComputerCardScopeMessage = `On the agent's own computer profile, every AI client is set up as unattended and never holds ${ACTIONS_APPROVE_ON_CARD_SCOPE}, because the agent that would answer its cards controls this computer. Drop --watched and that scope, and approve with stendar proposals decide or on Telegram.`;

const unattendedCardScopeMessage = `An unattended client never holds ${ACTIONS_APPROVE_ON_CARD_SCOPE}, because no person sees its cards. Drop that scope from --scope, or set the client up with --watched.`;

const sshHostPattern = /^(?:[A-Za-z0-9][A-Za-z0-9.-]{0,252}|[0-9A-Fa-f]*:[0-9A-Fa-f:.]*)$/u;

const requestedSsh = (
  source: Readonly<Record<string, unknown>>,
  account: McpSetupAccountRequest | undefined,
): McpSshDestination | undefined => {
  if (source.ssh === undefined) return undefined;
  if (account === undefined) {
    throw new Error(
      '--ssh needs a system install and --for-user. Install one with sudo stendar install --system.',
    );
  }
  const destination = text(source.ssh) ?? '';
  const at = destination.lastIndexOf('@');
  const user = destination.slice(0, at);
  const host = destination.slice(at + 1);
  if (at < 1 || !OS_ACCOUNT_NAME_PATTERN.test(user) || !sshHostPattern.test(host)) {
    throw new Error('--ssh must be <agent-user>@<host>, such as agent@vps.example.com.');
  }
  if (user !== account.name) {
    throw new Error(
      `--ssh must sign in as ${account.name}, the account the credential is for: --ssh ${account.name}@${host}.`,
    );
  }
  return { user, host };
};

const setupHost = (facts: {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly host: HostFacts;
}): McpSetupHost => {
  if (!isWsl(facts.platform, facts.host)) return { kind: 'linux' };
  const distribution = facts.env.WSL_DISTRO_NAME?.trim();
  const linuxUser = facts.host.linuxUser();
  if (distribution === undefined || distribution.length === 0 || linuxUser === undefined) {
    throw new Error(
      'stendar mcp setup under WSL needs WSL_DISTRO_NAME and the Linux user name to print the wsl.exe entry. Run it from a WSL shell.',
    );
  }
  return { kind: 'wsl', distribution, linuxUser };
};

export const registerMcpCommands = (
  program: Command,
  bind: CuratedBinder<McpSetupCommand>,
  facts: {
    readonly env: NodeJS.ProcessEnv;
    readonly platform: NodeJS.Platform;
    readonly host: HostFacts;
    readonly systemInstallation?: () => boolean;
  },
): Command => {
  const mcp = program.command('mcp').description('Connect AI clients to the local daemon');
  bind(
    mcp
      .command('setup <client>')
      .description('Issue a credential for one AI client and add its MCP entry to the client')
      .option('--name <name>')
      .option('--scope <scope...>')
      .option('--owner-decisions')
      .option('--expires-in <duration>')
      .option('--for-user <account>')
      .option('--accept-privileged-account')
      .option('--watched')
      .option('--unattended')
      .option('--ssh <destination>')
      .option('--print-only')
      .option('--secret-fd <fd>'),
    (client, options) => {
      if (!isMcpClient(client)) {
        throw new Error('<client> must be claude-desktop, claude-code, cursor, or codex.');
      }
      const source = record(options) ?? {};
      const name = parseAgentCredentialName(
        source.name === undefined ? client : (text(source.name) ?? ''),
      );
      if (name === undefined) {
        throw new Error('--name must be 1 to 64 lowercase letters, digits, and hyphens.');
      }
      const lifetimeMilliseconds = requestedLifetime(source.expiresIn);
      const systemInstallation = facts.systemInstallation ?? systemInstallationPresent;
      const system = facts.platform === 'linux' && systemInstallation();
      const account = accountRequest(system, source);
      const ssh = requestedSsh(source, account);
      const launcher =
        account === undefined
          ? mcpLauncherLink(facts.env)
          : path.posix.join(SYSTEM_INSTALLATION.launcherDirectory, 'stendar-mcp-stdio');
      if (launcher === undefined) {
        throw new Error('stendar mcp setup needs HOME set to an absolute path.');
      }
      const layout = resolveRunningInstallationLayout({
        platform: facts.platform,
        env: facts.env,
        systemInstallation,
      });
      if (layout.kind !== 'located') {
        throw new Error(
          layout.kind === 'invalid-override'
            ? 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR and STENDAR_LOCAL_RUNTIME_STATE_DIR must be absolute paths.'
            : unreadableProfileRecordText(layout.path),
        );
      }
      if (account === undefined) {
        requireReleaseLauncherConfig({
          command: 'stendar mcp setup',
          platform: facts.platform,
          env: facts.env,
          systemInstallation,
          layout,
        });
      }
      const asked = requestedScopes(
        source.scope,
        profileDefaultScopes(layout.profile),
        [...agentClientScopes, ...ownerDecisionScopes].sort(),
      );
      const ownerDecisions = source.ownerDecisions === true;
      const scopes = ownerDecisions
        ? [...new Set([...asked, ...ownerDecisionScopes])].sort()
        : asked;
      const scopesRequested = source.scope !== undefined;
      const attendance = requestedAttendance(layout.profile, source, scopes, scopesRequested);
      return {
        command: {
          kind: 'mcp-setup',
          client,
          name,
          scopes,
          scopesRequested,
          ownerDecisions,
          attendance,
          ...(ssh === undefined ? {} : { ssh }),
          lifetimeMilliseconds,
          credentialFile: agentCredentialFile({ configDirectory: layout.configDirectory, name }),
          launcher,
          host: account === undefined ? setupHost(facts) : { kind: 'linux' },
          target:
            account === undefined
              ? { kind: 'own-account' }
              : { kind: 'named-account', request: account },
          printOnly: source.printOnly === true,
        },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  return mcp;
};

type EntryForm = 'linux' | 'windows' | 'ssh';

interface ClientEntry {
  readonly form: EntryForm;
  readonly format: 'command' | 'json' | 'toml' | 'link';
  readonly target: string;
  readonly text: string;
}

const linuxServer = (command: McpEntrySource): ServerEntry => ({
  command: command.launcher,
  args: ['--credential', command.name],
});

const windowsServer = (
  command: McpEntrySource,
  host: Extract<McpSetupHost, { readonly kind: 'wsl' }>,
): ServerEntry => ({
  command: 'wsl.exe',
  args: [
    '-d',
    host.distribution,
    '-u',
    host.linuxUser,
    '--cd',
    '~',
    '--exec',
    command.launcher,
    '--credential',
    command.name,
  ],
});

const commandLine = (form: EntryForm, words: CommandWords): string =>
  form === 'windows' ? powerShellCommand(words) : posixCommand(words);

const serverWords = (server: ServerEntry): CommandWords => [server.command, ...server.args];

const sshServer = (command: McpEntrySource, ssh: McpSshDestination): ServerEntry => ({
  command: 'ssh',
  args: ['-T', `${ssh.user}@${ssh.host}`, ...serverWords(linuxServer(command)).map(posixWord)],
});

const authorizedKeysLine = (command: McpEntrySource): string =>
  `restrict,command="${posixCommand(serverWords(linuxServer(command))).replaceAll('"', '\\"')}" <public key>`;

const mcpServersJson = (server: ServerEntry): string =>
  JSON.stringify({ mcpServers: { [mcpServerName]: server } }, null, 2);

const codexToml = (server: ServerEntry): string =>
  [
    `[mcp_servers.${mcpServerName}]`,
    `command = ${JSON.stringify(server.command)}`,
    `args = [${server.args.map((argument) => JSON.stringify(argument)).join(', ')}]`,
  ].join('\n');

const cursorInstallLink = (server: ServerEntry): string => {
  const config = Buffer.from(JSON.stringify(server), 'utf8').toString('base64');
  return `cursor://anysphere.cursor-deeplink/mcp/install?name=${mcpServerName}&config=${encodeURIComponent(config)}`;
};

const commandShell = { linux: 'shell', windows: 'powershell', ssh: 'shell' } as const;

const configLocations = {
  codex: {
    linux: '~/.codex/config.toml',
    windows: '%USERPROFILE%\\.codex\\config.toml',
    ssh: '~/.codex/config.toml',
  },
  cursor: {
    linux: `~/${cursorConfigInHome.join('/')}`,
    windows: `%USERPROFILE%\\${cursorConfigInHome.join('\\')}`,
    ssh: `~/${cursorConfigInHome.join('/')}`,
  },
} as const;

const claudeDesktopConfigFile = 'claude_desktop_config.json';

const claudeDesktopWindowsFolders = [
  'Claude Desktop on Windows reads claude_desktop_config.json from one folder that depends on its build, and the folder alone does not prove which file it reads. Confirm the file before you add the entry:',
  "1. List the candidate folders that exist: the folder after --user-data-dir in the running app's command line, if it has one, %LOCALAPPDATA%\\Claude-Data\\claude_<id> on Microsoft Store builds that moved their data, %APPDATA%\\Claude, and %LOCALAPPDATA%\\Packages\\Claude_<id>\\LocalCache\\Roaming\\Claude on older Microsoft Store builds. While Claude Desktop runs, this PowerShell command shows its command line:",
  'Get-CimInstance Win32_Process -Filter "Name = \'Claude.exe\'" | Select-Object -ExpandProperty CommandLine',
  '2. Rule out a folder that holds a file whose name starts with .user-data-left, such as .user-data-left or .user-data-left.<package family name>. Claude Desktop leaves that file in a folder it no longer reads.',
  '3. Open the local MCP servers that Claude Desktop lists: Connectors from the + button in the chat box, or Settings > Desktop app > Extensions. The file is confirmed when exactly one candidate claude_desktop_config.json names, under mcpServers, a server that the list shows.',
  '4. If the list shows no server, or no candidate or more than one names one, the file is not confirmed: add the entry to no candidate on a guess. When the file is not confirmed and stendar is already in the list, or a candidate already names stendar under mcpServers, change no file, because an entry that was already there proves nothing about a file you edit.',
  '5. Otherwise, try one candidate at a time. Save a copy of its claude_desktop_config.json, or note that it has none, add the entry to that file only, start Claude Desktop, and check the list. The file is confirmed only if stendar shows now and did not before. If stendar is still missing, put the saved copy back, or delete the file if it had none, before you try the next.',
  '6. Quit Claude Desktop from its icon in the system tray before each edit and before you put a copy back, because it can rewrite the file as it quits. After you add the entry and start it again, stendar shows in Connectors.',
];

const formEntries = (
  client: McpClient,
  form: EntryForm,
  server: ServerEntry,
): readonly ClientEntry[] => {
  switch (client) {
    case 'claude-code':
      return [
        {
          form,
          format: 'command',
          target: commandShell[form],
          text: commandLine(form, ['claude', ...claudeAddArgs(server)]),
        },
      ];
    case 'codex':
      return [
        {
          form,
          format: 'command',
          target: commandShell[form],
          text: commandLine(form, ['codex', ...codexAddArgs(server)]),
        },
        { form, format: 'toml', target: configLocations.codex[form], text: codexToml(server) },
      ];
    case 'claude-desktop':
      return [
        {
          form,
          format: 'json',
          target: claudeDesktopConfigFile,
          text: mcpServersJson(server),
        },
      ];
    case 'cursor':
      return [
        {
          form,
          format: 'json',
          target: configLocations.cursor[form],
          text: mcpServersJson(server),
        },
        { form, format: 'link', target: 'browser', text: cursorInstallLink(server) },
      ];
  }
};

const clientRunsOnBothSides = (client: McpClient): boolean =>
  client === 'claude-code' || client === 'codex';

const clientEntries = (command: McpEntrySource): readonly ClientEntry[] => {
  if (command.ssh !== undefined) {
    return formEntries(command.client, 'ssh', sshServer(command, command.ssh));
  }
  const linux = formEntries(command.client, 'linux', linuxServer(command));
  if (command.host.kind === 'linux') return linux;
  const windows = formEntries(command.client, 'windows', windowsServer(command, command.host));
  return clientRunsOnBothSides(command.client) ? [...windows, ...linux] : windows;
};

const entrySide = {
  linux: 'Linux',
  windows: 'Windows',
  ssh: 'On the computer you use the client on',
};

const entryHeading = (entry: ClientEntry): string => {
  const side = entrySide[entry.form];
  switch (entry.format) {
    case 'command':
      return entry.form === 'windows'
        ? `${side} PowerShell: run this command`
        : `${side}: run this command`;
    case 'link':
      return `${side}: or open this install link`;
    case 'json':
    case 'toml':
      return `${side}: add this entry to ${entry.target}`;
  }
};

type OffHostRoute = 'present' | 'none' | 'unknown' | 'not-checked';

const sshAuthorizedKeys = (
  command: ResolvedMcpSetupCommand,
): { readonly file: string; readonly line: string } | undefined =>
  command.ssh === undefined || command.target.kind !== 'agent-account'
    ? undefined
    : {
        file: path.posix.join(command.target.account.home, '.ssh', 'authorized_keys'),
        line: authorizedKeysLine(command),
      };

const attendanceFlag = (command: ResolvedMcpSetupCommand): string | undefined => {
  if (command.attendance === 'unattended') return '--unattended';
  return command.target.kind === 'own-account' ? undefined : '--watched';
};

const profileDefaultScopes = (profile: InstallationProfile): readonly string[] =>
  profile === 'agent-computer' ? agentClientScopes : agentClientDefaultScopes;

export const mcpClientDefaultScopes = (attendance: McpClientAttendance): readonly string[] =>
  attendance === 'watched'
    ? agentClientDefaultScopes
    : agentClientDefaultScopes.filter((scope) => scope !== ACTIONS_APPROVE_ON_CARD_SCOPE);

const setupProgram = (command: ResolvedMcpSetupCommand): CommandWords =>
  command.target.kind === 'own-account'
    ? ['stendar', 'mcp', 'setup']
    : ['sudo', 'stendar', 'mcp', 'setup'];

const scopeWords = (command: ResolvedMcpSetupCommand): readonly string[] => {
  if (
    !command.scopesRequested &&
    mcpClientDefaultScopes(command.attendance).every((scope) => command.scopes.includes(scope))
  ) {
    return command.ownerDecisions ? ['--owner-decisions'] : [];
  }
  if (!command.ownerDecisions) return ['--scope', ...command.scopes];
  const named = command.scopes.filter((scope) => !ownerDecisionScopes.includes(scope));
  return ['--scope', ...(named.length === 0 ? command.scopes : named), '--owner-decisions'];
};

const setupCommand = (command: ResolvedMcpSetupCommand): string => {
  const attendance = attendanceFlag(command);
  return posixCommand([
    ...setupProgram(command),
    command.client,
    ...(command.target.kind === 'own-account'
      ? []
      : [
          '--for-user',
          command.target.request.name,
          ...(command.target.request.acceptPrivileged ? ['--accept-privileged-account'] : []),
        ]),
    ...(command.name === command.client ? [] : ['--name', command.name]),
    ...(command.lifetimeMilliseconds === DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS
      ? []
      : ['--expires-in', durationText(command.lifetimeMilliseconds)]),
    ...(attendance === undefined ? [] : [attendance]),
    ...(command.ssh === undefined ? [] : ['--ssh', `${command.ssh.user}@${command.ssh.host}`]),
    ...(command.printOnly ? ['--print-only'] : []),
    ...scopeWords(command),
  ]);
};

const setupIssuance = (command: ResolvedMcpSetupCommand): AgentIssuance => ({
  name: command.name,
  scopes: command.scopes,
  lifetimeMilliseconds: command.lifetimeMilliseconds,
  credentialFile: command.credentialFile,
  unchanged: 'No credential was issued.',
  rerun: setupCommand(command),
  ...(command.target.kind === 'agent-account'
    ? { osAccount: { uid: command.target.account.uid, name: command.target.request.name } }
    : {}),
});

const offHostRouteUnknownNotice =
  'Stendar could not check whether an off-host approval route exists. Run stendar doctor to check it.';

const cardScopeText = (
  command: ResolvedMcpSetupCommand,
  credentialId: string,
  cards: IssuedCardApprovals,
  now: number,
): string =>
  cards.kind === 'card-scope'
    ? [
        `${command.client} is set up as ${command.attendance}: its credential holds ${ACTIONS_APPROVE_ON_CARD_SCOPE}, so while card approvals are on, a card answer from it counts as your approval. If no person watches ${command.client}, run setup again with --unattended.`,
        newCredentialCardApprovalsText({
          subject: command.name,
          credentialId,
          cards: cards.cards,
          now,
        }),
      ].join('\n')
    : `${command.client} is set up as ${command.attendance}: its credential has no ${ACTIONS_APPROVE_ON_CARD_SCOPE} scope, so a card answer from it decides nothing. Use another approval route for any proposal that needs your decision.`;

const ownerDecisionLines = (scopes: readonly string[]): readonly string[] => {
  const held = ownerDecisionScopes.filter((scope) => scopes.includes(scope));
  return held.length === 0
    ? []
    : [
        `Its credential holds these owner-decision scopes: ${held.join(', ')}. They let it make your decision only once you offer it an unrestricted association, and that offer lists each decision before you type yes. It makes them with stendar invoke, not through its MCP tools.`,
      ];
};

const clientConfigPlan = (command: ResolvedMcpSetupCommand): ClientConfigPlan =>
  planClientConfig({
    client: command.client,
    printOnly: command.printOnly,
    ssh: command.ssh !== undefined,
    ownAccount: command.target.kind === 'own-account',
    host: command.host.kind,
    server: linuxServer(command),
  });

const entryLines = (entries: readonly ClientEntry[]): readonly string[] =>
  entries.flatMap((entry) => ['', `${entryHeading(entry)}:`, entry.text]);

const clientConfigLines = (
  command: ResolvedMcpSetupCommand,
  outcome: ClientConfigOutcome,
  entries: readonly ClientEntry[],
): readonly string[] => {
  const summary = clientConfigSummary(command.client, outcome);
  if (outcome.kind !== 'written') {
    const offLinux =
      command.client === 'claude-desktop' && entries.some((entry) => entry.form !== 'linux');
    return [
      ...summary,
      ...entryLines(entries),
      ...(offLinux ? ['', ...claudeDesktopWindowsFolders] : []),
    ];
  }
  const windows = entries.filter((entry) => entry.form === 'windows');
  return windows.length === 0
    ? summary
    : [
        ...summary,
        `To use stendar from ${mcpClientNames[command.client]} on Windows too, add the Windows entry there:`,
        ...entryLines(windows),
      ];
};

const report = (
  runtime: McpSetupRuntime,
  command: ResolvedMcpSetupCommand,
  input: IssuedAgentCredential,
  cards: IssuedCardApprovals,
  offHostRoute: OffHostRoute,
  clientConfig: ClientConfigOutcome,
): number => {
  const entries = clientEntries(command);
  const authorizedKeys = sshAuthorizedKeys(command);
  output(runtime, {
    kind: 'mcp-client-set-up',
    client: command.client,
    name: command.name,
    credentialId: input.credentialId,
    credentialFile: command.credentialFile.path,
    expiresAt: input.expiresAt,
    scopes: command.scopes,
    attendance: command.attendance,
    cardApprovals: issuedCardApprovalsView(cards),
    ...replacementReport(input),
    directorySync: input.directorySync,
    clientConfig,
    entries,
    ...(authorizedKeys === undefined ? {} : { authorizedKeys }),
    offHostRoute,
  });
  runtime.stderr.write(
    [
      `Wrote the credential for ${command.client} to ${command.credentialFile.path}.`,
      `It expires at ${input.expiresAt}. Run ${setupCommand(command)} again before then.`,
      cardScopeText(command, input.credentialId, cards, runtime.now()),
      ...ownerDecisionLines(command.scopes),
      ...clientConfigLines(command, clientConfig, entries),
      ...(authorizedKeys === undefined
        ? []
        : [
            '',
            `On this host, add this line to ${authorizedKeys.file}, with your SSH public key in place of <public key>. It lets that key run only the Stendar MCP server:`,
            authorizedKeys.line,
          ]),
      ...(offHostRoute === 'none' ? ['', NO_OFF_HOST_APPROVAL_ROUTE_NOTICE] : []),
      ...(offHostRoute === 'unknown' ? ['', offHostRouteUnknownNotice] : []),
      '',
    ].join('\n'),
  );
  return firstFailure(
    issuedCardApprovalsExitCode(issuedExitCode(runtime, setupIssuance(command), input), cards),
    clientConfig.kind === 'not-written'
      ? integrationExitCodes.rejection
      : integrationExitCodes.success,
  );
};

const readList = (
  connection: CuratedConnection,
  operationId: string,
  field: string,
): Effect.Effect<readonly unknown[] | undefined> =>
  changeState(
    connection,
    {
      succeeded: (result: unknown) => {
        const listed = record(result)?.[field];
        return Effect.succeed(Array.isArray(listed) ? listed : undefined);
      },
      refused: () => Effect.succeed(undefined),
      outcomeUnknown: () => Effect.succeed(undefined),
    },
    operationId,
    {},
  ).pipe(Effect.orElseSucceed(() => undefined));

type RelayRead = 'enabled' | 'disabled' | 'unread';

const relayReadOf = (result: unknown): RelayRead => {
  const status = RelayStatusViewSchema.safeParse(result);
  if (!status.success) return 'unread';
  return status.data.relay.state;
};

const readRelay = (connection: CuratedConnection): Effect.Effect<RelayRead> =>
  changeState(
    connection,
    {
      succeeded: (result: unknown) => Effect.succeed(relayReadOf(result)),
      refused: () => Effect.succeed<RelayRead>('unread'),
      outcomeUnknown: () => Effect.succeed<RelayRead>('unread'),
    },
    RELAY_STATUS_READ_OPERATION,
    {},
  ).pipe(Effect.orElseSucceed((): RelayRead => 'unread'));

const routeChannelKind = (
  source: RecordValue | undefined,
): ApprovalRouteChannelKind | undefined => {
  if (source?.channelKind === 'telegram') return { channelKind: 'telegram' };
  if (source?.channelKind === 'paired-phone' && typeof source.passkeyRegistered === 'boolean') {
    return { channelKind: 'paired-phone', passkeyRegistered: source.passkeyRegistered };
  }
  return undefined;
};

const routeChannel = (value: unknown): ApprovalRouteChannel | undefined => {
  const source = record(value);
  const state = text(source?.state);
  const conflict = text(record(source?.conflict)?.kind);
  const decisions = text(record(source?.decisionSettings)?.kind);
  const kind = routeChannelKind(source);
  if (state === undefined || kind === undefined) return undefined;
  const decisionSettings = decisions === undefined ? null : { kind: decisions };
  return conflict === undefined
    ? { state, decisionSettings, ...kind }
    : { state, conflict: { kind: conflict }, decisionSettings, ...kind };
};

const everyParsed = <A>(
  values: readonly unknown[] | undefined,
  parse: (value: unknown) => A | undefined,
): readonly A[] | undefined => {
  if (values === undefined) return undefined;
  const parsed = values.map(parse);
  return parsed.every((value) => value !== undefined) ? parsed : undefined;
};

const offHostRouteOf = (
  command: ResolvedMcpSetupCommand,
  runtime: McpSetupRuntime,
): Effect.Effect<OffHostRoute> =>
  Effect.gen(function* () {
    if (command.target.kind !== 'agent-account') return 'not-checked';
    const agents = yield* readAgentCardApprovals(runtime.connection);
    const channels = everyParsed(
      yield* readList(runtime.connection, MESSAGING_CHANNELS_READ_OPERATION, 'channels'),
      routeChannel,
    );
    if (agents === undefined || channels === undefined) return 'unknown';
    const route = (relayEnabled: boolean) =>
      offHostApprovalRoute({
        agentCards: agents.map((agent) => agent.state),
        channels,
        relayEnabled,
      });
    const withoutRelay = route(false);
    if (
      withoutRelay === 'present' ||
      !channels.some((channel) => channel.channelKind === 'paired-phone')
    ) {
      return withoutRelay;
    }
    const relay = yield* readRelay(runtime.connection);
    if (relay === 'unread') return 'unknown';
    return relay === 'enabled' ? route(true) : withoutRelay;
  });

const accountRefused = (runtime: McpSetupRuntime, code: string, message: string): number =>
  failure(runtime, {
    result: { kind: 'command-failed', code },
    message: `${message} No credential was issued.`,
    exitCode: integrationExitCodes.rejection,
  });

type AccountResolution =
  | { readonly kind: 'resolved'; readonly command: ResolvedMcpSetupCommand }
  | { readonly kind: 'refused'; readonly exitCode: number };

const resolveAccount = async (
  command: AttendedMcpSetupCommand,
  runtime: McpSetupRuntime,
): Promise<AccountResolution> => {
  const { target } = command;
  if (target.kind !== 'named-account') return { kind: 'resolved', command: { ...command, target } };
  const requested = target.request;
  const refuse = (code: string, message: string): AccountResolution => ({
    kind: 'refused',
    exitCode: accountRefused(runtime, code, message),
  });
  const admitted = await admitAgentAccount(runtime.accounts, requested, (line) => {
    runtime.stderr.write(line);
  });
  if (admitted.kind === 'refused') return refuse(admitted.code, admitted.message);
  const { account } = admitted;
  return {
    kind: 'resolved',
    command: {
      ...command,
      credentialFile: agentCredentialFile({
        configDirectory: systemAgentConfigDirectory(account.home),
        name: command.name,
      }),
      target: {
        kind: 'agent-account',
        request: requested,
        account: { uid: account.uid, gid: account.gid, home: account.home },
      },
    },
  };
};

const attendances = ['watched', 'unattended'] as const;

const askedAttendance = (
  command: McpSetupCommand,
  runtime: McpSetupRuntime,
): Effect.Effect<McpClientAttendance | { readonly message: string }> => {
  if (command.attendance.kind === 'given') return Effect.succeed(command.attendance.attendance);
  const terminal = runtime.input;
  if (terminal?.stdinIsTTY !== true) return Effect.succeed('unattended');
  return readChoice(
    { stdin: terminal.stdin, stderr: runtime.stderr },
    `Does a person watch ${command.client} and answer Stendar's approval cards in it? A card answer from a watched client counts as your approval. [watched/unattended] (Enter for unattended) `,
    attendances,
    'unattended',
  );
};

type AttendanceResolution =
  | { readonly kind: 'attended'; readonly command: AttendedMcpSetupCommand }
  | { readonly kind: 'refused'; readonly exitCode: number };

const resolveAttendance = (
  command: McpSetupCommand,
  runtime: McpSetupRuntime,
): Effect.Effect<AttendanceResolution> =>
  Effect.map(askedAttendance(command, runtime), (attendance): AttendanceResolution => {
    if (typeof attendance !== 'string') {
      return {
        kind: 'refused',
        exitCode: accountRefused(
          runtime,
          'ATTENDANCE_UNANSWERED',
          `${attendance.message} Run again with --watched or --unattended.`,
        ),
      };
    }
    if (attendance === 'unattended' && holdsCardScope(command.scopes) && command.scopesRequested) {
      return {
        kind: 'refused',
        exitCode: accountRefused(runtime, 'UNATTENDED_CARD_SCOPE', unattendedCardScopeMessage),
      };
    }
    return {
      kind: 'attended',
      command: {
        ...command,
        attendance,
        scopes:
          attendance === 'watched'
            ? command.scopes
            : command.scopes.filter((scope) => scope !== ACTIONS_APPROVE_ON_CARD_SCOPE),
      },
    };
  });

export const runMcpSetupCommand = (
  requested: McpSetupCommand,
  runtime: McpSetupRuntime,
): Effect.Effect<number, unknown> =>
  Effect.flatMap(resolveAttendance(requested, runtime), (attended) =>
    attended.kind === 'refused'
      ? Effect.succeed(attended.exitCode)
      : localWork('Looking up the agent account', () =>
          resolveAccount(attended.command, runtime),
        ).pipe(
          Effect.flatMap((resolution) =>
            resolution.kind === 'refused'
              ? Effect.succeed(resolution.exitCode)
              : setUpWithStore(resolution.command, runtime),
          ),
        ),
  );

const watchedDefault = {
  kind: 'on',
  cap: { kind: 'none' },
  duration: { kind: 'no_end' },
} as const;

const clientConfigRefused = (
  runtime: McpSetupRuntime,
  command: ResolvedMcpSetupCommand,
  refusal: { readonly reason: ClientConfigFailure; readonly message: string },
): number =>
  failure(runtime, {
    result: { kind: 'command-failed', code: clientConfigFailureCodes[refusal.reason] },
    message: `${refusal.message} No credential was issued. Fix that and run ${setupCommand(command)} again, or run ${setupCommand({ ...command, printOnly: true })} to print the entry instead.`,
    exitCode: integrationExitCodes.rejection,
  });

const setUpWithStore = (
  command: ResolvedMcpSetupCommand,
  runtime: McpSetupRuntime,
): Effect.Effect<number, unknown> => {
  const plan = clientConfigPlan(command);
  const clientName = mcpClientNames[command.client];
  return localWork(`Reading the ${clientName} configuration`, () =>
    checkClientConfig(plan, runtime.clientConfig),
  ).pipe(
    Effect.flatMap((checked) =>
      checked.kind === 'refused'
        ? Effect.succeed(clientConfigRefused(runtime, command, checked))
        : runAgentCredentialIssuance(
            setupIssuance(command),
            runtime,
            () => runtime.credentialStore(command),
            (issued) =>
              Effect.gen(function* () {
                const cards = yield* issuedCardApprovals(runtime, runtime.connection, {
                  subject: command.name,
                  credentialId: issued.credentialId,
                  scopes: command.scopes,
                  flags: { kind: 'not-given' },
                  firstTime: watchedDefault,
                  replacedLookup: issued.replacedLookup,
                });
                const offHostRoute = yield* offHostRouteOf(command, runtime);
                const clientConfig = yield* localWork(
                  `Adding the stendar entry to ${clientName}`,
                  () => applyClientConfig(plan, runtime.clientConfig),
                );
                return report(runtime, command, issued, cards, offHostRoute, clientConfig);
              }),
          ),
    ),
  );
};
