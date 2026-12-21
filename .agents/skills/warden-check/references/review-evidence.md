# Hand off a review and verify its evidence

## Assign the pinned change

The implementer saves the protected planner's JSON with the review record. For a PR targeting protected main, `base` is the event's target tip and `head` is the proposed commit. The planner uses their common ancestor (`mergeBase`) to find changed files. For a PR targeting an unmerged stack parent, plan the full proposed stack from the unique common ancestor of the target and protected main. Load the planner and model drivers from that protected commit. Retarget the PR to main and verify the resulting comparison before admission.

For every PR, create or reuse one private review task under the implementation task. Route it to the independent primary reviewer even when `pnpm money-path` reports no match. Keep the same task through merge. The implementer keeps the original task, handles all corrections and monitors CI and the queue. Reviewers return their reports on the review task and never change the branch.

Send each reviewer the repository, reachable commit, base and head SHAs, approved scope, round, assignment, protected plan and relevant proof. Exclude the other reports for this round from the assignment. When several reports are due, keep each report in its originating session until all reviewers finish. Share only completion status on the task in the meantime. Then post the reports together. Check both SHAs before reviewing. Follow the version 2 plan's `reviewerCount`. It counts review slots, not component sessions.

- **Primary review on every PR.** A fresh reviewer from a different model vendor than the implementer checks [standards and spec](../../code-review/SKILL.md) and [correctness](../SKILL.md) together in one read-only session by default.
- **Split primary.** The primary slot may instead take two assignments: one fresh, read-only session for standards and spec, and one for Warden correctness. Both sessions are independent of the implementer, come from a model vendor different from the implementer's, and review the same pinned base and head in the same round. Record both reports on the same private review task, with distinct session references and matching base, head and round. Authenticate each report before recording one primary verdict. A missing report keeps the primary pending, and an unresolved finding in either report blocks it. Splitting does not use an extra round.
- **Two reviewers.** Dispatch the primary review and a fresh, read-only session from the implementation vendor concurrently. Give both the same comparison and evidence. Neither sees the other's report until both finish. The second reviewer independently examines the high-risk behavior and its proof. It stays independent of a split primary's sessions and is never one of them.

Reserve the second review for changes that directly determine who can move funds, the submitted terms or number of executions, or whether an executable passes authenticity checks. The review count does not follow the verification depth. If the primary reviewer discovers such a risk on a single-review assignment, record the reason and request a second review with `dual-ready` or `dual-findings`. The prefix adds the second reviewer to this round even if the primary reviewer found no defects. Keep its review independent and retain the primary report.

## Prove each correction

Use the private review task for evidence that must cross platforms. Include the protected plan as JSON. The agent that runs a check records the command, relevant inputs, commit IDs and observed results there. Cite reachable commits and shared CI runs. A local path, transcript or link to a private workspace cannot supply another reviewer’s evidence. Remove sensitive values. Keep concurrent reports separate until all reviewers finish.

For each confirmed finding, record the cause, where else you looked for it and what prevents it from recurring. If an existing check missed the bug, explain why and repair the check or how it runs. Findings can share proof when it demonstrates the correction for each one.

Show the expected failure on the faulty revision and a pass on the corrected head. For a bug introduced within the PR, use the earlier faulty head or reverse just the correction in isolation. Include enough detail to repeat that comparison. For a rule that must hold across sequences of actions, name the invariant and exercise it in a model or against an independent reference. Follow the [change plan](change-proof.md) for required models and checks.

For a claim that requires judgment, explain what a deterministic check cannot establish and how you assessed it. Each assigned reviewer checks the evidence in the normal follow-up. Missing proof keeps the finding open.

### Prepare and check each assignment

Keep a private review record for the PR outside the checkout and update it in place for each assignment. Run both commands from a clean checkout of protected main that holds every commit the record names.

```sh
node scripts/ci/review-assignment.ts prepare record.json assignments/
node scripts/ci/review-assignment.ts check record.json primary=primary.md second=second.md
```

