import {
  posixWords,
  powerShellWords as splitPowerShellWords,
  type SplitCommand,
} from '@stendar/control/contracts/shell-words';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { agentCredentialFile, parseAgentCredentialName } from '@stendar/control/lifecycle';
import { nodeStateFileSystem, type StateFileSystem } from '@stendar/control/resources/state-file';
import { Effect } from 'effect';
import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { record, text } from '../src/integration/curated-support.js';
import { adviceWords } from './advised-commands.js';
import {
  createdRequestTold,
  credentialReceiptSteps,
  expectOutcomeUnknown,
  lostAnswerStatement,
  lostAnswers,
  outcomeUnknownAt,
  postHandlerAnswers,
  refusedBeforeHandler,
  timedOutAnswer,
  told,
  type NextStep,
} from './outcome-unknown.js';
import { defaultHostFacts, type HostFacts } from '../src/integration/host-platform.js';
import {
  capture,
  cardEntry,
  createCalls,
  credentialId,
  daemonAgentCredentials,
  fakeDaemon,
  newId,
  pastOutputBound,
  secretFor,
  type FakeDaemon,
} from './mcp-fake-daemon.js';
import {
  agentClientDefaultScopes,
  agentClientScopes,
} from '../src/integration/agent-credential-issuance.js';
import {
  registerMcpCommands,
  runMcpSetupCommand,
  type McpSetupCommand,
  type McpSetupHost,
} from '../src/integration/mcp-setup.js';
import type { McpClient } from '../src/integration/mcp-client-config.js';
import { localCredentialStore } from '../src/integration/credential-store.js';
import { codexGetJson, fakeClients, type FakeClients } from './mcp-fake-clients.js';
import { failedAfterChange } from '../src/integration/outcome-unknown.js';
import type { AgentAccounts } from '../src/integration/agent-account.js';
import { matching } from '../../../tests/matchers.js';
import { exitedProcess, neverAssignedPid } from '../../../tests/processes.js';

const ownerDecisionScopeNames = [
  'actions:clear-restart-hold',
  'approvals:set-agent-card-approvals',
  'approvals:set-card-cap',
  'approvals:set-settings',
  'emergency:enable-self-stop',
  'emergency:request-resume',
];

const oldId = credentialId('2');
const laterId = credentialId('3');
const newSecret = secretFor(newId);
const oldSecret = secretFor(oldId);
const now = Date.parse('2026-11-15T12:00:00.000Z');
const dayMilliseconds = 86_400_000;
const launcher = '/home/ada/.local/bin/stendar-mcp-stdio';
const wsl: McpSetupHost = { kind: 'wsl', distribution: 'Ubuntu-24.04', linuxUser: 'ada' };
const linux: McpSetupHost = { kind: 'linux' };

const failingDirectorySyncAfterRename = (): StateFileSystem => {
  let renamed = false;
  return {
    ...nodeStateFileSystem,
    renameSync: (from, to) => {
      nodeStateFileSystem.renameSync(from, to);
      renamed = true;
    },
    fsyncSync: (fd) => {
      if (renamed) throw Object.assign(new Error('i/o error'), { code: 'EIO' });
      nodeStateFileSystem.fsyncSync(fd);
    },
  };
};

let configDirectory: string;

beforeEach(async () => {
  configDirectory = await mkdtemp(join(tmpdir(), 'stendar-mcp-setup-'));
});

afterEach(async () => {
  await rm(configDirectory, { recursive: true, force: true });
});

const commandFor = (
  client: McpClient,
  overrides: Partial<Omit<McpSetupCommand, 'kind' | 'client'>> = {},
): McpSetupCommand => {
  const name = overrides.name ?? parseAgentCredentialName(client);
  if (name === undefined) throw new Error('fixture credential name is invalid');
  return {
    kind: 'mcp-setup',
    client,
    name,
    scopes: agentClientDefaultScopes,
    scopesRequested: false,
    ownerDecisions: false,
    attendance: { kind: 'given', attendance: 'watched' },
    lifetimeMilliseconds: 90 * dayMilliseconds,
    credentialFile: agentCredentialFile({ configDirectory, name }),
    launcher,
    host: linux,
    target: { kind: 'own-account' },
    printOnly: false,
    ...overrides,
  };
};

const claudeDesktopFolderSteps = [
  'the folder alone does not prove which file it reads',
  "the folder after --user-data-dir in the running app's command line, if it has one",
  'Get-CimInstance Win32_Process -Filter "Name = \'Claude.exe\'"',
  '%LOCALAPPDATA%\\Claude-Data\\claude_<id>',
  '%APPDATA%\\Claude',
  '%LOCALAPPDATA%\\Packages\\Claude_<id>\\LocalCache\\Roaming\\Claude',
  'a file whose name starts with .user-data-left, such as .user-data-left or .user-data-left.<package family name>',
  'The file is confirmed when exactly one candidate claude_desktop_config.json names, under mcpServers, a server that the list shows.',
  'If the list shows no server, or no candidate or more than one names one, the file is not confirmed: add the entry to no candidate on a guess.',
  'When the file is not confirmed and stendar is already in the list, or a candidate already names stendar under mcpServers, change no file, because an entry that was already there proves nothing about a file you edit.',
  'Save a copy of its claude_desktop_config.json, or note that it has none',
  'The file is confirmed only if stendar shows now and did not before.',
  'put the saved copy back, or delete the file if it had none, before you try the next',
  'system tray',
  'Connectors',
];

const unprovenFolderClaims = [
  'Claude Desktop reads that folder',
  'logs',
  'Settings > Developer lists stendar',
  'take the entry out of that file',
];

const expectClaudeDesktopFolderSteps = (stderr: string) => {
  for (const step of claudeDesktopFolderSteps) {
    expect(stderr).toContain(step);
  }
  for (const claim of unprovenFolderClaims) {
    expect(stderr).not.toContain(claim);
  }
};

const setUp = async (
  command: McpSetupCommand,
  daemon: FakeDaemon = fakeDaemon(),
  fileSystem: StateFileSystem = nodeStateFileSystem,
  accounts?: AgentAccounts,
  clients: FakeClients = fakeClients(configDirectory),
) => {
  const stdout = capture();
  const stderr = capture();
  const exitCode = await Effect.runPromise(
    runMcpSetupCommand(command, {
      stdout: stdout.stream,
      stderr: stderr.stream,
      connection: daemon.connection,
      now: () => now,
      credentialStore: (setup) => localCredentialStore(setup.credentialFile, fileSystem),
      clientConfig: clients.host,
      ...(accounts === undefined ? {} : { accounts }),
    }),
  );
  const lines = stdout
    .value()
    .split('\n')
    .filter((line) => line.length > 0);
  const result: unknown = lines.length === 1 ? JSON.parse(lines[0] ?? '') : undefined;
  return { exitCode, result, stdout: stdout.value(), stderr: stderr.value(), daemon, clients };
};

const revokeInputs = (daemon: FakeDaemon): readonly unknown[] =>
  daemon.invoked
    .filter((call) => call.operationId === 'identity.credential.revoke')
    .map((call) => call.input);

interface PrintedEntry {
  readonly form: string;
  readonly format: string;
  readonly target: string;
  readonly text: string;
}

const printedEntry = (value: unknown): PrintedEntry => {
  const source = record(value);
  const form = text(source?.form);
  const format = text(source?.format);
  const target = text(source?.target);
  const entryText = text(source?.text);
  if (
    form === undefined ||
    format === undefined ||
    target === undefined ||
    entryText === undefined
  ) {
    throw new Error('expected a printed entry with form, format, target, and text');
  }
  return { form, format, target, text: entryText };
};

const entriesOf = (result: unknown): readonly PrintedEntry[] => {
  const entries = record(result)?.entries;
  if (!Array.isArray(entries)) throw new Error('expected printed entries');
  return entries.map(printedEntry);
};

const entry = (result: unknown, form: string, format: string): PrintedEntry => {
  const found = entriesOf(result).filter(
    (candidate) => candidate.form === form && candidate.format === format,
  );
  const [only] = found;
  if (found.length !== 1 || only === undefined) {
    throw new Error(`expected one ${form} ${format} entry`);
  }
  return only;
};

const splitWords = (split: SplitCommand): readonly string[] => {
  expect(split.kind).toBe('words');
  return split.kind === 'words' ? split.words : [];
};

const shellWords = (line: string): readonly string[] => splitWords(posixWords(line));

const powerShellWords = (line: string): readonly string[] => splitWords(splitPowerShellWords(line));

const serverOfJson = (json: string) => {
  const servers = record(record(JSON.parse(json))?.mcpServers);
  if (servers === undefined) throw new Error('expected an mcpServers object');
  return servers;
};

const windowsArguments = (name: string) => [
  '-d',
  'Ubuntu-24.04',
  '-u',
  'ada',
  '--cd',
  '~',
  '--exec',
  launcher,
  '--credential',
  name,
];

describe('stendar mcp setup client entries', () => {
  it('prints a claude mcp add command at user scope that starts the linked server with the credential name on Linux', async () => {
    const { exitCode, result } = await setUp(commandFor('claude-code'));

    expect(exitCode).toBe(0);
    expect(entriesOf(result).map(({ form, format }) => [form, format])).toEqual([
      ['linux', 'command'],
    ]);
    expect(shellWords(entry(result, 'linux', 'command').text)).toEqual([
      'claude',
      'mcp',
      'add',
      '--scope',
      'user',
      'stendar',
      '--',
      launcher,
      '--credential',
      'claude-code',
    ]);
  });

  it('prints both the Windows wsl.exe form and the Linux form of claude mcp add under WSL', async () => {
    const { result } = await setUp(commandFor('claude-code', { host: wsl }));

    expect(powerShellWords(entry(result, 'windows', 'command').text)).toEqual([
      'claude',
      'mcp',
      'add',
      '--scope',
      'user',
      'stendar',
      '--',
      'wsl.exe',
      ...windowsArguments('claude-code'),
    ]);
    expect(shellWords(entry(result, 'linux', 'command').text)).toEqual([
      'claude',
      'mcp',
      'add',
      '--scope',
      'user',
      'stendar',
      '--',
      launcher,
      '--credential',
      'claude-code',
    ]);
  });

  it('prints a codex mcp add command and the matching mcp_servers.stendar TOML table on Linux', async () => {
    const { result } = await setUp(commandFor('codex'));

    expect(shellWords(entry(result, 'linux', 'command').text)).toEqual([
      'codex',
      'mcp',
      'add',
      'stendar',
      '--',
      launcher,
      '--credential',
      'codex',
    ]);
    expect(parseToml(entry(result, 'linux', 'toml').text)).toEqual({
      mcp_servers: { stendar: { command: launcher, args: ['--credential', 'codex'] } },
    });
  });

  it('prints the Windows and Linux forms of the codex command and TOML table under WSL', async () => {
    const { result } = await setUp(commandFor('codex', { host: wsl }));

    expect(parseToml(entry(result, 'windows', 'toml').text)).toEqual({
      mcp_servers: { stendar: { command: 'wsl.exe', args: windowsArguments('codex') } },
    });
    expect(powerShellWords(entry(result, 'windows', 'command').text)).toEqual([
      'codex',
      'mcp',
      'add',
      'stendar',
      '--',
      'wsl.exe',
      ...windowsArguments('codex'),
    ]);
    expect(parseToml(entry(result, 'linux', 'toml').text)).toEqual({
      mcp_servers: { stendar: { command: launcher, args: ['--credential', 'codex'] } },
    });
  });

  it('prints the mcpServers entry that Claude Desktop reads, in the Linux form on Linux and only the Windows form under WSL', async () => {
    const native = await setUp(commandFor('claude-desktop'));
    expect(serverOfJson(entry(native.result, 'linux', 'json').text)).toEqual({
      stendar: { command: launcher, args: ['--credential', 'claude-desktop'] },
    });

    const windows = await setUp(commandFor('claude-desktop', { host: wsl }));
    expect(entriesOf(windows.result).map(({ form, format }) => [form, format])).toEqual([
      ['windows', 'json'],
    ]);
    expect(serverOfJson(entry(windows.result, 'windows', 'json').text)).toEqual({
      stendar: { command: 'wsl.exe', args: windowsArguments('claude-desktop') },
    });
  });

  it('names no fixed Windows folder for Claude Desktop and says how to find the file the running app reads', async () => {
    const { result, stderr } = await setUp(commandFor('claude-desktop', { host: wsl }));

    expect(entry(result, 'windows', 'json').target).toBe('claude_desktop_config.json');
    expect(stderr).toContain('Windows: add this entry to claude_desktop_config.json:');
    expect(stderr).not.toContain('%APPDATA%\\Claude\\claude_desktop_config.json:');
    expectClaudeDesktopFolderSteps(stderr);

    const native = await setUp(commandFor('claude-desktop'));
    expect(native.stderr).not.toContain('--user-data-dir');
  });

  it('prints the Cursor mcp.json entry and an install link that carries the same server entry', async () => {
    const { result } = await setUp(commandFor('cursor'));

    const server = { command: launcher, args: ['--credential', 'cursor'] };
    expect(serverOfJson(entry(result, 'linux', 'json').text)).toEqual({ stendar: server });
    const link = new URL(entry(result, 'linux', 'link').text);
    expect(`${link.protocol}//${link.host}${link.pathname}`).toBe(
      'cursor://anysphere.cursor-deeplink/mcp/install',
    );
    expect(link.searchParams.get('name')).toBe('stendar');
    expect(
      JSON.parse(Buffer.from(link.searchParams.get('config') ?? '', 'base64').toString('utf8')),
    ).toEqual(server);
  });

  it('prints only the Windows form of the Cursor entry and install link under WSL', async () => {
    const { result } = await setUp(commandFor('cursor', { host: wsl }));

    const server = { command: 'wsl.exe', args: windowsArguments('cursor') };
    expect(entriesOf(result).map(({ form, format }) => [form, format])).toEqual([
      ['windows', 'json'],
      ['windows', 'link'],
    ]);
    expect(serverOfJson(entry(result, 'windows', 'json').text)).toEqual({ stendar: server });
    const link = new URL(entry(result, 'windows', 'link').text);
    expect(
      JSON.parse(Buffer.from(link.searchParams.get('config') ?? '', 'base64').toString('utf8')),
    ).toEqual(server);
  });

  it('quotes a launcher path with a space so the printed command keeps it as one argument', async () => {
    const spaced = '/home/ada lovelace/.local/bin/stendar-mcp-stdio';
    const { result } = await setUp(commandFor('claude-code', { launcher: spaced }));

    expect(shellWords(entry(result, 'linux', 'command').text)).toContain(spaced);
  });

  it.each([
    ['a dollar sign', '/home/ada/$cash/.local/bin/stendar-mcp-stdio'],
    ['a backtick and a double quote', '/home/ada/`tick"quote/.local/bin/stendar-mcp-stdio'],
    ['a single quote and a curly quote', "/home/ada's \u2019work/.local/bin/stendar-mcp-stdio"],
  ])(
    'renders the Windows command so PowerShell passes a launcher path with %s literally',
    async (_label, path) => {
      const { result } = await setUp(commandFor('codex', { host: wsl, launcher: path }));

      const words = powerShellWords(entry(result, 'windows', 'command').text);
      expect(words.slice(words.indexOf('--exec') + 1, words.indexOf('--exec') + 2)).toEqual([path]);
      expect(words).toContain('~');
    },
  );

  it('names PowerShell as the shell for the Windows command entries', async () => {
    const { result, stderr } = await setUp(commandFor('claude-code', { host: wsl }));

    const raw = record(result)?.entries;
    expect(
      (Array.isArray(raw) ? raw : [])
        .map((value) => record(value))
        .filter((value) => value?.form === 'windows')
        .map((value) => value?.target),
    ).toEqual(['powershell']);
    expect(stderr).toContain('Windows PowerShell: run this command');
  });

  it('names the credential file, its expiry, and the issued credential, and passes no environment variable in any entry', async () => {
    const { result, stderr } = await setUp(commandFor('cursor', { host: wsl }));
    const expiresAt = new Date(now + 90 * dayMilliseconds).toISOString();
    const file = agentCredentialFile({ configDirectory, name: commandFor('cursor').name }).path;

    expect(result).toMatchObject({
      kind: 'mcp-client-set-up',
      client: 'cursor',
      credentialId: newId,
      credentialFile: file,
      expiresAt,
    });
    expect(stderr).toContain(file);
    expect(stderr).toContain(expiresAt);
    for (const printed of entriesOf(result)) {
      expect(printed.text).not.toMatch(/\benv\b|WSLENV|STENDAR_/u);
    }
  });
});

