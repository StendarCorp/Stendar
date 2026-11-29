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

import { packageGraph } from './select-scope.ts';
import type { WorkspacePackage } from './select-scope.ts';

export const BRANCH_THRESHOLD = 80;

export const COVERAGE_FLAGS = [
  '--coverage.enabled',
  '--coverage.provider=v8',
  '--coverage.reporter=json',
  '--coverage.reportsDirectory=coverage',
  '--coverage.allowExternal',
  '--coverage.reportOnFailure',
];

const sourcePattern = /\.(?:[cm]?[jt]sx?)$/;
const excludedSourcePattern = /(?:\.d\.[cm]?ts|\.(?:test|spec)\.[cm]?[jt]sx?)$/;

const positionSchema = Schema.Struct({ line: Schema.Number, column: Schema.Number });
const rangeSchema = Schema.Struct({ start: positionSchema });
const unplacedRangeSchema = Schema.Struct({ start: Schema.Record(Schema.String, Schema.Never) });
const branchLocationSchema = Schema.Union([rangeSchema, unplacedRangeSchema]);
const hitsSchema = Schema.Record(Schema.String, Schema.Number);

const fileCoverageSchema = Schema.Struct({
  statementMap: Schema.Record(Schema.String, rangeSchema),
  s: hitsSchema,
  fnMap: Schema.Record(
    Schema.String,
    Schema.Struct({ decl: Schema.optionalKey(rangeSchema), loc: Schema.optionalKey(rangeSchema) }),
  ),
  f: hitsSchema,
  branchMap: Schema.Record(
    Schema.String,
    Schema.Struct({
      type: Schema.String,
      loc: Schema.optionalKey(rangeSchema),
      locations: Schema.Array(branchLocationSchema),
    }),
  ),
  b: Schema.Record(Schema.String, Schema.Array(Schema.Number)),
});

const coverageFileSchema = Schema.Record(Schema.String, fileCoverageSchema);

const totalsSchema = Schema.Struct({ total: Schema.Number, covered: Schema.Number });
const fileSummarySchema = Schema.Struct({
  lines: totalsSchema,
  branches: totalsSchema,
  functions: totalsSchema,
});

type Range = typeof rangeSchema.Type;
type BranchLocation = typeof branchLocationSchema.Type;

interface FileCoverageData {
  readonly statementMap: Readonly<Record<string, Range>>;
  s: Record<string, number>;
  readonly fnMap: Readonly<Record<string, { readonly decl?: Range; readonly loc?: Range }>>;
  f: Record<string, number>;
  readonly branchMap: Readonly<
    Record<
      string,
      { readonly type: string; readonly loc?: Range; readonly locations: readonly BranchLocation[] }
    >
  >;
  b: Record<string, readonly number[]>;
}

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

export interface CoverageBaseline {
  readonly threshold: number;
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

const startKey = (range: BranchLocation | undefined): string => {
  if (range === undefined || !('line' in range.start))
    throw new TypeError(
      'A coverage map entry has no start location. Pass the coverage-final.json that Vitest wrote with the flags in COVERAGE_FLAGS.',
    );
  return `${range.start.line}:${range.start.column}`;
};

function idsByKeyInOrder<E>(
  map: Readonly<Record<string, E>>,
  key: (entry: E) => string,
): Map<string, string[]> {
  const ids = new Map<string, string[]>();
  for (const [id, entry] of Object.entries(map)) {
    const k = key(entry);
    let list = ids.get(k);
    if (list === undefined) {
      list = [];
      ids.set(k, list);
    }
    list.push(id);
  }
  return ids;
}

function addMatchingHits<E, H>(
  targetMap: Readonly<Record<string, E>>,
  targetHits: Record<string, H>,
  sourceMap: Readonly<Record<string, E>>,
  sourceHits: Readonly<Record<string, H>>,
  key: (entry: E) => string,
  add: (hits: Record<string, H>, id: string, value: H) => void,
): void {
  const targets = idsByKeyInOrder(targetMap, key);
  for (const [k, ids] of idsByKeyInOrder(sourceMap, key)) {
    const matches = targets.get(k) ?? [];
    ids.forEach((id, index) => {
      const match = matches[index];
      const hits = sourceHits[id];
      if (match !== undefined && hits !== undefined) add(targetHits, match, hits);
    });
  }
}

export function mergeRuns(
  runs: readonly CoverageRun[],
  ownerPath: string | undefined,
): FileCoverageData {
  const shapeRun = runs.find((run) => run.path === ownerPath) ?? runs[0];
  if (shapeRun === undefined)
    throw new TypeError(
      'mergeRuns needs at least one coverage run. Pass every run that loaded the file.',
    );
  const merged = structuredClone(shapeRun.data);
  const addCount = (hits: Record<string, number>, id: string, count: number): void => {
    const current = hits[id];
    if (current !== undefined) hits[id] = current + count;
  };
  const addCounts = (
    hits: Record<string, readonly number[]>,
    id: string,
    counts: readonly number[],
  ): void => {
    const current = hits[id];
    if (current === undefined || counts.length !== current.length) return;
    hits[id] = current.map((count, index) => count + (counts[index] ?? 0));
  };
  for (const run of runs) {
    if (run === shapeRun) continue;
    const { data } = run;
    addMatchingHits(merged.statementMap, merged.s, data.statementMap, data.s, startKey, addCount);
    addMatchingHits(
      merged.fnMap,
      merged.f,
      data.fnMap,
      data.f,
      (fn) => startKey(fn.decl ?? fn.loc),
      addCount,
    );
    addMatchingHits(
      merged.branchMap,
      merged.b,
      data.branchMap,
      data.b,
      (branch) => `${branch.type}@${startKey(branch.loc ?? branch.locations[0])}`,
      addCounts,
    );
  }
  return merged;
}

export function summarizeCoverage(options: {
  readonly coverageMaps: readonly CoverageMap[];
  readonly repoRoot: string;
  readonly packages: readonly WorkspacePackage[];
  readonly sourceFiles: readonly string[];
  readonly moneyPathRoots: readonly string[];
  readonly threshold?: number;
}): CoverageBaseline {
  const {
    coverageMaps,
    repoRoot,
    packages,
    sourceFiles,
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
  for (const [file, runs] of runsByFile) {
    const pkg = owner(file, packages);
    const summary = Schema.decodeUnknownSync(fileSummarySchema)(
      libCoverage.createFileCoverage(mergeRuns(runs, pkg?.path)).toSummary().toJSON(),
    );
    coverageByFile.set(file, {
      lines: summary.lines,
      branches: summary.branches,
      functions: summary.functions,
    });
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
    'Line, branch, and function coverage of each package\'s tracked `src` files, merged across every package\'s unit tests. "Not loaded" counts source files no test imports; they are left out of the percentages.',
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
