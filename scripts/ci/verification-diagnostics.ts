import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type ts from 'typescript';

type Outcome = 'passed' | 'failed';

interface Entry<S extends string> {
  readonly id: string;
  readonly status: S;
}

export type VerifierCatalog = ReadonlyMap<string, ReadonlySet<string>>;

export interface VerifierSummary {
  readonly status: Outcome;
  readonly features: readonly Entry<Outcome | 'skipped'>[];
  readonly invariants: readonly Entry<Outcome>[];
  readonly counts: { readonly passed: number; readonly failed: number; readonly skipped: number };
}

interface DiagnosticsCounts {
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly missingReports: number;
  readonly invalidInputs: number;
}

export interface FailureReport {
  readonly id: string;
  readonly checks: readonly string[];
  readonly unmatched: number;
}

interface FailureMessage {
  readonly text: string;
  readonly fixed: readonly string[];
  readonly weight: number;
}

export interface FailureMessages {
  readonly exact: ReadonlyMap<string, FailureMessage>;
  readonly patterns: readonly FailureMessage[];
}

interface DiagnosticsOutput {
  readonly status: string;
  readonly features: readonly Entry<string>[];
  readonly invariants: readonly Entry<string>[];
  readonly failures: readonly FailureReport[];
  readonly counts: DiagnosticsCounts;
  readonly durationMs?: number;
  readonly exits: { readonly verifier?: number; readonly diagnostics: number };
  readonly versions: Readonly<Record<string, string>>;
}

