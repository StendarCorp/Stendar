---
title: Connect an agent client
description: Connect a local agent client, see which tools your agent can call, and check whether the client can answer approval cards.
sidebar:
  order: 2
---

Your [agent client](/guides/glossary/#agent-client) uses the Model Context Protocol (MCP) to plan and propose trades. The client's Stendar credential gives it permission to call specific tools. The daemon keeps your exchange key, checks your trading and approval rules, submits eligible orders, and records what happened.

Before you start, [install Stendar and run setup](/getting-started/) so that the daemon runs. Have your login passphrase ready. You do not need an exchange account to connect a client.

<span id="choose-an-ai-client"></span>
<span id="choose-an-si-client"></span>

## Choose an agent client

Each client in the table starts `stendar-mcp-stdio --credential <name>` with absolute paths. [Check whether your app can show approval cards](#approve-on-a-card) separately. At the terminal, you can review proposals assigned to you. If a proposal is missing, [check the approval route](/guides/troubleshooting/#approval-route).

:::caution
For a new watched client, setup turns on card approvals by default. A credential holder can answer a card without showing it to you. Stendar records that answer as yours. Use `--unattended` to leave card permission out. [Review card settings](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent) before trading.
:::

Run `stendar mcp setup <client>` at a terminal with the setup name from the table. Enter your login passphrase yourself. The command issues the credential and either adds the `stendar` entry to the client or prints it for you to add.

Use `codex` for Codex CLI and the ChatGPT desktop app. When both read the same entry, they share a credential. Stendar applies the same scopes and card settings to both and records their calls under the same agent identity.

| Client              | Setup name       | On Linux, setup                                                   | Windows file                                                       |
| ------------------- | ---------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------ |
| Claude Code         | `claude-code`    | Runs `claude mcp add --scope user`, which writes `~/.claude.json` | `%USERPROFILE%\.claude.json`                                       |
| Codex CLI           | `codex`          | Runs `codex mcp add`, which writes `~/.codex/config.toml`         | `%USERPROFILE%\.codex\config.toml`                                 |
| ChatGPT desktop app | `codex`          | Has no Linux app to set up                                        | Shares Codex's `config.toml`                                       |
| Claude Desktop      | `claude-desktop` | Prints the entry for `claude_desktop_config.json`                 | [Depends on the build](#find-claude_desktop_configjson-on-windows) |
| Cursor              | `cursor`         | Writes `~/.cursor/mcp.json`                                       | `%USERPROFILE%\.cursor\mcp.json`                                   |

Check the entry with `claude mcp list` or `codex mcp list`, or restart Cursor or reload its MCP servers. `CLAUDE_CONFIG_DIR` moves Claude Code's `.claude.json`, and `CODEX_HOME` moves Codex's configuration directory, when you set them. Anthropic's Claude Desktop documentation names no Linux folder for its file, so setup prints the entry for Claude Desktop and changes no file.

### Find `claude_desktop_config.json` on Windows

Claude Desktop on Windows reads `claude_desktop_config.json` from one folder that depends on its build, and it has moved that folder between builds. The folder alone does not prove which file it reads, so confirm the file before you add the entry. Under WSL and with `--ssh`, `stendar mcp setup claude-desktop` prints the same steps after the entry.

1. List the candidate folders that exist:
   - The folder after `--user-data-dir` in the running app's command line, if it has one. While Claude Desktop runs, this PowerShell command shows the command line:

     ```powershell
     Get-CimInstance Win32_Process -Filter "Name = 'Claude.exe'" | Select-Object -ExpandProperty CommandLine
     ```

   - `%LOCALAPPDATA%\Claude-Data\claude_<id>`, which Microsoft Store builds that moved their data use, such as build 4.4212.0.0.
   - `%APPDATA%\Claude`, the folder that the MCP guide names.
   - `%LOCALAPPDATA%\Packages\Claude_<id>\LocalCache\Roaming\Claude`, which older Microsoft Store builds can read.

2. Rule out a folder that holds a file whose name starts with `.user-data-left`, such as `.user-data-left` or `.user-data-left.<package family name>`. A Store build that moved its data leaves that file in the folders it no longer reads.
3. Open the local MCP servers that Claude Desktop lists: Connectors from the + button in the chat box, or Settings > Desktop app > Extensions. The file is confirmed when exactly one candidate `claude_desktop_config.json` names, under `mcpServers`, a server that the list shows.
4. If the list shows no server, or no candidate or more than one names one, the file is not confirmed, so add the entry to no candidate on a guess. When the file is not confirmed and `stendar` is already in the list, or a candidate already names `stendar` under `mcpServers`, change no file. An entry that was already there proves nothing about a file you edit.
5. Otherwise, try one candidate at a time. Save a copy of its `claude_desktop_config.json`, or note that it has none. Add the entry to that file only, start Claude Desktop, and check the list. The file is confirmed only if `stendar` shows now and did not before. If `stendar` is still missing, put the saved copy back, or delete the file if it had none, before you try the next.
6. Quit Claude Desktop from its icon in the system tray before each edit and before you put a copy back. Closing its window can leave it running, and it can rewrite the file as it quits. After you add the entry and start Claude Desktop again, `stendar` shows in Connectors.

Settings > Developer > Edit Config opens a configuration file, as the [MCP guide to local servers](https://modelcontextprotocol.io/docs/develop/connect-local-servers) describes, and [Anthropic's help article](https://support.claude.com/en/articles/10949351-getting-started-with-local-mcp-servers-on-claude-desktop) calls Settings > Developer the older settings layout. On some Microsoft Store builds Edit Config opened a file the app did not read, as [Claude Code issue 26073](https://github.com/anthropics/claude-code/issues/26073) reports. [A comment on that issue](https://github.com/anthropics/claude-code/issues/26073#issuecomment-6868988457) reports the `Claude-Data` folder and the `.user-data-left` file on Microsoft Store build 4.4212.0.0, and [issue 103860](https://github.com/anthropics/claude-code/issues/103860) reports the move to `Claude-Data` in build 3.1623.0. [Issue 103068](https://github.com/anthropics/claude-code/issues/103068) reports a Store build that kept `--user-data-dir` on its command line but opened its default profile, which is why that folder is only a candidate.

### What the setup command changes

Before it issues a credential, setup reads the client's current `stendar` entry:

- For Claude Code, it finds `claude` on PATH and reads `~/.claude.json`.
- For Codex, it finds `codex` on PATH and runs `codex mcp get stendar --json`.
- For Cursor, it reads `~/.cursor/mcp.json`. A missing file counts as an empty one.

Setup looks in each PATH folder for a regular file it may run, and runs `claude` and `codex` by that absolute path with no shell and a 30-second limit. At the limit it stops the program and the processes the program started in its process group. The program runs in its own process group, so Ctrl-C reaches setup, not the program. When setup gets `SIGINT`, `SIGTERM`, or `SIGHUP` while the program runs, it stops that process group the same way. After the signal it starts no other `claude` or `codex` command, not even `claude mcp add-json` to put back an entry that `claude mcp remove` took out. It prints its result, with that entry as `clientConfig.previous`, before it exits. The program gets only these variables from your environment: `PATH`, `HOME`, `USER`, `LOGNAME`, `LANG`, `LC_ALL`, `TMPDIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME`, `XDG_CACHE_HOME`, `CLAUDE_CONFIG_DIR`, and `CODEX_HOME`. A variable set to an empty value counts as unset, both for the program and for the file setup reads.

Under WSL, setup reads the mount table and skips a PATH folder on a Windows drive mount, such as `/mnt/c`, and a program that is a symbolic link to a file on such a mount, so it never runs a Windows program. A Windows drive mount is a `drvfs`, `9p`, or `virtiofs` mount, or one whose source or options name a Windows drive or share. When it cannot read the mount table, it runs no client program and refuses with `MCP_CLIENT_NOT_FOUND` before it issues a credential.

After it issues the credential, setup adds the entry. The entry names the server `stendar` and starts `~/.local/bin/stendar-mcp-stdio --credential <name>` by its absolute path:

- For Claude Code, setup runs `claude mcp remove --scope user stendar` when an entry exists, then `claude mcp add --scope user stendar -- <path> --credential <name>`. When either command fails, setup reads `~/.claude.json` again and goes by what the file holds, since a command can change the file before it fails. When the file holds the new entry, the change counts as written. When the old entry is gone, setup puts it back with `claude mcp add-json --scope user stendar '<old entry>'` and reads the file again to check. When setup cannot read the file again, it runs no `claude mcp add-json`, and the message gives the read error.
- For Codex, setup runs `codex mcp add stendar -- <path> --credential <name>`, which replaces an existing entry. Then it runs `codex mcp get stendar --json` again, even when the add failed, and counts the change as written when the entry starts the new server. When that `codex mcp get` fails, the message gives its error.
- For Cursor, setup sets `mcpServers.stendar` to the `command` and `args` and keeps every other key in the file. It writes the file with two-space indents through a temporary file and a rename, and keeps the file's permissions. It writes through a symbolic link to the file the link names. When they are missing, it creates `~/.cursor` with mode 0700 and the file with mode 0600. Before it changes an existing file, it copies the file, with the same permissions, to a backup beside it whose name adds `.stendar-backup`, such as `~/.cursor/mcp.json.stendar-backup`. When `mcp.json` is a symbolic link, the backup sits beside the file the link names.

The client has one `stendar` entry, so a setup with `--name` points that entry at the new credential. Add `--print-only` to issue another credential and leave the entry as it is. When the entry already starts the same command with the same arguments and is turned on, setup changes nothing. Setup rewrites a Codex entry with `enabled = false` or a Cursor entry with `"disabled": true`, which turns it back on. After a change, setup reads the entry again to check it. The result's `clientConfig` says what happened:

- `{"kind":"written","change":"added"}`, `"updated"` or `"unchanged"`, with `via`. `via` is `{"kind":"client-command","program":<path>}` for Claude Code and Codex, or `{"kind":"file","file":<path>}` for Cursor, with `backup` when setup kept a copy. An `updated` result holds the old entry as `previous`.
- `{"kind":"printed","reason":...}` when setup changed nothing and printed the entry, as [Print the entry instead](#print-the-entry-instead) describes.
- `{"kind":"not-written","reason":...,"message":...}` when the change failed after setup issued the credential. When the old Claude Code entry was gone after the failure, or setup could not read `.claude.json` again, the result also holds that entry as `previous`, and the message says whether setup put it back. A Codex result holds the old entry as `previous` whenever one existed.

### When setup cannot add the entry

When setup cannot read the client's entry, it exits `2` and issues nothing. The message says what to fix and gives the `--print-only` form of the command. Stendar never rewrites a file it cannot parse, so fix the file or move it aside, then run setup again.

When the change fails after setup issued the credential, setup keeps the credential and its file, prints the entry to add yourself, and exits `2`. `clientConfig` then has `kind` `not-written`, a `reason`, and the `message`. When a step that handles the credential itself also failed, its code wins over that `2`, so setup exits `3` when the card approval step failed and `6` when that step's answer was lost.

| Code before issuing            | `clientConfig.reason` after issuing | Cause                                                                                                                                                                                                      |
| ------------------------------ | ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MCP_CLIENT_NOT_FOUND`         | `client-not-found`                  | No `claude` or `codex` program on PATH, or under WSL a mount table that setup cannot read                                                                                                                  |
| `MCP_CLIENT_CONFIG_UNREADABLE` | `config-unreadable`                 | The file is not valid JSON, its top level or its `mcpServers` is not a JSON object, a symbolic link names no readable file, or `codex mcp get` could not load its configuration, such as on a TOML error   |
| `MCP_CLIENT_COMMAND_FAILED`    | `client-command-failed`             | `claude` or `codex` did not start, exited non-zero, printed no JSON for `codex mcp get`, did not finish within 30 seconds, was stopped by a signal, or was not started because setup had received a signal |
| None                           | `config-unwritable`                 | Stendar could not create `~/.cursor`, copy the file to its backup, or write the file. A failed backup leaves the file unchanged.                                                                           |
| None                           | `not-confirmed`                     | The change finished, but the entry did not read back as the one setup added, or setup could not read it back                                                                                               |

`client-not-found` and `config-unreadable` appear after issuing only when the program or the file changed between the read and the write.

### Print the entry instead

Setup prints the entry and changes no client file in these cases. `clientConfig.reason` names the case:

- `print-only` when you add `--print-only`. Use it to connect another app, or to add the entry yourself.
- `other-account` when `--for-user` names another account on a [system service](#on-a-system-service).
- `ssh` when `--ssh` sets up a client on another computer.
- `windows-app` for Cursor and Claude Desktop under WSL, because those apps run on Windows.
- `config-path-unknown` for Claude Desktop on Linux.

The printed entry depends on the client:

- Claude Code gets a `claude mcp add --scope user` command.
- Codex gets a `codex mcp add` command and the `[mcp_servers.stendar]` table for `~/.codex/config.toml`.
- Claude Desktop and Cursor get the `mcpServers` entry, with an install link for Cursor.

Under WSL, the Windows form starts `wsl.exe -d <distribution> -u <linux user> --cd ~ --exec <path> --credential <name>` with no environment variable. The Windows commands are for PowerShell, and they put any word that needs quoting in single quotes, including `~`, so `$`, backticks, and `~` stay literal. Claude Desktop and Cursor get only that form. For Claude Code and Codex, setup adds the Linux entry in WSL and prints the Windows form, so you can add it to the Windows app too.

On Windows, the client starts the server inside your WSL distribution through `wsl.exe`. The server then uses the Linux installation, socket, and credential file, and it must run as the same Linux user as the daemon. Cursor 3.x's Agents Window does not run MCP servers from WSL. Use Cursor's Editor Window, which does.

VS Code and Gemini CLI are untested.

:::caution[Security]
Client configuration files are plaintext. They name the credential, never its secret. Keep wallet private keys, your login passphrase, your unlock passphrase, and recovery codes out of every client configuration. See [Security model](/guides/security/).
:::

## Agent quick start

These steps let your agent check the connection and preview an order without placing one.

1. Once your client is connected, have the agent call the read-only `stendar_capabilities` tool with empty arguments. You can do this before connecting an exchange account. See the [installation quick start](/getting-started/) and [client setup instructions](#choose-an-agent-client).

   ```json
   {
     "name": "stendar_capabilities",
     "arguments": {}
   }
   ```

   In `structuredContent.result.tools`, check that `stendar_exchange_plan` has `availability` set to `available`. If the call fails or the tool is unavailable, show the user the returned status and stop.

2. Find the connection to trade on. Call `stendar_query` with `kind` set to `connections.list` and empty `arguments`. Each item gives the `connectionId` that a plan names as `bindingId` and the `accountId` that it names as `accountId`. Use an item whose `state` is `active` and whose `canTrade` is `true`. The query needs the `connections:read` scope, which `stendar mcp setup` grants by default. A credential that setup wrote before it granted that scope gets `MISSING_SCOPE`. Run `stendar mcp setup <client>` again with the flags you first gave it, such as `--name`, `--unattended`, or `--print-only`, to write the credential with it. Setup printed that exact command when it wrote the credential, after `Run` in the line that gives the expiry. A credential that `stendar mcp remote add` wrote before then lacks the scope too. Run `stendar mcp remote add <name>` again, with sudo and `--for-user <account>` on a system install and the flags you first gave it, follow the commands it prints, and give the new token to the agent's host. `stendar mcp remote rotate` keeps the old credential, so it does not add the scope. If you first gave `--scope`, add `connections:read` to that list.

   ```json
   {
     "name": "stendar_query",
     "arguments": { "kind": "connections.list", "arguments": {} }
   }
   ```

3. Preview a market buy with `stendar_exchange_plan`. Planning requires a connection whose key has trade permission and whose controls already accept weak recovery. Live trading is off until you turn it on, and it can stay off for this example. See [Live trading controls](/guides/live-controls/).

   Replace `<connectionId>` and `<accountId>` with the values from step 2.

   ```json
   {
     "name": "stendar_exchange_plan",
     "arguments": {
       "bindingId": "<connectionId>",
       "accountId": "<accountId>",
       "baseAsset": "BTC",
       "quoteAsset": "USD",
       "side": "buy",
       "orderType": "market",
       "timeInForce": "immediate_or_cancel",
       "executionPosture": "live_rail",
       "quoteNotional": "50"
     }
   }
   ```

   This example sizes a BTC buy from 50 USD. Supply exactly one size as a decimal string, `quoteNotional` in the quote asset or `quantity` in the base asset. The plan defaults to a 15-minute validity and exact completion for the planned quantity.

   The example gives no `worstPrice`, so Stendar sets it from the exchange's live ask plus the connection's [`worstPriceMargin`](/guides/live-controls/#capability-controls), 1% by default, and sizes the order from it. The preview's `priceBound` is that worst price, its `priceBoundSetBy` is `stendar`, and its `priceBoundQuote` and `priceBoundMargin` give the quote and the margin. These fields are in the tool's structured result and its text result. When the plan gives a `worstPrice`, `priceBoundSetBy` is `caller` and the other two are `null`. The approval terms and `stendar exchange plan` show the same source in a `Worst price set by` line. To choose the worst price yourself, add `worstPrice`. To answer a question such as "what is BTC at?", call `stendar_query` with `kind` set to `exchange.quote.read` and the `bindingId`, `accountId`, `baseAsset`, and `quoteAsset` arguments. It returns the bid, the ask, and the time the exchange quoted those prices. It stores nothing.

4. If `structuredContent.result.kind` is `planned`, show the user the `preview`, `readiness`, and `validUntil` fields. If the tool returns an error, show it to the user. Stop there. A stored plan is inert and places no order. `stendar_plan_propose` can send a real order immediately when live trading is enabled and policy or a standing authorization allows it.

To check an existing action, call `stendar_query` with `kind` set to `action.read` and pass the action ID as `arguments.actionId`. If a decision is pending or a proposal response was lost, see [where a decision waits](#find-where-a-decision-waits) and [lost-answer recovery](#lost-answers).

<span id="use-the-eight-tools"></span>
<span id="use-the-nine-tools"></span>

## Agent tools

The server lists the same tools for every agent. Call `stendar_capabilities` to check which ones the credential can use now. The app-only tool `stendar_approval_card_answer` carries answers from [approval cards](#approve-on-a-card).

| Tool                                | What it does                                                                                                                                                                                                                              |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stendar_capabilities`              | Reports the protocol major, `catalogRevision`, `maximumWaitMs`, the agent's principal, each tool's availability with its restoring unit and blocker, and the capability family statuses.                                                  |
| `stendar_query`                     | Runs any read operation the agent can see, named by its operation ID as `kind`, with `arguments`. It can first wait for one durable record to change, or check a lost call by its `idempotencyKey`.                                       |
| `stendar_exchange_plan`             | Calls `exchange.plan` and returns an inert plan with its `planId` and `planDigest`. It moves no money.                                                                                                                                    |
| `stendar_plan_propose`              | Calls `action.propose` with a stored plan and the agent's `idempotencyKey`. The action may run at once when policy allows it or a standing authorization covers it. The default policy is `approval_required`. One plan makes one action. |
| `stendar_control_request_create`    | Calls `authority.control-change.create` with the agent's proposal, such as a standing authorization or a policy change. The request grants nothing until a human accepts it.                                                              |
| `stendar_connection_request_create` | Calls `connections.enrollment-request.create` to ask a human to connect an exchange account for a connector and rail. The request holds no secret and grants nothing.                                                                     |
| `stendar_action_cancel`             | Calls `action.cancel` to request cancellation of the agent's own action, including one that waits for approval.                                                                                                                           |
| `stendar_emergency_stop`            | Calls `authority.emergency.stop` at a scope the agent may stop, such as its own self scope. Only a human lifts the stop.                                                                                                                  |
| `stendar_owner_association_accept`  | Calls `identity.owner.association.offer.accept` to accept the owner's pending offer of an unrestricted association for the agent's own credential, quoting the digest of the exact terms. It grants nothing the owner did not offer.      |

`stendar_capabilities` and `stendar_query` read information. An [owner association](/guides/cli/#let-an-agent-credential-read-the-owners-view) can let the credential read workspace-wide actions and audit records. The daemon logs use of that access. The agent still proposes and cancels as itself.

Before accepting an offer, the agent reads it with `stendar_query` of `identity.owner.association.offer.inspect`, which returns the offer's terms and `termsDigest`, or `none`. `stendar_owner_association_accept` takes no `idempotencyKey`: repeating an acceptance that took effect returns the same association while that association is active, so a lost answer comes back as `response_lost` with `retryable: true` and the agent repeats the call unchanged. A refusal carries `retryable` too. Only `clock-uncertain` is retryable, and the offer still waits for the same call. After `terms-digest-mismatch` the offer still waits, and the agent reads it again before it accepts. Every other refusal ends the agent's chance to accept that offer, and the owner offers again. See [Offer an agent credential an unrestricted association](/guides/cli/#offer-an-agent-credential-an-unrestricted-association).

For each new proposal, cancellation, connection request, control request or emergency stop, use a new `idempotencyKey` of at most 128 characters. Start with an ASCII letter or digit. The remaining characters can be ASCII letters, digits, `.`, `_`, `:`, `@` or `-`.

If you lose an answer, [check the result before retrying](#lost-answers). For an emergency stop, check `authority.emergency.list` with `stendar_query` first.

A stored plan also makes at most one action. Proposing a plan that already has an action under a new key returns that action with `replayed: true`, even after the plan expired, and records nothing new apart from the key. Policy is not evaluated again, so a denied action stays denied. To trade again, store a new plan.

`stendar_query` keeps no list of kinds, and the runtime decides which kinds an agent can read. Common kinds are `action.read`, `action.list`, `connections.list`, `exchange.quote.read`, `authority.control-change.read`, `connections.enrollment-request.read`, `connections.enrollment-request.list`, `authority.standing-authorization.list`, `authority.policy.read`, `authority.emergency.list`, `books.orders.list`, `books.fills.list`, `audit.read`, `audit.verify`, and `doctor.read`. For a pair's current price, `exchange.quote.read` takes `bindingId` set to a `connections.list` entry's `connectionId`, that entry's `accountId`, and the pair's `baseAsset` and `quoteAsset`, and returns the venue's bid and ask. Both the `stendar_query` and `stendar_exchange_plan` descriptions point agents to it. A human-only kind returns `OPERATION_UNKNOWN`. To read the next page, call `stendar_query` again with the same `kind` and `arguments` and pass the result's `nextCursor` as `arguments.cursor`. A wait lasts at most the runtime's `maximumWaitMs`, which is 1,000 ms in production, and the result carries a continuation for the next wait.

Every tool declares all four annotation hints. The hints serve the client's own confirmation prompt and grant no authority. The server registers no prompts, sampling, or Tasks. Its one resource is the approval card app at `ui://stendar/approval-card`, and its one elicitation is the approval card that `stendar_plan_propose` can show as a form. No other MCP input counts as approval.

## Find where a decision waits

Each result carries the full record in `structuredContent` and compact JSON in its text. When a human must act, the result adds a `next` object that names the command:

| Result                                                                                      | Next step                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Action `awaiting_approval`, no pending reason                                               | The assigned reviewer decides with `stendar proposals decide <actionId>`, or in a messaging channel if one offers this decision.                                                                                           |
| Action `awaiting_approval`, `approval_destination_unavailable` or `approval_route_conflict` | The owner checks the [global route](/guides/troubleshooting/#approval-route), corrects it if needed, then runs `stendar proposals retry-routing <actionId>`.                                                               |
| Control-change request `pending`                                                            | A human decides with `stendar requests decide <requestId>`.                                                                                                                                                                |
| Enrollment request `pending`                                                                | A human claims and fulfills it with `stendar connections fulfill <requestId>` and enters the key only at that command's protected prompt, never in chat. The setup guide at `<setupGuideUrl>` shows how to create the key. |
| Emergency stop `stopped`                                                                    | The installation owner logs in at the terminal and checks [resume authority and the stopped scope](/guides/financial-controls/#resume-trading).                                                                            |

A messaging channel never decides a control change, and an enrollment needs the key in the CLI, so only proposals mention channels. No tool calls a routing, resume, claim, or fulfill operation.

## Approve on a card

When a proposal waits for you and no pending reason holds it, `stendar_plan_propose` can ask you on an approval card in the app. It asks only when the credential holds `actions:approve-on-card`, card approvals are on for that credential, and the app declared, when it connected, that it shows a card. The card shows Stendar's terms for the trade and offers Approve and Reject. Above the lower of your shared card cap and the agent's own card cap, it offers only Reject. Declining or dismissing the card decides nothing.

Stendar picks the card from what the app declared when it connected:

- An app that declared form elicitation gets a form card before `stendar_plan_propose` returns.
- An app that declared MCP Apps and not form elicitation gets an app card: Stendar's own page beside the result, with the terms and the two buttons. MCP Apps means the `io.modelcontextprotocol/ui` extension with `text/html;profile=mcp-app`. A button calls `stendar_approval_card_answer` through the app with the action ID, plan digest, and terms digest the card showed. That tool is marked app-only with `_meta.ui.visibility` `["app"]`, so an app that follows MCP Apps does not list it to the agent. An app that ignores the mark can list it to the agent, and a call from the agent still decides nothing without the card token that the end of this section describes.
- An app that declared neither gets the result with `next` naming `stendar proposals decide <actionId>` or your messaging channel, as before.

These are the apps that run a local MCP server such as `stendar-mcp-stdio`:

| App                                    | Card it gets                                       | Source                                                                         |
| -------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------ |
| Claude Code                            | Form card, in an interactive terminal session only | [Claude Code MCP docs](https://code.claude.com/docs/en/mcp)                    |
| Claude Desktop                         | App card                                           | [MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)  |
| VS Code with GitHub Copilot            | Form card, because it declares both                | [VS Code MCP guide](https://code.visualstudio.com/api/extension-guides/ai/mcp) |
| Goose, Postman, MCPJam                 | App card                                           | [MCP Apps overview](https://modelcontextprotocol.io/extensions/apps/overview)  |
| Codex, the ChatGPT desktop app, Cursor | The card it declares, or none                      | None of these apps documents a card surface for local servers                  |

ChatGPT shows MCP Apps from servers it reaches over the web, as the [MCP Apps API](https://apps.extensions.modelcontextprotocol.io/api/) and [OpenAI MCP extensions](https://github.com/openai/mcp-extensions/blob/main/docs/spec.md) describe, and Stendar's server runs only on your computer. Stendar never relies on this table: an app gets a card only for what it declared. In an app that shows MCP Apps, every `stendar_plan_propose` result opens the card page, and a result with no waiting card shows that no approval card is shown.

The result then adds `card`, which takes one of these forms:

- `{"kind":"decided","outcome":"approved_once"}` or `"rejected"` means your answer decided the action. It carries the action's ID, version, and state after the decision, and `next` is `null`, so the agent follows the action with `stendar_query`.
- `{"kind":"not_decided","reason":...}` means nothing was decided. Stendar then reads the action again. If the proposal still waits and no emergency stop holds it, `next` names where you decide instead. Otherwise, or if Stendar cannot read the action, `next` is `null`. The reason is `emergency_stop` when a stop holds the action, whatever you answered. Otherwise it is `dismissed`, `not_sent` when the answer never reached the runtime, `stale` when the proposal changed after the card was shown, `above_cap`, `unknown` when card approvals turned off or ended after the card was shown, or another answer from the runtime.
- `{"kind":"outcome_unknown"}` means the answer was sent but its result was lost or unclear, so it may have been recorded. The agent then reads the action with `stendar_query` before it does anything else.

The answer is bound to the action, plan digest, terms digest, and assignment the card showed, and the audit chain records the app's reported name and version with it. See [Approve on a card in your agent's app](/guides/financial-controls/#approve-on-a-card-in-your-agents-app) for the cap and for what a card answer trusts.

On the app card, `stendar_plan_propose` returns at once with `next` naming the card and the decide command, and the card's terms and a sealed card token ride in the result's `_meta`, which the app does not add to the agent's context. `stendar_approval_card_answer` returns the same `card` outcomes. It decides nothing, and reads `{"kind":"not_decided","reason":"not_shown"}`, when the connection did not declare MCP Apps, the token is missing, more than ten minutes old, or from another server process, or the action ID or a digest differs from the card the token seals.

On a same-user install, every agent runs as your OS account. An agent that can run shell commands could read another agent's credential file and answer cards with that agent's looser setting, such as one with no agent cap or no end time. The shared card cap applies to every card, whichever credential answers it, so it is the limit that still holds. Set it to the most you would let any card approve, as [Cap what a card can approve](/guides/financial-controls/#cap-what-a-card-can-approve) shows.

<span id="ask-a-human-to-connect-coinbase"></span>

## Ask a human to connect an exchange account

`stendar_connection_request_create` needs the `connections:request` scope. Without it, the call returns `MISSING_SCOPE`. The agent sets `kind` to `new_connection` and specifies the `connectorId` and `rail`. On an ordinary installation, the `rail` is `live_rail`.

For example, when `connectorId` is `coinbase-advanced-trade`, the result links to the [Coinbase guide](/guides/coinbase/) in `setupGuideUrl`. The agent can use that guide to walk you through creating the key. If the connector has no published guide, the result contains `setupGuideUrl: null` and the guidance omits the link.

The agent never asks for, receives, or relays the key. You run `stendar connections fulfill <requestId>` and type the key at its protected prompt. The [connections guide](/guides/connections/) describes requests and fulfillment. The agent reads its request with `stendar_query` of `connections.enrollment-request.read` and lists its requests with `connections.enrollment-request.list`. Another principal's request reads as `unknown`.

A durable state such as `denied`, `cancelled`, `failed`, or `reconciliation_required` is a successful tool result, because local-runtime accepted and recorded the call. A repeat of the same proposal with the same `idempotencyKey` returns the recorded result, which is also successful, unless a Stendar upgrade changed that operation's contract in between.

Stendar never sends an order again on its own. An action that ends `failed` or `cancelled` before a fill moved no money: nothing was charged and its reserved capacity is free again, so a new plan for the same trade, once proposed, is a new order that counts once against your limits. Proposing the old plan again only returns the ended action. An action in `reconciliation_required` may have executed. Its exposure stays reserved until Stendar learns the outcome, and a new plan for the same trade, once proposed, is a second order that may execute too. Limits count both, so the two together stay within them, apart from any uncertainty allowance you set.

When local-runtime answers but records nothing for the call, the result is `isError: true` with outcome `refused`. `result` holds the runtime's complete answer, and `next` is `null` except after a stop that Stendar could not record. The answer's `kind`, with its `reason` when it has one, is the stable code. A blocked plan, a proposal of an expired plan that has no action, and an `idempotencyKey` reused with different arguments are refused, on every tool. So is a cancellation of an action that already ended. An emergency stop at a scope the agent may not stop returns `unknown` and is refused too.

On `stendar_emergency_stop`, a key reused for another scope is refused, even after a human lifted a stop at either scope. So is a repeat of a recorded stop at the same scope while no stop is in force there. It returns `needs_new_stop`, as [Lost answers](#lost-answers) explains. A stop that Stendar could not record returns `nothing_recorded`: that call stopped nothing, and a stop that was already in force still holds. Its `next` names the `stendar_query` arguments that list the stops in force.

A call that local-runtime rejects returns `isError: true` with its stable code, whether a retry helps, its field issues, and at most one next step.

### Lost answers

If the connection fails after the server sent a durable call, or local-runtime answers `REQUEST_TIMEOUT` because it did not finish the call in time, or answers `MALFORMED_RESPONSE`, `DISCLOSURE_FAILED`, `OUTPUT_INVALID`, or `OUTPUT_TOO_LARGE` after its handler ran, the call may have taken effect. The same holds when the answer does not fit the operation or is about something other than the call asked for, and when local-runtime rejects the call with a code that this version of the server does not know. The result is `isError: true` with outcome `lost`, code `response_lost`, `retryable: true`, the `requestId` the server sent, and the call's `idempotencyKey`. Its next step has kind `check` and names the `stendar_query` arguments that check the call. The server never retries a durable call by itself.

A daemon that offers no recovery, or that comes from another Stendar build, may not be able to look such a call up by its key. Then the result has `retryable: false` and no next step, and its `message` says that Stendar could not confirm it. Nothing shows that a repeat is safe. Check what the call would have changed before you make another one.

After a lost `stendar_emergency_stop`, Stendar does not know whether it recorded the stop, so it may be in force. The next step lists the stops with `authority.emergency.list`. If the stop is not listed, the agent sends it again. Approved work can start before that.

When local-runtime and the MCP server come from different Stendar builds, a lost answer has a `message` that names both versions of the operation. Use one Stendar build for both. A call that only reads and whose answer the server cannot read returns outcome `rejected` instead, with code `VERSIONS_DIFFER` and that message. A read whose answer does not fit for any other reason returns the code `ANSWER_UNREADABLE`.

A repeated `stendar_emergency_stop` with the original key and scope is safe. If Stendar has not recorded that stop, the repeat can record it. If it has, the repeat changes nothing. It returns `stopped` with `replayed: true` and the stop in force at that scope now, which can be a newer one. When the owner has resumed the scope and no newer stop is in force there, it returns `needs_new_stop`, and only a new key stops the scope again.

For a proposal, cancellation, or request whose lost result names a check, retry with the original arguments and `idempotencyKey`. The daemon checks the key in the same write that records the call. A retry returns the first record if the change took effect, even while the first call still runs. A new key can create a second control or connection request.

For `stendar_plan_propose`, `stendar_control_request_create`, `stendar_connection_request_create`, and `stendar_action_cancel`, the check is `stendar_query` with the call's operation ID as `kind` and `recover: {"idempotencyKey": ...}`. It asks local-runtime for the record that key made and invokes nothing. The check returns one of two answers:

- `record-recovered` names the record, its version, and a continuation that waits on it.
- `not-found-yet` means local-runtime has no record for the key yet. The call may still be running, so it does not show that the call never took effect. Its guidance gives the same advice about a repeat.

For `stendar_emergency_stop`, which local-runtime cannot look up by key, the check is `stendar_query` of `authority.emergency.list`. A `recover` check of the stop, or of any other operation that local-runtime cannot look up by key, is rejected with `INPUT_INVALID` and a field issue at `recover`.

A connection that fails before the server sent the call, such as a missing socket, a refused connection, or a reset while connecting, returns `runtime_unreachable` instead. A failed TLS handshake returns `runtime_trust_invalid`. Nothing happened, because local-runtime never received such a call.

`stendar_exchange_plan` takes no `idempotencyKey`. When its answer is lost in the same ways, or local-runtime answers `DISCLOSURE_FAILED`, `OUTPUT_INVALID`, or `OUTPUT_TOO_LARGE` after planning, or a rejection code that this version of the server does not know, the result is `isError: true` with outcome `lost`, code `response_lost`, `retryable: false`, the `requestId`, and no next step, because a plan may have been stored. That plan stays inert and moves no money. Another call stores another plan, so the agent proposes only a `planId` it received.

## Start the server with a credential name

`stendar install` installs `stendar-mcp-stdio` with the CLI and daemon from the release tarball, and links it into `~/.local/bin`. `@stendar/mcp` is not published to npm. The stdio server communicates over stdin and stdout. It holds no durable state and listens on no port. For an agent on another computer, see [how to connect through your own tunnel](#reach-stendar-from-an-agent-that-runs-elsewhere).

Your client runs this command.

```sh
stendar-mcp-stdio --credential <name>
```

`--credential=<name>` works the same way. `<name>` is 1 to 64 lowercase letters, digits, and hyphens. The client configuration names the credential and never holds its secret.

The server starts without a running daemon, a trust record, or a credential. The first tool call reports what is missing. The server exits with status `0` when stdin closes and on `SIGINT`, `SIGTERM` or `SIGHUP`. If shutting down after a signal takes longer than five seconds, it exits then with `130`, `143` or `129`.

The server serves MCP revision 2026-07-28 and the 2025-11-25, 2025-06-18, and 2025-03-26 revisions. Every tool behaves the same on each revision.

## Keep the credential in an owner-only file

On every tool call the server reads `<config directory>/agent-credentials/<name>.credential`. The config directory comes from the installation layout and follows `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` when you set it. The server checks these conditions on every call:

- The `agent-credentials` directory belongs to you and grants no group or other access.
- The file is a regular file, not a symbolic link.
- The file belongs to you and grants no group or other access.
- The file holds exactly one agent credential secret, with an optional trailing newline.

A replaced file takes effect on the next call, so you rotate the credential by replacing the file. The server reads no secret from an environment variable, an argument, or stdin. No tool result or diagnostic contains the secret, the file contents, or the credential name.

`stendar mcp setup <client>` writes this file for you. The command needs your login passphrase. It issues a credential named after the [client](#choose-an-agent-client), or after `--name`, with a 90-day lifetime. `--scope` narrows the scopes and `--expires-in` shortens the lifetime. `--scope` also accepts `messaging:read`, which lets the agent run the read-only relay and messaging status commands with `--credential <name>`, as [Let the agent read status](/guides/agent-computer/#let-the-agent-read-status) describes. Setup grants `messaging:read` without `--scope` only on [the agent's own computer profile](/getting-started/installation/#the-agents-own-computer).

It writes the file through a temporary file and a rename, then revokes every unrevoked credential that the daemon lists with the same name for the same OS account, expired ones included, so running it again rotates the credential. The daemon's list decides which credentials setup replaces. The file is only a hint, so a deleted or rewritten file leaves no old credential behind. Setup asks the daemon for the credentials under that name and account, so the credentials of your other agents never crowd that answer out. The daemon answers with the unrevoked ones alone and says whether a revoked one is left under that name, so the credentials that earlier runs revoked never crowd it out, however many times you run setup for one name. Setup revokes the credential the old file names only when the daemon lists it under that name and account. When the daemon lists it for another name or account, does not list it, or does not answer about it, setup neither revokes it nor carries its card setting over, exits `3`, and names it to check with `stendar credential list`.

When one of the credentials it replaces cannot be revoked, setup exits `3` and names it, and when it cannot tell whether one was revoked, it exits `6`. When setup cannot read the credentials under the name from the daemon, it revokes nothing, exits `3`, says that it may have left credentials under the name unrevoked, and names `stendar credential list`. It checks the credential directory and takes a lock file beside the credential file before it issues anything. Only one setup for a name runs at a time: a second one exits 2 and issues nothing, and if the lock file is unreadable or cannot be taken, setup exits 3 and names it.

If the file is in place but its directory cannot be synced to disk, the command keeps the new credential, revokes the old one, exits 3, and names the new credential. If the system restarts before the disk catches up, revoke that credential, then run the setup command it prints, which keeps your `--name`, `--scope`, `--expires-in`, and `--print-only`. The expiry reminder and the message about a missing route print that same command. It carries no environment variable, so set `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` again if you used it. If setup cannot read a credential from the old file, it still revokes the credentials that the daemon lists under the name, and stderr names each one it revoked. For a credential the old file held that the daemon does not list under the name, stderr tells you to find it with `stendar credential list`.

If the daemon answers `500 MALFORMED_RESPONSE` or `503 REQUEST_TIMEOUT` after it may have started issuing the credential, setup writes no file, prints `outcome-unknown` and exits `6`. When the lost answer came after setup created its request, stderr names the request. Check it with `stendar requests show <request-id>`. While it is still pending, reject it with `stendar requests decide <request-id> --reject`. Within that case:

- When the lost answer belonged to the accept, the request may have been accepted, and then it issued an agent credential whose secret setup never wrote. The accept can still complete for up to 2 minutes, while the request's decision challenge lives, so do not run setup again before you have checked. `stendar requests receipt <request-id>` prints the exact ID of that credential. Revoke it with `stendar credential revoke <credential-id>`, then run setup again. While the receipt says `pending`, revoke nothing.
- When the lost answer came before setup sent its accept, stderr says that no credential was issued.

When a later step fails after setup created its request, and no answer was lost, for example when the daemon refuses the accept, setup writes no file and exits non-zero. Stderr names the request, how to reject it while it is pending, and `stendar requests receipt <request-id>` to find a credential it issued if it was accepted. Do not run setup again before you have checked.

When setup cannot tell whether it revoked the credential the file held before, it exits `6`. If `stendar credential list` still lists that credential, revoke it with `stendar credential revoke <credential-id>`. When the new file could not be written and the revoke of the new credential has an unknown outcome, setup still exits `3` for the unwritable file, and stderr names the same check for the new credential.

### On a system service

On a [system service](/getting-started/installation/) install, run `sudo stendar mcp setup <client> --for-user <account>`, naming the OS account the agent runs as. Setup needs `--for-user` there, and refuses it on any other install. It adds the account to `stendar-clients`, binds the credential to the account, and writes the file as that account to `~/.config/stendar/agent-credentials/<name>.credential` in the account's home.

It refuses root and the `stendar` account, and refuses an account in `sudo`, `wheel`, `adm`, `docker` or `lxd` unless you add `--accept-privileged-account`, which prints the risk. Setup leaves the client's configuration unchanged in the other account. It prints the entry for you to add to the agent's client. The entry starts `/usr/local/bin/stendar-mcp-stdio`. The server reads the credential from its own account's home and connects to `/run/stendar/runtime.sock`. The daemon refuses the credential when another account presents it, and a refused credential returns `AUTHENTICATION_REJECTED`.

The account can change the file, so setup revokes the credential the file names only when the daemon lists it with the same name for that account. Otherwise it leaves that credential, exits `3`, and names it to check with `stendar credential list`. The credentials that the daemon lists with the same name for that account are revoked either way. Never start the server with `sudo -u stendar`. [Run Stendar on a headless Linux server](/guides/headless-server/) walks through the whole setup.

Setup there asks whether a person watches the client and answers Stendar's approval cards in it. Enter answers unattended, and so does a run with no terminal. `--watched` or `--unattended` answers without the question. Other installs do not ask:

- On [the agent's own computer profile](/getting-started/installation/#the-agents-own-computer), setup sets up every client as unattended, and refuses `--watched` and `--scope actions:approve-on-card`.
- On any other install, setup treats the client as watched, and `--unattended` still leaves out the card scope.

A new watched client gets `actions:approve-on-card` by default. Setup prints a warning and enables card approvals without an agent cap or a separate end time. On replacement, [existing settings can carry over](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent). A card answer from the client then counts as your approval. The result gives the setting as `cardApprovals`. [Turn card approvals on or off for one agent](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent) shows how to add a cap or an end time, or turn them off. An unattended credential lacks card permission. If a proposal needs your decision, review it with `stendar proposals` or decide it in another place you configured, such as Telegram. Setup refuses `--unattended` with `--scope actions:approve-on-card`. The result gives the answer as `attendance`, `watched` or `unattended`.

Setup uses the watched default only when the daemon lists no credential with that name for that OS account, revoked ones included. When it replaces credentials, it reads the card setting of each one from the daemon before it revokes them, so the credential file does not decide the setting. An expired credential that was never revoked counts too, so renewing an expired credential keeps its setting. The new credential gets the strictest setting among them:

- If any was off, card approvals stay off.
- Otherwise they turn on with the lowest agent cap and the earliest end time.
- If that end time has passed, card approvals stay off, setup says that the setting ended, and it still exits `0`.
- If Stendar cannot read a replaced credential's setting from the daemon, card approvals stay off and setup exits `3`.
- If one of those settings changes while setup runs, the daemon refuses the carry. Card approvals stay off, setup exits `3`, and it asks you to run the command again.

Card approvals also stay off when every credential that the daemon lists under the name is revoked, so an agent that revokes its own credential does not get the watched default back. When setup cannot read the credentials under the name from the daemon, card approvals stay off and setup exits `3`. Setup prints the setting and the reason either way. When card approvals stay off, it also prints the `stendar credential card-approvals <credentialId> --on` command that turns them on.

Setup sets card approvals after it writes the credential file. When that step fails, setup keeps the new credential and exits `3`. Stderr says why card approvals did not turn on, prints the stored setting, and names the `stendar credential card-approvals <credentialId> --on` command for the setting it tried. That command repeats `--cap` and, for a setting it carried over, gives `--for` the time left until the carried end time, which stderr also names. When the answer to that step is lost, setup cannot tell whether card approvals turned on. It exits `6`, names `stendar credential list`, which shows the setting, and prints the command that turns them on if they are off.

When the client runs on another computer, `--ssh <agent-user>@<host>` prints entries for that computer instead. `<agent-user>` must be the `--for-user` account. Each entry starts `ssh -T <agent-user>@<host> /usr/local/bin/stendar-mcp-stdio --credential <name>`, so the server runs on this host as the agent's account. Setup also prints a line for `~/.ssh/authorized_keys` in the agent account's home, `restrict,command="/usr/local/bin/stendar-mcp-stdio --credential <name>" <public key>`. Put the public key of the client computer's SSH key in place of `<public key>`. `restrict` turns off forwarding and the terminal, and `command` runs the server whatever command the client sends, as sshd(8) describes under AUTHORIZED_KEYS FILE FORMAT. Stendar leaves client configuration and SSH files unchanged. In the result these entries have the form `ssh`, and `authorizedKeys` holds the `file` and the `line`.

To approve proposals away from a system installation's terminal, set up another place to decide: a watched client, Telegram, or a paired phone. Without one, setup warns once and `stendar doctor` shows `no_off_host_approval_route`. At the terminal you can decide a proposal assigned to you before it expires. These count as a place to decide away from the terminal:

- A watched client, which here means an unrevoked, unexpired credential that holds `actions:approve-on-card` while its card approvals are on and have not ended.
- A messaging channel that is active in `approve-and-reject` mode, while no conflict pauses it.
- A paired phone, once it holds a passkey, and only while the relay is on.

The result of `mcp setup` gives the result as `offHostRoute`:

- `present` when at least one of those places exists.
- `none` when none exists.
- `unknown` when setup could not read your credentials, your channels, or the relay status that a paired phone needs. Setup also says so on stderr.
- `not-checked` on an install other than a system service.

## Fix an adapter blocker

When local-runtime never received the call, or a read changed nothing and lost its connection, the server returns one of five blockers with `isError: true`, `retryable: false`, and one next step.

| Code                        | Cause                                                                                                                                                                                            | Next step                                                                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| `credential_not_configured` | No `--credential`, or a name that breaks the naming rule                                                                                                                                         | `stendar mcp setup <client>`                                                           |
| `credential_file_invalid`   | The file or directory is `missing`, is `not_owner_only`, or is `malformed`                                                                                                                       | `stendar mcp setup <client>`                                                           |
| `runtime_unreachable`       | The daemon stopped and its socket file is missing (`ENOENT`), the connection fails before the server sent anything or breaks after a read was sent, or the daemon never published a trust record | Depends on the run state                                                               |
| `runtime_trust_invalid`     | The trust record is malformed, unreadable, or pins another identity, the TLS handshake fails, or a layout override is not absolute                                                               | `stendar doctor`                                                                       |
| `runtime_locked`            | The daemon is running but waits locked for its unlock passphrase, so it runs nothing and the server sends nothing                                                                                | `sudo stendar daemon unlock` for the system service, otherwise `stendar daemon unlock` |

When the connection fails, `runtime_unreachable` also gives the daemon's run state, so your agent can tell you whether starting the daemon will help:

| Run state                                                                       | Next step                                                                 |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `never_started`                                                                 | Run `stendar setup` before enrollment, or `stendar daemon start` after it |
| `not_started_since_restart`, `stopped`                                          | `stendar daemon start`                                                    |
| `locked`                                                                        | `stendar daemon unlock`                                                   |
| `exited_unexpectedly`, `failed_to_start`, `not_responding`, `record_unreadable` | `stendar doctor`                                                          |

Under WSL, the next step is always `stendar doctor`, which also checks the WSL keep-alive setting. When the daemon never published a trust record, the blocker gives no run state and names `stendar doctor`. The blocker never says why a start failed. Run `stendar doctor` yourself to see that reason.

Each of these steps tells you to run it yourself in a terminal and never to give the login passphrase, the unlock passphrase, or a key to an agent.

An expired or revoked credential returns `AUTHENTICATION_REJECTED` with `stendar mcp setup <client>` as its next step.

If the stdio server cannot load the code that runs its tools, every call returns `isError: true` and plain text, with no code. The message says the call sent nothing to Stendar and asks you to restart your client. For `stendar_emergency_stop` it also names `stendar emergency stop --scope global`, who can run it, and what that stop does not reach. The server writes the cause to stderr.

## Reach Stendar from an agent that runs elsewhere

An agent that runs on a hosted platform connects to `stendar-mcp-http`, which `stendar install` also links. It serves the same tools over MCP Streamable HTTP and listens on `127.0.0.1:7341` by default. You provide the tunnel that determines who on the network can reach the port. The [remote agents guide](/guides/remote-agents/) covers Cloudflare Tunnel and Tailscale Serve, what a stolen token can do, and how to turn off the endpoint.

By default, a Streamable HTTP tool call can have up to 16,384 object members and array items combined across its arguments, including nested values. A call over the limit returns a tool error before Stendar runs the tool. A higher limit lets one request use more memory and can make the server stop responding. To change the limit, add `--max-tool-input-elements <count>` to `stendar-mcp-http`. Use a positive decimal integer up to `9007199254740991`. Above the default, the server warns on stderr at startup.

Give each remote agent its own name. These commands have different effects.

- `stendar mcp remote add <name>` sets up a credential and token.
- `stendar mcp remote list` lists remote agents.
- `stendar mcp remote rotate <name>` replaces the token.
- `stendar mcp remote revoke <name>` removes the token and revokes the credential.

`stendar mcp remote add <name>` issues an agent credential the same way as `stendar mcp setup`, so the audit names that agent. It writes the credential to `agent-credentials/<name>.credential`. It also writes a remote token's SHA-256 digest, creation time and expiry to `agent-credentials/<name>.remote-token`. Both files are owner-only.

It shows the token once, on stderr when stderr is a terminal or on the descriptor that `--output-fd <fd>` names. Without either, it exits `2` with `SECRET_OUTPUT_UNAVAILABLE` and issues nothing. An `--output-fd` that is not open for writing also exits `2` and issues nothing. If the credential is written but the token cannot be, `add` exits `3` and removes any older token for that name, so no token works until you run `stendar mcp remote rotate <name>`. The app that connects sends the token as `Authorization: Bearer <token>`.

The command prints the server command to run, `stendar-mcp-http --credential <name>`. These options shape what `add` sets up:

- `--allowed-host <host>`, `--cloudflare-access <team>/<aud>` and `--tailscale-login <login>` add those flags to the printed command, after the same checks the server makes.
- `--port <port>` makes the server listen on `127.0.0.1:<port>`, from 1024 to 65535, instead of `7341`, so each remote agent's server can have a port of its own.
- `--service` writes a service file that starts that command and keeps it running: a systemd user unit at `~/.config/systemd/user/stendar-mcp-http-<name>.service` on Linux. Run the printed `systemctl` commands to start or stop the service. When another service file in that directory already starts `stendar-mcp-http` on the same port, counting an `ExecStart=` that a `systemctl edit` drop-in sets, `add` exits `2` with `MCP_REMOTE_PORT_IN_USE`, names that file, and issues nothing, since two servers cannot listen on one port. Name another port with `--port`. When a word the file would hold, such as the launcher path, the home directory or a `STENDAR_LOCAL_RUNTIME_*` directory, holds a control character, `add` exits `2` with `MCP_REMOTE_SERVICE_UNWRITABLE` and issues nothing.

The credential gets the scopes `stendar mcp setup` gives, including `actions:approve-on-card`. On [the agent's own computer](/guides/agent-computer/), it leaves that scope out. `--scope` picks scopes from that default set. Card approvals start off, because Stendar cannot tell whether the remote app shows the approval card or who answers it. `add` prints a line that says so and names the command that turns them on. To turn them on in the same step, add `--allow-card-approvals`. `add` then prints a warning that says what a card from the agent could approve before it turns them on. `--card-cap <amount>` adds the agent's own cap per card, and `--card-for <duration>` an end time, as [Turn card approvals on or off for one agent](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent) describes. The result gives the setting as `cardApprovals`. The credential lasts 90 days. `--expires-in` sets the token's lifetime, 30 days by default and never past the credential's expiry. `stendar mcp remote rotate <name>` takes the same option.

When `add` replaces credentials and you give no card flag, the new credential gets the strictest setting among the credentials it replaces, which it reads from the daemon, as [Turn card approvals on or off for one agent](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent) describes. Like setup, `add` revokes every unrevoked credential that the daemon lists with the same name for the same OS account, and treats the old file as a hint. When `add` cannot read the credentials under the name from the daemon, card approvals stay off even with `--allow-card-approvals`, and `add` exits `3`. Stderr then names the turn-on command, with `--cap` and `--for` for the `--card-cap` and `--card-for` you gave. When the card step fails after `add` writes the credential and the token, `add` keeps both and exits `3`. Stderr says why card approvals did not turn on, prints the stored setting, and names the `stendar credential card-approvals <credentialId> --on` command for the setting it tried, with its `--cap` and `--for`. When the answer to the card step is lost, `add` exits `6`, names `stendar credential list`, which shows the setting, and prints the command that turns them on if they are off.

`stendar mcp remote rotate <name>` writes a new token, and the old one stops working on the next request. The new token never outlives the credential. When it would expire with the credential, `add` and `rotate` say so and name `stendar mcp remote add <name>` instead of `rotate`, since only a new credential lasts longer. When the credential is revoked, expired or missing, the command exits `2` with `MCP_REMOTE_CREDENTIAL_INACTIVE` and keeps the old token.

`stendar mcp remote revoke <name>` deletes the token file first, so the server refuses the token at once. It then revokes the credential and deletes its file. `stendar mcp remote list` prints each remote agent's token expiry and its credential's state, scopes, and `cardApprovals` setting, never a token. `stendar doctor` shows each remote token with its credential and its expiry, and asks you to rotate a token that expires within 7 days. Its `agent_card_approvals` part shows each agent's card setting.

On a system install, `stendar-mcp-http` runs as the agent's own OS account and reads the credential and the token from that account's home, as `stendar-mcp-stdio` does. Run each `stendar mcp remote` command with `sudo` and `--for-user <account>`. `add` checks the account as `stendar mcp setup --for-user` does: it refuses root and the `stendar` account, refuses an account in `sudo`, `wheel`, `adm`, `docker` or `lxd` unless you add `--accept-privileged-account`, and adds the account to `stendar-clients`. The credential is bound to that account. The account itself writes both files, `~/.config/stendar/agent-credentials/<name>.credential` and `<name>.remote-token`, so they are owned by it and readable by it alone.

With `--service`, `add` writes `/etc/systemd/system/stendar-mcp-http-<name>_<account>.service`, named after the account too because each account names its remotes in its own home, which runs the server as that account, never as `stendar`. The agent's account can change the files in its home, so `revoke` revokes the credential a file names only when the daemon lists it as bound to that account, and `add` revokes it only when the daemon lists it with the same name for that account. Otherwise the command leaves that credential, exits `3`, and names it to check with `stendar credential list`. Without `--for-user`, every `stendar mcp remote` command on a system install exits `2` and changes nothing.

The server reads the token file on every request. It refuses a missing, wrong or expired token with `401`, and after 10 refused tokens in a minute it answers every request with `429` for a minute. It refuses a `Host` other than the loopback address and its port, or a name given with `--allowed-host`, such as your tunnel's hostname. It also refuses a body over 1 MiB with `413` and more than 16 requests at once with `503`.
