import { describe, expect, it } from 'vitest';

import {
  type GitHubReader,
  type GitHubResponse,
  type QueueFacts,
  type QueueRequest,
  admit,
  parseQueueRequest,
  readQueueFacts,
} from './queue-admission.ts';

const reviewed = 'a'.repeat(40);
const moved = 'b'.repeat(40);
const actionsApp = 15368;
const request: QueueRequest = { pullRequest: 42, head: reviewed, actor: 'maintainer' };

const ready: QueueFacts = {
  actorAccess: 'write',
  authorAccess: 'write',
  pullRequest: {
    id: 'PR_kwDOexample42',
    state: 'open',
    merged: false,
    draft: false,
    head: reviewed,
    headRepositoryId: 7,
    base: 'main',
    baseRepositoryId: 7,
    author: 'author',
    labels: [],
  },
  requiredChecks: [
    { context: 'Pull request checks', appId: actionsApp },
    { context: 'license/cla', appId: undefined },
  ],
  checkRuns: [{ name: 'Pull request checks', appId: actionsApp, conclusion: 'success' }],
  statuses: [{ context: 'license/cla', state: 'success' }],
};

const withPullRequest = (changes: Partial<QueueFacts['pullRequest']>): QueueFacts => ({
  ...ready,
  pullRequest: { ...ready.pullRequest, ...changes },
});

const reasons = (facts: QueueFacts): readonly string[] => {
  const decision = admit(request, facts);
  return decision.kind === 'refused' ? decision.reasons.map(({ reason }) => reason) : [];
};

