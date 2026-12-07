# AI client setup

A user connects an AI client with `stendar mcp setup <client>`. The command issues an agent credential for that client, writes it to the owner-only file that `stendar-mcp-stdio --credential <name>` reads, and prints the entry to add to the client. The printed command starts a server whose first tool call reaches the daemon as the new agent.

## Sub-features

- An owner-only credential file at `<config directory>/agent-credentials/claude-code.credential` in an owner-only directory
- A printed `claude mcp add --scope user stendar -- <absolute path> --credential claude-code` command whose path is the `~/.local/bin/stendar-mcp-stdio` link
- A first `stendar_capabilities` call through the printed command that reports the agent principal
- No credential secret in the command's output or in the MCP session evidence
- A same-user setup that treats the client as watched: its credential holds `actions:approve-on-card`, and the report says `attendance` `watched` and `offHostRoute` `not-checked`
- Card approvals turned on for that credential with no agent cap and no end time, after a warning that says what the credential's holder could approve
- An agent credential reading status with `--credential <name>` and no passphrase: a credential with `messaging:read` reads `stendar relay status` and `stendar messaging status`, one without it is told to run setup again, and a command that changes state refuses `--credential`

## How to get to it (user POV)

After `stendar install` and `stendar setup`, run:

```bash
stendar mcp setup claude-code
```

Then run the printed `claude mcp add` command, or start the printed server command directly.

## Driving it with the verification helper

The scenario runs only on an installed build, named by `STENDAR_VERIFY_INSTALLED_BIN`, after the runner's `stendar setup` enrolls the human with a global route and `daemon-and-doctor` passes. It runs the installed `stendar` launcher with `HOME` set to the home that holds that bin directory, so the printed path is the installed link. It reads the login passphrase on stdin. It then starts the printed Linux command over MCP stdio with the run's config and state directories and calls `stendar_capabilities`. Last, it runs `stendar relay status --credential claude-code`, sets up a second credential with `stendar mcp setup claude-code --name status-reader --scope messaging:read`, and runs `stendar relay status`, `stendar messaging status` and `stendar relay disable` with `--credential status-reader` and no input.

The feature passes when:

- `stendar mcp setup claude-code` exits 0 and reports the credential file under the run's config directory.
- The file is a regular file with mode 0600 in an `agent-credentials` directory with mode 0700, and it holds one agent credential secret.
- The output holds one Linux `claude mcp add` command whose server path is `<bin>/stendar-mcp-stdio` and whose arguments are `--credential claude-code`.
- The first `stendar_capabilities` call through that command succeeds and reports an agent principal.
- No setup output, stderr line, or session evidence contains the credential secret.
- The report gives `attendance` `watched`, lists `actions:approve-on-card` in `scopes`, and gives `offHostRoute` `not-checked`, since this is not a system service install.
- The report gives `cardApprovals` with `state` `on` and approvals `on` with cap `none` and `endsAt` `null`. Its stderr prints `Warning: card approvals turn on for claude-code.`, naming any trade with no end time, before the line `Card approvals for claude-code: card approvals on, no agent cap, no end time.`
- `stendar relay status --credential claude-code` exits 2 and says the credential lacks the scope `messaging:read`, because a same-user setup does not grant it by default.
- With `--credential status-reader`, `stendar relay status` exits 0 with `kind: "status"`, `stendar messaging status` exits 0 with `kind: "channels"`, and `stendar relay disable` exits nonzero with `error: unknown option.`.

Evidence:

- `mcp-setup-01-claude-code.json`
- `mcp-setup-02-session.json`
- `mcp-setup-03-stderr.log`
- `mcp-setup-04-agent-status-reads.json`

## Gotchas

The verifier passes the run's config and state directories to the server it starts, because the runner's daemon uses them. A user's client starts the printed command with no environment variable, and the server finds the default directories.

CI cannot check that each AI client accepts the printed entry, or the `wsl.exe` form under WSL. The beta live smoke covers those.

The question whether a person watches the client, `--ssh` and the missing-route notice run only on a system service install, which needs root and systemd as PID 1. The verifier runs as a same-user install, so it checks only the default there.
