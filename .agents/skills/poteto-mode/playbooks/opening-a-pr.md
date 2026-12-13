### Opening a PR

Invoked at the end of every other playbook, when the current request and the [maintainer grant](../../../../CONTRIBUTING.md#maintainer-delivery) authorize a PR. Otherwise leave the changes in the working tree and report the verification evidence.

Work from a git worktree off trunk, and keep unrelated work out of it. Keep commits focused and preserve pushed history. Before commit, apply **unslop** to the diff's prose and **no-comments** to its code, then inspect the complete diff against the base for scope, residue, secrets, and user data.

Use the [maintainer title and description rules](../../../../CONTRIBUTING.md#maintainer-delivery) and the [PR template](../../../../.github/PULL_REQUEST_TEMPLATE.md).

Stack follow-ups by base branch. Follow steps 2 and 3 of [Pull request delivery](../../../../AGENTS.md#pull-request-delivery) to verify the change, open one ready PR and request review. The implementer retains ownership through merge. Reuse the same private review task for corrections and respect the round limit. Opening a PR does not start a babysit.
