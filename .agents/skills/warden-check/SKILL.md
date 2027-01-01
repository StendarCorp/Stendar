---
name: warden-check
description: Check correctness, production risks and regression evidence in a pinned diff. Use for PR reviews and standalone /warden-check requests.
---

# Warden check

Read the approved task, [engineering standards](../../../AGENTS.md#engineering) and [secure coding rules](../../../SECURITY.md#secure-coding). Follow [Outside text](../../../AGENTS.md#outside-text) for any issue or PR reads. Work read-only in a fresh session that did not write the change.

## When to run

Every PR gets a correctness check. By default the primary reviewer includes [standards and spec](../code-review/SKILL.md) in the same report. On a split primary, a separate Warden session reports only its assigned correctness scope, and a separate code-review session reports standards and spec. A second reviewer independently checks the high-risk behavior when required by the [review procedure](references/review-evidence.md). It defines the scope for each round. A person can also request a standalone check.

Run the planner from a clean checkout of protected code. Pass it the repository containing both commits as data.

```sh
node /path/to/protected-base/scripts/ci/review-plan.ts "$base" "$head" --repo /path/to/repository
```

Use `reviewerCount` from the protected plan. The separate `pnpm money-path <base> <head>` diagnostic checks a clean head checkout for money and custody paths. Exit 0 lists matches, 1 means none, and 2 reports an error.

## What to do

1. Read the assigned diff. On a follow-up, start with the combined findings and corrective diff.
2. Check the requested behavior against the implementation. Identify the failure and affected user for each defect.
3. Flag unrelated changes. Regression checks for the changed behavior are in scope.
4. Apply the relevant checks below to the actual source. Quote file and line.
5. **Check each control holds under misuse.** For changes to limits, approvals, stops, login or money paths, take the over-eager agent from the [threat model](../../../SECURITY.md#threat-model): it keeps trying to finish its task with whatever its shell reaches. List each control the change adds or relies on, the other routes to the same outcome (another interface, a stored record, a retry, a restart, a second OS account), and what stops each route, with file and line. A route with nothing stopping it is a finding. A control with no test for its route is missing required proof.
6. **Verify retained invariants.** Run the tests covering the changed contract when the environment allows. A green claim without output is not evidence. If a `verify-stendar` feature entry replaces a focused test, inspect that it drives the relevant interface, asserts the retained end state, runs in required CI for affected changes, and identifies the failed invariant. Apply the proof contract in [Tests prove contracts](../../../AGENTS.md#tests-prove-contracts); a manual checklist or developer-only command does not qualify. Missing required proof is blocking.
7. For each defect, name the cause and the [check that would catch it](../../../AGENTS.md#fix-bug-classes-at-the-source), or explain why no deterministic check can.

## Blocking policy

Apply [Verification and review](../../../AGENTS.md#verification-and-review). Use Critical for an incident, financial loss, privilege bypass or secret leak. Use Should Fix for other concrete defects, unmet requirements or missing required proof. Give evidence for each blocker. Minor suggestions and unrelated pre-existing issues never change the verdict.

## What to hunt

### Critical

#### Performance

- [ ] N+1 queries (loops that hit the database)
- [ ] Missing database indexes on filtered/joined columns
- [ ] Unbounded queries (no LIMIT, loading entire tables)
- [ ] Synchronous operations that should be async

#### Concurrency

- [ ] Race conditions (two requests modifying the same resource)
- [ ] Stale reads leading to incorrect updates
- [ ] Missing locks on critical sections
- [ ] Deadlock potential

#### Security

- [ ] SQL / command injection (string interpolation in queries or shells)
- [ ] XSS (unescaped user input)
- [ ] Missing authentication or authorization checks
- [ ] Secrets in code or logs
- [ ] Trust-boundary violations (trusting client data)

#### Data integrity

- [ ] Missing validation on inputs
- [ ] Broken invariants under edge cases
- [ ] Orphaned data on failures
- [ ] Missing foreign-key constraints

#### Error handling

- [ ] Swallowed exceptions
- [ ] Missing error handling on external calls
- [ ] Bad retry logic (no backoff, infinite retries)
- [ ] Partial failure states not handled

### Should Fix

- Missing null checks that can throw or corrupt state
- Overly broad types that hide the real contract
- Magic numbers/strings that encode a security or money assumption
- Functions doing too many things on a money, auth, or policy path
- Missing logging on security-relevant or irreversible operations
- New behavior or bug fixes without proof of the named invariant under the test contract in `AGENTS.md`
- Assertions on incidental implementation rather than promised behavior, or missing failure cases that the changed contract requires
- Deleted integration, protocol, persistence-compatibility, consumer, migration, or release tests whose invariant remains promised and has no replacement proof
- Conditional tests that violate the [test lint](../../../scripts/lint/test-policy.ts) or that the CI lane named in [`requireLane`](../../../tests/applicability.ts) never discovers
- Suppressions concealing malformed test inputs instead of exercising the parsing boundary or a dedicated negative type-test fixture
- Empty `catch` blocks in tests swallowing assertion errors
- Hardcoded `expect(true)` or `expect(1).toBe(1)` placeholders
- Weakened assertions (`toContain` where `toEqual` belongs, `any()` where a specific value is expected)

### Minor

- Code style inconsistencies
- Suboptimal but working algorithms
- A clearer name or module shape that would reduce reading effort without changing the contract

## Output format

Return one private report for your assignment through the trusted review channel. For PRs, follow [report verification](references/review-evidence.md#verify-each-report).

- Identify the repository, base and head SHAs, depth, round, role and reviewer vendor. For PRs, include the PR number and private reviewer session reference.
- State the scope checked and evidence inspected. A single-session primary covers standards, spec and correctness. A split Warden session covers its assigned correctness scope, and the primary is complete only after both component reports are checked under the [review procedure](references/review-evidence.md). In follow-up rounds, account for each open item and any regression caused by the corrections.
- List Critical and Should Fix findings in priority order. Include the location, expected and observed behavior, impact, reproduction or evidence, proposed fix and regression check. Keep optional suggestions separate. List unrelated bugs under “Pre-existing bugs”.
- Give a verdict of `ready` or `findings`. A missing required proof or unverified requirement prevents a ready verdict. If the primary reviewer identifies unplanned direct financial risk, request the second reviewer as described in [review evidence](references/review-evidence.md).

Green CI alone cannot establish correctness. Do not edit the branch, request a fresh round or take queue action.
