import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COVERAGE_FLAGS,
  parseArguments,
  renderMarkdown,
  run,
  summarizeCoverage,
} from '../ci/coverage-baseline.ts';
import type { CoverageMap } from '../ci/coverage-baseline.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { matching } from '../../tests/matchers.js';

const repoRoot = '/repo';

const range = (line: number, column: number, endLine = line, endColumn: number | null = null) => ({
  start: { line, column },
  end: { line: endLine, column: endColumn },
});

type Range = ReturnType<typeof range>;
type Hits<T> = readonly [Range, T];

function mapEntry({
  statements = [],
  functions = [],
  branches = [],
}: {
  readonly statements?: readonly Hits<number>[];
  readonly functions?: readonly Hits<number>[];
  readonly branches?: readonly (readonly [string, Range, readonly number[]])[];
}) {
  return {
    path: 'as written by the run',
    statementMap: Object.fromEntries(statements.map(([where], index) => [index, where])),
    s: Object.fromEntries(statements.map(([, hits], index) => [index, hits])),
    fnMap: Object.fromEntries(
      functions.map(([where], index) => [index, { name: 'f', decl: where, loc: where }]),
    ),
    f: Object.fromEntries(functions.map(([, hits], index) => [index, hits])),
    branchMap: Object.fromEntries(
      branches.map(([type, where, hits], index) => [
        index,
        { type, loc: where, locations: hits.map(() => where) },
      ]),
    ),
    b: Object.fromEntries(branches.map(([, , hits], index) => [index, hits])),
  };
}

const sourceText = (lines: number, branches: number): string =>
  Array.from({ length: lines }, (_, index) => (index < branches ? 'if (go);' : 'go();')).join('\n');

function fileCoverage(
  file: string,
  { statements, branches = [] }: { statements: number[]; branches?: [number, number][] },
) {
  const path = `${repoRoot}/${file}`;
  return {
    [path]: {
      ...mapEntry({
        statements: statements.map((hits, index) => [range(index + 1, 0), hits]),
        branches: branches.map((hits, index) => ['if', range(index + 1, 0), hits]),
      }),
      path,
    },
  };
}

type Coverage = ReturnType<typeof fileCoverage>;

const packageRun = (path: string, ...coverage: Coverage[]) => ({
  path,
  coverage: Object.assign({}, ...coverage) as Coverage,
});

const packages = [
  { name: '@stendar/control', path: 'control' },
  { name: 'local-runtime', path: 'internal/apps/local-runtime' },
];

const linesMatching = (path: string, pattern: RegExp): readonly number[] =>
  readFileSync(path, 'utf8')
    .split('\n')
    .flatMap((text, index) => (pattern.test(text) ? [index + 1] : []));

