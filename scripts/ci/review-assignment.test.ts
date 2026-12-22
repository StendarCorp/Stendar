import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isolatedChildEnvironment } from '../../tests/isolated-home.ts';
import { matching } from '../../tests/matchers.ts';
import type { ReviewRecord } from './review-assignment.ts';
import { planChange } from './review-plan.ts';

const script = fileURLToPath(new URL('./review-assignment.ts', import.meta.url));
const auditCases = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL('../../tests/fixtures/review-assignment/audit-cases.json', import.meta.url),
    ),
    'utf8',
  ),
) as {
  cases: Array<{
    change: number;
    reviewers: Role[];
    findings: string[];
    withoutDemonstration: string[];
    omitted: { copy: Role; finding: string; result: Side } | null;
  }>;
};

type Mutable<T> = T extends readonly (infer U)[]
  ? Mutable<U>[]
  : T extends object
    ? { -readonly [K in keyof T]: Mutable<T[K]> }
    : T;
type Input = Mutable<ReviewRecord>;
type Role = Input['reviewers'][number]['role'];
type Side = 'faultyResult' | 'correctedResult';
type Demonstration = Input['demonstrations'][number];
type Finding = Input['findings'][number];
type Result = Demonstration['faultyResult'];
type Comparison = Input['assignments'][number]['comparison'];
interface Problem {
  finding?: string;
  demonstration?: string;
  field: string;
  problem: string;
}
interface Report {
  status: string;
  round: number;
  pending: Array<{ demonstration?: string; field: string }>;
  problems: Problem[];
  repairs: unknown[];
  missingDemonstrations: number;
  omittedResults: number;
  rerunsAvoided: number;
}
interface Block {
  assignment: { session: string };
  evidence: { demonstrations: Array<Record<string, unknown>> } & Record<string, unknown>;
}

const at = <T>(list: readonly T[], index: number): T => {
  const item = list[index];
  if (item === undefined) throw new Error(`no item ${index}`);
  return item;
};

function observed(result: Result) {
  if (result.status !== 'observed') throw new Error('expected an observed result');
  return result;
}

function confirmedOf(finding: Finding | undefined) {
  if (finding?.disposition.kind !== 'confirmed') throw new Error('expected a confirmed finding');
  return finding.disposition;
}

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

function scratch(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

function checkout() {
  const repo = scratch('review-assignment-repo-');
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      {
        cwd: repo,
        encoding: 'utf8',
        env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
      },
    ).trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  };
  const commit = (message: string) => {
    git('add', '.');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  write('package.json', '{"name":"fixture","private":true}');
  write('pnpm-workspace.yaml', 'packages:\n  - notes\n');
  write('notes/package.json', '{"name":"notes","private":true}');
  write(
    'scripts/security/policy-root.json',
    JSON.stringify({ version: 1, protectedPaths: ['scripts/security/**'] }),
  );
  write(
    'scripts/ci/modules.json',
    JSON.stringify({
      modules: [
        {
          id: 'root',
          roots: ['package.json', 'pnpm-workspace.yaml', 'scripts/ci', 'scripts/security'],
        },
        { id: 'limits', roots: ['src'] },
        { id: 'notes', roots: ['notes'] },
        { id: 'orders', roots: ['orders'], moneyPath: true },
      ],
    }),
  );
  write('scripts/ci/review-plan.ts', 'export {};\n');
  write('src/limit.ts', 'export const limit = (n: number) => n;\n');
  const base = commit('base');
  git('checkout', '-qb', 'change');
  write('src/limit.ts', 'export const limit = (n: number) => n + 1;\n');
  const faulty = commit('feat: change the limit');
  write('src/limit.ts', 'export const limit = (n: number) => Math.min(n, 10);\n');
  write('src/limit.test.ts', 'import { limit } from "./limit.ts";\nvoid limit;\n');
  const head = commit('fix: check the limit');
  git('checkout', '-q', 'main');
  write('notes/unrelated.txt', 'unrelated\n');
  const mainTip = commit('unrelated');
  git('checkout', '-q', 'change');
  git('merge', '-q', '--no-edit', 'main');
  const refreshed = git('rev-parse', 'HEAD');
  git('checkout', '-q', '--detach', mainTip);
  git('merge', '-q', '--squash', 'change');
  const candidate = commit('fix: check the limit (squashed)');
  git('checkout', '-q', 'change');
  return { repo, base, faulty, head, mainTip, refreshed, candidate, git, write, commit };
}

type Checkout = ReturnType<typeof checkout>;

function run(repo: string, args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...isolatedChildEnvironment(), PATH: process.env.PATH },
  });
  const report = result.stdout ? (JSON.parse(result.stdout) as Report) : null;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, report };
}

const judgment = {
  why: 'one assertion checks every limit',
  checkedBy: 'implementer',
  how: 'read the assertion against each finding',
};

