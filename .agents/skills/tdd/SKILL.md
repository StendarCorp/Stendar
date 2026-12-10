---
name: tdd
description: 'Test first for every behavior change in Stendar: features and bug fixes. Write the smallest test that fails for the intended reason, then the change that makes it pass. Use whenever code changes behavior.'
---

# TDD

Stendar works test first on every behavior change, not only bug fixes. Use the [test contract](../../../AGENTS.md#tests-prove-contracts) for each red-to-green slice. For a feature, treat each slice as the behavior to make executable, and run the workflow below once per slice. For a bug, the slice is the broken behavior. The goal is a focused test that fails before the change and passes after it.

Every slice needs proof. Missing proof is unfinished work, not a reason to skip the test. Integration-heavy setup does not make a promised integration contract disposable: a multi-step flow still gets its integration test. Only a `verify-stendar` feature-map entry that meets the [criteria for verifier evidence](../../../AGENTS.md#valid-proof-and-banned-tests) can stand in for a focused test. Manual commands and walkthroughs can add evidence but never replace a test. When a slice cannot be test-first, name the slice and the reason in the PR description.

## Workflow

1. **Understand the behavior.** Identify the intended behavior, current behavior, affected path, and smallest observable check. For a bug, that is the smallest reproduction.
2. **Choose the narrowest executable check.** Prefer the closest unit, component, integration, or regression test already used for that codepath. When no test path exists yet, make the seam testable rather than reaching for a broad harness.
3. **Write the failing test first.** Add the smallest focused test for the slice, or the one that would have caught the bug. The test should encode intended behavior, not mirror the current implementation.
4. **Run the new test before the change.** Confirm it fails for the intended reason. If it passes or fails for an unrelated reason, correct the test before editing the implementation.
5. **Make the change.** Make the smallest production change that satisfies the intended behavior while preserving nearby contracts.
6. **Rerun the test.** Confirm it now passes.

## Bad tests

Prefer a better seam over a bad test. A bad test is one that mostly tests mocks, encodes current implementation details, depends on timing or unrelated global state, or would be deleted immediately after proving the change. When the only test you can write is a bad one, change the seam so a good test fits, or use a qualifying `verify-stendar` entry.

## Guardrails

- Do not change tests merely to match a wrong implementation.
- Do not weaken existing assertions unless the expected behavior has genuinely changed and the reason is clear.
- Keep each test focused on its slice. Avoid broad fixture churn or unrelated coverage expansion.
- If the behavior depends on timing, make the test deterministic and name the signal it locks down.
- If a finding exposes a class of failures, follow [Fix bug classes at the source](../../../AGENTS.md#fix-bug-classes-at-the-source) in the same PR.
- A bug fix adds one regression test, not one per call site. Put that test on the code the fix changed, so that reverting the fix makes it fail. Each call site keeps at most one test that proves it uses that code.

## Final Response

Report the evidence, not just the outcome:

- Name each failing-before test and the failure it produced.
- Name the passing-after test run and any nearby validation performed.
- Name any slice that could not be test-first, the reason, and the qualifying proof used instead.
