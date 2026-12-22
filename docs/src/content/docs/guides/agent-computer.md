---
title: Run Stendar on an agent's own computer
description: Install Stendar on a hosted computer that an agent controls, with Grok Bot as the worked example, know what the agent-computer profile protects, and get Stendar back after an update or a reset.
sidebar:
  order: 5
---

This guide is experimental. Use it to install Stendar on a hosted computer that an agent controls, such as Grok Bot's cloud computer. Some of its steps have not been tested on every such computer, and [What has not been tested](#what-has-not-been-tested) lists them.

Before you start, you need:

- A computer you control, to create the Coinbase key and check the release tarball.
- A way to type at the agent computer's terminal yourself, such as Grok Bot's Take control.
- A [dedicated Coinbase portfolio and API key](/guides/coinbase/#start-with-a-portfolio-for-stendar).

On such a computer, the agent shares Stendar's operating system account and can read or change its files. The computer's provider has access too. To keep the Coinbase key on a computer you control and still connect a hosted agent, follow [Remote agents](/guides/remote-agents/#worked-example-grok-bot) instead.

## What the profile changes

Setup's agent-computer profile sets defaults for a computer that an agent controls. The profile works on Linux only. On this profile:

- Setup records the profile in `install-profile.json` in the config directory. On a fresh install it keeps the state in `~/stendar/state`, because some agent computers drop `~/.local/state` when they update.
- `stendar mcp setup` sets up every client as unattended, so the credentials it issues hold no `actions:approve-on-card`. It refuses `--watched` and that scope.
- `stendar mcp setup` also grants `messaging:read`, so the agent can read relay and messaging status, as [Let the agent read status](#let-the-agent-read-status) describes.
- `stendar proposals decide --approve` and `stendar proposals review` warn you before they read the login passphrase.
- `stendar connections add coinbase` advises you not to sign in to Coinbase in the computer's browser.
- Setup offers no stored unlock, so you type the unlock passphrase each time the daemon unlocks. `stendar daemon start --locked` starts the daemon without the passphrase, and the daemon stays locked until you run `stendar daemon unlock`.
- `stendar doctor` reports the profile first.

[The agent's own computer](/getting-started/installation/#the-agents-own-computer) lists every default the profile changes and how to switch profiles.

## What the profile protects

Setup and `stendar doctor` describe the risks of sharing the agent's computer. The protections depend on your policy and on who controls the machine.

- With the default policy, an eligible proposal waits for you unless a standing authorization covers it. If you change policy to allow an order directly, that order can run within your live trading limits. Stendar records the decision.
- A hostile agent, one that follows injected instructions and knows Stendar, is not stopped. It shares this OS account and may have sudo. It can read and rewrite `product.sqlite`, including your standing authorizations, the audit log and this profile setting, read every agent credential, run any `stendar` command, and replace the launcher to catch a passphrase.
- The provider that runs this computer can read everything on it.
- Coinbase enforces the key's permissions and portfolio restriction. Use a key with view and trade permissions on a dedicated portfolio, with transfer permission off.

## Start with the Coinbase key

On a computer you control, [create a dedicated Coinbase portfolio and API key](/guides/coinbase/#start-with-a-portfolio-for-stendar). Give the key view and trade permissions, with transfer permission off. Fund the portfolio with only what you are willing to lose. Keep the key for the connection step after setup.

Never sign in to Coinbase in the agent computer's browser. The agent can use that browser, and a signed-in session lets it create a key of its own with any permission. `stendar connections add coinbase` repeats this advice on this profile.

## Check the tarball yourself

1. On a computer you control, run `gh attestation verify` as [Check the tarball](/getting-started/#1-check-the-tarball) explains.
2. On the same computer, note the SHA-256 that `sha256sum` prints for the tarball.
3. Move the tarball to the agent's computer and take control of it.
4. Run `sha256sum` on the copy yourself. The two digests must match.

A matching digest shows that the file arrived unchanged. It does not prove that the agent's computer runs what you checked, because an agent with sudo can replace `sha256sum` or the release after you look.

## Install and set up

Put the checked tarball in your home directory on the agent's computer. Unpack it there, with `version` set to the version in its filename. Keep the unpacked directory in your home directory, because [Repair the install](#repair-the-install) runs it again.

```sh
cd ~
version=0.1.0-beta.566
tar -xzf "stendar-${version}-linux-x64.tar.gz"
"./stendar-${version}/bin/stendar" install
```

[Add `~/.local/bin` to PATH](/getting-started/#3-add-localbin-to-path) if the installer asks you to. While you control the computer, run setup and follow the prompts for the unlock and login passphrases.

```sh
stendar setup --profile agent-computer
```

Setup starts the daemon. Run `stendar daemon status` and check that its `runState` line says `running`. Then [connect the Coinbase key](/guides/coinbase/) from the terminal while you control the computer.

## Connect the agent

While you control the computer, run `stendar mcp setup CLIENT` for the agent's MCP client. It adds the `stendar` entry to Claude Code, Codex, or Cursor. For an app that setup cannot change, add `--print-only` and add the entry it prints to the app. The [Grok Bot example](#connect-grok-bot) shows the steps for one hosted agent.

On this profile, Stendar asks for no approval card, because the credential lacks `actions:approve-on-card`. When your policy requires approval and no standing authorization covers a proposal, it waits for your decision until it expires.

## Let the agent read status

On this profile, `stendar mcp setup` also gives the credential the `messaging:read` scope. With it, the agent can run these four commands without the login passphrase, naming the credential that setup wrote:

Syntax:

```sh
stendar relay status --credential NAME
stendar relay check-page --credential NAME
stendar relay devices list --credential NAME
stendar messaging status --credential NAME
```

Each command reads as that agent credential and prints what the same command prints for you. An agent that parses the result adds `--json`, so it gets one JSON line even when its tool runs the command in a terminal. It shows your relay, your paired phones and your messaging channels, and it changes nothing. None of them prints the bot token, the relay secret or a phone's keys. Every command that changes the relay, a phone or a channel refuses `--credential` as an unknown option, and the daemon refuses those changes to every agent. `--credential` with `--secret-fd` is refused too.

A credential without `messaging:read` gets `The agent credential <name> lacks the scope messaging:read. Run stendar mcp setup to write it again.` and exit `2`. Run `stendar mcp setup CLIENT --name NAME` again with the other flags you first gave it, such as `--print-only`, while you control the computer, as in [Connect the agent](#connect-the-agent).

## Unlock and approve while you control the computer

Type the unlock passphrase and the login passphrase only while you control the computer, such as during Grok Bot's Take control. Stendar does not stop the agent from taking a screenshot or recording what you type. Ask the agent for a sensitive handoff first, so it knows not to watch. Stendar cannot tell whether it watches anyway.

- Enter the unlock passphrase when `stendar daemon start` or `stendar daemon unlock` asks for it.
- To approve one proposal, use `stendar proposals decide ACTION_ID --approve`.
- To review waiting proposals, use `stendar proposals review`.

Both proposal commands ask for the login passphrase after they warn that an agent on the account could have replaced the launcher. `stendar daemon start` and both proposal commands require `--automation` for a piped passphrase. `stendar daemon unlock` reads the passphrase only from a terminal.

## Approve in Telegram

Telegram lets you decide proposals when you are not at the computer. [Telegram decisions](/guides/telegram-decisions/) walks through creating the bot and connecting it. Read [the weakness](/guides/telegram-decisions/#the-weakness) before you turn decisions on. The daemon holds the bot token on the agent's computer, so the provider and a hostile agent can reach it there too.

## Pauses, updates and resets

A hosted agent computer can pause, move to a fresh machine, or roll back to a saved copy. Each can stop the daemon or lose recent records.

- **Pause.** When you come back after a pause, run `stendar daemon status`. On other computers, a daemon that sleeps pauses and resumes as [Sleep pauses the daemon](/getting-started/installation/#sleep-pauses-the-daemon) describes.
- **Update to a fresh machine.** The daemon does not survive the move.
- **Restore from a saved copy.** The restored `product.sqlite` can lack the newest records, and Stendar does not detect a rolled-back database.

### Before an update or a reset

The daemon's database keeps recent changes in a second file beside `product.sqlite`. A copy taken while the daemon runs can pair the two files from different moments and lose committed changes. Before you update or reset the computer:

1. Settle or cancel any open Coinbase orders, and wait for any action you started to finish.
2. [Export the audit log](#export-the-audit-log) and copy it off the computer. The export needs the daemon running.
3. Stop the daemon:

   ```sh
   stendar daemon stop
   ```

4. Wait until the provider has saved a copy taken after the stop. On Grok Bot's computer, wait at least 5 minutes.

### After an update or a reset

Check the install and start the daemon while you control the computer:

```sh
stendar doctor
stendar daemon start
```

If you are not at the computer, the agent can start the daemon locked:

```sh
stendar daemon start --locked
```

The command reads no passphrase. The locked daemon opens no secret, accepts no AI client and sends nothing to Coinbase or Telegram. `stendar daemon status` and `stendar doctor` report `locked`, and AI clients get `runtime_locked` with the step `stendar daemon unlock`. When you next control the computer, run `stendar daemon unlock` and type the unlock passphrase. A boot command, cron entry or service unit can run `stendar daemon start --locked`, but Stendar does not set one up.

Compare the open orders and fills at Coinbase with `stendar books orders` and `stendar books fills` before you let the agent trade again. A rolled-back database can forget an order, and the standing authorization use that came with it.

When the program files or launchers are gone, [repair the install](#repair-the-install). When the state is gone too, run `stendar install --set-aside-old-data` as [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build) does. With no database in the state, it moves the config directory aside, whichever build set it up. Then set Stendar up again with `stendar setup --profile agent-computer`, because the profile record moved with the config.

## Repair the install

When the state and config directories are still there but the program files or the launchers are gone, run `stendar install` again from the unpacked release in your home directory, with `version` set to the version in its name:

```sh
version=0.1.0-beta.566
~/"stendar-${version}/bin/stendar" install
stendar daemon start
```

`stendar install` reports `repaired`. It copies the release back, links the launchers again, keeps every file in the state and config directories, and asks no question. It prints both directories and says to run `stendar daemon start`, or to restart the daemon when it is still running.

When setup starts on a state directory that holds no database yet, it records its build in `setup-release.json` in the config directory. `stendar install` repairs only the build that set the state up, so it refuses to repair in these cases:

- The record names another build.
- The record is missing or unreadable, or names another state directory, so `stendar install` cannot tell which build the state belongs to.
- The state directory holds no database, but the record names another build or cannot be read.

To change builds, follow [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build). `stendar install --set-aside-old-data` moves `~/stendar/state` and the config directory aside together, and then says to run `stendar setup --profile agent-computer`.

## Export the audit log

The audit log on the agent's computer is only as safe as that computer. Export it and keep a copy on a computer you control:

```sh
stendar audit export
```

The export lands in `~/stendar/state/audit-exports`, as a JSONL file and a signed evidence manifest. The result names that folder in `exportDirectory`. Copy both off the agent's computer. The copy records the log as it was when you exported it. A hostile agent could have changed the log, the export or the signing key before then, so the copy proves only that nothing changed after it left.

## Worked example: Grok Bot

Grok Bot's cloud computer is one hosted agent computer. The agent runs there as the OS account `box` with passwordless sudo, so assume it has root.

### Install on Grok Bot's computer

Follow [Install and set up](#install-and-set-up). An update brings back `/workspace` without folders named `node_modules`, `dist` or `build`, among others. A release holds no folder of those names, so an unpacked release stays whole wherever you keep it, and you can run `stendar install` from it again later. Grok Bot's updates also omit `~/.local/state`, which is why the profile keeps the state in `~/stendar/state`.

### Connect Grok Bot

Grok Bot's MCP client names itself Cursor when it connects, so set it up as Cursor during Take control:

```sh
stendar mcp setup cursor --name grok-bot --print-only
```

The command asks for the login passphrase and prints an `mcpServers` entry. `--print-only` keeps it from writing `~/.cursor/mcp.json`, which Grok Bot does not read. The `~/.cursor/mcp.json` path and install link in the output are for Cursor. In the Grok Bot desktop app:

1. Open **Connect apps**, choose **Add a custom connector**, and select **Command**.
2. Copy the absolute path to `stendar-mcp-stdio` from the printed entry into **Command**.
3. Add `--credential` and `grok-bot` as separate arguments.
4. Choose **Add plugin**.

[Grok Bot connector setup](https://docs.grok.com/grok-bot/computer-and-apps#connect-an-app) describes both connector types. On Grok Bot's computer, the installed `stendar-mcp-stdio` starts and lists its nine tools. [Use the eight tools](/guides/mcp/#use-the-eight-tools) describes the eight that the agent calls and the one that only the approval card calls.

Grok Bot's client could not show an approval card even with the card scope. A test server on its computer found that the client declares form elicitation and MCP Apps, declines the server's form at once, and returns an MCP App page as plain text.

### Take control on Grok Bot

Grok Bot receives no keystrokes during Take control, but it can take a screenshot when it chooses. Ask it for a sensitive handoff before you type a passphrase.

### Pause, update, recover and reset on Grok Bot

- **Pause.** Grok Bot's computer pauses and resumes as a whole virtual machine. A background process started there keeps running across a pause with the same process ID.
- **Update.** Update Bot's Computer moves the agent to a fresh computer. It copies back the home directory from a saved copy that is refreshed about every 2 minutes, without `.cache`, `.npm`, `.local/state` and `.local/share/pnpm`. Software installed outside the home directory, such as with apt, does not come back.
- **Recover.** Grok Bot has no separate Recover action. Its documentation names Update as the way to recover the computer.
- **Reset.** Reset Bot's Computer restores the computer from its last saved snapshot, and Grok Bot's documentation says it can lose recent work. Treat a reset as one that can erase Stendar's data, and follow [Before an update or a reset](#before-an-update-or-a-reset) first.

## What has not been tested

- A Stendar daemon across a pause of an agent's computer. Run `stendar daemon status` when you come back.
- A Stendar install across Grok Bot's Update Bot's Computer.
- `stendar daemon start --locked` run from a command that starts after a reboot, an update or a reset.
- Which paths Grok Bot's Reset Bot's Computer keeps.
- A Stendar tool call through a Grok Bot connector. The installed server lists its tools on Grok Bot's computer, but nobody has added it as a connector in Grok Bot and called a tool through it.
- Hosted agent computers other than Grok Bot's.
