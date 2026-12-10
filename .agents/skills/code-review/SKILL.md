---
name: code-review
description: Review committed, staged, or working-tree changes against a pinned baseline for standards and spec fidelity. Report the axes separately, using parallel reviewers when useful and permitted. Use for branch, PR, work-in-progress, or "review since X" requests.
---

Two-axis review of the selected changes against a pinned baseline:

- **Standards** — does the code conform to this repo's documented coding standards?
- **Spec** — does the code faithfully implement the originating issue / spec?

Only a reviewer that did not author the change runs this procedure. That reviewer is a fresh subagent that an implementation run launches before its pull request opens, a fresh subagent that an implementation run launches to review the fixes it made after an earlier review, or a user-requested reviewer. An author never reviews its own change in its own context. Before opening its pull request, an implementation run delegates both axes to two fresh read-only reviewer subagents and fixes their findings itself. The direct-review fallback below does not apply to an author's own change. If an author cannot delegate, it stops and reports why.

Default to parallel reviewers when independent breadth is useful and delegation is permitted. The limit on nested delegation in [Delegation and operating safety](../../../AGENTS.md#delegation-and-operating-safety) binds the reviewer slices, not the agent that requests the review. When delegation is disproportionate, unavailable, or forbidden, run both axes directly and report them separately. Identify that result as a direct review, not an independent review, and record why delegation was unavailable.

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

Use the Engineering section of root `AGENTS.md` as the engineering authority. Read applicable canonical documents it points to and the repository checks. Older prose does not override it. For merge admission and queue evidence, follow [maintainer delivery](../../../CONTRIBUTING.md#maintainer-delivery).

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

### 4. Review both axes

For a delegated review, launch the two read-only reviewers in parallel with no nested delegation. Give both the same captured target, comparison command, commit list where applicable, and authorized untracked additions. For a direct review, apply the same briefs in separate passes without claiming context independence.

**Standards review brief** — include:

- The pinned review target and its evidence from step 1.
- The list of standards-source files you found in step 3, **plus the smell baseline from step 3** pasted in full — the sub-agent has no other access to it.
- The reason in every `Fix-Proof-Exemption` trailer of the target's commits, with this addition to the brief: "Check that each fix-proof exemption reason holds. It holds when the fix must change an interface that its regression test needs, so no test written against the base's interface can fail by assertion there. It also holds when the proof is a script check rather than a Vitest test. Report a reason that does not hold as a hard violation."
- The brief: "Report — per file/hunk where relevant — (a) every place the diff violates a documented standard: cite the standard (file + the rule); and (b) any baseline smell you spot: name it and quote the hunk. Distinguish hard violations from judgement calls — documented-standard breaches can be hard, but baseline smells are always judgement calls, and a documented repo standard overrides the baseline. Skip anything tooling enforces, unless it slipped past the check meant to catch it; then the finding is against that check. For each hard violation, name the deterministic check that would ban its class and the other places the class already occurs, or say why no check can. Under 400 words."

**Spec review brief** — include:

- The same pinned review target and evidence.
- The recorded spec or original task from step 2.
- If an existing command starts creating, changing, or removing a retained local file, check that the verification map links to a test for that side effect or marks it unverified.
- The brief: "Report: (a) requirements the spec asked for that are missing or partial; (b) behaviour in the diff that wasn't asked for (scope creep), not counting a check and sweep that fix a bug class at its source; (c) requirements that look implemented but where the implementation looks wrong, each with the deterministic check that would ban its class and the other places the class already occurs, or why no check can. Quote the spec line for each finding. Under 400 words."

If the spec is missing, do not launch a Spec reviewer. Report that axis as unverified in either execution mode.

### 5. Aggregate

Present the two reports under `## Standards` and `## Spec` headings, verbatim or lightly cleaned. Do **not** merge or rerank findings — the two axes are deliberately separate (see _Why two axes_).

Keep the check and sweep each reviewer named beside its finding. The [bug-class rule](../../../AGENTS.md#fix-bug-classes-at-the-source) makes that check part of the fix.

Sort each finding about a bug that already exists in code the change does not touch by the alpha bar in [Verification and review](../../../AGENTS.md#verification-and-review) in root `AGENTS.md`. Sorting is not reranking.

End with a one-line summary: total findings per axis, and the worst issue _within each axis_ (if any). Don't pick a single winner across axes — that's the reranking the separation exists to prevent.

## Why two axes

A change can pass one axis and fail the other:

- Code that follows every standard but implements the wrong thing → **Standards pass, Spec fail.**
- Code that does exactly what the issue asked but breaks the project's conventions → **Spec pass, Standards fail.**

Reporting them separately stops one axis from masking the other.