function demonstration(c: Checkout, id: string, findings: string[]): Demonstration {
  const assertion = { file: 'src/limit.test.ts', test: `limit ${id} holds` };
  return {
    id,
    faulty: { kind: 'revision', commit: c.faulty },
    input: 'a request over the limit',
    command: 'pnpm vitest run src/limit.test.ts',
    assertion,
    expected: findings.map((finding) => ({ finding, failure: `limit ${finding} was skipped` })),
    ...(findings.length > 1 ? { judgment: { ...judgment } } : {}),
    faultyResult: {
      status: 'observed',
      outcome: 'assertion-failed',
      assertion,
      message: `AssertionError: ${findings.map((finding) => `limit ${finding} was skipped`).join('; ')}`,
      run: { kind: 'actions', run: 501, attempt: 1, commit: c.faulty },
      confirmedBy: 'implementer',
    },
    correctedResult: {
      status: 'observed',
      outcome: 'passed',
      assertion,
      message: '',
      run: { kind: 'actions', run: 502, attempt: 1, commit: c.head },
      confirmedBy: 'implementer',
    },
  };
}

function confirmed(id: string, demonstrations: string[]): Finding {
  return {
    id,
    summary: `finding ${id}`,
    disposition: {
      kind: 'confirmed',
      cause: 'the check was skipped',
      similarLocations: ['every caller of the limit check'],
      demonstrations,
      judgment: null,
    },
  };
}

function plan(c: Checkout, comparison: Comparison): Input['plan'] {
  const planned = planChange({ repo: c.repo, base: comparison.base, head: comparison.head });
  return JSON.parse(JSON.stringify(planned)) as Input['plan'];
}

function fixProof(
  comparison: Comparison,
  head: string,
): NonNullable<Input['verification']['fixProof']> {
  return {
    base: comparison.base,
    head: comparison.head,
    fixCommits: [head],
    exemptions: [],
    verdict: 'proven',
    assertion: {
      file: 'src/limit.test.ts',
      test: 'limit D1 holds',
      base: ['assertion-failed', 'assertion-failed'],
      head: 'passed',
    },
  };
}

function record(c: Checkout, options: { reviewers?: Role[]; findings?: string[] } = {}): Input {
  const reviewers = options.reviewers ?? ['primary'];
  const findings = options.findings ?? ['A'];
  const current = { base: c.base, head: c.head, mergeBase: c.base };
  return {
    version: 1,
    repository: 'StendarCorp/Stendar',
    pullRequest: 300,
    scope: 'check the limit on every request',
    assignments: [
      {
        kind: 'full',
        comparison: { base: c.base, head: c.faulty, mergeBase: c.base },
        refreshOf: null,
        decision: null,
      },
      { kind: 'follow-up', comparison: current, refreshOf: null, decision: null },
    ],
    plan: plan(c, current),
    escalation: reviewers.includes('second') ? { reason: 'moves an order limit' } : null,
    reviewers: reviewers.map((role) => ({ role, session: `session-${role}` })),
    verification: {
      comparison: { base: c.base, head: c.head },
      run: { kind: 'actions', run: 500, attempt: 1, commit: c.head },
      fixProof: fixProof(current, c.head),
    },
    queue: null,
    findings: findings.map((id, index) => confirmed(id, [`D${index + 1}`])),
    demonstrations: findings.map((id, index) => demonstration(c, `D${index + 1}`, [id])),
  };
}

function decided(c: Checkout, change: Record<string, unknown> = {}) {
  return {
    pullRequest: 300,
    base: c.base,
    head: c.head,
    prRun: 502,
    round: 2,
    verdict: 'primary-ready',
    ...change,
  };
}

function refresh(c: Checkout, value: Input) {
  const comparison = { base: c.mainTip, head: c.refreshed, mergeBase: c.mainTip };
  const entry: Input['assignments'][number] = {
    kind: 'refresh-only',
    comparison,
    refreshOf: c.head,
    decision: { run: 505, recorded: decided(c) },
  };
  value.assignments.push(entry);
  value.plan = plan(c, comparison);
  value.verification.comparison = { base: c.mainTip, head: c.refreshed };
  value.verification.run = { kind: 'actions', run: 503, attempt: 1, commit: c.refreshed };
  value.verification.fixProof = fixProof(comparison, c.head);
  return entry;
}

