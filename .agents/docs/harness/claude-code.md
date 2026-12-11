# pstack in Claude Code

pstack skills use their own tool, field, model, and path names. In Claude Code, read this file once per session, then map each pstack name in a skill with the tables below. `<pstack>` means the folder that holds `skills/` and `docs/`. In Stendar, that folder is `.agents/`. If a pstack field has no row, drop it and say so. Never pass a field or value the tool schema rejects.

## Tools

| pstack                                                     | Claude Code                                                                                                                                                     |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Task`                                                     | `Agent`                                                                                                                                                         |
| `AskQuestion`                                              | `AskUserQuestion`. In `-p` mode it is absent, so ask in plain text.                                                                                             |
| Open a todolist, or copy steps into the todolist tool      | Use `TodoWrite` if the session offers it. Otherwise keep the list in your reply and update it at each phase.                                                    |
| Run another pstack skill (`/name` or "the **name** skill") | `Read` `<pstack>/skills/<name>/SKILL.md` and follow it. Most pstack skills disable automatic invocation. When showing a project slash command, write `/<name>`. |
| `Grep`, `Glob`                                             | `Bash` with `rg` when the session has no `Grep` or `Glob`.                                                                                                      |

## Subagent fields

| pstack                                     | Claude Code                                                                                                                                                                        |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `subagent_type: generalPurpose`            | `subagent_type: "general-purpose"`                                                                                                                                                 |
| `poteto-agent`, `comment-sicko`            | Use the project agents `poteto-agent` and `comment-sicko`.                                                                                                                         |
| The `model:` line in `poteto-agent`'s file | It holds a pstack model slug. Pass `model` and `effort` on every `Agent` call that spawns the local `poteto-agent`, mapped by the Models table, so the slug never reaches the API. |
| `readonly: true`                           | `subagent_type: "Explore"`. It keeps `Bash`, so the brief also says "do not edit files", and you check `git status` afterward.                                                     |
| `readonly: false`                          | `general-purpose`. It keeps the session's MCP servers.                                                                                                                             |
| `environment: "cloud"`                     | `isolation: "worktree"`. Name the branch or commit the worker checks out.                                                                                                          |
| `environment: "local"`                     | Omit.                                                                                                                                                                              |
| `cloud_base_branch: <b>`                   | Tell the worker to check out `<b>` first.                                                                                                                                          |
| `run_in_background: true`                  | Omit. Subagents run in the background by default and notify you when they finish.                                                                                                  |
| `resume`                                   | Spawn a new agent and paste the earlier result into its brief.                                                                                                                     |
| `file_attachments`                         | List the paths in the brief.                                                                                                                                                       |

## Models

| pstack                                                                       | Claude Code                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-<family>-<version>-<effort>[-fast]`, such as `claude-opus-5-5-xhigh` | `model: "opus"` and `effort: "xhigh"`. `model` takes only `opus`, `sonnet`, `haiku`, `fable`. Drop `-fast`.                                                                                                                         |
| A `gemini-*` or other non-Claude slug                                        | Omit `model` so the agent runs on the session model, and say so.                                                                                                                                                                    |
| `auto` or `inherit-parent`                                                   | Omit `model`.                                                                                                                                                                                                                       |
| The user's pstack models rule                                                | `~/.claude/rules/pstack-models.md`. Claude Code loads it into every new session, so its role lines are already in context. If they are not, read the file. If the file or the role's line is missing, use the skill's default slug. |
| A role value `<model> <effort>`, such as `opus high`                         | `model: "opus"` and `effort: "high"`.                                                                                                                                                                                               |

## Paths

| pstack                                                | Claude Code                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Always-applied rules                                  | `CLAUDE.md`, or `AGENTS.md` when no `CLAUDE.md` exists. The models rule is the exception. See Models.                                                                                                                                                                                                                             |
| The active workspace's `agent-transcripts/` directory | `~/.claude/projects/<slug>/<session>.jsonl`. The slug is the workspace path with each `/` and `.` changed to `-`, so `/Users/you/proj` is `-Users-you-proj`. The newest `.jsonl` directly in that folder is the current session. Its `<session>/subagents/` folder holds subagent transcripts. Read only this workspace's folder. |

## Features Claude Code lacks

Claude Code has no automation routines, cloud agents, or built-in PR tool. When a step needs one, put one line in your reply, `Skipped in Claude Code: <step>. <reason>.`, then go on to the next step. Do not stop, ask, or retry. When a later step needs what the skipped step made, such as a URL or a key, leave a placeholder and name it in the line.

| pstack                                               | Claude Code                                                                                                                                                       |
| ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Automation routines, routine calls and routine wakes | Skip with the line.                                                                                                                                               |
| Cloud agents                                         | `environment: "cloud"` maps to a worktree, as in Subagent fields. Skip a step that needs the cloud agent itself, such as its dashboard status or its own machine. |
| A built-in PR tool                                   | Use the forge command that the step gives, such as `gh pr create`. That is not a skip, so write no line.                                                          |