describe('merge queue admission', () => {
  it('admits an open maintainer pull request at the reviewed head whose required checks and statuses passed, naming its node id for the enqueue', () => {
    expect(admit(request, ready)).toEqual({ kind: 'admitted', pullRequestId: 'PR_kwDOexample42' });
  });

  it.each(['read', 'triage', 'none'] as const)(
    'refuses a run started by an account with %s access, whatever the pull request',
    (actorAccess) => {
      expect(reasons({ ...ready, actorAccess })).toEqual([
        `maintainer has ${actorAccess} access; only an account with write access to the repository can queue a pull request`,
      ]);
    },
  );

  it('refuses a pull request whose head moved past the reviewed SHA', () => {
    expect(reasons(withPullRequest({ head: moved }))).toEqual([
      `pull request 42 is at ${moved}, not the reviewed head ${reviewed}; review the current head and queue it with that SHA`,
    ]);
  });

  it.each([
    [{ state: 'closed', merged: false }, 'closed'],
    [{ state: 'closed', merged: true }, 'merged'],
  ] as const)('refuses a pull request that is no longer open: %o', (change, word) => {
    expect(reasons(withPullRequest(change))).toEqual([
      `pull request 42 is ${word}; queue only an open pull request`,
    ]);
  });

  it.each([
    [
      'failed',
      { checkRuns: [{ name: 'Pull request checks', appId: actionsApp, conclusion: 'failure' }] },
    ],
    [
      'was skipped',
      { checkRuns: [{ name: 'Pull request checks', appId: actionsApp, conclusion: 'skipped' }] },
    ],
    [
      'is still running',
      { checkRuns: [{ name: 'Pull request checks', appId: actionsApp, conclusion: null }] },
    ],
    ['never ran', { checkRuns: [] }],
    [
      'passed only from another app',
      { checkRuns: [{ name: 'Pull request checks', appId: 1, conclusion: 'success' }] },
    ],
    [
      'passed only as a commit status from any sender',
      {
        checkRuns: [],
        statuses: [...ready.statuses, { context: 'Pull request checks', state: 'success' }],
      },
    ],
    [
      'failed in one of two runs with its name',
      {
        checkRuns: [
          { name: 'Pull request checks', appId: actionsApp, conclusion: 'failure' },
          { name: 'Pull request checks', appId: actionsApp, conclusion: 'success' },
        ],
      },
    ],
  ] as const)('refuses a pull request whose required check %s', (_case, change) => {
    expect(reasons({ ...ready, ...change })).toEqual([
      `required check Pull request checks has not passed at ${reviewed}; wait for it to succeed, or fix the change and review the new head`,
    ]);
  });

  it('refuses a required check without an app when its commit status passed but a check run with its name failed', () => {
    expect(
      reasons({
        ...ready,
        checkRuns: [
          ...ready.checkRuns,
          { name: 'license/cla', appId: actionsApp, conclusion: 'failure' },
        ],
      }),
    ).toEqual([
      `required check license/cla has not passed at ${reviewed}; wait for it to succeed, or fix the change and review the new head`,
    ]);
  });

  it.each([
    [
      'a commit status with its name failed',
      { statuses: [...ready.statuses, { context: 'Pull request checks', state: 'failure' }] },
    ],
    [
      'a commit status with its name is pending',
      { statuses: [...ready.statuses, { context: 'Pull request checks', state: 'pending' }] },
    ],
    [
      'a check run with its name from another app failed',
      {
        checkRuns: [
          ...ready.checkRuns,
          { name: 'Pull request checks', appId: 1, conclusion: 'failure' },
        ],
      },
    ],
  ] as const)(
    'refuses a required check pinned to an app when its run from that app passed but %s',
    (_case, change) => {
      expect(reasons({ ...ready, ...change })).toEqual([
        `required check Pull request checks has not passed at ${reviewed}; wait for it to succeed, or fix the change and review the new head`,
      ]);
    },
  );

  it('admits a required check pinned to an app when every run and status with its name passed', () => {
    expect(
      admit(request, {
        ...ready,
        checkRuns: [
          ...ready.checkRuns,
          { name: 'Pull request checks', appId: 1, conclusion: 'success' },
        ],
        statuses: [...ready.statuses, { context: 'Pull request checks', state: 'success' }],
      }),
    ).toEqual({ kind: 'admitted', pullRequestId: 'PR_kwDOexample42' });
  });

  it.each([
    [
      'a pull request run passed and a dispatched run of the same check was skipped',
      {
        checkRuns: [
          { name: 'Pull request checks', appId: actionsApp, conclusion: 'success' },
          { name: 'Pull request checks', appId: actionsApp, conclusion: 'skipped' },
        ],
      },
    ],
    [
      'a check without an app passed as a commit status and a check run with its name was skipped',
      {
        checkRuns: [
          ...ready.checkRuns,
          { name: 'license/cla', appId: actionsApp, conclusion: 'skipped' },
        ],
      },
    ],
  ] as const)(
    'admits a head where %s, because a skipped run never ran and so neither passes nor fails the check',
    (_case, change) => {
      expect(admit(request, { ...ready, ...change })).toEqual({
        kind: 'admitted',
        pullRequestId: 'PR_kwDOexample42',
      });
    },
  );

  it.each([
    [
      'its pinned run is still running',
      { checkRuns: [{ name: 'Pull request checks', appId: actionsApp, conclusion: null }] },
      'waiting',
    ],
    [
      'its commit status is pending',
      { statuses: [{ context: 'license/cla', state: 'pending' }] },
      'waiting',
    ],
    [
      'one run is still running and another failed',
      {
        checkRuns: [
          { name: 'Pull request checks', appId: actionsApp, conclusion: null },
          { name: 'Pull request checks', appId: actionsApp, conclusion: 'failure' },
        ],
      },
      'blocked',
    ],
    [
      'its status is pending but a check run with its name failed',
      {
        statuses: [{ context: 'license/cla', state: 'pending' }],
        checkRuns: [
          ...ready.checkRuns,
          { name: 'license/cla', appId: actionsApp, conclusion: 'failure' },
        ],
      },
      'blocked',
    ],
    [
      'only another app is still running the pinned check',
      { checkRuns: [{ name: 'Pull request checks', appId: 1, conclusion: null }] },
      'blocked',
    ],
    ['nothing reported the check', { checkRuns: [] }, 'blocked'],
    [
      'its pinned run passed and another app is still running a check with its name',
      {
        checkRuns: [
          ...ready.checkRuns,
          { name: 'Pull request checks', appId: 1, conclusion: null },
        ],
      },
      'waiting',
    ],
    [
      'its pinned run passed and a commit status with its name is pending',
      { statuses: [...ready.statuses, { context: 'Pull request checks', state: 'pending' }] },
      'waiting',
    ],
  ] as const)('says a head can pass by waiting only when %s', (_case, change, kind) => {
    expect(admit(request, { ...ready, ...change })).toMatchObject({
      kind: 'refused',
      reasons: [{ kind }],
    });
  });

  it('marks every refusal other than an unfinished check as one that waiting cannot clear', () => {
    const decision = admit(request, {
      ...withPullRequest({ draft: true }),
      checkRuns: [{ name: 'Pull request checks', appId: actionsApp, conclusion: null }],
    });
    expect(decision.kind === 'refused' && decision.reasons.map(({ kind }) => kind)).toEqual([
      'blocked',
      'waiting',
    ]);
  });

  it.each([
    ['failed', 'failure'],
    ['was cancelled', 'cancelled'],
    ['timed out', 'timed_out'],
    ['ended neutral', 'neutral'],
    ['is still running', null],
  ] as const)(
    'refuses a head whose pull request run %s, though another run of the same check was skipped',
    (_case, conclusion) => {
      expect(
        reasons({
          ...ready,
          checkRuns: [
            { name: 'Pull request checks', appId: actionsApp, conclusion },
            { name: 'Pull request checks', appId: actionsApp, conclusion: 'skipped' },
          ],
        }),
      ).toEqual([
        `required check Pull request checks has not passed at ${reviewed}; wait for it to succeed, or fix the change and review the new head`,
      ]);
    },
  );

  it.each([
    [
      'every run was skipped',
      {
        checkRuns: [
          { name: 'Pull request checks', appId: actionsApp, conclusion: 'skipped' },
          { name: 'Pull request checks', appId: actionsApp, conclusion: 'skipped' },
        ],
      },
      'Pull request checks',
    ],
    [
      'its run from the pinned app was skipped and only another app passed',
      {
        checkRuns: [
          { name: 'Pull request checks', appId: actionsApp, conclusion: 'skipped' },
          { name: 'Pull request checks', appId: 1, conclusion: 'success' },
        ],
      },
      'Pull request checks',
    ],
    [
      'a check without an app has only a skipped run and no status',
      {
        checkRuns: [
          ...ready.checkRuns,
          { name: 'license/cla', appId: actionsApp, conclusion: 'skipped' },
        ],
        statuses: [],
      },
      'license/cla',
    ],
  ] as const)(
    'refuses a head where %s, because a skip never counts as a pass',
    (_case, change, check) => {
      expect(reasons({ ...ready, ...change })).toEqual([
        `required check ${check} has not passed at ${reviewed}; wait for it to succeed, or fix the change and review the new head`,
      ]);
    },
  );

  it('refuses a pull request from a branch in another repository, whoever wrote it', () => {
    expect(reasons(withPullRequest({ headRepositoryId: 8 }))).toEqual([
      'pull request 42 comes from another repository; only a branch in this repository is queued, and a maintainer re-makes an outside change in their own pull request',
    ]);
  });

  it('refuses a pull request whose source repository GitHub cannot name, such as a deleted fork', () => {
    expect(reasons(withPullRequest({ headRepositoryId: undefined }))).toEqual([
      'pull request 42 has no source repository that GitHub can name; only a branch in this repository is queued, and a maintainer re-makes an outside change in their own pull request',
    ]);
  });

  it('refuses a pull request whose required commit status is pending', () => {
    expect(reasons({ ...ready, statuses: [{ context: 'license/cla', state: 'pending' }] })).toEqual(
      [
        `required check license/cla has not passed at ${reviewed}; wait for it to succeed, or fix the change and review the new head`,
      ],
    );
  });

  it('refuses everything when the branch names no required checks, because the queue would admit an unchecked change', () => {
    expect(reasons({ ...ready, requiredChecks: [] })).toEqual([
      "main names no required checks; the merge queue needs its ruleset's required checks to admit anything",
    ]);
  });

  it.each(['read', 'triage', 'none'] as const)(
    'refuses a pull request opened by an account with %s access, even when a maintainer starts the run',
    (authorAccess) => {
      expect(reasons({ ...ready, authorAccess })).toEqual([
        `pull request 42 was opened by author, who has ${authorAccess} access; only a pull request opened by an account with write access to the repository is queued, and a maintainer re-makes an outside change in their own pull request`,
      ]);
    },
  );

  it('refuses a pull request whose author GitHub cannot name', () => {
    expect(reasons({ ...withPullRequest({ author: undefined }), authorAccess: 'none' })).toEqual([
      'pull request 42 has no author that GitHub can name; only a pull request opened by an account with write access to the repository is queued, and a maintainer re-makes an outside change in their own pull request',
    ]);
  });

  it('refuses a draft, a pull request into another branch, and one held by an outside-request label', () => {
    expect(
      reasons(
        withPullRequest({ draft: true, base: 'release', labels: ['bug', 'outside-bug-request'] }),
      ),
    ).toEqual([
      'pull request 42 is a draft; queue it once it is ready',
      'pull request 42 targets release; only pull requests into main use the merge queue',
      'pull request 42 carries outside-bug-request; it stays held until a maintainer approves it and removes the label',
    ]);
  });

  it('holds a pull request under any outside- label in any letter case, not only the two intake labels', () => {
    expect(
      reasons(withPullRequest({ labels: ['outside-docs-request', 'Outside-Feature-Request'] })),
    ).toEqual([
      'pull request 42 carries outside-docs-request; it stays held until a maintainer approves it and removes the label',
      'pull request 42 carries Outside-Feature-Request; it stays held until a maintainer approves it and removes the label',
    ]);
  });
});

