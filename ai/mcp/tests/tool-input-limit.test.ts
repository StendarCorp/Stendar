import { describe, expect, it } from 'vitest';
import { parseMaxToolInputElements } from '../src/index.js';
import { compileFailures } from './compile-fail.js';

describe('tool input limit configuration', () => {
  it('rejects zero in both interfaces at compile time', () => {
    const diagnostics = compileFailures('tool-input-limit-compile-fail');
    expect(diagnostics).toHaveLength(2);
    for (const fixture of ['http-endpoint-options.ts', 'server-config.ts']) {
      expect(diagnostics).toContainEqual({ code: 2322, file: fixture });
    }
  }, 35_000);
});

describe('parseMaxToolInputElements', () => {
  it.each([1, Number.MAX_SAFE_INTEGER])('accepts the boundary limit %s', (limit) => {
    expect(parseMaxToolInputElements(limit)).toBe(limit);
    expect(parseMaxToolInputElements(String(limit))).toBe(limit);
  });

  it.each([0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, true])(
    'rejects %s as a limit',
    (value) => {
      expect(parseMaxToolInputElements(value)).toBeUndefined();
    },
  );
});
