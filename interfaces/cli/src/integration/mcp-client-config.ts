import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { posixCommand } from '@stendar/control/contracts/shell-words';
import { replaceStateFileSync, type StateFileSystem } from '@stendar/control/resources/state-file';
import { record, type RecordValue } from './curated-support.js';
import { errnoCodeOf } from './errno.js';

export const mcpClients = ['claude-desktop', 'claude-code', 'cursor', 'codex'] as const;

export type McpClient = (typeof mcpClients)[number];

export const mcpServerName = 'stendar';

export const mcpClientNames: Readonly<Record<McpClient, string>> = {
  'claude-desktop': 'Claude Desktop',
  'claude-code': 'Claude Code',
  cursor: 'Cursor',
  codex: 'Codex',
};

export interface ServerEntry {
  readonly command: string;
  readonly args: readonly string[];
}

export const cursorConfigInHome = ['.cursor', 'mcp.json'] as const;

export const claudeAddArgs = (server: ServerEntry): readonly string[] => [
  'mcp',
  'add',
  '--scope',
  'user',
  mcpServerName,
  '--',
  server.command,
  ...server.args,
];

export const codexAddArgs = (server: ServerEntry): readonly string[] => [
  'mcp',
  'add',
  mcpServerName,
  '--',
  server.command,
  ...server.args,
];

export type ClientProgram = 'claude' | 'codex';

type ProgramLookup =
  | { readonly kind: 'found'; readonly path: string }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'mount-table-unreadable' };

export type ClientRun = (
  | {
      readonly kind: 'exited';
      readonly code: number;
      readonly stdout: string;
      readonly stderr: string;
    }
  | { readonly kind: 'failed'; readonly message: string }
) & { readonly notStopped?: string };

interface LeftRunning {
  readonly notStopped?: readonly string[];
}

export interface McpClientHost {
  readonly claudeCodeConfig: string;
  readonly cursorConfig: string;
  readonly files: StateFileSystem;
  readonly locate: (program: ClientProgram) => ProgramLookup;
  readonly run: (file: string, args: readonly string[]) => Promise<ClientRun>;
}

type PrintReason = 'print-only' | 'other-account' | 'ssh' | 'windows-app' | 'config-path-unknown';

export type ClientConfigFailure =
  | 'client-not-found'
  | 'config-unreadable'
  | 'client-command-failed'
  | 'config-unwritable'
  | 'not-confirmed';

type WritableClient = Exclude<McpClient, 'claude-desktop'>;

export type ClientConfigPlan =
  | { readonly kind: 'write'; readonly client: WritableClient; readonly server: ServerEntry }
  | { readonly kind: 'print'; readonly reason: PrintReason };

interface Refusal {
  readonly kind: 'refused';
  readonly reason: ClientConfigFailure;
  readonly message: string;
}

export type ClientConfigCheck = ({ readonly kind: 'ready' } | Refusal) & LeftRunning;

type WriteRoute =
  | { readonly kind: 'file'; readonly file: string; readonly backup?: string }
  | { readonly kind: 'client-command'; readonly program: string };

type Change =
  | { readonly change: 'added' }
  | { readonly change: 'updated'; readonly previous: unknown }
  | { readonly change: 'unchanged' };

type NotWritten = {
  readonly kind: 'not-written';
  readonly reason: ClientConfigFailure;
  readonly message: string;
  readonly previous?: unknown;
};

export type ClientConfigOutcome = (
  | ({ readonly kind: 'written'; readonly via: WriteRoute } & Change)
  | { readonly kind: 'printed'; readonly reason: PrintReason }
  | NotWritten
) &
  LeftRunning;

type Placement = Extract<ClientConfigPlan, { readonly kind: 'print' }> | WritableClient;

const placements: Readonly<Record<McpClient, Readonly<Record<'linux' | 'wsl', Placement>>>> = {
  'claude-code': { linux: 'claude-code', wsl: 'claude-code' },
  codex: { linux: 'codex', wsl: 'codex' },
  cursor: { linux: 'cursor', wsl: { kind: 'print', reason: 'windows-app' } },
  'claude-desktop': {
    linux: { kind: 'print', reason: 'config-path-unknown' },
    wsl: { kind: 'print', reason: 'windows-app' },
  },
};

