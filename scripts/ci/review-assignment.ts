import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { Schema } from 'effect';

import { markdownCode, markdownProse, markdownTree } from '../security/markdown.ts';
import { compareReviewPlans } from './compare-review-plans.ts';
import { assessDecision, parseDecision } from './review-decision.ts';
import { requireReviewFixProof } from './prove-fix.ts';
import { reviewGitText } from './review-git.ts';
import { planChange, planCheckNames } from './review-plan.ts';
import { mainMergeProblem } from './main-refresh.ts';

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
const judgmentSchema = Schema.Struct({ why: text, checkedBy: text, how: text });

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
  judgment: Schema.optional(judgmentSchema),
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
      judgment: Schema.NullOr(judgmentSchema),
    }),
    Schema.Struct({ kind: Schema.Literal('rejected'), evidence: text }),
    Schema.Struct({ kind: Schema.Literal('duplicate'), of: text }),
  ]),
});

const pairSchema = Schema.Struct({ base: text, head: text });
const decisionSchema = Schema.Struct({ run: Schema.Int, recorded: Schema.Unknown });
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
  reasons: Schema.Array(
    Schema.Struct({
      rule: text,
      path: text,
      side: Schema.Literals([
        'base',
        'target',
        'head',
        'candidate',
        'reviewed',
        'prospective',
        'change',
      ]),
    }),
  ),
  targetContext: Schema.optional(Schema.Struct({ reviewed: pairSchema, prospective: pairSchema })),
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
      decision: Schema.NullOr(decisionSchema),
    }),
  ),
  plan: planSchema,
  escalation: Schema.NullOr(Schema.Struct({ reason: text })),
  reviewers: Schema.Array(Schema.Struct({ role: Schema.Literals(roles), session: text })),
  verification: Schema.Struct({
    comparison: pairSchema,
    run: runSchema,
    fixProof: Schema.NullOr(fixProofSchema),
  }),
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

class AssignmentError extends Error {}

const findingId = /^[A-Z][0-9]{0,2}$/u;
const demonstrationId = /^D[0-9]{1,2}$/u;
const isSha = (value: string) => /^[0-9a-f]{40}$/u.test(value);
const blank = (value: string) => value.trim() === '';
const session = (value: string) => value.trim().toLowerCase().replace(/\s+/gu, ' ');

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

function identifiersValid(record: ReviewRecord) {
  const findingRefs = [
    ...record.findings.map((finding) => finding.id),
    ...record.findings.flatMap(({ disposition }) =>
      disposition.kind === 'duplicate' ? [disposition.of] : [],
    ),
    ...record.demonstrations.flatMap((item) => item.expected.map((claim) => claim.finding)),
  ];
  const demonstrationRefs = [
    ...record.demonstrations.map((item) => item.id),
    ...record.findings.flatMap(({ disposition }) =>
      disposition.kind === 'confirmed' ? disposition.demonstrations : [],
    ),
  ];
  return (
    findingRefs.every((id) => findingId.test(id)) &&
    demonstrationRefs.every((id) => demonstrationId.test(id))
  );
}

function parseRecord(json: string): ReviewRecord {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new AssignmentError('The review record is not valid JSON');
  }
  let record: ReviewRecord;
  try {
    record = Schema.decodeUnknownSync(recordSchema, { onExcessProperty: 'error' })(value);
  } catch {
    throw new AssignmentError(
      'The review record has a missing, extra or mistyped field. Compare it with the record format in review-evidence.md.',
    );
  }
  if (!identifiersValid(record))
    throw new AssignmentError(
      'Name every finding like A or B2 and every demonstration like D1, wherever the record refers to one',
    );
  return record;
}

function countedRound(record: ReviewRecord, index = record.assignments.length - 1) {
  return record.assignments.slice(0, index + 1).filter((entry) => entry.kind !== 'refresh-only')
    .length;
}

const last = (record: ReviewRecord) => record.assignments.at(-1);
const current = (record: ReviewRecord) => last(record)?.comparison;

function resultCommits(record: ReviewRecord) {
  const entry = last(record);
  const heads = new Set<string>();
  if (entry) heads.add(entry.comparison.head);
  if (entry?.kind === 'refresh-only' && entry.refreshOf) heads.add(entry.refreshOf);
  return heads;
}