describe('coverage baseline', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('merges hits from every package run, so a file tested only through another package counts as covered', () => {
    const summary = summarizeCoverage({
      repoRoot,
      packages,
      sourceFiles: ['control/src/books/ledger.ts'],
      readSource: () => sourceText(4, 1),
      moneyPathRoots: ['control/src/books'],
      coverageMaps: [
        packageRun(
          'control',
          fileCoverage('control/src/books/ledger.ts', {
            statements: [1, 0, 0, 0],
            branches: [[1, 0]],
          }),
        ),
        packageRun(
          'internal/apps/local-runtime',
          fileCoverage('control/src/books/ledger.ts', {
            statements: [0, 2, 2, 0],
            branches: [[0, 3]],
          }),
        ),
      ],
    });

    expect(summary.packages).toEqual([
      matching.objectContaining({
        name: '@stendar/control',
        files: 1,
        loadedFiles: 1,
        unloadedFiles: [],
        lines: { total: 4, covered: 3, pct: 75 },
        branches: { total: 2, covered: 2, pct: 100 },
      }),
    ]);
    expect(summary.moneyPath.belowThreshold).toEqual([]);
  });

  it('counts only tracked src files, attributes each to its package, and lists source no test loads', () => {
    const summary = summarizeCoverage({
      repoRoot,
      packages,
      sourceFiles: [
        'control/src/actions/run.ts',
        'internal/apps/local-runtime/src/connections/open.ts',
        'internal/apps/local-runtime/src/connections/idle.ts',
      ],
      readSource: (file) => (file.startsWith('control/') ? sourceText(2, 0) : sourceText(3, 2)),
      moneyPathRoots: ['internal/apps/local-runtime/src/connections'],
      coverageMaps: [
        fileCoverage('control/src/actions/run.ts', { statements: [1, 1] }),
        fileCoverage('internal/apps/local-runtime/src/connections/open.ts', {
          statements: [1, 1, 0],
          branches: [
            [1, 0],
            [0, 0],
          ],
        }),
        fileCoverage('internal/apps/local-runtime/tests/fixtures.ts', { statements: [1] }),
        fileCoverage('control/dist/actions/run.js', { statements: [0] }),
      ].map((coverage) => packageRun('control', coverage)),
    });

    expect(
      summary.packages.map((row) => [row.name, row.loadedFiles, row.files, row.lines.pct]),
    ).toEqual([
      ['@stendar/control', 1, 1, 100],
      ['local-runtime', 1, 2, 66.6],
    ]);
    expect(summary.packages[1]?.unloadedFiles).toEqual([
      'internal/apps/local-runtime/src/connections/idle.ts',
    ]);
    expect(summary.moneyPath.roots).toEqual([
      matching.objectContaining({
        root: 'internal/apps/local-runtime/src/connections',
        files: 2,
        loadedFiles: 1,
        branches: { total: 4, covered: 1, pct: 25 },
      }),
    ]);
    expect(summary.moneyPath.belowThreshold).toEqual([
      {
        file: 'internal/apps/local-runtime/src/connections/idle.ts',
        loaded: false,
        branches: null,
        lines: null,
      },
      {
        file: 'internal/apps/local-runtime/src/connections/open.ts',
        loaded: true,
        branches: { total: 4, covered: 1, pct: 25 },
        lines: { total: 3, covered: 2, pct: 66.6 },
      },
    ]);
  });

  it('lists a money-path file under the branch threshold but not one at it or one without branches', () => {
    const summary = summarizeCoverage({
      repoRoot,
      packages,
      sourceFiles: [
        'control/src/authority/a.ts',
        'control/src/authority/b.ts',
        'control/src/authority/c.ts',
      ],
      readSource: (file) => (file.endsWith('c.ts') ? sourceText(1, 0) : sourceText(5, 5)),
      moneyPathRoots: ['control/src/authority'],
      threshold: 80,
      coverageMaps: [
        fileCoverage('control/src/authority/a.ts', {
          statements: [1, 1, 1, 1, 1],
          branches: [
            [1, 1],
            [1, 1],
            [1, 0],
            [1, 0],
            [1, 1],
          ],
        }),
        fileCoverage('control/src/authority/b.ts', {
          statements: [1, 1, 1, 1, 1],
          branches: [
            [1, 1],
            [1, 0],
            [1, 0],
            [1, 0],
            [1, 1],
          ],
        }),
        fileCoverage('control/src/authority/c.ts', { statements: [0] }),
      ].map((coverage) => packageRun('control', coverage)),
    });

    expect(summary.moneyPath.belowThreshold.map((row) => [row.file, row.branches?.pct])).toEqual([
      ['control/src/authority/b.ts', 70],
    ]);
    const markdown = renderMarkdown(summary);
    expect(markdown).toContain('| `control/src/authority/b.ts` | 70% (7/10) | 100% (5/5) |');
    expect(markdown).toContain('| **All money-path roots** |');
  });

  describe('rests every column on the source file', () => {
    const file = 'control/src/books/ledger.ts';
    const summarize = (
      source: readonly string[],
      ...runs: readonly [string, ReturnType<typeof mapEntry>][]
    ) => {
      const summary = summarizeCoverage({
        repoRoot,
        packages,
        sourceFiles: [file],
        readSource: () => source.join('\n'),
        moneyPathRoots: ['control/src/books'],
        coverageMaps: runs.map(([path, entry]) => ({
          path,
          coverage: { [`${repoRoot}/${file}`]: entry },
        })),
      });
      const [row] = summary.packages;
      return { row, summary, markdown: renderMarkdown(summary) };
    };

    it('counts each line, branch and function once when one map lists the file twice, as a bundle beside the source does', () => {
      const { row, summary } = summarize(
        ['const pick = (a, b) => {', '  if (a) go(b);', '  return a ?? b;', '};'],
        [
          'control',
          mapEntry({
            statements: [
              [range(1, 13, 4, 1), 1],
              [range(2, 2, 2, 15), 2],
              [range(2, 9, 2, 15), 0],
              [range(3, 2, 3, 16), 2],
              [range(1, 13, 1), 1],
              [range(2, 2), 3],
              [range(2, 8), 0],
              [range(3, 2), 3],
            ],
            functions: [
              [range(1, 23, 4, 1), 0],
              [range(1, 22, 3), 3],
            ],
            branches: [
              ['if', range(2, 2, 2, 15), [0, 2]],
              ['binary-expr', range(3, 9, 3, 15), [2, 0]],
              ['if', range(2, 1), [0, 3]],
              ['binary-expr', range(3, 8), [3, 0]],
            ],
          }),
        ],
      );

      expect(row).toMatchObject({
        lines: { total: 3, covered: 3 },
        branches: { total: 4, covered: 2 },
        functions: { total: 1, covered: 1 },
      });
      expect(summary.unplaced).toEqual([]);
      expect(summary.unreported).toEqual([]);
    });

    it.each([
      {
        moved: 'a line late, past the parenthesis that opens the body',
        source: ['const price = (order) =>', '  (', '    order.value', '  );'],
        exact: range(2, 2, 4, 3),
        shifted: range(3, 4, 4),
      },
      {
        moved: 'before the arrow',
        source: ['const run = later(() => (', '  go()', '));'],
        exact: range(2, 2, 2, 6),
        shifted: range(1, 18, 2),
      },
    ])('matches a function whose start a map moved $moved', ({ source, exact, shifted }) => {
      const { row, summary } = summarize(
        source,
        ['control', mapEntry({ functions: [[exact, 0]] })],
        ['internal/apps/local-runtime', mapEntry({ functions: [[shifted, 4]] })],
      );

      expect(row).toMatchObject({ functions: { total: 1, covered: 1 } });
      expect(summary.unplaced).toEqual([]);
    });

    it.each([
      {
        between: 'nothing',
        source: ['const wait = (drop = () => 1) =>', '  (done) => {', '    drop(done);', '  };'],
        moved: [
          [range(1, 27, 4), 5],
          [range(1, 27, 1), 0],
          [range(2, 12, 4), 0],
        ],
        exact: [
          [range(2, 2, 4, 3), 0],
          [range(1, 27, 1, 28), 4],
          [range(2, 12, 4, 3), 0],
        ],
        covered: 2,
      },
      {
        between: 'a function nested in the sibling',
        source: ['pair(', '  (x) => () => x,', '  () => 1,', ');'],
        moved: [
          [range(2, 9, 2), 0],
          [range(2, 15, 2), 0],
          [range(2, 9, 3), 5],
        ],
        exact: [
          [range(2, 9, 2, 16), 0],
          [range(2, 15, 2, 16), 0],
          [range(3, 8, 3, 9), 0],
        ],
        covered: 1,
      },
    ] as const)(
      'gives a function its own hits when a map moved its start back past a sibling, with $between between them',
      ({ source, moved, exact, covered }) => {
        const { row, summary } = summarize(
          source,
          ['control', mapEntry({ functions: exact })],
          ['internal/apps/local-runtime', mapEntry({ functions: moved })],
        );

        expect(row).toMatchObject({ functions: { total: 3, covered } });
        expect(summary.unplaced).toEqual([]);
      },
    );

    it('gives a nested branch its own hits when a map moved its start back to the branch around it', () => {
      const { row, summary } = summarize(
        ['const id = text((read(o) ?? {}).id) ?? "";'],
        [
          'control',
          mapEntry({
            branches: [
              ['binary-expr', range(1, 6), [3, 0]],
              ['binary-expr', range(1, 11, 1, 30), [3, 2]],
            ],
          }),
        ],
        [
          'internal/apps/local-runtime',
          mapEntry({
            branches: [
              ['binary-expr', range(1, 11), [3, 1]],
              ['binary-expr', range(1, 17, 1, 30), [3, 0]],
            ],
          }),
        ],
      );

      expect(row).toMatchObject({ branches: { total: 4, covered: 4 } });
      expect(summary.unplaced).toEqual([]);
    });

    it('names a branch that only a compiled map has and leaves it out of the count', () => {
      const { row, summary, markdown } = summarize(
        ['go();', 'if (go);'],
        [
          'internal/apps/local-runtime',
          mapEntry({
            branches: [
              ['if', range(1, 0), [0, 3]],
              ['cond-expr', range(1, 0, 2, 8), [4, 0]],
              ['if', range(2, 0), [1, 0]],
            ],
          }),
        ],
      );

      expect(row).toMatchObject({ branches: { total: 2, covered: 1 } });
      expect(summary.unplaced).toEqual([
        {
          file,
          line: 1,
          kind: 'if branch with 2 ways',
          run: 'internal/apps/local-runtime',
          cause: 'the source has none that starts between line 1 column 0 and the end of line 1',
        },
        {
          file,
          line: 1,
          kind: 'cond-expr branch with 2 ways',
          run: 'internal/apps/local-runtime',
          cause: 'the source has none that starts between line 1 column 0 and line 2 column 8',
        },
      ]);
      expect(markdown).toContain(
        `- \`${file}:1\`: if branch with 2 ways from the tests of \`internal/apps/local-runtime\`, because the source has none that starts between line 1 column 0 and the end of line 1`,
      );
    });

    it('names an entry that lands on a construct another entry of the same map took, and leaves its hits out', () => {
      const { row, summary } = summarize(
        ['go();', 'if (go);', 'go(', ');'],
        [
          'control',
          mapEntry({
            branches: [
              ['if', range(2, 0), [1, 0]],
              ['if', range(1, 0, 4), [0, 4]],
            ],
          }),
        ],
      );

      expect(row).toMatchObject({ branches: { total: 2, covered: 1 } });
      expect(summary.unplaced).toEqual([
        {
          file,
          line: 1,
          kind: 'if branch with 2 ways',
          run: 'control',
          cause: 'another entry of the same map took the one on line 2',
        },
      ]);
    });

    it('counts what runs in a class heritage clause, and nothing that only declares a type', () => {
      const { row, summary } = summarize(
        [
          'class Order extends model(() => 1) {}',
          'type Pick = (a: 1) => 2;',
          'declare const ambient = 1;',
        ],
        ['control', mapEntry({ statements: [[range(1, 32), 1]], functions: [[range(1, 32), 1]] })],
      );

      expect(row).toMatchObject({
        lines: { total: 1, covered: 1 },
        branches: { total: 0 },
        functions: { total: 1, covered: 1 },
      });
      expect(summary.unplaced).toEqual([]);
    });

    it('counts a line, branch or function that no map reports as not covered and names it', () => {
      const { row, summary, markdown } = summarize(
        ['go();', 'const pick = (a) => {', '  return a ? 1 : 2;', '};'],
        [
          'control',
          mapEntry({
            statements: [
              [range(1, 0), 1],
              [range(2, 13, 4), 1],
            ],
          }),
        ],
      );

      expect(row).toMatchObject({
        lines: { total: 3, covered: 2 },
        branches: { total: 2, covered: 0 },
        functions: { total: 1, covered: 0 },
      });
      expect(summary.unreported).toEqual([
        { file, line: 3, kind: 'line' },
        { file, line: 2, kind: 'function' },
        { file, line: 3, kind: 'cond-expr branch with 2 ways' },
      ]);
      expect(markdown).toContain(`- \`${file}:2\`: function`);
    });
  });

  it('counts what a source file contains from the maps Vitest writes for it and for its compiled copy', () => {
    vi.stubEnv('UNRELATED_TO_COVERAGE', 'set by the parent');
    const scratch = mkdtempSync(join(tmpdir(), 'stendar-coverage-vitest-'));
    const root = join(scratch, 'shapes');
    const workspace = resolve(import.meta.dirname, '../..');
    const file = 'shapes/src/shapes.ts';
    const source = [
      'type Shape = { readonly kind: string };',
      'declare const ambient = 1;',
      'const limit = 3;',
      'export class Counter {',
      '  count = limit;',
      '  get double(): number {',
      '    return this.count * 2;',
      '  }',
      '  reset(): void {',
      '    this.count = 0;',
      '  }',
      '}',
      'export const first = (values: readonly number[], fallback = 0): number => {',
      '  for (const value of values) {',
      '    if (value > limit) return value;',
      '  }',
      '  return fallback;',
      '};',
      'export const label = (kind: string): string => {',
      '  switch (kind) {',
      "    case 'a':",
      "      return 'first';",
      "    case 'b':",
      "      return 'second';",
      '    default:',
      '      throw new TypeError(kind);',
      '  }',
      '};',
      'export const pick = (a?: Shape, b?: Shape): string =>',
      "  (a ?? b)?.kind ?? ((a || b) && limit ? 'x' : 'y');",
      'export const drain = (queue: number[]): number => {',
      '  let total = 0;',
      '  while (queue.length > 0) {',
      '    const next = queue.pop();',
      '    if (next === undefined) break;',
      '    if (next < 0) continue;',
      '    total += next;',
      '  }',
      '  do {',
      '    total += 1;',
      '  } while (total < 0);',
      '  try {',
      '    total = JSON.parse(String(total)) as number;',
      '  } catch {',
      '    total = 0;',
      '  }',
      '  for (let index = 0; index < 1; index += 1) total += index;',
      '  for (const key in { total }) {',
      '    total += key.length;',
      '  }',
      "  scan: for (const key of 'ab') if (key === 'b') break scan;",
      '  return total;',
      '};',
      'export const later = (run: (tasks: { task: () => number }) => number): number =>',
      '  run({ task: () => limit }) + 1;',
      'export const flag = (text: string, secret: string): readonly string[] =>',
      "  (secret.length > 0 && text.includes(secret)) || text === 'x' ? ['leak'] : [];",
      'export const settled = async (text: string): Promise<string> => {',
      '  const found =',
      "    (await Promise.resolve(text)) || 'none';",
      '  return found;',
      '};',
    ].join('\n');
    try {
      for (const directory of ['src', 'dist', 'tests'])
        mkdirSync(join(root, directory), { recursive: true });
      writeFileSync(join(root, 'package.json'), '{ "type": "module" }');
      writeFileSync(join(scratch, file), source);
      const compiled = ts.transpileModule(source, {
        fileName: 'shapes.ts',
        compilerOptions: {
          target: ts.ScriptTarget.ESNext,
          module: ts.ModuleKind.ESNext,
          sourceMap: true,
        },
      });
      writeFileSync(join(root, 'dist/shapes.js'), compiled.outputText);
      writeFileSync(
        join(root, 'dist/shapes.js.map'),
        compiled.sourceMapText?.replace('"shapes.ts"', '"../src/shapes.ts"') ?? '',
      );
      writeFileSync(
        join(root, 'tests/shapes.test.js'),
        [
          "import { expect, it } from 'vitest';",
          "import { Counter, later } from '../dist/shapes.js';",
          "import { drain, first, flag, label, pick, settled } from '../src/shapes.ts';",
          "it('runs some of it', async () => {",
          "  expect(process.env).not.toHaveProperty('UNRELATED_TO_COVERAGE');",
          '  expect(new Counter().double).toBe(6);',
          '  expect(first([5])).toBe(5);',
          "  expect(label('a')).toBe('first');",
          "  expect(pick()).toBe('y');",
          '  expect(drain([2, -1])).toBe(8);',
          '  expect(later(() => 1)).toBe(2);',
          "  expect(flag('ab', 'a')).toEqual(['leak']);",
          "  expect(await settled('a')).toBe('a');",
          '});',
        ].join('\n'),
      );
      writeFileSync(
        join(root, 'tests/first.test.js'),
        [
          "import { expect, it } from 'vitest';",
          "import { first } from '../src/shapes.ts';",
          "it('runs the rest of first', () => {",
          '  expect(first([1])).toBe(0);',
          '});',
        ].join('\n'),
      );
      const tests = spawnSync(
        process.execPath,
        [
          join(workspace, 'node_modules/vitest/vitest.mjs'),
          'run',
          '--root',
          root,
          ...COVERAGE_FLAGS,
        ],
        { cwd: workspace, encoding: 'utf8', env: isolatedChildEnvironment() },
      );
      expect(tests.status, tests.stdout + tests.stderr).toBe(0);

      const summary = summarizeCoverage({
        repoRoot: scratch,
        packages: [{ name: 'shapes', path: 'shapes' }],
        sourceFiles: [file],
        readSource: () => source,
        moneyPathRoots: [],
        coverageMaps: [
          {
            path: 'shapes',
            coverage: JSON.parse(
              readFileSync(join(root, 'coverage/coverage-final.json'), 'utf8'),
            ) as CoverageMap['coverage'],
          },
        ],
      });

      expect(summary.unplaced).toEqual([]);
      expect(summary.unreported).toEqual([]);
      expect(summary.packages[0]).toMatchObject({
        lines: { total: 39, covered: 35 },
        branches: { total: 28, covered: 20 },
        functions: { total: 10, covered: 8 },
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('passes turbo options through only after --collect', () => {
    expect(parseArguments(['--out', 'report', '--collect', '--filter=@stendar/control'])).toEqual({
      collect: true,
      out: 'report',
      maps: null,
      saveMaps: null,
      turbo: ['--filter=@stendar/control'],
    });
    expect(() => parseArguments(['--filter=@stendar/control'])).toThrow('Unknown option --filter');
    expect(() => parseArguments(['--out'])).toThrow('--out needs a directory.');
  });

  it('refuses to read saved maps after collecting new ones, because the report would leave out the run it just made', () => {
    expect(() => parseArguments(['--maps', 'saved', '--collect'])).toThrow(
      '--maps reads maps that an earlier --save-maps run wrote',
    );
  });

  it('refuses a report directory beside --save-maps, because saving maps writes no report', () => {
    expect(() => parseArguments(['--save-maps', 'maps', '--out', 'report'])).toThrow(
      '--save-maps writes no report',
    );
  });

  it('names the --save-maps run when a --maps directory holds no map', () => {
    const empty = mkdtempSync(join(tmpdir(), 'stendar-coverage-empty-'));
    try {
      expect(() =>
        run({ argv: ['--maps', empty], env: {}, repoRoot: resolve(import.meta.dirname, '../..') }),
      ).toThrow('Pass the directory that a --save-maps run wrote');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('reports one baseline from maps that separate runs saved by repository path, as if one run had collected them all', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'stendar-coverage-maps-'));
    const workspace = resolve(import.meta.dirname, '../..');
    const sourceFile = 'control/src/actions/assembly.ts';
    const [first = 0, second = 0] = linesMatching(join(workspace, sourceFile), /^ {2,}return /);
    const mapWithHits = ([one, two]: readonly [number, number]) => ({
      [join(workspace, sourceFile)]: mapEntry({
        statements: [
          [range(first, 0), one],
          [range(second, 0), two],
        ],
      }),
    });
    const writeMap = (
      root: string,
      packagePath: string,
      map: ReturnType<typeof mapWithHits>,
    ): void => {
      mkdirSync(join(root, packagePath, 'coverage'), { recursive: true });
      writeFileSync(
        join(root, packagePath, 'coverage', 'coverage-final.json'),
        JSON.stringify(map),
      );
    };
    try {
      const firstLeg = join(scratch, 'first-leg');
      const secondLeg = join(scratch, 'second-leg');
      const merged = join(scratch, 'merged');
      writeMap(firstLeg, 'control', mapWithHits([1, 0]));
      writeMap(secondLeg, 'interfaces/cli', mapWithHits([0, 1]));
      for (const leg of [firstLeg, secondLeg]) {
        const saved = run({
          argv: ['--maps', leg, '--save-maps', merged],
          env: {},
          repoRoot: workspace,
        });
        expect(saved).toEqual({ markdown: '', exitCode: 0 });
      }
      const out = join(scratch, 'report');

      const report = run({ argv: ['--maps', merged, '--out', out], env: {}, repoRoot: workspace });

      expect(report.exitCode).toBe(0);
      expect(existsSync(join(merged, 'interfaces/cli', 'coverage', 'coverage-final.json'))).toBe(
        true,
      );
      const savedControlMap: unknown = JSON.parse(
        readFileSync(join(merged, 'control', 'coverage', 'coverage-final.json'), 'utf8'),
      );
      expect(savedControlMap).toEqual({ [sourceFile]: matching.anything() });
      const baseline: unknown = JSON.parse(
        readFileSync(join(out, 'coverage-baseline.json'), 'utf8'),
      );
      expect(baseline).toMatchObject({
        packages: matching.arrayContaining([
          matching.objectContaining({
            path: 'control',
            lines: matching.objectContaining({ covered: 2 }),
          }),
        ]),
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('counts a branch whose implicit else Vitest v8 maps with an empty location, so the map still decodes and the report counts both paths', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'stendar-coverage-maps-'));
    const workspace = resolve(import.meta.dirname, '../..');
    const sourceFile = 'apps/local-runtime/src/adapters/client-protocol-listener.ts';
    const [line = 0] = linesMatching(join(workspace, sourceFile), /^ {2}if \(/);
    const v8Entry = {
      path: sourceFile,
      statementMap: { 3: range(line, 2) },
      s: { 3: 635 },
      fnMap: {},
      f: {},
      branchMap: {
        0: {
          loc: range(line, 2),
          type: 'if',
          locations: [range(line, 2), { start: {}, end: {} }],
          line,
        },
      },
      b: { 0: [8, 627] },
    };
    try {
      const maps = join(scratch, 'maps');
      mkdirSync(join(maps, 'apps/local-runtime', 'coverage'), { recursive: true });
      writeFileSync(
        join(maps, 'apps/local-runtime', 'coverage', 'coverage-final.json'),
        JSON.stringify({ [sourceFile]: v8Entry }),
      );
      const out = join(scratch, 'report');

      const report = run({ argv: ['--maps', maps, '--out', out], env: {}, repoRoot: workspace });

      expect(report.exitCode).toBe(0);
      const baseline: unknown = JSON.parse(
        readFileSync(join(out, 'coverage-baseline.json'), 'utf8'),
      );
      expect(baseline).toMatchObject({
        packages: matching.arrayContaining([
          matching.objectContaining({
            path: 'apps/local-runtime',
            branches: matching.objectContaining({ covered: 2 }),
          }),
        ]),
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
