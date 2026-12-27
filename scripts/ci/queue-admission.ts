import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import process from 'node:process';

export type QueueRequest = {
  readonly pullRequest: number;
  readonly head: string;
  readonly actor: string;
};

export type RepositoryAccess = 'admin' | 'maintain' | 'write' | 'triage' | 'read' | 'none';

export type PullRequestFacts = {
  readonly id: string;
  readonly state: 'open' | 'closed';
  readonly merged: boolean;
  readonly draft: boolean;
  readonly head: string;
  readonly headRepositoryId: number | undefined;
  readonly base: string;
  readonly baseRepositoryId: number;
  readonly author: string | undefined;
  readonly labels: readonly string[];
};

export type RequiredCheck = { readonly context: string; readonly appId: number | undefined };

export type CheckRun = {
  readonly name: string;
  readonly appId: number | undefined;
  readonly conclusion: string | null;
};

export type CommitStatus = { readonly context: string; readonly state: string };

export type QueueFacts = {
  readonly actorAccess: RepositoryAccess;
  readonly authorAccess: RepositoryAccess;
  readonly pullRequest: PullRequestFacts;
  readonly requiredChecks: readonly RequiredCheck[];
  readonly checkRuns: readonly CheckRun[];
  readonly statuses: readonly CommitStatus[];
};

export type Refusal = { readonly kind: 'waiting' | 'blocked'; readonly reason: string };

export type Admission =
  | { readonly kind: 'admitted'; readonly pullRequestId: string }
  | { readonly kind: 'refused'; readonly reasons: readonly [Refusal, ...Refusal[]] };

const queueBranch = 'main';
const writeAccess: ReadonlySet<RepositoryAccess> = new Set(['admin', 'maintain', 'write']);
const heldLabelPrefix = 'outside-';
const commitSha = /^[0-9a-f]{40}$/;
const pullRequestNumber = /^[1-9][0-9]{0,9}$/;
const pullRequestNodeId = /^PR_[A-Za-z0-9_-]+$/;

const neverRan = 'skipped';

function checkState(check: RequiredCheck, facts: QueueFacts): 'passed' | 'waiting' | 'blocked' {
  const runs = facts.checkRuns.filter(
    (candidate) => candidate.name === check.context && candidate.conclusion !== neverRan,
  );
  const statuses = facts.statuses.filter((candidate) => candidate.context === check.context);
  const qualifying =
    check.appId === undefined
      ? [...runs, ...statuses]
      : runs.filter((candidate) => candidate.appId === check.appId);
  const results = [
    ...runs.map((candidate) => candidate.conclusion),
    ...statuses.map((candidate) => (candidate.state === 'pending' ? null : candidate.state)),
  ];
  if (results.some((result) => result !== null && result !== 'success')) return 'blocked';
  if (qualifying.length > 0 && results.every((result) => result === 'success')) return 'passed';
  return qualifying.length > 0 && results.includes(null) ? 'waiting' : 'blocked';
}

export function admit(request: QueueRequest, facts: QueueFacts): Admission {
  const { pullRequest } = facts;
  const reasons: Refusal[] = [];
  const blocked = (reason: string) => reasons.push({ kind: 'blocked', reason });
  if (!writeAccess.has(facts.actorAccess)) {
    blocked(
      `${request.actor} has ${facts.actorAccess} access; only an account with write access to the repository can queue a pull request`,
    );
  }
  if (pullRequest.state !== 'open' || pullRequest.merged) {
    blocked(
      `pull request ${request.pullRequest} is ${pullRequest.merged ? 'merged' : 'closed'}; queue only an open pull request`,
    );
  }
  if (pullRequest.draft) {
    blocked(`pull request ${request.pullRequest} is a draft; queue it once it is ready`);
  }
  if (pullRequest.base !== queueBranch) {
    blocked(
      `pull request ${request.pullRequest} targets ${pullRequest.base}; only pull requests into ${queueBranch} use the merge queue`,
    );
  }
  if (
    pullRequest.headRepositoryId === undefined ||
    pullRequest.headRepositoryId !== pullRequest.baseRepositoryId
  ) {
    blocked(
      `pull request ${request.pullRequest} ${pullRequest.headRepositoryId === undefined ? 'has no source repository that GitHub can name' : 'comes from another repository'}; only a branch in this repository is queued, and a maintainer re-makes an outside change in their own pull request`,
    );
  }
  if (pullRequest.head !== request.head) {
    blocked(
      `pull request ${request.pullRequest} is at ${pullRequest.head}, not the reviewed head ${request.head}; review the current head and queue it with that SHA`,
    );
  }
  if (pullRequest.author === undefined || !writeAccess.has(facts.authorAccess)) {
    blocked(
      `pull request ${request.pullRequest} ${pullRequest.author === undefined ? 'has no author that GitHub can name' : `was opened by ${pullRequest.author}, who has ${facts.authorAccess} access`}; only a pull request opened by an account with write access to the repository is queued, and a maintainer re-makes an outside change in their own pull request`,
    );
  }
  for (const label of pullRequest.labels.filter((name) =>
    name.toLowerCase().startsWith(heldLabelPrefix),
  )) {
    blocked(
      `pull request ${request.pullRequest} carries ${label}; it stays held until a maintainer approves it and removes the label`,
    );
  }
  if (facts.requiredChecks.length === 0) {
    blocked(
      `${queueBranch} names no required checks; the merge queue needs its ruleset's required checks to admit anything`,
    );
  }
  for (const check of facts.requiredChecks) {
    const state = checkState(check, facts);
    if (state !== 'passed')
      reasons.push({
        kind: state,
        reason: `required check ${check.context} has not passed at ${request.head}; wait for it to succeed, or fix the change and review the new head`,
      });
  }
  const [first, ...rest] = reasons;
  if (first !== undefined) return { kind: 'refused', reasons: [first, ...rest] };
  return { kind: 'admitted', pullRequestId: pullRequest.id };
}

