import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { agentRemoteTokenDigest, formatAgentRemoteTokenRecord } from '@stendar/control/lifecycle';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseCredentialName, readAgentRemoteToken } from '../src/credential.js';
import { remoteTokenChecker } from '../src/remote-token.js';
import type { SecondLock, SecondLockCheck } from '../src/second-lock.js';
import {
  createHttpEndpoint,
  FAILURE_LIMIT,
  LOCKOUT_MS,
  MAXIMUM_BODY_BYTES,
  MAXIMUM_CONCURRENT_REQUESTS,
  MCP_HTTP_PATH,
  type HttpEndpointOptions,
} from '../src/transports/streamable-http.js';
import {
  expectToolInputLimitError,
  queryWithInputElements,
} from './fixtures/query-with-input-elements.js';
import { HOW_TO_STOP, lineCodexShows } from './fixtures/shown-instructions.js';

const credentialName = parseCredentialName('grok-bot');
if (credentialName === undefined) throw new Error('test credential name is invalid');

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const newToken = () => `stendar_mcp_${randomBytes(32).toString('base64url')}`;

const installation = () => {
  const root = mkdtempSync(join(tmpdir(), 'stendar-mcp-http-'));
  cleanups.push(() => {
    rmSync(root, { recursive: true, force: true });
  });
  const configDirectory = join(root, 'config');
  const directory = join(configDirectory, 'agent-credentials');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tokenPath = join(directory, 'grok-bot.remote-token');
  const env = {
    HOME: root,
    STENDAR_LOCAL_RUNTIME_CONFIG_DIR: configDirectory,
    STENDAR_LOCAL_RUNTIME_STATE_DIR: join(root, 'state'),
  };
  const writeToken = (
    token: string,
    expiresAt = new Date(Date.now() + 90 * 86_400_000).toISOString(),
  ) => {
    writeFileSync(
      tokenPath,
      formatAgentRemoteTokenRecord({
        version: 1,
        sha256: agentRemoteTokenDigest(token),
        createdAt: '2026-11-23T00:00:00.000Z',
        expiresAt,
      }),
      { mode: 0o600 },
    );
    chmodSync(tokenPath, 0o600);
  };
  return { env, tokenPath, writeToken };
};

const serve = async (
  env: NodeJS.ProcessEnv,
  overrides: Partial<HttpEndpointOptions> = {},
): Promise<{ url: URL; refusals: string[]; errors: unknown[]; server: Server }> => {
  const refusals: string[] = [];
  const errors: unknown[] = [];
  const listening: Server = createServer((request, response) => {
    endpoint.handle(request, response);
  });
  const endpoint = createHttpEndpoint({
    serverConfig: { credentialName, platform: 'linux', env },
    checkBearer: remoteTokenChecker({
      credentialName,
      platform: 'linux',
      env,
      now: () => new Date('2026-11-24T00:00:00.000Z'),
    }),
    listeningPort: () => (listening.address() as AddressInfo | null)?.port,
    allowedHosts: [],
    allowedOrigins: [],
    onRefused: (refusal) => {
      refusals.push(refusal);
    },
    onError: (error) => {
      errors.push(error);
    },
    ...overrides,
  });
  await new Promise<void>((resolve) => {
    listening.listen(0, '127.0.0.1', resolve);
  });
  cleanups.push(async () => {
    listening.closeAllConnections();
    await new Promise<void>((resolve) => {
      listening.close(() => resolve());
    });
    await endpoint.close();
  });
  const { port } = listening.address() as AddressInfo;
  return {
    url: new URL(`http://127.0.0.1:${String(port)}${MCP_HTTP_PATH}`),
    refusals,
    errors,
    server: listening,
  };
};

const connectClient = async (url: URL, token: string | undefined) => {
  const client = new Client({ name: 'http-test-client', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } },
  });
  cleanups.push(() => client.close());
  await client.connect(transport);
  return client;
};

const callCapabilities = async (url: URL, token: string | undefined) =>
  (await connectClient(url, token)).callTool({ name: 'stendar_capabilities', arguments: {} });

const toolInputLimit = 16_384;

