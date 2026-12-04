import { z } from 'zod';

const toolInputLimit = z.preprocess(
  (value) => (typeof value === 'string' && /^\d+$/u.test(value) ? Number(value) : value),
  z.int().positive().brand<'MaxToolInputElements'>(),
);

export type MaxToolInputElements = z.output<typeof toolInputLimit>;

export const DEFAULT_MAX_TOOL_INPUT_ELEMENTS = toolInputLimit.parse(16_384);

export function parseMaxToolInputElements(value: unknown): MaxToolInputElements | undefined {
  return toolInputLimit.safeParse(value).data;
}
