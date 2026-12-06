import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { z } from 'zod';
import { queryWithInputElements } from '../fixtures/query-with-input-elements.js';
import { isolatedChildEnvironment } from '../../../../tests/isolated-home.js';

const builtStdioEntry = fileURLToPath(new URL('../../dist/bin/stdio.js', import.meta.url));
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const emptyInstallation = () => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-mcp-bin-'));
  roots.push(root);
  return {
    PATH: process.env.PATH,
    HOME: root,
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
  };
};

const runWithoutStendarEnvironment = () =>
  spawnSync(process.execPath, [builtStdioEntry], {
    encoding: 'utf8',
    env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
    input: '',
    timeout: 10_000,
  });

const request = (id: number, method: string, params: unknown) =>
  `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;

const handshake = [
  request(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'stdio-test-client', version: '0.0.0' },
  }),
  `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`,
].join('');

const callToolThenCloseStdin = (
  args: readonly string[],
  launch: {
    readonly env?: NodeJS.ProcessEnv;
    readonly cwd?: string;
    readonly tool?: { readonly name: string; readonly arguments: Record<string, unknown> };
  } = {},
) =>
  new Promise<{ status: number | null; stdoutLines: string[]; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [builtStdioEntry, ...args], {
      env: launch.env ?? emptyInstallation(),
      cwd: launch.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    onTestFinished(() => {
      child.kill('SIGKILL');
    });
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.includes('"id":2')) child.stdin.end();
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('close', (status) => {
      resolve({ status, stdoutLines: stdout.split('\n').filter(Boolean), stderr });
    });
    const tool = launch.tool ?? { name: 'stendar_capabilities', arguments: {} };
    child.stdin.write(handshake + request(2, 'tools/call', tool));
  });

const JsonRpcMessageSchema = z.object({ jsonrpc: z.string(), id: z.unknown() }).loose();
const ToolAnswerSchema = z.object({
  id: z.literal(2),
  result: z.object({
    isError: z.boolean(),
    structuredContent: z.object({ error: z.unknown() }).loose(),
  }),
});

const blockerOf = (stdoutLines: readonly string[]) => {
  const messages = stdoutLines.map((line): unknown => JSON.parse(line));
  const answer = messages.flatMap((message) => {
    const parsed = ToolAnswerSchema.safeParse(message);
    return parsed.success ? [parsed.data] : [];
  })[0];
  return {
    messages: messages.map((message) => JsonRpcMessageSchema.parse(message)),
    answer,
  };
};

const exitAfterSignal = (signal: NodeJS.Signals) =>
  new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    const child = spawn(process.execPath, [builtStdioEntry], {
      env: emptyInstallation(),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    onTestFinished(() => {
      child.kill('SIGKILL');
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      if (chunk.includes('Stendar MCP stdio server starting')) child.kill(signal);
    });
    child.on('exit', (code, exitSignal) => {
      resolve({ code, signal: exitSignal });
    });
  });

describe('built stendar-mcp-stdio binary', () => {
  it('starts without a local-runtime token and logs its start line instead of exiting with a fatal error', () => {
    const result = runWithoutStendarEnvironment();

    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toContain('Stendar MCP stdio server starting');
  }, 60_000);

  it('keeps protocol stdout empty when the client sends nothing', () => {
    const result = runWithoutStendarEnvironment();

    expect(result.error).toBeUndefined();
    expect(result.stdout).toBe('');
  }, 60_000);

  it('answers a tool call with the missing credential file blocker, writes only JSON-RPC lines to stdout, and exits when stdin closes', async () => {
    const result = await callToolThenCloseStdin(['--credential', 'claude-code']);

    const { messages, answer } = blockerOf(result.stdoutLines);
    expect(result.status).toBe(0);
    expect(messages.every((message) => message.jsonrpc === '2.0')).toBe(true);
    expect(answer?.result.isError).toBe(true);
    expect(answer?.result.structuredContent.error).toEqual({
      code: 'credential_file_invalid',
      reason: 'missing',
      retryable: false,
    });
    expect(result.stderr).not.toContain('claude-code');
  }, 60_000);

  it('returns the structured stendar_query response on stdout for input with 16,385 elements', async () => {
    const result = await callToolThenCloseStdin([], { tool: queryWithInputElements(16_385) });

    expect(result.status).toBe(0);
    expect(blockerOf(result.stdoutLines).answer?.result).toMatchObject({
      isError: true,
      structuredContent: {
        tool: 'stendar_query',
        operation: 'action.list',
        error: { code: 'credential_not_configured' },
      },
    });
  }, 60_000);

  it('reads the credential named in the --credential=<name> form as it reads --credential <name>', async () => {
    const result = await callToolThenCloseStdin(['--credential=claude-code']);

    expect(blockerOf(result.stdoutLines).answer?.result.structuredContent.error).toEqual({
      code: 'credential_file_invalid',
      reason: 'missing',
      retryable: false,
    });
    expect(result.stderr).not.toContain('claude-code');
  }, 60_000);

  it('ignores a .env file in its working directory that names another installation, so the tool call still reports the missing credential file', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stendar-mcp-env-file-'));
    roots.push(root);
    const other = join(root, 'other-installation');
    mkdirSync(join(other, 'config', 'agent-credentials'), { recursive: true, mode: 0o700 });
    mkdirSync(join(other, 'state'), { mode: 0o700 });
    writeFileSync(join(other, 'config', 'agent-credentials', 'claude-code.credential'), 'x\n', {
      mode: 0o600,
    });
    writeFileSync(
      join(root, '.env'),
      [
        `STENDAR_LOCAL_RUNTIME_CONFIG_DIR=${join(other, 'config')}`,
        `STENDAR_LOCAL_RUNTIME_STATE_DIR=${join(other, 'state')}`,
        '',
      ].join('\n'),
    );

    const result = await callToolThenCloseStdin(['--credential', 'claude-code'], {
      env: { PATH: process.env.PATH, HOME: join(root, 'home') },
      cwd: root,
    });

    expect(blockerOf(result.stdoutLines).answer?.result.structuredContent.error).toEqual({
      code: 'credential_file_invalid',
      reason: 'missing',
      retryable: false,
    });
  }, 60_000);

  it.each([
    [[]],
    [['--credential']],
    [['--credential', 'Not.A.Name']],
    [['--credential=']],
    [['--credential=Not.A.Name']],
  ] as const)(
    'reports credential_not_configured when the arguments %j name no valid credential',
    async (args) => {
      const result = await callToolThenCloseStdin(args);

      expect(blockerOf(result.stdoutLines).answer?.result.structuredContent.error).toEqual({
        code: 'credential_not_configured',
        retryable: false,
      });
    },
    60_000,
  );

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
    'exits with status 0 on %s while stdin stays open',
    async (signal) => {
      expect(await exitAfterSignal(signal)).toEqual({ code: 0, signal: null });
    },
    60_000,
  );
});