function invalid(): never {
  throw new Error(
    'Invalid verifier diagnostics. Report only the scenario names and invariant IDs that the verifier catalog declares as literal strings, and fix the verifier or catalog that produced this shape; do not loosen the sanitizer.',
  );
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function record(value: unknown): Readonly<Record<string, unknown>> {
  if (!isRecord(value)) invalid();
  return value;
}

function entries(value: unknown, maximum: number): readonly unknown[] {
  if (!Array.isArray(value) || value.length > maximum) invalid();
  return value;
}

const isOutcome = (value: unknown): value is Outcome => value === 'passed' || value === 'failed';

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;

export function sanitizeVerifierSummary(value: unknown, catalog: VerifierCatalog): VerifierSummary {
  const input = record(value);
  const result = input.result;
  if (input.schemaVersion !== 1 || !isOutcome(result)) invalid();
  const features = new Map<string, Entry<Outcome | 'skipped'>>();
  const invariants = new Map<string, Entry<Outcome>>();
  const invariantCount = [...catalog.values()].reduce((count, ids) => count + ids.size, 0);
  for (const value of entries(input.scenarios, catalog.size)) {
    const scenario = record(value);
    const name = scenario.name;
    const allowed = typeof name === 'string' ? catalog.get(name) : undefined;
    if (typeof name !== 'string' || !allowed || allowed.size === 0 || features.has(name)) invalid();
    const reported = entries(scenario.invariants, allowed.size);
    let status: Outcome = reported.length === allowed.size ? 'passed' : 'failed';
    for (const value of reported) {
      const invariant = record(value);
      const id = invariant.id;
      const invariantStatus = invariant.status;
      if (
        typeof id !== 'string' ||
        !allowed.has(id) ||
        !isOutcome(invariantStatus) ||
        invariants.has(id)
      )
        invalid();
      invariants.set(id, { id, status: invariantStatus });
      if (invariantStatus === 'failed') status = 'failed';
    }
    features.set(name, { id: name, status });
  }
  for (const value of entries(input.skipped, catalog.size)) {
    const name = record(value).name;
    if (typeof name !== 'string' || !catalog.has(name) || features.has(name)) invalid();
    features.set(name, { id: name, status: 'skipped' });
  }
  for (const value of entries(input.gateFailures ?? [], catalog.size)) {
    const name = record(value).name;
    if (typeof name !== 'string' || !catalog.has(name)) invalid();
    features.set(name, { id: name, status: 'failed' });
  }
  if (invariants.size > invariantCount) invalid();
  if (result === 'passed' && [...features.values()].some((f) => f.status === 'failed')) invalid();
  const sorted = <E extends Entry<string>>(values: Iterable<E>): E[] =>
    [...values].sort((a, b) => a.id.localeCompare(b.id));
  return {
    status: result,
    features: sorted(features.values()),
    invariants: sorted(invariants.values()),
    counts: {
      passed: [...invariants.values()].filter((i) => i.status === 'passed').length,
      failed: [...invariants.values()].filter((i) => i.status === 'failed').length,
      skipped: [...features.values()].filter((f) => f.status === 'skipped').length,
    },
  };
}
export async function loadVerifierCatalog(
  scenarioRoot: URL = new URL('../../tooling/verify-stendar/src/scenarios/', import.meta.url),
): Promise<Map<string, Set<string>>> {
  const { default: ts } = await import('typescript');
  const source = (url: URL): ts.SourceFile => {
    const parsed = ts.createSourceFile(
      url.pathname,
      readFileSync(url, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const parseDiagnostics: unknown = Object.getOwnPropertyDescriptor(
      parsed,
      'parseDiagnostics',
    )?.value;
    if (!Array.isArray(parseDiagnostics) || parseDiagnostics.length) invalid();
    return parsed;
  };
  const declaration = (file: ts.SourceFile, name: string): ts.Expression | undefined => {
    const matches = file.statements
      .filter(ts.isVariableStatement)
      .flatMap((statement) => statement.declarationList.declarations)
      .filter((entry) => ts.isIdentifier(entry.name) && entry.name.text === name);
    const [match] = matches;
    if (matches.length !== 1 || match === undefined) invalid();
    return match.initializer;
  };
  const literal = (node: ts.Node | undefined): string => {
    if (!node || !ts.isStringLiteral(node) || !/^[a-z0-9-]{1,128}$/.test(node.text)) invalid();
    return node.text;
  };
  const array = (node: ts.Node | undefined): ts.Expression[] => {
    if (!node || !ts.isArrayLiteralExpression(node)) invalid();
    return [...node.elements];
  };
  const constAssertedArray = (file: ts.SourceFile, name: string): ts.Expression => {
    const matches = file.statements
      .filter(ts.isVariableStatement)
      .filter((statement) => statement.declarationList.flags & ts.NodeFlags.Const)
      .flatMap((statement) => statement.declarationList.declarations)
      .filter((entry) => ts.isIdentifier(entry.name) && entry.name.text === name);
    const [match] = matches;
    if (matches.length !== 1 || match === undefined || match.type) invalid();
    const value = match.initializer;
    if (!value || !ts.isAsExpression(value) || !ts.isConstTypeReference(value.type)) invalid();
    return value.expression;
  };
  const invariantArray = (file: ts.SourceFile, node: ts.Expression): ts.Expression[] =>
    array(ts.isIdentifier(node) ? constAssertedArray(file, node.text) : node);
  const property = (node: ts.Node | undefined, name: string): ts.Expression => {
    if (!node || !ts.isObjectLiteralExpression(node)) invalid();
    const properties = node.properties
      .filter(ts.isPropertyAssignment)
      .filter((p) => p.name.getText() === name);
    const [match] = properties;
    if (properties.length !== 1 || match === undefined) invalid();
    return match.initializer;
  };
  const registry = source(new URL('registry.ts', scenarioRoot));
  const imports = new Map<string, { readonly module: string; readonly name: string }>();
  for (const statement of registry.statements.filter(ts.isImportDeclaration)) {
    if (!ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const bindings = statement.importClause?.namedBindings;
    if (!/^\.\/[a-z0-9-]+\.js$/.test(module) || !bindings || !ts.isNamedImports(bindings)) continue;
    for (const binding of bindings.elements)
      imports.set(binding.name.text, {
        module,
        name: binding.propertyName?.text ?? binding.name.text,
      });
  }
  const catalog = new Map<string, Set<string>>();
  const allIds = new Set<string>();
  for (const selected of array(declaration(registry, 'productionScenarios'))) {
    if (!ts.isIdentifier(selected)) invalid();
    const imported = imports.get(selected.text);
    if (!imported) invalid();
    const file = source(new URL(imported.module.replace(/\.js$/, '.ts'), scenarioRoot));
    const scenario = declaration(file, imported.name);
    const name = literal(property(scenario, 'name'));
    if (catalog.has(name)) invalid();
    const ids = new Set<string>();
    for (const entry of invariantArray(file, property(scenario, 'invariantIds'))) {
      const id = literal(entry);
      if (allIds.has(id)) invalid();
      ids.add(id);
      allIds.add(id);
    }
    if (ids.size === 0) invalid();
    catalog.set(name, ids);
  }
  const required = source(new URL('../required-end-states.ts', scenarioRoot));
  for (const entry of array(declaration(required, 'requiredEndStates'))) {
    const name = literal(property(entry, 'name'));
    if (!catalog.has(name)) catalog.set(name, new Set());
  }
  return catalog;
}

const directory = (path: string): void => {
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path) invalid();
};

const minimumMessageWeight = 8;
const maximumMessageParts = 8;
const maximumDetailParts = 64;
const maximumDetailLength = 16 * 1024;
const maximumChecks = 32;
const failureSeparator = '; ';

const sourceFiles = (root: URL): URL[] =>
  readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return sourceFiles(new URL(`${entry.name}/`, root));
    return entry.isFile() && entry.name.endsWith('.ts') ? [new URL(entry.name, root)] : [];
  });

export async function loadFailureMessages(
  sourceRoot: URL = new URL('../../tooling/verify-stendar/src/', import.meta.url),
): Promise<FailureMessages> {
  const { default: ts } = await import('typescript');
  const exact = new Map<string, FailureMessage>();
  const patterns = new Map<string, FailureMessage>();
  const weigh = (fixed: readonly string[]): number =>
    fixed.join('').replace(/[^A-Za-z]/g, '').length;
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      const fixed = [node.text];
      const weight = weigh(fixed);
      if (weight >= minimumMessageWeight) exact.set(node.text, { text: node.text, fixed, weight });
      return;
    }
    if (ts.isTemplateExpression(node)) {
      const fixed = [node.head.text, ...node.templateSpans.map((span) => span.literal.text)];
      const text = node.templateSpans.reduce(
        (sum, span) => `${sum}\${${span.expression.getText()}}${span.literal.text}`,
        node.head.text,
      );
      const weight = weigh(fixed);
      if (weight >= minimumMessageWeight) patterns.set(text, { text, fixed, weight });
    }
    ts.forEachChild(node, visit);
  };
  for (const url of sourceFiles(sourceRoot).sort((a, b) => a.href.localeCompare(b.href)))
    visit(
      ts.createSourceFile(
        url.pathname,
        readFileSync(url, 'utf8'),
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      ),
    );
  return { exact, patterns: [...patterns.values()] };
}