export function parseQueueRequest(values: {
  readonly pullRequest: string | undefined;
  readonly head: string | undefined;
  readonly actor: string | undefined;
}): QueueRequest {
  const { pullRequest, head, actor } = values;
  if (pullRequest === undefined || !pullRequestNumber.test(pullRequest)) {
    throw new TypeError(
      `QUEUE_PULL_REQUEST must be a pull request number, such as 42, not ${JSON.stringify(pullRequest)}`,
    );
  }
  if (head === undefined || !commitSha.test(head)) {
    throw new TypeError(
      `QUEUE_HEAD must be the reviewed head as a full lowercase 40-character commit SHA, not ${JSON.stringify(head)}`,
    );
  }
  if (actor === undefined || actor === '') {
    throw new TypeError('GITHUB_TRIGGERING_ACTOR must name the account that started the run');
  }
  return { pullRequest: Number(pullRequest), head, actor };
}

export type GitHubResponse = { readonly status: number; readonly body: unknown };

export interface GitHubReader {
  get(path: string): Promise<GitHubResponse>;
}

type Fields = Readonly<Record<string, unknown>>;

function fields(value: unknown, where: string): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError(`${where} is not an object`);
  }
  return Object.fromEntries(Object.entries(value));
}

function list(value: unknown, where: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${where} is not a list`);
  const items: readonly unknown[] = value;
  return items;
}

function text(value: unknown, where: string): string {
  if (typeof value !== 'string') throw new TypeError(`${where} is not a string`);
  return value;
}

function flag(value: unknown, where: string): boolean {
  if (typeof value !== 'boolean') throw new TypeError(`${where} is not a boolean`);
  return value;
}

function positiveId(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${where} is not a positive integer`);
  }
  return value;
}

