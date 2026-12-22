import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Writable } from 'node:stream';
import type { Command } from 'commander';
import {
  type CommandWords,
  placeholder,
  type Placeholder,
  posixAdvice,
  posixCommand,
  posixWord,
} from '@stendar/control/contracts/shell-words';
import { holdsCardScope } from '@stendar/control/authority/proposals';
import {
  DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS,
  OS_ACCOUNT_NAME_PATTERN,
} from '@stendar/control/identity';
import {
  AGENT_REMOTE_DEFAULT_HOST,
  AGENT_REMOTE_DEFAULT_PORT,
  AGENT_REMOTE_MCP_PATH,
  agentCredentialDirectory,
  agentCredentialFile,
  agentRemoteTokenDigest,
  agentRemoteTokenFile,
  formatAgentRemoteTokenRecord,
  newAgentRemoteToken,
  parseAgentCredentialName,
  parseAllowedHost,
  parseCloudflareAccessTarget,
  parseTailscaleLogin,
  SYSTEM_INSTALLATION,
  systemAgentConfigDirectory,
  unreadableProfileRecordText,
  type AgentCredentialFile,
  type AgentCredentialName,
  type AgentRemoteTokenFile,
  type AgentRemoteTokenRecord,
} from '@stendar/control/lifecycle';
import {
  readAgentRemoteToken,
  type RemoteTokenRead,
  resolveRunningInstallationLayout,
} from '@stendar/client-protocol/installation';
import { Effect } from 'effect';
import {
  type CuratedBinder,
  deliverSecret,
  descriptor,
  durationText,
  output,
  record,
  secretOutputFor,
  type SecretOutput,
  text,
} from './curated-support.js';
import { firstFailure, integrationExitCodes } from './execute.js';
import { answeredLocalWork, localWork, type LocalWorkError } from './local-work.js';
import {
  agentClientDefaultScopes,
  approveOnCardScope,
  credentialBoundTo,
  failure,
  fileUnwritable,
  issuedExitCode,
  listAgentCredentials,
  notBoundNotice,
  replacementReport,
  type IssuedAgentCredential,
  type AgentIssuanceRuntime,
  requestedLifetime,
  requestedScopes,
  revoke,
  revokeMayStillComplete,
  runAgentCredentialIssuance,
  withCredentialStore,
  type AgentIssuance,
} from './agent-credential-issuance.js';
import {
  admitAgentAccount,
  lookUpAgentAccount,
  type AgentAccount,
  type AgentAccountAdmission,
  type AgentAccountRequest,
  type AgentAccounts,
} from './agent-account.js';
import {
  credentialFileState,
  errorCode,
  type DirectorySync,
  type FileRemoval,
  type RemoteCredentialStore,
} from './credential-store.js';
import { mcpLauncherLink, requireReleaseLauncherConfig } from './release-install.js';
import {
  credentialState,
  type CredentialState,
  type ListedCredential,
} from './listed-credentials.js';
import { remoteNames } from './remote-token-report.js';
import {
  cardApprovalsOnRequest,
  cardApprovalsOnWords,
  cardApprovalsViewOf,
  issuedCardApprovals,
  issuedCardApprovalsExitCode,
  issuedCardApprovalsView,
  newCredentialCardApprovalsText,
  readAgentCardApprovals,
  type CardApprovalsFlags,
  type IssuedCardApprovals,
  type ListedAgents,
} from './agent-card-approvals.js';
import { onAgentComputer } from './agent-computer.js';
import { joined, literal, token } from './terminal-terms.js';
import {
  holdsControlCharacter,
  noRemoteServerOptions,
  portOfServiceFile,
  servedPort,
  serviceFilesOf,
  remoteServerArguments,
  remoteService,
  remoteServicePath,
  type RemoteServerOptions,
  type RemoteServiceHost,
  type ServiceFile,
  type RemoteServiceInput,
} from './remote-service.js';

type RemoteHolder =
  | { readonly kind: 'own-account'; readonly configDirectory: string }
  | { readonly kind: 'named-account'; readonly request: AgentAccountRequest };

interface RemoteRequest {
  readonly name: AgentCredentialName;
  readonly holder: RemoteHolder;
}

type RemoteServicePlatform = 'systemd' | 'launchd';

export type McpRemoteCommand =
  | (RemoteRequest & {
      readonly kind: 'mcp-remote-add';
      readonly scopes: readonly string[];
      readonly scopesRequested: boolean;
      readonly cardApprovals: CardApprovalsFlags;
      readonly onAgentComputer: boolean;
      readonly lifetimeMilliseconds: number;
      readonly launcher: string;
      readonly secretOutput: SecretOutput;
      readonly server: RemoteServerOptions;
      readonly service: RemoteServicePlatform | undefined;
      readonly serviceEnvironment: Readonly<Record<string, string>>;
    })
  | (RemoteRequest & {
      readonly kind: 'mcp-remote-rotate';
      readonly lifetimeMilliseconds: number;
      readonly launcher: string;
      readonly secretOutput: SecretOutput;
    })
  | (RemoteRequest & { readonly kind: 'mcp-remote-revoke' })
  | { readonly kind: 'mcp-remote-list'; readonly holder: RemoteHolder };

type ResolvedHolder =
  | { readonly kind: 'own-account'; readonly configDirectory: string }
  | {
      readonly kind: 'agent-account';
      readonly request: AgentAccountRequest;
      readonly account: AgentAccount;
      readonly configDirectory: string;
    };

interface ResolvedRemote {
  readonly name: AgentCredentialName;
  readonly holder: ResolvedHolder;
  readonly credentialFile: AgentCredentialFile;
  readonly tokenFile: AgentRemoteTokenFile;
}

export interface McpRemoteRuntime extends AgentIssuanceRuntime {
  readonly remoteStore: (remote: ResolvedRemote) => RemoteCredentialStore;
  readonly accounts?: AgentAccounts;
  readonly writeDescriptor: (fd: number, text: string) => void;
  readonly writeServiceFile: (file: string, contents: string) => void;
  readonly serviceFileExists?: (file: string) => boolean;
  readonly serviceFilesIn?: (host: RemoteServiceHost) => readonly ServiceFile[];
}

const nameOf = (value: unknown): AgentCredentialName => {
  const name = parseAgentCredentialName(text(value) ?? '');
  if (name === undefined) {
    throw new Error('<name> must be 1 to 64 lowercase letters, digits, and hyphens.');
  }
  return name;
};

