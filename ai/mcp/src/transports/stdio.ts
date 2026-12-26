import {
  isJSONRPCResultResponse,
  type JSONRPCMessage,
  type McpServer,
} from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';

export type StdioTransport = NonNullable<Parameters<typeof serveStdio>[1]>['transport'];

const listsTools = (message: JSONRPCMessage): boolean =>
  isJSONRPCResultResponse(message) && 'tools' in message.result;

export const stdioTransportThatReports = (toolsListed: () => void): StdioServerTransport => {
  const transport = new StdioServerTransport();
  const send = transport.send.bind(transport);
  transport.send = async (message) => {
    await send(message);
    if (listsTools(message)) toolsListed();
  };
  return transport;
};

export function connectStdio(
  factory: () => McpServer,
  transport?: StdioTransport,
): ReturnType<typeof serveStdio> {
  return serveStdio(factory, transport === undefined ? {} : { transport });
}
