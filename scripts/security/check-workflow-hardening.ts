#!/usr/bin/env node

import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import process from 'node:process';

import {
  type MatchingFile,
  type YamlMapping,
  isMapping,
  parseYaml,
  readMatchingFiles,
  reportViolations,
} from './yaml-config.ts';

const privilegedTriggers = new Set(['pull_request_target', 'workflow_run']);
export const outsideTextTriggers = new Set([
  'issues',
  'issue_comment',
  'discussion',
  'discussion_comment',
  'pull_request_review',
  'pull_request_review_comment',
]);
const grantableAccess = new Set(['read', 'none']);
const mainBranchCondition = "github.ref == 'refs/heads/main'";
const cacheAction = 'actions/cache@';
const cacheSaveAction = 'actions/cache/save@';
const checkoutAction = 'actions/checkout@';
const mainOnlyCacheFix = `restore with actions/cache/restore and save with actions/cache/save under if: ${mainBranchCondition}`;
const noSecretsFix =
  'remove the reference, because only the stable release publish job and the merge queue token step read their protected environment secrets';
const gitleaksScan =
  /(?:^|[\s;&|(])(?:[^\s;&|()]*\/)?gitleaks\s+(?:git|dir|directory|file|detect|protect|stdin)\b.*$/gm;
const directoryScan =
  /gitleaks\s+(?:dir|directory|file)\b|gitleaks\s+detect\b.*\s--no-git(?=\s|=|$)/;
const fullRedaction = /\s--redact(?:=100)?(?=\s|$)/;
const ignoresAllowMarkers = /\s--ignore-gitleaks-allow(?=\s|$)/;
const secretsContext = /\bsecrets\b/i;
const expressionOpen = '${{';
const expressionClose = '}}';

type ReleasePublishJob = {
  readonly kind: 'release-publish';
  readonly job: string;
  readonly environment: string | undefined;
};
type MergeQueueJob = {
  readonly kind: 'merge-queue';
  readonly job: string;
  readonly admission: string;
  readonly gate: string;
  readonly environment: string;
};
type PrivilegedJob = ReleasePublishJob | MergeQueueJob;

const privilegedJobs = new Map<string, PrivilegedJob>([
  ['nightly.yml', { kind: 'release-publish', job: 'publish', environment: undefined }],
  ['release.yml', { kind: 'release-publish', job: 'publish', environment: 'stable-release' }],
  [
    'merge-queue.yml',
    {
      kind: 'merge-queue',
      job: 'enqueue',
      admission: 'admit',
      gate: 'gate',
      environment: 'merge-queue',
    },
  ],
]);
const releaseWriteScopes = new Set(['contents', 'id-token', 'attestations']);
const releaseTriggers = new Set(['schedule', 'workflow_dispatch', 'push']);
const releasePublishActions = ['actions/download-artifact@', 'actions/attest-build-provenance@'];
const publishShell = 'bash';
const shellVariable = /\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/g;
const shellSyntax = /[$`;&|<>()\\]/;
const unescapedSubstitution = /\$|(?<!\\)`/;
const publishCommand = /^(?:set -euo pipefail|cd |sha256sum |gh release create |[a-z_][a-z0-9_]*=)/;
const notesHeredoc = /^cat > "\$RUNNER_TEMP\/[\w.-]+" <<([A-Z]+)$/;
const publishCommandFix =
  'a job with write access runs only set, cd, lowercase assignments, sha256sum, a cat heredoc of release notes, and gh release create, with no command substitution, pipe, redirection, or command list';
const queueTrigger = 'workflow_dispatch';
const actionSha = /^[0-9a-f]{40}$/;

export function actionPin(manifest: unknown, name: string): string {
  const entry = isMapping(manifest) ? manifest[name] : undefined;
  if (!isMapping(entry)) {
    throw new Error(`scripts/security/workflow-actions.json has no entry for ${name}`);
  }
  if (typeof entry.sha !== 'string' || !actionSha.test(entry.sha)) {
    throw new Error(
      `scripts/security/workflow-actions.json pins ${name} to ${JSON.stringify(entry.sha)}, not a full lowercase 40-character commit SHA`,
    );
  }
  return `${name}@${entry.sha}`;
}

function pinnedAction(name: string): string {
  const manifest: unknown = JSON.parse(
    readFileSync(new URL('./workflow-actions.json', import.meta.url), 'utf8'),
  );
  return actionPin(manifest, name);
}

const tokenAction = 'actions/create-github-app-token';
const tokenCredentials = new Set(['app-id', 'private-key']);
const confirmationRun = Symbol('read-only queue confirmation');
const confirmationDigest = 'c84bfe552ae7ad64eb95736cc24c23d45a11e03a2f1c9f6726b0f9847777787b';
const enqueueRun = `set -euo pipefail
gh api graphql -f query='mutation($pullRequest: ID!, $head: GitObjectID!) { enqueuePullRequest(input: {pullRequestId: $pullRequest, expectedHeadOid: $head}) { mergeQueueEntry { position } } }' -f pullRequest="$QUEUE_PULL_REQUEST_ID" -f head="$QUEUE_HEAD"`;
const queueLabels = new Set(['name', 'timeout-minutes']);
const queueShapeFix =
  'the enqueue job needs admit and gate, runs on main unless cancelled, in the same run attempt and only when the gate succeeds and asks for entry, on ubuntu-24.04 in its environment with read access only to contents, actions, pull requests, checks and statuses, and runs only the pinned token action, the pinned read-only confirmation with the job token, and the one enqueue script with the App token, QUEUE_PULL_REQUEST_ID and QUEUE_HEAD';
const admitShapeFix =
  'the admit job runs on main on ubuntu-24.04 with read access to contents, pull requests, checks and statuses, outputs only the pull request id from its admit step and the run attempt, and runs only the job clock, checkout and setup-node at their manifest SHAs, the admission script with GH_TOKEN, QUEUE_PULL_REQUEST and QUEUE_HEAD, and the time budget';

function admitJob(): YamlMapping {
  return {
    if: mainBranchCondition,
    'runs-on': 'ubuntu-24.04',
    permissions: { contents: 'read', 'pull-requests': 'read', checks: 'read', statuses: 'read' },
    outputs: {
      'pull-request-id': '${{ steps.admit.outputs.pull-request-id }}',
      'run-attempt': '${{ github.run_attempt }}',
    },
    steps: [
      { run: 'echo "STENDAR_JOB_STARTED_AT=$(date +%s)" >> "$GITHUB_ENV"' },
      { uses: pinnedAction('actions/checkout'), with: { 'persist-credentials': false } },
      { uses: pinnedAction('actions/setup-node'), with: { 'node-version-file': '.nvmrc' } },
      {
        id: 'admit',
        env: {
          GH_TOKEN: '${{ github.token }}',
          QUEUE_PULL_REQUEST: '${{ inputs.pull-request }}',
          QUEUE_HEAD: '${{ inputs.head }}',
        },
        run: 'node scripts/ci/queue-admission.ts',
      },
      { run: 'node scripts/ci/job-time-budget.ts 5' },
    ],
  };
}

const gateShapeFix =
  'the gate job needs admit and judge-review, runs on main unless cancelled and only after admit succeeds, on ubuntu-24.04 with no environment and read access to contents, actions, pull requests, checks and statuses, outputs only enqueue and confirmation from its gate step, and runs only the job clock, checkout and setup-node at their manifest SHAs, the queue gate script with GH_TOKEN, QUEUE_PULL_REQUEST, QUEUE_HEAD and QUEUE_JUDGMENT, and the time budget';

function gateJob(): YamlMapping {
  return {
    needs: ['admit', 'judge-review'],
    if: `!cancelled() && ${mainBranchCondition} && needs.admit.result == 'success'`,
    'runs-on': 'ubuntu-24.04',
    permissions: {
      contents: 'read',
      actions: 'read',
      'pull-requests': 'read',
      checks: 'read',
      statuses: 'read',
    },
    outputs: {
      enqueue: '${{ steps.gate.outputs.enqueue }}',
      confirmation: '${{ steps.gate.outputs.confirmation }}',
    },
    steps: [
      { run: 'echo "STENDAR_JOB_STARTED_AT=$(date +%s)" >> "$GITHUB_ENV"' },
      { uses: pinnedAction('actions/checkout'), with: { 'persist-credentials': false } },
      { uses: pinnedAction('actions/setup-node'), with: { 'node-version-file': '.nvmrc' } },
      {
        id: 'gate',
        env: {
          GH_TOKEN: '${{ github.token }}',
          QUEUE_PULL_REQUEST: '${{ inputs.pull-request }}',
          QUEUE_HEAD: '${{ inputs.head }}',
          QUEUE_JUDGMENT: '${{ needs.judge-review.outputs.judgment }}',
        },
        run: 'node scripts/ci/queue-gate.ts',
      },
      { run: 'node scripts/ci/job-time-budget.ts 5' },
    ],
  };
}

function enqueueJob(environment: string): YamlMapping {
  return {
    needs: ['admit', 'gate'],
    if: `!cancelled() && ${mainBranchCondition} && needs.admit.outputs.run-attempt == github.run_attempt && needs.gate.result == 'success' && needs.gate.outputs.enqueue == 'true'`,
    'runs-on': 'ubuntu-24.04',
    environment,
    permissions: {
      contents: 'read',
      actions: 'read',
      'pull-requests': 'read',
      checks: 'read',
      statuses: 'read',
    },
    steps: [
      {
        id: 'token',
        uses: pinnedAction(tokenAction),
        with: {
          'app-id': '${{ secrets.QUEUE_APP_ID }}',
          'private-key': '${{ secrets.QUEUE_APP_PRIVATE_KEY }}',
          'permission-contents': 'write',
          'permission-merge-queues': 'write',
          'permission-pull-requests': 'write',
        },
      },
      {
        env: {
          GH_TOKEN: '${{ github.token }}',
          QUEUE_PULL_REQUEST: '${{ inputs.pull-request }}',
          QUEUE_PULL_REQUEST_ID: '${{ needs.admit.outputs.pull-request-id }}',
          QUEUE_HEAD: '${{ inputs.head }}',
          QUEUE_CONFIRMATION: '${{ needs.gate.outputs.confirmation }}',
        },
        run: confirmationRun,
      },
      {
        env: {
          GH_TOKEN: '${{ steps.token.outputs.token }}',
          QUEUE_PULL_REQUEST_ID: '${{ needs.admit.outputs.pull-request-id }}',
          QUEUE_HEAD: '${{ inputs.head }}',
        },
        run: enqueueRun,
      },
    ],
  };
}

type PrivilegedLimits = {
  readonly holder: string;
  readonly variables: RegExp;
  readonly variableNames: string;
};

const releaseLimits: PrivilegedLimits = {
  holder: 'a job with write access',
  variables: /^(?:GH_TOKEN|RELEASE_[A-Z_]+)$/,
  variableNames: 'GH_TOKEN and RELEASE_',
};
const queueLimits: PrivilegedLimits = {
  holder: 'the merge queue job',
  variables: /^(?:GH_TOKEN|QUEUE_[A-Z_]+)$/,
  variableNames: 'GH_TOKEN and QUEUE_',
};

function triggerNames(on: unknown): string[] {
  if (typeof on === 'string') return [on];
  if (Array.isArray(on)) {
    const names: readonly unknown[] = on;
    return names.filter((name): name is string => typeof name === 'string');
  }
  if (isMapping(on)) return Object.keys(on);
  return [];
}

function permissionViolations(
  permissions: unknown,
  where: string,
  writableScopes: ReadonlySet<string> = new Set(),
): string[] {
  if (permissions === undefined) {
    return [`${where} declares no permissions; set read or none scopes, or {} when it needs none`];
  }
  if (!isMapping(permissions)) {
    return [
      `${where} sets permissions to ${JSON.stringify(permissions)}; use a mapping of read or none scopes, or {}`,
    ];
  }
  return Object.entries(permissions)
    .filter(
      ([scope, access]) =>
        !(typeof access === 'string' && grantableAccess.has(access)) &&
        !(access === 'write' && writableScopes.has(scope)),
    )
    .map(
      ([scope, access]) =>
        `${where} grants ${scope}: ${JSON.stringify(access)}; grant only read or none`,
    );
}

function expressionEnd(text: string, start: number): number {
  let quoted = false;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "'") {
      if (quoted && text[index + 1] === "'") index += 1;
      else quoted = !quoted;
    } else if (!quoted && text.startsWith(expressionClose, index)) {
      return index;
    }
  }
  return text.length;
}

