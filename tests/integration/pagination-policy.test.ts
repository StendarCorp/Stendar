import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'pagination-policy(counted-cursor-pages)';

function lintCursorLoop(body: readonly string[]) {
  return lintWorkspaceFixture({
    parent: 'interfaces/cli/src/integration',
    files: {
      'module.ts': [
        'interface Page {',
        '  readonly nextCursor: string | null;',
        '}',
        'declare const page: (cursor: string | undefined) => Promise<Page>;',
        'export const find = async (): Promise<string> => {',
        ...body.map((line) => `  ${line}`),
        '};',
        '',
      ].join('\n'),
    },
  });
}

const uncounted = [
  [
    'a while loop that remembers the cursors it has asked for',
    [
      'const asked = new Set<string>();',
      'let cursor: string | undefined;',
      'while (true) {',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  if (asked.has(read.nextCursor)) return "malformed";',
      '  asked.add(read.nextCursor);',
      '  cursor = read.nextCursor;',
      '}',
    ],
  ],
  [
    'a do-while loop that stops only when a page names no cursor',
    [
      'let cursor: string | undefined;',
      'do {',
      '  const read = await page(cursor);',
      '  cursor = read.nextCursor ?? undefined;',
      '} while (cursor !== undefined);',
      'return "missing";',
    ],
  ],
  [
    'a for loop with no test',
    [
      'let cursor: string | undefined;',
      'for (;;) {',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  cursor = read.nextCursor;',
      '}',
    ],
  ],
] as const;

describe('integration: a cursor loop in the command line interface counts its pages', () => {
  it.each(uncounted)('rejects %s and names the pager that bounds the pages', (_name, body) => {
    const result = lintCursorLoop(body);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('walkCursorPages');
  });

  it('accepts a counted page loop that reports when the count runs out', () => {
    const result = lintCursorLoop([
      'let cursor: string | undefined;',
      'for (let visited = 0; visited < 10; visited += 1) {',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  cursor = read.nextCursor;',
      '}',
      'return "malformed";',
    ]);
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a loop over a listing that names a cursor option', () => {
    const result = lintWorkspaceFixture({
      parent: 'interfaces/cli/src/integration',
      files: {
        'module.ts': [
          'declare const option: (flag: string) => void;',
          'export const register = (): void => {',
          "  for (const name of ['orders', 'fills']) {",
          '    option(`--cursor <cursor> ${name}`);',
          '  }',
          '};',
          '',
        ].join('\n'),
      },
    });
    expect(result.status, result.output).toBe(0);
  });
});
