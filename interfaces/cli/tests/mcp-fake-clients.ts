import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { nodeStateFileSystem, type StateFileSystem } from '@stendar/control/resources/state-file';
import { record } from '../src/integration/curated-support.js';
import type {
  ClientProgram,
  ClientRun,
  McpClientHost,
} from '../src/integration/mcp-client-config.js';

interface ClientCall {
  readonly program: string;
  readonly file: string;
  readonly args: readonly string[];
}

export interface FakeClientOptions {
  readonly missing?: readonly ClientProgram[];
  readonly codexEntry?: unknown;
  readonly codexConfigBroken?: boolean;
  readonly answer?: (call: ClientCall) => ClientRun | undefined;
  readonly finish?: (call: ClientCall, ran: ClientRun) => ClientRun;
  readonly onRun?: (call: ClientCall) => void;
  readonly files?: StateFileSystem;
}

export interface FakeClients {
  readonly host: McpClientHost;
  readonly calls: readonly ClientCall[];
  readonly bin: string;
  readonly codexEntry: () => unknown;
}

const exited = (code: number, stdout: string, stderr: string): ClientRun => ({
  kind: 'exited',
  code,
  stdout,
  stderr,
});

const readJson = (file: string): Readonly<Record<string, unknown>> | 'broken' => {
  if (!existsSync(file)) return {};
  try {
    return record(JSON.parse(readFileSync(file, 'utf8'))) ?? 'broken';
  } catch {
    return 'broken';
  }
};

const fakeClaude = (file: string, args: readonly string[]): ClientRun => {
  mkdirSync(dirname(file), { recursive: true });
  const document = readJson(file);
  if (document === 'broken') return exited(1, '', `Configuration error in ${file}`);
  const servers = record(document.mcpServers) ?? {};
  const [, verb, , , name, , command, ...rest] = args;
  if (verb === 'remove' && name !== undefined) {
    if (!Object.hasOwn(servers, name)) {
      return exited(1, '', `No MCP server named ${name} in user scope`);
    }
    const kept = Object.fromEntries(Object.entries(servers).filter(([key]) => key !== name));
    writeFileSync(file, JSON.stringify({ ...document, mcpServers: kept }, null, 2));
    return exited(0, `Removed MCP server ${name} from user config`, '');
  }
  const added = (entry: unknown): ClientRun => {
    if (name === undefined) return exited(1, '', 'missing server name');
    if (Object.hasOwn(servers, name)) {
      return exited(1, '', `MCP server ${name} already exists in user config`);
    }
    writeFileSync(
      file,
      JSON.stringify({ ...document, mcpServers: { ...servers, [name]: entry } }, null, 2),
    );
    return exited(0, `Added stdio MCP server ${name} to user config`, '');
  };
  if (verb === 'add' && command !== undefined) {
    return added({ type: 'stdio', command, args: rest, env: {} });
  }
  if (verb === 'add-json' && args[5] !== undefined) {
    return added(JSON.parse(args[5]));
  }
  return exited(1, '', `unexpected claude arguments: ${args.join(' ')}`);
};

export const codexGetJson = (command: string, args: readonly string[]) => ({
  name: 'stendar',
  enabled: true,
  transport: { type: 'stdio', command, args, env: null },
});

export const fakeClients = (root: string, options: FakeClientOptions = {}): FakeClients => {
  const calls: ClientCall[] = [];
  const bin = join(root, 'client-bin');
  const claudeCodeConfig = join(root, 'claude-home', '.claude.json');
  let codexEntry = options.codexEntry;
  const fakeCodex = (args: readonly string[]): ClientRun => {
    if (options.codexConfigBroken === true) {
      return exited(
        1,
        '',
        'Error: failed to load bootstrap configuration\n\nCaused by:\n    TOML parse error at line 4, column 11',
      );
    }
    const [, verb, name, separator, command, ...rest] = args;
    if (verb === 'get' && name === 'stendar') {
      return codexEntry === undefined
        ? exited(1, '', "Error: No MCP server named 'stendar' found.")
        : exited(0, JSON.stringify(codexEntry, null, 2), '');
    }
    if (verb === 'add' && name === 'stendar' && separator === '--' && command !== undefined) {
      codexEntry = codexGetJson(command, rest);
      return exited(0, "Added global MCP server 'stendar'.", '');
    }
    return exited(1, '', `unexpected codex arguments: ${args.join(' ')}`);
  };
  const host: McpClientHost = {
    claudeCodeConfig,
    cursorConfig: join(root, 'cursor-home', '.cursor', 'mcp.json'),
    files: options.files ?? nodeStateFileSystem,
    locate: (program) =>
      options.missing?.includes(program) === true
        ? { kind: 'not-found' }
        : { kind: 'found', path: join(bin, program) },
    run: async (file, args) => {
      const call = { program: basename(file), file, args };
      calls.push(call);
      options.onRun?.(call);
      const answered = options.answer?.(call);
      if (answered !== undefined) return answered;
      const ran = call.program === 'claude' ? fakeClaude(claudeCodeConfig, args) : fakeCodex(args);
      return options.finish === undefined ? ran : options.finish(call, ran);
    },
  };
  return { host, calls, bin, codexEntry: () => codexEntry };
};
