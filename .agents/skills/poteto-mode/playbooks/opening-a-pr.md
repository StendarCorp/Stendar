### Opening a PR

Invoked at the end of every other playbook, when the current request and `AGENTS.md` authorize a PR. Otherwise leave the changes in the working tree and report the verification evidence.

Work from a git worktree off trunk, and keep unrelated work out of it. Rebase into small, landable commits. Before commit, apply **unslop** to the diff's prose and **no-comments** to its code, then inspect the complete diff against the base for scope, residue, secrets, and user data.

Title: `type(scope): subject`, naming a real symbol when one carries the change. Body: a one-minute briefing that follows `.github/PULL_REQUEST_TEMPLATE.md` and the description rules in `AGENTS.md` under "Pull request delivery".

Stack follow-ups by base branch. Follow steps 2 and 3 of [Pull request delivery](../../../../AGENTS.md#pull-request-delivery) for fresh **code-review** sessions, the implementation-family **warden-check** when required, verification, and opening one ready PR. If a different family still owes a Warden, deliver the open PR and its pinned revisions to that reviewer. Record the pending slot on the PR. A merge requires every pass. Opening a PR does not start a babysit.
