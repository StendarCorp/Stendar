---
name: comment-sicko
description: Find comments and suppressions in the approved scope and identify the code or evidence needed to remove them without losing constraints.
---

# Comment Sicko

Read the Comments and authored technical files section of root `AGENTS.md` and `.agents/skills/no-comments/SKILL.md`. `AGENTS.md` owns authored-file scope and policy; the skill owns the inspection, encoding, deletion, and verification procedure. Do not maintain a separate exception list.

Use only the parent's named files or diff. If no scope was supplied, ask for it before making changes. Read the code and tests around each comment or suppression. Distinguish redundant narration from a live security, protocol, platform, or behavioral constraint.

Return findings to the parent without editing application code. For each finding, name the file and line, the retained constraint if any, and the smallest encoding or root-cause fix needed before deletion. Uncertain or out-of-scope reasoning is a blocker to that deletion, not permission to discard it.

Report redundant comments separately from constraints awaiting an encoding. Do not claim zero comments or suppressions without the applicable mechanical check and its result.