Both commands check the record and the commits it names. `prepare` writes one assignment per reviewer and a public `pr-summary.md`. Every assignment carries the same evidence block and differs only in its reviewer's role, session and duty. Post each assignment to the private review task as written. `check` reads the copies actually delivered and names each copy, finding and demonstration to repair. It reports `complete` only when every result is observed and confirmed and every reviewer's copy matches the record, including every part of its Markdown and the tag of its one evidence fence. Pending results report `pending`. Both commands print only roles, IDs, field names, commits and run numbers, never record text.

The record is JSON with exactly these fields:

- `version` is `1`, `repository` is `StendarCorp/Stendar` and `pullRequest` is the PR number.
- `scope` is the approved scope.
- `assignments` lists every assignment in order, starting with the full first review. Each has a `kind` (`full`, `follow-up` or `refresh-only`), the `comparison` (`base`, `head`, `mergeBase`), `refreshOf` and `decision`. The first entry is the original reviewed comparison and the last is the current one. Only a refresh-only assignment sets `refreshOf`, the head of the assignment just before it, and `decision`, the latest review decision it carries: the decision `run`, its `verdict`, the `head` it covers and its `round`. Other assignments set both to `null`. The decision must be ready, cover that head and keep the counted round. The command checks these against the record. The protected review policy still checks the decision run itself when the round is recorded. A refresh-only assignment must add only clean merges of the current main, by the same rule as a recorded refresh-only round. It counts toward the round limit only if a reviewer reports a finding, and its assignment says which round it would then be.
- `plan` is the saved protected planner's JSON for the current comparison. Both commands plan the current comparison again from the checkout and refuse a plan that differs. `escalation` is `null` or the `reason` a second reviewer was added.
- `reviewers` lists each assigned `role` (`primary`, or `standards` and `correctness` for a split primary, plus `second`) and its `session` reference. Each reviewer names a different session. The record cannot show that sessions are independent, so that stays with the review procedure.
- `verification` holds the `comparison` (`base`, `head`) the verifier ran on, which must be the current one, the verifier's `run` at the current head and the PR's `fixProof` JSON or `null`. When the plan requires a fix proof, a missing one is pending, and a recorded one must pass the same check as the plan comparison tool. `queue` is `null` or the queue evidence: the `candidate`, its parent `queueBase` and the `run` at that candidate. The candidate must also pass the plan comparison tool's `candidate` check against the current comparison.
- `findings` lists each finding by `id` (`A`, `B2`) with a `summary` and a `disposition`: `confirmed` with its `cause`, `similarLocations`, `demonstrations` and any `judgment` (`why`, `checkedBy`, `how`); `rejected` with its `evidence`; or `duplicate` `of` another finding.
- `demonstrations` lists each demonstration by `id` (`D1`) with the `faulty` revision (`revision` and its `commit`, or `reversal` `of` the correction commit, run on the current head), the `input`, the `command`, the named `assertion` (`file`, `test`), the `expected` failure for each finding it claims, and a `faultyResult` and `correctedResult`. A demonstration that claims more than one finding also records the `judgment` (`why`, `checkedBy`, `how`) that one observation proves each of them. So does every demonstration that shares its `faulty` revision and `assertion` with another demonstration for a different finding, because they record the same observation.

A result is `pending` with a `reason`, or `observed` with the `outcome`, the reported `assertion`, the actual failure `message`, the `run` and `confirmedBy`, the operator who ran the command or read the run. A run is a shared GitHub Actions `run` and `attempt` at a `commit`, or an `operator` run at a `commit`.

A confirmed finding needs a demonstration or a recorded judgment. An exemption alone covers no finding. The faulty result must fail on the named assertion with each expected failure in its message, and the corrected result must pass at the current head. The faulty revision or reversed commit must be in the history of the commit the corrected result ran on, and a reversal runs on that same commit. A refresh-only assignment carries demonstration results from the head it refreshes, but the verification run must be at the current head. A missing or unrelated assertion, a setup error, skip or timeout, an unconfirmed result, a stale comparison or a local-only reference keeps the finding open. Git confirms the commits and their ancestry. It never shows that a test ran.

