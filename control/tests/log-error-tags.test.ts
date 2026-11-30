import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { logErrorTag } from '@stendar/control/resources';

const keyShaped = (): string => `K${randomBytes(32).toString('hex').slice(1)}`;

describe('logErrorTag', () => {
  it.each([
    [
      'the listed tag of an error whose name is another listed name',
      Object.assign(new TypeError('refused'), { _tag: 'ResourceUnavailable' }),
      'ResourceUnavailable',
    ],
    ['the name of a built-in error', new RangeError('out of range'), 'RangeError'],
    [
      'Unclassified for an error named with an API-key-shaped string',
      Object.assign(new Error('refused'), { name: keyShaped() }),
      'Unclassified',
    ],
    [
      'Unclassified for an API-key-shaped tag on a built-in error',
      Object.assign(new TypeError('refused'), { _tag: keyShaped() }),
      'Unclassified',
    ],
    [
      'Unclassified for a value that is not an error, even with a listed tag',
      { _tag: 'StorageTransactionError' },
      'Unclassified',
    ],
    ['Unclassified for a thrown string', 'StorageTransactionError', 'Unclassified'],
  ])('returns %s', (_case, failure, expected) => {
    expect(logErrorTag(failure)).toBe(expected);
  });
});