interface RemoteFacts {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly systemInstallation: () => boolean;
}

const isSystemInstall = (facts: RemoteFacts): boolean =>
  facts.platform === 'linux' && facts.systemInstallation();

const holderOf = (
  facts: RemoteFacts,
  usage: readonly (string | Placeholder)[],
  source: Readonly<Record<string, unknown>>,
): RemoteHolder => {
  const forUser = source.forUser === undefined ? undefined : (text(source.forUser) ?? '');
  const acceptPrivileged = source.acceptPrivilegedAccount === true;
  if (!isSystemInstall(facts)) {
    if (forUser !== undefined || acceptPrivileged) {
      throw new Error(
        '--for-user and --accept-privileged-account need a system install. Nothing was changed.',
      );
    }
    const layout = resolveRunningInstallationLayout(facts);
    if (layout.kind !== 'located') {
      throw new Error(
        layout.kind === 'invalid-override'
          ? 'STENDAR_LOCAL_RUNTIME_CONFIG_DIR and STENDAR_LOCAL_RUNTIME_STATE_DIR must be absolute paths.'
          : unreadableProfileRecordText(layout.path),
      );
    }
    requireReleaseLauncherConfig({
      ...facts,
      command: 'stendar mcp remote',
      layout,
    });
    return { kind: 'own-account', configDirectory: layout.configDirectory };
  }
  if (forUser === undefined) {
    throw new Error(
      `On a system install, run ${posixAdvice(['sudo', 'stendar', 'mcp', 'remote', ...usage, '--for-user', placeholder('account')])}, naming the account stendar-mcp-http runs as, so its credential and token go to that account. Nothing was changed.`,
    );
  }
  if (!OS_ACCOUNT_NAME_PATTERN.test(forUser))
    throw new Error('--for-user must name a Linux account.');
  return { kind: 'named-account', request: { name: forUser, acceptPrivileged } };
};

const httpLauncher = (facts: RemoteFacts): string => {
  if (isSystemInstall(facts)) {
    return path.posix.join(SYSTEM_INSTALLATION.launcherDirectory, 'stendar-mcp-http');
  }
  const launcher = mcpLauncherLink(facts.env, 'stendar-mcp-http');
  if (launcher === undefined)
    throw new Error('stendar mcp remote needs HOME set to an absolute path.');
  return launcher;
};

const listOf = (value: unknown): readonly string[] =>
  value === undefined ? [] : Array.isArray(value) ? value.map((entry) => text(entry) ?? '') : [];

const lowestPort = 1024;
const highestPort = 65_535;

const portOf = (value: unknown): number | undefined => {
  if (value === undefined) return undefined;
  const written = text(value) ?? '';
  const port = /^\d{1,5}$/u.test(written) ? Number(written) : Number.NaN;
  if (!Number.isInteger(port) || port < lowestPort || port > highestPort) {
    throw new Error(
      `--port must be a port from ${String(lowestPort)} to ${String(highestPort)}, such as ${String(AGENT_REMOTE_DEFAULT_PORT + 1)}.`,
    );
  }
  return port;
};

const serverOptionsOf = (source: Readonly<Record<string, unknown>>): RemoteServerOptions => {
  const port = portOf(source.port);
  const allowedHosts = listOf(source.allowedHost).map((value) => {
    const host = parseAllowedHost(value);
    if (host === undefined) {
      throw new Error(`--allowed-host ${value} is not a host name, such as agent.example.com.`);
    }
    return host;
  });
  const cloudflare =
    source.cloudflareAccess === undefined ? undefined : text(source.cloudflareAccess);
  const logins = listOf(source.tailscaleLogin);
  if (cloudflare !== undefined && logins.length > 0) {
    throw new Error(
      'Pick one second lock: --cloudflare-access or --tailscale-login. A request comes through one tunnel, so it carries only one of the identities.',
    );
  }
  if (cloudflare !== undefined) {
    const target = parseCloudflareAccessTarget(cloudflare);
    if (target === undefined) {
      throw new Error(
        "--cloudflare-access must be <team>/<aud>: your Cloudflare team name, a slash, and the Access application's AUD tag.",
      );
    }
    return {
      port,
      allowedHosts,
      secondLock: { kind: 'cloudflare-access', target: `${target.team}/${target.audience}` },
    };
  }
  if (logins.length > 0) {
    return {
      port,
      allowedHosts,
      secondLock: {
        kind: 'tailscale-login',
        logins: logins.map((value) => {
          const login = parseTailscaleLogin(value);
          if (login === undefined) {
            throw new Error(
              `--tailscale-login ${value} is not a Tailscale login, such as alice@example.com.`,
            );
          }
          return login;
        }),
      },
    };
  }
  return { port, allowedHosts, secondLock: { kind: 'none' } };
};

const servicePlatformOf = (
  facts: RemoteFacts,
  requested: boolean,
): RemoteServicePlatform | undefined => {
  if (!requested) return undefined;
  if (facts.platform === 'linux') return 'systemd';
  if (facts.platform === 'darwin') return 'launchd';
  throw new Error(
    '--service writes a systemd unit or a launchd agent, so it needs Linux or macOS. Nothing was changed.',
  );
};

