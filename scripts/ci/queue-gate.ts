import { appendFileSync } from 'node:fs';
import { fullSha, positiveId } from './review-decision.ts';
import { readEnforcement } from './review-enforcement.ts';
import { reason } from './review-git.ts';
import { confirmAdmission, type ReviewEvidence } from './review-judgment.ts';
import { fieldOf } from './unknown-fields.ts';

export type Judgment = {
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
  readonly runAttempt: number;
  readonly evidence: ReviewEvidence;
};

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

function keys(value: unknown) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.keys(value).sort().join()
    : '';
}

function validEvidence(value: unknown): value is ReviewEvidence {
  if (keys(value) !== 'digest,exception,record') return false;
  const record = fieldOf(value, 'record');
  const exception = fieldOf(value, 'exception');
  const digest = fieldOf(value, 'digest');
  const hasRun = (run: unknown) =>
    positiveId(fieldOf(run, 'id')) && positiveId(fieldOf(run, 'sequence'));
  return (
    typeof digest === 'string' &&
    /^[a-f0-9]{64}$/.test(digest) &&
    (record !== null || exception !== null) &&
    (record === null ||
      (keys(record) === 'actor,base,id,sequence' &&
        hasRun(record) &&
        typeof fieldOf(record, 'actor') === 'string' &&
        fullSha(fieldOf(record, 'base')))) &&
    (exception === null || (keys(exception) === 'id,sequence' && hasRun(exception)))
  );
}

export function parseJudgment(text: string | undefined): Judgment {
  if (!text) throw new Error('The protected review policy has not passed for this admission');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('The review judgment is not valid JSON');
  }
  const judgment = value as Record<string, unknown>;
  if (
    keys(value) !== 'base,evidence,head,pullRequest,runAttempt' ||
    !validEvidence(judgment.evidence) ||
    !positiveId(judgment.pullRequest) ||
    !fullSha(judgment.base) ||
    !fullSha(judgment.head) ||
    !positiveId(judgment.runAttempt)
  )
    throw new Error('The review judgment is incomplete or invalid');
  return judgment as Judgment;
}

async function gate() {
  if (readEnforcement(process.cwd()) === 'advisory')
    return {
      summary:
        'Review enforcement is advisory, so queue entry does not wait for a passing judgment',
      confirmation: 'advisory',
    };
  if (required('GITHUB_REF') !== 'refs/heads/main')
    throw new Error('Queue entry is checked only on main');
  const pullRequest = Number(required('QUEUE_PULL_REQUEST'));
  const head = required('QUEUE_HEAD');
  const base = required('GITHUB_SHA');
  const judgment = parseJudgment(process.env.QUEUE_JUDGMENT);
  if (judgment.pullRequest !== pullRequest)
    throw new Error(`The review judgment covers PR ${judgment.pullRequest}, not PR ${pullRequest}`);
  if (judgment.runAttempt !== Number(required('GITHUB_RUN_ATTEMPT')))
    throw new Error('The review judgment comes from another attempt of this run');
  if (judgment.head !== head || judgment.base !== base)
    throw new Error(
      `The review judgment covers ${judgment.base}..${judgment.head}, not the requested ${base}..${head}`,
    );
  const confirmation = await confirmAdmission(
    {
      cwd: process.cwd(),
      repo: required('GITHUB_REPOSITORY'),
      policy: base,
      pullRequest,
      head,
      base,
      candidate: undefined,
    },
    judgment.evidence,
    required('GITHUB_TRIGGERING_ACTOR'),
  );
  return {
    summary: `Queue entry requested for PR ${pullRequest} after a passing review judgment of ${base}..${head}`,
    confirmation: JSON.stringify({
      pullRequest,
      base,
      head,
      runAttempt: judgment.runAttempt,
      ...confirmation,
    }),
  };
}

if (import.meta.main) {
  const summary = required('GITHUB_STEP_SUMMARY');
  try {
    const { summary: line, confirmation } = await gate();
    appendFileSync(summary, line + '.\n');
    appendFileSync(required('GITHUB_OUTPUT'), `enqueue=true\nconfirmation=${confirmation}\n`);
  } catch (error) {
    appendFileSync(summary, 'Queue entry not requested: ' + reason(error) + '.\n');
    process.stderr.write(reason(error) + '\n');
    process.exitCode = 1;
  }
}
