import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readLiveComparison } from './emergency-evidence.ts';
import { fullSha, positiveId } from './review-decision.ts';
import { readEnforcement } from './review-enforcement.ts';
import { reason } from './review-judgment.ts';

export type Judgment = {
  readonly pullRequest: number;
  readonly base: string;
  readonly head: string;
  readonly runAttempt: number;
};

function required(key: string) {
  const value = process.env[key];
  if (!value) throw new Error('Missing ' + key);
  return value;
}

export function parseJudgment(text: string | undefined): Judgment {
  if (!text) throw new Error('The protected review policy has not passed for this admission');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('The review judgment is not valid JSON');
  }
  const keys =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? Object.keys(value).sort().join()
      : '';
  const judgment = value as Record<string, unknown>;
  if (
    keys !== 'base,head,pullRequest,runAttempt' ||
    !positiveId(judgment.pullRequest) ||
    !fullSha(judgment.base) ||
    !fullSha(judgment.head) ||
    !positiveId(judgment.runAttempt)
  )
    throw new Error('The review judgment is incomplete or invalid');
  return judgment as Judgment;
}

function gate() {
  if (readEnforcement(process.cwd()) === 'advisory')
    return 'Review enforcement is advisory, so queue entry does not wait for a passing judgment';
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
  const live = readLiveComparison(required('GITHUB_REPOSITORY'), pullRequest);
  if (live.merged) throw new Error(`PR ${pullRequest} has already merged`);
  if (live.head !== head) throw new Error(`PR ${pullRequest} moved from ${head} to ${live.head}`);
  if (live.main !== base) throw new Error(`Main moved from ${base} to ${live.main}`);
  return `Queue entry requested for PR ${pullRequest} after a passing review judgment of ${base}..${head}`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const summary = required('GITHUB_STEP_SUMMARY');
  try {
    const line = gate();
    appendFileSync(summary, line + '.\n');
    appendFileSync(required('GITHUB_OUTPUT'), 'enqueue=true\n');
  } catch (error) {
    appendFileSync(summary, 'Queue entry not requested: ' + reason(error) + '.\n');
    process.stderr.write(reason(error) + '\n');
    process.exitCode = 1;
  }
}
