import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { stripTypeScriptTypes } from 'node:module';
import { join, resolve } from 'node:path';

import ts from 'typescript';
import { Schema } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  COVERAGE_FLAGS,
  parseArguments,
  renderMarkdown,
  run,
  summarizeCoverage,
  trackedSourceFiles,
} from '../ci/coverage-baseline.ts';
import type { CoverageMap } from '../ci/coverage-baseline.ts';
import { isolatedChildEnvironment } from '../../tests/isolated-home.js';
import { moneyPathSourceRoots, readModules } from '../ci/modules.ts';
import { packageGraph } from '../ci/select-scope.ts';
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

type Entry = ReturnType<typeof mapEntry>;

const savedSource = 'harness/paired-phone-protocol/src/base64url.ts';

function savedBranches(workspace: string, hits: readonly (readonly [number, number])[]) {
  const lines = readFileSync(join(workspace, savedSource), 'utf8').split('\n');
  const from = (snippet: string): Range => {
    const index = lines.findIndex((text) => text.includes(snippet));
    return range(index + 1, lines[index]?.indexOf(snippet) ?? 0);
  };
  const places = [
    ['if', from('if (!')],
    ['binary-expr', from('!/^')],
    ['cond-expr', from('toBase64url(bytes) ===')],
  ] as const;
  return mapEntry({
    branches: places.map(([type, where], index) => [type, where, hits[index] ?? [0, 0]]),
  });
}

const workspaceRoot = resolve(import.meta.dirname, '../..');

const located = Schema.Struct({
  start: Schema.Struct({ line: Schema.Number, column: Schema.Number }),
});
const convertedSource = Schema.Struct({
  statementMap: Schema.Record(Schema.String, located),
  fnMap: Schema.Record(Schema.String, Schema.Struct({ loc: located })),
  branchMap: Schema.Record(Schema.String, Schema.Struct({ type: Schema.String, loc: located })),
  b: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
});

interface Converter {
  remapCoverage(
    file: string,
    wrapperLength: number,
    loaded: { readonly code: string },
    functions: readonly object[],
  ): Promise<Readonly<Record<string, unknown>>>;
}

const convertsCoverage = (provider: object): provider is Converter =>
  'remapCoverage' in provider && typeof provider.remapCoverage === 'function';

const shapes = [
  'if (guard);',
  '(() =>',
  '  go())();',
  '(',
  '  (first, second = 1) => first',
  ')(1);',
  'const read = (',
  '  go ?? (() => 1)',
  ').run;',
  'const pick = (a) => (',
  '  (a',
  '    ? b',
  '    : c)',
  ').d;',
  'const generic = <',
  '  T,',
  '>(value: T) => (',
  '  (value as T | undefined) ?? go()',
  ');',
  'class Order {',
  '  read = (',
  '    go || stop',
  '  ).run;',
  '  method(): void {}',
  '  static last = (() =>',
  '    1)();',
  '}',
  'for (const { a = (',
  '  go && stop',
  ').b } of list) if (a) continue;',
  '(',
  '  go as unknown',
  '), stop();',
];

async function vitestsConverter(): Promise<Converter> {
  const { default: coverageProvider } = await import('../ci/coverage-provider.ts');
  const provider: object = Object.assign(coverageProvider.getProvider(), { options: {} });
  if (!convertsCoverage(provider))
    throw new Error(
      "Vitest's coverage provider has no remapCoverage any more, so nothing checks what the report lists. Call what took its place here.",
    );
  return provider;
}

function withoutTypes(file: string, source: string): string {
  try {
    return stripTypeScriptTypes(source);
  } catch (cause) {
    throw new Error(
      `The types of ${file} cannot be blanked in place, so nothing can check what the report counts in it.`,
      { cause },
    );
  }
}

