# Remote agent endpoint

A user connects an agent that runs on another machine with `stendar mcp remote add <name>`. The command issues an agent credential with `actions:approve-on-card` and card approvals off, writes it to the owner-only credential file, and writes a token record next to it that holds only the SHA-256 digest of a new bearer token. It shows the token once. `stendar-mcp-http --credential <name>` serves Stendar's MCP tools on `127.0.0.1` to a client that sends that token. `rotate` replaces the token, and `revoke` removes the token record and revokes the credential.

## Sub-features

- An owner-only token record at `<config directory>/agent-credentials/grok-bot.remote-token` in an owner-only directory, holding the digest of the shown token and never the token
- A first `stendar_capabilities` call over HTTP with the token that reports the agent principal
- A rotated token that works while the old token gets `401` from the same running server
- A revoked remote whose token gets `401` and whose token and credential files are gone
- No token in the server's stderr
- A systemd user unit, written by `--service`, that starts `stendar-mcp-http --credential grok-bot` with the tunnel's `--allowed-host`, and a revoke that names the unit still in place
- A `stendar doctor` row for the token, with its expiry and its credential
- Card approvals off by default: a line from `add` that says so and names the command that turns them on, and a `stendar doctor` row for the credential's card setting

## How to get to it (user POV)

After `stendar install` and `stendar setup`, run:

```bash
stendar mcp remote add grok-bot --allowed-host agent.example.com --service
stendar-mcp-http --credential grok-bot
```

Then point a tunnel at `http://127.0.0.1:7341/mcp` and give the agent the token as a bearer token.

## Driving it with the verification helper

The scenario runs only on an installed build, named by `STENDAR_VERIFY_INSTALLED_BIN`, after `daemon-and-doctor` passes. It runs the installed `stendar` launcher with `HOME` set to the home that holds that bin directory, reads the login passphrase on stdin, and sends the token to stdout with `--output-fd 1`. It starts `<bin>/stendar-mcp-http --credential grok-bot --listen 127.0.0.1:0` with the run's config and state directories and reads the port from its `listening on` line. The same server stays up through rotate and revoke, because it reads the token record on every request.

The scenario runs `add` with `--allowed-host agent.example.com --service`, reads the unit that `--service` writes at `$HOME/.config/systemd/user/stendar-mcp-http-grok-bot.service`, and runs `stendar doctor --automation` before it starts the server. It starts no unit, because the runner has no user systemd, and deletes the unit at the end.

The feature passes when:

- `stendar mcp remote add grok-bot` exits 0, shows one token on stdout and none on stderr.
- The token record is a regular file with mode 0600 in an `agent-credentials` directory with mode 0700, and its `sha256` is the digest of the shown token.
- A `stendar_capabilities` call with the token succeeds and reports an agent principal.
- `stendar mcp remote rotate grok-bot` exits 0 and shows one new token. The old token gets `401`, and the new token reaches the daemon as the agent.
- `stendar mcp remote revoke grok-bot` exits 0. The new token then gets `401`, and both files are gone.
- The server's stderr holds no token.
- The unit's `ExecStart` runs the release's `stendar-mcp-http --credential grok-bot --allowed-host agent.example.com`, the unit passes the run's config directory, and it holds no secret. `add` says it starts nothing itself, and `revoke` names the unit that still starts the server.
- `stendar doctor` lists a `remote_token` row with cause `remote_token_active` for `grok-bot` that ends `credential <credentialId> until <day>`.
- `add` prints on stderr `Card approvals are off for grok-bot, so a card answer from its app decides nothing. To turn them on, run: stendar credential card-approvals <credentialId> --on`, and `stendar doctor` lists an `agent_card_approvals` row with cause `agent_card_approvals_off` and label `grok-bot: card approvals off`.

Evidence:

- `mcp-remote-01-commands.json`, with the token lines removed
- `mcp-remote-02-probes.json`
- `mcp-remote-03-server-stderr.log`
- `mcp-remote-04-service-unit.txt`
- `mcp-remote-05-doctor.json`

## Gotchas

The verifier passes the run's config and state directories to the server it starts, because the runner's daemon uses them. A user's server finds the default directories.

`--for-user`, the system unit that runs the server as the agent's account, and the launchd agent need a system install or macOS, so the `@stendar/cli` tests cover them and the verifier does not.

`add --allow-card-approvals` with `--card-cap` and `--card-for` is covered by the `@stendar/cli` tests in `interfaces/cli/tests/mcp-remote.test.ts`. The [approval card](approval-card.md) scenario drives card approvals on and off through `stendar credential card-approvals`.

The [MCP operator guide](../../../../docs/src/content/docs/guides/mcp.md#reach-stendar-from-an-agent-that-runs-elsewhere) documents `--max-tool-input-elements` for `stendar-mcp-http`. The [HTTP launcher tests](../../../../ai/mcp/tests/bin/streamable-http.test.ts) check invalid values, warnings above the default, and enforcement of the selected limit. The installed `mcp-remote` scenario does not check this option. The stdio launcher has no equivalent flag.

CI cannot check a real Cloudflare Tunnel or Tailscale in front of the endpoint. The endpoint's Host and Origin checks are covered by the `@stendar/mcp` tests.
