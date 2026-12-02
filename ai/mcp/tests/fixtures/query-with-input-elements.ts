import { expect } from 'vitest';
import { matching } from '../../../../tests/matchers.js';

export const queryWithInputElements = (elements: number) => ({
  name: 'stendar_query',
  arguments: {
    kind: 'action.list',
    arguments: { samples: Array.from({ length: elements - 3 }, () => null) },
  },
});

export function expectToolInputLimitError(result: unknown, maximum: number): void {
  expect(result).toMatchObject({
    isError: true,
    content: [
      {
        type: 'text',
        text: matching.stringContaining(
          `arguments contain more than the maximum of ${maximum} elements`,
        ),
      },
    ],
  });
  expect(result).not.toHaveProperty('structuredContent');
}
