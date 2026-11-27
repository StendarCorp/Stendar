import type { McpServer } from '@modelcontextprotocol/server';

export const connectionClientIdentity = (server: McpServer) => ({
  capabilities: server.server.getClientCapabilities(),
  info: server.server.getClientVersion(),
});