## Resolve findings in at most three rounds

Count rounds per PR across pushes, retries, task handoffs and restarts. Both reviewers on the same assignment count as one round. A duplicate delivery, a pending reviewer, a CI retry or an eligible base refresh consumes no additional round. A refresh-only round consumes none either. In such a round, the new head adds only clean automatic merges of protected main to the last head that every reviewer reported ready, with no other commits or conflict edits, and every assigned reviewer reports ready at the new head. A refresh review that reports findings counts as a normal round.

1. In round one, review the full change. In every round, wait for all assigned reports before making corrections. Keep missing reports pending. A ready result from every reviewer with no unresolved blockers ends review immediately.
2. The implementer combines duplicate findings, checks each claim against the code and evidence, and records one disposition per item. Record the evidence for any rejection. Delegate focused investigation, correction or verification as needed. Before requesting an extra full review, record the specific unresolved risk that warrants it. Extra sessions cannot restart or extend the round limit. A single reviewer can establish a defect. Escalate unresolved material disagreement, especially financial risk, to a maintainer and block admission. The implementer cannot turn a reviewer's findings verdict into a pass.
3. If another round is available, fix the confirmed defects together. Replan and reverify the corrected change. On the same task, send the assigned reviewers the combined findings, dispositions, prior comparison, corrective diff and updated proof. Rounds two and three cover those findings and any changed behavior or regressions since the preceding review. Do not repeat discovery on unchanged code. Each required reviewer checks the shared list, regardless of who reported an item.
4. After round three, if findings remain or another counted review would be required, stop automated work and escalate the blocked PR for a human decision. A refresh-only review may still run. If it reports findings, it counts as an extra round, so escalate before correcting anything. Never start a fourth round, reset the count or admit the PR on a timeout. Carry forward unresolved findings and any remaining verification limits.

## Verify each report