function save(value: Input) {
  const path = join(scratch('review-assignment-input-'), 'record.json');
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function prepare(c: Checkout, value: Input) {
  const output = scratch('review-assignment-output-');
  return { ...run(c.repo, ['prepare', save(value), output]), output };
}

function check(c: Checkout, value: Input, copies: Partial<Record<Role, string>>) {
  const directory = scratch('review-assignment-copies-');
  const args = Object.entries(copies).map(([role, text]) => {
    const path = join(directory, `${role}.md`);
    writeFileSync(path, text);
    return `${role}=${path}`;
  });
  return run(c.repo, ['check', save(value), ...args]);
}

function prepared(c: Checkout, value: Input) {
  const result = prepare(c, value);
  expect(result.report?.problems).toEqual([]);
  expect(result.status).toBe(0);
  return Object.fromEntries(
    value.reviewers.map((reviewer) => [
      reviewer.role,
      readFileSync(join(result.output, `${reviewer.role}.md`), 'utf8'),
    ]),
  ) as Record<Role, string>;
}

function blockOf(copy: string) {
  const lines = copy.split('\n');
  const start = lines.indexOf('```stendar-review-assignment');
  const end = lines.indexOf('```', start + 1);
  return { lines, start, end, body: JSON.parse(lines.slice(start + 1, end).join('\n')) as Block };
}

function editBlock(copy: string, edit: (body: Block) => void) {
  const { lines, start, end, body } = blockOf(copy);
  edit(body);
  return [...lines.slice(0, start + 1), JSON.stringify(body, null, 2), ...lines.slice(end)].join(
    '\n',
  );
}

function omitResult(copy: string, demonstrationId: string, side: Side) {
  return editBlock(copy, (body) => {
    const target = body.evidence.demonstrations.find((item) => item['id'] === demonstrationId);
    if (!target) throw new Error(`no ${demonstrationId} in the copy`);
    Reflect.deleteProperty(target, side);
  });
}

const problemsOf = (result: ReturnType<typeof run>) => result.report?.problems ?? [];

const uncovered = (finding: string): Problem => ({
  finding,
  field: 'disposition.demonstrations',
  problem:
    'missing demonstration: add a failing example on the faulty revision and a corrected pass',
});

describe('proof for each correction', { timeout: 60_000 }, () => {
  it('leaves a second finding uncovered when one portable proof covers the first', () => {
    const c = checkout();
    const value = record(c, { findings: ['A', 'B'] });
    confirmedOf(at(value.findings, 1)).demonstrations = [];
    value.demonstrations = [at(value.demonstrations, 0)];
    expect(value.verification.fixProof?.assertion?.test).toBe('limit D1 holds');
    const result = prepare(c, value);
    expect(result.status).toBe(1);
    expect(result.report?.status).toBe('needs-repair');
    expect(problemsOf(result)).toEqual([uncovered('B')]);
    expect(readdirSync(result.output)).toEqual([]);
  });

  const refusals: Array<[string, (value: Demonstration, c: Checkout) => void, string]> = [
    [
      'missing assertion',
      (proof) => {
        proof.assertion = null;
      },
      'missing assertion: name the test file and test',
    ],
    [
      'unrelated assertion',
      (proof) => {
        observed(proof.faultyResult).assertion = {
          file: 'tests/limit.test.ts',
          test: 'another test',
        };
      },
      'unrelated assertion: the reported assertion is not the named one',
    ],
    [
      'setup error',
      (proof) => {
        observed(proof.faultyResult).outcome = 'error';
      },
      'outcome error: a setup error, skip or timeout proves nothing',
    ],
    [
      'stale comparison',
      (proof, c) => {
        observed(proof.correctedResult).run.commit = c.faulty;
      },
      'stale comparison: the corrected result was not run at the current head',
    ],
    [
      'unconfirmed result',
      (proof) => {
        observed(proof.correctedResult).confirmedBy = null;
      },
      'unconfirmed: name the operator who ran the command or read the run',
    ],
    [
      'failure that does not show the finding',
      (proof) => {
        observed(proof.faultyResult).message = 'AssertionError: some other value';
      },
      'the actual failure does not show the expected failure for this finding',
    ],
  ];

  it.each(refusals)('refuses a %s', (_, spoil, problem) => {
    const c = checkout();
    const value = record(c);
    spoil(at(value.demonstrations, 0), c);
    const result = prepare(c, value);
    expect(result.status).toBe(1);
    expect(problemsOf(result).map((item) => item.problem)).toContain(problem);
    expect(
      problemsOf(result).every((item) => item.demonstration === 'D1' || item.finding === 'A'),
    ).toBe(true);
  });

  it('refuses an exemption alone as proof of a confirmed finding', () => {
    const c = checkout();
    const value = record(c);
    confirmedOf(at(value.findings, 0)).demonstrations = [];
    value.demonstrations = [];
    value.verification.fixProof = {
      base: c.base,
      head: c.head,
      fixCommits: [c.head],
      exemptions: ['documentation only'],
      verdict: 'exempt',
      assertion: null,
    };
    const result = prepare(c, value);
    expect(result.status).toBe(1);
    expect(problemsOf(result)).toEqual([
      {
        finding: 'A',
        field: 'disposition.demonstrations',
        problem:
          'an exemption alone does not demonstrate a correction: add a failing example on the faulty revision and a corrected pass',
      },
    ]);
  });

  it('accepts one verified demonstration shared by two findings only when it shows each failure', () => {
    const c = checkout();
    const value = record(c, { findings: ['A', 'B'] });
    confirmedOf(at(value.findings, 1)).demonstrations = ['D1'];
    const shared = demonstration(c, 'D1', ['A', 'B']);
    value.demonstrations = [shared];
    const covered = prepare(c, value);
    expect(covered.report?.status).toBe('complete');
    expect(covered.status).toBe(0);

    at(shared.expected, 1).failure = 'limit A was skipped';
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        demonstration: 'D1',
        field: 'expected',
        problem:
          'one observation supports several findings: give each finding its own expected failure',
      },
    ]);

    at(shared.expected, 1).failure = 'limit B was skipped';
    observed(shared.faultyResult).message = 'AssertionError: limit A was skipped';
    const partial = prepare(c, value);
    expect(partial.status).toBe(1);
    expect(problemsOf(partial)).toEqual([
      {
        finding: 'B',
        demonstration: 'D1',
        field: 'expected[1]',
        problem: 'the actual failure does not show the expected failure for this finding',
      },
    ]);
  });

  it('never counts consistent commits as a run test', () => {
    const c = checkout();
    const value = record(c);
    const proof = at(value.demonstrations, 0);
    proof.faultyResult = { status: 'pending', reason: 'waiting for the faulty run' };
    proof.correctedResult = { status: 'pending', reason: 'waiting for the corrected run' };
    const result = prepare(c, value);
    expect(result.status).toBe(0);
    expect(result.report?.status).toBe('pending');
    expect(result.report?.pending).toEqual([
      { demonstration: 'D1', field: 'faultyResult' },
      { demonstration: 'D1', field: 'correctedResult' },
    ]);
  });

  it('refuses commits that sit outside the change or a wrong merge base', () => {
    const c = checkout();
    const value = record(c);
    const proof = at(value.demonstrations, 0);
    proof.faulty = { kind: 'reversal', of: c.base };
    observed(proof.faultyResult).run.commit = c.head;
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        demonstration: 'D1',
        field: 'faulty',
        problem: 'the reversed commit is not part of this change',
      },
    ]);

    proof.faulty = { kind: 'reversal', of: c.head };
    expect(prepare(c, value).report?.status).toBe('complete');

    at(value.assignments, 0).comparison.mergeBase = c.faulty;
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'assignments[0].comparison.mergeBase',
        problem: 'is not the merge base of base and head',
      },
    ]);
  });
});

