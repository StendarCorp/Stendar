import { describe, expect, it } from 'vitest';
import { lintWorkspaceFixture } from '../workspace-fixture.js';

const rule = 'pagination-policy(counted-cursor-pages)';
const recursionRule = 'pagination-policy(counted-cursor-recursion)';

function lintCursorLoop(body: readonly string[]) {
  return lintWorkspaceFixture({
    parent: 'interfaces/cli/src/integration',
    files: {
      'module.ts': [
        'interface Page {',
        '  readonly nextCursor: string | null;',
        '  readonly nextToken: string | null;',
        '  readonly after: string | null;',
        '  readonly next: string | null;',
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
  [
    'a for loop whose test reads the cursor it carries',
    [
      'let cursor: string | undefined = undefined;',
      'for (; cursor !== "end"; ) {',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  cursor = read.nextCursor;',
      '}',
      'return "malformed";',
    ],
  ],
  [
    'a for loop whose test reads a flag the pages set',
    [
      'let cursor: string | undefined;',
      'let done = false;',
      'for (; !done; ) {',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) done = true;',
      '  else cursor = read.nextCursor;',
      '}',
      'return "missing";',
    ],
  ],
  [
    'an endless outer loop whose counted inner loop reads the cursor',
    [
      'let cursor: string | undefined;',
      'while (true) {',
      '  for (let attempt = 0; attempt < 3; attempt += 1) {',
      '    const read = await page(cursor);',
      '    if (read.nextCursor === null) return "missing";',
      '    cursor = read.nextCursor;',
      '  }',
      '}',
    ],
  ],
  [
    'a loop that carries a page token',
    [
      'let pageToken: string | undefined;',
      'while (true) {',
      '  const read = await page(pageToken);',
      '  if (read.nextToken === null) return "missing";',
      '  pageToken = read.nextToken;',
      '}',
    ],
  ],
  [
    'a loop that carries an after marker',
    [
      'let after: string | undefined;',
      'while (true) {',
      '  const read = await page(after);',
      '  if (read.after === null) return "missing";',
      '  after = read.after;',
      '}',
    ],
  ],
  [
    'a loop that carries the next marker on a record it keeps',
    [
      'const asking = { next: undefined as string | undefined };',
      'while (true) {',
      '  const read = await page(asking.next);',
      '  if (read.next === null) return "missing";',
      '  asking.next = read.next;',
      '}',
    ],
  ],
  [
    'a loop that carries the cursor of a page in a name of its own',
    [
      'let mark: string | undefined;',
      'while (true) {',
      '  const read = await page(mark);',
      '  if (read.nextCursor === null) return "missing";',
      '  mark = read.nextCursor;',
      '}',
    ],
  ],
  [
    'a loop whose count only rises and meets no bound',
    [
      'let cursor: string | undefined;',
      'let seen = 0;',
      'while (seen >= 0) {',
      '  seen += 1;',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  cursor = read.nextCursor;',
      '}',
      'return "malformed";',
    ],
  ],
  [
    'a loop that asks for the next page through a step it calls',
    [
      'const asking = { nextCursor: undefined as string | undefined };',
      'const step = async (): Promise<boolean> => {',
      '  const read = await page(asking.nextCursor);',
      '  if (read.nextCursor === null) return false;',
      '  asking.nextCursor = read.nextCursor;',
      '  return true;',
      '};',
      'while (await step()) {}',
      'return "missing";',
    ],
  ],
] as const;

describe('integration: a cursor loop in the command line interface counts its pages', () => {
  it.each(uncounted)('rejects %s and names the pager that bounds the pages', (_name, body) => {
    const result = lintCursorLoop(body);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
    expect(result.output).toContain('findInCursorPages');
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

  it('accepts a while loop whose test reads a page count its body raises', () => {
    const result = lintCursorLoop([
      'let cursor: string | undefined;',
      'let visited = 0;',
      'while (visited < 10) {',
      '  visited += 1;',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  cursor = read.nextCursor;',
      '}',
      'return "malformed";',
    ]);
    expect(result.status, result.output).toBe(0);
  });

  it('accepts a loop that reads one page and carries no cursor out of it', () => {
    const result = lintCursorLoop([
      'while (true) {',
      '  const cursor = undefined;',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  return read.nextCursor;',
      '}',
    ]);
    expect(result.status, result.output).toBe(0);
  });

  it('rejects a loop that draws its pages from an endless async iterable', () => {
    const result = lintWorkspaceFixture({
      parent: 'interfaces/cli/src/integration',
      files: {
        'module.ts': [
          'interface Page {',
          '  readonly nextCursor: string | null;',
          '}',
          'declare const pages: (cursor: string | undefined) => AsyncIterable<Page>;',
          'export const find = async (): Promise<string> => {',
          '  let cursor: string | undefined;',
          '  for await (const read of pages(cursor)) {',
          '    if (read.nextCursor === null) return "missing";',
          '    cursor = read.nextCursor;',
          '  }',
          '  return "missing";',
          '};',
          '',
        ].join('\n'),
      },
    });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(rule);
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

function lintRecursivePager(body: readonly string[]) {
  return lintWorkspaceFixture({
    parent: 'interfaces/cli/src/integration',
    files: {
      'module.ts': [
        'interface Page {',
        '  readonly nextCursor: string | null;',
        '}',
        'declare const page: (cursor: string | undefined) => Promise<Page>;',
        ...body,
        '',
      ].join('\n'),
    },
  });
}

describe('integration: a recursive pager in the command line interface counts its pages', () => {
  it('rejects a pager that calls itself with the cursor of the page it read', () => {
    const result = lintRecursivePager([
      'export const find = async (cursor?: string): Promise<string> => {',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  return find(read.nextCursor);',
      '};',
    ]);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(recursionRule);
    expect(result.output).toContain('Carry a page number into each call');
  });

  it('rejects a pager that calls itself with the cursor named in an argument it builds', () => {
    const result = lintRecursivePager([
      'export const find = async (input: { readonly cursor?: string }): Promise<string> => {',
      '  const read = await page(input.cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  return find({ cursor: read.nextCursor });',
      '};',
    ]);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(recursionRule);
  });

  it('rejects a pager on a record that calls itself through the record', () => {
    const result = lintRecursivePager([
      'export const reader = {',
      '  find: async (cursor: string | undefined): Promise<string> => {',
      '    const read = await page(cursor);',
      '    if (read.nextCursor === null) return "missing";',
      '    return reader.find(read.nextCursor);',
      '  },',
      '};',
    ]);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(recursionRule);
  });

  it('rejects an Effect loop that repeats on the cursor a page names', () => {
    const result = lintWorkspaceFixture({
      parent: 'interfaces/cli/src/integration',
      files: {
        'module.ts': [
          "import { Effect } from 'effect';",
          'interface Page {',
          '  readonly nextCursor: string | null;',
          '}',
          'declare const readPage: (cursor: string | undefined) => Effect.Effect<Page>;',
          'export const find = Effect.iterate(undefined as string | undefined, {',
          '  while: (cursor) => cursor !== null,',
          '  body: (cursor) => Effect.map(readPage(cursor), (read) => read.nextCursor ?? undefined),',
          '});',
          '',
        ].join('\n'),
      },
    });
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(recursionRule);
  });

  it('accepts a recursive pager that carries a page number into each call', () => {
    const result = lintRecursivePager([
      'export const find = async (visited: number, cursor?: string): Promise<string> => {',
      '  if (visited >= 10) return "malformed";',
      '  const read = await page(cursor);',
      '  if (read.nextCursor === null) return "missing";',
      '  return find(visited + 1, read.nextCursor);',
      '};',
    ]);
    expect(result.status, result.output).toBe(0);
  });
});
