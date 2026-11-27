import { describe, expect, it } from 'vitest';

import { parseArguments, renderMarkdown, summarizeCoverage } from '../ci/coverage-baseline.ts';
import { matching } from '../../tests/matchers.js';

const repoRoot = '/repo';

const loc = (line: number, end = 10) => ({
  start: { line, column: 0 },
  end: { line, column: end },
});

function fileCoverage(
  file: string,
  {
    statements,
    branches = [],
    end = 10,
  }: { statements: number[]; branches?: [number, number][]; end?: number },
) {
  const path = `${repoRoot}/${file}`;
  return {
    [path]: {
      path,
      statementMap: Object.fromEntries(statements.map((_, index) => [index, loc(index + 1, end)])),
      s: Object.fromEntries(statements.map((hits, index) => [index, hits])),
      fnMap: { 0: { name: 'f', decl: loc(1), loc: loc(1), line: 1 } },
      f: { 0: statements[0] ?? 0 },
      branchMap: Object.fromEntries(
        branches.map((_, index) => [
          index,
          {
            type: 'if',
            line: index + 1,
            loc: loc(index + 1, end),
            locations: [loc(index + 1, end), loc(index + 1, end)],
          },
        ]),
      ),
      b: Object.fromEntries(branches.map((hits, index) => [index, hits])),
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

describe('coverage baseline', () => {
  it('merges hits from every package run, so a file tested only through another package counts as covered', () => {
    const summary = summarizeCoverage({
      repoRoot,
      packages,
      sourceFiles: ['control/src/books/ledger.ts'],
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
      moneyPathRoots: ['control/src/authority'],
      threshold: 80,
      coverageMaps: [
        fileCoverage('control/src/authority/a.ts', {
          statements: [1],
          branches: [
            [1, 1],
            [1, 1],
            [1, 0],
            [1, 0],
            [1, 1],
          ],
        }),
        fileCoverage('control/src/authority/b.ts', {
          statements: [1],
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
    expect(markdown).toContain('| `control/src/authority/b.ts` | 70% (7/10) | 100% (1/1) |');
    expect(markdown).toContain('| **All money-path roots** |');
  });

  it("adds hits from a run that reaches a file through dist to the owner run's shape, so no branch counts twice", () => {
    const summary = summarizeCoverage({
      repoRoot,
      packages,
      sourceFiles: ['control/src/books/ledger.ts'],
      moneyPathRoots: ['control/src/books'],
      coverageMaps: [
        packageRun(
          'internal/apps/local-runtime',
          fileCoverage('control/src/books/ledger.ts', {
            statements: [1, 1, 0],
            branches: [
              [0, 1],
              [0, 0],
              [4, 0],
            ],
            end: 7,
          }),
        ),
        packageRun(
          'control',
          fileCoverage('control/src/books/ledger.ts', {
            statements: [1, 0, 0],
            branches: [
              [1, 0],
              [0, 0],
            ],
          }),
        ),
      ],
    });

    expect(summary.packages[0]).toMatchObject({
      lines: { total: 3, covered: 2 },
      branches: { total: 4, covered: 2, pct: 50 },
    });
  });

  it('passes turbo options through only after --collect', () => {
    expect(parseArguments(['--out', 'report', '--collect', '--filter=@stendar/control'])).toEqual({
      collect: true,
      out: 'report',
      turbo: ['--filter=@stendar/control'],
    });
    expect(() => parseArguments(['--filter=@stendar/control'])).toThrow('Unknown option --filter');
    expect(() => parseArguments(['--out'])).toThrow('--out needs a directory.');
  });
});