function stringExpressions(text: string): string[] {
  const bodies: string[] = [];
  let open = text.indexOf(expressionOpen);
  while (open >= 0) {
    const start = open + expressionOpen.length;
    const end = expressionEnd(text, start);
    bodies.push(text.slice(start, end));
    open = text.indexOf(expressionOpen, end);
  }
  return bodies;
}

function expressionBodies(value: unknown): string[] {
  if (typeof value === 'string') return stringExpressions(value);
  if (Array.isArray(value)) {
    const items: readonly unknown[] = value;
    return items.flatMap(expressionBodies);
  }
  if (isMapping(value)) {
    return Object.entries(value).flatMap(([key, entry]) => [
      ...stringExpressions(key),
      ...(key === 'if' && typeof entry === 'string' && !entry.includes('${{')
        ? [entry]
        : expressionBodies(entry)),
    ]);
  }
  return [];
}

function conditionBody(condition: unknown): string {
  if (typeof condition !== 'string') return '';
  const wrapped = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(condition);
  return (wrapped ? (wrapped[1] ?? '') : condition).trim();
}

function limitsToMain(condition: unknown): boolean {
  const body = conditionBody(condition);
  if (body.includes('||')) return false;
  return body.split('&&').some((part) => part.trim() === mainBranchCondition);
}

