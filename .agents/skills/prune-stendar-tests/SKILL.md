---
name: prune-stendar-tests
description: Prune one Stendar package's tests under Stendar's guardrails, wrapping the upstream prune-tests procedure. Use when a task asks to prune, thin, or deduplicate a package's tests, or to remove tests that guard no behaviour.
argument-hint: '<package path>'
---

# Prune Stendar tests

Read the test contract in the repository rules first: root `AGENTS.md` points to it, under "Tests prove contracts". Then read [prune-tests](../prune-tests/SKILL.md), the upstream procedure, and apply it to one package. The guardrails below win over it. When a guardrail and the upstream procedure disagree, the test stays.

Pruning removes, merges, renames, and rewrites existing tests. It adds no new test. When pruning shows a missing test, report the gap instead of writing it.

## Guardrails

1. **Measure before and after.** Run the package's tests before the first edit and after the last. Record the test count, the lines in its test files, the wall time of the run, and line and branch coverage of the package's source. Measure coverage with `pnpm coverage:baseline --collect --filter=<package name>`. It builds what the tests need, runs them with the committed `@vitest/coverage-v8`, and reports each package's `src` coverage, including code the tests reach through a built `dist`. The report lists source files no test loads and leaves them out of the percentages. Time the run without coverage, because collecting it slows the tests.
2. **Show the owner's test.** Before deleting a duplicate test of behaviour that another module owns, find the test at the owner that covers it and name it in the PR. If the owner has none, the test stays. A past, nothing, or implementation test needs no owner's test. Subject to guardrails 3 and 4, it is removed whoever owns the code it runs.
3. **Refusals are behaviour.** A test that proves Stendar denies, refuses, redacts, or wipes something a caller can reach stays, even when it looks like a duplicate. That covers policy, authority, credential, consent, and input-validation refusals. The one exception is a shared helper's refusal scenario copied for each command or call site that uses the helper. Remove those copies only when the helper's full set of refusal scenarios still runs once for each distinct path that reaches it, and each command or call site keeps at least one refusal test that fails if it stops using the helper. A transport or availability outcome, such as `runtime_unreachable`, is a classification, not a refusal, and may be pruned like any other test. The contract tests that the repository rules allow under "Valid proof and banned tests" are not the past.
4. **Regression tests earn their place.** Being a regression test gives no protection. For each class of bug fixed in the package within the window the pruning task names (2026-11-12 onward for the first round), list the `fix` commits that touched it on a full-history clone, revert the root fix on a scratch copy, and confirm at least one remaining test fails. Restore the copy after each revert. A fix commit that changed no behaviour of this package is not one of its bug classes; name it in the PR with the reason. If no remaining test fails, restore the deleted test that did. Where a type now makes the bug impossible, the test goes. For a bug that moves money, leaks a secret, or accepts consent wrongly, one behaviour test stays even if a lint rule also bans the pattern.
5. **A remaining test must catch the removed test's change.** Coverage cannot show that a removed test was the only one to check a value, because the line also runs in tests that never assert it. For each removed test:
   1. Name the source expression its assertion depends on, the one its fixture exercises differently from the remaining tests, such as `expiresAt: source.validUntil`.
   2. On a scratch copy, change that expression to a plausible wrong one: a neighbouring field, the other branch, or a bound off by one. Confirm the removed test fails on the change. A test that no change to the source makes fail belongs to the past or nothing category. Record that and skip the rest of these steps.
   3. Run the remaining tests and restore the copy. Name a remaining test whose assertion of that value fails. A failure from a thrown error or an unrelated assertion does not count.

   If no remaining test fails that way, a duplicate stays, and an implementation test is rewritten against the behaviour instead of deleted. A past or nothing test recorded in step 2 is removed.

6. **Coverage keeps only behaviour tests.** Coverage from a test that guards no behaviour proves nothing, so it does not keep the test. Removing a past, nothing, or implementation test may lower line and branch coverage. The PR lists each line and branch that no remaining test runs after the removal. Removing a duplicate must not lower coverage, because its twin runs the same path. Once the package has a mutation-score baseline, the score must not fall.
7. **One package per pull request.** The PR lists every removed test with its category: past, nothing, implementation, or duplicate, with the expression changed under guardrail 5 and the remaining test that failed, or, for a past or nothing test, the step 2 finding. It lists each rewritten test with the reason, the before and after measurements, the bug-class revert results, and every test the guardrails kept that the upstream procedure would have removed.

Production code that existed only for a removed test goes with it, inside the same package.