const fills = ({ fixed }: FailureMessage, text: string): boolean => {
  const first = fixed[0] ?? '';
  const last = fixed.at(-1) ?? '';
  if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last))
    return false;
  const middle = text.slice(first.length, text.length - last.length);
  let from = 0;
  for (const part of fixed.slice(1, -1)) {
    const found = middle.indexOf(part, from);
    if (found === -1) return false;
    from = found + part.length;
  }
  return true;
};

const matchMessage = (text: string, messages: FailureMessages): FailureMessage | undefined => {
  let best = messages.exact.get(text);
  for (const message of messages.patterns)
    if ((!best || message.weight > best.weight) && fills(message, text)) best = message;
  return best;
};

const describeDetail = (
  detail: unknown,
  messages: FailureMessages,
): { readonly checks: string[]; readonly unmatched: number } => {
  if (typeof detail !== 'string' || detail.length === 0 || detail.length > maximumDetailLength)
    return { checks: [], unmatched: 1 };
  const all = detail.split(failureSeparator);
  const parts = all.slice(0, maximumDetailParts);
  const overflow = all.length > parts.length ? 1 : 0;
  interface Reading {
    readonly weight: number;
    readonly unmatched: number;
    readonly checks: readonly string[];
  }
  const best: (Reading | undefined)[] = [{ weight: 0, unmatched: 0, checks: [] }];
  const better = (next: Reading, current: Reading | undefined): boolean =>
    !current ||
    next.unmatched < current.unmatched ||
    (next.unmatched === current.unmatched && next.weight > current.weight);
  for (let start = 0; start < parts.length; start += 1) {
    const before = best[start];
    if (!before) continue;
    const skipped = { ...before, unmatched: before.unmatched + 1 };
    if (better(skipped, best[start + 1])) best[start + 1] = skipped;
    for (
      let end = start + 1;
      end <= Math.min(parts.length, start + maximumMessageParts);
      end += 1
    ) {
      const message = matchMessage(parts.slice(start, end).join(failureSeparator), messages);
      if (!message) continue;
      const read = {
        weight: before.weight + message.weight,
        unmatched: before.unmatched,
        checks: [...before.checks, message.text],
      };
      if (better(read, best[end])) best[end] = read;
    }
  }
  const reading = best[parts.length] ?? { weight: 0, unmatched: parts.length, checks: [] };
  const checks = [...new Set(reading.checks)];
  return {
    checks: checks.slice(0, maximumChecks),
    unmatched: reading.unmatched + overflow + Math.max(0, checks.length - maximumChecks),
  };
};