const printed = (reason: PrintReason): ClientConfigPlan => ({ kind: 'print', reason });

export const planClientConfig = (input: {
  readonly client: McpClient;
  readonly printOnly: boolean;
  readonly ssh: boolean;
  readonly ownAccount: boolean;
  readonly host: 'linux' | 'wsl';
  readonly server: ServerEntry;
}): ClientConfigPlan => {
  if (input.printOnly) return printed('print-only');
  if (input.ssh) return printed('ssh');
  if (!input.ownAccount) return printed('other-account');
  const placement = placements[input.client][input.host];
  return typeof placement === 'string'
    ? { kind: 'write', client: placement, server: input.server }
    : placement;
};

const refused = (reason: ClientConfigFailure, message: string): Refusal => ({
  kind: 'refused',
  reason,
  message,
});

const notWritten = (refusal: Omit<Refusal, 'kind'>): NotWritten => ({
  kind: 'not-written',
  reason: refusal.reason,
  message: refusal.message,
});

const causeText = (cause: unknown): string =>
  errnoCodeOf(cause) ?? (cause instanceof Error ? cause.message : String(cause));

const sameServer = (entry: unknown, server: ServerEntry): boolean => {
  const source = record(entry);
  return (
    source !== undefined &&
    source.command === server.command &&
    isDeepStrictEqual(source.args, [...server.args])
  );
};

const cursorStarts = (entry: unknown, server: ServerEntry): boolean =>
  sameServer(entry, server) && record(entry)?.disabled !== true;

const changeFrom = (current: CurrentEntry): Change =>
  current.kind === 'present' ? { change: 'updated', previous: current.entry } : { change: 'added' };

type CurrentEntry =
  | { readonly kind: 'absent' }
  | { readonly kind: 'present'; readonly entry: unknown };

interface ServersFile {
  readonly kind: 'file';
  readonly bytes: Buffer | undefined;
  readonly mode: number;
  readonly document: RecordValue;
  readonly servers: RecordValue;
  readonly current: CurrentEntry;
}

const absentFile: ServersFile = {
  kind: 'file',
  bytes: undefined,
  mode: 0o600,
  document: {},
  servers: {},
  current: { kind: 'absent' },
};

