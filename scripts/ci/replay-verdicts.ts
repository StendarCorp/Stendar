import { Schema } from 'effect';

export type CheckKind = 'diagnostic' | 'invariant' | 'test';

export const checkKinds: Readonly<Record<string, CheckKind>> = {
  lint: 'diagnostic',
  format: 'diagnostic',
  typecheck: 'diagnostic',
  'authored-files': 'diagnostic',
  redesign: 'diagnostic',
  'verify-stendar': 'invariant',
  'lint-types': 'diagnostic',
  'fix-tests': 'test',
  'test-discovery': 'diagnostic',
};

export const verdicts = {
  caught: 'caught',
  missed: 'missed',
  notMeasured: 'not-measured',
} as const;

export type Verdict = (typeof verdicts)[keyof typeof verdicts];

export const failureSchema = Schema.Struct({
  file: Schema.optionalKey(Schema.String),
  key: Schema.String,
});

export type Failure = typeof failureSchema.Type;

export const failedSchema = Schema.Struct({
  status: Schema.Literal('failed'),
  reason: Schema.String,
  detail: Schema.optional(Schema.String),
});

export type Failed = typeof failedSchema.Type;

const measuredSchema = Schema.Struct({
  status: Schema.Literal('ok'),
  failures: Schema.Array(failureSchema),
  passed: Schema.optionalKey(Schema.Array(Schema.String)),
});

export type Measured = typeof measuredSchema.Type;

export const checkResultSchema = Schema.Union([measuredSchema, failedSchema]);

export type CheckResult = typeof checkResultSchema.Type;

