import { McpServer } from '@modelcontextprotocol/server';
import listing from '#tool-listing' with { type: 'json' };

import { registerApprovalCard } from './approval-card-resource.js';
import { serverIdentity, serverOptions } from './server-options.js';
import type { MCPServerConfig, ToolSet } from './server.js';
import type { ToolDefinition } from './tool-definition.js';
import type { ServedTool } from './tool-listing.js';
import { toolsNotLoaded, type ToolCode, type ToolLoader } from './tool-loader.js';
import { registerTools } from './tool-registration.js';

const listedTools = listing.tools.map(
  ({ inputSchema, outputSchema, ...description }): ServedTool => ({
    description,
    inputSchema: () => inputSchema,
    outputSchema: () => outputSchema,
  }),
);

export function createListedServer(
  loadTools: ToolLoader,
  configure: (code: ToolCode) => MCPServerConfig,
): McpServer {
  let created: ToolSet | undefined;
  const toolSet = async (): Promise<ToolSet | undefined> => {
    const loaded = await loadTools();
    if (loaded.kind === 'failed') return undefined;
    return (created ??= loaded.code.createToolSet(server, configure(loaded.code)));
  };
  const definition = async (name: string): Promise<ToolDefinition> => {
    const tools = await toolSet();
    if (tools === undefined) throw toolsNotLoaded(name);
    return tools.definition(name);
  };
  const approvalCard = async (): Promise<string> => {
    const loaded = await loadTools();
    if (loaded.kind === 'failed') throw toolsNotLoaded();
    return loaded.code.APP_CARD_HTML;
  };
  const server: McpServer = new McpServer(serverIdentity({}), {
    ...serverOptions,
    instructions: listing.instructions,
    requestState: {
      verify: async (state, context) => (await toolSet())?.verifyRequestState(state, context),
    },
  });
  registerTools(server, listedTools, definition);
  registerApprovalCard(server, approvalCard);
  return server;
}
