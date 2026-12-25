import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { onTestFinished } from 'vitest';

export const failing = (
  method: 'lstatSync' | 'rmSync',
  code: string,
  concerns: (entry: string) => boolean,
): void => {
  const original = fs[method];
  const restore = (): void => {
    Object.assign(fs, { [method]: original });
    syncBuiltinESMExports();
  };
  onTestFinished(restore);
  Object.assign(fs, {
    [method]: (...values: readonly unknown[]): unknown => {
      const [entry] = values;
      if (typeof entry === 'string' && concerns(entry)) {
        throw Object.assign(new Error(`${code}: refused for this test, '${entry}'`), {
          code,
          syscall: 'lstat',
        });
      }
      return Reflect.apply(original, fs, values);
    },
  });
  syncBuiltinESMExports();
};
