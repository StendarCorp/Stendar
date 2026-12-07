# AI client setup

A user connects an AI client with `stendar mcp setup <client>`. The command issues an agent credential for that client, writes it to the owner-only file that `stendar-mcp-stdio --credential <name>` reads, and adds the `stendar` entry to the client's configuration. The written entry starts a server whose first tool call reaches the daemon as the new agent.

The scenario sets up the JSON-file client. That is the one client whose MCP file setup edits itself, with a backup, instead of running the client's own command. In this map, `<client>` is that client's name in `stendar mcp setup <client>`, which the scenario also uses as the credential name. `<mcp file>` is the client's MCP file under the home folder. The `client` and `credentialName` constants and the `artifacts` table in [mcp-setup.ts](../../../../tooling/verify-stendar/src/scenarios/mcp-setup.ts) hold the exact names. The [MCP guide](../../../../docs/src/content/docs/guides/mcp.md#what-the-setup-command-changes) gives the file's path.

## Sub-features

- An owner-only credential file at `<config directory>/agent-credentials/<client>.credential` in an owner-only directory
- A `stendar` entry in `<mcp file>` whose command is the `~/.local/bin/stendar-mcp-stdio` link and whose arguments are `--credential <client>`, beside the entries the file already held, with the old file kept as `<mcp file>.stendar-backup`
- A first `stendar_capabilities` call through the written entry that reports the agent principal
- A second setup for the same client that reports `unchanged` and leaves the file as it was, and a `--print-only` setup that reports `printed` and leaves the file as it was
- No credential secret in the command's output or in the MCP session evidence
- A same-user setup that treats the client as watched: its credential holds `actions:approve-on-card`, and the report says `attendance` `watched` and `offHostRoute` `not-checked`
- Card approvals turned on for that credential with no agent cap and no end time, after a warning that says what the credential's holder could approve
- An agent credential reading status with `--credential <name>` and no passphrase: a credential with `messaging:read` reads `stendar relay status` and `stendar messaging status`, one without it is told to run setup again, and a command that changes state refuses `--credential`

## How to get to it (user POV)

After `stendar install` and `stendar setup`, run:

```bash
stendar mcp setup <client>
```

Then restart the client, or reload its MCP servers.

## Driving it with the verification helper

The scenario runs only on an installed build, named by `STENDAR_VERIFY_INSTALLED_BIN`, after the runner's `stendar setup` enrolls the human with a global route and `daemon-and-doctor` passes. It makes a sandbox home under the scratch root with a `~/.local/bin/stendar-mcp-stdio` link to the installed launcher and a `<mcp file>` that holds one other server. It runs the installed `stendar` launcher with `HOME` set to that sandbox home and reads the login passphrase on stdin. It then starts the entry that setup wrote to `<mcp file>` over MCP stdio with the run's config and state directories and calls `stendar_capabilities`. It runs `stendar mcp setup <client>` a second time. Last, it runs `stendar relay status --credential <client>`, sets up a second credential with `stendar mcp setup <client> --name status-reader --scope messaging:read --print-only`, and runs `stendar relay status`, `stendar messaging status` and `stendar relay disable` with `--credential status-reader` and no input.

The feature passes when:

- `stendar mcp setup <client>` exits 0 and reports the credential file under the run's config directory.
- The file is a regular file with mode 0600 in an `agent-credentials` directory with mode 0700, and it holds one agent credential secret.
- The report gives `clientConfig` `written`, `added`, and the file `<mcp file>` with its backup `<mcp file>.stendar-backup`.
- `<mcp file>` holds the other server unchanged and a `stendar` entry whose command is `~/.local/bin/stendar-mcp-stdio` and whose arguments are `--credential <client>`, and the backup holds the file as it was before setup.
- The first `stendar_capabilities` call through the written entry succeeds and reports an agent principal.
- The second `stendar mcp setup <client>` exits 0, gives `clientConfig` `written` and `unchanged`, and leaves `<mcp file>` byte for byte as it was. The `--print-only` setup gives `clientConfig` `printed` with reason `print-only` and also leaves the file as it was.
- No setup output, stderr line, or session evidence contains the credential secret.
- The report gives `attendance` `watched`, lists `actions:approve-on-card` in `scopes`, and gives `offHostRoute` `not-checked`, since this is not a system service install.
- The report gives `cardApprovals` with `state` `on` and approvals `on` with cap `none` and `endsAt` `null`. Its stderr prints `Warning: card approvals turn on for <client>.`, naming any trade with no end time, before the line `Card approvals for <client>: card approvals on, no agent cap, no end time.`
- `stendar relay status --credential <client>` exits 2 and says the credential lacks the scope `messaging:read`, because a same-user setup does not grant it by default.
- With `--credential status-reader`, `stendar relay status` exits 0 with `kind: "status"`, `stendar messaging status` exits 0 with `kind: "channels"`, and `stendar relay disable` exits nonzero with `error: unknown option.`.

Evidence, as the scenario's `artifacts` table names it:

- `mcp-setup-01-<client>.json`
- `mcp-setup-02-session.json`
- `mcp-setup-03-stderr.log`
- `mcp-setup-04-agent-status-reads.json`
- `mcp-setup-05-<client>-config.json`

## Gotchas

The verifier passes the run's config and state directories to the server it starts, because the runner's daemon uses them. A user's client starts the written entry with no environment variable, and the server finds the default directories.

The scenario sets up the JSON-file client because Stendar writes that client's file itself. Claude Code and Codex take the entry through their own `claude mcp add` and `codex mcp add` commands. CI has neither program, so no CI check runs a real `claude`, a real `codex mcp add`, or a real `codex mcp list`. The `quick-start` scenario puts a stand-in `claude` on PATH and checks the command that Stendar runs. The tests under `the stendar entry in Codex` in [mcp-client-config.test.ts](../../../../interfaces/cli/tests/mcp-client-config.test.ts) drive the Codex change through a fake `codex` that answers `codex mcp get --json` and `codex mcp add` the way codex 0.174.0 does. CI cannot check that each AI client accepts the entry, or the `wsl.exe` form under WSL. The beta live smoke covers those.

The sandbox home keeps the scenario away from the AI client files of the person who runs it.

The question whether a person watches the client, `--ssh` and the missing-route notice run only on a system service install, which needs root and systemd as PID 1. The verifier runs as a same-user install, so it checks only the default there.
