import { McpServer } from '@modelcontextprotocol/server';
import listing from '#tool-listing' with { type: 'json' };

import { registerApprovalCard } from './approval-card-resource.js';
import { serverIdentity, serverOptions } from './server-options.js';
import type { MCPServerConfig, ToolSet } from './server.js';
import type { ServedTool } from './tool-listing.js';
import { registerTools } from './tool-registration.js';

const listedTools = listing.tools.map(
  ({ inputSchema, outputSchema, ...description }): ServedTool => ({
    description,
    inputSchema: () => inputSchema,
    outputSchema: () => outputSchema,
  }),
);

export const loadTools = () => import('./server.js');

export function createListedServer(readConfig: () => Promise<MCPServerConfig>): McpServer {
  let loading: Promise<ToolSet> | undefined;
  const load = async (): Promise<ToolSet> => {
    const { createToolSet } = await loadTools();
    return createToolSet(server, await readConfig());
  };
  const toolSet = (): Promise<ToolSet> => (loading ??= load());
  const server: McpServer = new McpServer(serverIdentity({}), {
    ...serverOptions,
    instructions: listing.instructions,
    requestState: {
      verify: async (state, context) => (await toolSet()).verifyRequestState(state, context),
    },
  });
  registerTools(server, listedTools, async (name) => (await toolSet()).definition(name));
  registerApprovalCard(server, async () => (await import('./approval-card-app.js')).APP_CARD_HTML);
  return server;
}
