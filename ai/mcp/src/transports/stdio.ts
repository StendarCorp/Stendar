import type { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

export type StdioTransport = NonNullable<Parameters<typeof serveStdio>[1]>['transport'];

export function connectStdio(
  factory: () => McpServer,
  transport?: StdioTransport,
): ReturnType<typeof serveStdio> {
  return serveStdio(factory, transport === undefined ? {} : { transport });
}
