---
title: Run Stendar on a headless Linux server
description: Install Stendar as a system service on a VPS, run each agent as its own account, approve from a computer you watch or from Telegram, and know who can read what on the server.
sidebar:
  order: 6
---

Use this setup on a Linux server you manage over SSH, such as a virtual private server. Stendar runs as a systemd service under its own `stendar` account. Give each agent a separate, unprivileged account to keep Stendar's files out of its reach.

You need root or `sudo` access on a Linux x64 server with glibc and systemd 251 or later, such as Ubuntu 24.04 or Debian 13. The system service requires native Linux. [Installation](/getting-started/installation/#a-headless-linux-server) lists the files the service creates.

You can decide from the server's terminal over SSH. For approvals away from the terminal, set up [an approval card](#approve-from-a-computer-you-watch-over-ssh), [Telegram](#approve-for-unattended-agents-with-telegram), or [a paired phone](/guides/paired-phones/).

<span id="start-with-the-coinbase-key"></span>

## Start with the exchange key

Before setup, [restrict your exchange key to a dedicated account or portfolio](/guides/coinbase/#start-with-a-portfolio-for-stendar). Give the key view and trade permissions. Leave transfers disabled. Keep only what you are willing to lose in that account or portfolio. The hosting company can read the server's files and memory, so these restrictions matter even when each agent has a separate OS account.

If your server has fixed public outbound IP addresses, restrict the key to those addresses where your exchange allows it. For Coinbase, add the addresses Coinbase sees for requests from your server to the key's [IP allowlist](https://docs.cdp.coinbase.com/get-started/authentication/security-best-practices#ip-allowlist-configuration). Coinbase accepts IPv4, IPv6, and CIDR ranges.

## Who can read what

| Who                                            | What it can read                                                                                                                                                                                                                                                                                                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An agent's account                             | Its own credential file, and what Stendar's tools return to it. Nothing under `/etc/stendar` or `/var/lib/stendar`.                                                                                                                                                                                                                                                                                    |
| You, root, and any account that can use `sudo` | Everything Stendar holds.                                                                                                                                                                                                                                                                                                                                                                              |
| The hosting company                            | Everything Stendar holds, while the server runs: its memory, its disk, its console, and any virtual TPM it provides. Neither unlock source protects against it.                                                                                                                                                                                                                                        |
| A copy of the disk, such as a backup           | With unattended start and no TPM2, everything, because the copy holds the host key that seals the unlock key. With unattended start and a TPM2, it depends on whether the provider's virtual TPM state travels with the copy. With a passphrase at each start, the copy holds the secret file, which it cannot open without your unlock passphrase, and the database, which the beta does not encrypt. |

On a VPS, you trust the hosting company with the exchange key and the Telegram bot token. Restricting the key to trading on a dedicated account or portfolio limits how much the host can put at risk.

## Install and set up

[Download and verify the Linux x64 tarball](/getting-started/#1-check-the-tarball), then unpack it on the server. Go to the directory that contains the unpacked release. Put the version in your filename after `version=`, then run the block. Setup runs only when the install worked.

```sh
version= &&
  sudo "./stendar-${version:?}/bin/stendar" install --system &&
  sudo stendar setup --system
```

Install creates the `stendar` account and the `stendar-clients` group. Setup enrolls you at the terminal, then enables and starts `stendar.service`. The service starts at every boot.

Setup holds the system service lock from before it checks the unlock key until the service starts. While setup runs, `sudo stendar install --system`, `sudo stendar uninstall --system`, `sudo stendar daemon start` and `sudo stendar daemon unlock` refuse with `in-progress`, and setup refuses the same way while one of them runs. Each of them refuses with `lock-unavailable` when it cannot read the lock file `/opt/stendar/.install.lock`, for example because the file is damaged, and names that file. When a command cannot release that lock when it ends, it still finishes and warns, naming the file and the commands that refuse while it is there.

Before it enables the service, setup stops the daemon that ran the ceremony. When that daemon still runs 10 seconds after setup asks it to stop, or setup cannot tell whether it stopped, setup leaves the service off, names the process or file in the way, and says what to do before you run `sudo stendar setup --system` again.

Setup asks how the service opens its encrypted secrets after a restart. It preselects unattended start. Use `--unlock-source unattended` or `--unlock-source passphrase` to select a mode in the command. This choice stays fixed for the existing encrypted secret store. Each source has a cost:

- **Unattended start.** Stendar comes back by itself after a reboot by the provider, a crash or `systemctl restart`, with nobody present. In exchange, `systemd-creds` seals the unlock key on the server. Root can unseal it. Without a TPM2, anyone with a copy of the disk can too. `sudo stendar doctor` shows `unattended_tpm2` or `unattended_host_key`.
- **Passphrase at each start.** The unlock secret never stays on the server. In exchange, after every restart, including a crash or a reboot by the provider, the service waits locked. Nothing runs and nothing is sent until you run `sudo stendar daemon unlock` over SSH and type the unlock passphrase.

Against an agent, the two sources are equal, because an agent's account can read neither the sealed key nor the secret file. The passphrase source keeps the unlock secret off the disk, so it protects against a copy of the disk. It does not protect against root, which can read the running service's memory or replace the `stendar` launcher before your next `sudo stendar daemon unlock`.

Setup refuses, before it asks, when `/etc/credstore.encrypted/stendar.unlock-key` exists and no `/etc/stendar/custody.json` claims it, because that key may be the only one that opens an encrypted secret store whose record moved or was lost. It names the key and leaves it in place. Restore the custody record, or move the key aside as [Move to a new build](#move-to-a-new-build) does, then run setup again. Setup writes a new key only where no key is. When a key appears there while setup seals its own, setup refuses the same way. When setup sealed a new key and ends before the secret store uses it, setup removes that key again, unless the file there is no longer the one it sealed.

Run human commands, such as `stendar proposals decide` and `stendar messaging telegram connect`, from your own account. Add it to the group once, then log in again. Doctor treats every member of the group as an agent account, so when your account is in `sudo`, `sudo stendar doctor` reports it as `agent_account_privileged`. That warning is about an agent that would run as your account.

```sh
sudo usermod -aG stendar-clients "$(id -un)"
```

If you chose a passphrase at each start and the service is locked, run `sudo stendar daemon unlock` first. Then [connect your exchange account](/guides/coinbase/) from your own account and check the install with `sudo stendar doctor`. Check for the `system` profile and an active service. [Troubleshooting](/guides/troubleshooting/#install-profile) explains the rest of the report.

## Give each agent its own account

Create an OS account for each agent, outside `sudo`, `wheel`, `adm`, `docker` and `lxd`, then issue its credential. Put a new account name after `agent_account=`. For another client, name `codex`, `claude-desktop`, or `cursor` in place of `claude-code`. Setup runs only when `useradd` created the account:

```sh
agent_account= &&
  sudo useradd --create-home --shell /bin/bash "${agent_account:?}" &&
  sudo stendar mcp setup claude-code --for-user "${agent_account:?}"
```

For an agent account that you already created, put its name after `agent_account=` and the client after `client=`. When an earlier setup stopped, do what its message says first:

```sh
agent_account= &&
  client= &&
  sudo stendar mcp setup "${client:?}" --for-user "${agent_account:?}"
```

Setup adds the account to `stendar-clients` and writes the credential into that account's home, readable by the account alone. The daemon binds the credential to the account and refuses it from any other. Setup always refuses root and the `stendar` account. It refuses an account in one of those groups, since an agent running as it can become root and read custody, unless you add `--accept-privileged-account`.

The unlock setting controls whether the daemon can start on its own. Choose separately whether someone watches each client and answers its approval cards.

- **Watched.** An app you watch, such as Claude Code or Claude Desktop on your own computer. It gets the approval card scope, and its card approvals stay off until you turn them on. When the account had a credential for this client before, setup can carry its card setting over, so check the setting it prints. `--watched` answers without the question.
- **Unattended.** An agent nobody watches, such as a bot or a scheduled job on the server. It never gets the card scope, so a card answer from it decides nothing. Enter, `--unattended`, and a run with no terminal all choose this.

Setup prints the client entry and leaves the client's configuration unchanged. Use the agent's OS account to add the entry to the client and start the MCP server. Never start it with `sudo -u stendar`, which would give the agent every file the service holds. [Connect an agent client](/guides/mcp/#on-a-system-service) describes setup on a system service in full.

For a hosted agent that connects to MCP by URL, follow [Remote agents](/guides/remote-agents/). It connects through your tunnel to an MCP server that runs as the agent's Linux account.

## Approve from a computer you watch, over SSH

An app on your computer can start the MCP server over SSH. A supported app can then show approval cards. Anyone who can use the same SSH key can also answer them. For a client you watch, enter the agent account and server name below.

```sh
agent_account= &&
  host= &&
  sudo stendar mcp setup claude-code --for-user "${agent_account:?}" --watched --ssh "${agent_account:?}@${host:?}"
```

It prints the client entries for your computer, which run `ssh -T <agent-user>@<host> /usr/local/bin/stendar-mcp-stdio --credential <name>`, and one line for `authorized_keys`:

```text
restrict,command="/usr/local/bin/stendar-mcp-stdio --credential <name>" <public key>
```

1. On your computer, make an SSH key for this agent, such as `ssh-keygen -t ed25519 -f ~/.ssh/stendar-<agent-user>`. If it is not your default key, add a `Host <host>` block with `IdentityFile ~/.ssh/stendar-<agent-user>` to `~/.ssh/config`, so the printed entry finds it.
2. On the server, put the printed line in `/home/<agent-user>/.ssh/authorized_keys`, with the contents of the `.pub` file in place of `<public key>`. Keep the `.ssh` directory owned by the agent's account with mode `0700`, and the file with mode `0600`, since sshd ignores a key file that others can write. Keep the account's login shell, because sshd runs the forced command through it.
3. On your computer, add the printed entry to the app. For Claude Code, run the printed `claude mcp add` command, then check that `claude mcp list` lists `stendar`.

4. On the server, turn on card approvals with the `stendar credential card-approvals <credentialId> --on` command that setup printed. You can add a cap and an end time, such as `--cap 100 --for 8h`. Until you do this step, the app shows no card.

`restrict` turns off forwarding and the terminal for this key, and `command` runs the MCP server whatever command the client sends, as [sshd(8)](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT) describes under AUTHORIZED_KEYS FILE FORMAT. The key can start Stendar's server and nothing else. Stendar edits no app file and no SSH file.

The card trusts the computer where the app runs. An agent there that runs shell commands as you can use the same SSH key, start its own MCP client and answer the card, as [What a card trusts](/guides/financial-controls/#approve-on-a-card-in-your-agents-app) explains. Bound it the same way: keep standing authorizations and the card caps small. [Turn card approvals on or off for one agent](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent) describes this client's own cap and end time.

If you run the app on the server itself, in an SSH session as the agent's account, answer `--watched` and leave out `--ssh`.

## Approve for unattended agents with Telegram

For an unattended client, use `stendar proposals decide` in an interactive SSH session or [connect a Telegram bot](/guides/telegram-decisions/). Keep Telegram signed out on the server. Before enabling buttons, review [what a tap authorizes](/guides/telegram-decisions/#the-weakness) and [choose a per-action cap](/guides/telegram-decisions/#choose-a-mode).

Setup and `stendar doctor` warn when you have no place to decide away from the terminal. Over SSH, you can decide proposals [assigned to you](/guides/troubleshooting/#approval-route) at the server's terminal. A proposal that still needs your decision waits until it expires. [Off-host approvals](/guides/troubleshooting/#off-host-approvals) lists what counts as a place to decide away from the terminal.

## Reboots, outages and a locked service

- **Reboot or crash.** With unattended start, the service starts by itself at boot, and systemd restarts it after a crash. With a passphrase at each start, it comes back locked. Telegram buttons from before the restart stop working, as [Sleep and restart](/guides/telegram-decisions/#sleep-and-restart) explains.
- **Locked.** The service opens no secret, starts no channel and sends nothing. Standing authorizations do not run. Agents get `runtime_locked`, whose next step is `sudo stendar daemon unlock`.
- **Stopped or failed.** Nothing runs, and agents get `runtime_unreachable`. `sudo stendar doctor` shows `service_failed` or `service_inactive`, and `sudo stendar daemon start` starts it again. The daemon log is `/var/lib/stendar/daemon-stderr.log`.
- **Telegram unreachable.** Proposals keep waiting, and a plan whose expiry passes fails closed. `stendar messaging status` and doctor show the time since the last successful poll. [Sleep and restart](/guides/telegram-decisions/#sleep-and-restart) says when earlier buttons stop working.
- **The SSH connection drops before you answer a card.** The card decides nothing, and the proposal keeps waiting for you to decide in another place.

Before trading, [check your authority to stop and resume](/guides/financial-controls/#emergency-stop-and-resume) from a terminal over SSH. An emergency stop cannot recall orders already sent to the exchange. To cut off one credential, use `stendar credential revoke <credential-id>`.

## Move to a new build

`sudo stendar install --system` refuses to install a newer or an older build over the installed one. It also refuses to install over the kept data in `/var/lib/stendar` and `/etc/stendar` that another build set up, with the refusals that [A headless Linux server](/getting-started/installation/#a-headless-linux-server) lists. A new build is a fresh install with fresh data, as [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build) explains.

1. Settle or cancel any open orders on your exchange, and wait for any action you started to finish. If setup refused because systemd-creds cannot open the sealed unlock key, Stendar cannot reach that custody, so cancel open orders and check balances directly on your exchange.
2. Uninstall the old build. This stops and disables the service:

   ```sh
   sudo stendar uninstall --system
   ```

3. Once step 2 finishes without an error, move the old data aside, with the sealed unlock key, so the new build starts fresh and you keep the old files until you no longer need them. Each run gives all three the same suffix with the current time, so a later run never lands on an earlier one:

   ```sh
   old=old-$(date -u +%Y%m%dT%H%M%SZ)
   sudo mv -T /etc/stendar "/etc/stendar-${old:?}" &&
     sudo mv -T /var/lib/stendar "/var/lib/stendar-${old:?}" &&
     sudo mv -T /etc/credstore.encrypted/stendar.unlock-key "/etc/credstore.encrypted/stendar.unlock-key-${old:?}"
   ```

   Run the block as one paste. A move that fails stops the ones after it, so the sealed key never moves without its data. When the service waited for a passphrase there is no sealed key, so the last move says the file does not exist after the other two have moved, and that is expected. If another move fails, fix its cause, then run only the moves that did not run, in the same shell so that they reuse `$old`. Go on to step 4 only when `/etc/stendar`, `/var/lib/stendar` and `/etc/credstore.encrypted/stendar.unlock-key` are all gone. The old API key stays live while you keep the old files. Revoke it through your exchange when you no longer need them.

4. Install and set up the new build as in [Install and set up](#install-and-set-up), then run `sudo stendar mcp setup` again for each agent account, because the new install issues new credentials.

## Uninstall

```sh
sudo stendar uninstall --system
```

It stops and disables the service, and removes the unit, the release and the launcher links. It keeps `/etc/stendar`, `/var/lib/stendar`, the sealed unlock key, the `stendar` account and the `stendar-clients` group, so the kept data still opens. Remove the `stendar` entry from each app and the line from each agent's `authorized_keys`.

To remove your data as well, first settle or cancel open orders, revoke the API key through your exchange, and revoke the bot token with `@BotFather` if you connected Telegram. Then delete `/etc/stendar`, `/var/lib/stendar` and `/etc/credstore.encrypted/stendar.unlock-key`, and the `agent-credentials` directory under `~/.config/stendar` in each agent's home. Deleting them destroys the audit log, the books and the stored secrets for good.
