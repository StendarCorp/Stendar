import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client, InMemoryTransport, type ClientOptions } from '@modelcontextprotocol/client';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createMCPServer } from '../src/server.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '../src/server-options.js';
import { connectStdio } from '../src/transports/stdio.js';

const BUDGET_FILE = join(import.meta.dirname, '..', 'context-budget.json');
const FIRST_ENVELOPED_REVISION = '2026-07-28';

const ResultSchema = z.object({ result: z.looseObject({}) });

const clientOptions = (revision: string): ClientOptions =>
  revision < FIRST_ENVELOPED_REVISION
    ? { supportedProtocolVersions: [revision] }
    : { versionNegotiation: { mode: { pin: revision } } };

const measure = async (revision: string) => {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const results: Record<string, unknown>[] = [];
  const send = serverTransport.send.bind(serverTransport);
  serverTransport.send = async (message, options) => {
    const parsed = ResultSchema.safeParse(message);
    if (parsed.success) results.push(parsed.data.result);
    await send(message, options);
  };
  const handle = connectStdio(
    () => createMCPServer({ credentialName: undefined, platform: 'linux', env: {} }),
    serverTransport,
  );
  const client = new Client({ name: 'context-budget', version: '0.0.0' }, clientOptions(revision));
  try {
    await client.connect(clientTransport);
    await client.listTools();
    expect(client.getNegotiatedProtocolVersion()).toBe(revision);
  } finally {
    await client.close();
    await handle.close();
  }
  const toolLists = results.filter((result) => 'tools' in result);
  const instructions = results.flatMap((result) =>
    typeof result.instructions === 'string' ? [result.instructions] : [],
  );
  expect([toolLists.length, instructions.length, toolLists[0]?.nextCursor]).toEqual([
    1,
    1,
    undefined,
  ]);
  return {
    toolListBytes: Buffer.byteLength(JSON.stringify(toolLists[0]), 'utf8'),
    instructionsBytes: Buffer.byteLength(instructions.join(''), 'utf8'),
  };
};

describe('the Stendar MCP context budget', () => {
  it('records in ai/mcp/context-budget.json the bytes of the tool list and server instructions that an agent receives, the largest across every protocol revision the server supports', async () => {
    const sizes = await Promise.all(SUPPORTED_PROTOCOL_VERSIONS.map(measure));
    const measured = {
      toolListBytes: Math.max(...sizes.map((size) => size.toolListBytes)),
      instructionsBytes: Math.max(...sizes.map((size) => size.instructionsBytes)),
    };

    expect(
      measured,
      'Copy the received sizes into ai/mcp/context-budget.json. A number larger than the base fails the pull request check unless a commit gives the reason in a "Context-Budget-Raised: <reason>" trailer.',
    ).toEqual(JSON.parse(readFileSync(BUDGET_FILE, 'utf8')));
  });
});