const post = (
  url: URL,
  headers: Record<string, string>,
  body = '{}',
): Promise<{ status: number | undefined; connection: string | undefined }> =>
  new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      url,
      { method: 'POST', headers: { 'content-type': 'application/json', ...headers } },
      (incoming) => {
        incoming.resume();
        incoming.on('end', () =>
          resolve({ status: incoming.statusCode, connection: incoming.headers.connection }),
        );
      },
    );
    outgoing.on('error', reject);
    outgoing.end(body);
  });

const reachedTools = {
  isError: true,
  structuredContent: { error: { code: 'credential_file_invalid', reason: 'missing' } },
};

const initialize = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'http-test-client', version: '0.0.0' },
  },
});

const initializeHeaders = { accept: 'application/json, text/event-stream' };

const fakeLock = (decide: (headers: IncomingHttpHeaders) => SecondLockCheck): SecondLock => ({
  check: (headers) => Promise.resolve(decide(headers)),
  consumedHeaders: ['x-lock'],
  retryAfterSeconds: 30,
});

const heldChecks = (check: HttpEndpointOptions['checkBearer']) => {
  const entered: (() => void)[] = [];
  const waiting: (() => void)[] = [];
  let holding = true;
  return {
    checkBearer: async (presented: string | undefined) => {
      if (holding) {
        await new Promise<void>((release) => {
          waiting.push(release);
          entered.shift()?.();
        });
      }
      return check(presented);
    },
    nextEntered: () =>
      new Promise<void>((resolve) => {
        entered.push(resolve);
      }),
    waiting: () => waiting.length,
    releaseAll: () => {
      for (const release of waiting.splice(0)) release();
    },
    stop: () => {
      holding = false;
    },
  };
};

const leaver = (url: URL, server: Server) => {
  let closedSockets = 0;
  server.on('connection', (socket) => {
    socket.once('close', () => {
      closedSockets += 1;
    });
  });
  let left = 0;
  const clientErrors: NodeJS.ErrnoException[] = [];
  const leave = async (token: string, reached: Promise<void>, afterLeaving: () => void) => {
    const outgoing = httpRequest(url, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    });
    outgoing.once('error', (error: NodeJS.ErrnoException) => {
      clientErrors.push(error);
    });
    outgoing.write('{');
    await reached;
    outgoing.destroy();
    left += 1;
    const expected = left;
    await vi.waitFor(() => {
      expect(closedSockets).toBe(expected);
    });
    afterLeaving();
  };
  leave.unexpectedErrors = () => clientErrors.filter((error) => error.code !== 'ECONNRESET');
  return leave;
};

