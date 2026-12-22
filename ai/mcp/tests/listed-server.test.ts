import { Client, InMemoryTransport, type ClientOptions } from '@modelcontextprotocol/client';
import type { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';

import { createListedServer } from '../src/listed-server.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../src/server-options.js';
import { createMCPServer, type MCPServerConfig } from '../src/server.js';
import { connectStdio } from '../src/transports/stdio.js';

const FIRST_ENVELOPED_REVISION = '2026-07-28';
const config: MCPServerConfig = { credentialName: undefined, platform: 'linux', env: {} };

const servers = {
  listed: () => createListedServer(() => Promise.resolve(config)),
  loaded: () => createMCPServer(config),
};

const clientOptions = (revision: string): ClientOptions =>
  revision < FIRST_ENVELOPED_REVISION
    ? { supportedProtocolVersions: [revision] }
    : { versionNegotiation: { mode: { pin: revision } } };

const withClient = async <T>(
  factory: () => McpServer,
  revision: string,
  use: (client: Client) => Promise<T>,
): Promise<T> => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const handle = connectStdio(factory, serverTransport);
  const client = new Client({ name: 'listed-server', version: '0.0.0' }, clientOptions(revision));
  try {
    await client.connect(clientTransport);
    return await use(client);
  } finally {
    await client.close();
    await handle.close();
  }
};

const onBoth = async <T>(revision: string, use: (client: Client) => Promise<T>) => ({
  listed: await withClient(servers.listed, revision, use),
  loaded: await withClient(servers.loaded, revision, use),
});

describe('the server that answers from the built tool list', () => {
  it.each(SUPPORTED_PROTOCOL_VERSIONS)(
    'tells a %s client the same about Stendar as the fully loaded server',
    async (revision) => {
      const { listed, loaded } = await onBoth(revision, async (client) => ({
        server: client.getServerVersion(),
        capabilities: client.getServerCapabilities(),
        instructions: client.getInstructions(),
        tools: await client.listTools(),
        resources: await client.listResources(),
      }));

      expect(listed.tools.tools.length).toBeGreaterThan(0);
      expect(listed).toEqual(loaded);
    },
  );

  it.each([
    [
      'a call it accepts',
      'stendar_emergency_stop',
      { scope: { kind: 'global' }, idempotencyKey: 'k' },
    ],
    ['a call with a missing field', 'stendar_emergency_stop', { scope: { kind: 'global' } }],
    ['a call with a field no tool takes', 'stendar_capabilities', { extra: true }],
  ])('answers %s the way the fully loaded server does', async (_label, name, input) => {
    const { listed, loaded } = await onBoth(FIRST_ENVELOPED_REVISION, (client) =>
      client.callTool({ name, arguments: input }),
    );

    expect(listed.isError).toBe(true);
    expect(listed).toEqual(loaded);
  });

  it('serves the same approval card page as the fully loaded server', async () => {
    const { listed, loaded } = await onBoth(FIRST_ENVELOPED_REVISION, (client) =>
      client.readResource({ uri: 'ui://stendar/approval-card' }),
    );

    expect(listed).toEqual(loaded);
  });
});
