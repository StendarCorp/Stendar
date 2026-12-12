---
name: code-review
description: Check standards and spec fidelity against a pinned baseline. Use for branch, PR, work-in-progress, or "review since X" requests.
---

Use one fresh read-only session that did not author the change. For a PR, the primary reviewer covers both axes and [correctness](../warden-check/SKILL.md) in that session by default. On a split primary, this session covers standards and spec, and a separate Warden session covers correctness. Follow the [review procedure](../warden-check/references/review-evidence.md) for the scope of each round. Do not delegate additional reviews.

Read root `AGENTS.md` before reviewing. Its [Engineering](../../../AGENTS.md#engineering) section is the canonical engineering policy for both review axes. Read `.agents/docs/issue-tracker.md` for GitHub operations. Missing required instructions are a blocker, not a reason to install personal setup skills.

## Process

### 1. Pin the review target

Use the caller's target, base, and allowed paths, including those supplied by the caller. Resolve refs to commit SHAs before reviewing. Record the base SHA, head SHA, selected comparison, and scoped path inventory. Ask only when the target or baseline remains ambiguous.

Choose the comparison that covers the requested artifact:

- **Committed changes.** For a branch or PR, compute `git merge-base <base-sha> <head-sha>` and record that SHA as `<comparison-sha>`. Use `git diff <comparison-sha> <head-sha> -- <paths>` and `git log <comparison-sha>..<head-sha> --oneline`. For an explicitly requested exact commit-to-commit comparison, use the supplied base directly rather than substituting a merge-base.
- **Staged changes.** Use `git diff --cached <baseline-sha> -- <paths>`. Default the baseline to the pinned `HEAD` for a staged-only request. This includes newly staged files but excludes unstaged content and untracked files. Report that boundary.
- **Working-tree changes.** Use `git diff <baseline-sha> -- <paths>` for the tracked final state, including staged and unstaged changes. For uncommitted-only work, use pinned `HEAD`; for pre-delivery branch work, use the pinned branch comparison SHA so committed work is also covered. Enumerate untracked candidates with `git ls-files --others --exclude-standard -- <paths>` and read authorized task files as additions. Record included untracked paths and exclusions. Do not stage files to make them visible, include unrelated generated output, or read suspected secrets into review evidence.

Read source from the selected artifact. For committed review, use blobs at the pinned head; for staged review, use index blobs such as `git show :<path>`, not unstaged working files. For working-tree review, use the captured final contents.

Local state is mutable. Capture the scoped patch and authorized untracked contents as review evidence, following [Security while coding](../../../AGENTS.md#security-while-coding). Recheck the head, scoped patch, and included untracked inventory and contents before reporting. If they changed, reconcile and review the new state before claiming coverage.

An invalid ref blocks the review. An empty tracked diff is not an empty working-tree target until authorized untracked additions are checked. If the complete selected target is empty, report no changes in that target rather than a passing review.

### 2. Identify the spec source

Use the caller's supplied issue, spec, or original task first. Record its path and revision, fetched issue evidence, or supplied task text. Do not ask for a separate spec when the original request already defines the behavior and scope.

If no source was supplied, inspect issue references in the selected commits through `.agents/docs/issue-tracker.md`, then relevant spec files under `docs/` or `specs/`. Ask only when the governing requirements remain unclear. When the caller confirms there is no spec, or the source is unavailable, report the Spec axis as unverified with the reason, not as a pass.

### 3. Identify the standards sources

Use the Engineering section of root `AGENTS.md` as the engineering authority. Read applicable canonical documents it points to and the repository checks. Older prose does not override it. The Setup and delivery section supplies setup and delivery instructions, not a competing engineering standard.

On top of whatever the repo documents, the Standards axis always carries the **smell baseline** below — a fixed set of Fowler code smells (_Refactoring_, ch.3) that applies even when a repo documents nothing. Two rules bind it:

- **The repo overrides.** A documented repo standard always wins; where it endorses something the baseline would flag, suppress the smell.
- **Always a judgement call.** Each smell is a labelled heuristic ("possible Feature Envy"), never a hard violation — and, like any standard here, skip anything tooling already enforces.

Each smell reads _what it is_ → _how to fix_; match it against the diff:

- **Mysterious Name** — a function, variable, or type whose name doesn't reveal what it does or holds. → rename it; if no honest name comes, the design's murky.
- **Duplicated Code** — the same logic shape appears in more than one hunk or file in the change. → extract the shared shape, call it from both.
- **Feature Envy** — a method that reaches into another object's data more than its own. → move the method onto the data it envies.
- **Data Clumps** — the same few fields or params keep travelling together (a type wanting to be born). → bundle them into one type, pass that.
- **Primitive Obsession** — a primitive or string standing in for a domain concept that deserves its own type. → give the concept its own small type.
- **Repeated Switches** — the same `switch`/`if`-cascade on the same type recurs across the change. → replace with polymorphism, or one map both sites share.
- **Shotgun Surgery** — one logical change forces scattered edits across many files in the diff. → gather what changes together into one module.
- **Divergent Change** — one file or module is edited for several unrelated reasons. → split so each module changes for one reason.
- **Speculative Generality** — abstraction, parameters, or hooks added for needs the spec doesn't have. → delete it; inline back until a real need shows.
- **Message Chains** — long `a.b().c().d()` navigation the caller shouldn't depend on. → hide the walk behind one method on the first object.
- **Middle Man** — a class or function that mostly just delegates onward. → cut it, call the real target direct.
- **Refused Bequest** — a subclass or implementer that ignores or overrides most of what it inherits. → drop the inheritance, use composition.

### 4. Check the change and report once

- Check the documented standards from step 3. Cite the rule and the affected code for each violation. If a check missed it, identify the gap. Treat the smell baseline as advisory.
- Check every `Fix-Proof-Exemption` trailer against the [fix proof requirements](../verify-stendar/SKILL.md). Report an unsupported exemption.
- Compare the change to the spec from step 2. Identify missing or incorrect behavior and scope drift. Cite the requirement and observed result. If an existing command starts creating, changing or removing a retained local file, check its verification map for that side effect.
- For PR delivery, include these results in one [review report](../warden-check/SKILL.md#output-format). For a standalone request, report the target, evidence, findings and unverified items together. Missing requirements leave the spec check unverified.

For each defect, identify the cause and the check that would catch it under [Fix bug classes at the source](../../../AGENTS.md#fix-bug-classes-at-the-source). Separate optional suggestions and unrelated bugs from blockers.