describe('stendar mcp setup adds the stendar entry to the AI client', () => {
  const credentialPath = (name: string) =>
    join(configDirectory, 'agent-credentials', `${name}.credential`);
  const clientConfigOf = (result: unknown): unknown => record(result)?.clientConfig;

  it('adds the entry to Claude Code once the credential file exists, and names the client check instead of a manual step', async () => {
    let credentialAtAdd: boolean | undefined;
    const clients = fakeClients(configDirectory, {
      onRun: () => {
        credentialAtAdd = existsSync(credentialPath('claude-code'));
      },
    });

    const { exitCode, result, stderr } = await setUp(
      commandFor('claude-code'),
      fakeDaemon(),
      nodeStateFileSystem,
      undefined,
      clients,
    );

    expect(exitCode).toBe(0);
    expect(credentialAtAdd).toBe(true);
    expect(clientConfigOf(result)).toEqual({
      kind: 'written',
      change: 'added',
      via: { kind: 'client-command', program: join(clients.bin, 'claude') },
    });
    expect(stderr).toContain('Check it with: claude mcp list');
    expect(stderr).not.toContain('Add the stendar entry yourself');
  });

  it('refuses before it issues a credential when the client command is not on PATH, and names --print-only', async () => {
    const { exitCode, result, stderr, daemon } = await setUp(
      commandFor('codex'),
      fakeDaemon(),
      nodeStateFileSystem,
      undefined,
      fakeClients(configDirectory, { missing: ['codex'] }),
    );

    expect(exitCode).toBe(2);
    expect(result).toEqual({ kind: 'command-failed', code: 'MCP_CLIENT_NOT_FOUND' });
    expect(daemon.invoked).toEqual([]);
    expect(existsSync(credentialPath('codex'))).toBe(false);
    expect(stderr).toContain('No credential was issued.');
    expect(stderr).toContain('run stendar mcp setup codex --print-only to print the entry instead');
  });

  it('refuses a client file it cannot parse before it issues a credential, and leaves the file as it was', async () => {
    const clients = fakeClients(configDirectory);
    mkdirSync(join(clients.host.cursorConfig, '..'), { recursive: true });
    writeFileSync(clients.host.cursorConfig, '{"mcpServers": {"github": ');

    const { exitCode, result, stderr, daemon } = await setUp(
      commandFor('cursor'),
      fakeDaemon(),
      nodeStateFileSystem,
      undefined,
      clients,
    );

    expect(exitCode).toBe(2);
    expect(result).toEqual({ kind: 'command-failed', code: 'MCP_CLIENT_CONFIG_UNREADABLE' });
    expect(stderr).toContain(`${clients.host.cursorConfig} is not valid JSON`);
    expect(daemon.invoked).toEqual([]);
    expect(readFileSync(clients.host.cursorConfig, 'utf8')).toBe('{"mcpServers": {"github": ');
  });

  it("keeps the credential, prints the entry with the client's message, and exits 2 when the client does not add the entry", async () => {
    const clients = fakeClients(configDirectory, {
      answer: () => ({ kind: 'exited', code: 1, stdout: '', stderr: 'permission denied\n' }),
    });

    const { exitCode, result, stderr } = await setUp(
      commandFor('claude-code'),
      fakeDaemon(),
      nodeStateFileSystem,
      undefined,
      clients,
    );

    expect(exitCode).toBe(2);
    expect(readFileSync(credentialPath('claude-code'), 'utf8')).toBe(`${newSecret}\n`);
    expect(clientConfigOf(result)).toEqual({
      kind: 'not-written',
      reason: 'client-command-failed',
      message: matching.stringContaining('permission denied'),
    });
    expect(stderr).toContain('permission denied');
    expect(stderr).toContain(entry(result, 'linux', 'command').text);
  });

  it('changes no client file with --print-only, says why, and keeps --print-only in its setup advice', async () => {
    const clients = fakeClients(configDirectory);

    const { exitCode, result, stderr } = await setUp(
      commandFor('cursor', { printOnly: true }),
      fakeDaemon(),
      nodeStateFileSystem,
      undefined,
      clients,
    );

    expect(exitCode).toBe(0);
    expect(clientConfigOf(result)).toEqual({ kind: 'printed', reason: 'print-only' });
    expect(existsSync(clients.host.cursorConfig)).toBe(false);
    expect(stderr).toContain('--print-only was given, so Stendar changed no AI client file.');
    expect(stderr).toContain(entry(result, 'linux', 'json').text);
    expect(stderr).toContain('Run stendar mcp setup cursor --print-only again before then.');
  });

  it.each([
    ['Claude Desktop on Linux', 'claude-desktop', linux, 'config-path-unknown'],
    ['Cursor under WSL', 'cursor', wsl, 'windows-app'],
    ['Claude Desktop under WSL', 'claude-desktop', wsl, 'windows-app'],
  ] as const)('prints the entry for %s and reports why', async (_label, client, host, reason) => {
    const { result, stderr, clients } = await setUp(commandFor(client, { host }));

    expect(clientConfigOf(result)).toEqual({ kind: 'printed', reason });
    expect(stderr).toContain('Add the stendar entry yourself:');
    expect(clients.calls).toEqual([]);
    expect(existsSync(clients.host.cursorConfig)).toBe(false);
  });

  it('under WSL adds the Linux entry to Codex and prints the Windows command for Codex on Windows', async () => {
    const { result, stderr, clients } = await setUp(commandFor('codex', { host: wsl }));

    expect(clientConfigOf(result)).toMatchObject({ kind: 'written', change: 'added' });
    expect(clients.codexEntry()).toEqual(codexGetJson(launcher, ['--credential', 'codex']));
    expect(stderr).toContain(entry(result, 'windows', 'command').text);
    expect(stderr).not.toContain(entry(result, 'linux', 'command').text);
  });

  it('converges: a second setup for Cursor keeps the other entries and leaves the file as the first run wrote it', async () => {
    const clients = fakeClients(configDirectory);
    mkdirSync(join(clients.host.cursorConfig, '..'), { recursive: true });
    writeFileSync(
      clients.host.cursorConfig,
      JSON.stringify({ mcpServers: { github: { command: '/usr/bin/gh-mcp' } } }),
    );

    const first = await setUp(
      commandFor('cursor'),
      fakeDaemon(),
      nodeStateFileSystem,
      undefined,
      clients,
    );
    const written = readFileSync(clients.host.cursorConfig, 'utf8');
    const second = await setUp(
      commandFor('cursor'),
      fakeDaemon({ issued: [laterId] }),
      nodeStateFileSystem,
      undefined,
      clients,
    );

    expect(clientConfigOf(first.result)).toMatchObject({ kind: 'written', change: 'added' });
    expect(clientConfigOf(second.result)).toMatchObject({ kind: 'written', change: 'unchanged' });
    expect(readFileSync(clients.host.cursorConfig, 'utf8')).toBe(written);
    expect(JSON.parse(written)).toEqual({
      mcpServers: {
        github: { command: '/usr/bin/gh-mcp' },
        stendar: { command: launcher, args: ['--credential', 'cursor'] },
      },
    });
  });
});