function stepViolations(step: unknown, jobCondition: unknown, where: string): string[] {
  if (!isMapping(step)) return [];
  const violations: string[] = [];
  const uses = typeof step.uses === 'string' ? step.uses.toLowerCase() : '';
  if (uses.startsWith(cacheAction)) {
    violations.push(
      `${where} uses actions/cache, which saves a cache on every ref; ${mainOnlyCacheFix}`,
    );
  }
  if (isMapping(step.with) && 'cache' in step.with) {
    violations.push(
      `${where} sets with.cache, which saves a cache on every ref; ${mainOnlyCacheFix}`,
    );
  }
  const persistCredentials = isMapping(step.with) ? step.with['persist-credentials'] : undefined;
  if (uses.startsWith(checkoutAction) && persistCredentials !== false) {
    violations.push(
      `${where} leaves the job token in .git/config for later steps to read; set with.persist-credentials: false`,
    );
  }
  if (uses.startsWith(cacheSaveAction) && !limitsToMain(step.if) && !limitsToMain(jobCondition)) {
    violations.push(`${where} saves a cache off main; add if: ${mainBranchCondition}`);
  }
  if (typeof step.run === 'string') {
    for (const [command] of step.run.replace(/\\\n/g, ' ').matchAll(gitleaksScan)) {
      if (!fullRedaction.test(command)) {
        violations.push(
          `${where} runs gitleaks without full redaction; add --redact so the log never shows a matched value`,
        );
      }
      if (!ignoresAllowMarkers.test(command)) {
        violations.push(
          `${where} runs gitleaks without --ignore-gitleaks-allow; add it so an inline allow marker cannot hide a finding`,
        );
      }
      if (directoryScan.test(command)) {
        violations.push(
          `${where} runs a gitleaks directory scan, which passes when gitleaks cannot read a file; scan files through node scripts/security/check-gitleaks-coverage.ts, which plants a token in each file and fails when one is not read`,
        );
      }
    }
  }
  return violations;
}

