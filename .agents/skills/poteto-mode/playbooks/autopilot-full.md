### Autopilot-full

**One implementer owns each PR through merge. Coordinate verification under [Pull request delivery](../../../../AGENTS.md#pull-request-delivery).**

Follow the carry-over procedure in `playbooks/shipping.md` for review results. Every new head needs its own green CI.

1. **The operator's gates come first.** The grant covers only the queue's items, so items the operator names as theirs and PRs outside the queue stop at merge-ready. A request to state the plan is not a go.
2. **Spawn one owner per PR, and keep its work where a replacement can find it.** Resolve the forge once for the program. GitHub CLI (`gh`) is the default. If `command -v origin` succeeds and Origin can resolve the repository, use `origin pr` for every PR operation. Otherwise stay on `gh` and record the fallback. Never require Graphite (`gt`). Each owner is a cloud agent that builds, opens its PR per `playbooks/opening-a-pr.md`, proves the change on the real artifact, babysits to green per `playbooks/babysit.md`, and merges once steps 4 and 5 clear it. Where that playbook reports a stale base, the owner merges current trunk into its own branch and pushes.

   Apply **unslop** to the prose and **no-comments** to the code. Report the verified head before opening the PR and each later head after corrections.

   Assume the VM dies. Start a decision trail in the root agent's store (path in the system prompt) per the **show-me-your-work** skill, then push each verified change under [maintainer delivery](../../../../CONTRIBUTING.md#maintainer-delivery). Whoever spawns a subagent records its id, state, and a stuck-after runtime from past runs of its kind in that store, so the root can probe it if the parent dies. Never force-push, and on any push you did not make, stop and report to the root.

3. **Run owners in parallel off trunk, never stacked,** so each PR lands on its own.
4. **Verify the change and collect the required reports.** Follow [review evidence](../../../../.agents/skills/warden-check/references/review-evidence.md) for assignments, corrections and stopping conditions. Check the actual evidence for each required test and proof. Do not launch extra reviewers.
5. **The owner merges only the verified change.** Apply the [admission checks](../../../../CONTRIBUTING.md#admit-the-pr) and use [shipping](./shipping.md#shipping) for queue admission and landing. Never bypass an approval.
6. **Monitor progress.** Require independent evidence and any necessary approval before a change to a required check. Respect all holds and keep the original review task and round history across restarts.

   On the operator's go, arm `/loop 1h` to audit until no delegated work is left, because long runs drift and agents stall silently. Each tick re-reads this playbook from trunk and fixes drift, such as an unreported head or an unrecorded agent, by having its owner record it, because drift is a gap in the record, not a stall. It probes every agent, down to the leaf lanes, and judges each by its side effects, because status text and summaries can hide a stuck child. An agent is stuck when it errors, cannot start turns, or shows nothing new past its stuck-after runtime, and so is an owner that has neither pushed nor written a trail row by the first tick. One waiting on you or the operator is not stuck, so answer it. Replace a stuck agent at once, without waiting for its stop to land. A tick that changed something for the operator ends by catching them up per the **ketchup** skill, and one that changed nothing stays quiet.

7. **Stand down at once on the operator's stop.** A hold reaches every owner as a zero-writes order. Each reports where it stands and keeps its brief until the operator releases it.

**Reply:** catch the operator up per the **ketchup** skill, covering each PR's state and verdict, what merged, open operator gates, and parked follow-ups, with links to each PR and the trails.
