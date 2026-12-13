# Maintainer delivery

Maintainers authorize agents to commit scoped work on a feature branch, push it, open a PR and queue it once the gates below pass. Keep plans, notes, status reports and architecture decision records outside the repository. Commit the code, checks or maintained documentation that carry the decision. Use a `feat/`, `fix/` or `chore/` branch and scoped Conventional Commits. Preserve the history of `main`. Never push directly to it, rebase or squash a pushed branch, force-push, or change Git configuration. Publication, signing and release operations require separate authority. Never publish `@stendar/*` packages or add npm credentials or publishing paths during routine work.

## Prepare the change

1. Inspect the complete diff for scope, residue, secrets and user data. Check every staged file before committing. Run the [change planner](../../scripts/ci/review-plan.ts) from protected code. Save its JSON and collect [proof for each selected check](../skills/warden-check/references/change-proof.md) at the required stage.
2. Fetch `origin/main`. Run [verify:change](../skills/verify-stendar/SKILL.md) on the proposed head against the live base. Push the verified head to `origin` and open one PR ready for review. Use a scoped Conventional Commit title that explains the change in plain language. Follow the [PR template](../../.github/PULL_REQUEST_TEMPLATE.md). Describe the problem, solution, verification results and limits. Cite primary sources for external claims.
3. Request independent review through one private review task. For a Claude implementation, request a GPT primary. Internal reviews cannot replace this review. Follow the [review procedure](../skills/warden-check/references/review-evidence.md) for assignments, report authentication and corrections. Reviewers report findings without editing or merging. The implementer fixes confirmed defects within scope together and monitors CI and the queue through verified merge.
4. Repeat preparation on the same PR after corrections, within the three-round limit. Escalate disputes and exhausted rounds through the private procedure. If CI used an older base, merge current main into the branch and verify the result before pushing. Never rerun a job, push only for CI or change PR state to trigger a run.

## Admit the PR

Only a maintainer's PR from this repository into `main` can enter the queue. Follow [outside intake](issue-tracker.md#outside-text) for contributions and dependency updates.

- Compare the saved plan with the successful PR CI plan under [review evidence](../skills/warden-check/references/review-evidence.md). Replan and reverify when either commit changes. Check which authenticated passes still apply. Require a ready verdict for every slot. A split primary needs both component reports. Resolve all blockers.
- Require passing local verification against the live base and a passing PR secret scan and required checks at the current head. A skipped check cannot count as a pass. Never waive a failed gate. A failed scheduled or dispatched run on main does not block merges. Prioritize its fix.
- Immediately before admission, reread the head and live base. Check drift, scope, holds and both path and behavioral overlap with open PRs. Escalate out-of-scope changes, gates you cannot fix and decisions reserved for a human maintainer.

Dispatch [Queue a verified pull request](../../.github/workflows/merge-queue.yml) on `main` with the PR number and full reviewed head SHA. [Admission](../../scripts/ci/queue-admission.ts) checks the author's repository permission. The enqueue job binds `expectedHeadOid` to that head. Never bypass the squash queue or use auto-merge. If admission fails, check why and refresh stale evidence before retrying. Keep the PR branch.

## Verify the merge

1. Find the exact `merge_group` run. Read `TURBO_SCM_HEAD` and `TURBO_SCM_BASE` from the [CI logs](../../.github/workflows/ci.yml). While the group exists, use GitHub's commit API to confirm the candidate has one parent equal to that base, GitHub as committer and `commit.verification.verified` equal to `true`.
2. Compare the queue plan with the reviewed plan and protected replay under [review evidence](../skills/warden-check/references/review-evidence.md). Wait for required checks on that candidate. Record the reviewed head, group base, candidate, parent, tree, committer, verification result and check links on the PR. Repeat for every replacement candidate.
3. Confirm GitHub reports the PR merged into `main`. Fetch `origin/main` and confirm its history includes the reported commit. Verify the same single parent, committer and signature requirements through GitHub's commit API. Require the landed tree to equal the tested tree. Record the landed SHA, parent, tree, committer and verification result separately on the PR.
