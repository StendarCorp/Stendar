# Contributing

When live trading is enabled, Stendar can submit orders using real funds. Outside contributions are open in the areas listed below.

## What is open

These contributions are welcome:

- Bug reports and feature requests, through the GitHub issue templates.
- Questions, in [Discussions Q&A](https://github.com/StendarCorp/Stendar/discussions/categories/q-a) or by email to support@stendar.com. Never post a passphrase, key or token there.
- Pull requests that fix a bug, a test, or the documentation outside the money path.

The money path is not open to outside pull requests yet. It is the code that holds keys, passphrases, or recovery codes, decides who may act, or plans, places, or records orders. Today it includes `control/`, `features/`, `ai/mcp/`, the local runtime, the Coinbase provider, and the passphrase, approval, and emergency commands in `interfaces/cli/`. The build, release, and supply-chain files are closed too: `.github/workflows/`, `scripts/ci/`, `scripts/security/`, `patches/`, `package.json` files, and `pnpm-lock.yaml`. A maintainer closes an outside pull request that changes it. Report a bug in that code as an issue instead.

Never report a security vulnerability in an issue or a pull request. Follow [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md).

## Propose a change

1. For anything larger than a small fix, open an issue first. Describe the problem, not only the change you want. A maintainer answers whether a pull request would be accepted.
2. Fork [StendarCorp/Stendar](https://github.com/StendarCorp/Stendar), where development happens, and open your pull request against its `main` branch.
3. Follow the product principles and repository rules in [AGENTS.md](https://github.com/StendarCorp/Stendar/blob/main/AGENTS.md), whether you write the change yourself or with a coding agent. Maintainers handle review assignments and merge queue admission. Commit under your own name.
4. Fill in the pull request template, including the checks you ran and what they printed.
5. Sign the contributor licence agreement when the bot asks.

## Follow your contribution

Open the **Checks** tab on your pull request to see its automated results. If a maintainer accepts your change, they restate it and open a maintainer-owned pull request for delivery. Once the delivery pull request is open, the maintainer closes your original pull request with a link to it. Follow that link to see the checks and when your change lands. Once the maintainer-owned pull request enters the queue, its **Conversation** tab shows the queue status. The queue checks the proposed merge with the latest `main`. [GitHub's guide to viewing merge queues](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-a-pull-request-with-a-merge-queue#viewing-merge-queues)

## Sign the contributor licence agreement

Every contributor signs Stendar's contributor licence agreement (CLA) before their change can merge. This includes contributors whose change a maintainer remakes and credits in the delivery pull request. A bot checks each pull request and posts a link to sign when your signature is missing. You sign once.

The CLA grants Stendar a licence to your contribution. It does not assign your copyright to Stendar, so you keep it.

## Licence of your contribution

Your contribution is licensed under the licence of the files it changes. That is the GNU Affero General Public License, version 3 only, for the runtime, and the Apache License 2.0 for the SDK package `sdk/core`, which holds its own `LICENSE` file.

## Maintainer delivery

For scoped work in this repository, maintainers authorize agents to commit on a feature branch, push it, open a pull request and queue it once the checks below pass. Never push to `main`, rewrite pushed history, force-push or change Git configuration. Signing, releases, package publication and publishing credentials require separate authorization.

Use a `feat/`, `fix/` or `chore/` branch and scoped Conventional Commits for commits and PR titles. Keep working notes outside the repository. Inspect the full diff. Save the [protected plan](scripts/ci/review-plan.ts) and collect [the selected proof](.agents/skills/warden-check/references/change-proof.md). Run [verify:change](.agents/skills/verify-stendar/SKILL.md) against live `origin/main` before pushing. Open one ready PR using the [template](.github/PULL_REQUEST_TEMPLATE.md). Include verification limits and primary sources for external claims.

### Admit the PR

Follow the [independent review procedure](.agents/skills/warden-check/references/review-evidence.md) for assignments, corrections and plan comparisons. Replan and reverify when either commit changes. Merge current main into the branch if CI used a stale base. Never rerun jobs or trigger CI with a needless push or PR state change.

Immediately before admission, confirm the live base and head, scope, holds and overlap in paths or behavior with open PRs. Require a maintainer PR from this repository into `main`, matching plans, a [handoff check](#check-coverage-before-handoff) that is ready at the reviewed head, authenticated passes for every slot, passing local verification, PR secret scan and required checks. Never waive a failed check or count a skip as a pass. Resolve blockers and holds. Escalate disputes, scope changes and gates you cannot fix. Prioritize failures of scheduled or manual runs on main separately.

Dispatch [Queue a verified pull request](.github/workflows/merge-queue.yml) on `main` with the PR number and full reviewed head SHA. Investigate any admission failure before retrying. Use only the squash queue. Keep the branch.

### Observe review coverage

The [coverage workflow](.github/workflows/review-coverage.yml) reports whether the recorded review covers the change. When the PR requires fix proof, the summary flags the separate private check. The observer cannot verify that proof, authenticate a reviewer, grant an exception or block a merge during the pilot. Keep every manual check above.

After checking the private reports and the PR plan, run **Observe review coverage** on `main`. Enter the PR number, current main and PR head SHAs, successful PR CI run ID and round. For an extra round after round three, which only a maintainer can approve, enter its true number and a short `go-ahead` note saying that a maintainer gave the go-ahead for this extra round. Keep ticket IDs, links and names out of the note. The observer refuses a round above three without the note and refuses the note on any other round. It cannot verify the go-ahead itself. A successful retry cannot qualify that run ID. A separate run for the same base and head can qualify if its first attempt passed. Check the selected run and its plan. Choose `primary-ready` after the primary passes, including both components of a split review. Use `both-ready` when the primary and the independent second reviewer pass. Record `hold` to withdraw a pass. Keep private evidence out of workflow inputs.

If main advances before admission, refresh the PR and obtain CI evidence for the current comparison. To carry a pass, first [verify and record the carry](.agents/skills/warden-check/references/review-evidence.md#compare-the-plans-for-admission-and-the-queue). Enter the original PR CI run ID in `reviewed-run`. The observer reads the reviewed commits from that run, replays both plans and shows both comparisons. Leave this field empty for a fresh review, hold or emergency simulation.

The observer checks the latest decision again at queue admission and on each merge candidate, including a manual queue entry. Check the queue base and candidate in its CI summary against the live merge group. The candidate can change its own workflow definition during the pilot. The observer looks back through 100 dispatches on main and retains records for 30 days. A missing record, a failed newer dispatch or a queued head the latest decision does not cover leaves coverage unconfirmed. Record a fresh decision after checking the evidence again. The observer runs from the group base, so the change that adds or moves it or a script it runs is observed only after it lands.

#### Check coverage before handoff

Before handing the PR to whoever queues it, run **Check review coverage before handoff** on `main` with the PR number and full head SHA. It records nothing. It reads the latest decision and confirms that it passes, covers current `main` and that head, and matches its PR CI run, and that the PR meets the queue admission rules. A missing record, a failed or unfinished newer dispatch, a moved head or `main`, a decision that does not pass, or evidence it cannot read or confirm makes it fail.

It names whether the decision or the requested head is out of date, says to wait for an unfinished dispatch, and reports anything it cannot fully confirm as unconfirmed, never as a missing, stale or newer decision. That includes a short, incomplete or out-of-order review history, a run it cannot fully read, and a missing or malformed head of `main` or the PR, which it checks before reading queue facts. The job's `Ready to hand off` or `Not ready to hand off` annotation names the PR, the expected and recorded comparisons, the decision and CI runs, the round and the next step. Hand off only a ready result. Whoever queues runs it again just before admission. It cannot verify private reports, reviewer identity or fix proof.

#### Simulate an emergency exception

A repository variable cannot prove personal approval. A token with permission to edit variables can set the same value as the account owner. The observer records a valid simulation. At admission and in the queue the summary leaves coverage unconfirmed. The job log explains why.

Under **Settings → Secrets and variables → Actions → Variables**, set the repository variable `STENDAR_EMERGENCY_REVIEW` to one JSON object. Use the PR number, full main and PR SHAs, UTC timestamps at most one hour apart and a public reason code of `incident`, `availability` or `funds-at-risk`. Replace the example values. Variables and workflow logs can be public.

```json
{
  "pullRequest": 42,
  "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "head": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  "issuedAt": "2026-01-02T10:00:00Z",
  "expiresAt": "2026-01-02T10:30:00Z",
  "reason": "incident"
}
```

Dispatch the observer with `emergency` and the current round. Use zero if review has yet to start. A change to either commit invalidates the exception. Delete the variable after the exercise. The proposed exception covers independent review alone and requires retrospective review. Keep the normal queue, verification, holds and CI checks. Before activation, require a human-only approval channel, a workflow pinned outside the proposed change and a separate maintainer decision.

### Verify the merge

For each `merge_group` candidate, read `TURBO_SCM_BASE` and `TURBO_SCM_HEAD` from [CI](.github/workflows/ci.yml). While the candidate exists, use GitHub's commit API to verify its sole parent is that base, its committer is GitHub and `commit.verification.verified` is true. Compare the queue plan and wait for required checks. Record the reviewed head, base, candidate, parent, tree, committer, verification and check links on the PR.

Confirm GitHub reports the PR merged and the landed commit is on freshly fetched `origin/main`. Require the same parent, committer, signature verification and tested tree. Record the landed commit and its evidence separately.
