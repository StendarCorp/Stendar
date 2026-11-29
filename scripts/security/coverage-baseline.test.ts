import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseArguments, renderMarkdown, run, summarizeCoverage } from '../ci/coverage-baseline.ts';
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
    const absolute = (map: Coverage): Coverage =>
      Object.fromEntries(
        Object.entries(map).map(([, entry]) => [
          join(workspace, sourceFile),
          { ...entry, path: join(workspace, sourceFile) },
        ]),
      ) as Coverage;
    const writeMap = (root: string, packagePath: string, map: Coverage): void => {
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
      writeMap(firstLeg, 'control', absolute(fileCoverage(sourceFile, { statements: [1, 0] })));
      writeMap(
        secondLeg,
        'interfaces/cli',
        absolute(fileCoverage(sourceFile, { statements: [0, 1] })),
      );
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
    const v8Entry = {
      path: sourceFile,
      statementMap: { 3: { start: { line: 194, column: 2 }, end: { line: 194, column: null } } },
      s: { 3: 635 },
      fnMap: {
        0: {
          name: '(anonymous_0)',
          decl: { start: { line: 188, column: 17 }, end: { line: 188, column: null } },
          loc: { start: { line: 193, column: 11 }, end: { line: 210, column: null } },
          line: 193,
        },
      },
      f: { 0: 635 },
      branchMap: {
        0: {
          loc: { start: { line: 194, column: 2 }, end: { line: 194, column: null } },
          type: 'if',
          locations: [
            { start: { line: 194, column: 2 }, end: { line: 194, column: null } },
            { start: {}, end: {} },
          ],
          line: 194,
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
            branches: matching.objectContaining({ total: 2, covered: 2 }),
          }),
        ]),
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
