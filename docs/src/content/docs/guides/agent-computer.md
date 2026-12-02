---
title: Stendar on an agent's own computer
description: Run Stendar on a computer that an AI agent controls, such as Grok Bot's cloud computer, know what that protects, and get Stendar back after an update or a reset.
sidebar:
  order: 5
---

Use the agent-computer profile when you install Stendar on a computer an AI agent controls, such as Grok Bot's cloud computer. The agent shares Stendar's operating system account and can read or change its files. The computer's provider has access too. [Installation](/getting-started/installation/#an-ai-agents-own-computer) lists the defaults this profile changes.

To keep the Coinbase key on a computer you control and still connect Grok Bot, follow the [remote agent setup](/guides/remote-agents/#worked-example-grok-bot).

## What the profile protects

Setup and `stendar doctor` describe the risks of sharing the agent's computer. The protections depend on your policy and on who controls the machine.

- With the default policy, an eligible proposal waits for you unless a standing authorization covers it. If you change policy to allow an order directly, that order can run within your live trading limits. Stendar records the decision.
- A hostile agent, one that follows injected instructions and knows Stendar, is not stopped. It shares this OS account and may have sudo. It can read and rewrite `product.sqlite`, including your standing authorizations, the audit log and this profile setting, read every agent credential, run any `stendar` command, and replace the launcher to catch a passphrase.
- The provider that runs this computer can read everything on it.
- Coinbase enforces the key's permissions and portfolio restriction. Use a key with view and trade permissions on a dedicated portfolio, with transfer permission off.

On Grok Bot's computer, the agent runs as the OS account `box` with passwordless sudo, as Grok Bot reported from its own computer.

## Start with the Coinbase key

On a computer you control, [create a dedicated Coinbase portfolio and API key](/guides/coinbase/#start-with-a-portfolio-for-stendar). Give the key view and trade permissions, with transfer permission off. Fund the portfolio with only what you are willing to lose. Keep the key for the connection step after setup.

Never sign in to Coinbase in the agent computer's browser. The agent can use that browser, and a signed-in session lets it create a key of its own with any permission. `stendar connections add coinbase` repeats this advice on this profile.

## Check the tarball yourself

Run `gh attestation verify` on a computer you control, as [Check the tarball](/getting-started/#1-check-the-tarball) explains, and note the SHA-256 that `sha256sum` prints for the tarball there. Then move the tarball to the agent's computer, take control of it, and run `sha256sum` on the copy yourself. The two digests must match.

A matching digest shows that the file arrived unchanged. It does not prove that the agent's computer runs what you checked, because an agent with sudo can replace `sha256sum` or the release after you look.

## Install and set up

Put the checked tarball in your home directory on the agent's computer. Unpack it there, replacing `<version>` with the version in its filename. Keep the unpacked directory for repairs.

```sh
cd ~
tar -xzf stendar-<version>-linux-x64.tar.gz
./stendar-<version>/bin/stendar install
```

[Add `~/.local/bin` to PATH](/getting-started/#3-add-localbin-to-path) if the installer asks you to. While you control the computer, run setup and follow the prompts for the unlock and login passphrases.

```sh
stendar setup --profile agent-computer
```

Setup starts the daemon. Run `stendar daemon status` and check for `"runState":"running"`. Then [connect the Coinbase key](/guides/coinbase/) from the terminal while you control the computer.

Grok Bot reported that an update brings back `/workspace` without folders named `node_modules`, `dist` or `build`, among others, and the release keeps its code in `node_modules` folders. Your home directory comes back with them, so an unpacked release kept there stays whole, and you can run `stendar install` from it again later.

On a fresh install, setup records `~/stendar/state` because Grok Bot's updates omit `~/.local/state`. Enter the unlock passphrase at each daemon start.

## Connect the agent

Grok Bot's MCP client names itself Cursor when it connects, so set it up as Cursor during Take control:

```sh
stendar mcp setup cursor --name grok-bot
```

The command asks for the login passphrase and prints an `mcpServers` entry. In the Grok Bot desktop app, open **Connect apps**, choose **Add a custom connector**, and select **Command**. Copy the absolute path to `stendar-mcp-stdio` from the printed entry into **Command**. Add `--credential` and `grok-bot` as separate arguments. Choose **Add plugin**. The `~/.cursor/mcp.json` path and install link in the output are for Cursor. [Grok Bot connector setup](https://docs.grok.com/grok-bot/computer-and-apps#connect-an-app) describes both connector types.

On November 27, 2026, a script on Grok Bot's computer started the installed `stendar-mcp-stdio` and asked it for its tools. It listed the eight tools in [Use the eight tools](/guides/mcp/#use-the-eight-tools) and `stendar_approval_card_answer`, the tool that only an approval card app calls. Nobody has yet added Stendar as a connector in Grok Bot or called a tool through it.

On this profile Stendar asks for no approval card, because the credential lacks `actions:approve-on-card`, as [An AI agent's own computer](/getting-started/installation/#an-ai-agents-own-computer) lists. Grok Bot's client could not show one anyway. On November 23, a test server on its computer found that the client declares form elicitation and MCP Apps, declined the server's form at once, and returned an MCP App page as plain text.

## Unlock and approve through Take control

Type the unlock passphrase and the login passphrase only while you control the computer, such as during Grok Bot's Take control. Ask the agent for a sensitive handoff first. Grok Bot reported that it receives no keystrokes during Take control, but that it can take a screenshot when it chooses. Nothing technical stops that screenshot. The agent's own rules do.

Enter the unlock passphrase when `stendar daemon start` asks for it. To approve one proposal, use `stendar proposals decide <actionId> --approve`. Use `stendar proposals review` to review waiting proposals. Both commands ask for the login passphrase after warning that an agent on the account could have replaced the launcher. All three commands require `--automation` for a piped passphrase.

When your policy requires approval and no standing authorization covers a proposal, it waits for your decision until it expires.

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

Reset Bot's Computer restores the computer from its last saved snapshot, and Grok Bot's documentation says it can lose recent work. Which paths it keeps has not been checked yet. Treat a reset as one that can erase Stendar's data, and follow [Before an update or a reset](#before-an-update-or-a-reset) first. When the state is gone after a reset, run `stendar install --set-aside-old-data` as [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build) does. With no database in the state, it moves the config directory aside, whichever build set it up. Then set Stendar up again with `stendar setup --profile agent-computer`, because the profile record moved with the config.

## Repair the install

When the state and config directories are still there but the program files or the launchers are gone, run `stendar install` again from the unpacked release in your home directory:

```sh
~/stendar-<version>/bin/stendar install
stendar daemon start
```

`stendar install` reports `repaired`. It copies the release back, links the launchers again, keeps every file in the state and config directories, and asks no question. It prints both directories and says to run `stendar daemon start`, or to restart the daemon when it is still running.

When setup starts on a state directory that holds no database yet, it records its build in `setup-release.json` in the config directory. `stendar install` refuses to repair with any other build, because the beta's stored formats can change between builds. It also refuses when that record is missing or unreadable, or names another state directory, since it cannot tell which build the state belongs to. When the state directory holds no database but the record names another build or cannot be read, `stendar install` refuses too. To change builds, follow [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build). `stendar install --set-aside-old-data` moves `~/stendar/state` and the config directory aside together, and then says to run `stendar setup --profile agent-computer`.

## Export the audit log

The audit log on the agent's computer is only as safe as that computer. Export it and keep a copy on a computer you control:

```sh
stendar audit export
```

The export lands in `~/stendar/state/audit-exports`, as a JSONL file and a signed evidence manifest. Copy both off the agent's computer. The copy records the log as it was when you exported it. A hostile agent could have changed the log, the export or the signing key before then, so the copy proves only that nothing changed after it left.