function readsSecrets(value: unknown): boolean {
  return expressionBodies(value).some((body) => secretsContext.test(body));
}

function environmentName(environment: unknown): unknown {
  return isMapping(environment) ? environment.name : environment;
}

const shellLabel = (shell: unknown): string => {
  if (typeof shell === 'string') return shell;
  if (Array.isArray(shell))
    return shell
      .map((item) => (item === null || item === undefined ? '' : shellLabel(item)))
      .join(',');
  if (typeof shell === 'number' || typeof shell === 'boolean' || typeof shell === 'bigint')
    return String(shell);
  if (shell === null || shell === undefined) return String(shell);
  return '[object Object]';
};

function defaultShell(container: YamlMapping): unknown {
  if (!isMapping(container.defaults)) return undefined;
  const run = container.defaults.run;
  return isMapping(run) ? run.shell : undefined;
}

function variableViolations(env: unknown, where: string, limits: PrivilegedLimits): string[] {
  if (env !== undefined && !isMapping(env)) {
    return [
      `${where} sets env from an expression; ${limits.holder} names each variable, so the check can refuse one that loads code into its shell`,
    ];
  }
  return Object.keys(isMapping(env) ? env : {})
    .filter((name) => !limits.variables.test(name))
    .map(
      (name) =>
        `${where} sets ${name}; ${limits.holder} sets only ${limits.variableNames} variables, so no variable can load code into its shell`,
    );
}

function workflowContainmentViolations(
  workflow: YamlMapping,
  file: string,
  limits: PrivilegedLimits,
): string[] {
  const violations: string[] = [];
  const shell = defaultShell(workflow);
  if (shell !== undefined && shell !== publishShell) {
    violations.push(`${file} sets defaults.run.shell to ${shellLabel(shell)}; use ${publishShell}`);
  }
  violations.push(...variableViolations(workflow.env, file, limits));
  return violations;
}

function containmentViolations(
  id: string,
  job: YamlMapping,
  workflow: YamlMapping,
  file: string,
  exception: ReleasePublishJob,
): string[] {
  const where = `${file} jobs.${id}`;
  const violations = workflowContainmentViolations(workflow, file, releaseLimits);
  const shell = defaultShell(job);
  if (shell !== undefined && shell !== publishShell) {
    violations.push(
      `${where} sets defaults.run.shell to ${shellLabel(shell)}; use ${publishShell}`,
    );
  }
  violations.push(...variableViolations(job.env, where, releaseLimits));
  if (environmentName(job.environment) !== exception.environment) {
    violations.push(
      `${where} must run in ${exception.environment === undefined ? 'no environment' : `the ${exception.environment} environment`}`,
    );
  }
  if ('uses' in job) {
    violations.push(`${where} calls another workflow; ${releaseLimits.holder} runs its own steps`);
  }
  return violations;
}

