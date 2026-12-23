import type {
  CallToolResult,
  InputRequiredResult,
  ServerContext,
  ToolAnnotations,
} from '@modelcontextprotocol/server';

export interface ToolDescription {
  readonly name: string;
  readonly description: string;
  readonly annotations: ToolAnnotations;
  readonly _meta?: Record<string, unknown>;
}

interface ListedTool extends ToolDescription {
  readonly inputSchema: Record<string, unknown>;
  readonly outputSchema: Record<string, unknown>;
}

export interface ToolListing {
  readonly instructions: string;
  readonly tools: readonly ListedTool[];
}

export interface ServedTool {
  readonly description: ToolDescription;
  readonly inputSchema: () => Record<string, unknown>;
  readonly outputSchema: () => Record<string, unknown>;
}

export type ToolRun = (context: ServerContext) => Promise<CallToolResult | InputRequiredResult>;
