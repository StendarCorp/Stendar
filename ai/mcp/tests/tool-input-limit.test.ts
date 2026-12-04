import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parseMaxToolInputElements } from '../src/index.js';

const project = fileURLToPath(
  new URL('./fixtures/tool-input-limit-compile-fail/tsconfig.json', import.meta.url),
);

describe('tool input limit configuration', () => {
  it('rejects zero in both interfaces at compile time', () => {
    const config = ts.getParsedCommandLineOfConfigFile(
      project,
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
        },
      },
    );
    if (config === undefined) throw new Error('Could not read the compile-fail fixture project');
    expect(config.errors).toEqual([]);

    const program = ts.createProgram(config.fileNames, config.options);
    const diagnostics = ts.getPreEmitDiagnostics(program).map((diagnostic) => ({
      code: diagnostic.code,
      file: basename(diagnostic.file?.fileName ?? ''),
    }));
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
