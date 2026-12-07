import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nodeStateFileSystem, type StateFileSystem } from '@stendar/control/resources/state-file';
import {
  applyClientConfig,
  checkClientConfig,
  clientConfigSummary,
  planClientConfig,
  type ClientConfigPlan,
  type ClientRun,
  type McpClient,
} from '../src/integration/mcp-client-config.js';
import { codexGetJson, fakeClients } from './mcp-fake-clients.js';
import { matching } from '../../../tests/matchers.js';

const launcher = '/home/ada/.local/bin/stendar-mcp-stdio';
const serverFor = (name: string) => ({ command: launcher, args: ['--credential', name] });

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stendar-mcp-client-config-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const writePlan = (client: McpClient, name: string = client): ClientConfigPlan =>
  planClientConfig({
    client,
    printOnly: false,
    ssh: false,
    ownAccount: true,
    host: 'linux',
    server: serverFor(name),
  });

const writeJson = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 4)}\n`, { mode: 0o644 });
};

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

const overdue: ClientRun = { kind: 'failed', message: 'it did not finish within 30 seconds' };

describe('planning where the stendar entry goes', () => {
  const plan = (overrides: Partial<Parameters<typeof planClientConfig>[0]>) =>
    planClientConfig({
      client: 'claude-code',
      printOnly: false,
      ssh: false,
      ownAccount: true,
      host: 'linux',
      server: serverFor('claude-code'),
      ...overrides,
    });

  it('prints for --print-only, for a client on another computer, and for a client in another account', () => {
    expect(plan({ printOnly: true, ssh: true, ownAccount: false })).toEqual({
      kind: 'print',
      reason: 'print-only',
    });
    expect(plan({ ssh: true, ownAccount: false })).toEqual({ kind: 'print', reason: 'ssh' });
    expect(plan({ ownAccount: false })).toEqual({ kind: 'print', reason: 'other-account' });
  });
});

describe('the stendar entry in Cursor', () => {
  const cursorFile = () => fakeClients(root).host.cursorConfig;

  it('creates the folder and an owner-only mcp.json that holds only the stendar entry', async () => {
    const { host } = fakeClients(root);

    const outcome = await applyClientConfig(writePlan('cursor'), host);

    expect(outcome).toEqual({
      kind: 'written',
      change: 'added',
      via: { kind: 'file', file: host.cursorConfig },
    });
    expect(readFileSync(host.cursorConfig, 'utf8')).toBe(
      `${JSON.stringify({ mcpServers: { stendar: serverFor('cursor') } }, null, 2)}\n`,
    );
    expect(statSync(host.cursorConfig).mode & 0o777).toBe(0o600);
  });

  it('sets only mcpServers.stendar, keeps every other key and entry, and keeps a copy of the file it changed', async () => {
    const before = {
      theme: 'dark',
      mcpServers: { github: { command: '/usr/bin/gh-mcp', args: [], env: { TOKEN: 'x' } } },
    };
    writeJson(cursorFile(), before);
    const original = readFileSync(cursorFile(), 'utf8');

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root).host);

    expect(readJson(cursorFile())).toEqual({
      theme: 'dark',
      mcpServers: { ...before.mcpServers, stendar: serverFor('cursor') },
    });
    expect(readFileSync(`${cursorFile()}.stendar-backup`, 'utf8')).toBe(original);
    expect(statSync(cursorFile()).mode & 0o777).toBe(0o644);
    expect(outcome).toEqual({
      kind: 'written',
      change: 'added',
      via: { kind: 'file', file: cursorFile(), backup: `${cursorFile()}.stendar-backup` },
    });
  });

  it('replaces a different stendar entry and reports the old one so it can be restored', async () => {
    const old = { command: '/opt/old/stendar-mcp-stdio', args: ['--credential', 'cursor'] };
    writeJson(cursorFile(), { mcpServers: { stendar: old } });

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root).host);

    expect(outcome).toMatchObject({ kind: 'written', change: 'updated', previous: old });
    expect(readJson(cursorFile())).toEqual({ mcpServers: { stendar: serverFor('cursor') } });
  });

  it('leaves the file and its backup untouched when the stendar entry already starts the same server', async () => {
    writeJson(cursorFile(), {
      mcpServers: { stendar: { ...serverFor('cursor'), env: {} }, other: { command: '/x' } },
    });
    const original = readFileSync(cursorFile(), 'utf8');
    const modified = statSync(cursorFile()).mtimeMs;

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root).host);

    expect(outcome).toEqual({
      kind: 'written',
      change: 'unchanged',
      via: { kind: 'file', file: cursorFile() },
    });
    expect(readFileSync(cursorFile(), 'utf8')).toBe(original);
    expect(statSync(cursorFile()).mtimeMs).toBe(modified);
    expect(existsSync(`${cursorFile()}.stendar-backup`)).toBe(false);
  });

  it('rewrites a stendar entry that starts the same server but is turned off', async () => {
    const off = { ...serverFor('cursor'), disabled: true };
    writeJson(cursorFile(), { mcpServers: { stendar: off } });

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root).host);

    expect(outcome).toMatchObject({ kind: 'written', change: 'updated', previous: off });
    expect(readJson(cursorFile())).toEqual({ mcpServers: { stendar: serverFor('cursor') } });
  });

  it('converges: a second run after a write changes nothing', async () => {
    writeJson(cursorFile(), { mcpServers: { other: { command: '/x' } } });
    const { host } = fakeClients(root);

    await applyClientConfig(writePlan('cursor'), host);
    const written = readFileSync(cursorFile(), 'utf8');
    const second = await applyClientConfig(writePlan('cursor'), host);

    expect(second).toMatchObject({ kind: 'written', change: 'unchanged' });
    expect(readFileSync(cursorFile(), 'utf8')).toBe(written);
  });

  it.each([
    ['not JSON', '{"mcpServers": {', 'is not valid JSON'],
    ['a JSON array', '[]', 'The top level of'],
    ['mcpServers that is not an object', '{"mcpServers": []}', 'mcpServers in'],
  ])(
    'refuses a file that is %s, names the file and what is wrong, and changes nothing',
    async (_label, contents, problem) => {
      mkdirSync(dirname(cursorFile()), { recursive: true });
      writeFileSync(cursorFile(), contents);
      const { host } = fakeClients(root);

      const checked = await checkClientConfig(writePlan('cursor'), host);
      const applied = await applyClientConfig(writePlan('cursor'), host);

      expect(checked).toMatchObject({ kind: 'refused', reason: 'config-unreadable' });
      expect(checked.kind === 'refused' ? checked.message : '').toContain(problem);
      expect(checked.kind === 'refused' ? checked.message : '').toContain(cursorFile());
      expect(applied).toMatchObject({ kind: 'not-written', reason: 'config-unreadable' });
      expect(readFileSync(cursorFile(), 'utf8')).toBe(contents);
      expect(existsSync(`${cursorFile()}.stendar-backup`)).toBe(false);
    },
  );

  it('writes through a symbolic link to its target and keeps the link', async () => {
    const target = join(root, 'dotfiles', 'cursor-mcp.json');
    writeJson(target, { mcpServers: {} });
    mkdirSync(dirname(cursorFile()), { recursive: true });
    symlinkSync(target, cursorFile());

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root).host);

    expect(lstatSync(cursorFile()).isSymbolicLink()).toBe(true);
    expect(readlinkSync(cursorFile())).toBe(target);
    expect(readJson(target)).toEqual({ mcpServers: { stendar: serverFor('cursor') } });
    expect(outcome).toMatchObject({
      kind: 'written',
      via: { kind: 'file', file: target, backup: `${target}.stendar-backup` },
    });
  });

  it('refuses a symbolic link to a file that does not exist instead of replacing the link', async () => {
    mkdirSync(dirname(cursorFile()), { recursive: true });
    symlinkSync(join(root, 'missing', 'mcp.json'), cursorFile());
    const { host } = fakeClients(root);

    const checked = await checkClientConfig(writePlan('cursor'), host);

    expect(checked).toMatchObject({ kind: 'refused', reason: 'config-unreadable' });
    expect(lstatSync(cursorFile()).isSymbolicLink()).toBe(true);
  });
});

describe('a Cursor change that cannot be written', () => {
  const cursorFile = () => fakeClients(root).host.cursorConfig;
  const before = { mcpServers: { github: { command: '/usr/bin/gh-mcp', args: [] } } };
  const folderHolds = () => readdirSync(dirname(cursorFile())).sort();

  it('reports config-unwritable when the .cursor folder cannot be created', async () => {
    const home = dirname(dirname(cursorFile()));
    mkdirSync(home, { recursive: true });
    symlinkSync(join(root, 'unmounted', 'dotfiles'), join(home, '.cursor'));

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root).host);

    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'config-unwritable',
      message: matching.stringContaining('could not be created'),
    });
    expect(existsSync(join(root, 'unmounted'))).toBe(false);
  });

  it('leaves the file as it was when the backup cannot be written', async () => {
    writeJson(cursorFile(), before);
    const original = readFileSync(cursorFile());
    mkdirSync(`${cursorFile()}.stendar-backup`);

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root).host);

    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'config-unwritable',
      message: matching.stringContaining('left it unchanged'),
    });
    expect(readFileSync(cursorFile())).toEqual(original);
    expect(folderHolds()).toEqual(['mcp.json', 'mcp.json.stendar-backup']);
  });

  it('keeps the file as it was, and its backup, when writing the file fails', async () => {
    writeJson(cursorFile(), before);
    const original = readFileSync(cursorFile());
    const files: StateFileSystem = {
      ...nodeStateFileSystem,
      renameSync: (from, to) => {
        if (to === cursorFile()) {
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        }
        nodeStateFileSystem.renameSync(from, to);
      },
    };

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root, { files }).host);

    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'config-unwritable',
      message: matching.stringContaining('ENOSPC'),
    });
    expect(readFileSync(cursorFile())).toEqual(original);
    expect(readFileSync(`${cursorFile()}.stendar-backup`)).toEqual(original);
    expect(folderHolds()).toEqual(['mcp.json', 'mcp.json.stendar-backup']);
  });

  it('reports not-confirmed when the file lacks the entry once written, as when Cursor rewrites it at the same moment', async () => {
    writeJson(cursorFile(), before);
    const files: StateFileSystem = {
      ...nodeStateFileSystem,
      renameSync: (from, to) => {
        nodeStateFileSystem.renameSync(from, to);
        if (to === cursorFile()) writeFileSync(to, JSON.stringify(before));
      },
    };

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root, { files }).host);

    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'not-confirmed',
      message: matching.stringContaining(cursorFile()),
    });
  });
  it('names the read failure, not a missing entry, when the written file cannot be read back', async () => {
    writeJson(cursorFile(), before);
    const files: StateFileSystem = {
      ...nodeStateFileSystem,
      renameSync: (from, to) => {
        nodeStateFileSystem.renameSync(from, to);
        if (to === cursorFile()) writeFileSync(to, '{ "mcpServers": ');
      },
    };

    const outcome = await applyClientConfig(writePlan('cursor'), fakeClients(root, { files }).host);

    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'not-confirmed',
      message: matching.stringContaining('could not read the entry back'),
    });
    expect(clientConfigSummary('cursor', outcome)[0]).toMatch(
      /^Stendar could not confirm the stendar entry in Cursor\. /u,
    );
  });
});

describe('the stendar entry in Claude Code', () => {
  const claudeAdd = (name: string) => [
    'mcp',
    'add',
    '--scope',
    'user',
    'stendar',
    '--',
    launcher,
    '--credential',
    name,
  ];

  it('adds the entry at user scope with the claude program found on PATH when none exists', async () => {
    const clients = fakeClients(root);

    const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

    expect(clients.calls).toEqual([
      { program: 'claude', file: join(clients.bin, 'claude'), args: claudeAdd('claude-code') },
    ]);
    expect(outcome).toEqual({
      kind: 'written',
      change: 'added',
      via: { kind: 'client-command', program: join(clients.bin, 'claude') },
    });
  });

  it('removes a different stendar entry first, then adds the new one, and reports the old one', async () => {
    const clients = fakeClients(root);
    const old = { type: 'stdio', command: '/old/stendar-mcp-stdio', args: [], env: {} };
    writeJson(clients.host.claudeCodeConfig, {
      numStartups: 4,
      mcpServers: { stendar: old, other: { command: '/x' } },
    });

    const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

    expect(clients.calls.map((call) => call.args)).toEqual([
      ['mcp', 'remove', '--scope', 'user', 'stendar'],
      claudeAdd('claude-code'),
    ]);
    expect(outcome).toMatchObject({ kind: 'written', change: 'updated', previous: old });
    expect(readJson(clients.host.claudeCodeConfig)).toMatchObject({
      numStartups: 4,
      mcpServers: { other: { command: '/x' }, stendar: serverFor('claude-code') },
    });
  });

  it('runs no claude command when the entry already starts the same server', async () => {
    const clients = fakeClients(root);
    writeJson(clients.host.claudeCodeConfig, {
      mcpServers: { stendar: { type: 'stdio', ...serverFor('claude-code'), env: {} } },
    });

    const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

    expect(clients.calls).toEqual([]);
    expect(outcome).toMatchObject({ kind: 'written', change: 'unchanged' });
  });

  it('refuses before anything runs when no claude program is on PATH, and names what to install', async () => {
    const clients = fakeClients(root, { missing: ['claude'] });

    const checked = await checkClientConfig(writePlan('claude-code'), clients.host);

    expect(checked).toEqual({
      kind: 'refused',
      reason: 'client-not-found',
      message: matching.stringContaining('Install Claude Code'),
    });
    expect(clients.calls).toEqual([]);
  });

  it('refuses a .claude.json that is not JSON, without running claude', async () => {
    const clients = fakeClients(root);
    mkdirSync(dirname(clients.host.claudeCodeConfig), { recursive: true });
    writeFileSync(clients.host.claudeCodeConfig, '{ "mcpServers": ');

    const checked = await checkClientConfig(writePlan('claude-code'), clients.host);

    expect(checked).toMatchObject({ kind: 'refused', reason: 'config-unreadable' });
    expect(checked.kind === 'refused' ? checked.message : '').toContain(
      clients.host.claudeCodeConfig,
    );
    expect(clients.calls).toEqual([]);
  });

  it("reports the entry as not written, with claude's message, when claude mcp add fails", async () => {
    const clients = fakeClients(root, {
      answer: (call) =>
        call.args[1] === 'add'
          ? { kind: 'exited', code: 1, stdout: '', stderr: 'Claude Code config is locked\n' }
          : undefined,
    });

    const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'client-command-failed',
      message: matching.stringContaining('Claude Code config is locked'),
    });
  });

  describe('when claude mcp add fails after setup removed a different entry', () => {
    const old = { type: 'stdio', command: '/old/stendar-mcp-stdio', args: [], env: {} };
    const addFails = (call: { readonly args: readonly string[] }) =>
      call.args[1] === 'add'
        ? { kind: 'exited' as const, code: 1, stdout: '', stderr: 'Claude Code config is locked\n' }
        : undefined;

    it('puts the old entry back with claude mcp add-json and says so', async () => {
      const clients = fakeClients(root, { answer: addFails });
      writeJson(clients.host.claudeCodeConfig, { mcpServers: { stendar: old } });

      const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

      expect(clients.calls.map((call) => call.args)).toEqual([
        ['mcp', 'remove', '--scope', 'user', 'stendar'],
        claudeAdd('claude-code'),
        ['mcp', 'add-json', '--scope', 'user', 'stendar', JSON.stringify(old)],
      ]);
      expect(readJson(clients.host.claudeCodeConfig)).toEqual({ mcpServers: { stendar: old } });
      expect(outcome).toEqual({
        kind: 'not-written',
        reason: 'client-command-failed',
        message: matching.stringContaining('put it back as it was'),
        previous: old,
      });
    });

    it('reports the old entry as removed, and holds it, when putting it back fails too', async () => {
      const clients = fakeClients(root, {
        answer: (call) =>
          call.args[1] === 'add-json'
            ? { kind: 'exited', code: 1, stdout: '', stderr: 'config is read-only\n' }
            : addFails(call),
      });
      writeJson(clients.host.claudeCodeConfig, { mcpServers: { stendar: old } });

      const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

      expect(readJson(clients.host.claudeCodeConfig)).toEqual({ mcpServers: {} });
      expect(outcome).toEqual({
        kind: 'not-written',
        reason: 'client-command-failed',
        message: matching.stringContaining('could not put it back'),
        previous: old,
      });
    });
  });

  describe('when a claude command changes .claude.json and then fails', () => {
    const old = { type: 'stdio', command: '/old/stendar-mcp-stdio', args: [], env: {} };
    const failsAfter =
      (verb: string) =>
      (call: { readonly args: readonly string[] }, ran: ClientRun): ClientRun =>
        call.args[1] === verb ? overdue : ran;

    it('puts the old entry back when claude mcp remove took it out', async () => {
      const clients = fakeClients(root, { finish: failsAfter('remove') });
      writeJson(clients.host.claudeCodeConfig, { mcpServers: { stendar: old } });

      const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

      expect(readJson(clients.host.claudeCodeConfig)).toEqual({ mcpServers: { stendar: old } });
      expect(outcome).toEqual({
        kind: 'not-written',
        reason: 'client-command-failed',
        message: matching.stringContaining('put it back as it was'),
        previous: old,
      });
    });

    it('reports the new entry as written when claude mcp add wrote it', async () => {
      const clients = fakeClients(root, { finish: failsAfter('add') });
      writeJson(clients.host.claudeCodeConfig, { mcpServers: { stendar: old } });

      const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

      expect(readJson(clients.host.claudeCodeConfig)).toEqual({
        mcpServers: { stendar: { type: 'stdio', ...serverFor('claude-code'), env: {} } },
      });
      expect(outcome).toEqual({
        kind: 'written',
        change: 'updated',
        previous: old,
        via: { kind: 'client-command', program: join(clients.bin, 'claude') },
      });
    });

    it('reports the old entry as put back when claude mcp add-json wrote it', async () => {
      const clients = fakeClients(root, {
        answer: (call) =>
          call.args[1] === 'add'
            ? { kind: 'exited', code: 1, stdout: '', stderr: 'Claude Code config is locked\n' }
            : undefined,
        finish: failsAfter('add-json'),
      });
      writeJson(clients.host.claudeCodeConfig, { mcpServers: { stendar: old } });

      const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

      expect(readJson(clients.host.claudeCodeConfig)).toEqual({ mcpServers: { stendar: old } });
      expect(outcome).toEqual({
        kind: 'not-written',
        reason: 'client-command-failed',
        message: matching.stringContaining('put it back as it was'),
        previous: old,
      });
    });
  });

  describe('when .claude.json cannot be read back', () => {
    const old = { type: 'stdio', command: '/old/stendar-mcp-stdio', args: [], env: {} };
    const breaksAfter =
      (verb: string, file: () => string) =>
      (call: { readonly args: readonly string[] }, ran: ClientRun): ClientRun => {
        if (call.args[1] === verb) writeFileSync(file(), '{ "mcpServers": ');
        return ran;
      };

    it('runs no claude mcp add-json, names the read failure, and holds the old entry after claude mcp add', async () => {
      const clients = fakeClients(root, {
        finish: breaksAfter('add', () => clients.host.claudeCodeConfig),
      });
      writeJson(clients.host.claudeCodeConfig, { mcpServers: { stendar: old } });

      const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

      expect(clients.calls.map((call) => call.args[1])).toEqual(['remove', 'add']);
      expect(outcome).toEqual({
        kind: 'not-written',
        reason: 'not-confirmed',
        message: matching.stringContaining('is not valid JSON'),
        previous: old,
      });
    });

    it('names the read failure, and holds the old entry, after claude mcp add-json', async () => {
      const clients = fakeClients(root, {
        answer: (call) =>
          call.args[1] === 'add'
            ? { kind: 'exited', code: 1, stdout: '', stderr: 'Claude Code config is locked\n' }
            : undefined,
        finish: breaksAfter('add-json', () => clients.host.claudeCodeConfig),
      });
      writeJson(clients.host.claudeCodeConfig, { mcpServers: { stendar: old } });

      const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

      expect(outcome).toEqual({
        kind: 'not-written',
        reason: 'client-command-failed',
        message: matching.stringContaining('is not valid JSON'),
        previous: old,
      });
    });
    it('says Stendar tried, not ran, claude mcp add-json when it did not finish and the file cannot be read back', async () => {
      const clients = fakeClients(root, {
        answer: (call) =>
          call.args[1] === 'add'
            ? { kind: 'exited', code: 1, stdout: '', stderr: 'Claude Code config is locked\n' }
            : undefined,
        finish: (call, ran) => {
          if (call.args[1] !== 'add-json') return ran;
          writeFileSync(clients.host.claudeCodeConfig, '{ "mcpServers": ');
          return { kind: 'failed', message: 'Stendar did not start it after SIGINT' };
        },
      });
      writeJson(clients.host.claudeCodeConfig, { mcpServers: { stendar: old } });

      const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

      expect(outcome).toEqual({
        kind: 'not-written',
        reason: 'client-command-failed',
        message: matching.stringContaining('Stendar tried claude mcp add-json to put it back'),
        previous: old,
      });
    });
  });

  it('reports the entry as not written when claude mcp add exits 0 but .claude.json lacks the entry', async () => {
    const clients = fakeClients(root, {
      answer: () => ({ kind: 'exited', code: 0, stdout: '', stderr: '' }),
    });

    const outcome = await applyClientConfig(writePlan('claude-code'), clients.host);

    expect(outcome).toMatchObject({ kind: 'not-written', reason: 'not-confirmed' });
  });
});

describe('the stendar entry in Codex', () => {
  const codexAdd = (name: string) => [
    'mcp',
    'add',
    'stendar',
    '--',
    launcher,
    '--credential',
    name,
  ];
  const codexGet = ['mcp', 'get', 'stendar', '--json'];

  it('reads the entry with codex mcp get, adds it with codex mcp add, and reads it back', async () => {
    const clients = fakeClients(root);

    const outcome = await applyClientConfig(writePlan('codex'), clients.host);

    expect(clients.calls.map((call) => call.args)).toEqual([codexGet, codexAdd('codex'), codexGet]);
    expect(outcome).toEqual({
      kind: 'written',
      change: 'added',
      via: { kind: 'client-command', program: join(clients.bin, 'codex') },
    });
    expect(clients.codexEntry()).toEqual(codexGetJson(launcher, ['--credential', 'codex']));
  });

  it('replaces a different entry with codex mcp add alone and reports the old one', async () => {
    const old = codexGetJson('/old/stendar-mcp-stdio', ['--credential', 'codex']);
    const clients = fakeClients(root, { codexEntry: old });

    const outcome = await applyClientConfig(writePlan('codex'), clients.host);

    expect(clients.calls.map((call) => call.args)).toEqual([codexGet, codexAdd('codex'), codexGet]);
    expect(outcome).toMatchObject({ kind: 'written', change: 'updated', previous: old });
  });

  it('adds nothing when the entry already starts the same server', async () => {
    const clients = fakeClients(root, {
      codexEntry: codexGetJson(launcher, ['--credential', 'codex']),
    });

    const outcome = await applyClientConfig(writePlan('codex'), clients.host);

    expect(clients.calls.map((call) => call.args)).toEqual([codexGet]);
    expect(outcome).toMatchObject({ kind: 'written', change: 'unchanged' });
  });

  it('turns a disabled entry that starts the same server back on with codex mcp add', async () => {
    const off = { ...codexGetJson(launcher, ['--credential', 'codex']), enabled: false };
    const clients = fakeClients(root, { codexEntry: off });

    const outcome = await applyClientConfig(writePlan('codex'), clients.host);

    expect(clients.calls.map((call) => call.args)).toEqual([codexGet, codexAdd('codex'), codexGet]);
    expect(outcome).toMatchObject({ kind: 'written', change: 'updated', previous: off });
    expect(clients.codexEntry()).toEqual(codexGetJson(launcher, ['--credential', 'codex']));
  });

  it("refuses a config.toml that codex cannot parse, with codex's message", async () => {
    const clients = fakeClients(root, { codexConfigBroken: true });

    const checked = await checkClientConfig(writePlan('codex'), clients.host);

    expect(checked).toMatchObject({ kind: 'refused', reason: 'config-unreadable' });
    expect(checked.kind === 'refused' ? checked.message : '').toContain('TOML parse error');
    expect(clients.calls.map((call) => call.args)).toEqual([codexGet]);
  });

  it("reports the entry as not written, with codex's message, when codex mcp add fails", async () => {
    const clients = fakeClients(root, {
      answer: (call) =>
        call.args[1] === 'add'
          ? {
              kind: 'exited',
              code: 1,
              stdout: '',
              stderr: 'Error: Permission denied (os error 13)',
            }
          : undefined,
    });

    const outcome = await applyClientConfig(writePlan('codex'), clients.host);

    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'client-command-failed',
      message: matching.stringContaining('Permission denied'),
    });
    expect(clients.codexEntry()).toBeUndefined();
  });

  describe('when codex mcp add fails', () => {
    const old = codexGetJson('/old/stendar-mcp-stdio', ['--credential', 'codex']);

    it('reports the entry as written when codex mcp get shows that the add wrote it', async () => {
      const clients = fakeClients(root, {
        codexEntry: old,
        finish: (call, ran) => (call.args[1] === 'add' ? overdue : ran),
      });

      const outcome = await applyClientConfig(writePlan('codex'), clients.host);

      expect(outcome).toEqual({
        kind: 'written',
        change: 'updated',
        previous: old,
        via: { kind: 'client-command', program: join(clients.bin, 'codex') },
      });
    });

    it('holds the old entry as previous when codex mcp get does not show the new one', async () => {
      const clients = fakeClients(root, {
        codexEntry: old,
        answer: (call) => (call.args[1] === 'add' ? overdue : undefined),
      });

      const outcome = await applyClientConfig(writePlan('codex'), clients.host);

      expect(outcome).toEqual({
        kind: 'not-written',
        reason: 'client-command-failed',
        message: matching.stringContaining('did not finish within 30 seconds'),
        previous: old,
      });
    });
  });

  it('reports the entry as not written when codex mcp add exits 0 but codex mcp get does not show it', async () => {
    const clients = fakeClients(root, {
      answer: (call) =>
        call.args[1] === 'add' ? { kind: 'exited', code: 0, stdout: '', stderr: '' } : undefined,
    });

    const outcome = await applyClientConfig(writePlan('codex'), clients.host);

    expect(clients.calls.map((call) => call.args)).toEqual([codexGet, codexAdd('codex'), codexGet]);
    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'not-confirmed',
      message: matching.stringContaining('codex mcp get did not show'),
    });
  });

  it("carries codex's message, and holds the old entry, when the codex mcp get that reads the entry back fails", async () => {
    const old = codexGetJson('/old/stendar-mcp-stdio', ['--credential', 'codex']);
    const clients = fakeClients(root, {
      codexEntry: old,
      answer: (call) =>
        call.args[1] === 'get' && clients.calls.some((earlier) => earlier.args[1] === 'add')
          ? {
              kind: 'exited',
              code: 1,
              stdout: '',
              stderr: 'Error: Permission denied (os error 13)',
            }
          : undefined,
    });

    const outcome = await applyClientConfig(writePlan('codex'), clients.host);

    expect(outcome).toEqual({
      kind: 'not-written',
      reason: 'not-confirmed',
      message: matching.stringContaining('Permission denied'),
      previous: old,
    });
  });

  it('reports a codex mcp get that fails for a reason other than its configuration as a failed command', async () => {
    const clients = fakeClients(root, {
      answer: (call) =>
        call.args[1] === 'get'
          ? {
              kind: 'exited',
              code: 1,
              stdout: '',
              stderr: 'Error: permission denied (os error 13)',
            }
          : undefined,
    });

    const checked = await checkClientConfig(writePlan('codex'), clients.host);

    expect(checked).toEqual({
      kind: 'refused',
      reason: 'client-command-failed',
      message: matching.stringContaining('permission denied'),
    });
  });

  it('reports a codex mcp get that prints no JSON as a failed command, not a broken configuration', async () => {
    const clients = fakeClients(root, {
      answer: (call) =>
        call.args[1] === 'get'
          ? { kind: 'exited', code: 0, stdout: 'stendar\n  enabled: true\n', stderr: '' }
          : undefined,
    });

    const checked = await checkClientConfig(writePlan('codex'), clients.host);

    expect(checked).toEqual({
      kind: 'refused',
      reason: 'client-command-failed',
      message: matching.stringContaining('printed no JSON entry'),
    });
  });

  it('refuses before anything runs when no codex program is on PATH', async () => {
    const clients = fakeClients(root, { missing: ['codex'] });

    const checked = await checkClientConfig(writePlan('codex'), clients.host);

    expect(checked).toMatchObject({ kind: 'refused', reason: 'client-not-found' });
    expect(clients.calls).toEqual([]);
  });
});

describe('a printed entry', () => {
  it('reads and writes nothing for a plan that prints', async () => {
    const clients = fakeClients(root);
    const plan = planClientConfig({
      client: 'claude-code',
      printOnly: true,
      ssh: false,
      ownAccount: true,
      host: 'linux',
      server: serverFor('claude-code'),
    });

    expect(await checkClientConfig(plan, clients.host)).toEqual({ kind: 'ready' });
    expect(await applyClientConfig(plan, clients.host)).toEqual({
      kind: 'printed',
      reason: 'print-only',
    });
    expect(clients.calls).toEqual([]);
    expect(existsSync(clients.host.cursorConfig)).toBe(false);
  });
});