describe('the seven audited handoffs', { timeout: 60_000 }, () => {
  it.each(auditCases.cases)('reconstructs change $change', (audit) => {
    const c = checkout();
    const value = record(c, { reviewers: audit.reviewers, findings: audit.findings });
    const demonstrationOf = (finding: string) => `D${audit.findings.indexOf(finding) + 1}`;
    const findingOf = (id: string) => value.findings.find((item) => item.id === id);
    for (const finding of audit.withoutDemonstration) {
      confirmedOf(findingOf(finding)).demonstrations = [];
      value.demonstrations = value.demonstrations.filter(
        (item) => item.id !== demonstrationOf(finding),
      );
    }
    if (audit.withoutDemonstration.length) {
      const missing = prepare(c, value);
      expect(missing.status).toBe(1);
      expect(problemsOf(missing)).toEqual(audit.withoutDemonstration.map(uncovered));
      expect(missing.report?.missingDemonstrations).toBe(audit.withoutDemonstration.length);
      for (const finding of audit.withoutDemonstration) {
        confirmedOf(findingOf(finding)).demonstrations = [demonstrationOf(finding)];
        value.demonstrations.push(demonstration(c, demonstrationOf(finding), [finding]));
      }
    }
    const copies = prepared(c, value);
    expect(check(c, value, copies).report?.status).toBe('complete');
    if (!audit.omitted) return;

    const { copy, finding, result } = audit.omitted;
    const delivered = {
      ...copies,
      [copy]: omitResult(copies[copy], demonstrationOf(finding), result),
    };
    const checked = check(c, value, delivered);
    expect(checked.status).toBe(1);
    expect(checked.report?.repairs).toEqual([
      {
        copy,
        finding,
        demonstration: demonstrationOf(finding),
        field: `evidence.demonstrations.${result}`,
        problem: 'missing',
        action:
          'restore the recorded results from Actions run 501 attempt 1 and Actions run 502 attempt 1; do not rerun',
      },
    ]);
    expect(checked.report?.omittedResults).toBe(1);
    expect(checked.report?.rerunsAvoided).toBe(1);
    expect(check(c, value, copies).report?.status).toBe('complete');
  });
});

