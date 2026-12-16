### Autopilot-stack

Run the Autopilot-full playbook, but do not merge.

1. **In place of step 5, stop at verified.** Stop when each PR is verified and green at its current head, then hand the PRs to the operator. For each PR into `main`, run [review delivery](../../../../CONTRIBUTING.md#observe-review-coverage) through `record` and share the ready receipt and run links on its private task. For a dependent PR, defer recording until it targets `main` and its new comparison is verified. Never run `queue` from this playbook. After the handoff, nobody pushes without the operator's go. Every loop tick prompt names this file, so each tick sees the no-merge rule.
2. **Stack a PR only when it builds on another PR.** This is the one exception to step 3. Base the PR on the other PR's branch in place of trunk, per `playbooks/opening-a-pr.md`. Merge an updated parent into each dependent branch and current trunk into the stack root. Follow the carry-over procedure in `playbooks/shipping.md` when assessing the resulting comparison.

**Reply:** list each PR with its verdict, in place of what merged.
