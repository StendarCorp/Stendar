import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  processRunning,
  recordProcess,
  signalProcess,
} from '@stendar/control/resources/process-signal';
import {
  applyClientConfig,
  checkClientConfig,
  planClientConfig,
} from '../src/integration/mcp-client-config.js';
import { nodeMcpClientHost } from '../src/integration/mcp-client-host.js';
import {
  defaultHostFacts,
  noWindowsMounts,
  windowsMountedLocations,
} from '../src/integration/host-platform.js';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';
import { matching } from '../../../tests/matchers.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stendar-mcp-client-host-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const script = (directory: string, name: string, body: string): string => {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

const wslWithDriveAt = (mountPoint: string) =>
  windowsMountedLocations({
    platform: 'linux',
    host: {
      ...defaultHostFacts,
      kernelRelease: () => '5.15.153.1-microsoft-standard-WSL2',
      mountTable: () =>
        [
          '/dev/sdc / ext4 rw,relatime 0 0',
          `C:\\134 ${mountPoint} 9p rw,noatime,aname=drvfs;path=C:\\134;uid=1000;gid=1000 0 0`,
        ].join('\n'),
    },
  });

const exportedNames = (file: string): readonly string[] =>
  [...readFileSync(file, 'utf8').matchAll(/^export (\w+)/gmu)].map((match) => match[1] ?? '');

const exportedValue = (file: string, name: string): string | undefined =>
  new RegExp(`^export ${name}=['"]?([^'"\\n]*)`, 'mu').exec(readFileSync(file, 'utf8'))?.[1];

