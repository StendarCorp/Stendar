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

Use `feat/`, `fix/` or `chore/` branches and scoped Conventional Commits for commits and PR titles. Keep notes outside the repo. Inspect the full diff, save the [protected plan](scripts/ci/review-plan.ts), collect [selected proof](.agents/skills/warden-check/references/change-proof.md) and run [verify:change](.agents/skills/verify-stendar/SKILL.md) against live `origin/main` before pushing. Open one ready PR using the [template](.github/PULL_REQUEST_TEMPLATE.md). Include verification limits and primary sources for external claims.

### Admit the PR

Follow the [independent review procedure](.agents/skills/warden-check/references/review-evidence.md) for assignments, corrections and plan comparisons. Replan and reverify when either commit changes. Merge current main into the branch if CI used a stale base. Never rerun jobs or trigger CI with a needless push or PR state change.

Immediately before admission, confirm the live base and head, scope, holds and overlap in paths or behavior with open PRs. Require a maintainer PR from this repository into `main`, matching plans, a [handoff check](#check-coverage-before-handoff) that is ready at the reviewed head, authenticated passes for every slot, passing local verification, PR secret scan and required checks. Never waive a failed check or count a skip as a pass. Resolve blockers and holds. Escalate disputes, scope changes and gates you cannot fix. Prioritize failures of scheduled or manual runs on main separately.

Give one agent responsibility for queueing each PR. When authorized to queue, use [review delivery](#check-coverage-before-handoff) with the handoff receipt. Confirm that [Queue a verified pull request](.github/workflows/merge-queue.yml) admitted the reviewed head and that the queue candidate passed. A dispatch ID alone proves neither. Investigate any admission failure before retrying. Use the squash queue for normal delivery. Keep the branch.

### Observe review coverage

The [observer](.github/workflows/review-coverage.yml) reports coverage. During the pilot it cannot block merges, authenticate reviewers, verify private fix proof or grant exceptions. Keep every manual check.

Verify private reports, any fix proof and the PR plan. Run [review delivery](scripts/ci/review-delivery.ts) on clean, current protected `main` with the repo's Node version, `gh`, `unzip` and authorized `GH_TOKEN` in the environment. Keep credentials out of arguments and reports. Substitute the PR, current main and head SHAs, successful PR CI run ID, actual round and verified verdict.

```sh
node scripts/ci/review-delivery.ts record '{"pullRequest":42,"base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","prRun":123,"round":1,"verdict":"both-ready"}'
```

`record` dispatches **Observe review coverage** on `main`, confirms the exact run and decision, and runs the [handoff check](#check-coverage-before-handoff) only for ready verdicts. Only `queue` requests entry.

- Check the plan and CI run. Only a first-attempt pass qualifies. A separate run for the same commits can qualify. Use `primary-ready` when the primary passes (both components if split), `both-ready` after both reviewers pass, or `hold` to withdraw a pass. Keep private evidence out of inputs.
- Only for a maintainer-approved round above three, include its actual number and a short `goAhead` (`go-ahead`) confirming approval for that round without names, links or tickets. The observer cannot verify approval.
- If main moves, refresh the PR and get current CI evidence. Only to [carry a verified pass](.agents/skills/warden-check/references/review-evidence.md#compare-the-plans-for-admission-and-the-queue), supply the original PR CI run ID in `reviewedRun` (`reviewed-run`). Check both comparisons.
- A fresh refresh-only review requires the latest decision to be ready and identify the last reviewed head (original head for a carry). The new head adds only clean automatic merges of `main` ending at current `main`, with no other commits or conflict edits. Every required reviewer must report ready at the new head. Set `refreshOf` (`refresh-of`) to the last reviewed head. Keep the latest round and any note. No extra round or approval is due. Findings count normally.
- To queue PRs behind each other, get each PR reviewed as usual and the combined change reviewed too. For each PR behind another, set `groupTree` (`group-tree`) to the Git tree of `main` with the PRs ahead merged. It records that a reviewer also saw the PR on that content and never replaces the PR's own review. Each check covers only its own PR, so look at every member's check. To stop a held PR, take it out of the queue. GitHub then rebuilds the PRs behind it. Review and record the new group or refresh only for those whose check then refuses.

After queue dispatch, compare `current` in the [judge](#judge-review-with-the-protected-policy)'s admission summary with the `main` commit and PR head. For each merge candidate, including manual entries, compare `queue` in its summary with the live group's base and candidate commits.

The observer and the judge run from `main`, so script changes take effect after landing. During the pilot the candidate can change its own workflow. History is limited to 100 main dispatches and 30 days. Unconfirmed history, missing records, failed newer dispatches or uncovered heads require fresh evidence checks and a new decision. Never fall back to an older pass.

#### Check coverage before handoff

Share the JSON receipt (stdout) and run links (stderr) on the private review task. Each agent verifies public runs on GitHub and reads private evidence. After [admission checks](#admit-the-pr), pass the original receipt as one argument from the same protected environment as `record`.

```sh
node scripts/ci/review-delivery.ts queue "$receipt"
```

`queue` verifies the first check, runs a distinct check on the same decision and rechecks admission, comparison, queue membership and latest decision before dispatching once with the full reviewed head. Save both check IDs and the queue run ID on the task. For authorized manual entry use `check-only` instead and repeat after a delay.

The receipt must identify the latest handoff for that PR, head and decision. That handoff and every later prequeue check must pass on the first attempt at the main commit of the decision. The handoff must finish before the prequeue run starts. Equal timestamps do not prove this order. A diagnostic cannot stand in for either check.

At admission and on each merge candidate, the judge must confirm the same latest handoff and prequeue runs on both reads. During the advisory period, independently verify the handoff, prequeue results and all other admission evidence before dispatch or manual entry. Inspect the admission judgment after dispatch and the separate judgment on each merge candidate as soon as each is available. Manual entry gets only the candidate judgment.

A failed prequeue check invalidates the handoff even if a retry passes. Resolve the cause of any failed check. For the same current verified decision, get a fresh receipt with `node scripts/ci/review-delivery.ts resume "$pr" "$head" "$decision_run"`. If a write times out or lacks a run ID, check dispatch history, decision and queue membership before retrying. Leave uncertain writes pending. Reassess and obtain a new receipt after any commit or decision change.

For diagnostics dispatch **Check review coverage before handoff** on `main` with the PR number and full head SHA. It records nothing and produces no receipt. Inspect its annotation for comparisons, runs, round and next step. Hand off only a ready result. Recheck after a later decision. Treat inconsistent or incomplete history as unconfirmed. The check cannot verify private reports, identity or fix proof.

[Enforcement](scripts/ci/review-enforcement.json) stays `advisory` until a maintainer separately authorizes `enforced`. Unreadable or invalid mode fails the check. Once enforced, the [judge](#judge-review-with-the-protected-policy) also governs handoff and prequeue checks. For an eligible exception covering the exact comparison, dispatch **Check review coverage before handoff** on `main` with purpose `handoff`. After it succeeds, dispatch it again with purpose `prequeue`. Supply the same PR, full head SHA and exception run ID as the expected decision both times. Confirm both checks passed before dispatching the queue workflow with that head. The delivery command handles ordinary decisions only.

#### Simulate an emergency exception

Set `STENDAR_EMERGENCY_REVIEW` under **Settings → Secrets and variables → Actions → Variables**. Use the PR, full main and PR SHAs, UTC timestamps at most an hour apart and reason `incident`, `availability` or `funds-at-risk`. Variables and logs can be public. A variable cannot prove personal approval. Simulation leaves admission coverage unconfirmed.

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

Dispatch the observer with `emergency` and the current round. Use zero if review has yet to start. A change to either commit invalidates the simulation. Delete the variable after the exercise. The review policy workflow ignores this variable and every other variable. Once a maintainer activates the judge, [record an emergency exception](#record-an-emergency-exception) to defer review.

### Judge review with the protected policy

The [judge](.github/workflows/review-policy.yml) runs policy from the merge base with `main`. Admission uses the queue workflow on `main`. For `pull_request` and `merge_group`, trust the workflow only when unchanged or pinned by ruleset to a commit on `main`. A changed workflow could skip its own comparison. Update the pin whenever the workflow changes on `main` or the judge refuses runs. On PRs it only reports what it loaded.

The latest decision must cover the head and matching plans with `primary-ready` for one reviewer or `both-ready` for two. The judge reads nothing about the PRs ahead. The queue base must be covered in at least one of two ways. If everything ahead had landed when CI planned the queue commit, a pass may carry under the plan rules. A pass also covers a queue base whose Git tree equals the recorded `groupTree`, if the net change ahead shares no file with the PR, and the two hold no file of a money-path module, documents included, and need no second reviewer. Changes ahead that undo each other leave no net change, but the PR's own files still count. Otherwise only a valid exact exception can cover review. A hold always blocks coverage. The judge checks history since PR creation within GitHub's 1,000-run limit. Unconfirmed decision or exception history permits no fallback. It rechecks the PR, decision, applicable exception, expiry and admission base before reporting. Candidates retain their group base, which must still build on `main` until the candidate lands. Variables supply no proof. Fix proof remains private.

The judge blocks only if required or [enforced](#check-coverage-before-handoff). While it is required, keep the queue on `ALLGREEN` or on merging one entry at a time, because a pass says nothing about the PRs ahead. Admission waits for judgment and requires a successful result-reading job even in advisory mode, which otherwise permits entry regardless of verdict. Enforcement requires a pass for this PR, head, main and attempt, then unchanged PR and main before one request. Each merge candidate, including manual entries, gets a separate judgment. A failed merge group run remains visible but optional unless required. Initial rollout can fail until the judge exists on main. To roll back, remove the required check or revert the workflow.

### Record an emergency exception

Until a maintainer separately authorizes activation after testing and review, ordinary independent review stays mandatory for every PR. Before activation an exception defers nothing, and a recorded one is an exercise. Admit each PR as [Admit the PR](#admit-the-pr) describes.

After activation, an emergency exception defers only independent pre-merge review. CI, the secret scan, verification, holds, fix proof and the queue still apply. The maintainer, implementer, reviewer and team lead may each record one without a second approver. It needs failing main CI that blocks every PR (`main-ci-blocked`), an urgent security issue (`security`) or active financial harm (`financial-harm`). A review outage qualifies only alongside one of these. Slow reviews, convenience and exhausted review rounds never qualify.

1. Open the private incident ticket first. Record the invoker, repository, PR, full base and head SHAs, reason, review outage, why review cannot wait, the GitHub account that will dispatch the workflow and the time.
2. Dispatch [Record an emergency review exception](.github/workflows/emergency-review.yml) on `main`. Enter the PR number, current main and PR head SHAs, the successful PR CI run ID, the declared role and the reason code. Mark the review outage if it applies and confirm the incident is open. Keep names, tickets and private links out of the inputs.
3. From a fresh checkout of `main`, set `STENDAR_EMERGENCY_INCIDENT` to the incident JSON. When the PR owes fix proof, set `STENDAR_REVIEW_FIX_PROOF` as for a normal review. Run `node scripts/ci/emergency-incident.ts`. It checks the run against GitHub, the incident, the live PR and `main`, and the fix proof. It reads the live comparison again and reads the clock after that before it prints the private audit record and its digest.
4. The team lead stores the record on the private incident ticket and reads it back. Run `node scripts/ci/emergency-incident.ts step` with the readback in `STENDAR_EMERGENCY_RECORD` and the digest in `STENDAR_EMERGENCY_RECORD_DIGEST`. It refuses a readback that differs from the printed record. Before the first notice of an unmerged PR, it checks the exception, the live PR and `main` again, but not the fix proof. It reads the clock once those reads finish, uses that time for the notice and prints nothing if any of them changed or the exception expired. Then it prints the notice and the next record. If the PR merged while the step ran, run the step again, and it sends the notice with how the PR landed. If the step refuses because the exception expired or the PR changed otherwise, the exception can no longer be used. Note that on the incident and record a new exception if one is still needed. When the PR merges before that notice, the notice says how it landed. A merge after it brings no second notice. The next step prints what is due for how it landed.
5. Send the notice only in the team lead's direct Grok Bot chat with the maintainer, never in Slack or a shared channel. Store the next record and read it back. Check the handoff and queue the PR as [Check coverage before handoff](#check-coverage-before-handoff) describes for an exception.

The run keeps its record as an artifact for 90 days. The judge accepts it only from a successful first attempt of that workflow on `refs/heads/main` in this repository. Its workflow and policy files must match the protected version. The exception ends when either commit changes, when the PR merges and four hours after the run started. A rerun cannot renew it, so record a new one.

GitHub authenticates only the account that dispatched the run. The declared role, the reason and the incident opened first rest on the operator's word. The private incident check compares them later. Anyone with write access can dispatch the workflow.

The private audit record links the incident, the authorization, the notice, the merge, the follow-up, the retrospective and any escalation. It keeps a copy of the authorization, so the link outlives the artifact. The team lead owns it and keeps it as long as the incident ticket. Run `step` from a fresh checkout of `main` with read access to GitHub, as for the check. Each `step` run takes the stored readback and the digest the last run printed. It records at most one action and prints the next record and digest:

- Each step reads the merge from GitHub and refuses a record that disagrees with it. Run it from a full, not shallow, fresh checkout of `main` that holds the tip GitHub reports. After the merge it refuses a shallow checkout, because a shallow history can hide that what landed is the covered change. It refuses a landed commit that is not in that checkout or not on `main` on GitHub. Every step after the merge compares the landing again, so a landing of the covered head also needs the covered base and the PR head. Fetch the head first with `git fetch origin pull/<number>/head`. It refuses when either is missing. A PR merged before the exception was issued never used it, and the step refuses so the incident can be closed without a retrospective. A PR closed without merging keeps the record where it is, and the step refuses before the first notice once the exception expires.
- The step compares what landed with the covered change by content, using git 2.40 or later and no merge attributes from the checkout. A landing whose PR head differs from the covered head owes no retrospective under this exception, and the record keeps that. Any landing of the covered head owes one, even after the exception expired, because the judge may have accepted it before then. When the landed commit holds the covered base merged with that head, the review covers the base and head. When the base merge conflicts, the base is not in its history or the landed tree differs, the review covers what landed, from the base to the landed commit. The follow-up then says that use of the exception is not confirmed and the review is owed as a precaution, and so does the notice when the PR merged before it. The same holds for a landing of the covered change that merged at or after the exception expired. Either way the step then asks for a private follow-up linked to the incident.
- A later step refuses a record whose landing disagrees with the one it finds. That refusal also stops escalation, so treat it as part of the incident and escalate the review by hand in the same direct chat. Run the step again from a full fresh checkout of `main` with the base and PR head fetched. If it still disagrees, the maintainer decides the landing on the incident, and the retrospective review of the base to the landed commit stays owed. The stored record is then final, and the team lead tracks the follow-up, the review time and any escalation by hand on the incident.
- Open the follow-up and pass its ID in `STENDAR_EMERGENCY_FOLLOW_UP`.
- Pass the time the normal independent review finished in `STENDAR_EMERGENCY_REVIEWED_AT`. The record also keeps when you recorded it. The review is due within 24 hours of the merge.
- Run a step at least daily until the review is recorded. When the deadline passes before the review is recorded, or the review finished or was recorded at or after it, the step prints one escalation for the same direct chat. It does so even when the review is complete or the follow-up is not yet open.

A recorded time cannot be changed. The merge time is the time GitHub reports. A review time cannot be in the future, and a review cannot finish before the merge. After a restart, run the step with the stored readback, and it repeats nothing the record holds. When a message went out but its record could not be stored, store the record that step printed, and do not send the message again. Check the chat before you rerun a step whose result you lost. An outstanding review does not block another eligible emergency.

Test the policy with the `scripts/ci` and workflow hardening integration tests. A live exercise needs a separate maintainer decision. To roll back, stop dispatching the workflow and let open exceptions expire, or revert it.

### Verify the merge

For each `merge_group` candidate, read `TURBO_SCM_BASE` and `TURBO_SCM_HEAD` from [CI](.github/workflows/ci.yml). While the candidate exists, use GitHub's commit API to verify its sole parent is that base, its committer is GitHub and `commit.verification.verified` is true. Compare the queue plan and wait for required checks. Record the reviewed head, base, candidate, parent, tree, committer, verification and check links on the PR.

Confirm GitHub reports the PR merged and the landed commit is on freshly fetched `origin/main`. Require the same parent, committer, signature verification and tested tree. Record the landed commit and its evidence separately.
