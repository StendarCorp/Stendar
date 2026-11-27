---
name: no-comments
description: Remove comments and suppressions from an approved scope after encoding the reasoning and fixing the underlying cause.
disable-model-invocation: true
---

# No comments

Read [Comments and authored technical files](../../../AGENTS.md#comments-and-authored-technical-files) in root `AGENTS.md` before changing or reviewing code. Its authored-file scope and comment policy control this procedure. Use the mechanical checked-file inventory rather than guessing which files are authored. This skill does not maintain exception categories or a legacy baseline.

## Set the scope

Use the caller's files or diff. If neither is supplied, inspect the current diff against its confirmed base and propose that scope. Ask before widening it. A comment-cleanup request does not authorize redesigning surrounding modules or changing protected policy.

Run this procedure directly for ordinary work. For an independent inspection of a broad approved scope, `.claude/agents/comment-sicko.md` selects this same procedure and returns findings without editing application code. No particular subagent is required.

## Inspect before deleting

1. Enumerate scoped comments and suppression directives using the repository checks. Read each occurrence with the code and tests around it. Record the reason it claims and the behavior that reason protects.
2. Separate redundant narration from live constraints. For an unexplained warning, workaround, protocol detail, or security assumption, read `../how/SKILL.md` for behavior or `../why/SKILL.md` for history. Check the actual source, protocol, issue, or ADR before deciding what the text means.
3. Identify the smallest root-cause change. Prefer an honest name, a type that excludes the invalid state, a meaningful contract test, or an existing structured policy owner. Fix the diagnostic behind a suppression rather than disabling the check elsewhere.
4. If the change needs a new module shape, read `../architect/SKILL.md`, sketch the interface, and obtain the user's approval when it changes the authorized scope. A cleanup procedure cannot grant that approval.

Finish inspection when every live constraint has an evidence-backed meaning and an in-scope encoding, or a named blocker awaiting the user's decision.

## Encode, then remove

Implement the approved root-cause fix and encode each retained constraint before deleting its comment. Move durable security or protocol reasoning to its canonical document only when the task authorizes that edit. Do not create a duplicate policy file inside the skill directory.

If the needed encoding is outside scope, stop that deletion and ask the user. Report the unresolved occurrence and the smallest proposed follow-up. Do not discard the reasoning and call the migration complete, and do not add a suppression, category exemption, or baseline entry to make it pass.

Delete redundant narration once inspection shows that it carries no retained constraint. Keep the change focused on the approved files and behavior.

## Verify and report

Run the scoped authored-file checks and the tests or contract checks that prove the encodings. Inspect the final diff for lost reasoning, unrelated changes, and displaced suppressions. Every authored file must end with zero comments and zero suppressions.

Report files checked, removals, root-cause fixes, the encoding for each retained constraint, commands and results, and unresolved work. A blocked occurrence means the cleanup remains incomplete.
