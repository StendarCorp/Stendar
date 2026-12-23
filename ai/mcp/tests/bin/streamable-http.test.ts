import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { agentRemoteTokenDigest, formatAgentRemoteTokenRecord } from '@stendar/control/lifecycle';
import { afterEach, describe, expect, it } from 'vitest';
import {
  expectToolInputLimitError,
  queryWithInputElements,
} from '../fixtures/query-with-input-elements.js';

const builtHttpEntry = fileURLToPath(new URL('../../dist/bin/streamable-http.js', import.meta.url));
const errorsWithoutText = fileURLToPath(
  new URL('../fixtures/errors-without-text.ts', import.meta.url),
);
const fillingStderr = fileURLToPath(
  new URL('../../../../tests/fixtures/stderr-that-fills.ts', import.meta.url),
);
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const emptyInstallation = () => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-mcp-http-bin-'));
  roots.push(root);
  return {
    PATH: process.env.PATH,
    HOME: root,
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: join(root, 'config'),
    STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
  };
};

const run = (args: readonly string[]) =>
  spawnSync(process.execPath, [builtHttpEntry, ...args], {
    encoding: 'utf8',
    env: emptyInstallation(),
    timeout: 10_000,
  });

const writeRemoteToken = (configDirectory: string, token: string) => {
  const directory = join(configDirectory, 'agent-credentials');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const createdAt = Date.now();
  writeFileSync(
    join(directory, 'grok-bot.remote-token'),
    formatAgentRemoteTokenRecord({
      version: 1,
      sha256: agentRemoteTokenDigest(token),
      createdAt: new Date(createdAt).toISOString(),
      expiresAt: new Date(createdAt + 90 * 86_400_000).toISOString(),
    }),
    { mode: 0o600 },
  );
};