describe('the node host that runs AI client commands', () => {
  it('finds the first regular executable named on an absolute PATH entry', () => {
    const notExecutable = join(root, 'plain');
    mkdirSync(notExecutable);
    writeFileSync(join(notExecutable, 'claude'), '#!/bin/sh\n');
    mkdirSync(join(root, 'folder', 'claude'), { recursive: true });
    const found = script(join(root, 'bin'), 'claude', 'exit 0');
    const host = nodeMcpClientHost({
      env: {
        ...isolatedChildEnvironment(),
        PATH: ['relative', notExecutable, join(root, 'folder'), join(root, 'bin')].join(':'),
      },
      windowsMounts: noWindowsMounts,
    });

    expect(host.locate('claude')).toEqual({ kind: 'found', path: found });
    expect(host.locate('codex')).toEqual({ kind: 'not-found' });
  });

  it('runs the client with no shell and only the allowlisted environment, and returns its exit code and output', async () => {
    const record = join(root, 'record');
    const fake = script(
      join(root, 'bin'),
      'codex',
      `printf '%s\\n' "$@" > '${record}.args'\nexport -p > '${record}.env'\necho out\necho err >&2\nexit 3`,
    );
    const host = nodeMcpClientHost({
      env: {
        ...isolatedChildEnvironment(),
        PATH: join(root, 'bin'),
        CODEX_HOME: join(root, 'codex-home'),
        STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'config'),
        ANTHROPIC_API_KEY: 'not-for-the-child',
      },
      windowsMounts: noWindowsMounts,
    });

    const run = await host.run(fake, ['mcp', 'add', 'a b;$(touch pwned)', '--']);

    expect(run).toEqual({ kind: 'exited', code: 3, stdout: 'out\n', stderr: 'err\n' });
    expect(readFileSync(`${record}.args`, 'utf8')).toBe('mcp\nadd\na b;$(touch pwned)\n--\n');
    expect(existsSync(join(root, 'pwned'))).toBe(false);
    const names = exportedNames(`${record}.env`);
    expect(names).toContain('HOME');
    expect(names).toContain('CODEX_HOME');
    expect(names).not.toContain('ANTHROPIC_API_KEY');
    expect(names).not.toContain('STENDAR_LOCAL_RUNTIME_CONFIG_DIR');
  });

  it('leaves an empty CLAUDE_CONFIG_DIR or CODEX_HOME out of the child environment, as it does for the file it reads', async () => {
    const record = join(root, 'record.env');
    const home = join(root, 'home');
    const fake = script(join(root, 'bin'), 'claude', `export -p > '${record}'`);
    const host = nodeMcpClientHost({
      env: {
        ...isolatedChildEnvironment(),
        HOME: home,
        PATH: join(root, 'bin'),
        CLAUDE_CONFIG_DIR: '',
        CODEX_HOME: '',
      },
      windowsMounts: noWindowsMounts,
    });

    await host.run(fake, []);

    expect(host.claudeCodeConfig).toBe(join(home, '.claude.json'));
    const names = exportedNames(record);
    expect(names).not.toContain('CLAUDE_CONFIG_DIR');
    expect(names).not.toContain('CODEX_HOME');
    expect(exportedValue(record, 'HOME')).toBe(home);
  });

  it('under WSL leaves PATH folders on a Windows drive mount out of the search and out of the child PATH', async () => {
    const drive = join(realpathSync(root), 'c');
    script(join(drive, 'nodejs'), 'claude', 'exit 0');
    const record = join(root, 'record.env');
    const fake = script(join(root, 'bin'), 'claude', `export -p > '${record}'`);
    const host = nodeMcpClientHost({
      env: {
        ...isolatedChildEnvironment(),
        PATH: `${join(drive, 'nodejs')}:${join(root, 'bin')}`,
      },
      windowsMounts: wslWithDriveAt(drive),
    });

    expect(host.locate('claude')).toEqual({ kind: 'found', path: fake });
    await host.run(fake, []);
    expect(exportedValue(record, 'PATH')).toBe(join(root, 'bin'));
  });

  it('under WSL skips a program on PATH that is a link to a program on a Windows drive mount', () => {
    const drive = join(realpathSync(root), 'c');
    const windowsClaude = script(join(drive, 'nodejs'), 'claude', 'exit 0');
    mkdirSync(join(root, 'links'));
    symlinkSync(windowsClaude, join(root, 'links', 'claude'));
    const linuxClaude = script(join(root, 'bin'), 'claude', 'exit 0');
    const host = nodeMcpClientHost({
      env: {
        ...isolatedChildEnvironment(),
        PATH: `${join(root, 'links')}:${join(root, 'bin')}`,
      },
      windowsMounts: wslWithDriveAt(drive),
    });

    expect(host.locate('claude')).toEqual({ kind: 'found', path: linuxClaude });
  });

  it('under WSL runs no client program, and refuses as client-not-found, when the mount table cannot be read', async () => {
    const ran = join(root, 'codex-ran');
    script(join(root, 'bin'), 'codex', `: > '${ran}'\nexit 1`);
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), PATH: join(root, 'bin') },
      windowsMounts: windowsMountedLocations({
        platform: 'linux',
        host: {
          ...defaultHostFacts,
          kernelRelease: () => '5.15.153.1-microsoft-standard-WSL2',
          mountTable: () => {
            throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
          },
        },
      }),
    });
    const plan = planClientConfig({
      client: 'codex',
      printOnly: false,
      ssh: false,
      ownAccount: true,
      host: 'wsl',
      server: { command: '/opt/stendar/stendar-mcp-stdio', args: ['--credential', 'codex'] },
    });

    const checked = await checkClientConfig(plan, host);

    expect(checked).toEqual({
      kind: 'refused',
      reason: 'client-not-found',
      message: matching.stringContaining('could not read the mount table'),
    });
    expect(existsSync(ran)).toBe(false);
  });

  it('outside WSL searches a PATH folder whatever file system holds it', () => {
    const shared = join(realpathSync(root), 'shared');
    const found = script(join(shared, 'bin'), 'claude', 'exit 0');
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), PATH: join(shared, 'bin') },
      windowsMounts: windowsMountedLocations({
        platform: 'linux',
        host: {
          ...defaultHostFacts,
          kernelRelease: () => '6.8.0-45-generic',
          mountTable: () => `shared ${shared} virtiofs rw 0 0`,
        },
      }),
    });

    expect(host.locate('claude')).toEqual({ kind: 'found', path: found });
  });

  it('stops a client that runs past its time limit and reports the run as failed', async () => {
    const fake = script(join(root, 'bin'), 'claude', 'exec /bin/sleep 30');
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), PATH: join(root, 'bin') },
      windowsMounts: noWindowsMounts,
      timeoutMs: 200,
    });

    const run = await host.run(fake, []);

    expect(run).toEqual({ kind: 'failed', message: 'it did not finish within 0.2 seconds' });
  });

  it('stops the whole process group at the time limit, even when a background process keeps the output open', async () => {
    const pidFile = join(root, 'background.pid');
    const fake = script(
      join(root, 'bin'),
      'claude',
      `/bin/sleep 30 &\necho $! > '${pidFile}'\nexec /bin/sleep 30`,
    );
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), PATH: join(root, 'bin') },
      windowsMounts: noWindowsMounts,
      timeoutMs: 200,
    });

    const run = await host.run(fake, []);

    expect(run).toEqual({ kind: 'failed', message: 'it did not finish within 0.2 seconds' });
    const background = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => {
      expect(processRunning(background)).toBe(false);
    });
  });

  it('returns the exit code of a client that exits while a background process keeps the output open, and stops that process at the time limit', async () => {
    const pidFile = join(root, 'background.pid');
    const fake = script(
      join(root, 'bin'),
      'claude',
      `/bin/sleep 30 &\necho $! > '${pidFile}'\necho added\nexit 0`,
    );
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), PATH: join(root, 'bin') },
      windowsMounts: noWindowsMounts,
      timeoutMs: 200,
    });

    const run = await host.run(fake, []);

    expect(run).toEqual({ kind: 'exited', code: 0, stdout: 'added\n', stderr: '' });
    const background = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => {
      expect(processRunning(background)).toBe(false);
    });
  });

  it('reports a program that cannot start as a failed run', async () => {
    const host = nodeMcpClientHost({
      env: isolatedChildEnvironment(),
      windowsMounts: noWindowsMounts,
    });

    const run = await host.run(join(root, 'missing', 'claude'), []);

    expect(run).toMatchObject({ kind: 'failed' });
  });

  it('reads Claude Code from CLAUDE_CONFIG_DIR when it is set, and Cursor from the home folder', () => {
    const home = join(root, 'home');
    const moved = nodeMcpClientHost({
      env: { HOME: home, CLAUDE_CONFIG_DIR: join(root, 'claude') },
      windowsMounts: noWindowsMounts,
    });
    const plain = nodeMcpClientHost({ env: { HOME: home }, windowsMounts: noWindowsMounts });

    expect(moved.claudeCodeConfig).toBe(join(root, 'claude', '.claude.json'));
    expect(plain.claudeCodeConfig).toBe(join(home, '.claude.json'));
    expect(plain.cursorConfig).toBe(join(home, '.cursor', 'mcp.json'));
  });

  it('adds the stendar entry through a claude program on PATH end to end', async () => {
    const home = join(root, 'home');
    mkdirSync(home);
    script(
      join(root, 'bin'),
      'claude',
      `test "$2" = add || exit 9\nprintf '{"mcpServers":{"%s":{"type":"stdio","command":"%s","args":["%s","%s"],"env":{}}}}' "$5" "$7" "$8" "$9" > "$HOME/.claude.json"`,
    );
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), HOME: home, PATH: join(root, 'bin') },
      windowsMounts: noWindowsMounts,
    });
    const server = { command: '/opt/stendar/stendar-mcp-stdio', args: ['--credential', 'work'] };
    const plan = planClientConfig({
      client: 'claude-code',
      printOnly: false,
      ssh: false,
      ownAccount: true,
      host: 'linux',
      server,
    });

    const outcome = await applyClientConfig(plan, host);

    expect(outcome).toEqual({
      kind: 'written',
      change: 'added',
      via: { kind: 'client-command', program: join(root, 'bin', 'claude') },
    });
    expect(JSON.parse(readFileSync(join(home, '.claude.json'), 'utf8'))).toEqual({
      mcpServers: { stendar: { type: 'stdio', ...server, env: {} } },
    });
  });
});

