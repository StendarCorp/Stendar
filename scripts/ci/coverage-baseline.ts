#!/usr/bin/env node

import process from 'node:process';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { moneyPathSourceRoots, readModules } from './modules.ts';

import { Schema } from 'effect';
import libCoverage from 'istanbul-lib-coverage';

import {
  FUNCTION,
  LINE,
  branchKind,
  placeInSourceOrder,
  sourceConstructs,
} from './coverage-source.ts';
import type { MapEntry, SourceConstruct, SourceConstructs } from './coverage-source.ts';
import { packageGraph } from './select-scope.ts';
import type { WorkspacePackage } from './select-scope.ts';

export const BRANCH_THRESHOLD = 80;

export const COVERAGE_FLAGS = [
  '--coverage.enabled',
  '--coverage.provider=custom',
  `--coverage.customProviderModule=${fileURLToPath(new URL('./coverage-provider.ts', import.meta.url))}`,
  '--coverage.reporter=json',
  '--coverage.reportsDirectory=coverage',
  '--coverage.allowExternal',
  '--coverage.reportOnFailure',
];

const sourcePattern = /\.(?:[cm]?[jt]sx?)$/;
const excludedSourcePattern = /(?:\.d\.[cm]?ts|\.(?:test|spec)\.[cm]?[jt]sx?)$/;

const rangeSchema = Schema.Struct({
  start: Schema.Struct({ line: Schema.Number, column: Schema.Number }),
  end: Schema.Struct({ line: Schema.Number, column: Schema.NullOr(Schema.Number) }),
});
const hitsSchema = Schema.Record(Schema.String, Schema.Number);

const fileCoverageSchema = Schema.Struct({
  statementMap: Schema.Record(Schema.String, rangeSchema),
  s: hitsSchema,
  fnMap: Schema.Record(Schema.String, Schema.Struct({ loc: rangeSchema })),
  f: hitsSchema,
  branchMap: Schema.Record(Schema.String, Schema.Struct({ type: Schema.String, loc: rangeSchema })),
  b: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
});

const coverageFileSchema = Schema.Record(Schema.String, fileCoverageSchema);

const totalsSchema = Schema.Struct({ total: Schema.Number, covered: Schema.Number });
const fileSummarySchema = Schema.Struct({
  lines: totalsSchema,
  branches: totalsSchema,
  functions: totalsSchema,
});

type FileCoverageData = typeof fileCoverageSchema.Type;

interface CoverageRun {
  readonly path: string;
  readonly data: FileCoverageData;
}

export interface CoverageMap {
  readonly path: string;
  readonly coverage: Readonly<Record<string, FileCoverageData>>;
}

interface Totals {
  total: number;
  covered: number;
}

type FileSummary = typeof fileSummarySchema.Type;

export interface Metric {
  readonly total: number;
  readonly covered: number;
  readonly pct: number | null;
}

export interface CoverageGroup {
  readonly files: number;
  readonly loadedFiles: number;
  readonly unloadedFiles: readonly string[];
  readonly lines: Metric;
  readonly branches: Metric;
  readonly functions: Metric;
}

export type BelowThreshold =
  | { readonly file: string; readonly loaded: false; readonly branches: null; readonly lines: null }
  | {
      readonly file: string;
      readonly loaded: true;
      readonly branches: Metric;
      readonly lines: Metric;
    };

export interface SourcePlace {
  readonly file: string;
  readonly line: number;
  readonly kind: string;
}

export interface UnplacedEntry extends SourcePlace {
  readonly run: string;
  readonly cause: string;
}

export interface CoverageBaseline {
  readonly threshold: number;
  readonly unplaced: readonly UnplacedEntry[];
  readonly unreported: readonly SourcePlace[];
  readonly packages: readonly (CoverageGroup & { readonly name: string; readonly path: string })[];
  readonly moneyPath: CoverageGroup & {
    readonly roots: readonly (CoverageGroup & { readonly root: string })[];
    readonly belowThreshold: readonly BelowThreshold[];
  };
}

export interface CoverageOptions {
  readonly collect: boolean;
  readonly out: string | null;
  readonly maps: string | null;
  readonly saveMaps: string | null;
  readonly turbo: readonly string[];
}

const emptyTotals = (): Totals => ({ total: 0, covered: 0 });

function addTotals(sum: Totals, metric: Readonly<Totals>): void {
  sum.total += metric.total;
  sum.covered += metric.covered;
}

function withPercent({ total, covered }: Readonly<Totals>): Metric {
  return { total, covered, pct: total === 0 ? null : Math.floor((covered / total) * 1000) / 10 };
}