const listening = async (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  nodeArguments: readonly string[] = [],
) => {
  const child = spawn(
    process.execPath,
    [...nodeArguments, builtHttpEntry, '--credential', 'grok-bot', ...args],
    { env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  const url = await new Promise<string>((resolve, reject) => {
    child.once('exit', (code) => {
      reject(new Error(`server exited ${String(code)} before listening; stderr: ${stderr}`));
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr += chunk;
      const match = /listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/u.exec(stderr);
      if (match?.[1] !== undefined) resolve(match[1]);
    });
  });
  return {
    url,
    startupStderr: stderr,
    stop: async (): Promise<string> => {
      const exited = new Promise((resolve) => {
        child.once('exit', resolve);
      });
      child.kill('SIGTERM');
      await exited;
      return stderr;
    },
    kill: () => {
      child.kill('SIGKILL');
    },
  };
};

describe('stendar-mcp-http binary', () => {
  it('requires a credential name', () => {
    const result = run([]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--credential <name> is required');
  });

  it('refuses a non-loopback address unless the user accepts the risk', () => {
    const result = run(['--credential', 'grok-bot', '--listen', '0.0.0.0:0']);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('not a loopback address');
    expect(result.stderr).toContain('--allow-non-loopback');
  });

  it('refuses a Tailscale login lock on a non-loopback address, even when the user accepts the risk', () => {
    const result = run([
      '--credential',
      'grok-bot',
      '--listen',
      '0.0.0.0:0',
      '--allow-non-loopback',
      '--tailscale-login',
      'alice@example.com',
    ]);

    expect(result.status).toBe(2);
    expect(result.stderr).toContain('--tailscale-login needs a loopback --listen address');
  });

  it('refuses a malformed Cloudflare Access target', () => {
    const malformed = run(['--credential', 'grok-bot', '--cloudflare-access', 'team-only']);

    expect(malformed.status).toBe(2);
    expect(malformed.stderr).toContain('--cloudflare-access must be <team>/<aud>');
  });

  it('refuses an allowed host that is not a host name, as stendar mcp remote add does', () => {
    const malformed = run(['--credential', 'grok-bot', '--allowed-host', 'agent.example.com:443']);

    expect(malformed.status).toBe(2);
    expect(malformed.stderr).toContain('--allowed-host agent.example.com:443 is not a host name');
  });

  it.each(['0', '-1', '1.5', '0x10', 'Infinity', '9007199254740992'])(
    'refuses %s as a tool input element limit',
    (value) => {
      const result = run(['--credential', 'test-agent', `--max-tool-input-elements=${value}`]);

      expect(result.stderr).toContain('--max-tool-input-elements must be a positive safe integer');
      expect(result.status).toBe(2);
    },
  );

  const toolInputOverrides = [
    { setting: 'lowered', args: ['--max-tool-input-elements=16383'], limit: 16_383, warns: false },
    { setting: 'raised', args: ['--max-tool-input-elements', '16385'], limit: 16_385, warns: true },
  ];

  it.each([
    { setting: 'implicit default', args: [], warns: false },
    { setting: 'explicit default', args: ['--max-tool-input-elements=16384'], warns: false },
    ...toolInputOverrides,
  ])(
    'warns at startup only when the $setting tool input element limit exceeds the default',
    async ({ args, warns }) => {
      const server = await listening(['--listen', '127.0.0.1:0', ...args], emptyInstallation());
      try {
        if (warns) {
          expect(server.startupStderr).toContain('--max-tool-input-elements is above the default');
          expect(server.startupStderr).toContain(
            'A higher limit lets one request use more memory and can make the server stop responding.',
          );
        } else {
          expect(server.startupStderr).not.toContain('--max-tool-input-elements');
        }
      } finally {
        server.kill();
      }
    },
  );

  it.each([{ setting: 'default', args: [], limit: 16_384 }, ...toolInputOverrides])(
    'dispatches tool calls at the $setting input element limit and rejects calls above it',
    async ({ args, limit }) => {
      const env = emptyInstallation();
      const token = `stendar_mcp_${randomBytes(32).toString('base64url')}`;
      writeRemoteToken(env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, token);
      const server = await listening(['--listen', '127.0.0.1:0', ...args], env);
      const client = new Client({ name: 'http-launcher-test', version: '0.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(server.url), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      });

      try {
        await client.connect(transport);
        await expect(client.callTool(queryWithInputElements(limit))).resolves.toMatchObject({
          isError: true,
          structuredContent: { error: { code: 'credential_file_invalid', reason: 'missing' } },
        });
        const rejected = await client.callTool(queryWithInputElements(limit + 1));
        expectToolInputLimitError(rejected, limit);
      } finally {
        server.kill();
        await client.close();
      }
    },
  );

  it('refuses two second locks at once', () => {
    const both = run([
      '--credential',
      'grok-bot',
      '--cloudflare-access',
      `example-team/${'a'.repeat(64)}`,
      '--tailscale-login',
      'alice@example.com',
    ]);

    expect(both.status).toBe(2);
    expect(both.stderr).toContain('Pick one second lock');
  });

  it('listens on loopback, refuses a wrong token, and never logs it', async () => {
    const server = await listening(['--listen', '127.0.0.1:0'], emptyInstallation());
    const wrongToken = `stendar_mcp_${'A'.repeat(43)}`;
    try {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrongToken}` },
        body: '{"secret-body":true}',
      });
      const second = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${wrongToken}` },
        body: '{}',
      });
      const stderr = await server.stop();

      expect([response.status, second.status]).toEqual([401, 401]);
      expect(stderr.split('Refused an MCP HTTP request: unauthorized')).toHaveLength(2);
      expect(stderr).not.toContain(wrongToken);
      expect(stderr).not.toContain('secret-body');
    } finally {
      server.kill();
    }
  });

  it('answers a refused request while stderr takes no more lines', async () => {
    const server = await listening(
      ['--listen', '127.0.0.1:0'],
      { ...emptyInstallation(), STDERR_TAKES_LINES: '1' },
      ['--import', fillingStderr],
    );
    try {
      const refused = await fetch(server.url, { method: 'POST', body: '{}' });

      expect(refused.status).toBe(401);
    } finally {
      server.kill();
    }
  });

  it('answers and logs a failed request when the error has no text', async () => {
    const env = emptyInstallation();
    const token = `stendar_mcp_${'C'.repeat(43)}`;
    writeRemoteToken(env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, token);
    const server = await listening(
      ['--listen', '127.0.0.1:0'],
      { ...env, FAILS_WITHOUT_TEXT_AT: 'request' },
      ['--import', errorsWithoutText],
    );
    const statusOfInitialize = async () => {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: {
          accept: 'application/json, text/event-stream',
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'http-test-client', version: '0.0.0' },
          },
        }),
      });
      return response.status;
    };
    try {
      const statuses = [await statusOfInitialize(), await statusOfInitialize()];
      const stderr = await server.stop();

      expect(statuses).toEqual([500, 500]);
      expect(stderr).toContain(
        'MCP HTTP request failed: (an error that cannot be turned into text)',
      );
    } finally {
      server.kill();
    }
  });

  it('refuses a right token with another Tailscale login and never logs the login', async () => {
    const env = emptyInstallation();
    const token = `stendar_mcp_${'B'.repeat(43)}`;
    writeRemoteToken(env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR, token);
    const server = await listening(
      ['--listen', '127.0.0.1:0', '--tailscale-login', 'alice@example.com'],
      env,
    );
    try {
      const response = await fetch(server.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
          'tailscale-user-login': 'mallory-login@example.com',
        },
        body: '{}',
      });
      const stderr = await server.stop();

      expect(response.status).toBe(401);
      expect(stderr).toContain('Second lock: Tailscale login alice@example.com');
      expect(stderr).toContain('Refused an MCP HTTP request: second_lock');
      expect(stderr).not.toContain('mallory-login');
    } finally {
      server.kill();
    }
  });

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)('exits with status 0 on %s', async (signal) => {
    const child = spawn(
      process.execPath,
      [builtHttpEntry, '--credential', 'grok-bot', '--listen', '127.0.0.1:0'],
      { env: emptyInstallation(), stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('exit', (code) => {
          reject(new Error(`server exited ${String(code)} before listening; stderr: ${stderr}`));
        });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
          stderr += chunk;
          if (stderr.includes('listening on http://127.0.0.1:')) resolve();
        });
      });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolve) => {
          child.once('exit', (code, exitSignal) => {
            resolve({ code, signal: exitSignal });
          });
        },
      );
      child.kill(signal);

      expect(await exited, stderr).toEqual({ code: 0, signal: null });
    } finally {
      child.kill('SIGKILL');
    }
  });
});