async function comparedWithConverter(
  file: string,
  source: string,
  converter: Converter,
): Promise<{ readonly listed: readonly string[]; readonly found: readonly string[] }> {
  const { FUNCTION, LINE, branchKind, sourceConstructs } = await import('../ci/coverage-source.ts');
  const code = withoutTypes(file, source);
  const converted = await converter.remapCoverage('file:///source.js', 0, { code }, []);
  const { statementMap, fnMap, branchMap, b } = Schema.decodeUnknownSync(convertedSource)(
    Object.values(converted)[0],
  );
  const place = (kind: string, { line, column }: Range['start']): string =>
    `${kind} at ${line}:${column}`;
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  const pastTypeParameters = ({ line, column }: Range['start']): Range['start'] => {
    const offset = parsed.getPositionOfLineAndCharacter(line - 1, column);
    const blank = source[offset] === '<' ? code.slice(offset).search(/\S/u) : 0;
    const start = parsed.getLineAndCharacterOfPosition(offset + blank);
    return { line: start.line + 1, column: start.character };
  };
  const { lines, functions, branches } = sourceConstructs(file, source);
  return {
    listed: [...lines, ...functions, ...branches].map(({ kind, start }) =>
      place(kind, pastTypeParameters(start)),
    ),
    found: [
      ...Object.values(statementMap).map(({ start }) => place(LINE, start)),
      ...Object.values(fnMap).map(({ loc }) => place(FUNCTION, loc.start)),
      ...Object.entries(branchMap).map(([id, { type, loc }]) =>
        place(branchKind(type, b[id]?.length ?? 0), loc.start),
      ),
    ],
  };
}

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
    const path = `${repoRoot}/${file}`;
    const summarize = (
      source: readonly string[],
      ...runs: readonly [string, Entry & { readonly otherCopies?: readonly Entry[] }][]
    ) => {
      const summary = summarizeCoverage({
        repoRoot,
        packages,
        sourceFiles: [file],
        readSource: () => source.join('\n'),
        moneyPathRoots: ['control/src/books'],
        coverageMaps: runs.map(([run, entry]) => ({ path: run, coverage: { [path]: entry } })),
      });
      const [row] = summary.packages;
      const leftOutOf = (column: 'lines' | 'functions' | 'branches') =>
        summary.leftOut.filter((copy) => copy.column === column);
      return { row, summary, leftOutOf, markdown: renderMarkdown(summary) };
    };

    it('counts each line, branch and function once when one map holds two copies of the file, as a bundle beside the source does', () => {
      const { row, summary } = summarize(
        ['const pick = (a, b) => {', '  if (a) go(b);', '  return a ?? b;', '};'],
        [
          'control',
          {
            ...mapEntry({
              statements: [
                [range(1, 13, 4, 1), 1],
                [range(2, 2, 2, 15), 2],
                [range(2, 9, 2, 15), 0],
                [range(3, 2, 3, 16), 2],
              ],
              functions: [[range(1, 23, 4, 1), 0]],
              branches: [
                ['if', range(2, 2, 2, 15), [0, 2]],
                ['binary-expr', range(3, 9, 3, 15), [2, 0]],
              ],
            }),
            otherCopies: [
              mapEntry({
                statements: [
                  [range(1, 13, 1), 1],
                  [range(2, 2), 3],
                  [range(2, 8), 0],
                  [range(3, 2), 3],
                ],
                functions: [[range(1, 22, 3), 3]],
                branches: [
                  ['if', range(2, 1), [0, 3]],
                  ['binary-expr', range(3, 8), [3, 0]],
                ],
              }),
            ],
          },
        ],
      );

      expect(row).toMatchObject({
        lines: { total: 3, covered: 3 },
        branches: { total: 4, covered: 2 },
        functions: { total: 1, covered: 1 },
      });
      expect(summary.leftOut).toEqual([]);
      expect(summary.unmeasured).toEqual([]);
    });

    it.each([
      {
        holds: 'nested functions and two on one line',
        source: ['const outer = () => { return () => { go(); }; };', 'pair(() => 1, () => 2);'],
        column: 'functions',
        places: [range(1, 20), range(1, 35), range(2, 11, 2, 12), range(2, 20, 2, 21)],
      },
      {
        holds: 'a function whose parameter holds one, with its start moved back past it',
        source: ['const wait = (drop = () => 1) =>', '  (done) => {', '    drop(done);', '  };'],
        column: 'functions',
        places: [range(1, 27, 4), range(1, 27, 1), range(2, 12, 4)],
      },
      {
        holds: 'nested branches, also in a destructuring default',
        source: [
          'const id = text((read(o) ?? {}).id) ?? "";',
          'if (a) if (b) go();',
          '({ c = d ?? (([e = 1]) => e) } = f);',
        ],
        column: 'branches',
        places: [
          ['binary-expr', range(1, 11), 2],
          ['binary-expr', range(1, 17, 1, 30), 2],
          ['if', range(2, 0), 2],
          ['if', range(2, 7), 2],
          ['default-arg', range(3, 3), 1],
          ['binary-expr', range(3, 7), 2],
          ['default-arg', range(3, 15), 1],
        ],
      },
      {
        holds: 'a statement that a map starts at the body of its parenthesised function',
        source: ['(() => {', '  go();', '  if (a)', '    go();', '})();'],
        column: 'lines',
        places: [range(1, 7, 5), range(2, 2), range(3, 2, 4), range(4, 4)],
      },
    ] as const)(
      'never counts what no test calls and names every incomplete copy, whichever entries it lacks and whichever copy comes first: $holds',
      async ({ source, column, places }) => {
        const { default: coverageProvider } = await import('../ci/coverage-provider.ts');
        const copyOf = (kept: (index: number) => boolean, uncalled: number): Entry => {
          const hits = (index: number) => (index === uncalled ? 0 : 1);
          const keep = places
            .map((place, index) => ({ place, index }))
            .filter(({ index }) => kept(index));
          const ranges = keep.flatMap(({ place, index }): Hits<number>[] =>
            'start' in place ? [[place, hits(index)]] : [],
          );
          return mapEntry({
            statements: column === 'lines' ? ranges : [],
            functions: column === 'functions' ? ranges : [],
            branches: keep.flatMap(({ place, index }): [string, Range, number[]][] =>
              'start' in place
                ? []
                : [[place[0], place[1], Array.from({ length: place[2] }, () => hits(index))]],
            ),
          });
        };
        const inOneMap = (first: Entry, second: Entry) => {
          const map = coverageProvider.getProvider().createCoverageMap();
          for (const copy of [first, second]) map.addFileCoverage({ ...copy, path });
          return JSON.parse(JSON.stringify(map.fileCoverageFor(path).data)) as Entry;
        };
        const ways = (index: number): number => {
          const place = places[index];
          return place === undefined ? 0 : 'start' in place ? 1 : place[2];
        };
        const total = places.reduce((sum, _, index) => sum + ways(index), 0);

        for (const uncalled of places.keys()) {
          const whole = copyOf(() => true, uncalled);
          for (let subset = 0; subset < 2 ** places.length; subset += 1) {
            const partial = copyOf((index) => (subset & (1 << index)) !== 0, uncalled);
            const called = { total, covered: total - ways(uncalled) };
            const named = subset === 2 ** places.length - 1 ? [] : ['sdk/core'];
            for (const [first, second] of [
              [partial, whole],
              [whole, partial],
            ] as const) {
              const separate = summarize(
                source,
                [first === partial ? 'sdk/core' : 'control', first],
                [second === partial ? 'sdk/core' : 'control', second],
              );
              const together = summarize(source, ['sdk/core', inOneMap(first, second)]);
              for (const { row, leftOutOf } of [separate, together]) {
                expect(row?.[column]).toMatchObject(called);
                expect(leftOutOf(column).map(({ run: tests }) => tests)).toEqual(named);
              }
            }
          }
        }
      },
    );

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
      const { row, leftOutOf } = summarize(
        source,
        ['control', mapEntry({ functions: [[exact, 0]] })],
        ['internal/apps/local-runtime', mapEntry({ functions: [[shifted, 4]] })],
      );

      expect(row).toMatchObject({ functions: { total: 1, covered: 1 } });
      expect(leftOutOf('functions')).toEqual([]);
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
        const { row, leftOutOf } = summarize(
          source,
          ['control', mapEntry({ functions: exact })],
          ['internal/apps/local-runtime', mapEntry({ functions: moved })],
        );

        expect(row).toMatchObject({ functions: { total: 3, covered } });
        expect(leftOutOf('functions')).toEqual([]);
      },
    );

    it('names a copy whose list is out of order and leaves its hits out, also when every entry still fits a place', () => {
      const [first, second, third] = [range(1, 11, 1, 12), range(1, 20, 1, 21), range(2, 9)];
      const { row, leftOutOf, markdown } = summarize(
        ['pair(() => 1, () => 2);', 'go(() => 3);'],
        [
          'control',
          mapEntry({
            functions: [
              [third, 0],
              [first, 4],
              [second, 4],
            ],
          }),
        ],
        [
          'internal/apps/local-runtime',
          mapEntry({
            functions: [
              [first, 0],
              [second, 0],
              [third, 1],
            ],
          }),
        ],
        [
          'sdk/core',
          mapEntry({
            functions: [
              [range(1, 11), 4],
              [range(1, 5), 0],
              [third, 0],
            ],
          }),
        ],
      );

      expect(row).toMatchObject({ functions: { total: 3, covered: 1 } });
      expect(leftOutOf('functions')).toEqual([
        {
          file,
          column: 'functions',
          run: 'control',
          cause: 'number 1 of its list is not the function on line 1',
        },
        {
          file,
          column: 'functions',
          run: 'sdk/core',
          cause:
            'its entries for the function on line 1 and the function on line 1 could be swapped',
        },
      ]);
      expect(markdown).toContain(
        `- \`${file}\`: functions from the tests of \`control\`, because number 1 of its list is not the function on line 1`,
      );
    });

    it('names a copy that lists something the source does not hold around a line, a branch and a function, and leaves its hits out', () => {
      const { row, summary } = summarize(
        ['go(a ? 1 : () => 2);'],
        [
          'internal/apps/local-runtime',
          mapEntry({
            statements: [
              [range(1, 0), 4],
              [range(1, 0), 4],
              [range(1, 17, 1, 18), 0],
            ],
            functions: [
              [range(1, 0), 4],
              [range(1, 17, 1, 18), 0],
            ],
            branches: [
              ['cond-expr', range(1, 0), [4, 4]],
              ['cond-expr', range(1, 3, 1, 18), [4, 0]],
            ],
          }),
        ],
      );

      expect(row).toMatchObject({
        lines: { total: 1, covered: 0 },
        branches: { total: 2, covered: 0 },
        functions: { total: 1, covered: 0 },
      });
      expect(summary.leftOut.map(({ column, cause }) => [column, cause])).toEqual([
        ['lines', 'it lists 3 and the source has 2'],
        ['functions', 'it lists 2 and the source has 1'],
        ['branches', 'it lists 2 and the source has 1'],
      ]);
    });

    it.each([
      {
        holds: 'a namespace',
        source: ['namespace Books {', '  function uncalled(): void {}', '}'],
        generated: range(1, 0, 3, 1),
      },
      {
        holds: 'an enum',
        source: ['enum Side {', '  Buy = read(() => 1),', '}'],
        generated: range(1, 0, 3, 1),
      },
      {
        holds: 'a parameter property',
        source: ['class Order {', '  constructor(readonly read = () => 1) {}', '}'],
        generated: range(1, 0, 3, 1),
      },
    ])(
      'leaves out the copies of a source with $holds, because its map can list the code that becomes in place of a function that no test calls',
      ({ holds, source, generated }) => {
        const { row, leftOutOf } = summarize(source, [
          'control',
          mapEntry({ functions: [[generated, 1]] }),
        ]);

        expect(row).toMatchObject({ functions: { covered: 0 } });
        expect(leftOutOf('functions')).toEqual([
          {
            file,
            column: 'functions',
            run: 'control',
            cause: `the source has ${holds}, which compiles to code that only the map lists`,
          },
        ]);
      },
    );

    it.each([
      {
        starts: 'a statement that is a function with its body on the next line',
        source: ['if (guard);', '(() =>', '  go())();'],
        exact: [range(1, 0, 1, 11), range(2, 0, 3, 9), range(3, 2, 3, 6)],
        shifted: [range(1, 0), range(3, 2, 3), range(3, 2, 3)],
      },
      {
        starts: 'a statement in parentheses',
        source: ['if (guard);', '(', '  go() || (() => 1)', ').run();'],
        exact: [range(1, 0, 1, 11), range(2, 0, 4, 8), range(3, 17, 3, 18)],
        shifted: [range(1, 0), range(3, 2, 4), range(3, 17, 3)],
      },
      {
        starts: 'an initializer',
        source: ['if (guard);', 'const read = (', '  go() || (() => 1)', ').run;'],
        exact: [range(1, 0, 1, 11), range(2, 13, 4, 5), range(3, 17, 3, 18)],
        shifted: [range(1, 0), range(3, 2, 4), range(3, 17, 3)],
      },
    ])(
      'counts the line on which $starts, wherever a map starts it and whichever copy comes first',
      ({ source, exact, shifted }) => {
        const copyOf = (places: readonly Range[], hits: readonly number[]): Entry =>
          mapEntry({ statements: places.map((place, index) => [place, hits[index] ?? 0]) });
        for (const [first, second] of [
          [exact, shifted],
          [shifted, exact],
        ] as const)
          for (const { hits, covered } of [
            { hits: [1, 0, 0], covered: 1 },
            { hits: [1, 1, 1], covered: 3 },
          ]) {
            const { row, summary } = summarize(
              source,
              ['control', copyOf(first, hits)],
              ['internal/apps/local-runtime', copyOf(second, [1, 0, 0])],
            );

            expect(row).toMatchObject({ lines: { total: 3, covered } });
            expect(summary.leftOut.filter(({ column }) => column === 'lines')).toEqual([]);
          }
      },
    );

    it('names a copy that lists no line, no function and no branch of a source that has them', () => {
      const whole = mapEntry({
        statements: [
          [range(1, 13), 1],
          [range(1, 20), 2],
        ],
        functions: [[range(1, 20), 2]],
        branches: [['cond-expr', range(1, 20), [2, 0]]],
      });
      const { row, summary } = summarize(
        ['const pick = (a) => a ? 1 : 2;'],
        ['control', whole],
        ['sdk/core', mapEntry({})],
      );

      expect(row).toMatchObject({
        lines: { total: 1, covered: 1 },
        branches: { total: 2, covered: 1 },
        functions: { total: 1, covered: 1 },
      });
      expect(summary.leftOut).toEqual([
        { file, column: 'lines', run: 'sdk/core', cause: 'it lists 0 and the source has 2' },
        { file, column: 'functions', run: 'sdk/core', cause: 'it lists 0 and the source has 1' },
        { file, column: 'branches', run: 'sdk/core', cause: 'it lists 0 and the source has 1' },
      ]);
      expect(summary.unmeasured).toEqual([]);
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
      expect(summary.leftOut).toEqual([]);
      expect(summary.unmeasured).toEqual([]);
    });

    it('counts lines, branches and functions that no copy lists in full as not covered and names them', () => {
      const { row, summary, markdown } = summarize(
        ['go();', 'const pick = (a) => {', '  return a ? 1 : 2;', '};'],
        [
          'control',
          mapEntry({
            statements: [
              [range(1, 0), 1],
              [range(2, 13, 4), 1],
              [range(3, 2), 1],
            ],
          }),
        ],
      );

      expect(row).toMatchObject({
        lines: { total: 3, covered: 3 },
        branches: { total: 2, covered: 0 },
        functions: { total: 1, covered: 0 },
      });
      expect(summary.leftOut).toEqual([
        { file, column: 'functions', run: 'control', cause: 'it lists 0 and the source has 1' },
        { file, column: 'branches', run: 'control', cause: 'it lists 0 and the source has 1' },
      ]);
      expect(summary.unmeasured).toEqual([
        { file, column: 'functions' },
        { file, column: 'branches' },
      ]);
      expect(markdown).toContain(`- \`${file}\`: functions`);
    });
  });

  it('lists the lines, functions and branches of every source file where the converter that Vitest uses finds them', async () => {
    const converter = await vitestsConverter();
    const files = trackedSourceFiles(
      workspaceRoot,
      packageGraph([], { cwd: workspaceRoot }).filter(({ path }) => path !== '.'),
    );
    const compared: string[] = [];
    const differing: Record<string, string> = {};

    for (const file of files) {
      const source = readFileSync(join(workspaceRoot, file), 'utf8');
      const { listed, found } = await comparedWithConverter(file, source, converter);
      const length = Math.max(listed.length, found.length);
      const first = Array.from({ length }, (_, index) => index).find(
        (index) => listed[index] !== found[index],
      );
      if (first !== undefined)
        differing[file] =
          `number ${first + 1} is listed as ${listed[first] ?? 'nothing'} and found as ${found[first] ?? 'nothing'}`;
      compared.push(file);
    }

    expect(differing).toEqual({});
    const moneyPathRoots = moneyPathSourceRoots(readModules(workspaceRoot));
    expect(moneyPathRoots).not.toEqual([]);
    for (const root of moneyPathRoots)
      expect(compared, root).toContainEqual(matching.stringContaining(root));
  });

  it('lists shapes that no source file has yet where the converter that Vitest uses finds them', async () => {
    const { listed, found } = await comparedWithConverter(
      'shapes.ts',
      shapes.join('\n'),
      await vitestsConverter(),
    );

    expect(listed).toEqual(found);
    expect(listed.length).toBeGreaterThan(shapes.length);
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
      'let seen = 0;',
      '(() => {',
      '  seen += 1;',
      '})();',
      'const made = (() => {',
      '  return seen;',
      '})();',
      'export const swap = (pair: { left?: number }, list: number[]): number => {',
      '  let left: number;',
      '  let first: number;',
      '  let second: number;',
      '  ({ left = made } = pair);',
      '  [first = 1, second = 2] = list;',
      '  return left + first + second;',
      '};',
      'export class Holder {',
      '  make = () => 1;',
      '  size = 2;',
      '  read(): number {',
      '    return this.size;',
      '  }',
      '  last = 3;',
      '}',
      'export const empty = (kind: number): void => {',
      "  'use strict';",
      '  switch (kind) {',
      '  }',
      '};',
      '(() => 1)();',
      '((seen as number) || 2).toFixed();',
      '(<number>seen).toFixed();',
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
          "import { Holder, drain, empty, first, flag, label, pick, settled, swap } from '../src/shapes.ts';",
          "it('runs some of it', async () => {",
          "  expect(process.env).not.toHaveProperty('UNRELATED_TO_COVERAGE');",
          '  expect(swap({}, [])).toBe(4);',
          '  expect(new Holder().read()).toBe(2);',
          '  expect(empty(1)).toBe(undefined);',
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

      expect(summary.leftOut).toEqual([]);
      expect(summary.unmeasured).toEqual([]);
      expect(summary.packages[0]).toMatchObject({
        lines: { total: 57, covered: 52 },
        branches: { total: 33, covered: 24 },
        functions: { total: 17, covered: 14 },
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
    const absolute = join(workspace, savedSource);
    const none = [0, 0] as const;
    const writeMap = (
      root: string,
      packagePath: string,
      map: Readonly<Record<string, Entry & { readonly otherCopies?: readonly Entry[] }>>,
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
      writeMap(firstLeg, 'control', {
        [absolute]: {
          ...savedBranches(workspace, [[1, 0], none, none]),
          otherCopies: [savedBranches(workspace, [none, [0, 1], none])],
        },
      });
      writeMap(secondLeg, 'interfaces/cli', {
        [absolute]: savedBranches(workspace, [none, none, [0, 1]]),
      });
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
      expect(savedControlMap).toEqual({ [savedSource]: matching.anything() });
      const baseline: unknown = JSON.parse(
        readFileSync(join(out, 'coverage-baseline.json'), 'utf8'),
      );
      expect(baseline).toMatchObject({
        packages: matching.arrayContaining([
          matching.objectContaining({
            path: 'harness/paired-phone-protocol',
            branches: matching.objectContaining({ total: 6, covered: 3 }),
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
    const saved = savedBranches(workspace, [
      [8, 627],
      [0, 0],
      [0, 0],
    ]);
    const withEmptyElse = {
      ...saved,
      branchMap: Object.fromEntries(
        Object.entries(saved.branchMap).map(([id, branch]) => [
          id,
          branch.type === 'if'
            ? { ...branch, locations: [branch.loc, { start: {}, end: {} }] }
            : branch,
        ]),
      ),
    };
    try {
      const maps = join(scratch, 'maps');
      mkdirSync(join(maps, 'apps/local-runtime', 'coverage'), { recursive: true });
      writeFileSync(
        join(maps, 'apps/local-runtime', 'coverage', 'coverage-final.json'),
        JSON.stringify({ [savedSource]: withEmptyElse }),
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
            path: 'harness/paired-phone-protocol',
            branches: matching.objectContaining({ total: 6, covered: 2 }),
          }),
        ]),
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
