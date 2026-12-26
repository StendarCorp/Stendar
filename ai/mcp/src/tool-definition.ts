import type {
  ServerContext,
  StandardSchemaV1,
  StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';

import type { ServedTool, ToolDescription, ToolRun } from './tool-listing.js';

const LISTED_SCHEMA_DIALECT = { target: 'draft-2020-12' } as const;

export interface ToolDefinition extends ServedTool {
  readonly accept: (input: unknown) => Promise<StandardSchemaV1.Result<ToolRun>>;
  readonly checkOutput: (output: unknown) => Promise<StandardSchemaV1.Result<unknown>>;
}

export const defineTool = <Input extends StandardSchemaWithJSON>(
  name: string,
  config: Omit<ToolDescription, 'name'> & {
    readonly inputSchema: Input;
    readonly outputSchema: StandardSchemaWithJSON;
  },
  run: (
    input: StandardSchemaWithJSON.InferOutput<Input>,
    context: ServerContext,
  ) => ReturnType<ToolRun>,
): ToolDefinition => {
  const { inputSchema, outputSchema, ...described } = config;
  const input: StandardSchemaV1.Props<
    unknown,
    StandardSchemaWithJSON.InferOutput<Input>
  > = inputSchema['~standard'];
  return {
    description: { name, ...described },
    inputSchema: () => inputSchema['~standard'].jsonSchema.input(LISTED_SCHEMA_DIALECT),
    outputSchema: () => outputSchema['~standard'].jsonSchema.output(LISTED_SCHEMA_DIALECT),
    accept: async (value) => {
      const accepted = await input.validate(value);
      return accepted.issues === undefined
        ? { value: (context) => run(accepted.value, context) }
        : accepted;
    },
    checkOutput: async (value) => outputSchema['~standard'].validate(value),
  };
};