describe('delivery to each reviewer', { timeout: 60_000 }, () => {
  it('gives two reviewers the same evidence with their own assignment', () => {
    const c = checkout();
    const value = record(c, { reviewers: ['primary', 'second'] });
    const copies = prepared(c, value);
    expect(blockOf(copies.primary).body.evidence).toEqual(blockOf(copies.second).body.evidence);
    expect(blockOf(copies.primary).body.assignment.session).toBe('session-primary');
    expect(blockOf(copies.second).body.assignment.session).toBe('session-second');

    const swapped = check(c, value, { primary: copies.primary, second: copies.primary });
    expect(swapped.report?.repairs).toEqual([
      matching.objectContaining({ copy: 'second', field: 'text', problem: 'missing' }),
      matching.objectContaining({ copy: 'second', field: 'text', problem: 'unexpected' }),
      matching.objectContaining({ copy: 'second', field: 'assignment', problem: 'differs' }),
    ]);
  });

  it('keeps other current-round reports out of every copy', () => {
    const c = checkout();
    const value = record(c, { reviewers: ['primary', 'second'] });
    const copies = prepared(c, value);
    const withProse = check(c, value, {
      ...copies,
      second: `${copies.second}\nPrimary reviewer report: ready, no findings.\n`,
    });
    expect(withProse.report?.repairs).toEqual([
      matching.objectContaining({ copy: 'second', field: 'text', problem: 'unexpected' }),
    ]);
    const withField = check(c, value, {
      ...copies,
      primary: editBlock(copies.primary, (body) => {
        body.evidence['reports'] = [{ role: 'second', verdict: 'ready' }];
      }),
    });
    expect(withField.report?.repairs).toEqual([
      matching.objectContaining({ copy: 'primary', field: 'evidence', problem: 'unexpected' }),
    ]);
    expect(withField.stdout).not.toContain('verdict');
    const withBlock = check(c, value, {
      ...copies,
      second: `${copies.second}\n~~~\nPrimary reviewer report: ready.\n~~~\n`,
    });
    expect(withBlock.report?.repairs).toEqual([
      matching.objectContaining({ copy: 'second', field: 'text', problem: 'unexpected' }),
    ]);
  });

  it('never reports a delivery complete while a copy or a result is missing', () => {
    const c = checkout();
    const value = record(c, { reviewers: ['primary', 'second'] });
    const copies = prepared(c, value);
    expect(check(c, value, { primary: copies.primary }).report).toMatchObject({
      status: 'needs-repair',
      repairs: [matching.objectContaining({ copy: 'second', problem: 'no-copy' })],
    });

    const proof = at(value.demonstrations, 0);
    const corrected = proof.correctedResult;
    proof.correctedResult = { status: 'pending', reason: 'waiting for CI' };
    const pendingCopies = prepared(c, value);
    const pending = check(c, value, pendingCopies);
    expect(pending.status).toBe(0);
    expect(pending.report?.status).toBe('pending');

    proof.correctedResult = corrected;
    const stale = check(c, value, pendingCopies);
    expect(stale.report?.status).toBe('needs-repair');
    expect(stale.report?.repairs).toEqual(
      (['primary', 'second'] as const).flatMap((copy) => [
        matching.objectContaining({ copy, field: 'text', problem: 'missing' }),
        matching.objectContaining({ copy, field: 'text', problem: 'unexpected' }),
        matching.objectContaining({
          copy,
          field: 'evidence.findings',
          finding: 'A',
          problem: 'differs',
        }),
        {
          copy,
          finding: 'A',
          demonstration: 'D1',
          field: 'evidence.demonstrations.correctedResult',
          problem: 'differs',
          action:
            'update this copy in place with the recorded results from Actions run 501 attempt 1 and Actions run 502 attempt 1; do not rerun',
        },
      ]),
    );
  });

  it('carries results through a refresh-only round and refuses them after a new correction', () => {
    const c = checkout();
    const value = record(c);
    const entry = refresh(c, value);
    const carried = prepare(c, value);
    expect(carried.report).toMatchObject({ status: 'complete', round: 2 });
    expect(readFileSync(join(carried.output, 'pr-summary.md'), 'utf8')).toContain(
      'refresh-only after round 2',
    );

    entry.kind = 'follow-up';
    entry.refreshOf = null;
    entry.decision = null;
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        demonstration: 'D1',
        field: 'correctedResult',
        problem: 'stale comparison: the corrected result was not run at the current head',
      },
    ]);
  });

  it('refuses a fourth counted round', () => {
    const c = checkout();
    const value = record(c);
    const current = at(value.assignments, 1);
    value.assignments.push(current, current);
    expect(problemsOf(prepare(c, value))).toContainEqual({
      field: 'assignments',
      problem: 'more than three counted rounds: escalate instead of assigning another',
    });
  });
});

describe('public output', { timeout: 60_000 }, () => {
  it('keeps record text out of the report and the PR summary', () => {
    const c = checkout();
    const value = record(c, { reviewers: ['primary', 'second'], findings: ['A', 'B'] });
    const secret = 'PRIVATE-REVIEW-TEXT';
    value.scope = `${secret} scope`;
    for (const reviewer of value.reviewers) reviewer.session = `${secret} ${reviewer.role}`;
    for (const finding of value.findings) {
      finding.summary = `${secret} summary`;
      confirmedOf(finding).cause = `${secret} cause`;
    }
    for (const proof of value.demonstrations) proof.input = `${secret} input`;
    const result = prepare(c, value);
    expect(result.report?.status).toBe('complete');
    const summary = readFileSync(join(result.output, 'pr-summary.md'), 'utf8');
    for (const text of [result.stdout, result.stderr, summary]) expect(text).not.toContain(secret);
    expect(summary).toBe(
      `Review assignment: base ${c.base}, head ${c.head}, depth 2, round 2, 2 reviewer slots.\n` +
        'Verification: https://github.com/StendarCorp/Stendar/actions/runs/500/attempts/1\n',
    );

    confirmedOf(at(value.findings, 1)).demonstrations = [];
    value.demonstrations.pop();
    const refused = check(c, value, { primary: 'tampered', second: 'tampered' });
    expect(refused.report?.status).toBe('needs-repair');
    for (const text of [refused.stdout, refused.stderr]) expect(text).not.toContain(secret);
  });

  it('refuses local-only and private-workspace references as evidence', () => {
    const c = checkout();
    const value = record(c);
    at(value.demonstrations, 0).input = 'the log at /home/operator/run.log';
    at(value.reviewers, 0).session = 'https://workspace.example/private/session-7';
    const result = prepare(c, value);
    const leak =
      'local-only or private-workspace reference: cite a reachable commit or shared CI run';
    expect(problemsOf(result)).toEqual([
      { field: 'reviewers[0].session', problem: leak },
      { field: 'demonstrations[0].input', problem: leak },
    ]);
    for (const text of [result.stdout, result.stderr]) {
      expect(text).not.toContain('/home/operator');
      expect(text).not.toContain('workspace.example');
    }
  });

  it('runs only from a clean checkout', () => {
    const c = checkout();
    writeFileSync(join(c.repo, 'limit.txt'), 'edited\n');
    const result = prepare(c, record(c));
    expect(result.status).toBe(1);
    expect(result.stderr).toBe('Run this from a clean checkout of protected main\n');
  });
});

