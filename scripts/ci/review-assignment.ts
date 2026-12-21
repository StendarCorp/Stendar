import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { Schema } from 'effect';

import { markdownCode, markdownProse } from '../security/markdown.ts';
import { reviewGitText } from './review-git.ts';

const repository = 'StendarCorp/Stendar';
const blockTag = 'stendar-review-assignment';
const maxCountedRounds = 3;

const text = Schema.String;
const commitPair = Schema.Struct({ base: text, head: text, mergeBase: text });

const runSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('actions'),
    run: Schema.Int,
    attempt: Schema.Int,
    commit: text,
  }),
  Schema.Struct({ kind: Schema.Literal('operator'), commit: text, operator: text }),
]);

const assertionSchema = Schema.Struct({ file: text, test: text });

const resultSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literal('pending'), reason: text }),
  Schema.Struct({
    status: Schema.Literal('observed'),
    outcome: Schema.Literals([
      'assertion-failed',
      'passed',
      'error',
      'skipped',
      'not-run',
      'timed-out',
    ]),
    assertion: Schema.NullOr(assertionSchema),
    message: text,
    run: runSchema,
    confirmedBy: Schema.NullOr(text),
  }),
]);

const demonstrationSchema = Schema.Struct({
  id: text,
  faulty: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('revision'), commit: text }),
    Schema.Struct({ kind: Schema.Literal('reversal'), of: text }),
  ]),
  input: text,
  command: text,
  assertion: Schema.NullOr(assertionSchema),
  expected: Schema.Array(Schema.Struct({ finding: text, failure: text })),
  faultyResult: resultSchema,
  correctedResult: resultSchema,
});

const findingSchema = Schema.Struct({
  id: text,
  summary: text,
  disposition: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal('confirmed'),
      cause: text,
      similarLocations: Schema.Array(text),
      demonstrations: Schema.Array(text),
      judgment: Schema.NullOr(Schema.Struct({ why: text, checkedBy: text, how: text })),
    }),
    Schema.Struct({ kind: Schema.Literal('rejected'), evidence: text }),
    Schema.Struct({ kind: Schema.Literal('duplicate'), of: text }),
  ]),
});

const planSchema = Schema.Struct({
  version: Schema.Literal(2),
  base: text,
  head: text,
  mergeBase: text,
  verificationDepth: Schema.Literals([1, 2, 3, 4]),
  reviewerCount: Schema.Literals([1, 2]),
  requiresFreshReview: Schema.Boolean,
  checks: Schema.Array(text),
  models: Schema.Array(text),
  reasons: Schema.Array(Schema.Struct({ rule: text, path: text, side: text })),
  targetContext: Schema.optional(
    Schema.Struct({
      reviewed: Schema.Struct({ base: text, head: text }),
      prospective: Schema.Struct({ base: text, head: text }),
    }),
  ),
});

const fixProofSchema = Schema.Struct({
  base: text,
  head: text,
  fixCommits: Schema.Array(text),
  exemptions: Schema.Array(text),
  verdict: Schema.Literals(['proven', 'exempt']),
  assertion: Schema.NullOr(
    Schema.Struct({
      file: text,
      test: text,
      base: Schema.Array(Schema.Literal('assertion-failed')),
      head: Schema.Literal('passed'),
    }),
  ),
});

const roles = ['primary', 'standards', 'correctness', 'second'] as const;

const recordSchema = Schema.Struct({
  version: Schema.Literal(1),
  repository: Schema.Literal(repository),
  pullRequest: Schema.Int,
  scope: text,
  assignments: Schema.Array(
    Schema.Struct({
      kind: Schema.Literals(['full', 'follow-up', 'refresh-only']),
      comparison: commitPair,
      refreshOf: Schema.NullOr(text),
    }),
  ),
  plan: planSchema,
  escalation: Schema.NullOr(Schema.Struct({ reason: text })),
  reviewers: Schema.Array(Schema.Struct({ role: Schema.Literals(roles), session: text })),
  verification: Schema.Struct({ run: runSchema, fixProof: Schema.NullOr(fixProofSchema) }),
  queue: Schema.NullOr(Schema.Struct({ candidate: text, queueBase: text, run: runSchema })),
  findings: Schema.Array(findingSchema),
  demonstrations: Schema.Array(demonstrationSchema),
});

export type ReviewRecord = typeof recordSchema.Type;
type Role = (typeof roles)[number];
type Demonstration = ReviewRecord['demonstrations'][number];
type Finding = ReviewRecord['findings'][number];
type Run = ReviewRecord['verification']['run'];
type Comparison = ReviewRecord['assignments'][number]['comparison'];

