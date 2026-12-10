### Opening a PR

Invoked at the end of every other playbook, when the current request and `AGENTS.md` authorize a PR. Otherwise leave the changes in the working tree and report the verification evidence.

Work from a git worktree off trunk, and keep unrelated work out of it. Rebase into small, landable commits. Before commit, apply **unslop** to the diff's prose and **no-comments** to its code, then inspect the complete diff against the base for scope, residue, secrets, and user data.

Title: `type(scope): subject`, naming a real symbol when one carries the change. Body: a one-minute briefing that follows `.github/PULL_REQUEST_TEMPLATE.md` and the description rules in `AGENTS.md` under "Pull request delivery".

Stack follow-ups by base branch. Before the PR opens, delegate the **code-review** skill to two fresh reviewer subagents and fix every finding about the change as step 2 of `AGENTS.md` "Pull request delivery" requires. If you cannot delegate, stop and report. Run the protected change plan, complete every selected **warden-check** on the pinned base and head, and fix its findings. Then follow `AGENTS.md` "Pull request delivery": run `verify:change` at the final head against the live base, push, and open one PR, ready for review, through the run's PR tool with `draft: false` or with `gh pr create`. Opening it runs CI once; do not rerun it. Opening a PR does not start a babysit.
