#!/usr/bin/env node

import { basename, join } from 'node:path';
import process from 'node:process';

import {
  type MatchingFile,
  type YamlMapping,
  isDirectInvocation,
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
  'remove the reference, because only the stable release publish job reads its protected environment secrets';
const gitleaksScan =
  /(?:^|[\s;&|(])(?:[^\s;&|()]*\/)?gitleaks\s+(?:git|dir|directory|file|detect|protect|stdin)\b.*$/gm;
const directoryScan =
  /gitleaks\s+(?:dir|directory|file)\b|gitleaks\s+detect\b.*\s--no-git(?=\s|=|$)/;
const fullRedaction = /\s--redact(?:=100)?(?=\s|$)/;
const ignoresAllowMarkers = /\s--ignore-gitleaks-allow(?=\s|$)/;
const secretsContext = /\bsecrets\b/;
const expressionOpen = '${{';
const expressionClose = '}}';

type ReleasePublishJob = { readonly job: string; readonly environment: string | undefined };

const releasePublishJobs = new Map<string, ReleasePublishJob>([
  ['nightly.yml', { job: 'publish', environment: undefined }],
  ['release.yml', { job: 'publish', environment: 'stable-release' }],
]);
const releaseWriteScopes = new Set(['contents', 'id-token', 'attestations']);
const releaseTriggers = new Set(['schedule', 'workflow_dispatch', 'push']);
const releasePublishActions = ['actions/download-artifact@', 'actions/attest-build-provenance@'];
const publishEnvironmentVariable = /^(?:GH_TOKEN|RELEASE_[A-Z_]+)$/;
const publishShell = 'bash';
const shellVariable = /\$(?:\{[A-Za-z_]\w*\}|[A-Za-z_]\w*)/g;
const shellSyntax = /[$`;&|<>()\\]/;
const unescapedSubstitution = /\$|(?<!\\)`/;
const publishCommand = /^(?:set -euo pipefail|cd |sha256sum |gh release create |[a-z_][a-z0-9_]*=)/;
const notesHeredoc = /^cat > "\$RUNNER_TEMP\/[\w.-]+" <<([A-Z]+)$/;
const publishCommandFix =
  'a job with write access runs only set, cd, lowercase assignments, sha256sum, a cat heredoc of release notes, and gh release create, with no command substitution, pipe, redirection, or command list';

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
    return Object.entries(value).flatMap(([key, entry]) =>
      key === 'if' && typeof entry === 'string' && !entry.includes('${{')
        ? [entry]
        : expressionBodies(entry),
    );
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
  const workflowShell = defaultShell(workflow);
  if (workflowShell !== undefined && workflowShell !== publishShell) {
    violations.push(
      `${file} sets defaults.run.shell to ${shellLabel(workflowShell)}; use ${publishShell}`,
    );
  }
  if (environmentName(job.environment) !== exception.environment) {
    violations.push(
      `${where} must run in ${exception.environment === undefined ? 'no environment' : `the ${exception.environment} environment`}`,
    );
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
  violations.push(...publishEnvironmentViolations(job.env, where));
  const jobShell = defaultShell(job);
  if (jobShell !== undefined && jobShell !== publishShell) {
    violations.push(
      `${where} sets defaults.run.shell to ${shellLabel(jobShell)}; use ${publishShell}`,
    );
  }
  if ('uses' in job) {
    violations.push(`${where} calls another workflow; a job with write access runs its own steps`);
  }
  return violations;
}

function publishEnvironmentViolations(env: unknown, where: string): string[] {
  return Object.keys(isMapping(env) ? env : {})
    .filter((name) => !publishEnvironmentVariable.test(name))
    .map(
      (name) =>
        `${where} sets ${name}; a job with write access sets only GH_TOKEN and RELEASE_ variables, so no variable can load code into its shell`,
    );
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
  const violations: string[] = [];
  violations.push(...publishEnvironmentViolations(step.env, where));
  if (step.shell !== undefined && step.shell !== publishShell) {
    violations.push(`${where} runs in shell ${shellLabel(step.shell)}; use ${publishShell}`);
  }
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

function grantsWrite(permissions: unknown): boolean {
  return isMapping(permissions) && Object.values(permissions).includes('write');
}

function jobViolations(id: string, job: unknown, workflow: YamlMapping, file: string): string[] {
  const where = `${file} jobs.${id}`;
  if (!isMapping(job)) return [`${where} is not a job mapping`];
  const exception = releasePublishJobs.get(basename(file));
  const publishJob = exception?.job === id;
  const violations = permissionViolations(
    job.permissions,
    where,
    publishJob ? releaseWriteScopes : undefined,
  );
  if (publishJob && (grantsWrite(job.permissions) || readsSecrets(job))) {
    violations.push(...releasePublishViolations(id, job, workflow, file, exception));
  }
  if (readsSecrets(job) && !(publishJob && exception.environment !== undefined)) {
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

export function readWorkflows(directory: string): MatchingFile[] {
  return readMatchingFiles(directory, /\.ya?ml$/);
}

export function findWorkflowHardeningViolations(workflows: readonly MatchingFile[]): string[] {
  return workflows.flatMap(({ file, content }) => findWorkflowViolations(file, content));
}

function main(): void {
  const directory = process.argv[2] ?? join(process.cwd(), '.github/workflows');
  reportViolations(findWorkflowHardeningViolations(readWorkflows(directory)));
}

if (isDirectInvocation(import.meta.url)) main();