function stepContainmentViolations(
  step: YamlMapping,
  where: string,
  limits: PrivilegedLimits,
): string[] {
  const violations = variableViolations(step.env, where, limits);
  if (step.shell !== undefined && step.shell !== publishShell) {
    violations.push(`${where} runs in shell ${shellLabel(step.shell)}; use ${publishShell}`);
  }
  return violations;
}

function releasePublishViolations(
  id: string,
  job: YamlMapping,
  workflow: YamlMapping,
  file: string,
  exception: ReleasePublishJob,
): string[] {
  const where = `${file} jobs.${id}`;
  const violations: string[] = [];
  const on: YamlMapping = isMapping(workflow.on) ? workflow.on : {};
  for (const trigger of triggerNames(workflow.on)) {
    const tagsOnly =
      trigger !== 'push' ||
      (isMapping(on.push) && Object.keys(on.push).every((key) => key === 'tags'));
    if (!releaseTriggers.has(trigger) || !tagsOnly) {
      violations.push(
        `${file} runs on ${trigger === 'push' ? 'a branch push' : trigger}, so its publish job may not write; trigger a release only on a schedule, by dispatch, or by a tag push`,
      );
    }
  }
  const steps: readonly unknown[] = Array.isArray(job.steps) ? job.steps : [];
  steps.forEach((step, index) => {
    const uses = isMapping(step) && typeof step.uses === 'string' ? step.uses.toLowerCase() : '';
    if (uses !== '' && !releasePublishActions.some((action) => uses.startsWith(action))) {
      violations.push(
        `${where}.steps[${index}] uses ${uses.split('@')[0]}; a job with write access runs only ${releasePublishActions.map((action) => action.slice(0, -1)).join(' and ')}, and never checks out the repository`,
      );
    }
    if (isMapping(step)) {
      violations.push(...publishStepViolations(step, `${where}.steps[${index}]`));
    }
  });
  violations.push(...containmentViolations(id, job, workflow, file, exception));
  return violations;
}

function shellCommands(script: string): {
  commands: string[];
  bodies: string[];
  unterminated: boolean;
} {
  const commands: string[] = [];
  const bodies: string[] = [];
  let terminator: string | undefined;
  let pending = '';
  for (const line of script.split('\n')) {
    if (terminator !== undefined) {
      if (line.trim() === terminator) terminator = undefined;
      else bodies.push(line);
      continue;
    }
    const joined = `${pending}${line.trim()}`;
    if (joined.endsWith('\\')) {
      pending = joined.slice(0, -1);
      continue;
    }
    pending = '';
    if (joined === '') continue;
    const heredoc = notesHeredoc.exec(joined);
    if (heredoc === null) commands.push(joined);
    else terminator = heredoc[1];
  }
  if (pending !== '') commands.push(pending);
  return { commands, bodies, unterminated: terminator !== undefined };
}

function publishStepViolations(step: YamlMapping, where: string): string[] {
  const violations = stepContainmentViolations(step, where, releaseLimits);
  if (typeof step.run !== 'string') return violations;
  const { commands, bodies, unterminated } = shellCommands(step.run);
  for (const command of commands) {
    const literal = command.replace(shellVariable, '');
    if (!publishCommand.test(command) || shellSyntax.test(literal)) {
      violations.push(`${where} runs \`${command}\`; ${publishCommandFix}`);
    }
  }
  if (bodies.some((line) => unescapedSubstitution.test(line.replace(shellVariable, '')))) {
    violations.push(
      `${where} writes release notes that substitute a command; escape each backtick and use only $NAME expansions`,
    );
  }
  if (unterminated) violations.push(`${where} never ends its release notes heredoc`);
  return violations;
}

function withoutTokenCredentials(job: YamlMapping): YamlMapping {
  const reference = pinnedAction(tokenAction);
  const steps: readonly unknown[] = Array.isArray(job.steps) ? job.steps : [];
  return {
    ...job,
    steps: steps.map((step) =>
      isMapping(step) && step.uses === reference && isMapping(step.with)
        ? {
            ...step,
            with: Object.fromEntries(
              Object.entries(step.with).filter(([input]) => !tokenCredentials.has(input)),
            ),
          }
        : step,
    ),
  };
}

function withoutLabels(value: YamlMapping): YamlMapping {
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key, entry]) =>
        !queueLabels.has(key) ||
        !(
          typeof entry === 'number' ||
          (typeof entry === 'string' && !entry.includes(expressionOpen))
        ),
    ),
  );
}

function comparableStep(step: unknown): unknown {
  if (!isMapping(step)) return step;
  return {
    ...withoutLabels(step),
    ...(typeof step.run === 'string' ? { run: step.run.trimEnd() } : {}),
  };
}

