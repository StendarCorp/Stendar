import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'js-yaml';

import { mainMergeProblem } from './main-refresh.ts';
import { checkMoneyPath } from './money-path.ts';
import { reviewGitText } from './review-git.ts';
import { readStaticChecks, WORKFLOW_PATH, type LeftToGitHub } from './run-static-checks.ts';
import { fieldOf } from './unknown-fields.ts';
import type { ChangeEvidence } from './verify-change.ts';

export type LocalCheck = Exclude<keyof ChangeEvidence, 'summary'>;

interface GitHubJob {
  readonly job: string;
  readonly when?: string;
  readonly requiredCheck?: string;
  readonly env?: Readonly<Record<string, unknown>>;
  readonly step?: {
    readonly name: string;
    readonly env?: Readonly<Record<string, unknown>>;
  } & ({ readonly run: string } | { readonly runLine: string });
}

const onPullRequestAndQueue =
  "github.event_name == 'pull_request' || github.event_name == 'merge_group'";
const inQueue =
  "${{ !cancelled() && (github.event_name == 'merge_group' || needs.scope.result == 'success') }}";

const staticJob = { job: 'pull-request-static', when: onPullRequestAndQueue };

const integrationJob: GitHubJob = {
  job: 'integration-test',
  when: inQueue,
  env: { VITEST_MAX_WORKERS: 2, STENDAR_TEST_LANE: 'ubuntu-latest' },
  step: {
    name: 'Run integration contracts and mock money paths',
    run: 'corepack pnpm turbo run test:integration --only -- --shard=${{ matrix.shard }}/${{ strategy.job-total }}',
  },
};

export const repeatedOnGitHub: Readonly<Record<LocalCheck, readonly GitHubJob[] | 'local-only'>> = {
  featureVerification: 'local-only',
  fixProof: 'local-only',
  authoredFiles: 'local-only',
  typeAwareLint: 'local-only',
  advisedCommands: 'local-only',
  scriptTests: [integrationJob],
  integration: [integrationJob],
  format: [
    {
      ...staticJob,
      step: {
        name: 'Format workspace',
        run: 'node scripts/ci/select-scope.ts --check format',
      },
    },
  ],
  lint: [
    {
      ...staticJob,
      step: { name: 'Lint workspace', run: 'node scripts/ci/select-scope.ts --check lint' },
    },
  ],
  typecheck: [
    {
      ...staticJob,
      step: {
        name: 'Typecheck affected packages',
        run: 'node scripts/ci/select-scope.ts --turbo typecheck',
        env: {
          CI_AFFECTED: '${{ steps.scope.outputs.affected }}',
          CI_PACKAGES: '${{ steps.scope.outputs.packages }}',
        },
      },
    },
  ],
  logErrorNames: [
    {
      ...staticJob,
      step: {
        name: 'Check the generated daemon log error names',
        run: 'corepack pnpm check:log-error-names',
      },
    },
  ],
  staticChecks: [
    staticJob,
    { job: 'secret-scan', requiredCheck: 'Secret scan (gitleaks)' },
    {
      job: 'review-plan',
      when: onPullRequestAndQueue,
      step: {
        name: 'Verify the models in the protected plan',
        runLine:
          'node scripts/ci/run-planned-models.ts "$TURBO_SCM_BASE" "$TURBO_SCM_HEAD" "$plan"',
      },
    },
  ],
  verifier: [
    {
      job: 'verify-stendar',
      when: inQueue,
      step: {
        name: 'Verify Stendar end states',
        env: { STENDAR_VERIFY_EVIDENCE_DIR: '${{ runner.temp }}/stendar-verifier-evidence' },
        runLine:
          'bash .agents/skills/verify-stendar/helpers/verify-stendar.sh --gate >"$helper_output" 2>&1',
      },
    },
  ],
};

const sameFields = (actual: unknown, expected: Readonly<Record<string, unknown>> = {}) => {
  const sorted = (fields: object) =>
    JSON.stringify(Object.entries(fields).sort(([left], [right]) => left.localeCompare(right)));
  return sorted(typeof actual === 'object' && actual !== null ? actual : {}) === sorted(expected);
};