const readServersFile = (file: string): ServersFile | Refusal => {
  let bytes: Buffer;
  let mode: number;
  try {
    bytes = readFileSync(file);
    mode = statSync(file).mode & 0o777;
  } catch (cause) {
    return errnoCodeOf(cause) === 'ENOENT'
      ? absentFile
      : refused('config-unreadable', `${file} could not be read (${causeText(cause)}).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (cause) {
    return refused(
      'config-unreadable',
      `${file} is not valid JSON (${causeText(cause)}). Fix the file, or move it aside.`,
    );
  }
  const document = record(parsed);
  if (document === undefined) {
    return refused('config-unreadable', `The top level of ${file} is not a JSON object.`);
  }
  const servers = document.mcpServers === undefined ? {} : record(document.mcpServers);
  if (servers === undefined) {
    return refused('config-unreadable', `mcpServers in ${file} is not a JSON object.`);
  }
  return {
    kind: 'file',
    bytes,
    mode,
    document,
    servers,
    current: Object.hasOwn(servers, mcpServerName)
      ? { kind: 'present', entry: servers[mcpServerName] }
      : { kind: 'absent' },
  };
};

const linkTarget = (file: string): { readonly kind: 'target'; readonly path: string } | Refusal => {
  try {
    if (!lstatSync(file).isSymbolicLink()) return { kind: 'target', path: file };
  } catch (cause) {
    return errnoCodeOf(cause) === 'ENOENT'
      ? { kind: 'target', path: file }
      : refused('config-unreadable', `${file} could not be read (${causeText(cause)}).`);
  }
  try {
    return { kind: 'target', path: realpathSync(file) };
  } catch (cause) {
    return refused(
      'config-unreadable',
      `${file} is a symbolic link to a file that cannot be read (${causeText(cause)}). Point the link at a file, or remove it.`,
    );
  }
};

const readCursor = (host: McpClientHost) => {
  const target = linkTarget(host.cursorConfig);
  if (target.kind === 'refused') return target;
  const file = readServersFile(target.path);
  return file.kind === 'refused' ? file : { ...file, path: target.path };
};

const unwritable = (message: string): NotWritten => ({
  kind: 'not-written',
  reason: 'config-unwritable',
  message,
});

const writeCursor = (host: McpClientHost, server: ServerEntry): ClientConfigOutcome => {
  const read = readCursor(host);
  if (read.kind === 'refused') return notWritten(read);
  const file = read.path;
  if (read.current.kind === 'present' && cursorStarts(read.current.entry, server)) {
    return { kind: 'written', via: { kind: 'file', file }, change: 'unchanged' };
  }
  let backup: string | undefined;
  if (read.bytes === undefined) {
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    } catch (cause) {
      return unwritable(`${path.dirname(file)} could not be created (${causeText(cause)}).`);
    }
  } else {
    backup = `${file}.stendar-backup`;
    const copied = replaceStateFileSync(
      { path: backup, contents: read.bytes, mode: read.mode },
      host.files,
    );
    if (copied.kind === 'not-replaced') {
      return unwritable(
        `${file} could not be copied to ${backup} (${causeText(copied.cause)}), so Stendar left it unchanged.`,
      );
    }
  }
  const next = {
    ...read.document,
    mcpServers: {
      ...read.servers,
      [mcpServerName]: { command: server.command, args: [...server.args] },
    },
  };
  const written = replaceStateFileSync(
    { path: file, contents: `${JSON.stringify(next, null, 2)}\n`, mode: read.mode },
    host.files,
  );
  if (written.kind === 'not-replaced') {
    return unwritable(`${file} could not be written (${causeText(written.cause)}).`);
  }
  const confirmed = readServersFile(file);
  if (confirmed.kind === 'refused') {
    return {
      kind: 'not-written',
      reason: 'not-confirmed',
      message: `Stendar wrote ${file}, but could not read the entry back: ${sentence(confirmed.message)}`,
    };
  }
  if (confirmed.current.kind !== 'present' || !cursorStarts(confirmed.current.entry, server)) {
    return {
      kind: 'not-written',
      reason: 'not-confirmed',
      message: `${file} did not hold the new stendar entry when Stendar read it back.`,
    };
  }
  return {
    kind: 'written',
    via: { kind: 'file', file, ...(backup === undefined ? {} : { backup }) },
    ...changeFrom(read.current),
  };
};

const sentence = (text: string): string => (/[.!?]$/u.test(text) ? text : `${text}.`);

const clipped = (output: string): string => {
  const trimmed = output.trim();
  return trimmed.length > 2000 ? `${trimmed.slice(0, 2000)}...` : trimmed;
};

const runClient = async (
  host: McpClientHost,
  program: string,
  args: readonly string[],
): Promise<Extract<ClientRun, { readonly kind: 'exited' }> | Refusal> => {
  const run = await host.run(program, args);
  const command = posixCommand([program, ...args]);
  if (run.kind === 'failed') {
    return refused('client-command-failed', `${command} failed: ${run.message}`);
  }
  return run;
};

const exitFailure = (
  program: string,
  args: readonly string[],
  run: Extract<ClientRun, { readonly kind: 'exited' }>,
): Refusal =>
  refused(
    'client-command-failed',
    `${posixCommand([program, ...args])} exited ${String(run.code)}: ${clipped(run.stderr.length > 0 ? run.stderr : run.stdout)}`,
  );

const located = (
  host: McpClientHost,
  program: ClientProgram,
  client: WritableClient,
): Extract<ProgramLookup, { readonly kind: 'found' }> | Refusal => {
  const found = host.locate(program);
  switch (found.kind) {
    case 'found':
      return found;
    case 'not-found':
      return refused(
        'client-not-found',
        `Stendar found no ${program} command on PATH. Install ${mcpClientNames[client]}, or add the folder that holds ${program} to PATH.`,
      );
    case 'mount-table-unreadable':
      return refused(
        'client-not-found',
        `Stendar could not read the mount table, which it needs under WSL to skip the folders on PATH that are on a Windows drive, so it ran no ${program} command.`,
      );
  }
};

type Ran = { readonly kind: 'ran' } | Refusal;

const ranCleanly = async (
  host: McpClientHost,
  program: string,
  args: readonly string[],
): Promise<Ran> => {
  const run = await runClient(host, program, args);
  if (run.kind === 'refused') return run;
  return run.code === 0 ? { kind: 'ran' } : exitFailure(program, args, run);
};

const claudeRemove = ['mcp', 'remove', '--scope', 'user', mcpServerName];

const claudeAddJsonArgs = (entry: unknown): readonly string[] => [
  'mcp',
  'add-json',
  '--scope',
  'user',
  mcpServerName,
  JSON.stringify(entry),
];

const holds = (current: CurrentEntry, matches: (entry: unknown) => boolean): boolean =>
  current.kind === 'present' && matches(current.entry);

const heldPrevious = 'The result holds the old entry as clientConfig.previous.';

const keepingPrevious = (failure: Refusal, current: CurrentEntry): NotWritten =>
  current.kind === 'present'
    ? {
        ...notWritten(failure),
        message: `${sentence(failure.message)} ${heldPrevious}`,
        previous: current.entry,
      }
    : notWritten(failure);

const unreadBack = (
  ran: Ran,
  command: string,
  unread: Refusal,
  current: CurrentEntry,
): NotWritten =>
  keepingPrevious(
    refused(
      ran.kind === 'refused' ? ran.reason : 'not-confirmed',
      `${ran.kind === 'refused' ? sentence(ran.message) : `${command} exited 0.`} Stendar could not read the entry back: ${unread.message}`,
    ),
    current,
  );

const ranInOrder = async (
  host: McpClientHost,
  program: string,
  commands: readonly (readonly string[])[],
): Promise<Ran> => {
  for (const args of commands) {
    const ran = await ranCleanly(host, program, args);
    if (ran.kind === 'refused') return ran;
  }
  return { kind: 'ran' };
};

const restoreClaudeEntry = async (
  host: McpClientHost,
  program: string,
  previous: unknown,
  failure: Refusal,
): Promise<NotWritten> => {
  const restored = await ranCleanly(host, program, claudeAddJsonArgs(previous));
  const after = readServersFile(host.claudeCodeConfig);
  const gone = `${sentence(failure.message)} When Stendar read ${host.claudeCodeConfig} again, the old stendar entry was gone`;
  const tried = restored.kind === 'refused' ? ` (${restored.message})` : '';
  const kept = (message: string): NotWritten => ({
    kind: 'not-written',
    reason: failure.reason,
    message,
    previous,
  });
  if (after.kind === 'refused') {
    return kept(
      `${gone}, and Stendar ${restored.kind === 'ran' ? 'ran' : 'tried'} claude mcp add-json to put it back${tried}. Stendar could not read the entry back: ${sentence(after.message)} ${heldPrevious}`,
    );
  }
  return kept(
    holds(after.current, (entry) => isDeepStrictEqual(entry, previous))
      ? `${gone}, so Stendar put it back as it was.`
      : `${gone}, and Stendar could not put it back${tried}. ${heldPrevious}`,
  );
};

const writeClaudeCode = async (
  host: McpClientHost,
  server: ServerEntry,
): Promise<ClientConfigOutcome> => {
  const program = located(host, 'claude', 'claude-code');
  if (program.kind === 'refused') return notWritten(program);
  const read = readServersFile(host.claudeCodeConfig);
  if (read.kind === 'refused') return notWritten(read);
  const via: WriteRoute = { kind: 'client-command', program: program.path };
  const { current } = read;
  if (current.kind === 'present' && sameServer(current.entry, server)) {
    return { kind: 'written', via, change: 'unchanged' };
  }
  const add = claudeAddArgs(server);
  const ran = await ranInOrder(
    host,
    program.path,
    current.kind === 'present' ? [claudeRemove, add] : [add],
  );
  const after = readServersFile(host.claudeCodeConfig);
  if (after.kind === 'refused') return unreadBack(ran, 'claude mcp add', after, current);
  if (holds(after.current, (entry) => sameServer(entry, server))) {
    return { kind: 'written', via, ...changeFrom(current) };
  }
  const failure =
    ran.kind === 'refused'
      ? ran
      : refused(
          'not-confirmed',
          `claude mcp add exited 0, but ${host.claudeCodeConfig} did not hold the new stendar entry when Stendar read it back.`,
        );
  if (
    current.kind === 'absent' ||
    holds(after.current, (entry) => isDeepStrictEqual(entry, current.entry))
  ) {
    return notWritten(failure);
  }
  return restoreClaudeEntry(host, program.path, current.entry, failure);
};

const codexGet = ['mcp', 'get', mcpServerName, '--json'];

const codexConfigError = /failed to load|TOML parse error/u;

type CodexRead = { readonly kind: 'read'; readonly current: CurrentEntry } | Refusal;

const readCodex = async (host: McpClientHost, program: string): Promise<CodexRead> => {
  const run = await runClient(host, program, codexGet);
  if (run.kind === 'refused') return run;
  if (run.code !== 0) {
    if (run.stderr.includes(`No MCP server named '${mcpServerName}'`)) {
      return { kind: 'read', current: { kind: 'absent' } };
    }
    const failure = exitFailure(program, codexGet, run);
    return codexConfigError.test(`${run.stderr}\n${run.stdout}`)
      ? { ...failure, reason: 'config-unreadable' }
      : failure;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(run.stdout);
  } catch {
    return refused(
      'client-command-failed',
      `${posixCommand([program, ...codexGet])} exited 0 but printed no JSON entry: ${clipped(run.stdout)}`,
    );
  }
  return { kind: 'read', current: { kind: 'present', entry: parsed } };
};

const codexStarts = (current: CurrentEntry, server: ServerEntry): boolean => {
  const entry = current.kind === 'present' ? record(current.entry) : undefined;
  return entry !== undefined && entry.enabled !== false && sameServer(entry.transport, server);
};

const writeCodex = async (
  host: McpClientHost,
  server: ServerEntry,
): Promise<ClientConfigOutcome> => {
  const program = located(host, 'codex', 'codex');
  if (program.kind === 'refused') return notWritten(program);
  const read = await readCodex(host, program.path);
  if (read.kind === 'refused') return notWritten(read);
  const via: WriteRoute = { kind: 'client-command', program: program.path };
  if (codexStarts(read.current, server)) {
    return { kind: 'written', via, change: 'unchanged' };
  }
  const added = await ranCleanly(host, program.path, codexAddArgs(server));
  const confirmed = await readCodex(host, program.path);
  if (confirmed.kind === 'refused') {
    return unreadBack(added, 'codex mcp add', confirmed, read.current);
  }
  if (codexStarts(confirmed.current, server)) {
    return { kind: 'written', via, ...changeFrom(read.current) };
  }
  const failure =
    added.kind === 'refused'
      ? added
      : refused(
          'not-confirmed',
          'codex mcp add exited 0, but codex mcp get did not show the new stendar entry.',
        );
  return keepingPrevious(failure, read.current);
};

interface ClientWriter {
  readonly check: (host: McpClientHost) => Promise<ClientConfigCheck>;
  readonly write: (host: McpClientHost, server: ServerEntry) => Promise<ClientConfigOutcome>;
}

const ready: ClientConfigCheck = { kind: 'ready' };

const checkClaudeCode = (host: McpClientHost): ClientConfigCheck => {
  const program = located(host, 'claude', 'claude-code');
  if (program.kind === 'refused') return program;
  const read = readServersFile(host.claudeCodeConfig);
  return read.kind === 'refused' ? read : ready;
};

const checkCursor = (host: McpClientHost): ClientConfigCheck => {
  const read = readCursor(host);
  return read.kind === 'refused' ? read : ready;
};

const writers: Readonly<Record<WritableClient, ClientWriter>> = {
  'claude-code': {
    check: (host) => Promise.resolve(checkClaudeCode(host)),
    write: writeClaudeCode,
  },
  codex: {
    check: async (host) => {
      const program = located(host, 'codex', 'codex');
      if (program.kind === 'refused') return program;
      const read = await readCodex(host, program.path);
      return read.kind === 'refused' ? read : ready;
    },
    write: writeCodex,
  },
  cursor: {
    check: (host) => Promise.resolve(checkCursor(host)),
    write: (host, server) => Promise.resolve(writeCursor(host, server)),
  },
};

export const addLeftRunning = <Result extends LeftRunning>(
  result: Result,
  { notStopped = [] }: LeftRunning,
): Result =>
  notStopped.length === 0
    ? result
    : { ...result, notStopped: [...notStopped, ...(result.notStopped ?? [])] };

const recordingLeftRunning = async <Result extends LeftRunning>(
  host: McpClientHost,
  work: (host: McpClientHost) => Promise<Result>,
): Promise<Result> => {
  const notStopped: string[] = [];
  const result = await work({
    ...host,
    run: async (file, args) => {
      const run = await host.run(file, args);
      if (run.notStopped !== undefined) notStopped.push(run.notStopped);
      return run;
    },
  });
  return addLeftRunning(result, { notStopped });
};

export const checkClientConfig = async (
  plan: ClientConfigPlan,
  host: McpClientHost,
): Promise<ClientConfigCheck> =>
  plan.kind === 'print' ? ready : recordingLeftRunning(host, writers[plan.client].check);

export const applyClientConfig = async (
  plan: ClientConfigPlan,
  host: McpClientHost,
): Promise<ClientConfigOutcome> =>
  plan.kind === 'print'
    ? { kind: 'printed', reason: plan.reason }
    : recordingLeftRunning(host, (observed) => writers[plan.client].write(observed, plan.server));

export const clientConfigFailureCodes: Readonly<Record<ClientConfigFailure, string>> = {
  'client-not-found': 'MCP_CLIENT_NOT_FOUND',
  'config-unreadable': 'MCP_CLIENT_CONFIG_UNREADABLE',
  'client-command-failed': 'MCP_CLIENT_COMMAND_FAILED',
  'config-unwritable': 'MCP_CLIENT_CONFIG_UNWRITABLE',
  'not-confirmed': 'MCP_CLIENT_CONFIG_NOT_CONFIRMED',
};

const clientChecks: Readonly<Record<McpClient, string>> = {
  'claude-code': 'Check it with: claude mcp list',
  codex: 'Check it with: codex mcp list',
  cursor: 'Restart Cursor, or reload its MCP servers, to start the server.',
  'claude-desktop': 'Restart Claude Desktop to start the server.',
};

const printReasons = (client: McpClient): Readonly<Record<PrintReason, string>> => ({
  'print-only': '--print-only was given, so Stendar changed no AI client file.',
  'other-account':
    'The credential is for another account, and Stendar changes no AI client file in another account.',
  ssh: 'The client runs on another computer, so Stendar changed no AI client file and no SSH file.',
  'windows-app': `${mcpClientNames[client]} runs on Windows, outside WSL, so Stendar cannot change its configuration from here.`,
  'config-path-unknown':
    'Anthropic documents no Claude Desktop configuration file on Linux, so Stendar changed none.',
});

const writtenSummary = (
  client: McpClient,
  written: Extract<ClientConfigOutcome, { readonly kind: 'written' }>,
): string => {
  const { via } = written;
  const where = via.kind === 'file' ? via.file : mcpClientNames[client];
  const using = via.kind === 'client-command' ? ` with ${via.program}` : '';
  const backup =
    via.kind === 'file' && via.backup !== undefined
      ? ` It kept the file as it was at ${via.backup}.`
      : '';
  switch (written.change) {
    case 'added':
      return `Added the stendar entry to ${where}${using}.${backup}`;
    case 'updated':
      return `Replaced the stendar entry in ${where}${using}. The result holds the old entry as clientConfig.previous.${backup}`;
    case 'unchanged':
      return `${where} already has this stendar entry, so Stendar left it as it was.`;
  }
};

export const leftRunningLines = (
  client: McpClient,
  { notStopped = [] }: LeftRunning,
): readonly string[] =>
  notStopped.map(
    (message) =>
      `Stendar could not stop everything a ${mcpClientNames[client]} command started: ${message}.`,
  );

export const clientConfigSummary = (
  client: McpClient,
  outcome: ClientConfigOutcome,
): readonly string[] => {
  switch (outcome.kind) {
    case 'written':
      return [writtenSummary(client, outcome), clientChecks[client]];
    case 'printed':
      return [printReasons(client)[outcome.reason], 'Add the stendar entry yourself:'];
    case 'not-written':
      return [
        `Stendar could not ${outcome.reason === 'not-confirmed' ? 'confirm' : 'add'} the stendar entry ${outcome.reason === 'not-confirmed' ? 'in' : 'to'} ${mcpClientNames[client]}. ${outcome.message}`,
        'The credential is in place. Add the stendar entry yourself:',
      ];
  }
};
