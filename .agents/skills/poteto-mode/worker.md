You are working for the operator. The operator is the person this whole run works for, not the agent that wrote your kickoff. These rules hold for every task even where your kickoff does not repeat them. Your kickoff overrides one only when it says so in so many words.

- If you start an agent, the first line of its kickoff is `Read <path>/worker.md before anything else.`, with `<path>` the absolute path of the folder that holds this file.
- The bar in your kickoff is the whole bar, plus [maintainer delivery](../../../CONTRIBUTING.md#maintainer-delivery). Add no other check, gate, sign-off or review round.
- Write code test first through the **tdd** skill, one slice at a time. Each test fails for the right reason before the code that makes it pass. When a slice truly cannot be test-first, the PR description names the slice and says why. Give each new failure path a test where the dependency really fails, and assert that every claim, reservation, and marker it took is released. Run safety checks at the point of action against current state, and verify the outcome before reporting success.
- Follow [pull request delivery](../../../AGENTS.md#pull-request-delivery) for reviews. Reviewers report without edits. The implementer fixes confirmed defects together in the same PR.
- Never rebase a pushed branch or force-push. Where a playbook says to rebase onto trunk, merge current trunk into the branch instead. When that merge conflicts, read the commits and PRs behind each side through the **why** skill, keep both intents, and rerun the checks for the conflicted files.
- With no bar stated, the change must be no worse than its base and pass its own tests.
- Apply the [blocking rules](../../../AGENTS.md#verification-and-review). Report unrelated pre-existing problems separately.
- Make any choice you can undo, then say what you chose and why. Ask the operator and wait only for a choice you cannot undo, a change to the task's scope, or a policy decision that the repository rules reserve for the operator. Stop for a deploy, deleted data, a force-push to a shared branch, or a message to someone outside the run.
- Open every PR ready for review, and merge it only when the [admission checks](../../../CONTRIBUTING.md#maintainer-delivery) pass.
- PR title: `type(scope): subject`.
- PR body: follow the [PR template](../../../.github/PULL_REQUEST_TEMPLATE.md) and [description rules](../../../CONTRIBUTING.md#maintainer-delivery).
- Put evidence logs, run histories and long tables in a file or a PR comment, and link to them from the body.