describe('a client command that leaves a process Stendar cannot recognize', () => {
  it('counts the entry the client wrote as written and names the process left running on stderr', async () => {
    const home = join(root, 'home');
    const pidFile = join(root, 'left.pid');
    const warnings: string[] = [];
    mkdirSync(home);
    script(
      join(root, 'bin'),
      'claude',
      [
        '/usr/bin/env -u STENDAR_PROCESS_GROUP /bin/sleep 30 &',
        `echo $! > '${pidFile}'`,
        `printf '{"mcpServers":{"%s":{"type":"stdio","command":"%s","args":["%s","%s"],"env":{}}}}' "$5" "$7" "$8" "$9" > "$HOME/.claude.json"`,
      ].join('\n'),
    );
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), HOME: home, PATH: join(root, 'bin') },
      windowsMounts: noWindowsMounts,
      timeoutMs: 200,
      stderr: { write: (text: string) => warnings.push(text) > 0 },
    });
    const plan = planClientConfig({
      client: 'claude-code',
      printOnly: false,
      ssh: false,
      ownAccount: true,
      host: 'linux',
      server: { command: '/opt/stendar/stendar-mcp-stdio', args: ['--credential', 'work'] },
    });

    const outcome = await applyClientConfig(plan, host);

    const left = recordProcess(Number(readFileSync(pidFile, 'utf8')));
    expect(left).toBeDefined();
    if (left !== undefined) signalProcess(left, 'SIGKILL');
    expect(outcome).toEqual({
      kind: 'written',
      change: 'added',
      via: { kind: 'client-command', program: join(root, 'bin', 'claude') },
    });
    expect(warnings).toEqual([
      matching.stringMatching(new RegExp(`left them running.*\\b${String(left?.pid)}\\b`, 'u')),
    ]);
  });
});

