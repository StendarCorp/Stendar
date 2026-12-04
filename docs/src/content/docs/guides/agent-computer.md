---
title: Stendar on an agent's own computer
description: Run Stendar on a computer that an AI agent controls, such as Grok Bot's cloud computer, know what that protects, and get Stendar back after an update or a reset.
sidebar:
  order: 5
---

Some agents work on a computer of their own, such as Grok Bot's cloud computer. You can install Stendar there with the agent's own computer profile. The agent then shares Stendar's OS account and may have sudo, so Stendar cannot keep its files away from that agent. This guide uses Grok Bot as the example. It says what the profile protects, how to approve and unlock, and what the computer's pauses, updates and resets do to Stendar. [An AI agent's own computer](/getting-started/installation/#an-ai-agents-own-computer) in Installation lists everything the profile changes.

If you would rather keep the exchange key off the agent's computer, run Stendar on a computer you control and let the agent reach it, as [Remote agents](/guides/remote-agents/#worked-example-grok-bot) explains.

## What the profile protects

`stendar setup --profile agent-computer` shows these four statements, and `stendar doctor` repeats them in short form:

- An over-eager agent, one that makes mistakes or follows a steered prompt, is still held to your standing authorization limits. Proposals above them wait for your approval, and the audit log records what happened.
- A hostile agent, one that follows injected instructions and knows Stendar, is not stopped. It shares this OS account and may have sudo. It can read and rewrite `product.sqlite`, including your standing authorizations, the audit log and this profile setting, read every agent credential, run any `stendar` command, and replace the launcher to catch a passphrase.
- The provider that runs this computer can read everything on it.
- The only hard limit is at the venue. A trade-only Coinbase key that cannot transfer, on a portfolio that holds only what you accept losing, caps the loss. Nothing on this computer can raise that cap.

On Grok Bot's computer, the agent runs as the OS account `box` with passwordless sudo, as Grok Bot reported from its own computer.

## Start with the exchange key

Connect a Coinbase key that can view and trade but not transfer, restricted to a portfolio of its own that holds only what you accept losing. [Start with a portfolio for Stendar](/guides/coinbase/#start-with-a-portfolio-for-stendar) gives the steps. Create the key on a computer you control.

Never sign in to Coinbase in the agent computer's browser. The agent can use that browser, and a signed-in session lets it create a key of its own with any permission. `stendar connections add coinbase` repeats this advice on this profile.

## Check the tarball yourself

Run `gh attestation verify` on a computer you control, as [Check the tarball](/getting-started/#1-check-the-tarball) explains, and note the SHA-256 that `sha256sum` prints for the tarball there. Then move the tarball to the agent's computer, take control of it, and run `sha256sum` on the copy yourself. The two digests must match.

A matching digest shows that the file arrived unchanged. It does not prove that the agent's computer runs what you checked, because an agent with sudo can replace `sha256sum` or the release after you look.

## Install and set up

Unpack the release in your home directory and keep the unpacked directory there:

```sh
cd ~
tar -xzf stendar-<version>-linux-x64.tar.gz
./stendar-<version>/bin/stendar install
stendar setup --profile agent-computer
```

Grok Bot reported that an update brings back `/workspace` without folders named `node_modules`, `dist` or `build`, among others, and the release keeps its code in `node_modules` folders. Your home directory comes back with them, so an unpacked release kept there stays whole, and you can run `stendar install` from it again later.

Setup records the state directory `~/stendar/state`, because Grok Bot's updates drop `~/.local/state`. It offers no stored unlock, so you type the unlock passphrase at each start.

## Connect the agent

Grok Bot's MCP client names itself Cursor when it connects, so set it up as Cursor during Take control:

```sh
stendar mcp setup cursor --name grok-bot
```

It asks for the login passphrase, writes the credential `grok-bot`, and prints an `mcpServers` entry that starts `~/.local/bin/stendar-mcp-stdio --credential grok-bot` by its absolute path. Add that entry to Grok Bot's MCP servers. Ignore the `~/.cursor/mcp.json` path and the install link that setup also prints.

On November 27, 2026, a script on Grok Bot's computer started the installed `stendar-mcp-stdio` and asked it for its tools. It listed the eight tools in [Use the eight tools](/guides/mcp/#use-the-eight-tools) and `stendar_approval_card_answer`, the tool that only an approval card app calls. Nobody has yet added Stendar as a connector in Grok Bot or called a tool through it.

On this profile Stendar asks for no approval card, because the credential lacks `actions:approve-on-card`, as [An AI agent's own computer](/getting-started/installation/#an-ai-agents-own-computer) lists. Grok Bot's client could not show one anyway. On November 23, a test server on its computer found that the client declares form elicitation and MCP Apps, declined the server's form at once, and returned an MCP App page as plain text.

## Let the agent read status

On this profile, `stendar mcp setup` also gives the credential the `messaging:read` scope. With it, the agent can run these four commands without the login passphrase:

```sh
stendar relay status --credential grok-bot
stendar relay check-page --credential grok-bot
stendar relay devices list --credential grok-bot
stendar messaging status --credential grok-bot
```

Each command reads as the agent credential that `stendar mcp setup` wrote under that name and prints what the same command prints for you. It shows your relay, your paired phones and your messaging channels, and it changes nothing. None of them prints the bot token, the relay secret or a phone's keys. Every command that changes the relay, a phone or a channel refuses `--credential` as an unknown option, and the daemon refuses those changes to every agent. `--credential` with `--secret-fd` or `--automation` is refused too.

A credential without `messaging:read` gets `The agent credential grok-bot lacks the scope messaging:read. Run stendar mcp setup to write it again.` and exit `2`. Run `stendar mcp setup cursor --name grok-bot` again, as in [Connect the agent](#connect-the-agent).

## Unlock and approve through Take control

Type the unlock passphrase and the login passphrase only while you control the computer, such as during Grok Bot's Take control. Ask the agent for a sensitive handoff first. Grok Bot reported that it receives no keystrokes during Take control, but that it can take a screenshot when it chooses. Nothing technical stops that screenshot. The agent's own rules do.

`stendar daemon start` asks for the unlock passphrase. `stendar proposals decide --approve` and `stendar proposals review` ask for the login passphrase, after a warning that an agent sharing the account could have replaced the launcher. Without `--automation`, each one refuses a piped passphrase.

A proposal outside your standing authorizations waits for your approval. Without one it expires.

## Approve in Telegram

Telegram lets you decide proposals when you are not at the computer. [Telegram decisions](/guides/telegram-decisions/) walks through creating the bot and connecting it. Read [the weakness](/guides/telegram-decisions/#the-weakness) before you turn decisions on. The daemon holds the bot token on the agent's computer, so the provider and a hostile agent can reach it there too.

## Pauses, updates and resets

These facts come from Grok Bot, which checked its own computer and read its own documentation on November 23 and November 27, 2026. Where it has not checked something yet, this section says so.

### Pauses

Grok Bot's computer pauses and resumes as a whole virtual machine. A background process that Grok Bot started kept running across those pauses with the same process ID. Nobody has checked a Stendar daemon across a pause yet, so run `stendar daemon status` when you come back. On other computers, a daemon that sleeps pauses and resumes as [Sleep pauses the daemon](/getting-started/installation/#sleep-pauses-the-daemon) describes.

### Before an update or a reset

The daemon's database keeps recent changes in a second file beside `product.sqlite`. A copy taken while the daemon runs can pair the two files from different moments and lose committed changes. Before you update or reset the computer:

1. Settle or cancel any open Coinbase orders, and wait for any action you started to finish.
2. [Export the audit log](#export-the-audit-log) and copy it off the computer. The export needs the daemon running.
3. Stop the daemon:

   ```sh
   stendar daemon stop
   ```

4. Wait at least 5 minutes, so that the saved copy is refreshed after the stop.

### Update

Update Bot's Computer moves the agent to a fresh computer. It copies back the home directory from a saved copy that is refreshed about every 2 minutes, without `.cache`, `.npm`, `.local/state` and `.local/share/pnpm`. Software installed outside the home directory, such as with apt, does not come back. The daemon does not survive the move.

After the update, check the install and start the daemon during Take control:

```sh
stendar doctor
stendar daemon start
```

The restored `product.sqlite` is the saved copy, so it can lack the newest records, and Stendar does not detect a rolled-back database. Compare the open orders and fills at Coinbase with `stendar books orders` and `stendar books fills` before you let the agent trade again. A rolled-back database can forget an order, and the standing authorization use that came with it. Nobody has checked a Stendar install across an update yet.

### Recover

Grok Bot found no separate Recover action. Its documentation names Update as the way to recover the computer.

### Reset

Reset Bot's Computer restores the computer from its last saved snapshot, and Grok Bot's documentation says it can lose recent work. Which paths it keeps has not been checked yet. Treat a reset as one that can erase Stendar's data, and follow [Before an update or a reset](#before-an-update-or-a-reset) first. When the state is gone after a reset, run `stendar install --set-aside-old-data` as [Move to a new alpha build](/getting-started/installation/#move-to-a-new-alpha-build) does. With no database in the state, it moves the config directory aside, whichever build set it up. Then set Stendar up again with `stendar setup --profile agent-computer`, because the profile record moved with the config.

## Repair the install

When the state and config directories are still there but the program files or the launchers are gone, run `stendar install` again from the unpacked release in your home directory:

```sh
~/stendar-<version>/bin/stendar install
stendar daemon start
```

`stendar install` reports `repaired`. It copies the release back, links the launchers again, keeps every file in the state and config directories, and asks no question. It prints both directories and says to run `stendar daemon start`, or to restart the daemon when it is still running.

When setup starts on a state directory that holds no database yet, it records its build in `setup-release.json` in the config directory. `stendar install` refuses to repair with any other build, because the alpha's stored formats can change between builds. It also refuses when that record is missing or unreadable, or names another state directory, since it cannot tell which build the state belongs to. When the state directory holds no database but the record names another build or cannot be read, `stendar install` refuses too. To change builds, follow [Move to a new alpha build](/getting-started/installation/#move-to-a-new-alpha-build). `stendar install --set-aside-old-data` moves `~/stendar/state` and the config directory aside together, and then says to run `stendar setup --profile agent-computer`.

## Export the audit log

The audit log on the agent's computer is only as safe as that computer. Export it and keep a copy on a computer you control:

```sh
stendar audit export
```

The export lands in `~/stendar/state/audit-exports`, as a JSONL file and a signed evidence manifest. Copy both off the agent's computer. The copy records the log as it was when you exported it. A hostile agent could have changed the log, the export or the signing key before then, so the copy proves only that nothing changed after it left.