export const treeSetupSchema = Schema.Union([
  failedSchema,
  Schema.Struct({
    status: Schema.Literal('ok'),
    build: Schema.optionalKey(Schema.String),
    owners: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);

export type TreeSetup = typeof treeSetupSchema.Type;

export const treeRecordSchema = Schema.Struct({
  recordFormat: Schema.optionalKey(Schema.Number),
  commit: Schema.optionalKey(Schema.String),
  files: Schema.optionalKey(Schema.Array(Schema.String)),
  setup: Schema.optionalKey(treeSetupSchema),
  checks: Schema.optionalKey(Schema.Record(Schema.String, checkResultSchema)),
});

export type TreeRecord = typeof treeRecordSchema.Type;

export const confirmationSchema = Schema.Struct({
  parent: Schema.Record(Schema.String, Schema.Array(Schema.String)),
  fix: Schema.Record(Schema.String, Schema.Array(Schema.String)),
});

export type Confirmation = typeof confirmationSchema.Type;

export type CheckVerdict =
  | { readonly verdict: 'caught'; readonly evidence: readonly string[] }
  | { readonly verdict: 'missed' }
  | {
      readonly verdict: 'not-measured';
      readonly reason: string;
      readonly unconfirmed?: readonly string[];
    };

export interface Bug {
  readonly pr: number;
  readonly class: string;
}

export interface BugJudgement extends Bug {
  readonly moneyPath: boolean;
  readonly builds: { readonly parent: string; readonly fix: string };
  readonly checks: Readonly<Record<string, CheckVerdict>>;
}

export interface ColumnJudgement extends BugJudgement {
  readonly columns: Readonly<Record<string, Verdict>>;
}

export type Columns = Readonly<Record<string, readonly string[]>>;

export interface Tally {
  readonly bugs: number;
  readonly caught: number;
  readonly missed: number;
  readonly notMeasured: number;
}

export interface ReplaySummary {
  readonly groups: Readonly<Record<string, Readonly<Record<string, Tally>>>>;
  readonly checks: Readonly<Record<string, Readonly<Record<Verdict, number>>>>;
}

const testFile = /(?:^|\/)(?:tests?|__tests__)\/|\.test\.[cm]?[jt]sx?$/;
const pathCharacter = /[\w./@-]/;

export function testKey({ file, name }: { readonly file: string; readonly name: string }): string {
  return `${file} > ${name}`;
}

function testKeyFile(key: string): string | undefined {
  return key.split(' > ')[0];
}

export function mentionsPath({
  text,
  path,
}: {
  readonly text: string;
  readonly path: string;
}): boolean {
  let start = text.indexOf(path);
  while (start !== -1) {
    const before = text[start - 1];
    const after = text[start + path.length];
    if (
      (before === undefined || !pathCharacter.test(before)) &&
      (after === undefined || after === ':' || !pathCharacter.test(after))
    )
      return true;
    start = text.indexOf(path, start + 1);
  }
  return false;
}

function relatesToFiles({
  failure,
  files,
}: {
  readonly failure: Failure;
  readonly files: ReadonlySet<string>;
}): boolean {
  if (failure.file) return files.has(failure.file);
  return [...files].some((path) => mentionsPath({ text: failure.key, path }));
}

function executedFiles(result: Measured): Set<string | undefined> {
  return new Set([
    ...result.failures.map((failure) => failure.file ?? testKeyFile(failure.key)),
    ...(result.passed ?? []).map(testKeyFile),
  ]);
}

function notMeasured(reason: string): CheckVerdict {
  return { verdict: verdicts.notMeasured, reason };
}

export function judgeCheck({
  parent,
  fix,
  files,
  kind,
}: {
  readonly parent: CheckResult | undefined;
  readonly fix: CheckResult | undefined;
  readonly files: ReadonlySet<string>;
  readonly kind: CheckKind | undefined;
}): CheckVerdict {
  if (!parent || !fix) return notMeasured('check-not-run');
  if (parent.status !== 'ok') return notMeasured(`parent-${parent.reason}`);
  if (fix.status !== 'ok') return notMeasured(`fix-${fix.reason}`);
  if (kind === 'test') {
    const atParent = executedFiles(parent);
    const atFix = executedFiles(fix);
    if (![...files].some((file) => atParent.has(file) && atFix.has(file)))
      return notMeasured('no-test-of-this-fix-ran');
  }
  const failingAtFix = new Set(fix.failures.map((failure) => failure.key));
  const passingAtFix = new Set(fix.passed ?? []);
  const evidence = parent.failures.filter((failure) => {
    if (failingAtFix.has(failure.key)) return false;
    if (kind === 'invariant') return passingAtFix.has(failure.key);
    if (kind === 'test')
      return failure.file !== undefined && files.has(failure.file) && passingAtFix.has(failure.key);
    return relatesToFiles({ failure, files });
  });
  return evidence.length
    ? { verdict: verdicts.caught, evidence: evidence.map((failure) => failure.key) }
    : { verdict: verdicts.missed };
}

export function judgeColumn(
  checkVerdicts: Readonly<Record<string, { readonly verdict: Verdict }>>,
): Verdict {
  const entries = Object.values(checkVerdicts);
  if (entries.some((entry) => entry.verdict === verdicts.caught)) return verdicts.caught;
  if (entries.length && entries.every((entry) => entry.verdict === verdicts.missed))
    return verdicts.missed;
  return verdicts.notMeasured;
}

export function isMoneyPath({
  files,
  moneyPathRoots,
}: {
  readonly files: readonly string[];
  readonly moneyPathRoots: readonly string[];
}): boolean {
  return files.some(
    (file) =>
      !testFile.test(file) &&
      moneyPathRoots.some((root) => file === root || file.startsWith(`${root}/`)),
  );
}

function checkResult({
  record,
  name,
}: {
  readonly record: TreeRecord | undefined;
  readonly name: string;
}): CheckResult | undefined {
  if (record?.setup?.status === 'failed') return { status: 'failed', reason: record.setup.reason };
  return record?.checks?.[name];
}

function judgedCheck(checks: Readonly<Record<string, CheckVerdict>>, name: string): CheckVerdict {
  const verdict = checks[name];
  if (verdict === undefined)
    throw new TypeError(
      `The judgement has no verdict for the ${name} check. Judge every check that the columns name with judgeBug before reading its verdict.`,
    );
  return verdict;
}

function buildOf(record: TreeRecord | undefined): string {
  return record?.setup?.status === 'ok' ? (record.setup.build ?? 'not-run') : 'not-run';
}

export function judgeBug({
  bug,
  parent,
  fix,
  files,
  columns,
  moneyPathRoots,
}: {
  readonly bug: Bug;
  readonly parent: TreeRecord | undefined;
  readonly fix: TreeRecord | undefined;
  readonly files: readonly string[];
  readonly columns: Columns;
  readonly moneyPathRoots: readonly string[];
}): ColumnJudgement {
  const fileSet = new Set(files);
  const checks: Record<string, CheckVerdict> = {};
  for (const name of new Set(Object.values(columns).flat())) {
    checks[name] = judgeCheck({
      parent: checkResult({ record: parent, name }),
      fix: checkResult({ record: fix, name }),
      files: fileSet,
      kind: checkKinds[name],
    });
  }
  const judgement: BugJudgement = {
    pr: bug.pr,
    class: bug.class,
    moneyPath: isMoneyPath({ files, moneyPathRoots }),
    builds: { parent: buildOf(parent), fix: buildOf(fix) },
    checks,
  };
  return { ...judgement, columns: judgeColumns({ judgement, columns }) };
}

export function judgeColumns({
  judgement,
  columns,
}: {
  readonly judgement: { readonly checks: Readonly<Record<string, CheckVerdict>> };
  readonly columns: Columns;
}): Record<string, Verdict> {
  return Object.fromEntries(
    Object.entries(columns).map(([column, names]) => [
      column,
      judgeColumn(
        Object.fromEntries(names.map((name) => [name, judgedCheck(judgement.checks, name)])),
      ),
    ]),
  );
}

export function applyConfirmation<
  J extends { readonly checks: Readonly<Record<string, CheckVerdict>> },
>({ judgement, confirmation }: { readonly judgement: J; readonly confirmation: Confirmation }): J {
  const holds = (key: string): boolean => {
    const atParent = confirmation.parent[key] ?? [];
    const atFix = confirmation.fix[key] ?? [];
    return (
      atParent.length > 0 &&
      atParent.every((status) => status === 'failed') &&
      atFix.length > 0 &&
      atFix.every((status) => status === 'passed')
    );
  };
  const checks = Object.fromEntries(
    Object.entries(judgement.checks).map(([name, verdict]): [string, CheckVerdict] => {
      if (checkKinds[name] !== 'test' || verdict.verdict !== verdicts.caught)
        return [name, verdict];
      const confirmed = verdict.evidence.filter(holds);
      return [
        name,
        confirmed.length
          ? { verdict: verdicts.caught, evidence: confirmed }
          : {
              verdict: verdicts.notMeasured,
              reason: 'catch-not-reproduced',
              unconfirmed: verdict.evidence,
            },
      ];
    }),
  );
  return { ...judgement, checks };
}

function tally(entries: readonly ColumnJudgement[], column: string): Tally {
  const caught = entries.filter((entry) => entry.columns[column] === verdicts.caught).length;
  const missed = entries.filter((entry) => entry.columns[column] === verdicts.missed).length;
  return { bugs: entries.length, caught, missed, notMeasured: entries.length - caught - missed };
}

export function summarize({
  judgements,
  columns,
}: {
  readonly judgements: readonly ColumnJudgement[];
  readonly columns: Columns;
}): ReplaySummary {
  const groups: Record<string, ColumnJudgement[]> = {
    overall: [...judgements],
    'money path': judgements.filter((entry) => entry.moneyPath),
  };
  for (const entry of judgements) (groups[`class: ${entry.class}`] ??= []).push(entry);
  const table: Record<string, Record<string, Tally>> = {};
  for (const [group, entries] of Object.entries(groups))
    table[group] = Object.fromEntries(
      Object.keys(columns).map((column) => [column, tally(entries, column)]),
    );
  const checks: Record<string, Record<Verdict, number>> = {};
  for (const name of new Set(Object.values(columns).flat())) {
    const counts = { [verdicts.caught]: 0, [verdicts.missed]: 0, [verdicts.notMeasured]: 0 };
    for (const entry of judgements) counts[judgedCheck(entry.checks, name).verdict] += 1;
    checks[name] = counts;
  }
  return { groups: table, checks };
}

function percent({ caught, missed }: Tally): string {
  return caught + missed ? `${String(Math.round((100 * caught) / (caught + missed)))}%` : 'n/a';
}

function tallyOf(values: Readonly<Record<string, Tally>>, column: string | undefined): Tally {
  const value = column === undefined ? undefined : values[column];
  if (value === undefined)
    throw new TypeError(
      `The summary has no tally for the ${String(column)} column. Summarize the judgements with the same columns before rendering them.`,
    );
  return value;
}

export function renderMarkdown({
  summary,
  judgements,
  columns,
  toolHead,
  skipped,
  missingTrees,
}: {
  readonly summary: ReplaySummary;
  readonly judgements: readonly ColumnJudgement[];
  readonly columns: Columns;
  readonly toolHead: string;
  readonly skipped: readonly string[];
  readonly missingTrees: number;
}): string {
  const columnNames = Object.keys(columns);
  const lines = [
    `Gate from \`${toolHead.slice(0, 10)}\`. A bug counts as caught when a check fails at the parent of its fix, for a reason that the fix removes. Not measured means a check could not run cleanly on one of the two trees, or ran nothing that bears on the fix, and nothing caught the bug.`,
    '',
  ];
  if (skipped.length) lines.push(`Checks not run in this replay: ${skipped.join(', ')}.`, '');
  if (missingTrees) lines.push(`Trees with no record: ${String(missingTrees)}.`, '');
  lines.push(
    `| Group | ${columnNames.map((column) => `${column}: caught / measured (rate) · not measured`).join(' | ')} |`,
    `| -- | ${columnNames.map(() => '--').join(' | ')} |`,
  );
  for (const [group, values] of Object.entries(summary.groups)) {
    const cells = columnNames.map((column) => {
      const value = tallyOf(values, column);
      return `${String(value.caught)} / ${String(value.caught + value.missed)} (${percent(value)}) · ${String(value.notMeasured)}`;
    });
    lines.push(
      `| ${group} (${String(tallyOf(values, columnNames[0]).bugs)}) | ${cells.join(' | ')} |`,
    );
  }
  lines.push('', '| Check | Caught | Missed | Not measured |', '| -- | -- | -- | -- |');
  for (const [name, counts] of Object.entries(summary.checks))
    lines.push(
      `| ${name} | ${String(counts[verdicts.caught])} | ${String(counts[verdicts.missed])} | ${String(counts[verdicts.notMeasured])} |`,
    );
  lines.push('', `| PR | Class | Money path | ${columnNames.join(' | ')} | Caught by |`);
  lines.push(`| -- | -- | -- | ${columnNames.map(() => '--').join(' | ')} | -- |`);
  for (const entry of judgements) {
    const caughtBy = Object.entries(entry.checks)
      .filter(([, value]) => value.verdict === verdicts.caught)
      .map(([name]) => name)
      .join(', ');
    lines.push(
      `| #${String(entry.pr)} | ${entry.class} | ${entry.moneyPath ? 'yes' : 'no'} | ${columnNames
        .map((column) => entry.columns[column])
        .join(' | ')} | ${caughtBy || '-'} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}
