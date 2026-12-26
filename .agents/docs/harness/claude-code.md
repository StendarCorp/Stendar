# pstack in Claude Code

Read once per session. Here `<pstack>` means `.agents/`. Omit and report unmapped fields. Respect tool schemas.

## Tools

- `Task` → `Agent`. `AskQuestion` → `AskUserQuestion` or plain text in `-p`.
- Use `TodoWrite` if available, otherwise update a list in replies each phase. For missing `Grep` or `Glob` run `rg` via `Bash`.
- For `/name` or a named skill, read and follow `.agents/skills/<name>/SKILL.md`. Show project commands as `/<name>`.

## Subagent fields

- Map `generalPurpose` and `readonly: false` to `general-purpose`. Use project agents `poteto-agent` and `comment-sicko` by name.
- For `readonly: true` use `Explore`, specify “do not edit files” and check `git status` afterward.
- Map cloud to `isolation: "worktree"` and tell the worker to check out the specified branch or commit (`cloud_base_branch`) first. Omit local environment and `run_in_background: true`.
- For `resume` brief a new agent with prior results. Give attachment paths in the brief.

## Models

Use role lines from `~/.claude/rules/pstack-models.md`. Read it if absent from context. Default missing roles to the skill slug. Map `claude-<family>-<version>-<effort>[-fast]` or `<family> <effort>` to `model` (opus, sonnet, haiku or fable) and `effort`. Drop `-fast`. Omit `model` for `auto` or `inherit-parent`. For other vendors omit it and report inheritance.

## Paths

Use `CLAUDE.md` or, if absent, `AGENTS.md`. For transcripts use only this workspace's `~/.claude/projects/<slug>/`. Replace each slash and dot in the path with a hyphen. Use the newest top-level `.jsonl` and its `<session>/subagents/`.

## Features Claude Code lacks

Use the supplied forge command for PRs. Skip routines, routine calls, wakes and cloud-only steps. Report `Skipped in Claude Code: <step>. <reason>.` Name placeholders for missing outputs. Continue without asking or retrying.