function stepRepeats(steps: unknown, { name, env, ...script }: NonNullable<GitHubJob['step']>) {
  const named = Array.isArray(steps)
    ? steps.filter((step: unknown) => fieldOf(step, 'name') === name)
    : [];
  const step: unknown = named.length === 1 ? named[0] : undefined;
  const run = fieldOf(step, 'run');
  return (
    typeof step === 'object' &&
    step !== null &&
    typeof run === 'string' &&
    Object.keys(step).every((key) => ['id', 'name', 'run', 'shell', 'env'].includes(key)) &&
    (fieldOf(step, 'shell') ?? 'bash') === 'bash' &&
    sameFields(fieldOf(step, 'env'), env) &&
    ('run' in script
      ? run.trim() === script.run
      : run.split('\n').some((line) => line.trim() === script.runLine))
  );
}

function missingRepeat(workflow: unknown, repeat: GitHubJob): string | undefined {
  const jobs = fieldOf(workflow, 'jobs');
  const job = fieldOf(jobs, repeat.job);
  const needed = fieldOf(fieldOf(jobs, 'pull-request-checks'), 'needs');
  const required = repeat.requiredCheck
    ? fieldOf(job, 'name') === repeat.requiredCheck
    : Array.isArray(needed) && needed.includes(repeat.job);
  if (!required) return `${WORKFLOW_PATH} does not require the ${repeat.job} job`;
  if (
    fieldOf(job, 'if') !== repeat.when ||
    fieldOf(job, 'continue-on-error') !== undefined ||
    fieldOf(job, 'defaults') !== undefined ||
    fieldOf(workflow, 'defaults') !== undefined ||
    !sameFields(fieldOf(job, 'env'), repeat.env)
  )
    return `${WORKFLOW_PATH} changes when or how the ${repeat.job} job runs`;
  if (repeat.step && !stepRepeats(fieldOf(job, 'steps'), repeat.step))
    return `${WORKFLOW_PATH} no longer repeats "${repeat.step.name}" in the ${repeat.job} job`;
  return undefined;
}

export function repeatProblem(cwd: string): string | undefined {
  const workflow: unknown = load(readFileSync(join(cwd, WORKFLOW_PATH), 'utf8'));
  for (const repeats of Object.values(repeatedOnGitHub)) {
    if (repeats === 'local-only') continue;
    for (const repeat of repeats) {
      const problem = missingRepeat(workflow, repeat);
      if (problem) return problem;
    }
  }
  readStaticChecks(cwd);
  return undefined;
}

interface RefreshedChange {
  readonly cwd: string;
  readonly base: string;
  readonly head: string;
  readonly reviewedHead: string;
  readonly exercisesMoneyFlow: boolean;
}

function repeatLocallyBecause({
  cwd,
  base,
  head,
  reviewedHead,
  exercisesMoneyFlow,
}: RefreshedChange): string | undefined {
  const reviewed = reviewGitText(
    cwd,
    'rev-parse',
    '--verify',
    '--end-of-options',
    `${reviewedHead}^{commit}`,
  ).trim();
  const merges = mainMergeProblem(cwd, base, head, reviewed);
  if (merges) return merges;
  const [touch] = checkMoneyPath({ cwd, base, head });
  if (touch) return `${touch.file} touches the ${touch.kinds.join(' and ')} module ${touch.module}`;
  if (exercisesMoneyFlow) return 'The change can alter what the exchange money flow tests exercise';
  return repeatProblem(cwd);
}

export interface Refresh {
  readonly reviewedHead: string;
  readonly repeatedLocallyBecause: string | null;
}

export function readRefresh(change: RefreshedChange): Refresh {
  const { reviewedHead } = change;
  try {
    return { reviewedHead, repeatedLocallyBecause: repeatLocallyBecause(change) ?? null };
  } catch (error) {
    return {
      reviewedHead,
      repeatedLocallyBecause: error instanceof Error ? error.message : String(error),
    };
  }
}

export function repeatLeftToGitHub(check: LocalCheck, refresh: Refresh | null): LeftToGitHub[] {
  const repeats = repeatedOnGitHub[check];
  if (!refresh || refresh.repeatedLocallyBecause !== null || repeats === 'local-only') return [];
  return [
    {
      check,
      jobs: repeats.map(({ job }) => job),
      because: `the change since ${refresh.reviewedHead} only merges main`,
    },
  ];
}