const layoutEnvironment = (facts: RemoteFacts): Readonly<Record<string, string>> => {
  if (isSystemInstall(facts)) return {};
  const environment: Record<string, string> = {};
  for (const key of ['STENDAR_LOCAL_RUNTIME_CONFIG_DIR', 'STENDAR_LOCAL_RUNTIME_STATE_DIR']) {
    const value = facts.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
};

export const registerMcpRemoteCommands = (
  mcp: Command,
  bind: CuratedBinder<McpRemoteCommand>,
  facts: RemoteFacts & { readonly stderr: Writable },
): void => {
  const remote = mcp
    .command('remote')
    .description('Give an agent that runs elsewhere a token for stendar-mcp-http');
  bind(
    remote
      .command('add <name>')
      .description('Issue a credential and a remote token for one remote agent')
      .option('--scope <scope...>')
      .option('--expires-in <duration>')
      .option('--for-user <account>')
      .option('--accept-privileged-account')
      .option('--allowed-host <host...>')
      .option('--cloudflare-access <team/aud>')
      .option('--tailscale-login <login...>')
      .option('--port <port>')
      .option('--service')
      .option('--allow-card-approvals')
      .option('--card-cap <amount>')
      .option('--card-for <duration>')
      .option('--output-fd <fd>')
      .option('--secret-fd <fd>'),
    (name, options) => {
      const source = record(options) ?? {};
      const scopes = requestedScopes(
        source.scope,
        remoteAgentDefaultScopes(facts),
        agentClientDefaultScopes,
      );
      return {
        command: {
          kind: 'mcp-remote-add',
          name: nameOf(name),
          holder: holderOf(facts, ['add', placeholder('name')], source),
          scopes,
          scopesRequested: source.scope !== undefined,
          cardApprovals: remoteCardApprovalsOf(source, scopes, onAgentComputer(facts)),
          onAgentComputer: onAgentComputer(facts),
          lifetimeMilliseconds: requestedTokenLifetime(source.expiresIn),
          launcher: httpLauncher(facts),
          server: serverOptionsOf(source),
          service: servicePlatformOf(facts, source.service === true),
          serviceEnvironment: layoutEnvironment(facts),
          secretOutput: secretOutputFor(source.outputFd, facts.stderr, {
            kind: 'standard-streams-allowed',
          }),
        },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  bind(
    remote
      .command('rotate <name>')
      .description("Replace a remote agent's token; the old one stops working")
      .option('--expires-in <duration>')
      .option('--for-user <account>')
      .option('--output-fd <fd>')
      .option('--secret-fd <fd>'),
    (name, options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'mcp-remote-rotate',
          name: nameOf(name),
          holder: holderOf(facts, ['rotate', placeholder('name')], source),
          lifetimeMilliseconds: requestedTokenLifetime(source.expiresIn),
          launcher: httpLauncher(facts),
          secretOutput: secretOutputFor(source.outputFd, facts.stderr, {
            kind: 'standard-streams-allowed',
          }),
        },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  bind(
    remote
      .command('revoke <name>')
      .description("Delete a remote agent's token and revoke its credential")
      .option('--for-user <account>')
      .option('--secret-fd <fd>'),
    (name, options) => {
      const source = record(options) ?? {};
      return {
        command: {
          kind: 'mcp-remote-revoke',
          name: nameOf(name),
          holder: holderOf(facts, ['revoke', placeholder('name')], source),
        },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
  bind(
    remote
      .command('list')
      .description('List remote agents, their token expiry and their scopes')
      .option('--for-user <account>')
      .option('--secret-fd <fd>'),
    (options) => {
      const source = record(options) ?? {};
      return {
        command: { kind: 'mcp-remote-list', holder: holderOf(facts, ['list'], source) },
        secretFd: descriptor(text(source.secretFd)),
      };
    },
  );
};

const defaultTokenLifetimeMilliseconds = 30 * 86_400_000;

const remoteAgentDefaultScopes = (facts: RemoteFacts): readonly string[] =>
  onAgentComputer(facts)
    ? agentClientDefaultScopes.filter((scope) => scope !== approveOnCardScope)
    : agentClientDefaultScopes;

const remoteCardFlags = { cap: '--card-cap', duration: '--card-for' } as const;

const agentComputerCardReason = (agent: string): string =>
  `an agent on this computer can read ${agent} credential and answer its approval cards itself`;

const missingCardScopeAdvice = (agentComputer: boolean): string =>
  agentComputer
    ? `On the agent's own computer, remote add leaves that scope out by default, because ${agentComputerCardReason("the remote agent's")}. Leave --allow-card-approvals out, or name every scope the agent needs in --scope, ${approveOnCardScope} among them.`
    : `Leave --scope out, or name ${approveOnCardScope} in it.`;

const remoteCardApprovalsOf = (
  source: Readonly<Record<string, unknown>>,
  scopes: readonly string[],
  agentComputer: boolean,
): CardApprovalsFlags => {
  if (source.allowCardApprovals !== true) {
    if (source.cardCap !== undefined || source.cardFor !== undefined) {
      throw new Error('--card-cap and --card-for go with --allow-card-approvals.');
    }
    return { kind: 'not-given' };
  }
  if (!holdsCardScope(scopes)) {
    throw new Error(
      `--allow-card-approvals needs ${approveOnCardScope} in the credential's scopes. ${missingCardScopeAdvice(agentComputer)}`,
    );
  }
  return {
    kind: 'given',
    request: cardApprovalsOnRequest({
      cap: source.cardCap,
      duration: source.cardFor,
      capFlag: remoteCardFlags.cap,
      durationFlag: remoteCardFlags.duration,
    }),
  };
};

const requestedTokenLifetime = (value: unknown): number =>
  value === undefined ? defaultTokenLifetimeMilliseconds : requestedLifetime(value);

const tokenExpiry = (now: number, lifetimeMilliseconds: number, credentialExpiresAt: string) =>
  new Date(Math.min(now + lifetimeMilliseconds, Date.parse(credentialExpiresAt))).toISOString();

const listenUrl = (options: RemoteServerOptions): string =>
  `http://${AGENT_REMOTE_DEFAULT_HOST}:${String(servedPort(options))}${AGENT_REMOTE_MCP_PATH}`;

const serverOf = (command: {
  readonly launcher: string;
  readonly name: AgentCredentialName;
  readonly server?: RemoteServerOptions;
}) => ({
  command: command.launcher,
  args: remoteServerArguments(command.name, command.server ?? noRemoteServerOptions),
});

const tokenOutputUnavailable = (runtime: McpRemoteRuntime): number =>
  failure(runtime, {
    result: { kind: 'command-failed', code: 'SECRET_OUTPUT_UNAVAILABLE' },
    message:
      'The remote token is shown only on a terminal. Keep stderr on a terminal or pass --output-fd <fd>. Nothing was changed.',
    exitCode: integrationExitCodes.rejection,
  });

const remoteProgram = (holder: RemoteHolder): CommandWords =>
  holder.kind === 'named-account'
    ? ['sudo', 'stendar', 'mcp', 'remote']
    : ['stendar', 'mcp', 'remote'];

const commandText = (verb: string, holder: RemoteHolder, ...rest: readonly string[]): string =>
  posixCommand([
    ...remoteProgram(holder),
    verb,
    ...rest,
    ...(holder.kind === 'named-account' ? ['--for-user', holder.request.name] : []),
  ]);

const lifetimeWords = (lifetimeMilliseconds: number): readonly string[] =>
  lifetimeMilliseconds === defaultTokenLifetimeMilliseconds
    ? []
    : ['--expires-in', durationText(lifetimeMilliseconds)];

const rotateText = (command: RemoteRequest & { readonly lifetimeMilliseconds: number }): string =>
  commandText(
    'rotate',
    command.holder,
    command.name,
    ...lifetimeWords(command.lifetimeMilliseconds),
  );

const addAgainText = (command: RemoteRequest): string =>
  `${commandText('add', command.holder, command.name)} again, with the flags you first gave it`;

type AddCommand = Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-add' }>;

export const addCommandWords = (command: AddCommand, service: boolean): readonly string[] => [
  'add',
  command.name,
  ...lifetimeWords(command.lifetimeMilliseconds),
  ...(command.scopesRequested ? ['--scope', ...command.scopes] : []),
  ...(command.cardApprovals.kind === 'given'
    ? [
        '--allow-card-approvals',
        ...cardApprovalsOnWords(command.cardApprovals.request, remoteCardFlags),
      ]
    : []),
  ...(command.server.port === undefined ? [] : ['--port', String(command.server.port)]),
  ...command.server.allowedHosts.flatMap((host) => ['--allowed-host', host]),
  ...(command.server.secondLock.kind === 'cloudflare-access'
    ? ['--cloudflare-access', command.server.secondLock.target]
    : []),
  ...(command.server.secondLock.kind === 'tailscale-login'
    ? command.server.secondLock.logins.flatMap((login) => ['--tailscale-login', login])
    : []),
  ...(service ? ['--service'] : []),
  ...(command.holder.kind === 'named-account'
    ? [
        '--for-user',
        command.holder.request.name,
        ...(command.holder.request.acceptPrivileged ? ['--accept-privileged-account'] : []),
      ]
    : []),
];

const addCommandText = (command: AddCommand, service: boolean): string =>
  posixCommand([...remoteProgram(command.holder), ...addCommandWords(command, service)]);

type Resolution =
  | { readonly kind: 'resolved'; readonly remote: ResolvedRemote }
  | { readonly kind: 'refused'; readonly exitCode: number };

const resolvedRemote = (name: AgentCredentialName, holder: ResolvedHolder): ResolvedRemote => ({
  name,
  holder,
  credentialFile: agentCredentialFile({ configDirectory: holder.configDirectory, name }),
  tokenFile: agentRemoteTokenFile({ configDirectory: holder.configDirectory, name }),
});

const resolveHolder = async (
  holder: RemoteHolder,
  runtime: McpRemoteRuntime,
  admit: boolean,
  unchanged: string,
): Promise<
  | { readonly kind: 'resolved'; readonly holder: ResolvedHolder }
  | { readonly kind: 'refused'; readonly exitCode: number }
> => {
  if (holder.kind === 'own-account') return { kind: 'resolved', holder };
  const admission: AgentAccountAdmission = admit
    ? await admitAgentAccount(runtime.accounts, holder.request, (line) => {
        runtime.stderr.write(line);
      })
    : await lookUpAgentAccount(runtime.accounts, holder.request.name);
  if (admission.kind === 'refused') {
    return {
      kind: 'refused',
      exitCode: failure(runtime, {
        result: { kind: 'command-failed', code: admission.code },
        message: `${admission.message} ${unchanged}`,
        exitCode: integrationExitCodes.rejection,
      }),
    };
  }
  return {
    kind: 'resolved',
    holder: {
      kind: 'agent-account',
      request: holder.request,
      account: admission.account,
      configDirectory: systemAgentConfigDirectory(admission.account.home),
    },
  };
};

const resolve = (
  command: RemoteRequest,
  runtime: McpRemoteRuntime,
  admit: boolean,
  unchanged: string,
): Effect.Effect<Resolution, LocalWorkError> =>
  localWork('Looking up the remote holder account', async () => {
    const resolved = await resolveHolder(command.holder, runtime, admit, unchanged);
    return resolved.kind === 'refused'
      ? resolved
      : { kind: 'resolved' as const, remote: resolvedRemote(command.name, resolved.holder) };
  });

type TokenWrite =
  | { readonly kind: 'written'; readonly token: string; readonly directorySync: DirectorySync }
  | { readonly kind: 'unwritable'; readonly reason: string };

const writeToken = async (
  runtime: McpRemoteRuntime,
  store: RemoteCredentialStore,
  expiresAt: string,
): Promise<TokenWrite> => {
  const token = newAgentRemoteToken();
  const tokenRecord: AgentRemoteTokenRecord = {
    version: 1,
    sha256: agentRemoteTokenDigest(token),
    createdAt: new Date(runtime.now()).toISOString(),
    expiresAt,
  };
  const replaced = await store.replaceToken(formatAgentRemoteTokenRecord(tokenRecord));
  return replaced.kind === 'replaced'
    ? { kind: 'written', token, directorySync: replaced.directorySync }
    : { kind: 'unwritable', reason: replaced.message };
};

const startText = (command: AddCommand, remote: ResolvedRemote): readonly string[] => {
  const server = serverOf(command);
  return remote.holder.kind === 'agent-account'
    ? [
        `Start the server as ${remote.holder.request.name}, the account that holds its credential:`,
        posixCommand([server.command, ...server.args]),
        `Or write a systemd unit that runs it as ${remote.holder.request.name} with: ${addCommandText(command, true)}`,
      ]
    : ['Start the server with:', posixCommand([server.command, ...server.args])];
};

const renewalText = (
  expiresAt: string,
  credentialExpiresAt: string,
  rotate: string,
  add: string,
): string =>
  Date.parse(expiresAt) < Date.parse(credentialExpiresAt)
    ? `It expires at ${expiresAt}. Run ${rotate} before then.`
    : `It expires at ${expiresAt}, when its credential does, and a rotated token cannot outlive its credential. Run ${add} before then for a new credential and token.`;

const showToken = (
  runtime: McpRemoteRuntime,
  command: {
    readonly name: AgentCredentialName;
    readonly holder: RemoteHolder;
    readonly lifetimeMilliseconds: number;
    readonly launcher: string;
    readonly secretOutput: SecretOutput;
    readonly server?: RemoteServerOptions;
  },
  written: Extract<TokenWrite, { readonly kind: 'written' }>,
  renewal: string,
  start: readonly string[],
): number => {
  const shown = {
    subject: joined(literal('The remote token for '), token(command.name)),
    keeping: literal(
      'Stendar shows it this once and keeps only its SHA-256 digest. The app that connects sends it as: Authorization: Bearer <token>',
    ),
    secret: written.token,
  };
  if (!deliverSecret(runtime, shown, command.secretOutput)) {
    runtime.stderr.write(
      `The token could not be written to the output descriptor, so nobody holds it. Make a new one with: ${rotateText(command)}\n`,
    );
    return integrationExitCodes.protocolError;
  }
  const server = command.server;
  runtime.stderr.write(
    [
      renewal,
      ...start,
      ...(server === undefined
        ? ['The server that serves it accepts the new token on its next request.']
        : server.allowedHosts.length === 0
          ? [
              `It listens on ${listenUrl(server)}. Put your own tunnel in front of it, such as Cloudflare Tunnel or Tailscale Serve, and add --allowed-host <tunnel hostname> to the server command.`,
            ]
          : [
              `It listens on ${listenUrl(server)}. Put your own tunnel in front of it, such as Cloudflare Tunnel or Tailscale Serve.`,
            ]),
      '',
    ].join('\n'),
  );
  if (written.directorySync.kind === 'failed') {
    runtime.stderr.write(
      `The token file is in place, but its directory could not be synced to disk (${written.directorySync.code}). If the system restarts before the disk catches up, this token may be gone and an older one may work again. Replace it then with: ${rotateText(command)}\n`,
    );
    return integrationExitCodes.protocolError;
  }
  return integrationExitCodes.success;
};

const serviceHostOf = (
  platform: RemoteServicePlatform,
  remote: ResolvedRemote,
  home: string | undefined,
): RemoteServiceHost | undefined => {
  if (remote.holder.kind === 'agent-account') {
    return {
      kind: 'systemd-system',
      account: remote.holder.request.name,
      home: remote.holder.account.home,
    };
  }
  if (home === undefined || !path.posix.isAbsolute(home)) return undefined;
  return platform === 'launchd' ? { kind: 'launchd', home } : { kind: 'systemd-user', home };
};

type ServiceWrite =
  | {
      readonly kind: 'written';
      readonly path: string;
      readonly start: readonly string[];
      readonly stop: string;
    }
  | { readonly kind: 'failed'; readonly path: string; readonly code: string };

const serviceInputOf = (
  command: Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-add' }>,
  platform: RemoteServicePlatform,
  remote: ResolvedRemote,
  home: string | undefined,
): RemoteServiceInput | undefined => {
  const host = serviceHostOf(platform, remote, home);
  return host === undefined
    ? undefined
    : {
        host,
        name: command.name,
        launcher: command.launcher,
        options: command.server,
        environment: command.serviceEnvironment,
      };
};

const portClash = (
  runtime: McpRemoteRuntime,
  service: RemoteServiceInput,
): ServiceFile | undefined => {
  const own = remoteServicePath(service.host, service.name);
  const port = servedPort(service.options);
  return (runtime.serviceFilesIn ?? serviceFilesOf)(service.host).find(
    (file) => file.path !== own && portOfServiceFile(file.contents) === port,
  );
};

const writeService = (
  runtime: McpRemoteRuntime,
  input: RemoteServiceInput | undefined,
): ServiceWrite | undefined => {
  if (input === undefined) return undefined;
  const file = remoteServicePath(input.host, input.name);
  try {
    const service = remoteService(input);
    runtime.writeServiceFile(service.path, service.contents);
    return { kind: 'written', path: service.path, start: service.start, stop: service.stop };
  } catch (cause) {
    return { kind: 'failed', path: file, code: errorCode(cause) };
  }
};

const reportService = (runtime: McpRemoteRuntime, service: ServiceWrite | undefined): number => {
  if (service === undefined) {
    runtime.stderr.write(
      'Stendar could not find your home directory, so it wrote no service file. Start the server yourself with the command above.\n',
    );
    return integrationExitCodes.protocolError;
  }
  if (service.kind === 'failed') {
    runtime.stderr.write(
      `${service.path} could not be written (${service.code}), so no service starts the server. Start it yourself with the command above.\n`,
    );
    return integrationExitCodes.protocolError;
  }
  runtime.stderr.write(
    [
      `Wrote ${service.path}. Stendar starts nothing itself. Start the server and keep it running with:`,
      ...service.start,
      `Stop it with: ${service.stop}`,
      '',
    ].join('\n'),
  );
  return integrationExitCodes.success;
};

const finishAdd =
  (
    command: Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-add' }>,
    runtime: McpRemoteRuntime,
    issuance: AgentIssuance,
    remote: ResolvedRemote,
    home: string | undefined,
  ) =>
  (
    issued: IssuedAgentCredential,
    store: RemoteCredentialStore,
  ): Effect.Effect<number, LocalWorkError> =>
    Effect.flatMap(remoteCardApprovals(command, runtime, issued), (cards) =>
      writeAddedToken(command, runtime, issuance, remote, home, issued, store, cards),
    );

const remoteCardApprovals = (
  command: AddCommand,
  runtime: McpRemoteRuntime,
  issued: IssuedAgentCredential,
): Effect.Effect<IssuedCardApprovals> =>
  issuedCardApprovals(runtime, runtime.connection, {
    subject: command.name,
    credentialId: issued.credentialId,
    scopes: command.scopes,
    flags: command.cardApprovals,
    firstTime: { kind: 'off' },
    replacedLookup: issued.replacedLookup,
  });

const remoteCardText = (
  command: AddCommand,
  credentialId: string,
  cards: IssuedCardApprovals,
  now: number,
): readonly string[] =>
  cards.kind === 'no-card-scope'
    ? command.onAgentComputer
      ? [
          `Card approvals are not available for ${command.name} on the agent's own computer, because ${agentComputerCardReason(`${command.name}'s`)}. Its credential has no ${approveOnCardScope} scope, so a card answer from its app decides nothing. A proposal that needs your decision waits for you in stendar proposals decide or on Telegram.`,
        ]
      : []
    : [
        newCredentialCardApprovalsText({
          subject: command.name,
          credentialId,
          cards: cards.cards,
          now,
        }),
      ];

const staleTokenText = (
  command: AddCommand,
  remote: ResolvedRemote,
  stale: FileRemoval,
): string => {
  if (stale.kind === 'failed') {
    return `, and Stendar could not confirm that the old token file is gone (${stale.code}), so the old token may still work with the new credential. Remove ${remote.tokenFile.path} yourself, then run: ${rotateText(command)}`;
  }
  if (stale.kind === 'removed' && stale.directorySync.kind === 'failed') {
    return `. The old token file was removed, but its directory could not be synced to disk (${stale.directorySync.code}). If the system restarts before the disk catches up, the old token may work again, with the new credential. Replace it now with: ${rotateText(command)}`;
  }
  return `, but no remote token works for it. Write one with: ${rotateText(command)}`;
};

const writeAddedToken = (
  command: AddCommand,
  runtime: McpRemoteRuntime,
  issuance: AgentIssuance,
  remote: ResolvedRemote,
  home: string | undefined,
  issued: IssuedAgentCredential,
  store: RemoteCredentialStore,
  cards: IssuedCardApprovals,
): Effect.Effect<number, LocalWorkError> =>
  localWork('Writing the remote token file', async () => {
    const expiresAt = tokenExpiry(runtime.now(), command.lifetimeMilliseconds, issued.expiresAt);
    const written = await answeredLocalWork<TokenWrite>(
      'Writing the remote token file',
      () => writeToken(runtime, store, expiresAt),
      (reason) => ({ kind: 'unwritable', reason }),
    );
    if (written.kind === 'unwritable') {
      const stale = await answeredLocalWork<FileRemoval>(
        'Removing the old remote token file',
        () => store.removeFile('token'),
        (code) => ({ kind: 'failed', code }),
      );
      const unwritable = fileUnwritable(
        runtime,
        remote.tokenFile.path,
        written.reason,
        `The credential ${issued.credentialId} is in ${remote.credentialFile.path}${staleTokenText(command, remote, stale)}`,
      );
      for (const line of remoteCardText(command, issued.credentialId, cards, runtime.now())) {
        runtime.stderr.write(`${line}\n`);
      }
      return firstFailure(
        issuedCardApprovalsExitCode(issuedExitCode(runtime, issuance, issued), cards),
        unwritable,
      );
    }
    const service =
      command.service === undefined
        ? undefined
        : writeService(runtime, serviceInputOf(command, command.service, remote, home));
    output(runtime, {
      kind: 'mcp-remote-added',
      name: command.name,
      credentialId: issued.credentialId,
      credentialFile: remote.credentialFile.path,
      tokenFile: remote.tokenFile.path,
      expiresAt,
      credentialExpiresAt: issued.expiresAt,
      scopes: command.scopes,
      cardApprovals: issuedCardApprovalsView(cards),
      server: serverOf(command),
      url: listenUrl(command.server),
      ...replacementReport(issued),
      directorySync: issued.directorySync,
      tokenDirectorySync: written.directorySync,
      ...(service === undefined
        ? {}
        : service.kind === 'written'
          ? { service: { path: service.path, start: service.start, stop: service.stop } }
          : { service: { path: service.path, failed: service.code } }),
    });
    const shown = showToken(
      runtime,
      command,
      written,
      renewalText(
        expiresAt,
        issued.expiresAt,
        rotateText(command),
        addCommandText(command, command.service !== undefined),
      ),
      command.service === undefined ? startText(command, remote) : [],
    );
    const serviceCode =
      command.service === undefined
        ? integrationExitCodes.success
        : reportService(runtime, service);
    for (const line of remoteCardText(command, issued.credentialId, cards, runtime.now())) {
      runtime.stderr.write(`${line}\n`);
    }
    return firstFailure(
      issuedCardApprovalsExitCode(issuedExitCode(runtime, issuance, issued), cards),
      shown,
      serviceCode,
    );
  });

const runAdd = (
  command: Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-add' }>,
  runtime: McpRemoteRuntime,
  home: string | undefined,
): Effect.Effect<number, unknown> => {
  if (command.secretOutput.kind === 'unavailable') {
    return Effect.succeed(tokenOutputUnavailable(runtime));
  }
  return Effect.gen(function* () {
    const resolution = yield* resolve(command, runtime, true, 'No credential was issued.');
    if (resolution.kind === 'refused') return resolution.exitCode;
    const { remote } = resolution;
    const service =
      command.service === undefined
        ? undefined
        : serviceInputOf(command, command.service, remote, home);
    const clash = service === undefined ? undefined : portClash(runtime, service);
    if (service !== undefined && clash !== undefined) {
      const port = servedPort(service.options);
      return failure(runtime, {
        result: {
          kind: 'command-failed',
          code: 'MCP_REMOTE_PORT_IN_USE',
          port,
          serviceFile: clash.path,
        },
        message: `${clash.path} already starts stendar-mcp-http on port ${String(port)}, and two servers cannot listen on one port. Give this agent its own port with --port, such as --port ${String(port + 1)}, and point its tunnel at that port. No credential was issued.`,
        exitCode: integrationExitCodes.rejection,
      });
    }
    if (service !== undefined && holdsControlCharacter(service)) {
      return failure(runtime, {
        result: { kind: 'command-failed', code: 'MCP_REMOTE_SERVICE_UNWRITABLE' },
        message:
          'A word the service file would hold, such as the launcher path, the home directory or a STENDAR_LOCAL_RUNTIME_* directory, holds a control character, so --service cannot write it. No credential was issued.',
        exitCode: integrationExitCodes.rejection,
      });
    }
    const issuance: AgentIssuance = {
      name: command.name,
      scopes: command.scopes,
      lifetimeMilliseconds: DEFAULT_CREDENTIAL_LIFETIME_MILLISECONDS,
      credentialFile: remote.credentialFile,
      unchanged: 'No credential was issued.',
      rerun: addCommandText(command, command.service !== undefined),
      ...(remote.holder.kind === 'agent-account'
        ? { osAccount: { uid: remote.holder.account.uid, name: remote.holder.request.name } }
        : {}),
    };
    return yield* runAgentCredentialIssuance(
      issuance,
      runtime,
      () => runtime.remoteStore(remote),
      finishAdd(command, runtime, issuance, remote, home),
    );
  });
};

const listCredentials = (
  runtime: McpRemoteRuntime,
): Effect.Effect<readonly ListedCredential[] | undefined, unknown> =>
  listAgentCredentials(runtime.connection);

const credentialInactive = (
  runtime: McpRemoteRuntime,
  command: RemoteRequest,
  remote: ResolvedRemote,
  state: Exclude<CredentialState, { readonly state: 'active' }>,
): number =>
  failure(runtime, {
    result: { kind: 'command-failed', code: 'MCP_REMOTE_CREDENTIAL_INACTIVE', credential: state },
    message: `${command.name} has no active credential in ${remote.credentialFile.path} (${state.state}), so no token was written. To issue a new one, run ${addAgainText(command)}.`,
    exitCode: integrationExitCodes.rejection,
  });

const runRotate = (
  command: Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-rotate' }>,
  runtime: McpRemoteRuntime,
): Effect.Effect<number, unknown> => {
  if (command.secretOutput.kind === 'unavailable') {
    return Effect.succeed(tokenOutputUnavailable(runtime));
  }
  return Effect.gen(function* () {
    const resolution = yield* resolve(command, runtime, false, 'The remote token is unchanged.');
    if (resolution.kind === 'refused') return resolution.exitCode;
    const { remote } = resolution;
    return yield* withCredentialStore(
      {
        name: command.name,
        credentialFile: remote.credentialFile,
        unchanged: 'The remote token is unchanged.',
      },
      runtime,
      () => runtime.remoteStore(remote),
      (store) =>
        Effect.gen(function* () {
          const credentials = yield* listCredentials(runtime);
          if (credentials === undefined) {
            return failure(runtime, {
              result: { kind: 'command-failed', code: 'MALFORMED_RESPONSE' },
              message:
                'The daemon answered the credential list in a form Stendar cannot read. The remote token is unchanged.',
              exitCode: integrationExitCodes.protocolError,
            });
          }
          const now = runtime.now();
          const current = yield* localWork('Reading the remote credential file', () =>
            store.currentCredential(),
          );
          const state = credentialState(current, credentials, now);
          if (state.state !== 'active') return credentialInactive(runtime, command, remote, state);
          const expiresAt = tokenExpiry(
            now,
            command.lifetimeMilliseconds,
            state.credential.expiresAt,
          );
          const written = yield* localWork('Writing the remote token file', () =>
            writeToken(runtime, store, expiresAt),
          );
          if (written.kind === 'unwritable') {
            return fileUnwritable(
              runtime,
              remote.tokenFile.path,
              written.reason,
              'The old token still works.',
            );
          }
          output(runtime, {
            kind: 'mcp-remote-rotated',
            name: command.name,
            credentialId: state.credential.id,
            tokenFile: remote.tokenFile.path,
            expiresAt,
            tokenDirectorySync: written.directorySync,
          });
          return showToken(
            runtime,
            command,
            written,
            renewalText(
              expiresAt,
              state.credential.expiresAt,
              rotateText(command),
              `${addAgainText(command)},`,
            ),
            [],
          );
        }),
    );
  });
};

const serviceFiles = (remote: ResolvedRemote, home: string | undefined): readonly string[] => {
  const hosts: readonly (RemoteServiceHost | undefined)[] =
    remote.holder.kind === 'agent-account'
      ? [serviceHostOf('systemd', remote, home)]
      : [serviceHostOf('systemd', remote, home), serviceHostOf('launchd', remote, home)];
  return hosts
    .filter((host): host is RemoteServiceHost => host !== undefined)
    .map((host) => remoteServicePath(host, remote.name));
};

const serviceNotice = (
  runtime: McpRemoteRuntime,
  remote: ResolvedRemote,
  home: string | undefined,
): void => {
  const exists = runtime.serviceFileExists ?? existsSync;
  for (const file of serviceFiles(remote, home).filter((candidate) => exists(candidate))) {
    runtime.stderr.write(
      `${file} still starts stendar-mcp-http for ${remote.name}. The server now refuses every request. Stop it and delete the file when you no longer need it.\n`,
    );
  }
};

const runRevoke = (
  command: Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-revoke' }>,
  runtime: McpRemoteRuntime,
  home: string | undefined,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const resolution = yield* resolve(command, runtime, false, 'Nothing was revoked.');
    if (resolution.kind === 'refused') return resolution.exitCode;
    const { remote } = resolution;
    const code = yield* withCredentialStore(
      {
        name: command.name,
        credentialFile: remote.credentialFile,
        unchanged: 'Nothing was revoked.',
      },
      runtime,
      () => runtime.remoteStore(remote),
      (store) =>
        Effect.gen(function* () {
          const token = yield* localWork('Removing the remote token file', () =>
            store.removeFile('token'),
          );
          if (token.kind === 'failed') {
            return failure(runtime, {
              result: {
                kind: 'command-failed',
                code: 'MCP_REMOTE_TOKEN_UNREMOVABLE',
                reason: token.code,
              },
              message: `${remote.tokenFile.path} could not be removed (${token.code}), so the token may still work. Nothing was revoked. Remove the file yourself, then run this again.`,
              exitCode: integrationExitCodes.protocolError,
            });
          }
          if (token.kind === 'removed' && token.directorySync.kind === 'failed') {
            runtime.stderr.write(
              `${remote.tokenFile.path} was removed, but its directory could not be synced to disk (${token.directorySync.code}). If the system restarts before the disk catches up, the file may come back. Remove it again if it does.\n`,
            );
          }
          const tokenLead =
            token.kind === 'removed'
              ? `Removed the remote token for ${command.name}`
              : `There was no remote token for ${command.name}`;
          const tokenRefused =
            token.kind === 'removed'
              ? `${tokenLead}, so the HTTP server refuses it now`
              : `${tokenLead}, so the HTTP server refuses any token for it`;
          const file = yield* localWork('Reading the remote credential file', () =>
            store.currentCredential(),
          );
          if (file.kind !== 'held') {
            output(runtime, {
              kind: 'mcp-remote-revoked',
              name: command.name,
              token: token.kind,
              ...(token.kind === 'removed' ? { tokenDirectorySync: token.directorySync } : {}),
              credential:
                file.kind === 'absent'
                  ? { kind: 'absent' }
                  : { kind: 'unreadable', reason: file.reason },
            });
            runtime.stderr.write(
              file.kind === 'absent'
                ? `${tokenLead}, and ${remote.credentialFile.path} does not exist, so no credential was revoked.\n`
                : `${tokenLead}. Stendar could not read a credential from ${remote.credentialFile.path} (${file.reason}), so it revoked none. Find it with: stendar credential list, and revoke it with: stendar credential revoke <credential id>\n`,
            );
            return file.kind === 'absent'
              ? integrationExitCodes.success
              : integrationExitCodes.protocolError;
          }
          const binding =
            remote.holder.kind === 'agent-account'
              ? yield* credentialBoundTo(runtime.connection, file.credentialId, {
                  uid: remote.holder.account.uid,
                  name: remote.holder.request.name,
                })
              : 'bound';
          if (remote.holder.kind === 'agent-account' && binding !== 'bound') {
            output(runtime, {
              kind: 'mcp-remote-revoked',
              name: command.name,
              token: token.kind,
              ...(token.kind === 'removed' ? { tokenDirectorySync: token.directorySync } : {}),
              credential: { kind: 'not-bound', credentialId: file.credentialId, binding },
            });
            runtime.stderr.write(
              `${tokenLead}. ${notBoundNotice(remote.credentialFile.path, file.credentialId, remote.holder.request.name, binding)}\n`,
            );
            return integrationExitCodes.protocolError;
          }
          const revocation = yield* revoke(runtime.connection, file.credentialId);
          const credentialRemoved =
            revocation.kind === 'revoked' || revocation.kind === 'not-found'
              ? yield* localWork('Removing the remote credential file', () =>
                  store.removeFile('credential'),
                )
              : undefined;
          output(runtime, {
            kind: 'mcp-remote-revoked',
            name: command.name,
            token: token.kind,
            ...(token.kind === 'removed' ? { tokenDirectorySync: token.directorySync } : {}),
            credential: { kind: revocation.kind, credentialId: file.credentialId },
            ...(credentialRemoved === undefined ? {} : { credentialFile: credentialRemoved.kind }),
          });
          switch (revocation.kind) {
            case 'revoked':
            case 'not-found':
              runtime.stderr.write(
                `${tokenLead}${token.kind === 'removed' ? ' and revoked' : ', and Stendar revoked'} its credential ${file.credentialId}.\n`,
              );
              if (credentialRemoved?.kind === 'failed') {
                runtime.stderr.write(
                  `${remote.credentialFile.path} could not be removed (${credentialRemoved.code}). It holds a revoked credential, so remove it yourself.\n`,
                );
                return integrationExitCodes.protocolError;
              }
              return integrationExitCodes.success;
            case 'revoke-failed':
              runtime.stderr.write(
                `${tokenRefused}, but its credential ${file.credentialId} could not be revoked. Revoke it with: stendar credential revoke ${posixWord(file.credentialId)}\n`,
              );
              return integrationExitCodes.protocolError;
            case 'revoke-unknown':
              runtime.stderr.write(
                `${tokenRefused}. Its credential ${file.credentialId} may not be revoked yet. ${revokeMayStillComplete(revocation, file.credentialId)}\n`,
              );
              return integrationExitCodes.outcomeUnknown;
          }
        }),
    );
    serviceNotice(runtime, remote, home);
    return code;
  });

const tokenView = (read: RemoteTokenRead, now: number) =>
  read.kind === 'invalid'
    ? { state: 'unreadable', reason: read.reason }
    : {
        state: Date.parse(read.record.expiresAt) > now ? 'active' : 'expired',
        createdAt: read.record.createdAt,
        expiresAt: read.record.expiresAt,
      };

const credentialView = (state: CredentialState, agents: ListedAgents | undefined) =>
  state.state === 'active'
    ? {
        state: 'active',
        credentialId: state.credential.id,
        expiresAt: state.credential.expiresAt,
        scopes: state.credential.scopes,
        cardApprovals: cardApprovalsViewOf(state.credential, agents) ?? { state: 'not_checked' },
      }
    : state;

const runList = (
  command: Extract<McpRemoteCommand, { readonly kind: 'mcp-remote-list' }>,
  runtime: McpRemoteRuntime,
): Effect.Effect<number, unknown> =>
  Effect.gen(function* () {
    const resolved = yield* localWork('Looking up the remote holder account', () =>
      resolveHolder(command.holder, runtime, false, 'Nothing was listed.'),
    );
    if (resolved.kind === 'refused') return resolved.exitCode;
    const { holder } = resolved;
    const credentials = yield* listCredentials(runtime);
    if (credentials === undefined) {
      return failure(runtime, {
        result: { kind: 'command-failed', code: 'MALFORMED_RESPONSE' },
        message: 'The daemon answered the credential list in a form Stendar cannot read.',
        exitCode: integrationExitCodes.protocolError,
      });
    }
    const agents = yield* readAgentCardApprovals(runtime.connection);
    const now = runtime.now();
    const names = yield* Effect.tryPromise({
      try: () => remoteNames(agentCredentialDirectory(holder.configDirectory)),
      catch: (cause) => cause,
    });
    const remotes = [];
    for (const name of names) {
      const remote = resolvedRemote(name, holder);
      const token = yield* Effect.tryPromise({
        try: () =>
          readAgentRemoteToken({
            configDirectory: holder.configDirectory,
            name,
            ...(holder.kind === 'agent-account' ? { ownerUid: holder.account.uid } : {}),
          }),
        catch: (cause) => cause,
      });
      remotes.push({
        name,
        tokenFile: remote.tokenFile.path,
        token: tokenView(token, now),
        credential: credentialView(
          credentialState(credentialFileState(remote.credentialFile), credentials, now),
          agents,
        ),
      });
    }
    output(runtime, { kind: 'mcp-remotes', remotes });
    return integrationExitCodes.success;
  });

export const runMcpRemoteCommand = (
  command: McpRemoteCommand,
  runtime: McpRemoteRuntime,
  home: string | undefined,
): Effect.Effect<number, unknown> => {
  switch (command.kind) {
    case 'mcp-remote-add':
      return runAdd(command, runtime, home);
    case 'mcp-remote-rotate':
      return runRotate(command, runtime);
    case 'mcp-remote-revoke':
      return runRevoke(command, runtime, home);
    case 'mcp-remote-list':
      return runList(command, runtime);
  }
};