describe('round 1 corrections', { timeout: 60_000 }, () => {
  it('requires current verification in a refresh-only round while results carry', () => {
    const c = checkout();
    const value = record(c);
    refresh(c, value);
    value.verification.run = { kind: 'actions', run: 500, attempt: 1, commit: c.head };
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'verification.run',
        problem: 'stale comparison: the verification run is not at the current head',
      },
    ]);
  });

  it('refuses a refresh-only round that adds more than a clean merge of main', () => {
    const c = checkout();
    const value = record(c);
    c.write('src/limit.ts', 'export const limit = (n: number) => Math.min(n, 9);\n');
    const edited = c.commit('chore: change the limit again');
    const entry = refresh(c, value);
    entry.comparison.head = edited;
    value.plan = plan(c, entry.comparison);
    value.verification.comparison.head = edited;
    value.verification.run.commit = edited;
    value.verification.fixProof = fixProof(entry.comparison, c.head);
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'assignments[2].refreshOf',
        problem:
          'the refreshed head adds more than clean merges of the current main: assign a counted round',
      },
    ]);
  });

  it('says a refresh-only review counts as the next round if it finds anything', () => {
    const c = checkout();
    const value = record(c);
    refresh(c, value);
    const copy = prepared(c, value).primary;
    expect(blockOf(copy).body.evidence).toMatchObject({ round: 2, roundIfFindings: 3 });
    expect(copy).toContain('If any reviewer reports a finding, this review counts as round 3.');
  });

  it('binds queue evidence to its candidate and the candidate base', () => {
    const c = checkout();
    const value = record(c);
    const queueRun = { kind: 'actions' as const, run: 504, attempt: 1, commit: c.candidate };
    value.queue = { candidate: c.candidate, queueBase: c.mainTip, run: queueRun };
    expect(prepare(c, value).report?.status).toBe('complete');

    value.queue.run = { ...queueRun, commit: c.head };
    expect(problemsOf(prepare(c, value))).toEqual([
      { field: 'queue.run', problem: 'the queue run is not at the queue candidate' },
    ]);

    value.queue = { candidate: c.candidate, queueBase: c.base, run: queueRun };
    expect(problemsOf(prepare(c, value))).toEqual([
      { field: 'queue.queueBase', problem: 'is not the parent of the queue candidate' },
    ]);
  });

  it("binds the plan to the protected planner's plan for the comparison", () => {
    const c = checkout();
    const value = record(c);
    value.plan.checks = value.plan.checks.filter((check) => check !== 'secret-scan');
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'plan',
        problem: "differs from the protected planner's plan for the current comparison",
      },
    ]);
  });

  it('keeps a required fix proof pending until it is recorded and checks it against Git', () => {
    const c = checkout();
    const value = record(c);
    value.verification.fixProof = null;
    const pending = prepare(c, value);
    expect(pending.status).toBe(0);
    expect(pending.report?.status).toBe('pending');
    expect(pending.report?.pending).toEqual([{ field: 'verification.fixProof' }]);

    const current = at(value.assignments, 1).comparison;
    value.verification.fixProof = { ...fixProof(current, c.head), fixCommits: [c.faulty] };
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'verification.fixProof',
        problem: 'does not satisfy the fix-proof obligation for the current comparison',
      },
    ]);
  });

  it('refuses two reviewers that name the same session', () => {
    const c = checkout();
    const value = record(c, { reviewers: ['primary', 'second'] });
    at(value.reviewers, 0).session = 'Review session 7';
    at(value.reviewers, 1).session = '  review   SESSION 7 ';
    expect(problemsOf(prepare(c, value))).toEqual([
      { field: 'reviewers[1].session', problem: 'each reviewer needs a session of its own' },
    ]);
  });

  it('finds a repeated or unnamed entry in a delivered copy', () => {
    const c = checkout();
    const value = record(c);
    const copies = prepared(c, value);
    const repeated = editBlock(copies.primary, (body) => {
      body.evidence.demonstrations.push({ ...at(body.evidence.demonstrations, 0) });
    });
    expect(check(c, value, { primary: repeated }).report?.repairs).toEqual([
      {
        copy: 'primary',
        demonstration: 'D1',
        field: 'evidence.demonstrations',
        problem: 'unexpected',
        action: 'remove the repeated entry',
      },
    ]);

    const unnamed = editBlock(copies.primary, (body) => {
      Reflect.deleteProperty(at(body.evidence.demonstrations, 0), 'id');
    });
    expect(check(c, value, { primary: unnamed }).report?.repairs).toEqual([
      {
        copy: 'primary',
        field: 'evidence.demonstrations',
        problem: 'unreadable',
        action: 'restore the list from the record: every entry needs its id',
      },
    ]);
  });

  it('needs a recorded judgment when one observation supports several findings', () => {
    const c = checkout();
    const value = record(c, { findings: ['A', 'B'] });
    confirmedOf(at(value.findings, 1)).demonstrations = ['D1'];
    const shared = demonstration(c, 'D1', ['A', 'B']);
    Reflect.deleteProperty(shared, 'judgment');
    value.demonstrations = [shared];
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        demonstration: 'D1',
        field: 'judgment',
        problem:
          'one observation supports several findings: record why it proves each, who checked it and how',
      },
    ]);
  });

  it('keeps malformed identifiers and delivered field names out of the output', () => {
    const c = checkout();
    const secret = 'PRIVATE-REVIEW-TEXT';
    const value = record(c);
    at(value.findings, 0).id = secret;
    const refused = prepare(c, value);
    for (const output of [refused.stdout, refused.stderr]) expect(output).not.toContain(secret);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toBe(
      'Name every finding like A or B2 and every demonstration like D1, wherever the record refers to one\n',
    );
    expect(refused.stdout).toBe('');

    const valid = record(c);
    const copies = prepared(c, valid);
    const extra = editBlock(copies.primary, (body) => {
      body.evidence[secret] = 'x';
    });
    const checked = check(c, valid, { primary: extra });
    expect(checked.report?.status).toBe('needs-repair');
    for (const output of [checked.stdout, checked.stderr]) expect(output).not.toContain(secret);
  });
});