interface Problem {
  readonly finding?: string;
  readonly demonstration?: string;
  readonly field: string;
  readonly problem: string;
}

interface Repair {
  readonly copy: Role;
  readonly finding?: string;
  readonly demonstration?: string;
  readonly field: string;
  readonly problem: 'missing' | 'differs' | 'unexpected' | 'no-copy' | 'unreadable';
  readonly action: string;
}

const findingId = /^[A-Z][0-9]{0,2}$/u;
const demonstrationId = /^D[0-9]{1,2}$/u;
const isSha = (value: string) => /^[0-9a-f]{40}$/u.test(value);
const blank = (value: string) => value.trim() === '';

const localOnly =
  /(?:file:\/\/|\blocalhost\b|\b127\.0\.0\.1\b|(?:^|[\s"'(=])(?:~|\/home|\/tmp|\/mnt|\/Users|\/private|\/var\/folders)\/|\b[A-Za-z]:\\)/u;
const url = /\bhttps?:\/\/[^\s)"'>]+/gu;
const sharedLink = `https://github.com/${repository}/`;

function textFields(value: unknown, path: string): Array<[string, string]> {
  if (typeof value === 'string') return [[path, value]];
  if (Array.isArray(value))
    return value.flatMap((item, index) => textFields(item, `${path}[${index}]`));
  if (typeof value === 'object' && value !== null)
    return Object.entries(value).flatMap(([key, item]) =>
      textFields(item, path ? `${path}.${key}` : key),
    );
  return [];
}

function parseRecord(json: string): ReviewRecord {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error('The review record is not valid JSON');
  }
  try {
    return Schema.decodeUnknownSync(recordSchema, { onExcessProperty: 'error' })(value);
  } catch {
    throw new Error(
      'The review record has a missing, extra or mistyped field. Compare it with the record format in review-evidence.md.',
    );
  }
}

function countedRound(record: ReviewRecord, index = record.assignments.length - 1) {
  return record.assignments.slice(0, index + 1).filter((entry) => entry.kind !== 'refresh-only')
    .length;
}

const current = (record: ReviewRecord) => record.assignments.at(-1)?.comparison;

function freshCommits(record: ReviewRecord) {
  const last = record.assignments.at(-1);
  const heads = new Set<string>();
  if (last) heads.add(last.comparison.head);
  if (last?.kind === 'refresh-only' && last.refreshOf) heads.add(last.refreshOf);
  return heads;
}

function checkResult(
  record: ReviewRecord,
  demonstration: Demonstration,
  side: 'faultyResult' | 'correctedResult',
): Problem[] {
  const id = demonstration.id;
  const at = (problem: string): Problem => ({ demonstration: id, field: side, problem });
  const result = demonstration[side];
  if (result.status === 'pending') return [];
  const problems: Problem[] = [];
  if (result.confirmedBy === null || blank(result.confirmedBy))
    problems.push(at('unconfirmed: name the operator who ran the command or read the run'));
  const expectedOutcome = side === 'faultyResult' ? 'assertion-failed' : 'passed';
  if (result.outcome !== expectedOutcome)
    problems.push(
      at(
        result.outcome === 'passed' || result.outcome === 'assertion-failed'
          ? `outcome ${result.outcome}: expected ${expectedOutcome}`
          : `outcome ${result.outcome}: a setup error, skip or timeout proves nothing`,
      ),
    );
  if (!isDeepStrictEqual(result.assertion, demonstration.assertion))
    problems.push(at('unrelated assertion: the reported assertion is not the named one'));
  const head = current(record)?.head;
  if (side === 'correctedResult' && !freshCommits(record).has(result.run.commit))
    problems.push(at('stale comparison: the corrected result was not run at the current head'));
  if (side === 'faultyResult') {
    const faulty = demonstration.faulty;
    const expectedCommit = faulty.kind === 'revision' ? faulty.commit : head;
    if (
      result.run.commit !== expectedCommit &&
      !(faulty.kind === 'reversal' && freshCommits(record).has(result.run.commit))
    )
      problems.push(
        at(
          faulty.kind === 'revision'
            ? 'stale comparison: the faulty result was not run at the faulty revision'
            : 'stale comparison: the reversal was not run on the current head',
        ),
      );
    demonstration.expected.forEach((claim, index) => {
      if (!result.message.includes(claim.failure))
        problems.push({
          finding: claim.finding,
          demonstration: id,
          field: `expected[${index}]`,
          problem: 'the actual failure does not show the expected failure for this finding',
        });
    });
  }
  return problems;
}

function checkDemonstration(record: ReviewRecord, demonstration: Demonstration): Problem[] {
  const id = demonstration.id;
  const at = (field: string, problem: string): Problem => ({ demonstration: id, field, problem });
  const problems: Problem[] = [];
  if (!demonstrationId.test(id)) problems.push(at('id', 'use an id like D1'));
  if (
    demonstration.assertion === null ||
    blank(demonstration.assertion.file) ||
    blank(demonstration.assertion.test)
  )
    problems.push(at('assertion', 'missing assertion: name the test file and test'));
  if (blank(demonstration.input)) problems.push(at('input', 'missing input'));
  if (blank(demonstration.command)) problems.push(at('command', 'missing command'));
  const faulty = demonstration.faulty;
  if (!isSha(faulty.kind === 'revision' ? faulty.commit : faulty.of))
    problems.push(at('faulty', 'expected a full commit'));
  if (faulty.kind === 'revision' && faulty.commit === current(record)?.head)
    problems.push(at('faulty', 'the faulty revision is the corrected head'));
  if (demonstration.expected.length === 0)
    problems.push(at('expected', 'name the finding and expected failure this demonstrates'));
  const failures = demonstration.expected.map((claim) => claim.failure);
  if (new Set(failures).size !== failures.length)
    problems.push(
      at('expected', 'a shared demonstration needs a distinct expected failure for each finding'),
    );
  demonstration.expected.forEach((claim, index) => {
    if (blank(claim.failure))
      problems.push({
        finding: claim.finding,
        demonstration: id,
        field: `expected[${index}]`,
        problem: 'missing expected failure',
      });
    const finding = record.findings.find((item) => item.id === claim.finding);
    if (
      finding?.disposition.kind !== 'confirmed' ||
      !finding.disposition.demonstrations.includes(id)
    )
      problems.push({
        finding: claim.finding,
        demonstration: id,
        field: `expected[${index}]`,
        problem: 'claims a finding that does not cite this demonstration',
      });
  });
  for (const run of [demonstration.faultyResult, demonstration.correctedResult])
    if (run.status === 'observed') problems.push(...checkRun(run.run, `demonstrations.${id}`));
  return [
    ...problems,
    ...checkResult(record, demonstration, 'faultyResult'),
    ...checkResult(record, demonstration, 'correctedResult'),
  ];
}

function checkRun(run: Run, field: string): Problem[] {
  const problems: Problem[] = [];
  if (!isSha(run.commit)) problems.push({ field, problem: 'the run names no full commit' });
  if (run.kind === 'actions' && (run.run <= 0 || run.attempt <= 0))
    problems.push({ field, problem: 'expected a GitHub Actions run and attempt' });
  if (run.kind === 'operator' && blank(run.operator))
    problems.push({ field, problem: 'name the operator responsible for the run' });
  return problems;
}

function checkFinding(record: ReviewRecord, finding: Finding): Problem[] {
  const at = (field: string, problem: string): Problem => ({ finding: finding.id, field, problem });
  const problems: Problem[] = [];
  if (!findingId.test(finding.id)) problems.push(at('id', 'use an id like A or B2'));
  if (blank(finding.summary)) problems.push(at('summary', 'missing summary'));
  const disposition = finding.disposition;
  if (disposition.kind === 'rejected' && blank(disposition.evidence))
    problems.push(at('disposition.evidence', 'record the evidence for the rejection'));
  if (disposition.kind === 'duplicate') {
    const original = record.findings.find((item) => item.id === disposition.of);
    if (!original || original.disposition.kind === 'duplicate' || original.id === finding.id)
      problems.push(at('disposition.of', 'name a confirmed or rejected finding'));
  }
  if (disposition.kind !== 'confirmed') return problems;
  if (blank(disposition.cause)) problems.push(at('disposition.cause', 'record the cause'));
  if (disposition.similarLocations.length === 0 || disposition.similarLocations.some(blank))
    problems.push(
      at('disposition.similarLocations', 'record where else you looked for the same cause'),
    );
  const judgment = disposition.judgment;
  if (judgment && [judgment.why, judgment.checkedBy, judgment.how].some(blank))
    problems.push(
      at('disposition.judgment', 'record why judgment was needed, who checked it and how'),
    );
  for (const id of disposition.demonstrations) {
    const demonstration = record.demonstrations.find((item) => item.id === id);
    if (!demonstration?.expected.some((claim) => claim.finding === finding.id))
      problems.push(at('disposition.demonstrations', `${id} does not demonstrate this finding`));
  }
  if (disposition.demonstrations.length === 0 && !judgment)
    problems.push(
      at(
        'disposition.demonstrations',
        record.verification.fixProof?.verdict === 'exempt'
          ? 'an exemption alone does not demonstrate a correction: add a failing example on the faulty revision and a corrected pass'
          : 'missing demonstration: add a failing example on the faulty revision and a corrected pass',
      ),
    );
  return problems;
}

function checkAssignments(record: ReviewRecord): Problem[] {
  const problems: Problem[] = [];
  const at = (field: string, problem: string) => problems.push({ field, problem });
  if (record.pullRequest <= 0) at('pullRequest', 'expected a pull request number');
  const [first] = record.assignments;
  if (!first) at('assignments', 'record the first assignment');
  else if (first.kind !== 'full')
    at('assignments[0].kind', 'the first assignment reviews the full change');
  record.assignments.forEach((entry, index) => {
    const field = `assignments[${index}]`;
    const { base, head, mergeBase } = entry.comparison;
    if (![base, head, mergeBase].every(isSha)) at(`${field}.comparison`, 'expected full commits');
    const earlierHeads = record.assignments.slice(0, index).map((item) => item.comparison.head);
    if (
      entry.kind === 'refresh-only' &&
      !(entry.refreshOf && earlierHeads.includes(entry.refreshOf))
    )
      at(`${field}.refreshOf`, 'name the earlier head this refresh carries');
    if (entry.kind !== 'refresh-only' && entry.refreshOf !== null)
      at(`${field}.refreshOf`, 'only a refresh-only assignment refreshes an earlier head');
  });
  if (countedRound(record) > maxCountedRounds)
    at('assignments', 'more than three counted rounds: escalate instead of assigning another');
  const comparison = current(record);
  const { plan } = record;
  if (
    comparison &&
    (plan.base !== comparison.base ||
      plan.head !== comparison.head ||
      plan.mergeBase !== comparison.mergeBase)
  )
    at('plan', 'the protected plan covers another comparison');
  const assigned = record.reviewers.map((reviewer) => reviewer.role);
  const split = assigned.includes('standards') || assigned.includes('correctness');
  if (new Set(assigned).size !== assigned.length) at('reviewers', 'each role is assigned once');
  if (
    split
      ? assigned.includes('primary') ||
        !(assigned.includes('standards') && assigned.includes('correctness'))
      : !assigned.includes('primary')
  )
    at('reviewers', 'assign the primary slot, or both split primary sessions');
  const second = plan.reviewerCount === 2 || record.escalation !== null;
  if (second !== assigned.includes('second'))
    at(
      'reviewers',
      second
        ? 'the plan or escalation requires a second reviewer'
        : 'the plan requires one reviewer slot',
    );
  record.reviewers.forEach((reviewer, index) => {
    if (blank(reviewer.session)) at(`reviewers[${index}].session`, 'name the reviewer session');
  });
  if (record.escalation && blank(record.escalation.reason))
    at('escalation.reason', 'record the reason');
  if (blank(record.scope)) at('scope', 'record the approved scope');
  problems.push(...checkRun(record.verification.run, 'verification.run'));
  if (comparison && !freshCommits(record).has(record.verification.run.commit))
    at('verification.run', 'stale comparison: the verification run is not at the current head');
  const proof = record.verification.fixProof;
  if (proof && comparison && (proof.base !== comparison.base || proof.head !== comparison.head))
    at('verification.fixProof', 'stale comparison: the fix proof covers another comparison');
  if (record.queue) {
    if (!isSha(record.queue.candidate) || !isSha(record.queue.queueBase))
      at('queue', 'expected full commits');
    problems.push(...checkRun(record.queue.run, 'queue.run'));
  }
  return problems;
}

function unique(ids: readonly string[], field: string): Problem[] {
  return ids
    .filter((id, index) => ids.indexOf(id) !== index)
    .map((id) => ({ field, problem: `duplicate id ${id}` }));
}

function checkRecord(record: ReviewRecord): Problem[] {
  const leaks = textFields(record, '').flatMap(([field, value]): Problem[] => {
    const links = (value.match(url) ?? []).filter((link) => !link.startsWith(sharedLink));
    const local = !field.endsWith('.command') && localOnly.test(value);
    return local || links.length
      ? [
          {
            field,
            problem:
              'local-only or private-workspace reference: cite a reachable commit or shared CI run',
          },
        ]
      : [];
  });
  return [
    ...leaks,
    ...unique(
      record.findings.map((item) => item.id),
      'findings',
    ),
    ...unique(
      record.demonstrations.map((item) => item.id),
      'demonstrations',
    ),
    ...checkAssignments(record),
    ...record.findings.flatMap((finding) => checkFinding(record, finding)),
    ...record.demonstrations.flatMap((demonstration) => checkDemonstration(record, demonstration)),
  ];
}

function pendingResults(record: ReviewRecord) {
  return record.demonstrations.flatMap((demonstration) =>
    (['faultyResult', 'correctedResult'] as const)
      .filter((side) => demonstration[side].status === 'pending')
      .map((side) => ({ demonstration: demonstration.id, field: side })),
  );
}

function findingStatus(record: ReviewRecord, finding: Finding) {
  const { disposition } = finding;
  if (disposition.kind !== 'confirmed') return disposition.kind;
  const pending = pendingResults(record).some((item) =>
    disposition.demonstrations.includes(item.demonstration),
  );
  if (pending) return 'pending';
  return disposition.demonstrations.length ? 'demonstrated' : 'judged';
}

const roleDuty: Record<Role, string> = {
  primary: 'Check standards, spec and correctness together.',
  standards: 'Check standards and spec.',
  correctness: 'Check Warden correctness.',
  second: 'Independently examine the high-risk behavior and its proof.',
};

function evidenceOf(record: ReviewRecord) {
  const last = record.assignments.at(-1);
  return {
    repository: record.repository,
    pullRequest: record.pullRequest,
    scope: record.scope,
    round: countedRound(record),
    refreshOf: last?.refreshOf ?? null,
    originalComparison: record.assignments[0]?.comparison ?? null,
    currentComparison: last?.comparison ?? null,
    assignments: record.assignments.map((entry, index) => ({
      ...entry,
      round: countedRound(record, index),
    })),
    plan: record.plan,
    escalation: record.escalation,
    verification: record.verification,
    queue: record.queue,
    findings: record.findings.map((finding) => ({
      ...finding,
      status: findingStatus(record, finding),
    })),
    demonstrations: record.demonstrations,
  };
}

function assignmentOf(record: ReviewRecord, role: Role) {
  const reviewer = record.reviewers.find((item) => item.role === role);
  return { role, session: reviewer?.session ?? '', duty: roleDuty[role] };
}

function proseOf(record: ReviewRecord, role: Role): string[] {
  const evidence = evidenceOf(record);
  const comparison = evidence.currentComparison;
  const counts = (kind: string) =>
    evidence.findings.filter((item) => item.disposition.kind === kind).length;
  return [
    `## Review assignment for the ${role} reviewer`,
    `${repository} pull request ${record.pullRequest}, round ${evidence.round}${evidence.refreshOf ? `, refresh-only of ${evidence.refreshOf}` : ''}.`,
    `Current comparison: base ${comparison?.base}, head ${comparison?.head}, merge base ${comparison?.mergeBase}.`,
    roleDuty[role],
    'Review only this comparison and report on this review task. Other reports from this round are withheld until every reviewer finishes.',
    `Findings: ${counts('confirmed')} confirmed, ${counts('rejected')} rejected, ${counts('duplicate')} duplicate. Pending results: ${pendingResults(record).length}.`,
    'Every reviewer this round receives the same evidence block below.',
  ];
}

function renderAssignment(record: ReviewRecord, role: Role): string {
  const body = { version: 1, assignment: assignmentOf(record, role), evidence: evidenceOf(record) };
  return [
    ...proseOf(record, role).flatMap((line) => [line, '']),
    '```' + blockTag,
    JSON.stringify(body, null, 2),
    '```',
    '',
  ].join('\n');
}

const runText = (run: Run) =>
  run.kind === 'actions'
    ? `Actions run ${run.run} attempt ${run.attempt}`
    : `the operator run at ${run.commit}`;

function publicSummary(record: ReviewRecord): string {
  const evidence = evidenceOf(record);
  const comparison = evidence.currentComparison;
  const run = record.verification.run;
  return [
    `Review assignment: base ${comparison?.base}, head ${comparison?.head}, depth ${record.plan.verificationDepth}, round ${evidence.round}${evidence.refreshOf ? ' (refresh-only)' : ''}, ${record.plan.reviewerCount === 2 || record.escalation ? 2 : 1} reviewer slots.`,
    run.kind === 'actions'
      ? `Verification: https://github.com/${repository}/actions/runs/${run.run}/attempts/${run.attempt}`
      : 'Verification: recorded on the private review task.',
    '',
  ].join('\n');
}

type Copy =
  | { readonly kind: 'read'; readonly prose: readonly string[]; readonly body: unknown }
  | { readonly kind: 'unreadable' | 'extra-block' };

const paragraphs = (source: string) =>
  markdownProse(source).map(({ segments }) =>
    segments
      .map(({ value }) => value)
      .join('')
      .trim()
      .replace(/\s+/gu, ' '),
  );

function readCopy(copy: string): Copy {
  const blocks = markdownCode(copy).filter((code) => code.block);
  const [block] = blocks;
  if (!block) return { kind: 'unreadable' };
  if (blocks.length > 1) return { kind: 'extra-block' };
  try {
    return {
      kind: 'read',
      prose: paragraphs(copy),
      body: JSON.parse(block.lines.join('\n')) as unknown,
    };
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: 'unreadable' };
    throw error;
  }
}

const byId = (value: unknown): Map<string, unknown> =>
  new Map(
    (Array.isArray(value) ? value : []).map((item: unknown, index) => [
      typeof item === 'object' && item !== null && 'id' in item ? String(item.id) : `#${index}`,
      item,
    ]),
  );

function field(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

function restoreAction(demonstration: Demonstration, delivered: unknown) {
  const results = [demonstration.faultyResult, demonstration.correctedResult];
  if (results.some((result) => result.status === 'pending'))
    return 'update this copy in place when the pending result is recorded';
  const runs = results.flatMap((result) =>
    result.status === 'observed' ? [runText(result.run)] : [],
  );
  const from = [...new Set(runs)].join(' and ');
  const stale = (['faultyResult', 'correctedResult'] as const).some(
    (side) => field(field(delivered, side), 'status') === 'pending',
  );
  return stale
    ? `update this copy in place with the recorded results from ${from}; do not rerun`
    : `restore the recorded results from ${from}; do not rerun`;
}

function compareCopy(record: ReviewRecord, role: Role, copy: string | undefined): Repair[] {
  if (copy === undefined)
    return [
      {
        copy: role,
        field: 'copy',
        problem: 'no-copy',
        action: "deliver this reviewer's assignment",
      },
    ];
  const parsed = readCopy(copy);
  if (parsed.kind === 'extra-block') {
    return [
      {
        copy: role,
        field: 'text',
        problem: 'unexpected',
        action: 'remove every block but the evidence block, such as another current-round report',
      },
    ];
  }
  if (parsed.kind !== 'read')
    return [
      {
        copy: role,
        field: 'copy',
        problem: 'unreadable',
        action: 'deliver the prepared assignment with its evidence block',
      },
    ];
  const repairs: Repair[] = [];
  const add = (repair: Omit<Repair, 'copy'>) => repairs.push({ copy: role, ...repair });
  const expectedProse = new Set(paragraphs(renderAssignment(record, role)));
  const delivered = new Set(parsed.prose.filter(Boolean));
  if ([...expectedProse].some((line) => !delivered.has(line)))
    add({ field: 'text', problem: 'missing', action: 'restore the prepared assignment text' });
  if ([...delivered].some((line) => !expectedProse.has(line)))
    add({
      field: 'text',
      problem: 'unexpected',
      action: 'remove text outside the prepared assignment, such as another current-round report',
    });
  const expected = {
    version: 1,
    assignment: assignmentOf(record, role),
    evidence: evidenceOf(record),
  };
  for (const key of new Set([...Object.keys(expected), ...Object.keys(parsed.body ?? {})])) {
    if (key === 'evidence') continue;
    const want = field(expected, key);
    const got = field(parsed.body, key);
    if (want === undefined) add({ field: key, problem: 'unexpected', action: 'remove this field' });
    else if (!isDeepStrictEqual(want, got))
      add({
        field: key,
        problem: got === undefined ? 'missing' : 'differs',
        action:
          key === 'assignment'
            ? "deliver this reviewer's own assignment"
            : 'restore it from the record',
      });
  }
  const evidence = field(parsed.body, 'evidence');
  const wanted = expected.evidence;
  for (const key of new Set([...Object.keys(wanted), ...Object.keys(evidence ?? {})])) {
    const want = field(wanted, key);
    const got = field(evidence, key);
    if (want === undefined) {
      add({
        field: `evidence.${key}`,
        problem: 'unexpected',
        action: 'remove this field, such as another current-round report',
      });
      continue;
    }
    if (key === 'findings' || key === 'demonstrations') continue;
    if (!isDeepStrictEqual(want, got))
      add({
        field: `evidence.${key}`,
        problem: got === undefined ? 'missing' : 'differs',
        action: 'restore it from the record',
      });
  }
  const gotFindings = byId(field(evidence, 'findings'));
  for (const finding of wanted.findings) {
    const got = gotFindings.get(finding.id);
    if (!isDeepStrictEqual(finding, got))
      add({
        finding: finding.id,
        field: 'evidence.findings',
        problem: got === undefined ? 'missing' : 'differs',
        action: 'restore the finding and its disposition from the record',
      });
  }
  for (const id of gotFindings.keys())
    if (!wanted.findings.some((finding) => finding.id === id))
      add({
        field: 'evidence.findings',
        problem: 'unexpected',
        action: 'remove the finding the record does not hold',
      });
  const gotDemonstrations = byId(field(evidence, 'demonstrations'));
  for (const demonstration of wanted.demonstrations) {
    const got = gotDemonstrations.get(demonstration.id);
    if (isDeepStrictEqual(demonstration, got)) continue;
    const omitted =
      got === undefined
        ? ['demonstration']
        : (
            [
              'faultyResult',
              'correctedResult',
              'assertion',
              'expected',
              'faulty',
              'input',
              'command',
            ] as const
          ).filter((key) => !isDeepStrictEqual(demonstration[key], field(got, key)));
    for (const claim of demonstration.expected)
      add({
        finding: claim.finding,
        demonstration: demonstration.id,
        field: `evidence.demonstrations.${omitted.join(',') || 'other'}`,
        problem:
          got === undefined
            ? 'missing'
            : field(got, omitted[0] ?? '') === undefined
              ? 'missing'
              : 'differs',
        action: restoreAction(demonstration, got),
      });
  }
  for (const id of gotDemonstrations.keys())
    if (!wanted.demonstrations.some((demonstration) => demonstration.id === id))
      add({
        field: 'evidence.demonstrations',
        problem: 'unexpected',
        action: 'remove the demonstration the record does not hold',
      });
  return repairs;
}

function summarize(
  record: ReviewRecord,
  problems: readonly Problem[],
  repairs: readonly Repair[] = [],
) {
  const pending = pendingResults(record);
  const status =
    problems.length || repairs.length ? 'needs-repair' : pending.length ? 'pending' : 'complete';
  const missingDemonstrations = problems.filter(
    (problem) => problem.finding !== undefined && problem.field === 'disposition.demonstrations',
  ).length;
  const omitted = repairs.filter(
    (repair) => repair.demonstration !== undefined && repair.problem === 'missing',
  );
  return {
    status,
    pullRequest: record.pullRequest,
    round: countedRound(record),
    reviewers: record.reviewers.map((reviewer) => reviewer.role),
    pending,
    problems,
    repairs,
    missingDemonstrations,
    omittedResults: omitted.length,
    rerunsAvoided: omitted.filter((repair) => repair.action.endsWith('do not rerun')).length,
  };
}

function recordProblems(cwd: string, record: ReviewRecord) {
  const problems = checkRecord(record);
  return problems.length ? problems : checkCommits(cwd, record);
}

function checkCopies(cwd: string, record: ReviewRecord, copies: ReadonlyMap<string, string>) {
  const problems = recordProblems(cwd, record);
  const repairs = [
    ...record.reviewers.flatMap((reviewer) =>
      compareCopy(record, reviewer.role, copies.get(reviewer.role)),
    ),
    ...[...copies.keys()]
      .filter((role) => !record.reviewers.some((reviewer) => reviewer.role === role))
      .map(
        (role): Repair => ({
          copy: role as Role,
          field: 'copy',
          problem: 'unexpected',
          action: 'this role has no assignment in the record',
        }),
      ),
  ];
  return summarize(record, problems, repairs);
}

function git(cwd: string, ...args: string[]) {
  return reviewGitText(cwd, ...args).trim();
}

function cleanCheckout(cwd: string) {
  let clean = false;
  try {
    clean = isSha(git(cwd, 'rev-parse', 'HEAD')) && git(cwd, 'status', '--porcelain') === '';
  } catch (error) {
    if (!(error instanceof Error && 'stderr' in error)) throw error;
  }
  if (!clean) throw new Error('Run this from a clean checkout of protected main');
}

const isCommit = (cwd: string, sha: string) => {
  try {
    return git(cwd, 'cat-file', '-t', sha) === 'commit';
  } catch {
    return false;
  }
};

const isAncestor = (cwd: string, ancestor: string, descendant: string) => {
  try {
    git(cwd, 'merge-base', '--is-ancestor', ancestor, descendant);
    return true;
  } catch {
    return false;
  }
};

function checkCommits(cwd: string, record: ReviewRecord): Problem[] {
  const problems: Problem[] = [];
  const missing = (field: string, sha: string) => {
    if (isSha(sha) && !isCommit(cwd, sha)) {
      problems.push({ field, problem: `commit ${sha} is not in this checkout: fetch it` });
      return true;
    }
    return !isSha(sha);
  };
  const comparison = (field: string, pair: Comparison) => {
    if (
      [
        missing(`${field}.base`, pair.base),
        missing(`${field}.head`, pair.head),
        missing(`${field}.mergeBase`, pair.mergeBase),
      ].some(Boolean)
    )
      return;
    if (git(cwd, 'merge-base', pair.base, pair.head) !== pair.mergeBase)
      problems.push({
        field: `${field}.mergeBase`,
        problem: 'is not the merge base of base and head',
      });
  };
  record.assignments.forEach((entry, index) =>
    comparison(`assignments[${index}].comparison`, entry.comparison),
  );
  const head = current(record);
  if (!head || problems.length) return problems;
  record.assignments.forEach((entry, index) => {
    if (
      entry.refreshOf &&
      !missing(`assignments[${index}].refreshOf`, entry.refreshOf) &&
      !isAncestor(cwd, entry.refreshOf, entry.comparison.head)
    )
      problems.push({
        field: `assignments[${index}].refreshOf`,
        problem: 'is not an ancestor of the refreshed head',
      });
  });
  for (const demonstration of record.demonstrations) {
    const at = (field: string, problem: string) =>
      problems.push({ demonstration: demonstration.id, field, problem });
    const { faulty } = demonstration;
    const faultyCommit = faulty.kind === 'revision' ? faulty.commit : faulty.of;
    if (!missing(`demonstrations.${demonstration.id}.faulty`, faultyCommit)) {
      if (!isAncestor(cwd, faultyCommit, head.head))
        at('faulty', 'is not in the history of the current head');
      else if (faulty.kind === 'reversal' && isAncestor(cwd, faultyCommit, head.mergeBase))
        at('faulty', 'the reversed commit is not part of this change');
    }
    for (const side of ['faultyResult', 'correctedResult'] as const) {
      const result = demonstration[side];
      if (result.status === 'observed')
        missing(`demonstrations.${demonstration.id}.${side}.run`, result.run.commit);
    }
  }
  missing('verification.run', record.verification.run.commit);
  return problems;
}

function read(path: string, name: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new Error(`Could not read ${name}`);
  }
}

function usage(): never {
  throw new Error(
    'Usage: review-assignment.ts prepare <record.json> <output-directory> | check <record.json> <role>=<delivered-copy> ...',
  );
}

function main(args: readonly string[], cwd = process.cwd()) {
  const [command, recordPath, ...rest] = args;
  if (!recordPath || (command !== 'prepare' && command !== 'check')) usage();
  const started = performance.now();
  cleanCheckout(cwd);
  const record = parseRecord(read(recordPath, 'the review record'));
  if (command === 'prepare') {
    const [output, ...extra] = rest;
    if (!output || extra.length) usage();
    const problems = recordProblems(cwd, record);
    const summary = summarize(record, problems);
    if (!problems.length) {
      mkdirSync(output, { recursive: true });
      for (const reviewer of record.reviewers)
        writeFileSync(join(output, `${reviewer.role}.md`), renderAssignment(record, reviewer.role));
      writeFileSync(join(output, 'pr-summary.md'), publicSummary(record));
    }
    return { ...summary, elapsedMs: Math.round(performance.now() - started) };
  }
  const copies = new Map<string, string>();
  for (const argument of rest) {
    const at = argument.indexOf('=');
    const role = argument.slice(0, at);
    if (at < 1 || copies.has(role) || !(roles as readonly string[]).includes(role)) usage();
    copies.set(role, read(argument.slice(at + 1), `the ${role} copy`));
  }
  if (!copies.size) usage();
  return {
    ...checkCopies(cwd, record, copies),
    elapsedMs: Math.round(performance.now() - started),
  };
}

if (import.meta.main) {
  try {
    const report = main(process.argv.slice(2));
    console.log(JSON.stringify(report, null, 2));
    if (report.status === 'needs-repair') process.exitCode = 1;
  } catch (error) {
    console.error(
      error instanceof Error && !('stderr' in error)
        ? error.message
        : 'Could not read Git evidence',
    );
    process.exitCode = 1;
  }
}