function comparableJob(job: unknown): unknown {
  if (!isMapping(job)) return job;
  const steps: readonly unknown[] = Array.isArray(job.steps) ? job.steps : [];
  return Array.isArray(job.steps)
    ? { ...withoutLabels(job), steps: steps.map(comparableStep) }
    : withoutLabels(job);
}

function firstDifference(actual: unknown, expected: unknown, path: string): string | undefined {
  if (expected === confirmationRun)
    return typeof actual === 'string' && hash('sha256', actual) === confirmationDigest
      ? undefined
      : path;
  if (isMapping(expected)) {
    if (!isMapping(actual)) return path;
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      const found = firstDifference(actual[key], expected[key], `${path}.${key}`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length !== expected.length) return path;
    const items: readonly unknown[] = actual;
    for (const [index, item] of expected.entries()) {
      const found = firstDifference(items[index], item, `${path}[${index}]`);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  return actual === expected ? undefined : path;
}

function mergeQueueViolations(
  id: string,
  workflow: YamlMapping,
  file: string,
  exception: MergeQueueJob,
): string[] {
  const violations: string[] = [];
  for (const trigger of triggerNames(workflow.on).filter((name) => name !== queueTrigger)) {
    violations.push(
      `${file} runs on ${trigger}, so its ${id} job may not read the queue App key; start it only by ${queueTrigger}`,
    );
  }
  violations.push(...workflowContainmentViolations(workflow, file, queueLimits));
  const jobs: YamlMapping = isMapping(workflow.jobs) ? workflow.jobs : {};
  for (const [name, expected, fix] of [
    [id, enqueueJob(exception.environment), queueShapeFix],
    [exception.admission, admitJob(), admitShapeFix],
    [exception.gate, gateJob(), gateShapeFix],
  ] as const) {
    const found = firstDifference(comparableJob(jobs[name]), expected, `${file} jobs.${name}`);
    if (found !== undefined) {
      violations.push(`${found} differs from the one ${name} job this check allows; ${fix}`);
    }
  }
  return violations;
}

function grantsWrite(permissions: unknown): boolean {
  return isMapping(permissions) && Object.values(permissions).includes('write');
}

function jobViolations(id: string, job: unknown, workflow: YamlMapping, file: string): string[] {
  const where = `${file} jobs.${id}`;
  if (!isMapping(job)) return [`${where} is not a job mapping`];
  const exception = privilegedJobs.get(basename(file));
  const privileged = exception?.job === id ? exception : undefined;
  const violations = permissionViolations(
    job.permissions,
    where,
    privileged?.kind === 'release-publish' ? releaseWriteScopes : undefined,
  );
  if (privileged?.kind === 'release-publish') {
    if (grantsWrite(job.permissions) || readsSecrets(job)) {
      violations.push(...releasePublishViolations(id, job, workflow, file, privileged));
    }
    if (readsSecrets(job) && privileged.environment === undefined) {
      violations.push(`${where} reads the secrets context; ${noSecretsFix}`);
    }
  } else if (privileged?.kind === 'merge-queue') {
    violations.push(...mergeQueueViolations(id, workflow, file, privileged));
    if (readsSecrets(withoutTokenCredentials(job))) {
      violations.push(
        `${where} reads the secrets context outside its token step; pass the queue App key only to the token action as its credentials`,
      );
    }
  } else if (readsSecrets(job)) {
    violations.push(`${where} reads the secrets context; ${noSecretsFix}`);
  }
  if ('secrets' in job) {
    violations.push(`${where} passes secrets to a called workflow; ${noSecretsFix}`);
  }
  const steps: readonly unknown[] = Array.isArray(job.steps) ? job.steps : [];
  steps.forEach((step, index) => {
    const label = isMapping(step) && typeof step.name === 'string' ? ` (${step.name})` : '';
    violations.push(...stepViolations(step, job.if, `${where}.steps[${index}]${label}`));
  });
  return violations;
}

export function findWorkflowViolations(file: string, content: string): string[] {
  const parsed = parseYaml(file, content);
  if (parsed.error) return [parsed.error];
  const workflow = parsed.value;
  if (!isMapping(workflow)) return [`${file} is not a workflow mapping`];
  const violations: string[] = [];
  for (const trigger of triggerNames(workflow.on)) {
    if (privilegedTriggers.has(trigger)) {
      violations.push(
        `${file} runs on ${trigger}, which gives code from outside pull requests a privileged token; use pull_request`,
      );
    }
    if (outsideTextTriggers.has(trigger)) {
      violations.push(
        `${file} runs on ${trigger}, which lets anyone who can write an issue, comment or review start a job that reads their text; start the workflow from a push, pull request, schedule or dispatch instead`,
      );
    }
  }
  violations.push(...permissionViolations(workflow.permissions, `${file} workflow`));
  const outsideJobs = Object.entries(workflow).filter(([key]) => key !== 'jobs');
  if (readsSecrets(Object.fromEntries(outsideJobs))) {
    violations.push(`${file} reads the secrets context; ${noSecretsFix}`);
  }
  const jobs: YamlMapping = isMapping(workflow.jobs) ? workflow.jobs : {};
  for (const [id, job] of Object.entries(jobs)) {
    violations.push(...jobViolations(id, job, workflow, file));
  }
  return violations;
}

type InputType = 'boolean' | 'number' | 'string';

interface ValueTypes {
  readonly types: ReadonlySet<InputType>;
  readonly unconfirmed: ReadonlySet<string>;
}

const workflowDirectory = './.github/workflows/';
const callTrigger = 'workflow_call';
const dispatchTrigger = 'workflow_dispatch';
const refusedCall = 'GitHub refuses the call and never starts the job';
const conversion = /^fromjson\(([\s\S]*)\)$/i;
const inputReference = /^inputs\.([A-Za-z_][\w-]*)$/;
const quotedLiteral = /^'((?:[^']|'')*)'$/;
const untypedValue = "a value this check can't type";