function owner(file: string, packages: readonly WorkspacePackage[]): WorkspacePackage | null {
  let found: WorkspacePackage | null = null;
  for (const pkg of packages) {
    if (file.startsWith(`${pkg.path}/src/`) && (!found || pkg.path.length > found.path.length)) {
      found = pkg;
    }
  }
  return found;
}

function underRoot(file: string, root: string): boolean {
  return file === root || file.startsWith(`${root.replace(/\/$/, '')}/`);
}

function group(
  files: readonly string[],
  coverageByFile: ReadonlyMap<string, FileSummary>,
): CoverageGroup {
  const lines = emptyTotals();
  const branches = emptyTotals();
  const functions = emptyTotals();
  const unloaded: string[] = [];
  for (const file of files) {
    const summary = coverageByFile.get(file);
    if (!summary) {
      unloaded.push(file);
      continue;
    }
    addTotals(lines, summary.lines);
    addTotals(branches, summary.branches);
    addTotals(functions, summary.functions);
  }
  return {
    files: files.length,
    loadedFiles: files.length - unloaded.length,
    unloadedFiles: unloaded,
    lines: withPercent(lines),
    branches: withPercent(branches),
    functions: withPercent(functions),
  };
}

interface MeasuredConstruct extends SourceConstruct {
  readonly reported: boolean;
  readonly hits: readonly number[];
}

interface MeasuredFile {
  readonly summary: FileSummary;
  readonly unplaced: readonly UnplacedEntry[];
  readonly unreported: readonly SourcePlace[];
}

const statementEntries = ({ statementMap, s }: FileCoverageData): readonly MapEntry[] =>
  Object.entries(statementMap).map(([id, range]) => ({ range, kind: LINE, hits: [s[id] ?? 0] }));

const functionEntries = ({ fnMap, f }: FileCoverageData): readonly MapEntry[] =>
  Object.entries(fnMap).map(([id, { loc }]) => ({
    range: loc,
    kind: FUNCTION,
    hits: [f[id] ?? 0],
  }));

const branchEntries = ({ branchMap, b }: FileCoverageData): readonly MapEntry[] =>
  Object.entries(branchMap).map(([id, { type, loc }]) => {
    const hits = b[id] ?? [];
    return { range: loc, kind: branchKind(type, hits.length), hits };
  });

function measure(
  file: string,
  constructs: readonly SourceConstruct[],
  runs: readonly CoverageRun[],
  entriesOf: (data: FileCoverageData) => readonly MapEntry[],
): {
  readonly measured: readonly MeasuredConstruct[];
  readonly unplaced: readonly UnplacedEntry[];
} {
  const hits = constructs.map(({ ways }) => Array.from({ length: ways }, () => 0));
  const reported = new Set<number>();
  const unplaced: UnplacedEntry[] = [];
  for (const { path, data } of runs) {
    for (const { entry, index, takenBefore } of placeInSourceOrder(constructs, entriesOf(data))) {
      if (index === null || takenBefore) {
        const { start, end } = entry.range;
        const to =
          end.column === null
            ? `the end of line ${end.line}`
            : `line ${end.line} column ${end.column}`;
        unplaced.push({
          file,
          line: start.line,
          kind: entry.kind,
          run: path,
          cause:
            index === null
              ? `the source has none that starts between line ${start.line} column ${start.column} and ${to}`
              : `another entry of the same map took the one on line ${constructs[index]?.start.line}`,
        });
        continue;
      }
      reported.add(index);
      hits[index] = entry.hits.map((count, way) => count + (hits[index]?.[way] ?? 0));
    }
  }
  return {
    measured: constructs.map((construct, index) => ({
      ...construct,
      reported: reported.has(index),
      hits: hits[index] ?? [],
    })),
    unplaced,
  };
}

const byIndex = <T, U>(items: readonly T[], value: (item: T) => U): Record<string, U> =>
  Object.fromEntries(items.map((item, index) => [index, value(item)]));