describe('merge queue request', () => {
  it('takes a pull request number, a full reviewed SHA, and the account that started the run', () => {
    expect(parseQueueRequest({ pullRequest: '42', head: reviewed, actor: 'maintainer' })).toEqual(
      request,
    );
  });

  it.each([
    [{ pullRequest: '042', head: reviewed, actor: 'maintainer' }, /QUEUE_PULL_REQUEST/],
    [{ pullRequest: '42; true', head: reviewed, actor: 'maintainer' }, /QUEUE_PULL_REQUEST/],
    [{ pullRequest: '42', head: reviewed.slice(0, 12), actor: 'maintainer' }, /QUEUE_HEAD/],
    [{ pullRequest: '42', head: reviewed.toUpperCase(), actor: 'maintainer' }, /QUEUE_HEAD/],
    [{ pullRequest: '42', head: reviewed, actor: '' }, /GITHUB_TRIGGERING_ACTOR/],
  ])('rejects a malformed request %o before reading GitHub', (values, message) => {
    expect(() => parseQueueRequest(values)).toThrow(message);
  });
});

describe('merge queue facts from the GitHub REST API', () => {
  const repository = 'owner/repo';
  const ok = (body: unknown): GitHubResponse => ({ status: 200, body });
  const pullRequest = {
    node_id: 'PR_kwDOexample42',
    state: 'open',
    merged: false,
    draft: false,
    head: { sha: reviewed, ref: 'feat/queue', repo: { id: 7, full_name: 'owner/repo' } },
    base: { ref: 'main', repo: { id: 7, full_name: 'owner/repo' } },
    user: { login: 'author', type: 'User' },
    author_association: 'OWNER',
    labels: [{ name: 'enhancement' }],
  };
  const rules = [
    { type: 'deletion', parameters: null },
    {
      type: 'required_status_checks',
      parameters: {
        required_status_checks: [
          { context: 'Pull request checks', integration_id: actionsApp },
          { context: 'license/cla' },
        ],
      },
    },
    { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } },
  ];

  function reader(responses: Readonly<Record<string, GitHubResponse>>): GitHubReader {
    return {
      get(path) {
        const response = responses[path];
        if (response === undefined) throw new Error(`unexpected read of ${path}`);
        return Promise.resolve(response);
      },
    };
  }

  const page = (path: string, number = 1) =>
    `${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${number}`;
  const statusPath = `/repos/owner/repo/commits/${reviewed}/status`;
  const runsPath = `/repos/owner/repo/commits/${reviewed}/check-runs?check_name=Pull%20request%20checks&filter=latest`;
  const claRunsPath = `/repos/owner/repo/commits/${reviewed}/check-runs?check_name=license%2Fcla&filter=latest`;
  const rulesPath = '/repos/owner/repo/rules/branches/main';
  const passingRun = {
    id: 1,
    name: 'Pull request checks',
    status: 'completed',
    conclusion: 'success',
    app: { id: actionsApp },
  };

  const responses = {
    '/repos/owner/repo/collaborators/maintainer/permission': ok({
      permission: 'write',
      role_name: 'maintain',
    }),
    '/repos/owner/repo/collaborators/author/permission': ok({
      permission: 'admin',
      role_name: 'admin',
    }),
    '/repos/owner/repo/pulls/42': ok(pullRequest),
    [page(rulesPath)]: ok(rules),
    [page(statusPath)]: ok({
      state: 'success',
      total_count: 1,
      statuses: [{ id: 1, context: 'license/cla', state: 'success' }],
    }),
    [page(runsPath)]: ok({ total_count: 1, check_runs: [passingRun] }),
    [page(claRunsPath)]: ok({ total_count: 0, check_runs: [] }),
  };

  it('reads the pull request, the dispatcher, the ruleset checks and the results at the reviewed head into facts that admit it', async () => {
    const facts = await readQueueFacts(reader(responses), repository, request);

    expect(facts).toEqual({
      actorAccess: 'maintain',
      authorAccess: 'admin',
      pullRequest: { ...ready.pullRequest, labels: ['enhancement'] },
      requiredChecks: ready.requiredChecks,
      checkRuns: ready.checkRuns,
      statuses: ready.statuses,
    });
    expect(admit(request, facts)).toEqual({ kind: 'admitted', pullRequestId: 'PR_kwDOexample42' });
  });

  it('admits a head whose latest runs of a required check are a passed pull request run and a skipped dispatched run, as GitHub lists them', async () => {
    const facts = await readQueueFacts(
      reader({
        ...responses,
        [page(runsPath)]: ok({
          total_count: 2,
          check_runs: [{ ...passingRun, id: 2, conclusion: 'skipped' }, passingRun],
        }),
      }),
      repository,
      request,
    );

    expect(admit(request, facts)).toEqual({ kind: 'admitted', pullRequestId: 'PR_kwDOexample42' });
  });

  it('waits for a required check that is still running, whatever conclusion GitHub lists beside it', async () => {
    const running = { ...passingRun, status: 'in_progress' };
    const facts = await readQueueFacts(
      reader({ ...responses, [page(runsPath)]: ok({ total_count: 1, check_runs: [running] }) }),
      repository,
      request,
    );
    expect(admit(request, facts)).toMatchObject({ reasons: [{ kind: 'waiting' }] });
  });

  it('treats an account GitHub does not know as a collaborator as having no access', async () => {
    const facts = await readQueueFacts(
      reader({
        ...responses,
        '/repos/owner/repo/collaborators/maintainer/permission': {
          status: 404,
          body: { message: 'Not Found' },
        },
      }),
      repository,
      request,
    );

    expect(facts.actorAccess).toBe('none');
  });

  it("admits a maintainer pull request whose author association reads as CONTRIBUTOR to the workflow token, because it decides by the author's write access", async () => {
    const facts = await readQueueFacts(
      reader({
        ...responses,
        '/repos/owner/repo/pulls/42': ok({ ...pullRequest, author_association: 'CONTRIBUTOR' }),
      }),
      repository,
      request,
    );

    expect(admit(request, facts)).toEqual({ kind: 'admitted', pullRequestId: 'PR_kwDOexample42' });
  });

  it('refuses a pull request by an organization member who has only read access to the repository', async () => {
    const facts = await readQueueFacts(
      reader({
        ...responses,
        '/repos/owner/repo/pulls/42': ok({ ...pullRequest, author_association: 'MEMBER' }),
        '/repos/owner/repo/collaborators/author/permission': ok({
          permission: 'read',
          role_name: 'read',
        }),
      }),
      repository,
      request,
    );

    expect(facts.authorAccess).toBe('read');
    expect(admit(request, facts).kind).toBe('refused');
  });

  it("reads the author and the dispatcher separately, so a maintainer cannot queue an outsider's pull request", async () => {
    const facts = await readQueueFacts(
      reader({
        ...responses,
        '/repos/owner/repo/pulls/42': ok({
          ...pullRequest,
          user: { login: 'outsider', type: 'User' },
        }),
        '/repos/owner/repo/collaborators/outsider/permission': {
          status: 404,
          body: { message: 'Not Found' },
        },
      }),
      repository,
      request,
    );

    expect(facts.actorAccess).toBe('maintain');
    expect(facts.authorAccess).toBe('none');
    expect(admit(request, facts).kind).toBe('refused');
  });

  it('refuses a pull request whose author account was deleted, without reading any access', async () => {
    const facts = await readQueueFacts(
      reader({ ...responses, '/repos/owner/repo/pulls/42': ok({ ...pullRequest, user: null }) }),
      repository,
      request,
    );

    expect(facts.pullRequest.author).toBeUndefined();
    expect(facts.authorAccess).toBe('none');
    expect(admit(request, facts).kind).toBe('refused');
  });

  it('fails instead of deciding when GitHub refuses a read it needs', async () => {
    await expect(
      readQueueFacts(
        reader({ ...responses, '/repos/owner/repo/pulls/42': { status: 403, body: {} } }),
        repository,
        request,
      ),
    ).rejects.toThrow('GitHub answered 403 when reading pull request 42');
  });

  it('reads the head repository so that a pull request from a fork is refused', async () => {
    const facts = await readQueueFacts(
      reader({
        ...responses,
        '/repos/owner/repo/pulls/42': ok({
          ...pullRequest,
          head: { ...pullRequest.head, repo: { id: 8, full_name: 'outsider/repo' } },
        }),
      }),
      repository,
      request,
    );

    expect(admit(request, facts).kind).toBe('refused');
    expect(facts.pullRequest.headRepositoryId).toBe(8);
  });

  it('reads a deleted source repository as unnamed, so admission refuses it', async () => {
    const facts = await readQueueFacts(
      reader({
        ...responses,
        '/repos/owner/repo/pulls/42': ok({
          ...pullRequest,
          head: { ...pullRequest.head, repo: null },
        }),
      }),
      repository,
      request,
    );

    expect(facts.pullRequest.headRepositoryId).toBeUndefined();
    expect(admit(request, facts).kind).toBe('refused');
  });

  it('reads every page of check runs, branch rules and statuses before deciding', async () => {
    const failedRun = {
      id: 101,
      name: 'Pull request checks',
      status: 'completed',
      conclusion: 'failure',
      app: { id: actionsApp },
    };
    const fullPage = Array.from({ length: 100 }, (_, index) => ({ ...passingRun, id: index + 1 }));
    const otherRules = Array.from({ length: 100 }, () => ({ type: 'deletion', parameters: null }));
    const facts = await readQueueFacts(
      reader({
        ...responses,
        [page(rulesPath)]: ok(otherRules),
        [page(rulesPath, 2)]: ok(rules),
        [page(runsPath)]: ok({ total_count: 101, check_runs: fullPage }),
        [page(runsPath, 2)]: ok({ total_count: 101, check_runs: [failedRun] }),
      }),
      repository,
      request,
    );

    expect(facts.requiredChecks).toEqual(ready.requiredChecks);
    expect(facts.checkRuns).toHaveLength(101);
    expect(reasons(facts)).toEqual([
      `required check Pull request checks has not passed at ${reviewed}; wait for it to succeed, or fix the change and review the new head`,
    ]);
  });

  it.each([
    [
      'check runs whose count exceeds the runs GitHub listed',
      { [page(runsPath)]: ok({ total_count: 2, check_runs: [passingRun] }) },
      'GitHub listed 1 of the 2 Pull request checks check runs; admission needs the complete list',
    ],
    [
      'statuses whose count exceeds the statuses GitHub listed',
      {
        [page(statusPath)]: ok({
          state: 'success',
          total_count: 3,
          statuses: [{ context: 'license/cla', state: 'success' }],
        }),
      },
      `GitHub listed 1 of the 3 statuses of ${reviewed}; admission needs the complete list`,
    ],
    [
      'check runs whose count changed between pages',
      {
        [page(runsPath)]: ok({
          total_count: 101,
          check_runs: Array.from({ length: 100 }, () => passingRun),
        }),
        [page(runsPath, 2)]: ok({ total_count: 102, check_runs: [passingRun, passingRun] }),
      },
      'GitHub counted 101 and then 102 Pull request checks check runs while admission read them; admission needs one complete list',
    ],
    [
      'a check run listed twice in place of another',
      { [page(runsPath)]: ok({ total_count: 2, check_runs: [passingRun, passingRun] }) },
      'GitHub listed one of the 2 Pull request checks check runs twice; admission needs each once',
    ],
    [
      'check runs without a count',
      { [page(runsPath)]: ok({ check_runs: [passingRun] }) },
      'the check runs total count is not a count',
    ],
  ])('fails instead of deciding on %s', async (_case, changes, message) => {
    await expect(
      readQueueFacts(reader({ ...responses, ...changes }), repository, request),
    ).rejects.toThrow(message);
  });

  it('fails instead of deciding when the branch rules run past the pages admission reads', async () => {
    const fullPage = Array.from({ length: 100 }, () => ({ type: 'deletion', parameters: null }));
    const pages = Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [page(rulesPath, index + 1), ok(fullPage)]),
    );
    await expect(
      readQueueFacts(reader({ ...responses, ...pages }), repository, request),
    ).rejects.toThrow(
      'GitHub listed more than 1000 rules of main; admission reads at most 10 pages and needs the complete list',
    );
  });

  it('rejects a pull request node id that is not a pull request id, so the enqueue never names another object', async () => {
    await expect(
      readQueueFacts(
        reader({
          ...responses,
          '/repos/owner/repo/pulls/42': ok({ ...pullRequest, node_id: 'I_kwDOissue' }),
        }),
        repository,
        request,
      ),
    ).rejects.toThrow('is not a pull request id');
  });
});