describe('round 2 corrections', { timeout: 60_000 }, () => {
  it('keeps unvalidated run text out of the repairs for a delivered copy', () => {
    const c = checkout();
    const secret = 'PRIVATE-REVIEW-TEXT';
    const value = record(c);
    const copies = prepared(c, value);
    const proof = at(value.demonstrations, 0);
    proof.faultyResult = {
      ...observed(proof.faultyResult),
      run: { kind: 'operator', commit: secret, operator: 'implementer' },
    };
    const checked = check(c, value, { primary: omitResult(copies.primary, 'D1', 'faultyResult') });
    expect(checked.report?.status).toBe('needs-repair');
    for (const output of [checked.stdout, checked.stderr]) expect(output).not.toContain(secret);
  });

  it('compares all of the delivered Markdown and the evidence fence', () => {
    const c = checkout();
    const value = record(c);
    const copy = prepared(c, value).primary;
    expect(check(c, value, { primary: copy }).report?.status).toBe('complete');
    const altered = [
      `${copy}\n| note |\n| --- |\n| an added table |\n`,
      copy.replace('```stendar-review-assignment', '```json'),
      copy.replace(
        'Every reviewer this round',
        'Check standards, spec and correctness together.\n\nEvery reviewer this round',
      ),
      `${copy}\n> Check standards, spec and correctness together.\n`,
    ];
    expect(altered.map((text) => check(c, value, { primary: text }).report?.status)).toEqual(
      altered.map(() => 'needs-repair'),
    );
  });

  it('binds each faulty result to the commit its corrected result ran on', () => {
    const c = checkout();
    const value = record(c);
    refresh(c, value);
    const proof = at(value.demonstrations, 0);
    proof.faulty = { kind: 'reversal', of: c.head };
    observed(proof.faultyResult).run.commit = c.refreshed;
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        demonstration: 'D1',
        field: 'faultyResult',
        problem: 'stale comparison: the reversal was not run on the commit of the corrected result',
      },
    ]);

    proof.faulty = { kind: 'revision', commit: c.mainTip };
    observed(proof.faultyResult).run.commit = c.mainTip;
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        demonstration: 'D1',
        field: 'faulty',
        problem: 'is not in the history of the commit the corrected result ran on',
      },
    ]);
  });

  it('treats demonstrations of one observation as shared across their findings', () => {
    const c = checkout();
    const value = record(c, { findings: ['A', 'B'] });
    const first = at(value.demonstrations, 0);
    const second: Demonstration = {
      ...structuredClone(first),
      id: 'D2',
      expected: [{ finding: 'B', failure: 'limit A was skipped' }],
    };
    value.demonstrations = [first, second];
    const sameObservation =
      'one observation supports several findings: record why it proves each, who checked it and how';
    expect(problemsOf(prepare(c, value))).toContainEqual({
      demonstration: 'D2',
      field: 'judgment',
      problem: sameObservation,
    });

    first.judgment = { ...judgment };
    second.judgment = { ...judgment };
    at(second.expected, 0).failure = 'limit B was skipped';
    observed(second.faultyResult).message = 'AssertionError: limit B was skipped';
    expect(prepare(c, value).report?.status).toBe('complete');
  });

  it('pins the verifier to the base and head of the current comparison', () => {
    const c = checkout();
    const value = record(c);
    value.verification.comparison.base = c.faulty;
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'verification.comparison',
        problem:
          'stale comparison: the verifier ran on another base or head than the current comparison',
      },
    ]);
  });

  it('carries a review only from the latest ready decision for the head it refreshes', () => {
    const c = checkout();
    const value = record(c);
    const entry = refresh(c, value);
    const refused = (change: () => void) => {
      entry.refreshOf = c.head;
      entry.decision = { run: 505, recorded: decided(c) };
      change();
      return problemsOf(prepare(c, value));
    };
    const at = (problem: string) => [{ field: 'assignments[2].decision.recorded', problem }];
    expect(
      refused(() => {
        entry.decision = { run: 505, recorded: decided(c, { verdict: 'hold' }) };
      }),
    ).toEqual(
      at('the latest review decision is not ready for 1 reviewer slot: assign a counted round'),
    );
    expect(
      refused(() => {
        entry.decision = { run: 505, recorded: decided(c, { head: c.faulty }) };
      }),
    ).toEqual(at('the latest review decision covers another comparison: assign a counted round'));
    expect(
      refused(() => {
        entry.decision = { run: 505, recorded: decided(c, { round: 1 }) };
      }),
    ).toEqual(at('the latest review decision is for another round'));
    expect(
      refused(() => {
        entry.decision = null;
      }),
    ).toEqual([
      {
        field: 'assignments[2].decision',
        problem: 'record the latest review decision this refresh carries',
      },
    ]);
    expect(
      refused(() => {
        entry.refreshOf = c.faulty;
      }),
    ).toContainEqual({
      field: 'assignments[2].refreshOf',
      problem: 'name the head of the latest review, which this refresh carries',
    });
  });

  it('requires the protected candidate comparison to carry the reviewed change', () => {
    const c = checkout();
    const value = record(c);
    c.git('checkout', '-q', '--detach', c.mainTip);
    c.write('src/limit.ts', 'export const limit = (n: number) => Math.min(n, 99);\n');
    c.write('src/limit.test.ts', 'import { limit } from "./limit.ts";\nvoid limit;\n');
    const other = c.commit('fix: check the limit differently');
    c.git('checkout', '-q', 'change');
    value.queue = {
      candidate: other,
      queueBase: c.mainTip,
      run: { kind: 'actions', run: 504, attempt: 1, commit: other },
    };
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'queue.candidate',
        problem:
          'the protected candidate comparison does not carry the reviewed change to this candidate',
      },
    ]);
  });
});

