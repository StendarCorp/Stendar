import { expect } from 'vitest';

export const matching = {
  any: (constructor: unknown): unknown => expect.any(constructor),
  anything: (): unknown => expect.anything(),
  arrayContaining: (expected: readonly unknown[]): unknown => expect.arrayContaining([...expected]),
  objectContaining: (expected: object): unknown => expect.objectContaining(expected),
  stringContaining: (expected: string): unknown => expect.stringContaining(expected),
  stringMatching: (expected: string | RegExp): unknown => expect.stringMatching(expected),
  not: {
    objectContaining: (expected: object): unknown => expect.not.objectContaining(expected),
  },
};
