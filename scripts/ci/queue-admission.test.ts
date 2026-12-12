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
  pullRequest: {
    id: 'PR_kwDOexample42',
    state: 'open',
    merged: false,
    draft: false,
    head: reviewed,
    base: 'main',
    authorAssociation: 'MEMBER',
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
  return decision.kind === 'refused' ? decision.reasons : [];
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

  it.each(['CONTRIBUTOR', 'FIRST_TIME_CONTRIBUTOR', 'NONE'])(
    'refuses a pull request whose author association is %s',
    (authorAssociation) => {
      expect(reasons(withPullRequest({ authorAssociation }))).toEqual([
        `pull request 42 has author association ${authorAssociation}; only a maintainer account's pull request is queued, and a maintainer re-makes an outside change in their own pull request`,
      ]);
    },
  );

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
    head: { sha: reviewed, ref: 'feat/queue' },
    base: { ref: 'main' },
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

  const responses = {
    '/repos/owner/repo/collaborators/maintainer/permission': ok({
      permission: 'write',
      role_name: 'maintain',
    }),
    '/repos/owner/repo/pulls/42': ok(pullRequest),
    '/repos/owner/repo/rules/branches/main?per_page=100': ok(rules),
    [`/repos/owner/repo/commits/${reviewed}/status?per_page=100`]: ok({
      state: 'success',
      statuses: [{ context: 'license/cla', state: 'success' }],
    }),
    [`/repos/owner/repo/commits/${reviewed}/check-runs?check_name=Pull%20request%20checks&filter=latest&per_page=100`]:
      ok({
        total_count: 1,
        check_runs: [
          { name: 'Pull request checks', conclusion: 'success', app: { id: actionsApp } },
        ],
      }),
    [`/repos/owner/repo/commits/${reviewed}/check-runs?check_name=license%2Fcla&filter=latest&per_page=100`]:
      ok({ total_count: 0, check_runs: [] }),
  };

  it('reads the pull request, the dispatcher, the ruleset checks and the results at the reviewed head into facts that admit it', async () => {
    const facts = await readQueueFacts(reader(responses), repository, request);

    expect(facts).toEqual({
      actorAccess: 'maintain',
      pullRequest: { ...ready.pullRequest, authorAssociation: 'OWNER', labels: ['enhancement'] },
      requiredChecks: ready.requiredChecks,
      checkRuns: ready.checkRuns,
      statuses: ready.statuses,
    });
    expect(admit(request, facts)).toEqual({ kind: 'admitted', pullRequestId: 'PR_kwDOexample42' });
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

  it('fails instead of deciding when GitHub refuses a read it needs', async () => {
    await expect(
      readQueueFacts(
        reader({ ...responses, '/repos/owner/repo/pulls/42': { status: 403, body: {} } }),
        repository,
        request,
      ),
    ).rejects.toThrow('GitHub answered 403 when reading pull request 42');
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