const fixProofRequired = (record: ReviewRecord) => record.plan.checks.includes('fix-proof');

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
  if (side === 'correctedResult' && !resultCommits(record).has(result.run.commit))
    problems.push(at('stale comparison: the corrected result was not run at the current head'));
  if (side === 'faultyResult') {
    const { faulty } = demonstration;
    const ranAt =
      faulty.kind === 'revision'
        ? result.run.commit === faulty.commit
        : resultCommits(record).has(result.run.commit);
    if (!ranAt)
      problems.push(
        at(
          faulty.kind === 'revision'
            ? 'stale comparison: the faulty result was not run at the faulty revision'
            : 'stale comparison: the reversal was not run on the current head',
        ),
      );
    const corrected = demonstration.correctedResult;
    if (
      faulty.kind === 'reversal' &&
      corrected.status === 'observed' &&
      corrected.run.commit !== result.run.commit
    )
      problems.push(
        at('stale comparison: the reversal was not run on the commit of the corrected result'),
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

const judgmentComplete = (judgment: Demonstration['judgment'] | null) =>
  judgment !== undefined &&
  judgment !== null &&
  ![judgment.why, judgment.checkedBy, judgment.how].some(blank);

function checkDemonstration(record: ReviewRecord, demonstration: Demonstration): Problem[] {
  const id = demonstration.id;
  const at = (field: string, problem: string): Problem => ({ demonstration: id, field, problem });
  const problems: Problem[] = [];
  if (
    demonstration.assertion === null ||
    blank(demonstration.assertion.file) ||
    blank(demonstration.assertion.test)
  )
    problems.push(at('assertion', 'missing assertion: name the test file and test'));
  if (blank(demonstration.input)) problems.push(at('input', 'missing input'));
  if (blank(demonstration.command)) problems.push(at('command', 'missing command'));
  const { faulty } = demonstration;
  if (!isSha(faulty.kind === 'revision' ? faulty.commit : faulty.of))
    problems.push(at('faulty', 'expected a full commit'));
  if (faulty.kind === 'revision' && faulty.commit === current(record)?.head)
    problems.push(at('faulty', 'the faulty revision is the corrected head'));
  if (demonstration.expected.length === 0)
    problems.push(at('expected', 'name the finding and expected failure this demonstrates'));
  if (demonstration.judgment !== undefined && !judgmentComplete(demonstration.judgment))
    problems.push(at('judgment', 'record why judgment was needed, who checked it and how'));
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
  for (const side of ['faultyResult', 'correctedResult'] as const) {
    const result = demonstration[side];
    if (result.status === 'observed')
      problems.push(...checkRun(result.run, `demonstrations.${id}.${side}.run`));
  }
  return [
    ...problems,
    ...checkResult(record, demonstration, 'faultyResult'),
    ...checkResult(record, demonstration, 'correctedResult'),
  ];
}

function checkObservations(record: ReviewRecord): Problem[] {
  const observations = new Map<string, Demonstration[]>();
  for (const demonstration of record.demonstrations) {
    const key = JSON.stringify([demonstration.faulty, demonstration.assertion]);
    observations.set(key, [...(observations.get(key) ?? []), demonstration]);
  }
  return [...observations.values()].flatMap((group) => {
    const claims = group.flatMap((item) => item.expected);
    if (new Set(claims.map((claim) => claim.finding)).size < 2) return [];
    return group.flatMap((item): Problem[] => {
      const at = (field: string, problem: string): Problem => ({
        demonstration: item.id,
        field,
        problem: `one observation supports several findings: ${problem}`,
      });
      const shared = item.expected.some((claim) =>
        claims.some((other) => other.finding !== claim.finding && other.failure === claim.failure),
      );
      return [
        ...(shared ? [at('expected', 'give each finding its own expected failure')] : []),
        ...(judgmentComplete(item.judgment)
          ? []
          : [at('judgment', 'record why it proves each, who checked it and how')]),
      ];
    });
  });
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
  if (blank(finding.summary)) problems.push(at('summary', 'missing summary'));
  const { disposition } = finding;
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
  const { judgment } = disposition;
  if (judgment && !judgmentComplete(judgment))
    problems.push(
      at('disposition.judgment', 'record why judgment was needed, who checked it and how'),
    );
  for (const id of disposition.demonstrations) {
    const demonstration = record.demonstrations.find((item) => item.id === id);
    if (!demonstration?.expected.some((claim) => claim.finding === finding.id))
      problems.push({
        finding: finding.id,
        demonstration: id,
        field: 'disposition.demonstrations',
        problem: 'the cited demonstration does not claim this finding',
      });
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

const requiredSlots = (record: ReviewRecord): 1 | 2 =>
  record.plan.reviewerCount === 2 || record.escalation !== null ? 2 : 1;

const slots = (record: ReviewRecord) =>
  requiredSlots(record) === 2 ? '2 reviewer slots' : '1 reviewer slot';

function checkReviewers(record: ReviewRecord): Problem[] {
  const problems: Problem[] = [];
  const at = (field: string, problem: string) => problems.push({ field, problem });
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
  const second = requiredSlots(record) === 2;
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
  const sessions = record.reviewers.map((reviewer) => session(reviewer.session));
  sessions.forEach((value, index) => {
    if (!blank(value) && sessions.indexOf(value) !== index)
      at(`reviewers[${index}].session`, 'each reviewer needs a session of its own');
  });
  if (record.escalation && blank(record.escalation.reason))
    at('escalation.reason', 'record the reason');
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
    const previous = record.assignments[index - 1];
    if (entry.kind !== 'refresh-only') {
      if (entry.refreshOf !== null)
        at(`${field}.refreshOf`, 'only a refresh-only assignment refreshes an earlier head');
      if (entry.decision !== null)
        at(`${field}.decision`, 'only a refresh-only assignment carries a review decision');
      return;
    }
    if (!previous || entry.refreshOf !== previous.comparison.head)
      at(`${field}.refreshOf`, 'name the head of the latest review, which this refresh carries');
    const { decision } = entry;
    if (decision === null) {
      at(`${field}.decision`, 'record the latest review decision this refresh carries');
      return;
    }
    if (decision.run <= 0) at(`${field}.decision.run`, 'expected the review decision run');
    let recorded: ReturnType<typeof parseDecision>;
    try {
      recorded = parseDecision(decision.recorded);
    } catch {
      at(`${field}.decision.recorded`, 'record the review decision exactly as it was recorded');
      return;
    }
    const decided = (problem: string) => at(`${field}.decision.recorded`, problem);
    if (recorded.pullRequest !== record.pullRequest)
      decided('the latest review decision is for another pull request');
    if (
      !previous ||
      recorded.base !== previous.comparison.base ||
      recorded.head !== previous.comparison.head ||
      (recorded.refreshOf ?? null) !== previous.refreshOf
    )
      decided('the latest review decision covers another comparison: assign a counted round');
    if (recorded.round !== countedRound(record, index))
      decided('the latest review decision is for another round');
    if (!succeeds(() => assessDecision(recorded, requiredSlots(record), undefined, 0)))
      decided(
        `the latest review decision is not ready for ${slots(record)}: assign a counted round`,
      );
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
  if (plan.checks.some((check) => !isPlanCheck(check)))
    at('plan.checks', 'names a check the protected planner does not know');
  if (blank(record.scope)) at('scope', 'record the approved scope');
  problems.push(...checkReviewers(record));
  problems.push(...checkRun(record.verification.run, 'verification.run'));
  const verified = record.verification.comparison;
  if (comparison && (verified.base !== comparison.base || verified.head !== comparison.head))
    at(
      'verification.comparison',
      'stale comparison: the verifier ran on another base or head than the current comparison',
    );
  if (comparison && record.verification.run.commit !== comparison.head)
    at('verification.run', 'stale comparison: the verification run is not at the current head');
  const proof = record.verification.fixProof;
  if (proof && !fixProofRequired(record))
    at('verification.fixProof', 'the protected plan requires no fix proof');
  if (proof && comparison && (proof.base !== comparison.base || proof.head !== comparison.head))
    at('verification.fixProof', 'stale comparison: the fix proof covers another comparison');
  if (record.queue) {
    const { candidate, queueBase, run } = record.queue;
    if (!isSha(candidate) || !isSha(queueBase)) at('queue', 'expected full commits');
    problems.push(...checkRun(run, 'queue.run'));
    if (run.commit !== candidate) at('queue.run', 'the queue run is not at the queue candidate');
  }
  return problems;
}

const isPlanCheck = (check: string) =>
  check.startsWith('model:') || (planCheckNames as readonly string[]).includes(check);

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
    ...checkObservations(record),
    ...record.findings.flatMap((finding) => checkFinding(record, finding)),
    ...record.demonstrations.flatMap((demonstration) => checkDemonstration(record, demonstration)),
  ];
}

function pendingResults(record: ReviewRecord): Array<{ demonstration?: string; field: string }> {
  return [
    ...(fixProofRequired(record) && record.verification.fixProof === null
      ? [{ field: 'verification.fixProof' }]
      : []),
    ...record.demonstrations.flatMap((demonstration) =>
      (['faultyResult', 'correctedResult'] as const)
        .filter((side) => demonstration[side].status === 'pending')
        .map((side) => ({ demonstration: demonstration.id, field: side })),
    ),
  ];
}

function findingStatus(record: ReviewRecord, finding: Finding) {
  const { disposition } = finding;
  if (disposition.kind !== 'confirmed') return disposition.kind;
  const pending = pendingResults(record).some(
    (item) =>
      item.demonstration !== undefined && disposition.demonstrations.includes(item.demonstration),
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
  const entry = last(record);
  const round = countedRound(record);
  const refreshOf = entry?.refreshOf ?? null;
  return {
    repository: record.repository,
    pullRequest: record.pullRequest,
    scope: record.scope,
    round,
    refreshOf,
    roundIfFindings: refreshOf === null ? round : round + 1,
    originalComparison: record.assignments[0]?.comparison ?? null,
    currentComparison: entry?.comparison ?? null,
    assignments: record.assignments.map((item, index) => ({
      ...item,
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
    evidence.refreshOf === null
      ? `${repository} pull request ${record.pullRequest}, round ${evidence.round}.`
      : `${repository} pull request ${record.pullRequest}, refresh-only of ${evidence.refreshOf} after round ${evidence.round}. If any reviewer reports a finding, this review counts as round ${evidence.roundIfFindings}.`,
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
    : isSha(run.commit)
      ? `the operator run at ${run.commit}`
      : 'the recorded operator run';

function publicSummary(record: ReviewRecord): string {
  const evidence = evidenceOf(record);
  const comparison = evidence.currentComparison;
  const run = record.verification.run;
  return [
    `Review assignment: base ${comparison?.base}, head ${comparison?.head}, depth ${record.plan.verificationDepth}, ${evidence.refreshOf === null ? `round ${evidence.round}` : `refresh-only after round ${evidence.round}`}, ${slots(record)}.`,
    run.kind === 'actions'
      ? `Verification: https://github.com/${repository}/actions/runs/${run.run}/attempts/${run.attempt}`
      : 'Verification: recorded on the private review task.',
    '',
  ].join('\n');
}

type Copy =
  | { readonly kind: 'read'; readonly prose: readonly string[]; readonly body: unknown }
  | { readonly kind: 'unreadable' | 'extra-block' | 'reformatted' };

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
  const source = block.lines.join('\n');
  try {
    const body = JSON.parse(source) as unknown;
    if (source !== JSON.stringify(body, null, 2)) return { kind: 'reformatted' };
    return { kind: 'read', prose: paragraphs(copy), body };
  } catch (error) {
    if (error instanceof SyntaxError) return { kind: 'unreadable' };
    throw error;
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function field(value: unknown, key: string): unknown {
  return isObject(value) && Object.hasOwn(value, key) ? value[key] : undefined;
}

type Listing =
  | { readonly kind: 'listed'; readonly items: ReadonlyMap<string, unknown>; duplicates: string[] }
  | { readonly kind: 'malformed' };

function listing(value: unknown): Listing {
  if (!Array.isArray(value)) return { kind: 'malformed' };
  const items = new Map<string, unknown>();
  const duplicates: string[] = [];
  for (const item of value as unknown[]) {
    const id = field(item, 'id');
    if (typeof id !== 'string') return { kind: 'malformed' };
    if (items.has(id)) duplicates.push(id);
    else items.set(id, item);
  }
  return { kind: 'listed', items, duplicates };
}

function fenceTags(node: unknown): unknown[] {
  if (Array.isArray(node)) return (node as unknown[]).flatMap(fenceTags);
  if (!isObject(node)) return [];
  return [
    ...(node['type'] === 'code' ? [node['lang']] : []),
    ...Object.values(node).flatMap(fenceTags),
  ];
}

function restoreAction(demonstration: Demonstration, delivered: unknown, validated: boolean) {
  if (!validated)
    return 'repair the record before restoring this copy: its results are not validated';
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

const demonstrationFields = [
  'faultyResult',
  'correctedResult',
  'assertion',
  'expected',
  'judgment',
  'faulty',
  'input',
  'command',
] as const;

function compareListed(
  record: ReviewRecord,
  evidence: unknown,
  add: (repair: Omit<Repair, 'copy'>) => void,
  validated: boolean,
) {
  const wanted = evidenceOf(record);
  const known = new Set<string>([
    ...wanted.findings.map((item) => item.id),
    ...wanted.demonstrations.map((item) => item.id),
  ]);
  const findings = listing(field(evidence, 'findings'));
  const demonstrations = listing(field(evidence, 'demonstrations'));
  for (const [name, listed] of [
    ['findings', findings],
    ['demonstrations', demonstrations],
  ] as const) {
    if (listed.kind === 'malformed') {
      add({
        field: `evidence.${name}`,
        problem: 'unreadable',
        action: 'restore the list from the record: every entry needs its id',
      });
      continue;
    }
    for (const id of listed.duplicates)
      add({
        ...(known.has(id) ? (name === 'findings' ? { finding: id } : { demonstration: id }) : {}),
        field: `evidence.${name}`,
        problem: 'unexpected',
        action: 'remove the repeated entry',
      });
    if ([...listed.items.keys()].some((id) => !known.has(id)))
      add({
        field: `evidence.${name}`,
        problem: 'unexpected',
        action: 'remove entries the record does not hold',
      });
    const order = wanted[name].map((item) => item.id);
    if (
      !listed.duplicates.length &&
      listed.items.size === order.length &&
      order.every((id) => listed.items.has(id)) &&
      !isDeepStrictEqual([...listed.items.keys()], order)
    )
      add({
        field: `evidence.${name}`,
        problem: 'differs',
        action: 'restore the entries in the order of the record',
      });
  }
  if (findings.kind === 'listed')
    for (const finding of wanted.findings) {
      const got = findings.items.get(finding.id);
      if (!isDeepStrictEqual(finding, got))
        add({
          finding: finding.id,
          field: 'evidence.findings',
          problem: got === undefined ? 'missing' : 'differs',
          action: 'restore the finding and its disposition from the record',
        });
    }
  if (demonstrations.kind === 'listed')
    for (const demonstration of wanted.demonstrations) {
      const got = demonstrations.items.get(demonstration.id);
      if (isDeepStrictEqual(demonstration, got)) continue;
      const differing =
        got === undefined
          ? []
          : demonstrationFields.filter(
              (key) => !isDeepStrictEqual(demonstration[key], field(got, key)),
            );
      const absent = got === undefined || differing.some((key) => field(got, key) === undefined);
      for (const claim of demonstration.expected)
        add({
          finding: claim.finding,
          demonstration: demonstration.id,
          field: `evidence.demonstrations.${differing.join(',') || (got === undefined ? 'demonstration' : 'other')}`,
          problem: absent ? 'missing' : 'differs',
          action: restoreAction(demonstration, got, validated),
        });
    }
}

function compareCopy(
  record: ReviewRecord,
  role: Role,
  copy: string | undefined,
  validated: boolean,
): Repair[] {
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
  if (parsed.kind === 'reformatted')
    return [
      {
        copy: role,
        field: 'evidence',
        problem: 'differs',
        action:
          'deliver the evidence block exactly as prepared: it is not in the form the prepare command writes',
      },
    ];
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
  if (parsed.kind !== 'read' || !isObject(parsed.body) || !isObject(parsed.body['evidence']))
    return [
      {
        copy: role,
        field: 'copy',
        problem: 'unreadable',
        action: 'deliver the prepared assignment with its evidence block',
      },
    ];
  const repairs: Repair[] = [];
  const add = (repair: Omit<Repair, 'copy'>) => {
    repairs.push({ copy: role, ...repair });
  };
  const delivered = markdownTree(copy);
  if (!isDeepStrictEqual(fenceTags(delivered), [blockTag]))
    add({ field: 'text', problem: 'differs', action: 'restore the evidence fence and its tag' });
  const rendered = renderAssignment(record, role);
  const expectedProse = new Set(paragraphs(rendered));
  const deliveredProse = new Set(parsed.prose.filter(Boolean));
  if ([...expectedProse].some((line) => !deliveredProse.has(line)))
    add({ field: 'text', problem: 'missing', action: 'restore the prepared assignment text' });
  if ([...deliveredProse].some((line) => !expectedProse.has(line)))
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
  const { body } = parsed;
  const evidence = body['evidence'];
  if (Object.keys(body).some((key) => !Object.hasOwn(expected, key)))
    add({ field: 'copy', problem: 'unexpected', action: 'remove fields the record does not hold' });
  for (const key of ['version', 'assignment'] as const)
    if (!isDeepStrictEqual(expected[key], body[key]))
      add({
        field: key,
        problem: body[key] === undefined ? 'missing' : 'differs',
        action:
          key === 'assignment'
            ? "deliver this reviewer's own assignment"
            : 'restore it from the record',
      });
  if (
    Object.keys(isObject(evidence) ? evidence : {}).some(
      (key) => !Object.hasOwn(expected.evidence, key),
    )
  )
    add({
      field: 'evidence',
      problem: 'unexpected',
      action: 'remove fields the record does not hold, such as another current-round report',
    });
  for (const [key, want] of Object.entries(expected.evidence)) {
    if (key === 'findings' || key === 'demonstrations') continue;
    const got = field(evidence, key);
    if (!isDeepStrictEqual(want, got))
      add({
        field: `evidence.${key}`,
        problem: got === undefined ? 'missing' : 'differs',
        action: 'restore it from the record',
      });
  }
  compareListed(record, evidence, add, validated);
  if (!repairs.length && !isDeepStrictEqual(expected, body))
    add({ field: 'copy', problem: 'differs', action: 'deliver the prepared assignment unchanged' });
  if (!repairs.length && !isDeepStrictEqual(delivered, markdownTree(rendered)))
    add({
      field: 'text',
      problem: 'differs',
      action:
        'deliver the prepared assignment unchanged: its Markdown differs from the prepared one',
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
    (problem) =>
      problem.finding !== undefined &&
      problem.demonstration === undefined &&
      problem.field === 'disposition.demonstrations',
  ).length;
  const omitted = problems.length
    ? []
    : repairs.filter(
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
  if (!clean) throw new AssignmentError('Run this from a clean checkout of protected main');
}

function succeeds(run: () => unknown) {
  try {
    run();
    return true;
  } catch {
    return false;
  }
}

const isCommit = (cwd: string, sha: string) =>
  succeeds(() => {
    if (git(cwd, 'cat-file', '-t', sha) !== 'commit') throw new Error('not a commit');
  });

const isAncestor = (cwd: string, ancestor: string, descendant: string) =>
  succeeds(() => git(cwd, 'merge-base', '--is-ancestor', ancestor, descendant));

const firstParent = (cwd: string, sha: string) => {
  try {
    return git(cwd, 'rev-parse', `${sha}^1`);
  } catch {
    return undefined;
  }
};

function checkQueue(
  cwd: string,
  record: ReviewRecord,
  missing: (field: string, sha: string) => boolean,
) {
  const comparison = current(record);
  if (!record.queue || !comparison) return [];
  const { candidate, queueBase } = record.queue;
  if (missing('queue.candidate', candidate) || missing('queue.queueBase', queueBase)) return [];
  const problems: Problem[] = [];
  if (firstParent(cwd, candidate) !== queueBase)
    problems.push({
      field: 'queue.queueBase',
      problem: 'is not the parent of the queue candidate',
    });
  if (!isAncestor(cwd, comparison.base, queueBase))
    problems.push({ field: 'queue.queueBase', problem: 'is behind the current comparison base' });
  if (problems.length) return problems;
  const args = ['candidate', cwd, comparison.base, comparison.head, queueBase, candidate];
  let carried = false;
  try {
    const result = compareReviewPlans(args);
    carried = 'eligible' in result && result.eligible;
  } catch {
    carried = false;
  }
  if (!carried)
    problems.push({
      field: 'queue.candidate',
      problem:
        'the protected candidate comparison does not carry the reviewed change to this candidate',
    });
  return problems;
}

function checkPlanAndProof(cwd: string, record: ReviewRecord): Problem[] {
  const comparison = current(record);
  if (!comparison) return [];
  const problems: Problem[] = [];
  let protectedPlan: unknown;
  try {
    protectedPlan = planChange({ repo: cwd, base: comparison.base, head: comparison.head });
  } catch {
    protectedPlan = undefined;
  }
  if (!isDeepStrictEqual(protectedPlan, record.plan))
    problems.push({
      field: 'plan',
      problem: "differs from the protected planner's plan for the current comparison",
    });
  const proof = record.verification.fixProof;
  if (proof && fixProofRequired(record)) {
    const request = {
      cwd,
      base: comparison.base,
      head: comparison.head,
      comparison: `${comparison.mergeBase}..${comparison.head}`,
    };
    if (!succeeds(() => requireReviewFixProof(request, JSON.stringify(proof))))
      problems.push({
        field: 'verification.fixProof',
        problem: 'does not satisfy the fix-proof obligation for the current comparison',
      });
  }
  return problems;
}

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
    const field = `assignments[${index}].refreshOf`;
    if (entry.refreshOf === null || missing(field, entry.refreshOf)) return;
    const { base, head: refreshed } = entry.comparison;
    if (mainMergeProblem(cwd, base, refreshed, entry.refreshOf ?? '') !== undefined)
      problems.push({
        field,
        problem:
          'the refreshed head adds more than clean merges of the current main: assign a counted round',
      });
  });
  for (const demonstration of record.demonstrations) {
    const at = (field: string, problem: string) =>
      problems.push({ demonstration: demonstration.id, field, problem });
    const { faulty } = demonstration;
    const faultyCommit = faulty.kind === 'revision' ? faulty.commit : faulty.of;
    const fetched = (['faultyResult', 'correctedResult'] as const).every((side) => {
      const result = demonstration[side];
      return (
        result.status !== 'observed' ||
        !missing(`demonstrations.${demonstration.id}.${side}.run`, result.run.commit)
      );
    });
    if (!missing(`demonstrations.${demonstration.id}.faulty`, faultyCommit)) {
      const corrected = demonstration.correctedResult;
      if (!isAncestor(cwd, faultyCommit, head.head))
        at('faulty', 'is not in the history of the current head');
      else if (faulty.kind === 'reversal' && isAncestor(cwd, faultyCommit, head.mergeBase))
        at('faulty', 'the reversed commit is not part of this change');
      else if (
        fetched &&
        corrected.status === 'observed' &&
        (!isAncestor(cwd, faultyCommit, corrected.run.commit) ||
          (faulty.kind === 'revision' && faultyCommit === corrected.run.commit))
      )
        at('faulty', 'is not in the history of the commit the corrected result ran on');
    }
  }
  missing('verification.run', record.verification.run.commit);
  problems.push(...checkQueue(cwd, record, missing));
  if (!problems.length) problems.push(...checkPlanAndProof(cwd, record));
  return problems;
}

function recordProblems(cwd: string, record: ReviewRecord) {
  const problems = checkRecord(record);
  return problems.length ? problems : checkCommits(cwd, record);
}

function checkCopies(cwd: string, record: ReviewRecord, copies: ReadonlyMap<Role, string>) {
  const problems = recordProblems(cwd, record);
  const repairs = [
    ...record.reviewers.flatMap((reviewer) =>
      compareCopy(record, reviewer.role, copies.get(reviewer.role), !problems.length),
    ),
    ...[...copies.keys()]
      .filter((role) => !record.reviewers.some((reviewer) => reviewer.role === role))
      .map(
        (role): Repair => ({
          copy: role,
          field: 'copy',
          problem: 'unexpected',
          action: 'this role has no assignment in the record',
        }),
      ),
  ];
  return summarize(record, problems, repairs);
}

function read(path: string, name: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    throw new AssignmentError(`Could not read ${name}`);
  }
}

function usage(): never {
  throw new AssignmentError(
    'Usage: review-assignment.ts prepare <record.json> <output-directory> | check <record.json> <role>=<delivered-copy> ...',
  );
}

const isRole = (value: string): value is Role => (roles as readonly string[]).includes(value);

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
  const copies = new Map<Role, string>();
  for (const argument of rest) {
    const at = argument.indexOf('=');
    const role = argument.slice(0, at);
    if (at < 1 || !isRole(role) || copies.has(role)) usage();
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
      error instanceof AssignmentError
        ? error.message
        : 'The command stopped on an unexpected error. Check the record and the checkout, then run it again.',
    );
    process.exitCode = 1;
  }
}