When the review service is active, verify its signed receipt for each [report](../SKILL.md#output-format). A missing or invalid receipt blocks admission. Never substitute manual evidence for a required receipt or check.

During the maintainer-authorized manual process, the agent that ran or dispatched each review checks the original reviewer session against its assignment. After all reviewers finish, that agent posts the full report on the private review task and confirms that the verdict and evidence match the original output. Do this for each component of a split review. Identify the session that did the review, even when a coordinator posts the report.

Before admission, the implementer matches each report to the assigned repository, PR, base and head SHAs, depth, round, vendor, role and session reference. Check coverage against the protected plan and any escalation. Evaluate the findings against the code and evidence. In the manual process, the reporting agent's explicit confirmation authenticates the matching report. The implementer need not open another agent's transcript or ask a maintainer to confirm a routine pass.

Keep admission blocked if evidence is missing, inconsistent or disputed. Ask the reporting agent to resolve it on the same task. Escalate unresolved cases to a maintainer. A status, label or bare verdict cannot establish a pass.

## Record the result on the PR

For the review summary, publish only the base, head, depth, round, required reviewer count, verdict for each slot and a link to the public CI plan when available. Keep private task links, accounts, sessions, assignments and sensitive findings out of the public summary.

## Compare the plans for admission and the queue

Run the comparison tool from a clean checkout of protected main. Obtain the original base, head, and saved plan (`reviewed.json`) from the authenticated review record. For the current PR, take the base and head from GitHub and download `pr.json` from the successful planning job's `stendar-review-plan` artifact. Verify the repository, event, workflow, and commits for each download. When the PR run used an older base, merge current main into the branch and push the resulting change.

A pass may carry forward when main advances. Compare the net change between the two protected tips. Identical Git trees need no plan for that interval. Otherwise, whenever main changed anything, the new head must extend the reviewed head only through clean automatic merges of protected main, ending with current main. The net change must leave all the PR's paths alone and change no repository-wide input. Those inputs are every path in the [policy root](../../../../scripts/security/policy-root.json), everything under `.github`, the root manifest, workspace file, lockfile, `.nvmrc` and `patches`, the root TypeScript, Turbo, lint and format settings, `scripts/lint`, `scripts/security`, `formal`, shared helpers directly under `tests`, `tooling/verify-stendar`, and policy documents and agent settings. The protected planner must classify that exact net change on the protected tips and in the clean merged trees for the reviewed and prospective comparisons, including their dependency graphs. If the planner cannot establish either context, the pass cannot carry forward. Whatever the net change's own depth, it must also stay uncoupled from the PR in both merged trees. No changed path on main may belong to a money-path or custody module, share a module owner or workspace package with a PR path, or import code the resolver cannot read. No import chain may connect them in either direction. Every file those chains reach, declaration files included, must parse, and the shared import resolver must classify all of its imports, so a package import counts only when the lockfile pins it unambiguously to a registry package. A reached file whose imports the resolver does not read, a reached entry that Git does not record as a regular file, a file with reference directives, ambient module, global or global namespace declarations, or no module syntax, and a JavaScript file whose attached documentation imports a type also need a fresh review. Otherwise the PR needs a fresh review. Compare each PR diff from its own merge base. Every changed path, before and after file mode, and before and after object must match exactly, including whitespace. The current plan must fit within the reviewed depth, reviewer count, checks and models.

Check that the original authenticated passes cover the current assignments, including any explicit escalation. If a slot lacks a pass, obtain the missing result within the round limit. For a correction or ineligible carry, use the next round to review the changed comparison, including newly affected behavior. If the prior review cannot establish what remains covered, hold for a maintainer.

Record a successful carry as its own event in the trusted review channel. Record the original and current commit pairs, exact change comparison, net path overlap, intervening plan, current obligations, and the original authenticated runs used for each role. Keep the signatures bound to their original assignments. Summarize the decision and commit pairs on the PR.

When the current PR plan selects `fix-proof`, the implementer copies the successful verifier summary’s `reviewFixProof` JSON to the private task. For both commands below, the delivery agent sets `STENDAR_REVIEW_FIX_PROOF` to that JSON as data. Use the current PR result even if the squash drops the check.

The command checks the base, head and fix commits against Git. For `matched-exemption`, it also matches every reason to the commit trailers. For `reported-assertion`, it checks that the file is a changed test, the name is nonblank and the reported outcomes show two assertion failures on the base and a pass on the merged tree. Git cannot establish which tests ran or how they ended. On the private task, the agent that ran the verifier confirms that the test name and outcomes match the verifier report. Reviewers judge what the assertion proves or whether the exemption is justified.

```sh
node scripts/ci/compare-review-plans.ts pr "$repo" "$base" "$head" reviewed.json pr.json --reviewed "$reviewed_base" "$reviewed_head"
```

For the queue, identify the single-PR candidate and verify the live base, signed commit, parent and expected tree under [maintainer delivery](../../../../CONTRIBUTING.md#verify-the-merge). Download `queue.json` from the successful plan job on that exact `merge_group` candidate. Check the candidate against the reviewed comparison before accepting its checks.

```sh
node scripts/ci/compare-review-plans.ts queue "$repo" "$base" "$head" reviewed.json pr.json "$candidate" queue.json --reviewed "$reviewed_base" "$reviewed_head" --queue-base "$queue_base"
```

Every new PR comparison needs its own local verification and CI evidence. Every rebuilt queue candidate needs its own CI evidence. Pending CI or a missing, expired, or mismatched artifact keeps admission waiting for valid evidence. Retain eligible receipts while obtaining it. The comparison tool checks Git and the plans. The merger verifies receipt coverage and the proof for each selected obligation in [change proof](./change-proof.md).