function count(value: unknown, where: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${where} is not a count`);
  }
  return value;
}

function optionalId(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  return positiveId(value, where);
}

const accessLevels: readonly RepositoryAccess[] = [
  'admin',
  'maintain',
  'write',
  'triage',
  'read',
  'none',
];

function parseAccess(response: GitHubResponse, account: string): RepositoryAccess {
  if (response.status === 404) return 'none';
  const body = fields(expectOk(response, `the access of ${account}`), 'the access response');
  const role = body.role_name;
  const access = accessLevels.find((level) => level === role || level === body.permission);
  if (access === undefined) {
    throw new TypeError(`the access response names no known role for ${account}`);
  }
  return access;
}

export function parsePullRequest(body: unknown): PullRequestFacts {
  const pull = fields(body, 'the pull request');
  const state = text(pull.state, 'the pull request state');
  if (state !== 'open' && state !== 'closed') {
    throw new TypeError(
      `the pull request state ${JSON.stringify(state)} is neither open nor closed`,
    );
  }
  const id = text(pull.node_id, 'the pull request node id');
  if (!pullRequestNodeId.test(id)) {
    throw new TypeError(`the pull request node id ${JSON.stringify(id)} is not a pull request id`);
  }
  const head = fields(pull.head, 'the pull request head');
  const base = fields(pull.base, 'the pull request base');
  return {
    id,
    state,
    merged: flag(pull.merged, 'the pull request merged flag'),
    draft: flag(pull.draft, 'the pull request draft flag'),
    head: text(head.sha, 'the pull request head SHA'),
    headRepositoryId:
      head.repo === null || head.repo === undefined
        ? undefined
        : positiveId(fields(head.repo, 'the head repository').id, 'the head repository id'),
    base: text(base.ref, 'the pull request base branch'),
    baseRepositoryId: positiveId(
      fields(base.repo, 'the base repository').id,
      'the base repository id',
    ),
    author:
      pull.user === null || pull.user === undefined
        ? undefined
        : text(fields(pull.user, 'the pull request author').login, 'the pull request author login'),
    labels: list(pull.labels, 'the pull request labels').map((label) =>
      text(fields(label, 'a pull request label').name, 'a pull request label name'),
    ),
  };
}

export function parseRequiredChecks(rules: readonly unknown[]): RequiredCheck[] {
  return rules
    .map((rule) => fields(rule, 'a branch rule'))
    .filter((rule) => rule.type === 'required_status_checks')
    .flatMap((rule) =>
      list(
        fields(rule.parameters, 'the required status checks rule').required_status_checks,
        'the required status checks',
      ),
    )
    .map((check) => {
      const required = fields(check, 'a required status check');
      return {
        context: text(required.context, 'a required check context'),
        appId: optionalId(required.integration_id, 'a required check integration id'),
      };
    });
}

export function parseCheckRuns(entries: readonly unknown[]): CheckRun[] {
  return entries.map((entry) => {
    const run = fields(entry, 'a check run');
    const app = run.app === null || run.app === undefined ? undefined : fields(run.app, 'its app');
    return {
      name: text(run.name, 'a check run name'),
      appId: app === undefined ? undefined : optionalId(app.id, 'a check run app id'),
      conclusion:
        text(run.status, 'a check run status') === 'completed'
          ? text(run.conclusion, 'a check run conclusion')
          : null,
    };
  });
}

export function parseStatuses(entries: readonly unknown[]): CommitStatus[] {
  return entries.map((entry) => {
    const status = fields(entry, 'a commit status');
    return {
      context: text(status.context, 'a status context'),
      state: text(status.state, 'a status state'),
    };
  });
}

function expectOk(response: GitHubResponse, what: string): unknown {
  if (response.status !== 200) {
    throw new Error(`GitHub answered ${response.status} when reading ${what}`);
  }
  return response.body;
}

const pageSize = 100;
const pageLimit = 10;

type Page = { readonly items: readonly unknown[]; readonly total: number | undefined };

async function readEveryPage(
  github: GitHubReader,
  path: string,
  what: string,
  page: (body: unknown) => Page,
): Promise<unknown[]> {
  const items: unknown[] = [];
  let total: number | undefined;
  for (let number = 1; number <= pageLimit; number += 1) {
    const read = page(
      expectOk(
        await github.get(
          `${path}${path.includes('?') ? '&' : '?'}per_page=${pageSize}&page=${number}`,
        ),
        what,
      ),
    );
    items.push(...read.items);
    if (read.total === undefined) {
      if (read.items.length < pageSize) return items;
      continue;
    }
    if (total !== undefined && read.total !== total) {
      throw new Error(
        `GitHub counted ${total} and then ${read.total} ${what} while admission read them; admission needs one complete list`,
      );
    }
    total = read.total;
    if (items.length === total) {
      const ids = new Set(
        items.map((item) => positiveId(fields(item, what).id, `an id in ${what}`)),
      );
      if (ids.size === total) return items;
      throw new Error(`GitHub listed one of the ${total} ${what} twice; admission needs each once`);
    }
    if (items.length > total || read.items.length < pageSize) {
      throw new Error(
        `GitHub listed ${items.length} of the ${total} ${what}; admission needs the complete list`,
      );
    }
  }
  throw new Error(
    `GitHub listed more than ${pageSize * pageLimit} ${what}; admission reads at most ${pageLimit} pages and needs the complete list`,
  );
}

function counted(key: string, where: string): (body: unknown) => Page {
  return (body) => {
    const page = fields(body, where);
    return {
      items: list(page[key], `${where} ${key}`),
      total: count(page.total_count, `${where} total count`),
    };
  };
}

function accessPath(repo: string, account: string): string {
  return `${repo}/collaborators/${encodeURIComponent(account)}/permission`;
}

export async function readQueueFacts(
  github: GitHubReader,
  repository: string,
  request: QueueRequest,
): Promise<QueueFacts> {
  const repo = `/repos/${repository}`;
  const [access, pull, rules, statuses] = await Promise.all([
    github.get(accessPath(repo, request.actor)),
    github.get(`${repo}/pulls/${request.pullRequest}`),
    readEveryPage(
      github,
      `${repo}/rules/branches/${queueBranch}`,
      `rules of ${queueBranch}`,
      (body) => ({
        items: list(body, `the rules of ${queueBranch}`),
        total: undefined,
      }),
    ),
    readEveryPage(
      github,
      `${repo}/commits/${request.head}/status`,
      `statuses of ${request.head}`,
      counted('statuses', 'the combined status'),
    ),
  ]);
  const pullRequest = parsePullRequest(expectOk(pull, `pull request ${request.pullRequest}`));
  const authorAccess =
    pullRequest.author === undefined
      ? 'none'
      : parseAccess(await github.get(accessPath(repo, pullRequest.author)), pullRequest.author);
  const requiredChecks = parseRequiredChecks(rules);
  const runs = await Promise.all(
    requiredChecks.map(async (check) =>
      parseCheckRuns(
        await readEveryPage(
          github,
          `${repo}/commits/${request.head}/check-runs?check_name=${encodeURIComponent(check.context)}&filter=latest`,
          `${check.context} check runs`,
          counted('check_runs', 'the check runs'),
        ),
      ),
    ),
  );
  return {
    actorAccess: parseAccess(access, request.actor),
    authorAccess,
    pullRequest,
    requiredChecks,
    checkRuns: runs.flat(),
    statuses: parseStatuses(statuses),
  };
}

function checkDigest(facts: QueueFacts): string {
  const names = new Set(facts.requiredChecks.map(({ context }) => context));
  const checks = facts.requiredChecks.map(({ context, appId }) => [context, appId]);
  const runs = facts.checkRuns
    .filter(({ name }) => names.has(name))
    .map(({ name, appId, conclusion }) => [name, appId, conclusion]);
  const statuses = facts.statuses
    .filter(({ context }) => names.has(context))
    .map(({ context, state }) => [context, state]);
  const evidence = [checks, runs, statuses].map((rows) =>
    rows.map((row) => JSON.stringify(row)).sort(),
  );
  return hash('sha256', JSON.stringify(evidence));
}

export async function confirmQueueAccess(
  github: GitHubReader,
  repository: string,
  request: QueueRequest,
  dispatcher: string,
) {
  const facts = await readQueueFacts(github, repository, request);
  const admission = admit(request, facts);
  if (admission.kind === 'refused') return admission;
  if (request.actor !== dispatcher) {
    const access = await github.get(accessPath(`/repos/${repository}`, dispatcher));
    const dispatch = admit(
      { ...request, actor: dispatcher },
      { ...facts, actorAccess: parseAccess(access, dispatcher) },
    );
    if (dispatch.kind === 'refused') return dispatch;
  }
  return { ...admission, author: facts.pullRequest.author, checkDigest: checkDigest(facts) };
}

const httpStatus = /\(HTTP (\d{3})\)/;

function commandStatus(error: unknown): number | undefined {
  if (!(error instanceof Error) || !('stderr' in error) || typeof error.stderr !== 'string') {
    return undefined;
  }
  const status = httpStatus.exec(error.stderr)?.[1];
  return status === undefined ? undefined : Number(status);
}

export function ghReader(): GitHubReader {
  return {
    get(path) {
      try {
        const stdout = execFileSync('gh', ['api', '--method', 'GET', path.slice(1)], {
          env: { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN },
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 30_000,
          maxBuffer: 16 * 1024 * 1024,
        });
        const body: unknown = JSON.parse(stdout);
        return Promise.resolve({ status: 200, body });
      } catch (error) {
        const status = commandStatus(error);
        if (status === undefined) throw error;
        return Promise.resolve({ status, body: undefined });
      }
    },
  };
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new TypeError(`${name} must be set`);
  return value;
}

async function main(): Promise<void> {
  const request = parseQueueRequest({
    pullRequest: process.env.QUEUE_PULL_REQUEST,
    head: process.env.QUEUE_HEAD,
    actor: process.env.GITHUB_TRIGGERING_ACTOR,
  });
  const github = ghReader();
  const decision = admit(
    request,
    await readQueueFacts(github, required('GITHUB_REPOSITORY'), request),
  );
  if (decision.kind === 'refused') {
    process.stderr.write(decision.reasons.map(({ reason }) => `${reason}\n`).join(''));
    process.exitCode = 1;
    return;
  }
  appendFileSync(required('GITHUB_OUTPUT'), `pull-request-id=${decision.pullRequestId}\n`);
  process.stdout.write(`pull request ${request.pullRequest} at ${request.head} may be queued\n`);
}

if (import.meta.main) await main();
