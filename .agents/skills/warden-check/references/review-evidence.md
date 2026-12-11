# Hand off a review and verify its evidence

## Hand the pinned change to the next reviewer

A review family identifies the model vendor. Fresh sessions, accounts and model variants from one vendor belong to one family. The implementation family is the vendor that made the change. Maintainers designate the single-Warden reviewer and the two distinct vendor families in their review assignments.

The author saves the protected planner's JSON with the review record. For a PR targeting protected main, `base` is the event's target tip and `head` is the proposed commit. The planner uses their common ancestor (`mergeBase`) to find changed files. For a PR targeting an unmerged stack parent, plan the full proposed stack from the unique common ancestor of the target and protected main. Load the planner and model drivers from that protected commit. Retarget the PR to main and verify the resulting comparison before admission.

| Required Wardens | Who reviews and when                                                                                                                                                                                                               |
| ---------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|                0 | Complete the separate standards and spec reviews. Record that zero Wardens were due.                                                                                                                                               |
|                1 | Assign the designated reviewer a fresh session. If that is the implementation family, finish it before opening. If it is the other family, hand over the pinned change privately or open the maintainer PR and hand it over there. |
|                2 | The implementation family finishes a fresh Warden first. After it passes, hand the same comparison to the other vendor for the second Warden. The second reviewer can use the open PR.                                             |

The author gives the next reviewer a reachable commit or maintainer branch, the base and head SHAs, their review slot, the approved scope, the saved plan and the relevant proof. Verify the repository and both SHAs before reading code. A pending slot stays pending until the assigned reviewer returns a verdict. After addressing a finding, the author explicitly requests fresh reviews on the corrected comparison. Include the original finding in the assignment for the role and family that reported it. The finding stays open until that reviewer role and family return a fresh signed pass covering it, even if the new plan requires fewer Wardens.

If reviewers disagree about whether a finding is a defect, ask a maintainer at once. After three distinct review rounds return findings on the same change, stop and ask a maintainer. Count rounds across fixes and reviewers. A duplicate report counts once. After a slot has been pending for two hours, remind its assigned reviewer. Keep the PR out of the queue while a required pass or a maintainer decision is outstanding.

## Record the result on the PR

Record the exact base, head, verification depth, required Warden count, and a link to the public CI plan when available. List the status of the standards and spec reviews. For each Warden, record the slot, the family relative to the author (implementation or other), and the verdict (pending, findings or ready). For a zero-Warden change, write `Wardens required 0, completed 0`. A missing receipt leaves the requirement unresolved.

A reviewer delivers the full [Warden report](../SKILL.md#output-format) through the trusted review channel. Before marking a slot ready, the merger verifies the signed result against the assigned change, review role, and family. A comment on GitHub or in the issue tracker never counts as a verdict. The public receipt summarizes the authenticated result. Keep accounts, private assignments, sessions, and sensitive findings out of the public receipt. Link only to public evidence.

## Compare the plans for admission and the queue

Run the comparison tool from a clean checkout of protected main. Obtain the original base, head, and saved plan (`reviewed.json`) from the authenticated review record. For the current PR, take the base and head from GitHub and download `pr.json` from the successful planning job's `stendar-review-plan` artifact. Verify the repository, event, workflow, and commits for each download. When the PR run used an older base, merge current main into the branch and push the resulting change.

A pass may carry forward when main advances. Compare the net change between the two protected tips. Identical Git trees count as zero Wardens and need no plan for that interval. Otherwise, the net change must leave all the PR's paths alone. The protected planner must classify that exact net change on the protected tips and in the clean merged trees for the reviewed and prospective comparisons, including their dependency graphs. Each context must require zero Wardens. Request fresh review when the planner cannot establish either context. Compare each PR diff from its own merge base. Every changed path, before and after file mode, and before and after object must match exactly, including whitespace. The current plan must fit within the reviewed depth, Warden count, checks, and models.

Check each original signed pass against the current assignment. Standards and spec each need their own pass from the implementation family. Each required Warden needs a pass from the family designated for that slot. If two Wardens drop to one, use the designated single reviewer's pass. A comparison that qualifies can still lack a pass. Request the missing review in order. Restart the reviews after an author fix or when the changes fail the carry-over conditions.

Record a successful carry as its own event in the trusted review channel. Record the original and current commit pairs, exact change comparison, net path overlap, intervening plan, current obligations, and the original signed runs used for each role. Keep the signatures bound to their original assignments. Summarize the decision and commit pairs on the PR.

```sh
node scripts/ci/compare-review-plans.ts pr "$repo" "$base" "$head" reviewed.json pr.json --reviewed "$reviewed_base" "$reviewed_head"
```

For the queue, identify the single-PR candidate and verify the live base, signed commit, parent and expected tree under [pull request delivery](../../../../AGENTS.md#pull-request-delivery). Download `queue.json` from the successful plan job on that exact `merge_group` candidate. Check the candidate against the reviewed comparison before accepting its checks.

```sh
node scripts/ci/compare-review-plans.ts queue "$repo" "$base" "$head" reviewed.json pr.json "$candidate" queue.json --reviewed "$reviewed_base" "$reviewed_head" --queue-base "$queue_base"
```

Every new PR comparison needs its own local verification and CI evidence. Every rebuilt queue candidate needs its own CI evidence. Pending CI or a missing, expired, or mismatched artifact keeps admission waiting for valid evidence. Retain eligible signed receipts while obtaining it. The comparison tool checks Git and the plans. The merger verifies receipt coverage and the proof for each selected obligation in [change proof](./change-proof.md).
