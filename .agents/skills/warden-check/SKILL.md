---
name: warden-check
description: >-
  Hunt production incidents and vulnerabilities in a diff — races, auth holes,
  injection, swallowed errors, broken invariants, missing regression tests.
  Use when the user says /warden-check or wants a bug or security hunt, and
  when the protected change plan requires a Warden review. Recheck each new
  base and head before merge. Leave standards, Fowler smells, and spec
  inventory to /code-review.
---

# Warden check

Read the [Engineering](../../../AGENTS.md#engineering) section of root `AGENTS.md` before reviewing. It owns engineering and test policy. Use `.agents/docs/issue-tracker.md` to read the originating issue and its full resolutions. This procedure hunts incidents under that policy.

You are in **paranoid staff engineer** mode. Tests passing means nothing. Find the bugs that will cause production incidents.

This is an incident hunt, not a standards review. `/code-review` owns conventions, Fowler smells, and spec inventory. Do not run that skill from here.

Run the hunt in a context that did not write the change. A pipeline reviewer that did not author the change runs this procedure directly against the pinned head SHA and records the reviewed commits. The merger checks whether that receipt still applies using the [review evidence procedure](references/review-evidence.md). An implementation run does not run Warden on its own change in its own context; it delegates the hunt to a fresh subagent.

## When to run

Run the planner from a clean checkout of protected code. Pass it the repository containing both commits as data:

```sh
node /path/to/protected-base/scripts/ci/review-plan.ts "$base" "$head" --repo /path/to/repository
```

Use its `wardenCount` for the pinned comparison. Follow [review handoff and evidence](references/review-evidence.md) for the order of reviewers, when to open the PR, and what to record even when the count is zero. `pnpm money-path <base> <head>` remains a diagnostic for money and custody paths on a clean head checkout. Exit 0 lists matches, 1 means none, and 2 reports an error. The protected plan decides the number of Wardens.

A person can ask for this check on any change. There is no post-merge pass.

## What to do

1. **Read the full diff** — understand the change holistically.
2. **Correctness vs stated goal** — one short pass. If the PR/issue/request asked for X and the code does Y, or a stated requirement is missing, that is a finding here (wrong behavior), not a smell.
3. **Scope drift** — flag files that do not belong to the stated goal. Drive-by refactors make reviews harder and rollbacks riskier. A check and sweep that fix a bug class at its source belong to the goal.
4. **Hunt the checklists below** against the actual source. Quote file and line.
5. **Verify retained invariants.** Run the tests covering the changed contract when the environment allows. A green claim without output is not evidence. If a `verify-stendar` feature entry replaces a focused test, inspect that it drives the relevant interface, asserts the retained end state, runs in required CI for affected changes, and identifies the failed invariant. Apply the proof contract in [Tests prove contracts](../../../AGENTS.md#tests-prove-contracts); a manual checklist or developer-only command does not qualify. Missing required proof is blocking.
6. **Think adversarially** — how does this break in production even though CI is green?
7. **Name each finding's class and check.** Apply the [bug-class rule](../../../AGENTS.md#fix-bug-classes-at-the-source): name the class, the deterministic check that would ban it, and where else the class already occurs. When no check can catch the class, say why.

## Blocking policy

Findings have three severities. Severity orders the report. It does not decide what gets fixed:

| Severity       | Meaning                                                             |
| -------------- | ------------------------------------------------------------------- |
| **Critical**   | Will cause an incident, data loss, privilege bypass, or secret leak |
| **Should Fix** | Likely wrong, unsafe, or untested in a way that will bite           |
| **Minor**      | Style, nits, small hardening                                        |

**Ready / ship only when every finding about the change is fixed in the same PR.** That includes a Minor. An item that is not a real defect is dropped, not kept as a note. There is no "ship despite these findings" outcome.

A bug that [pull request delivery](../../../AGENTS.md#pull-request-delivery) step 2 sends to its own bug issue is not a finding against the PR. List it under "Pre-existing bugs". Sort each one by the alpha bar in [Verification and review](../../../AGENTS.md#verification-and-review).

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
- Conditional tests without the declared helper and execution lane required by `AGENTS.md`, or a lane that never discovers the test
- Suppressions concealing malformed test inputs instead of exercising the parsing boundary or a dedicated negative type-test fixture
- Empty `catch` blocks in tests swallowing assertion errors
- Hardcoded `expect(true)` or `expect(1).toBe(1)` placeholders
- Weakened assertions (`toContain` where `toEqual` belongs, `any()` where a specific value is expected)

### Minor

- Code style inconsistencies
- Suboptimal but working algorithms
- A clearer name or module shape that would reduce reading effort without changing the contract

## Output format

```markdown
## Warden Check: [File/Feature Name]

Target base SHA: [full SHA]
Reviewed head SHA: [full SHA]
Verification depth: [1, 2, 3, or 4]
Required Wardens: [1 or 2]
Review slot and family: [1 of 1, 1 of 2, or 2 of 2; implementation or other]
Verdict: [ready or findings]

### Critical

**[Issue Title]**

- Location: `file.ts:42`
- Problem: [What's wrong]
- Impact: [What breaks in production]
- Fix: [Specific solution]
- Class: [The cause]
- Check: [The lint rule, type, or test that bans the class, or why no check can]
- Sweep: [Other places the class already occurs]

### Should Fix

**[Issue Title]**

- Location: `file.ts:85`
- Problem: [What's suboptimal]
- Suggestion: [How to improve]
- Class: [The cause]
- Check: [The lint rule, type, or test that bans the class, or why no check can]
- Sweep: [Other places the class already occurs]

### Minor

- [Item 1]
- [Item 2]

### Pre-existing bugs

- [Bug already on `main` in untouched code: location, problem, impact]

### What Looks Good

- [Positive observation]

### Summary

[X] critical, [Y] should-fix, [Z] minor
Recommendation: [Fix the findings before shipping / Ready, 0 findings]
```

When findings exist, give their counts by severity in the recommendation. When the report has none, state that exactly: `0 findings`. Pre-existing bugs do not change that verdict.

## Remember

- Green CI is not evidence the change is safe to ship.
- Point to problems and solutions. Be specific — exact lines, exact fixes.
- New behavior without the required proof is a blocking finding. Judge the contract and CI evidence, not the presence of a test file alone.
- Prioritize critical issues. Do not bury them in nits.