describe('stendar-mcp-http endpoint', () => {
  it('lets a request with the token from the token file reach the tools', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url } = await serve(env);

    const result = await callCapabilities(url, token);

    expect(result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: 'credential_file_invalid', reason: 'missing' } },
    });
  });

  it('tells a model that Codex shows only the first line how to stop, when to say stopped, and who stops more', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url } = await serve(env);

    const client = await connectClient(url, token);

    expect(lineCodexShows(client.getInstructions())).toMatch(HOW_TO_STOP);
  });

  it('refuses a request without the right, current token file', async () => {
    const cases: [string, (setup: ReturnType<typeof installation>) => string | undefined][] = [
      ['no token', ({ writeToken }) => (writeToken(newToken()), undefined)],
      ['a wrong token', ({ writeToken }) => (writeToken(newToken()), newToken())],
      [
        'an expired token',
        ({ writeToken }) => {
          const token = newToken();
          writeToken(token, '2026-11-23T00:00:01.000Z');
          return token;
        },
      ],
      ['a missing token file', () => newToken()],
      [
        'a group-readable token file',
        ({ writeToken, tokenPath }) => {
          const token = newToken();
          writeToken(token);
          chmodSync(tokenPath, 0o640);
          return token;
        },
      ],
      [
        'a malformed token file',
        ({ tokenPath }) => {
          writeFileSync(tokenPath, 'not json\n', { mode: 0o600 });
          return newToken();
        },
      ],
    ];
    for (const [label, arrange] of cases) {
      const setup = installation();
      const presented = arrange(setup);
      const { url } = await serve(setup.env);
      const headers: Record<string, string> =
        presented === undefined ? {} : { authorization: `Bearer ${presented}` };

      const answer = await post(url, headers);

      expect(answer, label).toEqual({ status: 401, connection: 'close' });
    }
  });

  it('takes a replaced token file into account on the next request', async () => {
    const { env, writeToken } = installation();
    const first = newToken();
    const second = newToken();
    writeToken(first);
    const { url } = await serve(env);
    await callCapabilities(url, first);

    writeToken(second);

    expect((await post(url, { authorization: `Bearer ${first}` })).status).toBe(401);
    await expect(callCapabilities(url, second)).resolves.toMatchObject(reachedTools);
  });

  it('answers every request with 429 for a minute after repeated failures', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    let now = 1_000_000;
    const { url } = await serve(env, { now: () => now });
    for (let attempt = 0; attempt < FAILURE_LIMIT; attempt += 1) {
      expect((await post(url, { authorization: `Bearer ${newToken()}` })).status).toBe(401);
    }

    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(429);
    now += LOCKOUT_MS;
    await expect(callCapabilities(url, token)).resolves.toMatchObject(reachedTools);
  });

  it('checks the second lock only after the token passes', async () => {
    const { env, writeToken } = installation();
    writeToken(newToken());
    const checked: unknown[] = [];
    const { url, refusals } = await serve(env, {
      secondLock: fakeLock((headers) => {
        checked.push(headers);
        return 'accepted';
      }),
    });

    expect(await post(url, { 'x-lock': 'good' })).toEqual({ status: 401, connection: 'close' });
    expect(checked).toEqual([]);
    expect(refusals).toEqual(['unauthorized']);
  });

  it('refuses a right token without the second lock and admits one with it', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url, refusals } = await serve(env, {
      secondLock: fakeLock((headers) => (headers['x-lock'] === 'good' ? 'accepted' : 'denied')),
    });
    const authorization = `Bearer ${token}`;

    expect(await post(url, { authorization })).toEqual({ status: 401, connection: 'close' });
    expect(refusals).toEqual(['second_lock']);
    expect(
      (await post(url, { ...initializeHeaders, authorization, 'x-lock': 'good' }, initialize))
        .status,
    ).toBe(200);
  });

  it('counts a failed second lock toward the throttle', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url } = await serve(env, { secondLock: fakeLock(() => 'denied') });
    for (let attempt = 0; attempt < FAILURE_LIMIT; attempt += 1) {
      await post(url, { authorization: `Bearer ${token}` });
    }

    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(429);
  });

  it('answers 503 while the second lock cannot decide, without counting it toward the throttle', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url, refusals } = await serve(env, { secondLock: fakeLock(() => 'unavailable') });
    for (let attempt = 0; attempt < FAILURE_LIMIT; attempt += 1) {
      await post(url, { authorization: `Bearer ${token}` });
    }

    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(503);
    expect(new Set(refusals)).toEqual(new Set(['second_lock_unavailable']));
  });

  it('refuses a Host or Origin the user did not list', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url } = await serve(env, {
      allowedHosts: ['stendar.example.com'],
      allowedOrigins: ['app.example.com'],
    });
    const authorization = `Bearer ${token}`;

    expect((await post(url, { authorization, host: 'attacker.example' })).status).toBe(403);
    expect((await post(url, { authorization, origin: 'https://attacker.example' })).status).toBe(
      403,
    );
    expect(
      (
        await post(
          url,
          { ...initializeHeaders, authorization, host: 'stendar.example.com' },
          initialize,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await post(
          url,
          { ...initializeHeaders, authorization, origin: 'https://app.example.com' },
          initialize,
        )
      ).status,
    ).toBe(200);
  });

  it('refuses a loopback Host that names another port', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url } = await serve(env);
    const authorization = `Bearer ${token}`;
    const otherPort = String(Number(url.port) === 1 ? 2 : 1);

    expect((await post(url, { authorization, host: `127.0.0.1:${otherPort}` })).status).toBe(403);
    expect((await post(url, { authorization, host: `localhost:${otherPort}` })).status).toBe(403);
    expect(
      (
        await post(
          url,
          { ...initializeHeaders, authorization, host: `localhost:${url.port}` },
          initialize,
        )
      ).status,
    ).toBe(200);
  });

  it('refuses a body over the limit, declared or streamed', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url } = await serve(env);
    const authorization = `Bearer ${token}`;
    const oversized = 'x'.repeat(MAXIMUM_BODY_BYTES + 1);

    expect((await post(url, { authorization }, oversized)).status).toBe(413);
    expect(
      (await post(url, { authorization, 'transfer-encoding': 'chunked' }, oversized)).status,
    ).toBe(413);
  });

  it('dispatches at the tool input limit and rejects one more element before dispatch', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url } = await serve(env);
    const client = await connectClient(url, token);

    await expect(client.callTool(queryWithInputElements(toolInputLimit))).resolves.toMatchObject(
      reachedTools,
    );

    const rejected = await client.callTool(queryWithInputElements(toolInputLimit + 1));
    expectToolInputLimitError(rejected, toolInputLimit);
  });

  it('serves the next tool call on the same client after rejecting an oversized tool input', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const { url } = await serve(env);
    const client = await connectClient(url, token);

    const rejected = await client.callTool(queryWithInputElements(toolInputLimit + 1));
    expectToolInputLimitError(rejected, toolInputLimit);

    const ordinary = await client.callTool({
      name: 'stendar_approval_card_answer',
      arguments: {
        card: 'example-card',
        actionId: 'example-action',
        planDigest: 'a'.repeat(64),
        materialDigest: 'b'.repeat(64),
        decision: 'reject',
      },
    });

    expect(ordinary).toMatchObject({
      structuredContent: {
        outcome: 'succeeded',
        card: { kind: 'not_decided', reason: 'not_shown' },
      },
    });
    expect(ordinary).not.toHaveProperty('isError', true);
  });

  it('answers 500 and reports the cause when the token check fails', async () => {
    const { env } = installation();
    const failure = new Error('token file unreadable');
    const { url, errors } = await serve(env, {
      checkBearer: () => Promise.reject(failure),
    });

    expect((await post(url, { authorization: `Bearer ${newToken()}` })).status).toBe(500);
    expect(errors).toEqual([failure]);
  });

  it('keeps serving after clients leave during the token check', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const held = heldChecks(remoteTokenChecker({ credentialName, platform: 'linux', env }));
    const { url, server } = await serve(env, { checkBearer: held.checkBearer });
    const leave = leaver(url, server);

    for (let attempt = 0; attempt < MAXIMUM_CONCURRENT_REQUESTS; attempt += 1) {
      await leave(token, held.nextEntered(), () => {
        held.releaseAll();
      });
    }
    held.stop();

    await expect(callCapabilities(url, token)).resolves.toMatchObject(reachedTools);
    expect(leave.unexpectedErrors()).toEqual([]);
  });

  it('counts a wrong token toward the lockout when its client leaves during the check', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const held = heldChecks(remoteTokenChecker({ credentialName, platform: 'linux', env }));
    const { url, server, refusals } = await serve(env, { checkBearer: held.checkBearer });
    const leave = leaver(url, server);

    for (let attempt = 0; attempt < FAILURE_LIMIT; attempt += 1) {
      await leave(newToken(), held.nextEntered(), () => {
        held.releaseAll();
      });
    }
    held.stop();
    await vi.waitFor(() => {
      expect(refusals.filter((refusal) => refusal === 'unauthorized')).toHaveLength(FAILURE_LIMIT);
    });

    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(429);
    expect(leave.unexpectedErrors()).toEqual([]);
  });

  it('runs no more token checks at once than the lockout allows', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const held = heldChecks(remoteTokenChecker({ credentialName, platform: 'linux', env }));
    const { url, refusals } = await serve(env, { checkBearer: held.checkBearer });
    const extra = 5;

    const answers = Array.from({ length: FAILURE_LIMIT + extra }, () =>
      post(url, { authorization: `Bearer ${newToken()}` }),
    );
    await vi.waitFor(() => {
      expect(refusals.filter((refusal) => refusal === 'checking')).toHaveLength(extra);
    });
    expect(held.waiting()).toBe(FAILURE_LIMIT);
    held.stop();
    held.releaseAll();

    const statuses = (await Promise.all(answers)).map((answer) => answer.status);
    expect(statuses.filter((status) => status === 401)).toHaveLength(FAILURE_LIMIT);
    expect(statuses.filter((status) => status === 503)).toHaveLength(extra);
    expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(429);
  });

  it('frees the check count when a token check fails', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const check = remoteTokenChecker({ credentialName, platform: 'linux', env });
    let failing = FAILURE_LIMIT;
    const { url } = await serve(env, {
      checkBearer: (presented) => {
        if (failing === 0) return check(presented);
        failing -= 1;
        return Promise.reject(new Error('token file unreadable'));
      },
    });
    for (let attempt = 0; attempt < FAILURE_LIMIT; attempt += 1) {
      expect((await post(url, { authorization: `Bearer ${token}` })).status).toBe(500);
    }

    await expect(callCapabilities(url, token)).resolves.toMatchObject(reachedTools);
  });

  it('frees the request slot and reports a refusal, not a failure, when a client leaves during its body', async () => {
    const { env, writeToken } = installation();
    const token = newToken();
    writeToken(token);
    const check = remoteTokenChecker({ credentialName, platform: 'linux', env });
    let checked: (() => void) | undefined;
    const { url, server, errors, refusals } = await serve(env, {
      checkBearer: async (presented) => {
        const outcome = await check(presented);
        checked?.();
        return outcome;
      },
    });
    const leave = leaver(url, server);

    for (let attempt = 0; attempt < MAXIMUM_CONCURRENT_REQUESTS; attempt += 1) {
      await leave(
        token,
        new Promise<void>((resolve) => {
          checked = resolve;
        }),
        () => undefined,
      );
    }
    checked = undefined;

    await expect(callCapabilities(url, token)).resolves.toMatchObject(reachedTools);
    expect(errors).toEqual([]);
    expect(refusals.filter((refusal) => refusal === 'incomplete')).toHaveLength(
      MAXIMUM_CONCURRENT_REQUESTS,
    );
    expect(leave.unexpectedErrors()).toEqual([]);
  });
});

