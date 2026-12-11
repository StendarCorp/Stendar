### Opening a PR

Invoked at the end of every other playbook, when the current request and the [maintainer grant](../../../docs/maintainer-delivery.md) authorize a PR. Otherwise leave the changes in the working tree and report the verification evidence.

Work from a git worktree off trunk, and keep unrelated work out of it. Keep commits focused and preserve pushed history. Before commit, apply **unslop** to the diff's prose and **no-comments** to its code, then inspect the complete diff against the base for scope, residue, secrets, and user data.

Use the [maintainer title and description rules](../../../docs/maintainer-delivery.md) and the [PR template](../../../../.github/PULL_REQUEST_TEMPLATE.md).

Stack follow-ups by base branch. Before the PR opens, delegate the **code-review** skill to two fresh reviewer subagents and fix every finding about the change under the [independent review policy](../../../../AGENTS.md#pull-request-delivery). If you cannot delegate, stop and report. When `pnpm money-path` says yes or cannot answer, also delegate **warden-check** to a fresh subagent and fix its findings. Then follow [maintainer delivery](../../../docs/maintainer-delivery.md): run `verify:change` at the final head against the live base, push, and open one PR, ready for review, through the run's PR tool with `draft: false` or with `gh pr create`. Opening it runs CI once; do not rerun it. Opening a PR does not start a babysit.
