import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processStat } from '@stendar/control/resources/process-signal';
import { applyClientConfig, planClientConfig } from '../src/integration/mcp-client-config.js';
import { nodeMcpClientHost } from '../src/integration/mcp-client-host.js';
import { isolatedChildEnvironment } from '../../../tests/isolated-home.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'stendar-mcp-client-host-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const script = (directory: string, name: string, body: string): string => {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
};

const stillRunning = (pid: number): boolean => {
  const state = processStat(pid)?.state;
  return state !== undefined && state !== 'Z' && state !== 'X';
};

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
      wsl: false,
    });

    expect(host.locate('claude')).toBe(found);
    expect(host.locate('codex')).toBeUndefined();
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
      wsl: false,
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
      wsl: false,
    });

    await host.run(fake, []);

    expect(host.claudeCodeConfig).toBe(join(home, '.claude.json'));
    const names = exportedNames(record);
    expect(names).not.toContain('CLAUDE_CONFIG_DIR');
    expect(names).not.toContain('CODEX_HOME');
    expect(exportedValue(record, 'HOME')).toBe(home);
  });

  it('under WSL leaves the Windows folders under /mnt out of the search and out of the child PATH', async () => {
    const record = join(root, 'record.env');
    const fake = script(join(root, 'bin'), 'claude', `export -p > '${record}'`);
    const host = nodeMcpClientHost({
      env: {
        ...isolatedChildEnvironment(),
        PATH: `/mnt/c/Program Files/nodejs:${join(root, 'bin')}`,
      },
      wsl: true,
    });

    await host.run(fake, []);

    expect(exportedValue(record, 'PATH')).toBe(join(root, 'bin'));
  });

  it('stops a client that runs past its time limit and reports the run as failed', async () => {
    const fake = script(join(root, 'bin'), 'claude', 'exec /bin/sleep 30');
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), PATH: join(root, 'bin') },
      wsl: false,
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
      `/bin/sleep 5 &\necho $! > '${pidFile}'\nexec /bin/sleep 5`,
    );
    const host = nodeMcpClientHost({
      env: { ...isolatedChildEnvironment(), PATH: join(root, 'bin') },
      wsl: false,
      timeoutMs: 200,
    });

    const started = performance.now();
    const run = await host.run(fake, []);
    const elapsed = performance.now() - started;

    expect(run).toEqual({ kind: 'failed', message: 'it did not finish within 0.2 seconds' });
    expect(elapsed).toBeLessThan(2_000);
    const background = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => {
      expect(stillRunning(background)).toBe(false);
    });
  }, 15_000);

  it('reports a program that cannot start as a failed run', async () => {
    const host = nodeMcpClientHost({ env: isolatedChildEnvironment(), wsl: false });

    const run = await host.run(join(root, 'missing', 'claude'), []);

    expect(run).toMatchObject({ kind: 'failed' });
  });

  it('reads Claude Code from CLAUDE_CONFIG_DIR when it is set, and Cursor from the home folder', () => {
    const home = join(root, 'home');
    const moved = nodeMcpClientHost({
      env: { HOME: home, CLAUDE_CONFIG_DIR: join(root, 'claude') },
      wsl: false,
    });
    const plain = nodeMcpClientHost({ env: { HOME: home }, wsl: false });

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
      wsl: false,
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