export function describeFailures(
  value: unknown,
  summary: VerifierSummary,
  messages: FailureMessages,
): FailureReport[] {
  const failed = new Set(summary.invariants.filter((i) => i.status === 'failed').map((i) => i.id));
  const details = new Map<string, unknown>();
  const scenarios = isRecord(value) && Array.isArray(value.scenarios) ? value.scenarios : [];
  for (const scenario of scenarios) {
    const invariants =
      isRecord(scenario) && Array.isArray(scenario.invariants) ? scenario.invariants : [];
    for (const invariant of invariants)
      if (isRecord(invariant) && typeof invariant.id === 'string' && failed.has(invariant.id))
        details.set(invariant.id, invariant.detail);
  }
  return [...failed]
    .sort((a, b) => a.localeCompare(b))
    .map((id) => ({ id, ...describeDetail(details.get(id), messages) }));
}

const readJson = (path: string, maximum: number): unknown => {
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(descriptor);
    if (!stat.isFile() || stat.size > maximum) invalid();
    return JSON.parse(readFileSync(descriptor, 'utf8'));
  } finally {
    closeSync(descriptor);
  }
};

const readSummary = (runnerTemp: string): unknown => {
  const parent = join(runnerTemp, 'stendar-verifier-evidence');
  try {
    directory(parent);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  const runs = readdirSync(parent).filter((name) => /^\d{8}T\d{6}Z-\d+$/.test(name));
  const [onlyRun] = runs;
  if (onlyRun === undefined) return undefined;
  if (runs.length !== 1) invalid();
  const run = join(parent, onlyRun);
  directory(run);
  return readJson(join(run, 'summary.json'), 1024 * 1024);
};

const versions = (): Record<string, string> => {
  const value: Readonly<Record<string, string | undefined>> = {
    node: process.version,
    pnpm: execFileSync('pnpm', ['--version'], {
      encoding: 'utf8',
      timeout: 5000,
      maxBuffer: 128,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim(),
    osImage: process.env.ImageOS,
    osImageVersion: process.env.ImageVersion,
  };
  const patterns: Readonly<Record<string, RegExp>> = {
    node: /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/,
    pnpm: /^\d{1,6}\.\d{1,6}\.\d{1,6}$/,
    osImage: /^ubuntu\d{2}$/,
    osImageVersion: /^\d{8}\.\d{1,6}\.\d{1,6}$/,
  };
  const output: Record<string, string> = {};
  for (const [key, pattern] of Object.entries(patterns)) {
    const current = value[key];
    if (current === undefined) continue;
    if (pattern.exec(current)?.[0] !== current) invalid();
    output[key] = current;
  }
  return output;
};

const failure = (exit: number): DiagnosticsOutput => ({
  status: 'failed',
  features: [],
  invariants: [],
  failures: [],
  counts: { passed: 0, failed: 0, skipped: 0, missingReports: 0, invalidInputs: 1 },
  exits: { diagnostics: exit },
  versions: { node: process.version },
});

const executionMetrics = (
  value: unknown,
): { readonly exitCode: number; readonly durationMs: number } => {
  const { exitCode, durationMs } = record(value);
  if (
    typeof exitCode !== 'number' ||
    !Number.isSafeInteger(exitCode) ||
    exitCode < 0 ||
    exitCode > 255 ||
    typeof durationMs !== 'number' ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 0
  )
    invalid();
  return { exitCode, durationMs };
};

const runnerDirectory = (): string => {
  const runnerTemp = process.env.RUNNER_TEMP;
  if (!runnerTemp || !isAbsolute(runnerTemp)) invalid();
  const path = resolve(runnerTemp);
  directory(path);
  return path;
};

function recordExecution(): void {
  try {
    if (
      process.argv.length !== 5 ||
      !process.argv.slice(3).every((s) => /^(0|[1-9]\d{0,15})$/.test(s))
    )
      invalid();
    const metrics = executionMetrics({
      exitCode: Number(process.argv[3]),
      durationMs: Number(process.argv[4]),
    });
    const descriptor = openSync(
      join(runnerDirectory(), 'stendar-verifier-execution.json'),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(descriptor, `${JSON.stringify(metrics)}\n`);
    } finally {
      closeSync(descriptor);
    }
  } catch {
    process.stdout.write(`${JSON.stringify(failure(2))}\n`);
    process.exitCode = 2;
  }
}

async function diagnostics(runnerTemp: string): Promise<DiagnosticsOutput> {
  const version = versions();
  const outcome = process.env.VERIFIER_OUTCOME;
  if (
    outcome !== 'success' &&
    outcome !== 'failure' &&
    outcome !== 'skipped' &&
    outcome !== 'cancelled'
  )
    invalid();
  const counts = { passed: 0, failed: 0, skipped: 0, missingReports: 1, invalidInputs: 0 };
  if (outcome === 'skipped')
    return {
      status: 'skipped',
      features: [],
      invariants: [],
      failures: [],
      counts,
      exits: { diagnostics: 0 },
      versions: version,
    };
  const execution = executionMetrics(
    readJson(join(runnerTemp, 'stendar-verifier-execution.json'), 4096),
  );
  if (
    (outcome === 'success' && execution.exitCode !== 0) ||
    (outcome === 'failure' && execution.exitCode === 0)
  )
    invalid();
  const raw = readSummary(runnerTemp);
  if (raw === undefined && execution.exitCode === 0) invalid();
  const sanitized =
    raw === undefined ? undefined : sanitizeVerifierSummary(raw, await loadVerifierCatalog());
  const summary: Omit<DiagnosticsOutput, 'exits' | 'versions' | 'failures'> | VerifierSummary =
    sanitized ?? {
      status: 'failed',
      features: [],
      invariants: [],
      counts,
    };
  if (summary.status === 'failed' && execution.exitCode === 0) invalid();
  const failures =
    sanitized === undefined || sanitized.counts.failed === 0
      ? []
      : describeFailures(raw, sanitized, await loadFailureMessages());
  return {
    ...summary,
    failures,
    status: execution.exitCode === 0 ? summary.status : 'failed',
    counts: { ...summary.counts, missingReports: raw === undefined ? 1 : 0, invalidInputs: 0 },
    durationMs: execution.durationMs,
    exits: { verifier: execution.exitCode, diagnostics: 0 },
    versions: version,
  };
}

const genericPreflightRefusal = 'helper-preflight-refused';
const helperRefusals: readonly (readonly [string, RegExp])[] = [
  ['path-entry-refused', /^verify-stendar: PATH entry "/],
  ['nvmrc-version-invalid', /^verify-stendar: .*\/\.nvmrc must name an exact MAJOR\.MINOR\.PATCH /],
  ['pinned-node-unavailable', /^verify-stendar: neither nvm nor PATH provides Node /],
  ['pnpm-unavailable', /^verify-stendar: pnpm is not on PATH /],
  ['corepack-unavailable', /^verify-stendar: corepack is not on PATH\. /],
  [
    'node-runtime-rejected',
    /^Error: verify-stendar requires Node \d+, the major version in \.nvmrc, received /,
  ],
  ['scratch-cleanup-refused', /^Refusing to remove unverified scratch path: /],
  [genericPreflightRefusal, /^verify-stendar: /],
];
const inspectedPrefixLength = 256;

const parseHelperExit = (value: string | undefined): number => {
  if (!/^[1-9]\d{0,2}$/.test(value ?? '') || Number(value) > 255) invalid();
  return Number(value);
};

async function recognisedRefusals(input: AsyncIterable<unknown>): Promise<string[]> {
  const found = new Set<string>();
  let linePrefix = '';
  const classifyLine = () => {
    const match = helperRefusals.find(([, pattern]) => pattern.test(linePrefix));
    if (match) found.add(match[0]);
    linePrefix = '';
  };
  for await (const chunk of input) {
    const text = Buffer.isBuffer(chunk) ? chunk.toString('latin1') : String(chunk);
    let start = 0;
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      linePrefix += text.slice(
        start,
        Math.min(end, start + inspectedPrefixLength - linePrefix.length),
      );
      classifyLine();
      start = end + 1;
    }
    linePrefix += text.slice(start, start + inspectedPrefixLength - linePrefix.length);
  }
  classifyLine();
  if (found.size > 1) found.delete(genericPreflightRefusal);
  return [...found].sort();
}

async function classifyHelperOutput(): Promise<void> {
  try {
    if (process.argv.length !== 4) invalid();
    const exit = parseHelperExit(process.argv[3]);
    const refusals = await recognisedRefusals(process.stdin);
    process.stdout.write(
      `::error::verify-stendar helper exited ${exit}; recognised refusals: ${refusals.length === 0 ? 'none' : refusals.join(', ')}\n`,
    );
  } catch {
    process.exitCode = 2;
  }
}

async function main(): Promise<void> {
  let runnerTemp: string | undefined;
  let output: DiagnosticsOutput;
  try {
    if (process.argv.length !== 2) invalid();
    runnerTemp = runnerDirectory();
    output = await diagnostics(runnerTemp);
  } catch {
    output = failure(1);
  }
  try {
    if (!runnerTemp) invalid();
    directory(runnerTemp);
    const parent = join(runnerTemp, 'stendar-verifier-diagnostics');
    mkdirSync(parent, { mode: 0o700 });
    const descriptor = openSync(
      join(parent, 'summary.json'),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      writeFileSync(descriptor, `${JSON.stringify(output)}\n`);
    } finally {
      closeSync(descriptor);
    }
    const githubOutput = process.env.GITHUB_OUTPUT;
    if (output.exits.diagnostics === 0 && githubOutput) {
      const marker = resolve(githubOutput);
      if (
        !isAbsolute(githubOutput) ||
        !marker.startsWith(`${runnerTemp}/`) ||
        realpathSync(marker) !== marker
      )
        invalid();
      const descriptor = openSync(
        marker,
        constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        if (!fstatSync(descriptor).isFile()) invalid();
        writeFileSync(descriptor, 'sanitized=1\n');
      } finally {
        closeSync(descriptor);
      }
    }
  } catch {
    output = failure(2);
  }
  process.stdout.write(`${JSON.stringify(output)}\n`);
  process.exitCode = output.exits.diagnostics;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === '--record-execution') recordExecution();
  else if (process.argv[2] === '--classify-helper-output') await classifyHelperOutput();
  else await main();
}
