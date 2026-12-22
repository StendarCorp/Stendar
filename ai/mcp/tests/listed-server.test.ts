import { Client, InMemoryTransport, type ClientOptions } from '@modelcontextprotocol/client';
import type { McpServer } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createListedServer } from '../src/listed-server.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../src/server-options.js';
import { createMCPServer, type MCPServerConfig } from '../src/server.js';
import { toolLoader, type ToolLoader } from '../src/tool-loader.js';
import { connectStdio } from '../src/transports/stdio.js';
import { matching } from '../../../tests/matchers.js';

const FIRST_ENVELOPED_REVISION = '2026-07-28';
const config: MCPServerConfig = { credentialName: undefined, platform: 'linux', env: {} };

const loadTools = toolLoader((error) => {
  throw error;
});
const listedWith = (loader: ToolLoader) => () => createListedServer(loader, () => config);

const servers = {
  listed: listedWith(loadTools),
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

  const answersOnBoth = (name: string, input: Record<string, unknown>) =>
    onBoth(FIRST_ENVELOPED_REVISION, (client) => client.callTool({ name, arguments: input }));

  it('runs a call it accepts, which then stops at the missing credential', async () => {
    const { listed, loaded } = await answersOnBoth('stendar_emergency_stop', {
      scope: { kind: 'global' },
      idempotencyKey: 'k',
    });

    expect(listed).toMatchObject({
      isError: true,
      structuredContent: {
        tool: 'stendar_emergency_stop',
        outcome: 'blocked',
        error: { code: 'credential_not_configured' },
      },
    });
    expect(listed).toEqual(loaded);
  });

  it.each([
    [
      'a missing field',
      'stendar_emergency_stop',
      { scope: { kind: 'global' } },
      /^Input validation error: .*stendar_emergency_stop: idempotencyKey: .*received undefined/u,
    ],
    [
      'a field that no tool takes',
      'stendar_capabilities',
      { extra: true },
      /^Input validation error: .*stendar_capabilities: Unrecognized key: "extra"$/u,
    ],
  ])(
    'refuses a call with %s for that field, before the tool looks for its credential',
    async (_label, name, input, refusal) => {
      const { listed, loaded } = await answersOnBoth(name, input);

      expect(listed).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: matching.stringMatching(refusal) }],
      });
      expect(listed.structuredContent).toBeUndefined();
      expect(JSON.stringify(listed)).not.toContain('credential_not_configured');
      expect(listed).toEqual(loaded);
    },
  );

  it('serves the same approval card page as the fully loaded server', async () => {
    const { listed, loaded } = await onBoth(FIRST_ENVELOPED_REVISION, (client) =>
      client.readResource({ uri: 'ui://stendar/approval-card' }),
    );

    expect(listed).toEqual(loaded);
  });

  it('says that a call sent nothing when its tools cannot load, also when the call continues an earlier one', async () => {
    const answer = await withClient(
      listedWith(() => Promise.resolve({ kind: 'failed' })),
      FIRST_ENVELOPED_REVISION,
      (client) =>
        client.request(
          {
            method: 'tools/call',
            params: { name: 'stendar_plan_propose', arguments: {}, requestState: 'earlier' },
          },
          z.unknown(),
        ),
    );

    expect(answer).toMatchObject({
      isError: true,
      content: [
        {
          type: 'text',
          text: "Stendar's tools could not load, so this call sent nothing to Stendar. Restart this app to try again.",
        },
      ],
    });
  });
});
