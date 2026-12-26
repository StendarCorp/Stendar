import type {
  McpServer,
  StandardSchemaV1,
  StandardSchemaWithJSON,
  ToolCallback,
} from '@modelcontextprotocol/server';

import type { ToolDefinition } from './tool-definition.js';
import type { ServedTool, ToolRun } from './tool-listing.js';

type ToolRunSchema = StandardSchemaWithJSON<unknown, ToolRun>;

const listedSchema = <Output>(
  schema: () => Record<string, unknown>,
  validate: (value: unknown) => Promise<StandardSchemaV1.Result<Output>>,
): StandardSchemaWithJSON<unknown, Output> => ({
  '~standard': {
    version: 1,
    vendor: 'stendar',
    jsonSchema: { input: schema, output: schema },
    validate,
  },
});

const runAccepted: ToolCallback<ToolRunSchema> = (run, context) => run(context);

export const registerTools = (
  server: McpServer,
  tools: readonly ServedTool[],
  definition: (name: string) => Promise<ToolDefinition>,
): void => {
  for (const { description, inputSchema, outputSchema } of tools) {
    const { name, ...described } = description;
    server.registerTool<StandardSchemaWithJSON, ToolRunSchema>(
      name,
      {
        ...described,
        inputSchema: listedSchema(inputSchema, async (value) =>
          (await definition(name)).accept(value),
        ),
        outputSchema: listedSchema(outputSchema, async (value) =>
          (await definition(name)).checkOutput(value),
        ),
      },
      runAccepted,
    );
  }
};
