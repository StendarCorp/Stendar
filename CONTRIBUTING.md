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

Give one agent responsibility for queueing each PR. When authorized to queue, use [review delivery](#check-coverage-before-handoff) with the handoff receipt. Confirm that [Queue a verified pull request](.github/workflows/merge-queue.yml) admitted the reviewed head and that the queue candidate passed. A dispatch ID alone proves neither. Investigate any admission failure before retrying. Use the squash queue for normal delivery. Keep the branch.

### Observe review coverage

The [coverage workflow](.github/workflows/review-coverage.yml) reports whether the recorded review covers the change. When the PR requires fix proof, the summary flags the separate private check. The observer cannot verify that proof, authenticate a reviewer, grant an exception or block a merge during the pilot. Keep every manual check above.

After checking the private reports, any fix proof and the PR plan, use the [delivery command](scripts/ci/review-delivery.ts) from a clean checkout of current protected `main`. Use the repository's Node version, `gh`, `unzip` and an authorized account with `GH_TOKEN` in the environment. Keep credentials out of arguments and reports. Replace the sample values with the PR number, current main and PR head SHAs, successful PR CI run ID, true round and verified verdict.

```sh
node scripts/ci/review-delivery.ts record '{"pullRequest":42,"base":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","head":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","prRun":123,"round":1,"verdict":"both-ready"}'
```

`record` runs **Observe review coverage** on `main`, waits for the exact run and compares the published decision with the submission. For a ready verdict it runs the [handoff check](#check-coverage-before-handoff) and stops. A hold or emergency simulation ends after recording. Only the separate `queue` command requests entry.

For an extra round after round three, which only a maintainer can approve, enter its true number and a short `goAhead` note (`go-ahead` in the workflow) saying that a maintainer gave the go-ahead for this extra round. Keep ticket IDs, links and names out of the note. The observer refuses a round above three without the note and refuses the note on any other round. It cannot verify the go-ahead itself. A successful retry cannot qualify that run ID. A separate run for the same base and head can qualify if its first attempt passed. Check the selected run and its plan. Choose `primary-ready` after the primary passes, including both components of a split review. Use `both-ready` when the primary and the independent second reviewer pass. Record `hold` to withdraw a pass. Keep private evidence out of workflow inputs.

If main advances before admission, refresh the PR and obtain CI evidence for the current comparison. To carry a pass, first [verify and record the carry](.agents/skills/warden-check/references/review-evidence.md#compare-the-plans-for-admission-and-the-queue). Enter the original PR CI run ID in `reviewedRun` (`reviewed-run` in the workflow). The observer reads the reviewed commits from that run, replays both plans and shows both comparisons. Omit this field for a fresh review, hold or emergency simulation.

A fresh review of a refreshed PR is a refresh-only round when the latest decision is ready and its reviewed head, or for a carried pass the head of the original review, is the last reviewed head, the new head adds only clean automatic merges of `main` that end with current `main`, with no other commits or conflict edits, and every required reviewer reports ready at the new head. A refresh-only round does not count toward the limit and needs no go-ahead. Enter that last reviewed head in `refreshOf` (`refresh-of` in the workflow) and keep the round and any note from the latest decision. The observer finds the latest earlier decision by confirming the history as described below, leaving out its own run, and refuses the round when it cannot confirm that history. It also checks each merge and refuses a round that does not qualify. A refresh review that reports findings counts as a normal round.

The observer checks the latest decision again at queue admission and on each merge candidate, including a manual queue entry. Check the queue base and candidate in its CI summary against the live merge group. The candidate can change its own workflow definition during the pilot. The observer looks back through 100 dispatches on main and retains records for 30 days. It confirms that history before it reads any decision. Each page must list as many runs as GitHub counts for it, every run needs an id, number and title and appears once in newest-first order, every run for the PR on the page it selects from must be in a state GitHub uses, and the newest of them must come from `main`. A creation time it uses to stop reading must be a valid time. History it cannot confirm leaves coverage unconfirmed. It never selects an older decision from that history or reports the decision as missing.

It reads the history again at the end of each check and compares it with the decision it read. Only a decision recorded later counts as a change. A missing decision, a different or older run in its place, or the same run listed with different details leaves coverage unconfirmed. A missing record, a failed newer dispatch or a queued head the latest decision does not cover leaves coverage unconfirmed. Record a fresh decision after checking the evidence again. The observer runs from the group base, so the change that adds or moves it or a script it runs is observed only after it lands.

#### Check coverage before handoff

Share the JSON receipt from standard output and the run links from standard error on the private review task. The receipt names the repository, PR, base, head, PR CI run, decision run and first successful check. Each agent verifies the public runs on GitHub and reads private evidence on the task. No shared checkout is needed.

After the [admission checks](#admit-the-pr), pass the original JSON receipt as one argument. Use the same protected checkout requirements as for `record`.

```sh
node scripts/ci/review-delivery.ts queue "$receipt"
```

`queue` verifies the first check, runs a distinct check on the same decision, then checks the current comparison, admission facts, queue membership and latest decision again. It dispatches the queue workflow once with the full reviewed head. Save both check IDs and the queue run ID on the task. For an authorized manual queue entry, use `check-only` in place of `queue`. It stops before dispatching the queue workflow. Repeat it after a delay.

If a check fails after recording, resolve the cause. With the same verified decision still current, run `node scripts/ci/review-delivery.ts resume "$pr" "$head" "$decision_run"` to obtain a new handoff receipt without recording again. If a write times out or lacks a run ID, check the dispatch history, decision and queue membership before any retry. Leave an uncertain request pending. If either commit or the decision changes, reassess the new comparison and obtain a new receipt.

Direct workflow dispatch and emergency procedures remain available. For a diagnostic, run **Check review coverage before handoff** on `main` with the PR number and full head SHA. A diagnostic produces no receipt. The check records nothing. It reads the latest decision and confirms that it passes, covers current `main` and that head, and matches its PR CI run, and that the PR meets the queue admission rules. A missing record, a failed or unfinished newer dispatch, a moved head or `main`, a decision that does not pass, or evidence it cannot read or confirm makes it fail.

It reads review history the same way queue admission does. It names whether the decision or the requested head is out of date, and reports anything it cannot read or confirm as unconfirmed, never as a missing or stale decision. That includes a failed or unfinished newer dispatch, history it cannot confirm as queue admission requires, a decision it cannot read or verify, and a missing or malformed head of `main` or the PR, which it checks before reading queue facts. If a decision recorded after the one it read appears during the check, it says so and asks for the check again. A missing decision, a different or older run listed in place of the decision it read, or the same run listed with different details is unconfirmed, never a newer decision. The job's `Ready to hand off` or `Not ready to hand off` annotation names the PR, the expected and recorded comparisons, the decision and CI runs, the round and the next step.

Only a confirmed missing, stale or incomplete review asks for a new decision. That includes a refused PR CI run, plan or emergency exception, and an exception that expired. Evidence that conflicts or that the check cannot process asks for a recheck, including an intervening change the planner could not classify or check against the reviewed paths, and a clock that reads before an exception was issued. An active hold keeps its own step even when its CI evidence is refused. Once the check has confirmed the review, a required check still running at the expected head asks you to wait and run the check again for that head, and the same decision then hands off. Any other admission refusal, an active hold, which comes before admission, and any cause the check does not recognize each name their own step and never ask for a new decision. Hand off only a ready result. It cannot verify private reports, reviewer identity or fix proof.

[`scripts/ci/review-enforcement.json`](scripts/ci/review-enforcement.json) sets whether the judge's decision is enforced. It reads `advisory` until a maintainer separately authorizes activation, and changing it to `enforced` is that activation. While it is advisory, the handoff check works as described above. With enforcement on, the handoff check and the final check before queueing use the [judge](#judge-review-with-the-protected-policy)'s own logic for the current comparison, so they agree with queue admission. An eligible emergency exception for the exact base and head then covers independent review on its own, and a hold, expiry, a moved commit or anything the judge refuses makes the check fail. The ready annotation names the exception run in place of a decision run. The delivery command still handles only ordinary decisions. For a PR covered by an exception, dispatch the check directly with the exception run ID as the expected decision, then dispatch the queue workflow with the same head. A file the check cannot read, or a mode other than `advisory` or `enforced`, makes the check fail in either mode.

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

Dispatch the observer with `emergency` and the current round. Use zero if review has yet to start. A change to either commit invalidates the simulation. Delete the variable after the exercise. The review policy workflow ignores this variable and every other variable. Once a maintainer activates the judge, [record an emergency exception](#record-an-emergency-exception) to defer review.

### Judge review with the protected policy

The [review policy workflow](.github/workflows/review-policy.yml) judges review coverage at queue admission and on every merge candidate, including a manual queue entry. It checks out the change, then switches to the merge base of the change and `main` before it installs or runs anything. A proposed change cannot supply the scripts that judge it.

The workflow definition comes from wherever GitHub loads it. Admission runs from `main` through the queue workflow. On `pull_request` and `merge_group` events GitHub loads the definition from the change itself until a maintainer requires the workflow through a ruleset pinned to a commit on `main`. The judge compares the definition it ran from with the protected version and names both origins in its summary. A changed definition could skip that comparison, so a pull request or merge group result is protected evidence only when the change leaves the workflow file alone or the ruleset pins it. Update the pin whenever the workflow changes on `main`, or the judge refuses every run. On a pull request the judge only reports what it loaded.

The judge accepts the latest decision when it covers the head and the plans match. It needs `primary-ready` for one required reviewer and `both-ready` for two. A decision can carry to a later queue base under the plan rules. Without such a decision it accepts a valid emergency exception for the exact base and head. A `hold` blocks even with an exception. To find the latest decision it reads review history back to when the PR opened, up to the 1,000 runs GitHub lists. It refuses an exception when it cannot read that far or cannot confirm the history it reads, and never falls back to an exception because of it. It finds the latest exception in emergency exception history the same way, under the same confirmation rules, and so does the private incident step. Exception history it cannot confirm leaves the exception unconfirmed, never missing, and the judge never selects an older exception from it.

Before it reports coverage, the judge reads the PR and the latest decision again, and the latest exception when it relied on one. It then checks the decision or exception again in full, including its eligibility and expiry, using that same read of the history rather than another one. At admission it also reads `main` again. A merge candidate keeps its own base, so it does not compare `main`. It reads the clock once those reads finish and judges expiry at that time. The judge refuses if any of these changed, stopped qualifying or expired while it worked. It compares the decision the same way the observer does, so only a decision recorded later reads as a change and anything else in its place leaves coverage unconfirmed. The judge reads no repository variables and no fix proof. When the PR owes fix proof, the summary says the private check still applies.

The judge blocks nothing until a maintainer makes it a required check or turns on [enforcement](#check-coverage-before-handoff). At admission the queue workflow requests entry only after the judge finishes. While enforcement is advisory, it then requests entry whatever the judge reported. With enforcement on, it requests entry once, only when the judge passed for the same PR, head, `main` and run attempt, and only after it reads the PR and `main` again and finds them unchanged. A pending, failed, unreadable or stale judgment requests nothing. In either mode, nothing is requested unless the job that reads the judgment succeeds. The merge candidate, including one from a manual queue entry, is judged again on its own evidence. A failed merge group run stays visible but not required. The change that adds the judge fails its own run, because `main` has no judge yet. To roll back, remove the required check or revert the workflow.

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