function measureFile(
  file: string,
  source: SourceConstructs,
  runs: readonly CoverageRun[],
): MeasuredFile {
  const statements = measure(file, source.statements, runs, statementEntries);
  const functions = measure(file, source.functions, runs, functionEntries);
  const branches = measure(file, source.branches, runs, branchEntries);
  const firstHits = ({ hits }: MeasuredConstruct): number => hits[0] ?? 0;
  const summary = Schema.decodeUnknownSync(fileSummarySchema)(
    libCoverage
      .createFileCoverage({
        path: file,
        statementMap: byIndex(statements.measured, ({ start }) => ({ start })),
        s: byIndex(statements.measured, firstHits),
        fnMap: byIndex(functions.measured, ({ start }) => ({ loc: { start } })),
        f: byIndex(functions.measured, firstHits),
        branchMap: byIndex(branches.measured, ({ start }) => ({ loc: { start } })),
        b: byIndex(branches.measured, ({ hits }) => hits),
      })
      .toSummary()
      .toJSON(),
  );
  const reportedLines = new Set(
    statements.measured.filter(({ reported }) => reported).map(({ start }) => start.line),
  );
  const unreportedLines = new Set(
    statements.measured.map(({ start }) => start.line).filter((line) => !reportedLines.has(line)),
  );
  return {
    summary: {
      lines: summary.lines,
      branches: summary.branches,
      functions: summary.functions,
    },
    unplaced: [...statements.unplaced, ...functions.unplaced, ...branches.unplaced],
    unreported: [
      ...[...unreportedLines].map((line) => ({ file, line, kind: LINE })),
      ...[...functions.measured, ...branches.measured]
        .filter(({ reported }) => !reported)
        .map(({ start, kind }) => ({ file, line: start.line, kind })),
    ],
  };
}

export function summarizeCoverage(options: {
  readonly coverageMaps: readonly CoverageMap[];
  readonly repoRoot: string;
  readonly packages: readonly WorkspacePackage[];
  readonly sourceFiles: readonly string[];
  readonly readSource: (file: string) => string;
  readonly moneyPathRoots: readonly string[];
  readonly threshold?: number;
}): CoverageBaseline {
  const {
    coverageMaps,
    repoRoot,
    packages,
    sourceFiles,
    readSource,
    moneyPathRoots,
    threshold = BRANCH_THRESHOLD,
  } = options;
  const sources = new Set(sourceFiles);
  const runsByFile = new Map<string, CoverageRun[]>();
  for (const { path, coverage } of coverageMaps) {
    for (const [absolute, data] of Object.entries(coverage)) {
      const file = relative(repoRoot, absolute).split(sep).join('/');
      if (!sources.has(file)) continue;
      let runs = runsByFile.get(file);
      if (runs === undefined) {
        runs = [];
        runsByFile.set(file, runs);
      }
      runs.push({ path, data });
    }
  }
  const coverageByFile = new Map<string, FileSummary>();
  const unplaced: UnplacedEntry[] = [];
  const unreported: SourcePlace[] = [];
  for (const [file, runs] of runsByFile) {
    const measuredFile = measureFile(file, sourceConstructs(file, readSource(file)), runs);
    coverageByFile.set(file, measuredFile.summary);
    unplaced.push(...measuredFile.unplaced);
    unreported.push(...measuredFile.unreported);
  }

  const filesByPackage = new Map(packages.map((pkg): [string, string[]] => [pkg.name, []]));
  for (const file of sourceFiles) {
    const pkg = owner(file, packages);
    if (pkg) filesByPackage.get(pkg.name)?.push(file);
  }
  const packageRows = packages
    .map((pkg) => ({
      name: pkg.name,
      path: pkg.path,
      ...group(filesByPackage.get(pkg.name) ?? [], coverageByFile),
    }))
    .filter((row) => row.files > 0)
    .sort((a, b) => a.path.localeCompare(b.path));

  const moneyFiles = sourceFiles.filter((file) =>
    moneyPathRoots.some((root) => underRoot(file, root)),
  );
  const rootRows = moneyPathRoots.map((root) => ({
    root,
    ...group(
      moneyFiles.filter((file) => underRoot(file, root)),
      coverageByFile,
    ),
  }));
  const belowThreshold: BelowThreshold[] = [];
  for (const file of moneyFiles) {
    const summary = coverageByFile.get(file);
    if (!summary) {
      belowThreshold.push({ file, loaded: false, branches: null, lines: null });
      continue;
    }
    const branches = withPercent(summary.branches);
    if (branches.pct !== null && branches.pct < threshold) {
      belowThreshold.push({ file, loaded: true, branches, lines: withPercent(summary.lines) });
    }
  }
  belowThreshold.sort(
    (a, b) => (a.branches?.pct ?? -1) - (b.branches?.pct ?? -1) || a.file.localeCompare(b.file),
  );

  return {
    threshold,
    unplaced,
    unreported,
    packages: packageRows,
    moneyPath: {
      ...group(moneyFiles, coverageByFile),
      roots: rootRows,
      belowThreshold,
    },
  };
}