describe('stendar mcp setup credential file', () => {
  const credentialPath = (name: string) =>
    join(configDirectory, 'agent-credentials', `${name}.credential`);

  const listing = (name: string, options: Parameters<typeof fakeDaemon>[0] = {}) =>
    fakeDaemon({ ...daemonAgentCredentials([{ id: oldId, name }]), ...options });

  it('issues an agent credential with the default scopes and 90-day lifetime named after the client', async () => {
    const { daemon } = await setUp(commandFor('claude-code'));

    expect(createCalls(daemon)[0]).toEqual({
      operationId: 'authority.control-change.create',
      input: matching.objectContaining({
        proposal: {
          kind: 'issue_credential',
          principalKind: 'agent',
          displayName: 'claude-code',
          scopes: [...agentClientDefaultScopes],
          expiresAt: new Date(now + 90 * dayMilliseconds).toISOString(),
        },
      }),
    });
  });

  it('issues the owner-decision scopes when setup asks for them, and says they act only through an unrestricted association whose offer lists each decision', async () => {
    const scopes = [...agentClientDefaultScopes, ...ownerDecisionScopeNames].sort();
    const { daemon, stderr } = await setUp(
      commandFor('claude-code', { scopes, ownerDecisions: true }),
    );

    expect(createCalls(daemon)[0]).toMatchObject({
      input: { proposal: { kind: 'issue_credential', scopes } },
    });
    expect(stderr).toContain(
      `Its credential holds these owner-decision scopes: ${ownerDecisionScopeNames.join(', ')}. They let it make your decision only once you offer it an unrestricted association, and that offer lists each decision before you type yes. It makes them with stendar invoke, not through its MCP tools.`,
    );
    expect((await setUp(commandFor('codex'))).stderr).not.toContain('owner-decision scopes');
  });

  it('writes no credential file and names the active credential when the runtime reports that one with the same terms refuses a second', async () => {
    const activeCredential = credentialId('4');
    const { exitCode, result, stderr } = await setUp(
      commandFor('claude-code'),
      fakeDaemon({
        sameTerms: { active: [activeCredential], pending: [], refusesWhileActive: true },
      }),
    );

    expect(exitCode).toBe(2);
    expect(result).toEqual(
      matching.objectContaining({
        kind: 'same-terms-grant-active',
        sameTermsActive: [activeCredential],
      }),
    );
    expect(stderr).toContain(
      `Stendar created no request. An active credential already has these terms: "${activeCredential}". Stendar accepts no second one while it stays active. No file was written.`,
    );
    expect(existsSync(credentialPath('claude-code'))).toBe(false);
  });

  it('writes the secret to an owner-only file in an owner-only directory and prints it nowhere', async () => {
    const { exitCode, stdout, stderr } = await setUp(commandFor('claude-code'));

    expect(exitCode).toBe(0);
    expect(readFileSync(credentialPath('claude-code'), 'utf8')).toBe(`${newSecret}\n`);
    expect(statSync(credentialPath('claude-code')).mode & 0o777).toBe(0o600);
    expect(statSync(join(configDirectory, 'agent-credentials')).mode & 0o777).toBe(0o700);
    expect(stdout).not.toContain(newSecret);
    expect(stderr).not.toContain(newSecret);
  });

  it('tightens an existing agent-credentials directory to owner-only before writing', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o755 });
    chmodSync(join(configDirectory, 'agent-credentials'), 0o755);

    await setUp(commandFor('claude-code'));

    expect(statSync(join(configDirectory, 'agent-credentials')).mode & 0o777).toBe(0o700);
  });

  it('replaces the file and then revokes the credential that the file held before', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });

    const { exitCode, result, daemon } = await setUp(commandFor('codex'), listing('codex'));

    expect(exitCode).toBe(0);
    expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
    expect(revokeInputs(daemon)).toEqual([{ credentialId: oldId }]);
    expect(result).toMatchObject({ previousCredential: { kind: 'revoked', credentialId: oldId } });
  });

  it('revokes nothing when no file existed for the name', async () => {
    const { result, daemon } = await setUp(commandFor('codex'));

    expect(daemon.invoked.map(({ operationId }) => operationId)).not.toContain(
      'identity.credential.revoke',
    );
    expect(result).toMatchObject({ previousCredential: { kind: 'none' } });
  });

  it('keeps the new file and names the revoke command when revoking the previous credential fails', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });
    const daemon = listing('codex', {
      revoke: (id) => (id === oldId ? { kind: 'rejected', reason: 'forbidden' } : undefined),
    });

    const { exitCode, result, stderr } = await setUp(commandFor('codex'), daemon);

    expect(exitCode).toBe(3);
    expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
    expect(result).toMatchObject({
      previousCredential: { kind: 'revoke-failed', credentialId: oldId },
    });
    expect(stderr).toContain(`stendar credential revoke ${oldId}`);
  });

  it.each(lostAnswers)(
    'keeps the new file, reports the previous revoke as one that may still complete, names how to check it, and exits 6 when the revoke answer is a $status $code',
    async (answer) => {
      mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
      writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });
      const daemon = listing('codex', {
        failAt: {
          operationId: 'identity.credential.revoke',
          failure: (operationId) => outcomeUnknownAt(answer, operationId, undefined, false),
        },
      });

      const { exitCode, result, stderr } = await setUp(commandFor('codex'), daemon);

      expect(exitCode).toBe(6);
      expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
      expect(result).toMatchObject({
        previousCredential: { kind: 'revoke-unknown', credentialId: oldId },
      });
      expect(stderr).toContain(
        `The credential that ${credentialPath('codex')} held before may not be revoked yet. ${lostAnswerStatement(answer, 'identity.credential.revoke')} If stendar credential list still lists ${oldId}, revoke it with: stendar credential revoke ${oldId}.`,
      );
      expect(stderr).not.toContain('could not be revoked');
    },
  );

  it('refuses a symbolic link in place of the agent-credentials directory before it issues a credential', async () => {
    const elsewhere = join(configDirectory, 'elsewhere');
    mkdirSync(elsewhere, { mode: 0o700 });
    symlinkSync(elsewhere, join(configDirectory, 'agent-credentials'));

    const { exitCode, result, daemon } = await setUp(commandFor('claude-code'));

    expect(exitCode).toBe(3);
    expect(existsSync(join(elsewhere, 'claude-code.credential'))).toBe(false);
    expect(result).toMatchObject({ kind: 'command-failed', code: 'CREDENTIAL_FILE_UNWRITABLE' });
    expect(daemon.invoked).toEqual([]);
  });

  const writingAtMost = (bytes: number, then: 'continue' | 'fail' | 'stall'): StateFileSystem => {
    let calls = 0;
    return {
      ...nodeStateFileSystem,
      writeSync: (fd, buffer, offset, length) => {
        calls += 1;
        if (calls > 1 && then === 'fail') {
          throw Object.assign(new Error('file too large'), { code: 'EFBIG' });
        }
        if (calls > 1 && then === 'stall') return 0;
        return nodeStateFileSystem.writeSync(fd, buffer, offset, Math.min(length, bytes));
      },
    };
  };

  it('keeps writing after a short write so the final file holds the whole credential', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });

    const { exitCode, daemon } = await setUp(
      commandFor('codex'),
      listing('codex'),
      writingAtMost(20, 'continue'),
    );

    expect(exitCode).toBe(0);
    expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
    expect(revokeInputs(daemon)).toEqual([{ credentialId: oldId }]);
  });

  it.each([
    ['fails', 'fail'],
    ['stops making progress', 'stall'],
  ] as const)(
    'keeps the old file and credential and revokes the new one when the write %s partway',
    async (_label, then) => {
      mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
      writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });

      const { exitCode, result, daemon } = await setUp(
        commandFor('codex'),
        fakeDaemon(),
        writingAtMost(20, then),
      );

      expect(exitCode).toBe(3);
      expect(result).toMatchObject({ kind: 'command-failed', code: 'CREDENTIAL_FILE_UNWRITABLE' });
      expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${oldSecret}\n`);
      const revoked = daemon.invoked
        .filter(({ operationId }) => operationId === 'identity.credential.revoke')
        .map(({ input }) => input);
      expect(revoked).toEqual([{ credentialId: newId }]);
      expect(
        readdirSync(join(configDirectory, 'agent-credentials')).filter((name) =>
          name.endsWith('.tmp'),
        ),
      ).toEqual([]);
    },
  );

  it.each(postHandlerAnswers)(
    'keeps the old file and says the revoke of the new credential may still complete when its answer is a $status $code after the write fails',
    async (answer) => {
      mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
      writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });
      const daemon = fakeDaemon({
        failAt: {
          operationId: 'identity.credential.revoke',
          failure: (operationId) => outcomeUnknownAt(answer, operationId, undefined, false),
        },
      });

      const { exitCode, result, stderr } = await setUp(
        commandFor('codex'),
        daemon,
        writingAtMost(20, 'fail'),
      );

      expect(exitCode).toBe(3);
      expect(result).toMatchObject({ kind: 'command-failed', code: 'CREDENTIAL_FILE_UNWRITABLE' });
      expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${oldSecret}\n`);
      expect(stderr).toContain(
        `The old file is unchanged. The daemon answered ${answer.code} after it may have started identity.credential.revoke, so the change may still complete. If stendar credential list still lists ${newId}, revoke it with: stendar credential revoke ${newId}.`,
      );
    },
  );

  it('keeps the replaced file, revokes the old credential, and converges on a retry when the directory sync fails after the rename', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });
    const directorySyncFails = failingDirectorySyncAfterRename();
    const daemon = listing('codex', { issued: [newId, laterId] });

    const first = await setUp(commandFor('codex'), daemon, directorySyncFails);

    expect(first.exitCode).toBe(3);
    expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
    expect(first.result).toMatchObject({
      kind: 'mcp-client-set-up',
      credentialId: newId,
      previousCredential: { kind: 'revoked', credentialId: oldId },
      directorySync: { kind: 'failed', code: 'EIO' },
    });
    expect(first.stderr).toContain(`run stendar mcp setup codex again`);
    expect(first.stderr).toContain(
      `If the system restarts before the disk catches up, revoke the new credential with: stendar credential revoke ${newId}, then run stendar mcp setup codex again.`,
    );

    const retry = await setUp(commandFor('codex'), daemon);

    expect(retry.exitCode).toBe(0);
    expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${secretFor(laterId)}\n`);
    expect(retry.result).toMatchObject({
      credentialId: laterId,
      previousCredential: { kind: 'revoked', credentialId: newId },
    });
    expect(
      daemon.invoked
        .filter(({ operationId }) => operationId === 'identity.credential.revoke')
        .map(({ input }) => input),
    ).toEqual([{ credentialId: oldId }, { credentialId: newId }]);
  });

  it('refuses a second setup for the same name while the first runs, so no superseded credential stays active', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });
    let releaseFirst: () => void = () => undefined;
    let firstEntered: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      firstEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const firstDaemon = listing('codex', {
      beforeCreate: async () => {
        firstEntered();
        await gate;
      },
    });
    const secondDaemon = fakeDaemon({ issued: [laterId] });

    const first = setUp(commandFor('codex'), firstDaemon);
    await entered;
    const second = await setUp(commandFor('codex'), secondDaemon);
    releaseFirst();
    const firstDone = await first;

    expect(second.exitCode).toBe(2);
    expect(second.result).toMatchObject({ kind: 'command-failed', code: 'MCP_SETUP_IN_PROGRESS' });
    expect(second.daemon.invoked).toEqual([]);
    expect(second.stderr).toContain(
      join(configDirectory, 'agent-credentials', '.codex.credential.lock'),
    );
    expect(firstDone.exitCode).toBe(0);
    expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
    expect(firstDone.result).toMatchObject({
      previousCredential: { kind: 'revoked', credentialId: oldId },
    });
    expect(readdirSync(join(configDirectory, 'agent-credentials')).sort()).toEqual([
      'codex.credential',
    ]);
  });

  it('reclaims a setup lock that names only a pid no process holds', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(
      join(configDirectory, 'agent-credentials', '.codex.credential.lock'),
      `${JSON.stringify({ pid: neverAssignedPid() })}\n`,
      { mode: 0o600 },
    );

    const { exitCode } = await setUp(commandFor('codex'));

    expect(exitCode).toBe(0);
    expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
  });

  it('reclaims a setup lock left by a process that has exited', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(
      join(configDirectory, 'agent-credentials', '.codex.credential.lock'),
      `${JSON.stringify(await exitedProcess())}\n`,
      { mode: 0o600 },
    );

    const { exitCode } = await setUp(commandFor('codex'));

    expect(exitCode).toBe(0);
    expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
  });

  it.each([
    ['empty', ''],
    ['not JSON', 'held'],
    ['without a pid', '{}\n'],
  ])(
    'issues nothing, names the setup lock and leaves no staged lock file when the lock file is %s',
    async (_case, contents) => {
      mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
      const lock = join(configDirectory, 'agent-credentials', '.codex.credential.lock');
      writeFileSync(lock, contents, { mode: 0o600 });

      const { exitCode, result, stderr, daemon } = await setUp(commandFor('codex'));

      expect(exitCode).toBe(3);
      expect(result).toMatchObject({ kind: 'command-failed', code: 'MCP_SETUP_LOCK_UNREADABLE' });
      expect(stderr).toContain(lock);
      expect(stderr).toContain('No credential was issued.');
      expect(daemon.invoked).toEqual([]);
      expect(readFileSync(lock, 'utf8')).toBe(contents);
      expect(readdirSync(join(configDirectory, 'agent-credentials'))).toEqual([
        '.codex.credential.lock',
      ]);
    },
  );

  it('issues nothing, names the setup lock and the entry at its path, and leaves no staged lock file when a directory is there', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    const lock = join(configDirectory, 'agent-credentials', '.codex.credential.lock');
    mkdirSync(lock);

    const { exitCode, result, stderr, daemon } = await setUp(commandFor('codex'));

    expect(exitCode).toBe(3);
    expect(result).toMatchObject({ kind: 'command-failed', code: 'MCP_SETUP_LOCK_UNREADABLE' });
    expect(stderr).toContain(`${lock} is a directory, not a regular file`);
    expect(stderr).toContain('No credential was issued.');
    expect(daemon.invoked).toEqual([]);
    expect(readdirSync(join(configDirectory, 'agent-credentials'))).toEqual([
      '.codex.credential.lock',
    ]);
  });

  it('replaces a symbolic link at the credential path with an owner-only file and leaves the link target unchanged', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    const target = join(configDirectory, 'target');
    writeFileSync(target, `${oldSecret}\n`, { mode: 0o600 });
    symlinkSync(target, credentialPath('claude-code'));

    const { exitCode, result, stderr, daemon } = await setUp(commandFor('claude-code'));

    expect(exitCode).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(`${oldSecret}\n`);
    expect(lstatSync(credentialPath('claude-code')).isFile()).toBe(true);
    expect(readFileSync(credentialPath('claude-code'), 'utf8')).toBe(`${newSecret}\n`);
    expect(daemon.invoked.map(({ operationId }) => operationId)).not.toContain(
      'identity.credential.revoke',
    );
    expect(result).toMatchObject({
      previousCredential: { kind: 'unreadable', reason: 'symbolic-link' },
    });
    expect(stderr).toContain('stendar credential list');
  });

  it.each([
    ['unrecognized', 'not a credential\n'],
    ['too-large', `${oldSecret}${'x'.repeat(1024)}\n`],
  ])(
    'reports a previous file it cannot read a credential from as %s and names the list command instead of revoking',
    async (reason, contents) => {
      mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
      writeFileSync(credentialPath('codex'), contents, { mode: 0o600 });

      const { exitCode, result, stderr, daemon } = await setUp(commandFor('codex'));

      expect(exitCode).toBe(0);
      expect(readFileSync(credentialPath('codex'), 'utf8')).toBe(`${newSecret}\n`);
      expect(daemon.invoked.map(({ operationId }) => operationId)).not.toContain(
        'identity.credential.revoke',
      );
      expect(result).toMatchObject({ previousCredential: { kind: 'unreadable', reason } });
      expect(stderr).toContain('stendar credential list');
      expect(stderr).not.toContain(oldSecret);
    },
  );

  it('names the credential it revoked under the name when it cannot read the previous file, and points to the list only for a credential not listed there', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('codex'), 'not a credential\n', { mode: 0o600 });

    const { exitCode, result, stderr, daemon } = await setUp(commandFor('codex'), listing('codex'));

    expect(exitCode).toBe(0);
    expect(revokeInputs(daemon)).toEqual([{ credentialId: oldId }]);
    expect(result).toMatchObject({
      previousCredential: { kind: 'unreadable', reason: 'unrecognized' },
      replacedCredentials: [{ kind: 'revoked', credentialId: oldId }],
    });
    expect(stderr).toContain(
      `Stendar could not read a credential from what ${credentialPath('codex')} held before (unrecognized). It revoked ${oldId}, which the daemon lists under the name codex. If ${credentialPath('codex')} held a credential that the daemon does not list under the name codex, find it with: stendar credential list, and revoke it with: stendar credential revoke <credential id>`,
    );
    expect(stderr).not.toContain('could not revoke');
  });

  it('reports a listed credential that the daemon no longer finds when it revokes it as not found, and still succeeds', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });
    const daemon = listing('codex', {
      revoke: (id) => (id === oldId ? { kind: 'rejected', reason: 'missing' } : undefined),
    });

    const { exitCode, result } = await setUp(commandFor('codex'), daemon);

    expect(exitCode).toBe(0);
    expect(result).toMatchObject({
      previousCredential: { kind: 'not-found', credentialId: oldId },
    });
  });

  it('neither revokes nor carries from a credential the file names that the daemon does not list, names it, and exits 3', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('codex'), `${oldSecret}\n`, { mode: 0o600 });

    const { exitCode, result, stderr, daemon } = await setUp(commandFor('codex'));

    expect(exitCode).toBe(3);
    expect(revokeInputs(daemon)).toEqual([]);
    expect(result).toMatchObject({
      previousCredential: { kind: 'not-bound', credentialId: oldId, binding: 'unlisted' },
    });
    expect(stderr).toContain(
      `${credentialPath('codex')} named the credential ${oldId}, which the daemon does not list, so Stendar neither revoked it nor carried its card setting over.`,
    );
  });

  it('rewrites a file that other users could read as owner-only and revokes the credential it held', async () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(credentialPath('cursor'), `${oldSecret}\n`, { mode: 0o644 });
    chmodSync(credentialPath('cursor'), 0o644);

    const { exitCode, daemon } = await setUp(commandFor('cursor'), listing('cursor'));

    expect(exitCode).toBe(0);
    expect(statSync(credentialPath('cursor')).mode & 0o777).toBe(0o600);
    expect(revokeInputs(daemon)).toEqual([{ credentialId: oldId }]);
  });

  it('writes no file and exits 2 when issuance waits for a route, naming the route command', async () => {
    const { exitCode, result, stderr } = await setUp(
      commandFor('claude-code'),
      fakeDaemon({ assignedHumanId: null }),
    );

    expect(exitCode).toBe(2);
    expect(existsSync(credentialPath('claude-code'))).toBe(false);
    expect(result).toMatchObject({ kind: 'mcp-setup-pending' });
    expect(stderr).toContain('stendar routes set global --primary self');
  });

  it('writes no file and exits 2 with the answer when the runtime refuses the acceptance', async () => {
    const stale = { kind: 'assignment_stale', reason: 'the request was routed again' };
    const { exitCode, result } = await setUp(
      commandFor('claude-code'),
      fakeDaemon({ accept: () => stale }),
    );

    expect(exitCode).toBe(2);
    expect(existsSync(credentialPath('claude-code'))).toBe(false);
    expect(result).toEqual(stale);
  });

  it('writes no file and reports a malformed response when the acceptance carries no kind', async () => {
    const { exitCode, daemon } = await setUp(
      commandFor('claude-code'),
      fakeDaemon({ accept: () => ({ outcome: 'accepted', credentialId: newId }) }),
    );

    expect(exitCode).toBe(3);
    expect(existsSync(credentialPath('claude-code'))).toBe(false);
    expect(daemon.invoked.map((call) => call.operationId)).not.toContain(
      'authority.issuance-secret.reveal',
    );
  });

  it('writes no file and reports a malformed response when a decided acceptance names no credential', async () => {
    const { exitCode, daemon } = await setUp(
      commandFor('claude-code'),
      fakeDaemon({ accept: () => ({ kind: 'decided', outcome: 'accepted', credentialId: null }) }),
    );

    expect(exitCode).toBe(3);
    expect(existsSync(credentialPath('claude-code'))).toBe(false);
    expect(daemon.invoked.map((call) => call.operationId)).not.toContain(
      'authority.issuance-secret.reveal',
    );
  });

  it('writes no file and names the revoke command when the secret cannot be revealed', async () => {
    const { exitCode, stderr } = await setUp(
      commandFor('claude-code'),
      fakeDaemon({ reveal: () => ({ kind: 'rejected', reason: 'already_revealed' }) }),
    );

    expect(exitCode).toBe(3);
    expect(existsSync(credentialPath('claude-code'))).toBe(false);
    expect(stderr).toContain(`stendar credential revoke ${newId}`);
  });
});

const hostWith = (overrides: Partial<HostFacts> = {}): HostFacts => ({
  ...defaultHostFacts,
  kernelRelease: () => '6.8.0-45-generic',
  linuxUser: () => 'ada',
  ...overrides,
});

describe('stendar mcp setup card approvals', () => {
  const cardSets = (daemon: FakeDaemon): readonly unknown[] =>
    daemon.invoked
      .filter((call) => call.operationId === 'authority.agent-card-approvals.set')
      .map((call) => call.input);

  it('turns card approvals on, with no agent cap and no end time, for a new credential that holds the card scope, and prints the setting', async () => {
    const setup = await setUp(commandFor('codex'));

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
        expectedVersion: 0,
      },
    ]);
    expect(setup.result).toMatchObject({
      cardApprovals: {
        state: 'on',
        approvals: { kind: 'on', cap: { kind: 'none' }, endsAt: null },
        version: 1,
      },
    });
    expect(setup.stderr).toContain(
      'Card approvals for codex: card approvals on, no agent cap, no end time.',
    );
  });

  it('warns what the holder can approve, naming the shared card cap that applies, before it prints the setting it chose', async () => {
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        cardCap: () => ({
          kind: 'cap',
          setting: { kind: 'set', cap: { kind: 'bounded', amount: '250' }, version: 1 },
        }),
      }),
    );
    const warning =
      "Warning: card approvals turn on for codex. Whoever holds its credential can then approve, on an approval card in the agent's app, any trade it proposes with a worst-case notional up to 250, with no end time, until you turn card approvals off.";

    expect(setup.stderr).toContain(warning);
    expect(setup.stderr.indexOf(warning)).toBeLessThan(
      setup.stderr.indexOf('Card approvals for codex: card approvals on'),
    );
  });

  const writeOldCredentialFile = () => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(configDirectory, 'agent-credentials', 'codex.credential'),
      `${oldSecret}\n`,
      {
        mode: 0o600,
      },
    );
  };

  const replacing = (agents: readonly unknown[]) => {
    writeOldCredentialFile();
    return fakeDaemon({
      ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
      previousCards: { agents },
    });
  };

  const listedCard = (approvals: unknown, state: string) => ({
    credentialId: oldId,
    displayName: 'codex',
    approvals,
    version: 3,
    state,
  });

  it('carries off over from the credential a re-run replaces, so the new credential stays off', async () => {
    const setup = await setUp(commandFor('codex'), replacing([listedCard({ kind: 'off' }, 'off')]));

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([]);
    expect(setup.result).toMatchObject({
      cardApprovals: { state: 'off', approvals: { kind: 'off' }, version: 0 },
    });
    expect(setup.stderr).toContain(
      `Card approvals stay off for codex, as they were for the credential this one replaces. To turn them on, run: stendar credential card-approvals ${newId} --on`,
    );
  });

  it('carries the agent cap, the same end time and the version it read over from the credential a re-run replaces', async () => {
    const endsAt = '2026-11-20T12:00:00.000Z';
    const setup = await setUp(
      commandFor('codex'),
      replacing([
        listedCard({ kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt }, 'on'),
      ]),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '100' },
          duration: { kind: 'until', endsAt },
        },
        expectedVersion: 0,
        carriedFrom: [{ credentialId: oldId, version: 3 }],
      },
    ]);
    expect(setup.stderr).toContain(
      `Card approvals for codex: card approvals on, agent cap 100 per card, until ${endsAt}, carried over from the credential this one replaces.`,
    );
  });

  it('keeps card approvals off and exits 3 when the daemon refuses the carried setting because the setting of the credential it replaces changed', async () => {
    writeOldCredentialFile();
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
        previousCards: {
          agents: [listedCard({ kind: 'on', cap: { kind: 'none' }, endsAt: null }, 'on')],
        },
        cardSet: () => ({ kind: 'replaced_changed' }),
      }),
    );

    expect(setup.exitCode).toBe(3);
    expect(setup.stderr).toContain(
      'Stendar did not turn card approvals on for codex, because the card setting of a credential this one replaces changed while this command ran.',
    );
  });

  it('leaves card approvals off and says why when a re-run finds no card setting for the credential it replaces', async () => {
    const setup = await setUp(commandFor('codex'), replacing([]));

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([]);
    expect(setup.stderr).toContain(
      `Card approvals stay off for codex, because Stendar found no card setting for the credential this one replaces, so it carried none over. To turn them on, run: stendar credential card-approvals ${newId} --on`,
    );
  });

  it('leaves card approvals off and exits 3 when the daemon does not answer about the card setting of the credential a re-run replaces', async () => {
    writeOldCredentialFile();
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
        agentCards: (input) => {
          const wanted = record(input)?.credentialIds;
          return Array.isArray(wanted) && wanted.includes(oldId) ? { kind: 'refused' } : undefined;
        },
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(3);
    expect(cardSets(setup.daemon)).toEqual([]);
    expect(setup.stderr).toContain(
      `Card approvals stay off for codex, because Stendar could not read from the daemon the card setting of the credential this one replaces, so it carried none over. To turn them on, run: stendar credential card-approvals ${newId} --on`,
    );
  });

  it('finds the credential it replaces from the daemon when the credential file is gone, keeps card approvals off as that credential had them, and revokes it', async () => {
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
        previousCards: { agents: [cardEntry(oldId, { kind: 'off' }, 'off')] },
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([]);
    expect(revokeInputs(setup.daemon)).toEqual([{ credentialId: oldId }]);
    expect(setup.result).toMatchObject({
      previousCredential: { kind: 'none' },
      replacedCredentials: [{ kind: 'revoked', credentialId: oldId }],
      cardApprovals: { state: 'off', approvals: { kind: 'off' }, version: 0 },
    });
    expect(setup.stderr).toContain(
      `Card approvals stay off for codex, as they were for the credential this one replaces. To turn them on, run: stendar credential card-approvals ${newId} --on`,
    );
  });

  it('exits 3 and names the revoke command when a credential the daemon lists under the name cannot be revoked', async () => {
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
        previousCards: { agents: [cardEntry(oldId, { kind: 'off' }, 'off')] },
        revoke: () => ({ kind: 'rejected', reason: 'forbidden' }),
      }),
    );

    expect(setup.exitCode).toBe(3);
    expect(setup.result).toMatchObject({
      replacedCredentials: [{ kind: 'revoke-failed', credentialId: oldId }],
    });
    expect(setup.stderr).toContain(
      `The credential ${oldId}, which the daemon lists for codex, could not be revoked. Revoke it with: stendar credential revoke ${oldId}`,
    );
  });

  it('neither revokes nor carries from a credential of the same name that the daemon binds to another OS account', async () => {
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([
          { id: oldId, name: 'codex', osAccount: { uid: 1001, name: 'stendar-agent' } },
        ]),
        previousCards: { agents: [cardEntry(oldId, { kind: 'off' }, 'off')] },
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(revokeInputs(setup.daemon)).toEqual([]);
    expect(cardSets(setup.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
        expectedVersion: 0,
      },
    ]);
  });

  it('carries the cap and end time of an expired credential it replaces, which the daemon still lists with its setting', async () => {
    const endsAt = '2026-11-17T12:00:00.000Z';
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([
          { id: oldId, name: 'codex', expiresAt: '2026-11-14T12:00:00.000Z' },
        ]),
        previousCards: {
          expired: [
            cardEntry(oldId, { kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt }, 'on'),
          ],
        },
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '100' },
          duration: { kind: 'until', endsAt },
        },
        expectedVersion: 0,
        carriedFrom: [{ credentialId: oldId, version: 3 }],
      },
    ]);
    expect(revokeInputs(setup.daemon)).toEqual([{ credentialId: oldId }]);
  });

  const carriedOn = (endsAt: string) => ({
    credentialId: newId,
    approvals: {
      kind: 'on',
      cap: { kind: 'bounded', amount: '100' },
      duration: { kind: 'until', endsAt },
    },
    expectedVersion: 0,
    carriedFrom: [{ credentialId: oldId, version: 3 }],
  });

  it('reads the card settings of only the credentials it replaces, so it still carries the setting when the daemon rejects the whole card list as too large', async () => {
    const endsAt = '2026-11-20T12:00:00.000Z';
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
        previousCards: {
          agents: [
            cardEntry(oldId, { kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt }, 'on'),
          ],
        },
        agentCards: (input) =>
          record(input)?.credentialIds === undefined ? pastOutputBound : undefined,
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([carriedOn(endsAt)]);
  });

  it('revokes the credential it replaces and carries its card setting when the daemon rejects the whole credential list as too large', async () => {
    const endsAt = '2026-11-20T12:00:00.000Z';
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
        previousCards: {
          agents: [
            cardEntry(oldId, { kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt }, 'on'),
          ],
        },
        credentials: (input) => (record(input)?.only === undefined ? pastOutputBound : undefined),
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(revokeInputs(setup.daemon)).toEqual([{ credentialId: oldId }]);
    expect(cardSets(setup.daemon)).toEqual([carriedOn(endsAt)]);
  });

  it('keeps card approvals off and exits 0 when the setting of the expired credential it replaces has ended', async () => {
    const endsAt = '2026-11-14T18:00:00.000Z';
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([
          { id: oldId, name: 'codex', expiresAt: '2026-11-14T12:00:00.000Z' },
        ]),
        previousCards: {
          expired: [cardEntry(oldId, { kind: 'on', cap: { kind: 'none' }, endsAt }, 'ended')],
        },
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([]);
    expect(setup.stderr).toContain(
      `Card approvals stay off for codex, because the setting carried over from the credential this one replaces ended at ${endsAt}.`,
    );
  });

  it('carries the lowest cap and the earliest end time when it replaces two credentials, and revokes both', async () => {
    const earlier = '2026-11-16T12:00:00.000Z';
    const later = '2026-11-18T12:00:00.000Z';
    writeOldCredentialFile();
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([
          { id: oldId, name: 'codex' },
          { id: laterId, name: 'codex' },
        ]),
        previousCards: {
          agents: [
            cardEntry(
              oldId,
              { kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt: earlier },
              'on',
            ),
            cardEntry(
              laterId,
              { kind: 'on', cap: { kind: 'bounded', amount: '50' }, endsAt: later },
              'on',
            ),
          ],
        },
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: {
          kind: 'on',
          cap: { kind: 'bounded', amount: '50' },
          duration: { kind: 'until', endsAt: earlier },
        },
        expectedVersion: 0,
        carriedFrom: [
          { credentialId: oldId, version: 3 },
          { credentialId: laterId, version: 3 },
        ],
      },
    ]);
    expect(revokeInputs(setup.daemon)).toEqual([
      { credentialId: oldId },
      { credentialId: laterId },
    ]);
    expect(setup.result).toMatchObject({
      previousCredential: { kind: 'revoked', credentialId: oldId },
      replacedCredentials: [{ kind: 'revoked', credentialId: laterId }],
    });
  });

  it('skips the carry and keeps card approvals off when the carried end time has already passed', async () => {
    const endsAt = '2026-11-15T11:00:00.000Z';
    const setup = await setUp(
      commandFor('codex'),
      replacing([cardEntry(oldId, { kind: 'on', cap: { kind: 'none' }, endsAt }, 'on')]),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([]);
    expect(setup.stderr).toContain(
      `Card approvals stay off for codex, because the setting carried over from the credential this one replaces ended at ${endsAt}.`,
    );
  });

  it('keeps card approvals off and exits 0 when the daemon answers that the carried end time has passed', async () => {
    const endsAt = '2026-11-15T12:30:00.000Z';
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
        previousCards: {
          agents: [cardEntry(oldId, { kind: 'on', cap: { kind: 'none' }, endsAt }, 'on')],
        },
        cardSet: () => ({ kind: 'end_time_out_of_range' }),
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(setup.result).toMatchObject({
      cardApprovals: { state: 'off', approvals: { kind: 'off' }, version: 0 },
    });
    expect(setup.stderr).toContain(
      `Card approvals stay off for codex, because the setting carried over from the credential this one replaces ended at ${endsAt}.`,
    );
  });

  it('names the carried cap and the time left until the carried end in the command it gives when the carry fails', async () => {
    const endsAt = '2026-11-15T17:00:00.000Z';
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
        previousCards: {
          agents: [
            cardEntry(oldId, { kind: 'on', cap: { kind: 'bounded', amount: '100' }, endsAt }, 'on'),
          ],
        },
        cardSet: () => ({ kind: 'not_eligible' }),
      }),
    );

    expect(setup.exitCode).toBe(3);
    expect(setup.stderr).toContain(
      `Turn them on until ${endsAt}, the end time carried over, with: stendar credential card-approvals ${newId} --on --cap 100 --for 5h`,
    );
  });

  it('leaves card approvals off for an unattended client, whose credential has no card scope', async () => {
    const setup = await setUp(
      commandFor('codex', {
        attendance: { kind: 'given', attendance: 'unattended' },
        scopes: agentClientDefaultScopes.filter((scope) => scope !== 'actions:approve-on-card'),
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([]);
    expect(setup.result).toMatchObject({ cardApprovals: { state: 'not_eligible' } });
  });

  it('keeps the credential, exits 3 and names the command that turns card approvals on when the daemon does not turn them on', async () => {
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        cardSet: () => ({ kind: 'not_eligible' }),
        agentCards: () => ({
          kind: 'listed',
          agents: [
            {
              credentialId: newId,
              displayName: 'codex',
              approvals: { kind: 'off' },
              version: 0,
              state: 'off',
            },
          ],
          expired: [],
        }),
      }),
    );

    expect(setup.exitCode).toBe(3);
    expect(
      readFileSync(join(configDirectory, 'agent-credentials', 'codex.credential'), 'utf8'),
    ).toBe(`${newSecret}\n`);
    expect(setup.result).toMatchObject({
      credentialId: newId,
      cardApprovals: { state: 'off', approvals: { kind: 'off' }, version: 0 },
    });
    expect(setup.stderr).toContain(
      `Stendar did not turn card approvals on for codex, because the daemon answered not_eligible. Card approvals for codex: card approvals off. Turn them on with: stendar credential card-approvals ${newId} --on`,
    );
  });

  it('reports card approvals as not checked when the daemon does not turn them on and their stored setting cannot be read', async () => {
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        cardSet: () => ({ kind: 'not_eligible' }),
        agentCards: () => ({ kind: 'refused' }),
      }),
    );

    expect(setup.exitCode).toBe(3);
    expect(setup.result).toMatchObject({ cardApprovals: { state: 'not_checked' } });
    expect(setup.stderr).toContain('Card approvals for codex: card approvals not checked.');
  });

  it('exits 6 and names the check when the answer to turning card approvals on is lost', async () => {
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        failAt: {
          operationId: 'authority.agent-card-approvals.set',
          failure: (operationId, identity) =>
            outcomeUnknownAt(timedOutAnswer, operationId, identity, true),
        },
      }),
    );

    expect(setup.exitCode).toBe(6);
    expect(setup.result).toMatchObject({ cardApprovals: { state: 'not_checked' } });
    expect(setup.stderr).toContain(
      'Stendar could not tell whether card approvals turned on for codex. Check with: stendar credential list',
    );
  });

  it('exits 6 for the lost card answer rather than 2 for the client that did not add the entry, when both fail', async () => {
    const setup = await setUp(
      commandFor('claude-code'),
      fakeDaemon({
        failAt: {
          operationId: 'authority.agent-card-approvals.set',
          failure: (operationId, identity) =>
            outcomeUnknownAt(timedOutAnswer, operationId, identity, true),
        },
      }),
      nodeStateFileSystem,
      undefined,
      fakeClients(configDirectory, {
        answer: () => ({ kind: 'exited', code: 1, stdout: '', stderr: 'permission denied\n' }),
      }),
    );

    expect(setup.exitCode, setup.stderr).toBe(6);
    expect(setup.result).toMatchObject({
      clientConfig: { kind: 'not-written', reason: 'client-command-failed' },
    });
    expect(setup.stderr).toContain(
      'Stendar could not tell whether card approvals turned on for claude-code. Check with: stendar credential list',
    );
  });
});

describe('stendar mcp setup replaced credentials', () => {
  const cardSets = (daemon: FakeDaemon): readonly unknown[] =>
    daemon.invoked
      .filter((call) => call.operationId === 'authority.agent-card-approvals.set')
      .map((call) => call.input);

  const fileHolding = (secret: string) => {
    mkdirSync(join(configDirectory, 'agent-credentials'), { recursive: true, mode: 0o700 });
    writeFileSync(join(configDirectory, 'agent-credentials', 'codex.credential'), `${secret}\n`, {
      mode: 0o600,
    });
    return join(configDirectory, 'agent-credentials', 'codex.credential');
  };

  const unattended = {
    attendance: { kind: 'given', attendance: 'unattended' },
    scopes: agentClientDefaultScopes.filter((scope) => scope !== 'actions:approve-on-card'),
  } as const;

  it('keeps card approvals off and names the command that turns them on when every credential the daemon lists under the name is revoked', async () => {
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon(daemonAgentCredentials([{ id: oldId, name: 'codex', revoked: true }])),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(cardSets(setup.daemon)).toEqual([]);
    expect(revokeInputs(setup.daemon)).toEqual([]);
    expect(setup.result).toMatchObject({
      cardApprovals: { state: 'off', approvals: { kind: 'off' }, version: 0 },
    });
    expect(setup.stderr).toContain(
      `Card approvals stay off for codex, because every credential the daemon lists under that name is revoked, so Stendar carried no setting over. To turn them on, run: stendar credential card-approvals ${newId} --on`,
    );
  });

  it('neither revokes nor carries from the credential the file names when the daemon lists it under another name, and exits 3', async () => {
    const path = fileHolding(oldSecret);
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: oldId, name: 'claude-code' }]),
        previousCards: { agents: [cardEntry(oldId, { kind: 'off' }, 'off')] },
      }),
    );

    expect(setup.exitCode).toBe(3);
    expect(revokeInputs(setup.daemon)).toEqual([]);
    expect(cardSets(setup.daemon)).toEqual([
      {
        credentialId: newId,
        approvals: { kind: 'on', cap: { kind: 'none' }, duration: { kind: 'no_end' } },
        expectedVersion: 0,
      },
    ]);
    expect(setup.result).toMatchObject({
      previousCredential: { kind: 'not-bound', credentialId: oldId, binding: 'other-agent' },
    });
    expect(setup.stderr).toContain(
      `${path} named the credential ${oldId}, which the daemon lists for another agent name or account, so Stendar neither revoked it nor carried its card setting over. Check it with: stendar credential list, and revoke it with: stendar credential revoke ${oldId} if no other agent uses it.`,
    );
  });

  it('names the credential the old file held, and exits 3, when the daemon does not answer about that one credential', async () => {
    const path = fileHolding(oldSecret);
    const setup = await setUp(
      commandFor('codex'),
      fakeDaemon({
        ...daemonAgentCredentials([{ id: laterId, name: 'codex' }]),
        previousCards: { agents: [cardEntry(laterId, { kind: 'off' }, 'off')] },
        credentials: (input) =>
          record(record(input)?.only)?.kind === 'credential-ids' ? pastOutputBound : undefined,
      }),
    );

    expect(setup.exitCode).toBe(3);
    expect(revokeInputs(setup.daemon)).toEqual([{ credentialId: laterId }]);
    expect(setup.result).toMatchObject({
      previousCredential: { kind: 'not-bound', credentialId: oldId, binding: 'unread' },
    });
    expect(setup.stderr).toContain(
      `${path} named the credential ${oldId}, which the daemon did not answer about, so Stendar neither revoked it nor carried its card setting over. Check it with: stendar credential list, and revoke it with: stendar credential revoke ${oldId} if no other agent uses it.`,
    );
  });

  const lookups = [{ answer: 'refused' }, { answer: 'lost' }] as const;

  const failingLookup = (lookup: (typeof lookups)[number]) =>
    fakeDaemon({
      ...daemonAgentCredentials([{ id: oldId, name: 'codex' }]),
      ...(lookup.answer === 'lost'
        ? {
            failAt: {
              operationId: 'identity.credentials.list',
              failure: (operationId, identity) =>
                outcomeUnknownAt(timedOutAnswer, operationId, identity, false),
            },
          }
        : { credentials: () => ({ kind: 'refused' }) }),
    });

  it.each(lookups)(
    'keeps card approvals off, revokes nothing, says the credentials under the name may be left unrevoked and exits 3 when the credential list answer is $answer',
    async (lookup) => {
      const path = fileHolding(oldSecret);
      const setup = await setUp(commandFor('codex'), failingLookup(lookup));

      expect(setup.exitCode).toBe(3);
      expect(cardSets(setup.daemon)).toEqual([]);
      expect(revokeInputs(setup.daemon)).toEqual([]);
      expect(setup.stderr).toContain(
        `Stendar could not list the credentials under the name codex, so it may have left some of them unrevoked, and it did not revoke ${oldId}, which ${path} held. Check them with: stendar credential list, and revoke each one this credential replaces with: stendar credential revoke <credential id>`,
      );
      expect(setup.stderr).toContain(
        `Card approvals stay off for codex, because Stendar could not read from the daemon which credentials this one replaces, so it carried no setting over. To turn them on, run: stendar credential card-approvals ${newId} --on`,
      );
    },
  );

  it.each(lookups)(
    'revokes nothing, says the credentials under the name may be left unrevoked and exits 3 for a credential without the card scope when the credential list answer is $answer',
    async (lookup) => {
      const setup = await setUp(commandFor('codex', unattended), failingLookup(lookup));

      expect(setup.exitCode).toBe(3);
      expect(revokeInputs(setup.daemon)).toEqual([]);
      expect(setup.stderr).toContain(
        'Stendar could not list the credentials under the name codex, so it may have left some of them unrevoked. Check them with: stendar credential list, and revoke each one this credential replaces with: stendar credential revoke <credential id>',
      );
    },
  );
});

describe('stendar mcp setup options', () => {
  const home = '/home/ada';
  const parse = async (
    argv: readonly string[],
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly host?: HostFacts;
      readonly systemInstallation?: boolean;
    } = {},
  ) => {
    const program = new Command();
    program.exitOverride();
    const prepared: { command?: McpSetupCommand; secretFd?: number | undefined; error?: string } =
      {};
    registerMcpCommands(
      program,
      (command, prepare) => {
        command.action((...args: unknown[]) => {
          try {
            const result = prepare(...args);
            prepared.command = result.command;
            prepared.secretFd = result.secretFd;
          } catch (cause) {
            prepared.error = cause instanceof Error ? cause.message : String(cause);
          }
        });
      },
      {
        env: options.env ?? {
          HOME: home,
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg',
          STENDAR_LOCAL_RUNTIME_STATE_DIR: '/state',
        },
        platform: 'linux',
        host: options.host ?? hostWith(),
        systemInstallation: () => options.systemInstallation ?? false,
      },
    );
    await program.parseAsync(['mcp', 'setup', ...argv], { from: 'user' });
    return prepared;
  };

  it('defaults to the client name, the default scopes, 90 days, the home launcher link, and the config directory', async () => {
    const { command, secretFd } = await parse(['claude-code', '--secret-fd', '4']);

    expect(command).toEqual({
      kind: 'mcp-setup',
      client: 'claude-code',
      name: 'claude-code',
      scopes: agentClientDefaultScopes,
      scopesRequested: false,
      ownerDecisions: false,
      attendance: { kind: 'given', attendance: 'watched' },
      lifetimeMilliseconds: 90 * dayMilliseconds,
      credentialFile: {
        directory: '/cfg/agent-credentials',
        path: '/cfg/agent-credentials/claude-code.credential',
      },
      launcher: '/home/ada/.local/bin/stendar-mcp-stdio',
      host: { kind: 'linux' },
      target: { kind: 'own-account' },
      printOnly: false,
    });
    expect(secretFd).toBe(4);
  });

  it('takes --print-only to print the entry instead of adding it to the client', async () => {
    expect((await parse(['codex', '--print-only'])).command?.printOnly).toBe(true);
  });

  it('names the credential and file after --name', async () => {
    const { command } = await parse(['cursor', '--name', 'cursor-work']);

    expect(command?.name).toBe('cursor-work');
    expect(command?.credentialFile.path).toBe('/cfg/agent-credentials/cursor-work.credential');
  });

  it('rejects a client outside the four supported clients', async () => {
    const { command, error } = await parse(['vscode']);

    expect(command).toBeUndefined();
    expect(error).toBe('<client> must be claude-desktop, claude-code, cursor, or codex.');
  });

  it('rejects a --name that breaks the credential naming rule', async () => {
    const { command, error } = await parse(['codex', '--name', 'Codex Work']);

    expect(command).toBeUndefined();
    expect(error).toBe('--name must be 1 to 64 lowercase letters, digits, and hyphens.');
  });

  it('narrows the scopes to the --scope values in the default set', async () => {
    const { command } = await parse([
      'codex',
      '--scope',
      'exchange:plan',
      'actions:read',
      'exchange:plan',
    ]);

    expect(command?.scopes).toEqual(['actions:read', 'exchange:plan']);
  });

  it('rejects a --scope outside the agent client scopes, so options only narrow the scopes', async () => {
    const { command, error } = await parse(['codex', '--scope', 'exchange:plan', 'audit:export']);

    expect(command).toBeUndefined();
    expect(error).toBe(
      `--scope must name scopes from this set: ${[...agentClientScopes, ...ownerDecisionScopeNames].sort().join(', ')}.`,
    );
  });

  it('adds every owner-decision scope with --owner-decisions, and takes one such scope alone through --scope', async () => {
    const { command } = await parse(['codex', '--owner-decisions']);

    expect(command?.scopes).toEqual(
      [...agentClientDefaultScopes, ...ownerDecisionScopeNames].sort(),
    );
    expect(command).toMatchObject({ ownerDecisions: true, scopesRequested: false });
    expect(
      (await parse(['codex', '--scope', 'actions:read', 'emergency:request-resume'])).command
        ?.scopes,
    ).toEqual(['actions:read', 'emergency:request-resume']);
    expect((await parse(['codex'])).command?.scopes).not.toContain('emergency:request-resume');
    expect((await parse(['codex', '--owner-decisions'])).command?.scopes).toContain(
      'emergency:request-resume',
    );
  });

  it('leaves messaging:read out by default outside the agent computer profile and grants it when --scope names it', async () => {
    expect((await parse(['codex'])).command?.scopes).not.toContain('messaging:read');
    expect(
      (await parse(['codex', '--scope', 'messaging:read', 'actions:read'])).command?.scopes,
    ).toEqual(['actions:read', 'messaging:read']);
  });

  it('shortens the lifetime with --expires-in and rejects a lifetime beyond 90 days or a malformed one', async () => {
    expect((await parse(['codex', '--expires-in', '30d'])).command?.lifetimeMilliseconds).toBe(
      30 * dayMilliseconds,
    );
    expect((await parse(['codex', '--expires-in', '90d'])).command?.lifetimeMilliseconds).toBe(
      90 * dayMilliseconds,
    );
    for (const value of ['91d', '0d', 'forever']) {
      expect((await parse(['codex', '--expires-in', value])).error).toBe(
        '--expires-in must be a positive m, h, or d duration of at most 90d.',
      );
    }
  });

  it('refuses in a source checkout when the credential would go to the dev folder that the installed release it starts never reads', async () => {
    const { command, error } = await parse(['claude-code'], { env: { HOME: home } });

    expect(command).toBeUndefined();
    expect(error).toBe(
      `stendar mcp setup from a source checkout would use ${join(home, '.config', 'stendar-dev')} and ${join(home, '.local', 'state', 'stendar-dev')}, but the installed release that it sets up to run uses ${join(home, '.config', 'stendar')} and ${join(home, '.local', 'state', 'stendar')}. Run stendar mcp setup from the installed release. Nothing was changed.`,
    );
  });

  it('refuses in a source checkout that sets only the config folder, because the installed release it starts would reach another daemon', async () => {
    const { command, error } = await parse(['claude-code'], {
      env: { HOME: home, STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg' },
    });

    expect(command).toBeUndefined();
    expect(error).toBe(
      `stendar mcp setup from a source checkout would use /cfg and ${join(home, '.local', 'state', 'stendar-dev')}, but the installed release that it sets up to run uses /cfg and ${join(home, '.local', 'state', 'stendar')}. Run stendar mcp setup from the installed release. Nothing was changed.`,
    );
  });

  it('records the WSL distribution and Linux user when the kernel reports WSL', async () => {
    const { command } = await parse(['claude-desktop'], {
      env: {
        HOME: home,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg',
        STENDAR_LOCAL_RUNTIME_STATE_DIR: '/state',
        WSL_DISTRO_NAME: 'Ubuntu-24.04',
      },
      host: hostWith({ kernelRelease: () => '5.15.153.1-microsoft-standard-WSL2' }),
    });

    expect(command?.host).toEqual({
      kind: 'wsl',
      distribution: 'Ubuntu-24.04',
      linuxUser: 'ada',
    });
  });

  it('refuses under WSL when the distribution name or the Linux user is unknown, before any credential exists', async () => {
    const wslKernel = { kernelRelease: () => '5.15.153.1-microsoft-standard-WSL2' };
    const noDistribution = await parse(['cursor'], {
      env: {
        HOME: home,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg',
        STENDAR_LOCAL_RUNTIME_STATE_DIR: '/state',
      },
      host: hostWith(wslKernel),
    });
    const noUser = await parse(['cursor'], {
      env: {
        HOME: home,
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg',
        STENDAR_LOCAL_RUNTIME_STATE_DIR: '/state',
        WSL_DISTRO_NAME: 'Ubuntu-24.04',
      },
      host: hostWith({ ...wslKernel, linuxUser: () => undefined }),
    });

    expect(noDistribution.command).toBeUndefined();
    expect(noDistribution.error).toBe(
      'stendar mcp setup under WSL needs WSL_DISTRO_NAME and the Linux user name to print the wsl.exe entry. Run it from a WSL shell.',
    );
    expect(noUser.command).toBeUndefined();
    expect(noUser.error).toBe(noDistribution.error);
  });

  const advisedSetups = (stderr: string): readonly (readonly string[])[] =>
    [...stderr.matchAll(/[Rr]un stendar mcp setup (.+?) again/gu)].map((match) => {
      const words = adviceWords(match[1]);
      expect(words.every((word) => /^[a-z0-9:-]+$/u.test(word))).toBe(true);
      return words;
    });
  const atConfigDirectory = () => ({
    env: {
      HOME: home,
      STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
      STENDAR_LOCAL_RUNTIME_STATE_DIR: join(home, 'state'),
    },
  });

  it('prints setup advice that parses back to the same name, scopes, and lifetime', async () => {
    for (const argv of [
      ['codex'],
      ['codex', '--name', 'codex-work', '--scope', 'actions:read', '--expires-in', '1d'],
      ['cursor', '--expires-in', '36h'],
      ['claude-code', '--scope', 'exchange:plan', 'audit:read', '--expires-in', '90m'],
      ['claude-desktop', '--name', 'desktop-two', '--expires-in', '90d'],
      ['claude-code', '--print-only', '--expires-in', '2d'],
      ['codex', '--owner-decisions'],
      ['cursor', '--scope', 'actions:read', '--owner-decisions'],
      ['cursor', '--scope', 'emergency:request-resume', '--owner-decisions'],
      ['cursor', '--scope', 'approvals:set-card-cap', '--owner-decisions'],
    ]) {
      const { command } = await parse(argv, atConfigDirectory());
      if (command === undefined) throw new Error(`fixture ${argv.join(' ')} did not parse`);
      const printed = [
        (await setUp(command)).stderr,
        (await setUp(command, fakeDaemon({ assignedHumanId: null }))).stderr,
      ];

      for (const stderr of printed) {
        const advised = advisedSetups(stderr);
        expect(advised).not.toEqual([]);
        for (const words of advised) {
          expect((await parse(words, atConfigDirectory())).command).toEqual(command);
        }
      }
    }
  });

  it('follows the printed directory sync recovery back to the original slot with the selected grant', async () => {
    const options = atConfigDirectory();
    const { command } = await parse(
      ['codex', '--name', 'codex-work', '--scope', 'actions:read', '--expires-in', '1d'],
      options,
    );
    if (command === undefined) throw new Error('fixture command did not parse');
    mkdirSync(join(configDirectory, 'agent-credentials'), { mode: 0o700 });
    writeFileSync(command.credentialFile.path, `${oldSecret}\n`, { mode: 0o600 });
    const directorySyncFails = failingDirectorySyncAfterRename();
    const daemon = fakeDaemon({
      ...daemonAgentCredentials([{ id: oldId, name: 'codex-work' }]),
      issued: [newId, laterId],
    });

    const first = await setUp(command, daemon, directorySyncFails);
    const revokeAdvice =
      /revoke the new credential with: stendar credential revoke (\S+), then run/u.exec(
        first.stderr,
      );
    const [, retryAdvice] = advisedSetups(first.stderr);

    expect(first.exitCode).toBe(3);
    expect(revokeAdvice?.[1]).toBe(newId);
    await daemon.connection.invoke('identity.credential.revoke', {
      credentialId: revokeAdvice?.[1],
    });
    const retried = await parse(retryAdvice ?? [], options);
    if (retried.command === undefined) throw new Error(`advice did not parse: ${retried.error}`);

    const retry = await setUp(retried.command, daemon);

    expect(retry.exitCode).toBe(0);
    expect(readFileSync(command.credentialFile.path, 'utf8')).toBe(`${secretFor(laterId)}\n`);
    expect(
      readdirSync(command.credentialFile.directory).filter((entry) =>
        entry.endsWith('.credential'),
      ),
    ).toEqual(['codex-work.credential']);
    expect(createCalls(daemon).at(-1)).toEqual({
      operationId: 'authority.control-change.create',
      input: matching.objectContaining({
        proposal: {
          kind: 'issue_credential',
          principalKind: 'agent',
          displayName: 'codex-work',
          scopes: ['actions:read'],
          expiresAt: new Date(now + dayMilliseconds).toISOString(),
        },
      }),
    });
    expect(retry.result).toMatchObject({
      credentialId: laterId,
      name: 'codex-work',
      scopes: ['actions:read'],
      previousCredential: { kind: 'already-revoked', credentialId: newId },
    });
  });

  it('refuses without an absolute HOME, which locates the launcher link', async () => {
    const { command, error } = await parse(['codex'], { env: { HOME: 'relative' } });

    expect(command).toBeUndefined();
    expect(error).toBe('stendar mcp setup needs HOME set to an absolute path.');
  });

  it('on a system install, requires --for-user and prints the system launcher', async () => {
    const missing = await parse(['claude-code'], { systemInstallation: true });
    const named = await parse(['claude-code', '--for-user', 'grok'], { systemInstallation: true });

    expect(missing.error).toBe(
      'On a system install, run sudo stendar mcp setup <client> --for-user <account>, so the credential goes to the account the agent runs as.',
    );
    expect(named.command).toMatchObject({
      launcher: '/usr/local/bin/stendar-mcp-stdio',
      target: { kind: 'named-account', request: { name: 'grok', acceptPrivileged: false } },
    });
  });

  it('refuses --for-user without a system install', async () => {
    const { error } = await parse(['claude-code', '--for-user', 'grok']);

    expect(error).toBe(
      '--for-user and --accept-privileged-account need a system install. Install one with sudo stendar install --system.',
    );
  });
});

const lostSetupRequest = `ccr_${'7'.repeat(32)}`;

const lostAfterAccept = createdRequestTold(
  lostSetupRequest,
  `No file was written. This command created request ${lostSetupRequest}, and the change can still complete for up to 2 minutes, while the decision challenge for this request lives. Do not run stendar mcp setup claude-code again yet: a second request would issue a second agent credential. Check the request with: stendar requests show ${lostSetupRequest}. If it is still pending, reject it with: stendar requests decide ${lostSetupRequest} --reject. If it was accepted, it issued an agent credential whose secret this command did not write. ${credentialReceiptSteps(lostSetupRequest)} Once the request shows rejected or expired, or that credential is revoked, it leaves no agent credential behind.`,
);

const lostAfterBegin = createdRequestTold(
  lostSetupRequest,
  `No file was written. This command created request ${lostSetupRequest} and sent no accept, so no credential was issued. Do not run stendar mcp setup claude-code again yet: a second request would issue a second agent credential. Check the request with: stendar requests show ${lostSetupRequest}. If it is still pending, reject it with: stendar requests decide ${lostSetupRequest} --reject. Once it shows rejected or expired, it can no longer issue a credential.`,
);

const lostSetupCreate = told(
  'No file was written, and this command sent no accept, so no credential was issued. It may have created a request that does not show yet. Check with: stendar requests list. If it shows a pending request to issue a credential that this command created just now, reject it with: stendar requests decide <request-id> --reject. Do not run stendar mcp setup claude-code again while this one may still complete: a second request would issue a second agent credential. A list without the request does not show that it failed, because Stendar cannot yet show that a lost request never arrived.',
);

const lostSetupSteps: readonly {
  readonly step: string;
  readonly write: string;
  readonly recoverable: boolean;
  readonly next: NextStep;
  readonly createdBefore: boolean;
}[] = [
  {
    step: 'create',
    write: 'authority.control-change.create',
    recoverable: true,
    next: lostSetupCreate,
    createdBefore: false,
  },
  {
    step: 'create, with no recovery record',
    write: 'authority.control-change.create',
    recoverable: false,
    next: lostSetupCreate,
    createdBefore: false,
  },
  {
    step: 'begin',
    write: 'authority.decision.begin',
    recoverable: false,
    next: lostAfterBegin,
    createdBefore: true,
  },
  {
    step: 'accept',
    write: 'authority.decision.accept',
    recoverable: false,
    next: lostAfterAccept,
    createdBefore: true,
  },
];

describe('stendar mcp setup for an agent account on a system install', () => {
  const agentAccounts = (
    account: Partial<Awaited<ReturnType<AgentAccounts['lookup']>>> & { readonly home: string },
  ) => {
    const added: string[] = [];
    const accounts: AgentAccounts = {
      lookup: async () => ({ uid: 1001, gid: 1001, groups: ['grok'], serviceUid: 991, ...account }),
      addToClientGroup: async (name) => {
        added.push(name);
        return true;
      },
    };
    return { accounts, added };
  };

  const forUser = (overrides: Partial<McpSetupCommand> = {}): McpSetupCommand =>
    commandFor('claude-code', {
      launcher: '/usr/local/bin/stendar-mcp-stdio',
      target: { kind: 'named-account', request: { name: 'grok', acceptPrivileged: false } },
      ...overrides,
    });

  it('writes the credential into the account home, adds the account to the client group, and binds the credential to its uid', async () => {
    const home = join(configDirectory, 'grok');
    const { accounts, added } = agentAccounts({ home });

    const setup = await setUp(forUser(), fakeDaemon(), nodeStateFileSystem, accounts);

    const path = join(home, '.config', 'stendar', 'agent-credentials', 'claude-code.credential');
    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(added).toEqual(['grok']);
    expect(readFileSync(path, 'utf8')).toBe(`${newSecret}\n`);
    expect(setup.result).toMatchObject({ credentialFile: path });
    expect(createCalls(setup.daemon)[0]).toMatchObject({
      operationId: 'authority.control-change.create',
      input: { proposal: { osAccount: { uid: 1001, name: 'grok' } } },
    });
  });

  const holdOldCredential = (home: string) => {
    const directory = join(home, '.config', 'stendar', 'agent-credentials');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(join(directory, 'claude-code.credential'), `${oldSecret}\n`, { mode: 0o600 });
  };

  const listedOld = (osAccount?: { readonly uid: number; readonly name: string }) =>
    fakeDaemon(
      daemonAgentCredentials([
        {
          id: oldId,
          name: 'claude-code',
          scopes: ['actions:read'],
          ...(osAccount === undefined ? {} : { osAccount }),
        },
      ]),
    );

  it('revokes none of a previous credential that the daemon lists under the name but binds to no account', async () => {
    const home = join(configDirectory, 'grok');
    holdOldCredential(home);
    const { accounts } = agentAccounts({ home });

    const setup = await setUp(forUser(), listedOld(), nodeStateFileSystem, accounts);

    expect(setup.exitCode, setup.stderr).toBe(3);
    expect(setup.result).toMatchObject({
      previousCredential: { kind: 'not-bound', credentialId: oldId, binding: 'other-agent' },
    });
    expect(setup.daemon.invoked.map(({ operationId }) => operationId)).not.toContain(
      'identity.credential.revoke',
    );
    expect(setup.stderr).toContain(`stendar credential revoke ${oldId}`);
  });

  it('revokes a previous credential bound to the account', async () => {
    const home = join(configDirectory, 'grok');
    holdOldCredential(home);
    const { accounts } = agentAccounts({ home });

    const setup = await setUp(
      forUser(),
      listedOld({ uid: 1001, name: 'grok' }),
      nodeStateFileSystem,
      accounts,
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(setup.result).toMatchObject({
      previousCredential: { kind: 'revoked', credentialId: oldId },
    });
    expect(
      setup.daemon.invoked.filter(
        ({ operationId }) => operationId === 'identity.credential.revoke',
      ),
    ).toEqual([{ operationId: 'identity.credential.revoke', input: { credentialId: oldId } }]);
  });

  it.each([
    ['root', { uid: 0 }, 'ACCOUNT_ROOT'],
    ['the service account', { uid: 991 }, 'ACCOUNT_SERVICE'],
    ['a sudo member', { groups: ['grok', 'sudo'] }, 'ACCOUNT_PRIVILEGED'],
  ])('refuses %s before it issues anything or changes a group', async (_label, account, code) => {
    const { accounts, added } = agentAccounts({ home: join(configDirectory, 'grok'), ...account });

    const setup = await setUp(forUser(), fakeDaemon(), nodeStateFileSystem, accounts);

    expect(setup.exitCode).toBe(2);
    expect(setup.result).toEqual({ kind: 'command-failed', code });
    expect(setup.daemon.invoked).toEqual([]);
    expect(added).toEqual([]);
  });

  it('names the risk and continues for a privileged account when the override is given', async () => {
    const { accounts } = agentAccounts({
      home: join(configDirectory, 'grok'),
      groups: ['grok', 'docker'],
    });

    const setup = await setUp(
      forUser({
        target: { kind: 'named-account', request: { name: 'grok', acceptPrivileged: true } },
      }),
      fakeDaemon(),
      nodeStateFileSystem,
      accounts,
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(setup.stderr).toContain(
      'grok is in docker, so an agent running as it can become root and read custody and every credential.',
    );
    expect(setup.stderr).toContain(
      'Run sudo stendar mcp setup claude-code --for-user grok --accept-privileged-account',
    );
  });
});

describe('stendar mcp setup after an answer the daemon sent once a step may have run', () => {
  describe.each(lostSetupSteps)(
    'at its $step step',
    ({ write, recoverable, next, createdBefore }) => {
      it.each(postHandlerAnswers)(
        'reports a $status $code as outcome-unknown that may still complete, names how to check and revoke, writes no file and exits 6',
        async (answer) => {
          const keys: (string | undefined)[] = [];
          const command = commandFor('claude-code');
          const setup = await setUp(
            command,
            fakeDaemon({
              failAt: {
                operationId: write,
                failure: (operationId, identity) => {
                  keys.push(identity?.idempotencyKey);
                  return outcomeUnknownAt(answer, operationId, identity, recoverable);
                },
              },
            }),
          );

          expect(keys).toHaveLength(1);
          expectOutcomeUnknown(setup, {
            answer,
            operationId: write,
            idempotencyKey: keys[0] ?? null,
            next,
            recoverable,
          });
          expect(setup.daemon.invoked.map((call) => call.operationId)).not.toContain(
            'authority.issuance-secret.reveal',
          );
          expect(existsSync(command.credentialFile.path)).toBe(false);
        },
      );

      it('keeps a 429 RATE_LIMITED refusal sent before any handler runs as the protocol error it was, and after a created request names it with only checks', async () => {
        const command = commandFor('claude-code');
        const daemon = fakeDaemon({
          failAt: { operationId: write, failure: refusedBeforeHandler },
        });

        const rejected = await setUp(command, daemon).then(
          () => undefined,
          (cause: unknown) => failedAfterChange(cause),
        );

        expect(rejected?.failure).toMatchObject({ status: 429, code: 'RATE_LIMITED' });
        expect(rejected?.made).toEqual(
          createdBefore
            ? {
                advice: {
                  kind: 'agent-credential',
                  rerun: 'stendar mcp setup claude-code',
                  stage: { kind: 'failed-after-create', requestId: lostSetupRequest },
                },
                requestId: lostSetupRequest,
              }
            : undefined,
        );
        expect(existsSync(command.credentialFile.path)).toBe(false);
      });
    },
  );

  it('prints the outcome-unknown result in the envelope with the request ID the connection last sent', async () => {
    const lastRequestId = `req_${'e'.repeat(32)}`;
    const setup = await setUp(
      commandFor('claude-code'),
      fakeDaemon({
        lastRequestId,
        failAt: {
          operationId: 'authority.decision.accept',
          failure: (operationId, identity) =>
            outcomeUnknownAt(timedOutAnswer, operationId, identity, false),
        },
      }),
    );

    expect(setup.exitCode).toBe(6);
    expect(JSON.parse(setup.stdout)).toMatchObject({
      requestId: lastRequestId,
      result: { kind: 'outcome-unknown', requestId: lostSetupRequest },
    });
  });
});

describe('stendar mcp setup for a watched or unattended client on a system install', () => {
  const sshHost = 'vps.example.com';
  const systemLauncher = '/usr/local/bin/stendar-mcp-stdio';
  const accountsAt = (home: string): AgentAccounts => ({
    lookup: async () => ({ uid: 1001, gid: 1001, groups: ['grok'], serviceUid: 991, home }),
    addToClientGroup: async () => true,
  });
  const systemCommand = (
    client: McpClient,
    overrides: Partial<McpSetupCommand> = {},
  ): McpSetupCommand =>
    commandFor(client, {
      launcher: systemLauncher,
      target: { kind: 'named-account', request: { name: 'grok', acceptPrivileged: false } },
      ...overrides,
    });
  const issuedScopes = (daemon: FakeDaemon): unknown =>
    record(
      record(
        daemon.invoked.find((call) => call.operationId === 'authority.control-change.create')
          ?.input,
      )?.proposal,
    )?.scopes;
  const sshServerWords = (name: string) => [
    'ssh',
    '-T',
    `grok@${sshHost}`,
    systemLauncher,
    '--credential',
    name,
  ];
  const agentWithCards = (state: 'on' | 'off') => ({
    kind: 'listed',
    agents: [
      {
        credentialId: credentialId('5'),
        displayName: 'claude-code',
        approvals:
          state === 'on' ? { kind: 'on', cap: { kind: 'none' }, endsAt: null } : { kind: 'off' },
        version: state === 'on' ? 1 : 0,
        state,
      },
    ],
    expired: [],
  });
  const approvingPhone = {
    channelKind: 'paired-phone',
    state: 'active',
    passkeyRegistered: true,
    decisionSettings: { kind: 'approve_and_reject', cap: { kind: 'unbounded' } },
  };
  const enabledRelay = {
    state: 'enabled',
    endpoint: { kind: 'user-operated', url: 'wss://relay.example.test/relay' },
    connection: 'connected',
    admission: 'none',
    lastRefusal: null,
  };

  it('issues an unattended client a credential without the card scope, so a card answer from it decides nothing', async () => {
    const home = join(configDirectory, 'grok');
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'unattended' } }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(home),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(issuedScopes(setup.daemon)).toEqual(
      agentClientDefaultScopes.filter((scope) => scope !== 'actions:approve-on-card'),
    );
    expect(setup.result).toMatchObject({ attendance: 'unattended' });
    expect(setup.stderr).toContain('a card answer from it decides nothing');
    expect(setup.stderr).toContain(
      'Use another approval route for any proposal that needs your decision.',
    );
    expect(setup.stderr).toContain(
      'Run sudo stendar mcp setup claude-code --for-user grok --unattended again before then.',
    );
  });

  it('keeps the card scope for a watched client', async () => {
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'watched' } }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(issuedScopes(setup.daemon)).toEqual(agentClientDefaultScopes);
    expect(setup.result).toMatchObject({ attendance: 'watched' });
  });

  it('sets up an unattended client when no terminal can answer whether a person watches it', async () => {
    const setup = await setUp(
      systemCommand('codex', { attendance: { kind: 'ask' } }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(setup.result).toMatchObject({ attendance: 'unattended' });
    expect(issuedScopes(setup.daemon)).not.toContain('actions:approve-on-card');
  });

  it('refuses an unattended client a --scope that names the card scope, before it issues anything', async () => {
    const setup = await setUp(
      systemCommand('codex', {
        attendance: { kind: 'ask' },
        scopes: ['actions:approve-on-card', 'actions:propose'],
        scopesRequested: true,
      }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.exitCode).toBe(2);
    expect(setup.result).toEqual({ kind: 'command-failed', code: 'UNATTENDED_CARD_SCOPE' });
    expect(setup.daemon.invoked).toEqual([]);
  });

  it('prints an ssh -T entry for Claude Code and the restricted authorized_keys line for the agent account', async () => {
    const home = join(configDirectory, 'grok');
    const setup = await setUp(
      systemCommand('claude-code', { ssh: { user: 'grok', host: sshHost } }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(home),
    );

    expect(entriesOf(setup.result).map(({ form, format }) => [form, format])).toEqual([
      ['ssh', 'command'],
    ]);
    expect(shellWords(entry(setup.result, 'ssh', 'command').text)).toEqual([
      'claude',
      'mcp',
      'add',
      '--scope',
      'user',
      'stendar',
      '--',
      ...sshServerWords('claude-code'),
    ]);
    expect(record(setup.result)?.authorizedKeys).toEqual({
      file: join(home, '.ssh', 'authorized_keys'),
      line: `restrict,command="${systemLauncher} --credential claude-code" <public key>`,
    });
    expect(setup.stderr).toContain('On the computer you use the client on: run this command:');
    expect(setup.stderr).toContain('It lets that key run only the Stendar MCP server:');
  });

  it('changes no AI client file for another account or for a client on another computer, and says why', async () => {
    const home = join(configDirectory, 'grok');
    const local = await setUp(
      systemCommand('cursor', { attendance: { kind: 'given', attendance: 'watched' } }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(home),
    );
    const remote = await setUp(
      systemCommand('codex', { ssh: { user: 'grok', host: sshHost } }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(home),
    );

    expect(record(local.result)?.clientConfig).toEqual({
      kind: 'printed',
      reason: 'other-account',
    });
    expect(local.stderr).toContain(
      'The credential is for another account, and Stendar changes no AI client file in another account.',
    );
    expect(record(remote.result)?.clientConfig).toEqual({ kind: 'printed', reason: 'ssh' });
    expect(remote.stderr).toContain(
      'The client runs on another computer, so Stendar changed no AI client file and no SSH file.',
    );
    expect([...local.clients.calls, ...remote.clients.calls]).toEqual([]);
    expect(existsSync(local.clients.host.cursorConfig)).toBe(false);
  });

  it('prints ssh -T entries that Codex, Claude Desktop and Cursor parse back to the same server', async () => {
    const server = { command: 'ssh', args: sshServerWords('codex').slice(1) };
    const codex = await setUp(
      systemCommand('codex', { ssh: { user: 'grok', host: sshHost } }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );
    expect(shellWords(entry(codex.result, 'ssh', 'command').text)).toEqual([
      'codex',
      'mcp',
      'add',
      'stendar',
      '--',
      ...sshServerWords('codex'),
    ]);
    expect(parseToml(entry(codex.result, 'ssh', 'toml').text)).toEqual({
      mcp_servers: { stendar: server },
    });

    for (const client of ['claude-desktop', 'cursor'] as const) {
      const setup = await setUp(
        systemCommand(client, { ssh: { user: 'grok', host: sshHost } }),
        fakeDaemon(),
        nodeStateFileSystem,
        accountsAt(join(configDirectory, `grok-${client}`)),
      );
      expect(JSON.parse(entry(setup.result, 'ssh', 'json').text)).toEqual({
        mcpServers: { stendar: { command: 'ssh', args: sshServerWords(client).slice(1) } },
      });
      if (client === 'claude-desktop') {
        expect(entry(setup.result, 'ssh', 'json').target).toBe('claude_desktop_config.json');
        expect(setup.stderr).toContain('add this entry to claude_desktop_config.json:');
        expectClaudeDesktopFolderSteps(setup.stderr);
      } else {
        expect(setup.stderr).not.toContain('claude_desktop_config.json');
        expect(setup.stderr).not.toContain('the folder alone does not prove which file it reads');
      }
    }
  });

  it('points to the terminal once when no watched client exists and the Telegram channels cannot approve', async () => {
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'unattended' } }),
      fakeDaemon({
        credentials: () => ({ kind: 'credentials', credentials: [] }),
        channels: [
          {
            channelKind: 'telegram',
            state: 'active',
            conflict: { kind: 'none' },
            decisionSettings: { kind: 'notify' },
          },
          {
            channelKind: 'telegram',
            state: 'active',
            conflict: { kind: 'detected' },
            decisionSettings: { kind: 'approve_and_reject', cap: { kind: 'unbounded' } },
          },
        ],
      }),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.result).toMatchObject({ offHostRoute: 'none' });
    expect(setup.stderr.split('No off-host approval route')).toHaveLength(2);
    expect(setup.stderr).toContain('Decide waiting proposals at the terminal before they expire.');
  });

  it.each([
    [
      'an agent with card approvals on',
      {
        agentCards: () => agentWithCards('on'),
        channels: [],
      },
    ],
    [
      'a Telegram channel in approve-and-reject mode',
      {
        credentials: () => ({ kind: 'credentials', credentials: [] }),
        channels: [
          {
            channelKind: 'telegram',
            state: 'active',
            conflict: { kind: 'none' },
            decisionSettings: { kind: 'approve_and_reject', cap: { kind: 'unbounded' } },
          },
        ],
      },
    ],
    [
      'a paired phone that holds a passkey and can approve',
      {
        credentials: () => ({ kind: 'credentials', credentials: [] }),
        channels: [
          {
            channelKind: 'paired-phone',
            state: 'active',
            passkeyRegistered: true,
            decisionSettings: { kind: 'approve_and_reject', cap: { kind: 'unbounded' } },
          },
        ],
        relay: enabledRelay,
      },
    ],
  ])('names no missing route when %s exists', async (_label, existing) => {
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'unattended' } }),
      fakeDaemon(existing),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.result).toMatchObject({ offHostRoute: 'present' });
    expect(setup.stderr).not.toContain('No off-host approval route');
  });

  it('names the missing route when the only agent that holds the card scope has card approvals off', async () => {
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'unattended' } }),
      fakeDaemon({ agentCards: () => agentWithCards('off'), channels: [] }),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.result).toMatchObject({ offHostRoute: 'none' });
    expect(setup.stderr).toContain('No off-host approval route');
  });

  it('counts the watched client it just set up as a route, because its card approvals are on before the check', async () => {
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'watched' } }),
      fakeDaemon({ channels: [] }),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.result).toMatchObject({ offHostRoute: 'present' });
  });

  it('names the missing route when the only phone that can approve is paired through a relay that is off', async () => {
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'unattended' } }),
      fakeDaemon({
        credentials: () => ({ kind: 'credentials', credentials: [] }),
        channels: [approvingPhone],
        relay: { state: 'disabled' },
      }),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.result).toMatchObject({ offHostRoute: 'none' });
    expect(setup.stderr).toContain('No off-host approval route');
  });

  it('names no missing route, without reading the relay, when Telegram already gives one beside a paired phone', async () => {
    const daemon = fakeDaemon({
      credentials: () => ({ kind: 'credentials', credentials: [] }),
      channels: [
        approvingPhone,
        {
          channelKind: 'telegram',
          state: 'active',
          conflict: { kind: 'none' },
          decisionSettings: { kind: 'approve_and_reject', cap: { kind: 'unbounded' } },
        },
      ],
    });
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'unattended' } }),
      daemon,
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.result).toMatchObject({ offHostRoute: 'present' });
    expect(daemon.invoked.map((call) => call.operationId)).not.toContain('relay.status.read');
  });

  it('says it could not check the route when a phone could approve but the relay status cannot be read', async () => {
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'unattended' } }),
      fakeDaemon({
        credentials: () => ({ kind: 'credentials', credentials: [] }),
        channels: [approvingPhone],
      }),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.result).toMatchObject({ offHostRoute: 'unknown' });
  });

  it('says it could not check the route, and names doctor, when the daemon does not list the credentials and channels', async () => {
    const setup = await setUp(
      systemCommand('claude-code', { attendance: { kind: 'given', attendance: 'unattended' } }),
      fakeDaemon(),
      nodeStateFileSystem,
      accountsAt(join(configDirectory, 'grok')),
    );

    expect(setup.result).toMatchObject({ offHostRoute: 'unknown' });
    expect(setup.stderr).not.toContain('No off-host approval route');
    expect(setup.stderr).toContain(
      'Stendar could not check whether an off-host approval route exists. Run stendar doctor to check it.',
    );
  });
});

describe('stendar mcp setup watched, unattended and ssh options', () => {
  const parseSystem = async (argv: readonly string[], systemInstallation = true) => {
    const program = new Command();
    program.exitOverride();
    const prepared: { command?: McpSetupCommand; error?: string } = {};
    registerMcpCommands(
      program,
      (command, prepare) => {
        command.action((...args: unknown[]) => {
          try {
            prepared.command = prepare(...args).command;
          } catch (cause) {
            prepared.error = cause instanceof Error ? cause.message : String(cause);
          }
        });
      },
      {
        env: {
          HOME: '/home/ada',
          STENDAR_LOCAL_RUNTIME_CONFIG_DIR: '/cfg',
          STENDAR_LOCAL_RUNTIME_STATE_DIR: '/state',
        },
        platform: 'linux',
        host: hostWith(),
        systemInstallation: () => systemInstallation,
      },
    );
    await program.parseAsync(['mcp', 'setup', ...argv], { from: 'user' });
    return prepared;
  };

  it('asks on a system install, and takes --watched or --unattended as the answer', async () => {
    expect((await parseSystem(['codex', '--for-user', 'grok'])).command?.attendance).toEqual({
      kind: 'ask',
    });
    expect(
      (await parseSystem(['codex', '--for-user', 'grok', '--watched'])).command?.attendance,
    ).toEqual({ kind: 'given', attendance: 'watched' });
    expect(
      (await parseSystem(['codex', '--for-user', 'grok', '--unattended'])).command?.attendance,
    ).toEqual({ kind: 'given', attendance: 'unattended' });
    expect((await parseSystem(['codex'], false)).command?.attendance).toEqual({
      kind: 'given',
      attendance: 'watched',
    });
  });

  it.each([
    [['--watched', '--unattended'], 'Use --watched or --unattended, not both.'],
    [
      ['--unattended', '--scope', 'actions:approve-on-card'],
      'An unattended client never holds actions:approve-on-card, because no person sees its cards. Drop that scope from --scope, or set the client up with --watched.',
    ],
    [['--ssh', 'grok'], '--ssh must be <agent-user>@<host>, such as agent@vps.example.com.'],
    [
      ['--ssh', 'grok@-oProxyCommand=x'],
      '--ssh must be <agent-user>@<host>, such as agent@vps.example.com.',
    ],
    [
      ['--ssh', 'other@vps.example.com'],
      '--ssh must sign in as grok, the account the credential is for: --ssh grok@vps.example.com.',
    ],
  ])('refuses %j', async (flags, message) => {
    expect((await parseSystem(['codex', '--for-user', 'grok', ...flags])).error).toBe(message);
  });

  it('refuses --ssh without a system install', async () => {
    expect((await parseSystem(['codex', '--ssh', 'grok@vps.example.com'], false)).error).toBe(
      '--ssh needs a system install and --for-user. Install one with sudo stendar install --system.',
    );
  });

  it('keeps the ssh destination on the command', async () => {
    expect(
      (await parseSystem(['codex', '--for-user', 'grok', '--ssh', 'grok@vps.example.com'])).command
        ?.ssh,
    ).toEqual({ user: 'grok', host: 'vps.example.com' });
  });
});

describe("stendar mcp setup on the agent's own computer profile", () => {
  const parseOnAgentComputer = async (argv: readonly string[]) => {
    const root = await mkdtemp(join(tmpdir(), 'stendar-mcp-agent-computer-'));
    try {
      const config = join(root, 'config');
      mkdirSync(config, { mode: 0o700 });
      writeFileSync(
        join(config, 'install-profile.json'),
        `${JSON.stringify({ version: 'install-profile.v1', profile: 'agent-computer', stateDirectory: '/home/box/stendar/state' })}\n`,
      );
      const program = new Command();
      program.exitOverride();
      const prepared: { command?: McpSetupCommand; error?: string } = {};
      registerMcpCommands(
        program,
        (command, prepare) => {
          command.action((...args: unknown[]) => {
            try {
              prepared.command = prepare(...args).command;
            } catch (cause) {
              prepared.error = cause instanceof Error ? cause.message : String(cause);
            }
          });
        },
        {
          env: {
            HOME: '/home/box',
            STENDAR_LOCAL_RUNTIME_CONFIG_DIR: config,
            STENDAR_LOCAL_RUNTIME_STATE_DIR: '/home/box/state',
          },
          platform: 'linux',
          host: hostWith(),
          systemInstallation: () => false,
        },
      );
      await program.parseAsync(['mcp', 'setup', ...argv], { from: 'user' });
      return prepared;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };

  it('takes --owner-decisions as unattended, without the card scope', async () => {
    const { command, error } = await parseOnAgentComputer(['claude-code', '--owner-decisions']);

    expect(error).toBeUndefined();
    expect(command?.attendance).toEqual({ kind: 'given', attendance: 'unattended' });
    expect(command?.scopes).toEqual(matching.arrayContaining(ownerDecisionScopeNames));
  });

  it('sets every client up as unattended, so its credential never holds the card scope', async () => {
    const { command, error } = await parseOnAgentComputer(['claude-code']);
    expect(error).toBeUndefined();
    expect(command?.attendance).toEqual({
      kind: 'given',
      attendance: 'unattended',
    });
    if (command === undefined) throw new Error('no command was prepared');

    const setup = await setUp({
      ...command,
      credentialFile: commandFor('claude-code').credentialFile,
    });
    const issued = record(
      record(
        setup.daemon.invoked.find((call) => call.operationId === 'authority.control-change.create')
          ?.input,
      )?.proposal,
    )?.scopes;

    expect(setup.exitCode, setup.stderr).toBe(0);
    expect(issued).toEqual(
      agentClientScopes.filter((scope) => scope !== 'actions:approve-on-card'),
    );
    expect(setup.stderr).toContain('a card answer from it decides nothing');
  });

  it('grants messaging:read by default, so the agent can read relay and phone status with --credential', async () => {
    const { command } = await parseOnAgentComputer(['codex']);
    expect(command?.scopes).toContain('messaging:read');
  });

  it('keeps a narrowed --scope in the setup advice it prints, so following it never grants messaging:read', async () => {
    const narrowed = agentClientDefaultScopes.filter(
      (scope) => scope !== 'actions:approve-on-card',
    );
    const { command } = await parseOnAgentComputer(['codex', '--scope', ...narrowed]);
    if (command === undefined) throw new Error('no command was prepared');
    const setup = await setUp({ ...command, credentialFile: commandFor('codex').credentialFile });
    const advised = [...setup.stderr.matchAll(/[Rr]un stendar mcp setup (.+?) again/gu)].map(
      (match) => adviceWords(match[1]),
    );

    expect(advised).not.toEqual([]);
    for (const words of advised) {
      expect((await parseOnAgentComputer(words)).command?.scopes).toEqual(narrowed);
    }
  });

  it.each([[['--watched']], [['--scope', 'actions:approve-on-card']]])(
    'refuses %j before it issues anything',
    async (flags) => {
      const { command, error } = await parseOnAgentComputer(['codex', ...flags]);
      expect(command).toBeUndefined();
      expect(error).toContain(
        "On the agent's own computer profile, every AI client is set up as unattended and never holds actions:approve-on-card",
      );
    },
  );
});