function knownType(type: InputType): ValueTypes {
  return { types: new Set([type]), unconfirmed: new Set() };
}

const unknownValue: ValueTypes = { types: new Set(), unconfirmed: new Set([untypedValue]) };

function ownEntry(mapping: YamlMapping, key: string): unknown {
  return Object.hasOwn(mapping, key) ? mapping[key] : undefined;
}

function triggerInputs(workflow: YamlMapping, trigger: string): YamlMapping {
  const config = isMapping(workflow.on) ? ownEntry(workflow.on, trigger) : undefined;
  return isMapping(config) && isMapping(config.inputs) ? config.inputs : {};
}

function inputDeclaration(workflow: YamlMapping, trigger: string, name: string) {
  if (trigger !== dispatchTrigger && trigger !== callTrigger) return undefined;
  const declaration = ownEntry(triggerInputs(workflow, trigger), name);
  return isMapping(declaration) ? declaration : undefined;
}

function inputTypes(workflow: YamlMapping, name: string, converted: boolean): ValueTypes {
  const types = new Set<InputType>();
  const unconfirmed = new Set<string>();
  for (const trigger of triggerNames(workflow.on)) {
    const declaration = inputDeclaration(workflow, trigger, name);
    if (declaration === undefined) {
      unconfirmed.add(`nothing when the workflow starts from ${trigger}`);
      continue;
    }
    const type = declaration.type;
    if (trigger === dispatchTrigger && !converted) {
      types.add(type === 'boolean' ? 'boolean' : 'string');
    } else if (type === 'number' || type === 'boolean' || (type === 'string' && !converted)) {
      types.add(type);
    } else {
      unconfirmed.add(
        converted ? `whatever JSON the ${String(type)} input of ${trigger} holds` : untypedValue,
      );
    }
  }
  if (types.size === 0 && unconfirmed.size === 0) unconfirmed.add(untypedValue);
  return { types, unconfirmed };
}

function literalJsonTypes(argument: string): ValueTypes {
  const text = quotedLiteral.exec(argument)?.[1]?.replaceAll("''", "'");
  if (text === undefined) return unknownValue;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'number') return knownType('number');
    if (typeof parsed === 'boolean') return knownType('boolean');
    if (typeof parsed === 'string') return knownType('string');
  } catch {
    return unknownValue;
  }
  return unknownValue;
}

function wholeExpression(value: string): string | undefined {
  const bodies = stringExpressions(value);
  const [body] = bodies;
  return bodies.length === 1 &&
    body !== undefined &&
    value.trim() === `${expressionOpen}${body}${expressionClose}`
    ? body.trim()
    : undefined;
}

function valueTypes(value: unknown, caller: YamlMapping): ValueTypes {
  if (typeof value === 'number') return knownType('number');
  if (typeof value === 'boolean') return knownType('boolean');
  if (typeof value !== 'string') return unknownValue;
  const body = wholeExpression(value);
  if (body === undefined) return knownType('string');
  const argument = conversion.exec(body)?.[1]?.trim();
  const name = inputReference.exec(argument ?? body)?.[1];
  if (name !== undefined) return inputTypes(caller, name, argument !== undefined);
  return argument === undefined ? unknownValue : literalJsonTypes(argument);
}

function describeTypes(types: ReadonlySet<InputType>): string[] {
  return [...types].sort().map((type) => `a ${type}`);
}

function shownValue(value: unknown): string {
  return typeof value === 'string' && value.includes(expressionOpen)
    ? value
    : JSON.stringify(value);
}

