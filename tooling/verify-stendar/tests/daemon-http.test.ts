import { createServer, type IncomingMessage, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';

import { readDaemonHealth, requestDaemonJson } from '../src/daemon-http.js';

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    ),
  );
});

async function listen(
  handler: (
    request: IncomingMessage,
    body: string,
  ) => { readonly status: number; readonly body: string },
): Promise<string> {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on('end', () => {
      const result = handler(request, Buffer.concat(chunks).toString('utf8'));
      response.writeHead(result.status, { 'content-type': 'application/json' });
      response.end(result.body);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('listener address is unavailable');
  }
  return `http://127.0.0.1:${String(address.port)}`;
}

describe('requestDaemonJson', () => {
  it('sends bearer GET requests with encoded query parameters', async () => {
    const seen: { readonly url: string | undefined; readonly authorization: string | undefined }[] =
      [];
    const baseUrl = await listen((request) => {
      seen.push({
        url: request.url,
        authorization: request.headers.authorization,
      });
      return { status: 200, body: JSON.stringify({ records: [] }) };
    });

    const value = await requestDaemonJson({
      baseUrl,
      path: '/local/financial/accounts',
      token: 'daemon-token',
      signal: new AbortController().signal,
      query: { workspaceId: 'workspace 1', profileId: 'profile_1' },
    });

    expect(value).toEqual({ records: [] });
    expect(seen).toEqual([
      {
        url: '/local/financial/accounts?workspaceId=workspace+1&profileId=profile_1',
        authorization: 'Bearer daemon-token',
      },
    ]);
  });

  it('treats HTTP 201 JSON as success for identity create', async () => {
    const seen: {
      readonly method: string | undefined;
      readonly authorization: string | undefined;
    }[] = [];
    const baseUrl = await listen((request) => {
      seen.push({
        method: request.method,
        authorization: request.headers.authorization,
      });
      return { status: 201, body: JSON.stringify({ identity: { id: 'ident_1' } }) };
    });

    const value = await requestDaemonJson({
      baseUrl,
      path: '/local/agent-identities',
      token: 'daemon-token',
      signal: new AbortController().signal,
      method: 'POST',
      body: { displayName: 'Verify Stendar MCP', profileId: null },
    });

    expect(value).toEqual({ identity: { id: 'ident_1' } });
    expect(seen).toEqual([
      {
        method: 'POST',
        authorization: 'Bearer daemon-token',
      },
    ]);
  });
});

describe('readDaemonHealth', () => {
  it.each([
    {
      name: 'a health body',
      status: 200,
      body: '{"status":"ok","startupNonce":"n1"}',
      kind: 'health',
    },
    { name: 'a body that is not JSON', status: 200, body: 'not json', kind: 'malformed' },
    {
      name: 'a JSON body without a startup nonce',
      status: 200,
      body: '{"status":"ok"}',
      kind: 'malformed',
    },
    { name: 'an error status', status: 503, body: '{}', kind: 'unanswered' },
  ])('reads $name as $kind', async ({ status, body, kind }) => {
    const baseUrl = await listen(() => ({ status, body }));
    const read = await readDaemonHealth(baseUrl, new AbortController().signal);
    expect(read.kind).toBe(kind);
  });
});
