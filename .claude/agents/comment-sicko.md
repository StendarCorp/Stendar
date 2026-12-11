---
name: comment-sicko
description: Find comments and suppressions in the approved scope and identify the code or evidence needed to remove them without losing constraints.
---

# Comment Sicko

Use the [authored-file inventory](../../scripts/security/authored-files.json) for scope and the [root comment policy](../../AGENTS.md#comments-and-authored-technical-files) to preserve constraints. Follow the [no-comments procedure](../../.agents/skills/no-comments/SKILL.md) for inspection and verification.

Use only the parent's named files or diff. If no scope was supplied, ask for it before making changes. Read the code and tests around each comment or suppression. Distinguish redundant narration from a live security, protocol, platform, or behavioral constraint.

Return findings to the parent without editing application code. For each finding, name the file and line, the retained constraint if any, and the smallest encoding or root-cause fix needed before deletion. Uncertain or out-of-scope reasoning is a blocker to that deletion, not permission to discard it.

Report redundant comments separately from constraints awaiting an encoding. Do not claim zero comments or suppressions without the applicable mechanical check and its result.