function typeViolation(
  where: string,
  target: string,
  input: string,
  value: unknown,
  expected: string,
  { types, unconfirmed }: ValueTypes,
): string | undefined {
  if (unconfirmed.size === 0 && types.size === 1 && types.has(expected as InputType)) {
    return undefined;
  }
  const given = `${where}.with.${input} gives ${shownValue(value)}`;
  const fix = `pass a ${expected} literal or convert the value with fromJSON(...)`;
  if (unconfirmed.size === 0 && !types.has(expected as InputType)) {
    return `${given}, which can be ${describeTypes(types).join(' or ')}, to the ${expected} input of ${target}; ${refusedCall}, so ${fix}`;
  }
  if (unconfirmed.size === 0) {
    return `${given}, which can be ${describeTypes(types).join(' or ')} depending on how the workflow starts, to the ${expected} input of ${target}; GitHub refuses the call and never starts the job on any run where the value is not a ${expected}, so ${fix}`;
  }
  const outcomes = [...describeTypes(types), ...unconfirmed].join(' or ');
  return `${given} to the ${expected} input of ${target}, and this check can't confirm it is a ${expected} because it can be ${outcomes}; GitHub refuses the call when the value is not a ${expected}, so pass a ${expected} literal or a value whose type this check can confirm`;
}

function inputViolations(
  where: string,
  target: string,
  passed: YamlMapping,
  declared: YamlMapping,
  caller: YamlMapping,
): string[] {
  const violations: string[] = [];
  for (const [input, value] of Object.entries(passed)) {
    const declaration = ownEntry(declared, input);
    if (!isMapping(declaration)) {
      violations.push(
        `${where}.with.${input} names an input that ${target} does not declare; ${refusedCall}, so remove it or declare it under on.workflow_call.inputs`,
      );
      continue;
    }
    const expected = declaration.type;
    if (expected !== 'number' && expected !== 'boolean') continue;
    const violation = typeViolation(
      where,
      target,
      input,
      value,
      expected,
      valueTypes(value, caller),
    );
    if (violation !== undefined) violations.push(violation);
  }
  for (const [input, declaration] of Object.entries(declared)) {
    if (isMapping(declaration) && declaration.required === true && !Object.hasOwn(passed, input)) {
      violations.push(
        `${where} leaves out ${input}, which ${target} requires; ${refusedCall}, so pass it`,
      );
    }
  }
  return violations;
}

function reusableCallViolations(
  file: string,
  id: string,
  job: YamlMapping,
  caller: YamlMapping,
  callable: ReadonlyMap<string, YamlMapping>,
): string[] {
  const target = job.uses;
  if (typeof target !== 'string' || !target.startsWith('./')) return [];
  const where = `${file} jobs.${id}`;
  const callee = target.startsWith(workflowDirectory)
    ? callable.get(target.slice(workflowDirectory.length))
    : undefined;
  if (callee === undefined) {
    return [
      `${where} calls ${target}, which is not a workflow in this directory with an on.workflow_call trigger; ${refusedCall}, so call a workflow that declares on.workflow_call`,
    ];
  }
  if (job.with !== undefined && !isMapping(job.with)) {
    return [
      `${where} passes its inputs as ${JSON.stringify(job.with)}; give with as a mapping of named inputs so each one can be checked`,
    ];
  }
  const passed: YamlMapping = isMapping(job.with) ? job.with : {};
  return inputViolations(where, target, passed, triggerInputs(callee, callTrigger), caller);
}

function findReusableCallViolations(workflows: readonly MatchingFile[]): string[] {
  const parsed = workflows.flatMap(({ file, content }) => {
    const result = parseYaml(file, content);
    return result.error === undefined && isMapping(result.value)
      ? [{ file, workflow: result.value }]
      : [];
  });
  const callable = new Map(
    parsed
      .filter(({ workflow }) => triggerNames(workflow.on).includes(callTrigger))
      .map(({ file, workflow }) => [basename(file), workflow] as const),
  );
  return parsed.flatMap(({ file, workflow }) =>
    Object.entries(isMapping(workflow.jobs) ? workflow.jobs : {}).flatMap(([id, job]) =>
      isMapping(job) ? reusableCallViolations(file, id, job, workflow, callable) : [],
    ),
  );
}

export function readWorkflows(directory: string): MatchingFile[] {
  return readMatchingFiles(directory, /\.ya?ml$/);
}

export function findWorkflowHardeningViolations(workflows: readonly MatchingFile[]): string[] {
  return [
    ...workflows.flatMap(({ file, content }) => findWorkflowViolations(file, content)),
    ...findReusableCallViolations(workflows),
  ];
}

function main(): void {
  const directory = process.argv[2] ?? join(process.cwd(), '.github/workflows');
  reportViolations(findWorkflowHardeningViolations(readWorkflows(directory)));
}

if (import.meta.main) main();