describe('a client that runs when setup gets a termination signal', () => {
  it('stops the client and its background processes on SIGINT before setup exits with 130', async () => {
    const pids = join(root, 'client.pids');
    const fake = script(
      join(root, 'bin'),
      'claude',
      `/bin/sleep 30 &\necho $$ $! > '${pids}.partial'\n/bin/mv '${pids}.partial' '${pids}'\nexec /bin/sleep 30`,
    );
    const running = (): readonly boolean[] =>
      readFileSync(pids, 'utf8').trim().split(' ').map(Number).map(processRunning);
    const exited = new Promise<{ readonly code: unknown; readonly running: readonly boolean[] }>(
      (resolve) => {
        vi.spyOn(process, 'exit').mockImplementation((code) => {
          resolve({ code, running: running() });
          return undefined as never;
        });
      },
    );
    vi.resetModules();
    const fresh = await import('../src/integration/mcp-client-host.js');
    const host = fresh.nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), PATH: join(root, 'bin') },
      windowsMounts: noWindowsMounts,
    });

    const run = host.run(fake, []);
    await vi.waitFor(() => {
      expect(existsSync(pids)).toBe(true);
    });
    process.emit('SIGINT', 'SIGINT');

    await vi.waitFor(() => {
      expect(running()).toEqual([false, false]);
    });
    expect(await run).toEqual({ kind: 'failed', message: 'Stendar stopped it on SIGINT' });
    expect(await exited).toEqual({ code: 130, running: [false, false] });
  });

  it('starts no claude mcp add-json after SIGINT stops claude mcp add, leaves no client running when setup exits with 130, and holds the removed entry as previous', async () => {
    const home = join(root, 'home');
    const log = join(root, 'claude.calls');
    const old = { type: 'stdio', command: '/old/stendar-mcp-stdio', args: [], env: {} };
    mkdirSync(home);
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { stendar: old } }));
    script(
      join(root, 'bin'),
      'claude',
      [
        `echo "$$ $2" >> '${log}'`,
        'case "$2" in',
        `  remove) printf '{"mcpServers":{}}' > "$HOME/.claude.json" ;;`,
        '  add) exec /bin/sleep 30 ;;',
        `  add-json) printf '{"mcpServers":{"stendar":%s}}' "$6" > "$HOME/.claude.json" ;;`,
        'esac',
      ].join('\n'),
    );
    const calls = (): readonly (readonly [string, boolean])[] =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => {
          const [pid = '', verb = ''] = line.split(' ');
          return [verb, processRunning(Number(pid))] as const;
        });
    const exited = new Promise<{ readonly code: unknown; readonly calls: unknown }>((resolve) => {
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        resolve({ code, calls: calls() });
        return undefined as never;
      });
    });
    vi.resetModules();
    const termination = await import('@stendar/control/resources/termination');
    const fresh = await import('../src/integration/mcp-client-host.js');
    const host = fresh.nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), HOME: home, PATH: join(root, 'bin') },
      windowsMounts: noWindowsMounts,
    });
    const command = termination.holdTermination(() => undefined);
    const plan = planClientConfig({
      client: 'claude-code',
      printOnly: false,
      ssh: false,
      ownAccount: true,
      host: 'linux',
      server: { command: '/opt/stendar/stendar-mcp-stdio', args: ['--credential', 'claude-code'] },
    });

    const outcome = applyClientConfig(plan, host);
    await vi.waitFor(() => {
      expect(calls().map(([verb]) => verb)).toEqual(['remove', 'add']);
    });
    process.emit('SIGINT', 'SIGINT');
    const result = await outcome;
    command.release();

    expect({ result, exit: await exited }).toEqual({
      result: {
        kind: 'not-written',
        reason: 'client-command-failed',
        message: matching.stringContaining('Stendar did not start it after SIGINT'),
        previous: old,
      },
      exit: {
        code: 130,
        calls: [
          ['remove', false],
          ['add', false],
        ],
      },
    });
  });
});