describe('the remote token check on a system install', () => {
  it("reads the token from the agent account's home, not from the system config directory", async () => {
    const accountHome = mkdtempSync(join(tmpdir(), 'stendar-mcp-agent-home-'));
    cleanups.push(() => {
      rmSync(accountHome, { recursive: true, force: true });
    });
    const systemConfig = installation();
    const agentDirectory = join(accountHome, '.config', 'stendar', 'agent-credentials');
    mkdirSync(agentDirectory, { recursive: true, mode: 0o700 });
    const agentToken = newToken();
    const systemToken = newToken();
    writeFileSync(
      join(agentDirectory, 'grok-bot.remote-token'),
      formatAgentRemoteTokenRecord({
        version: 1,
        sha256: agentRemoteTokenDigest(agentToken),
        createdAt: '2026-11-23T00:00:00.000Z',
        expiresAt: new Date(Date.now() + 90 * 86_400_000).toISOString(),
      }),
      { mode: 0o600 },
    );
    systemConfig.writeToken(systemToken);
    const check = remoteTokenChecker({
      credentialName,
      platform: 'linux',
      env: {},
      systemInstallation: () => true,
      accountHome: () => accountHome,
      now: () => new Date('2026-11-24T00:00:00.000Z'),
    });

    expect(await check(agentToken)).toBe('accepted');
    expect(await check(systemToken)).toBe('denied');
  });

  it('reads a token as owner-only only for the account named as its owner', async () => {
    const config = installation();
    config.writeToken(newToken());
    const name = credentialName;
    const ownUid = process.getuid?.() ?? 0;

    expect(
      (
        await readAgentRemoteToken({
          configDirectory: config.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
          name,
          ownerUid: ownUid,
        })
      ).kind,
    ).toBe('read');
    expect(
      await readAgentRemoteToken({
        configDirectory: config.env.STENDAR_LOCAL_RUNTIME_CONFIG_DIR,
        name,
        ownerUid: ownUid + 1,
      }),
    ).toEqual({ kind: 'invalid', reason: 'not_owner_only' });
  });
});