describe('round 3 corrections', { timeout: 60_000 }, () => {
  it('accepts the evidence block only in the form the prepare command writes', () => {
    const c = checkout();
    const value = record(c, { findings: ['A', 'B'] });
    const copy = prepared(c, value).primary;
    const { lines, start, end, body } = blockOf(copy);
    const withBlock = (json: string) =>
      [...lines.slice(0, start + 1), json, ...lines.slice(end)].join('\n');
    const canonical = JSON.stringify(body, null, 2);
    const reordered = structuredClone(body);
    reordered.evidence.demonstrations.reverse();
    const ambiguous = canonical.replace(
      '"status": "observed"',
      '"status": "pending",\n"status": "observed"',
    );
    const refusal = {
      copy: 'primary',
      field: 'evidence',
      problem: 'differs',
      action:
        'deliver the evidence block exactly as prepared: it is not in the form the prepare command writes',
    };
    for (const text of [withBlock(ambiguous), withBlock(JSON.stringify(body))]) {
      const checked = check(c, value, { primary: text });
      expect(checked.status).toBe(1);
      expect(checked.report).toMatchObject({ status: 'needs-repair', repairs: [refusal] });
    }
    expect(
      check(c, value, { primary: withBlock(JSON.stringify(reordered, null, 2)) }).report?.repairs,
    ).toEqual([
      {
        copy: 'primary',
        field: 'evidence.demonstrations',
        problem: 'differs',
        action: 'restore the entries in the order of the record',
      },
    ]);
  });

  it('holds observations shared across demonstrations to the proof a shared demonstration needs', () => {
    const c = checkout();
    const value = record(c, { findings: ['A', 'B'] });
    const [first, second] = [at(value.demonstrations, 0), at(value.demonstrations, 1)];
    second.assertion = first.assertion;
    observed(second.faultyResult).assertion = first.assertion;
    observed(second.correctedResult).assertion = first.assertion;
    second.expected = [{ finding: 'B', failure: 'limit A was skipped' }];
    observed(second.faultyResult).message = 'AssertionError: limit A was skipped';
    first.judgment = { ...judgment };
    second.judgment = { ...judgment };
    const distinct =
      'one observation supports several findings: give each finding its own expected failure';
    expect(problemsOf(prepare(c, value))).toEqual([
      { demonstration: 'D1', field: 'expected', problem: distinct },
      { demonstration: 'D2', field: 'expected', problem: distinct },
    ]);
  });

  it('carries a decision only when it covers the reviewer slots the review requires', () => {
    const c = checkout();
    const value = record(c, { reviewers: ['primary', 'second'] });
    const entry = refresh(c, value);
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'assignments[2].decision.recorded',
        problem:
          'the latest review decision is not ready for 2 reviewer slots: assign a counted round',
      },
    ]);
    entry.decision = { run: 505, recorded: decided(c, { verdict: 'both-ready' }) };
    expect(prepare(c, value).report?.status).toBe('complete');
    entry.decision = { run: 505, recorded: decided(c, { verdict: 'both-ready', base: c.mainTip }) };
    expect(problemsOf(prepare(c, value))).toEqual([
      {
        field: 'assignments[2].decision.recorded',
        problem: 'the latest review decision covers another comparison: assign a counted round',
      },
    ]);
  });

  it('gives restore advice and counts results only from a validated record', () => {
    const c = checkout();
    const value = record(c);
    const copies = prepared(c, value);
    observed(at(value.demonstrations, 0).faultyResult).confirmedBy = null;
    const checked = check(c, value, { primary: omitResult(copies.primary, 'D1', 'faultyResult') });
    expect(checked.report).toMatchObject({
      status: 'needs-repair',
      omittedResults: 0,
      rerunsAvoided: 0,
    });
    expect(checked.report?.repairs).toContainEqual(
      matching.objectContaining({
        demonstration: 'D1',
        action: 'repair the record before restoring this copy: its results are not validated',
      }),
    );
    expect(checked.stdout).not.toContain('do not rerun');
  });
});