const percent = (metric: Metric): string => (metric.pct === null ? 'n/a' : `${metric.pct}%`);
const ratio = (metric: Metric): string => `${percent(metric)} (${metric.covered}/${metric.total})`;

export function renderMarkdown(summary: CoverageBaseline): string {
  const lines = [
    '# Coverage baseline',
    '',
    'Line, branch, and function coverage of each package\'s tracked `src` files, merged across every package\'s unit tests. The source file says what there is to cover. "Not loaded" counts source files no test imports; they are left out of the percentages.',
    '',
    '| Package | Lines | Branches | Functions | Files loaded | Not loaded |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const row of summary.packages) {
    lines.push(
      `| ${row.name} (\`${row.path}\`) | ${ratio(row.lines)} | ${ratio(row.branches)} | ${ratio(row.functions)} | ${row.loadedFiles}/${row.files} | ${row.unloadedFiles.length} |`,
    );
  }
  const unloaded = summary.packages.flatMap((row) => row.unloadedFiles);
  if (unloaded.length > 0) {
    lines.push(
      '',
      '### Source files no test loads',
      '',
      ...unloaded.map((file) => `- \`${file}\``),
    );
  }
  if (summary.unplaced.length > 0) {
    lines.push(
      '',
      '### Map entries left out of the count',
      '',
      ...summary.unplaced.map(
        ({ file, line, kind, run: tests, cause }) =>
          `- \`${file}:${line}\`: ${kind} from the tests of \`${tests}\`, because ${cause}`,
      ),
    );
  }
  if (summary.unreported.length > 0) {
    lines.push(
      '',
      '### Source that no map reports',
      '',
      'It counts as not covered. A map can leave a place out, for example when it gives two places the same range.',
      '',
      ...summary.unreported.map(({ file, line, kind }) => `- \`${file}:${line}\`: ${kind}`),
    );
  }
  const money = summary.moneyPath;
  lines.push(
    '',
    '## Money path',
    '',
    'Roots are the source roots of the `moneyPath` modules in `scripts/ci/modules.json`.',
    '',
    '| Root | Lines | Branches | Functions | Files loaded | Not loaded |',
    '| --- | --- | --- | --- | --- | --- |',
  );
  for (const row of money.roots) {
    lines.push(
      `| \`${row.root}\` | ${ratio(row.lines)} | ${ratio(row.branches)} | ${ratio(row.functions)} | ${row.loadedFiles}/${row.files} | ${row.unloadedFiles.length} |`,
    );
  }
  lines.push(
    `| **All money-path roots** | ${ratio(money.lines)} | ${ratio(money.branches)} | ${ratio(money.functions)} | ${money.loadedFiles}/${money.files} | ${money.unloadedFiles.length} |`,
    '',
    `### Money-path files under ${summary.threshold}% branch coverage`,
    '',
  );
  if (money.belowThreshold.length === 0) {
    lines.push('None.');
  } else {
    lines.push('| File | Branches | Lines |', '| --- | --- | --- |');
    for (const row of money.belowThreshold) {
      lines.push(
        row.loaded
          ? `| \`${row.file}\` | ${ratio(row.branches)} | ${ratio(row.lines)} |`
          : `| \`${row.file}\` | not loaded by any test | not loaded by any test |`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

const usage =
  'Usage: pnpm coverage:baseline [--out DIR] [--maps DIR] [--save-maps DIR] [--collect [turbo options such as --filter=PKG]]';

const directoryAfter = (argv: readonly string[], index: number, name: string): string => {
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--'))
    throw new Error(
      `${name} needs a directory. Pass a path after it, such as ${name} coverage-baseline.`,
    );
  return value;
};

export function parseArguments(argv: readonly string[]): CoverageOptions {
  const options: {
    collect: boolean;
    out: string | null;
    maps: string | null;
    saveMaps: string | null;
    turbo: string[];
  } = {
    collect: false,
    out: null,
    maps: null,
    saveMaps: null,
    turbo: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index] ?? '';
    if (options.collect) {
      options.turbo.push(name);
    } else if (name === '--collect') {
      options.collect = true;
    } else if (name === '--out') {
      options.out = directoryAfter(argv, index, name);
      index += 1;
    } else if (name === '--maps') {
      options.maps = directoryAfter(argv, index, name);
      index += 1;
    } else if (name === '--save-maps') {
      options.saveMaps = directoryAfter(argv, index, name);
      index += 1;
    } else {
      throw new Error(`Unknown option ${name}. ${usage}`);
    }
  }
  if (options.saveMaps !== null && options.out !== null)
    throw new Error(
      '--save-maps writes no report, so it takes no --out. Save maps with --save-maps DIR, then report with --maps DIR --out REPORT.',
    );
  if (options.collect && options.maps !== null)
    throw new Error(
      '--maps reads maps that an earlier --save-maps run wrote, so it cannot follow --collect. Collect with --save-maps DIR, then report with --maps DIR.',
    );
  return options;
}

const coverageMapPath = (root: string, pkg: WorkspacePackage): string =>
  join(root, pkg.path, 'coverage', 'coverage-final.json');

const withFileKeys = <T extends object>(
  coverage: Readonly<Record<string, T>>,
  key: (file: string) => string,
): Record<string, T & { readonly path: string }> =>
  Object.fromEntries(
    Object.entries(coverage).map(([file, data]) => [key(file), { ...data, path: key(file) }]),
  );

function trackedSourceFiles(repoRoot: string, packages: readonly WorkspacePackage[]): string[] {
  const output = execFileSync(
    'git',
    ['ls-files', '-z', '--', ...packages.map((pkg) => `${pkg.path}/src`)],
    { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  return output
    .split('\0')
    .filter((file) => file && sourcePattern.test(file) && !excludedSourcePattern.test(file));
}

export function run({
  argv,
  env,
  repoRoot,
}: {
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly repoRoot: string;
}): { readonly markdown: string; readonly exitCode: number } {
  const options = parseArguments(argv);
  const packages = packageGraph([], { cwd: repoRoot }).filter((pkg) => pkg.path !== '.');
  let exitCode = 0;
  if (options.collect) {
    for (const pkg of packages)
      rmSync(join(repoRoot, pkg.path, 'coverage'), { recursive: true, force: true });
    const result = spawnSync(
      'corepack',
      ['pnpm', 'turbo', 'run', 'test', '--continue', ...options.turbo, '--', ...COVERAGE_FLAGS],
      { cwd: repoRoot, env, stdio: 'inherit' },
    );
    exitCode = result.status ?? 1;
  }
  const mapsRoot = options.maps === null ? repoRoot : resolve(repoRoot, options.maps);
  const coverageMaps: CoverageMap[] = [];
  for (const pkg of packages) {
    const file = coverageMapPath(mapsRoot, pkg);
    if (existsSync(file)) {
      const coverage = Schema.decodeUnknownSync(coverageFileSchema, {
        onExcessProperty: 'preserve',
      })(JSON.parse(readFileSync(file, 'utf8')));
      coverageMaps.push({
        path: pkg.path,
        coverage: withFileKeys(coverage, (key) => resolve(repoRoot, key)),
      });
      if (options.saveMaps !== null) {
        const saved = coverageMapPath(resolve(repoRoot, options.saveMaps), pkg);
        mkdirSync(dirname(saved), { recursive: true });
        writeFileSync(
          saved,
          JSON.stringify(
            withFileKeys(coverage, (key) => relative(repoRoot, key).split(sep).join('/')),
          ),
        );
      }
    }
  }
  if (coverageMaps.length === 0) {
    throw new Error(
      options.maps === null
        ? 'No package wrote coverage/coverage-final.json. Run with --collect, or run Vitest with the flags in COVERAGE_FLAGS first.'
        : `No package map under ${options.maps}. Pass the directory that a --save-maps run wrote.`,
    );
  }
  if (options.saveMaps !== null) return { markdown: '', exitCode };
  const moneyPathRoots = moneyPathSourceRoots(readModules(repoRoot));
  const summary = summarizeCoverage({
    coverageMaps,
    repoRoot,
    packages,
    sourceFiles: trackedSourceFiles(repoRoot, packages),
    readSource: (file) => readFileSync(join(repoRoot, file), 'utf8'),
    moneyPathRoots,
  });
  const markdown = renderMarkdown(summary);
  if (options.out) {
    const out = resolve(repoRoot, options.out);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'coverage-baseline.json'), `${JSON.stringify(summary, null, 2)}\n`);
    writeFileSync(join(out, 'coverage-baseline.md'), markdown);
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
  return { markdown, exitCode };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { markdown, exitCode } = run({
      argv: process.argv.slice(2),
      env: process.env,
      repoRoot: process.cwd(),
    });
    process.stdout.write(markdown);
    process.exitCode = exitCode;
  } catch (error) {
    process.stderr.write(
      `coverage-baseline: ${error instanceof Error ? error.message : undefined}\n`,
    );
    process.exitCode = 1;
  }
}
