# Hand off a review and verify its evidence

## Hand the pinned change to the next reviewer

A review family identifies the model vendor. Fresh sessions, accounts and model variants from one vendor belong to one family. The implementation family is the vendor that made the change. Maintainers designate the single-Warden reviewer and the two distinct vendor families in their review assignments.

The author saves the protected planner's JSON with the review record. Its `base` is the tip of the PR's target branch at planning time. Its `head` is the proposed commit. Its `mergeBase` is the common ancestor used to find changed files. Use protected code to read both commits as data. Treat a stack parent as proposed code until it lands on protected main.

| Required Wardens | Who reviews and when                                                                                                                                                                                                               |
| ---------------: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|                0 | Complete the separate standards and spec reviews. Record that zero Wardens were due.                                                                                                                                               |
|                1 | Assign the designated reviewer a fresh session. If that is the implementation family, finish it before opening. If it is the other family, hand over the pinned change privately or open the maintainer PR and hand it over there. |
|                2 | The implementation family finishes a fresh Warden first. After it passes, hand the same comparison to the other vendor for the second Warden. The second reviewer can use the open PR.                                             |

The author gives the next reviewer a reachable commit or maintainer branch, the base and head SHAs, their review slot, the approved scope, the saved plan and the relevant proof. Verify the repository and both SHAs before reading code. A pending slot stays pending until the assigned reviewer returns a verdict. The author handles findings and sends the fixed comparison back through all required reviews. If reviewers disagree or progress stalls, keep the PR out of the queue and ask a maintainer to resolve the disagreement. An escalation grants no pass.

## Record the result on the PR

Record the exact base, head, verification depth, required Warden count, and a link to the public CI plan when available. List the status of the standards and spec reviews. For each Warden, record the slot, the family relative to the author (implementation or other), and the verdict (pending, findings or ready). For a zero-Warden change, write `Wardens required 0, completed 0`. A missing receipt leaves the requirement unresolved.

A reviewer delivers the full [Warden report](../skills/warden-check/SKILL.md#output-format) through the trusted review channel. Before marking a slot ready on the PR, the merger checks the underlying authenticated result or the reviewer returns the verdict through a maintainer-verified channel. A copied author summary supplies no independent evidence. Keep accounts, private assignments, sessions, and sensitive findings out of the public receipt. Link only to public evidence.

## Compare the plans for admission and the queue

Use the protected tool below from a clean checkout of the live main base. For admission the PR must target main. Save the approved review's plan as `reviewed.json`. Download the `stendar-review-plan` artifact from the successful planning job of the maintainer PR's own CI run as `pr.json`. Check the run's repository, event, workflow, base and head. A new target tip or head requires new reviews, verification, and a matching CI plan. If CI recorded an older base, merge the current target into the maintainer branch and push the updated head. Review and verify the resulting comparison. An empty push or a rerun of an old event cannot refresh its base.

```sh
node scripts/ci/compare-review-plans.ts pr "$repo" "$base" "$head" reviewed.json pr.json
```

For the queue, identify the single-PR candidate and verify its base, signed commit and tree as required by [pull request delivery](../../AGENTS.md#pull-request-delivery). Download the same artifact from the successful planning job of that exact `merge_group` run as `queue.json`. Check the candidate's plan before accepting its checks.

```sh
node scripts/ci/compare-review-plans.ts queue "$repo" "$base" "$head" reviewed.json pr.json "$candidate" queue.json
```

The PR obligations must match what was reviewed. The queue must stay within the reviewed Warden count, verification depth, checks and models. A missing artifact, a different comparison or an additional requirement blocks the verdict. A queue rebuild needs its own evidence. The comparison checks the plans. Each selected obligation still needs the evidence listed in [change proof](./change-proof.md).
