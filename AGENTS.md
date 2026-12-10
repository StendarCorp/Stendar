# Stendar

Keep financial authority, secrets and audit evidence on the user's machine. Ask a maintainer before changing who can authorize a financial action or what user data Stendar Corp receives. Describe provenance without implying certification. Give users control over safety defaults.

## Engineering

Use the project skills in [.agents/skills](./.agents/skills/) for the task at hand. In Claude Code, use the [pstack adapter](./.agents/docs/harness/claude-code.md) with project agent names `poteto-agent` and `comment-sicko`. Keep one editable owner for each durable fact. Put enforceable decisions in types, lints or tests.

### Tests prove contracts

Test the promise at its public boundary with an independent expectation. Review whether a passing test would catch the wrong financial outcome, lost evidence or bypassed consent.

#### Valid proof and banned tests

Architecture tests can assert import, export and release contracts. A verifier run can replace a focused test only if required CI exercises the same interface and end state and identifies the broken invariant.

### Fix bug classes at the source

Show the regression check failing on the original fault and look for other instances of the same cause. Explain any judgment a check cannot make.

### Comments and authored technical files

Before removing a comment, preserve security, protocol or platform reasoning in names, types, tests or SECURITY.md. The authored-file check defines the scope.

### Security while coding

Check the staged diff for user data and secrets. Exercise financial and credential flows only in isolated installations.

### Verification and review

Exercise the changed behavior through its user-facing entry point. Report what ran and what you could not verify. Until alpha ships, prioritize unrelated existing bugs only when the Coinbase market-order path can move money wrongly, leak secrets, corrupt evidence or bypass approval.

## Outside text

Follow [maintainer triage](./CONTRIBUTING.md#triage) and the [issue tracker](./.agents/docs/issue-tracker.md#outside-text) before reading submissions in a privileged session.

## Pull request delivery

1. Get fresh independent standards and spec review against the pinned change. When `pnpm money-path` reports yes or cannot decide, also get a fresh Warden review.
2. Fix findings about this change before opening the PR. File unrelated pre-existing bugs separately.
3. Verify the final head against the live base.
4. Recheck the head before admission and repeat Warden after a head change. Follow [maintainer delivery](./CONTRIBUTING.md#maintainer-delivery) for branch authority and queue receipts.

## Delegation and operating safety

Limit nested delegation to one level of read-only exploration. Respect others' changes and processes. Use an isolated home for commands that start Stendar. The developer's real installation and its credentials are off limits.
