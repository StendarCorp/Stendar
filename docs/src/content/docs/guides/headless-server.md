---
title: Run Stendar on a headless Linux server
description: Install Stendar as a system service on a VPS, run each agent as its own account, approve from a computer you watch or from Telegram, and know who can read what on the server.
sidebar:
  order: 6
---

On a headless Linux server where you have root, such as a VPS, Stendar runs as a systemd service under its own `stendar` account. Each agent runs as its own OS account, and that account cannot read Stendar's files. You approve trades away from the server: on a card in an app you watch on your own computer, which reaches the server over SSH, or in Telegram. This guide walks through that setup and says what it protects. [Installation](/getting-started/installation/#a-headless-linux-server) lists every path the system service writes, with its owner and mode.

The system service needs linux-x64 with glibc and systemd 251 or later, as on Ubuntu 24.04 and Debian 13. It refuses WSL.

## Start with the exchange key

The hosting company can read everything on the server, as [Who can read what](#who-can-read-what) explains, so the exchange key is what bounds your loss. Connect a Coinbase key that can view and trade but not transfer, restricted to a portfolio of its own that holds only what you are willing to lose. [Start with a portfolio for Stendar](/guides/coinbase/#start-with-a-portfolio-for-stendar) says how, and [How approvals work](/guides/financial-controls/#how-approvals-work) says what each approval route protects against.

A server keeps a fixed address, so also restrict the key to it. Coinbase's [Best Practices: API Security](https://docs.cdp.coinbase.com/get-started/authentication/security-best-practices) page says a secret API key can be limited to IPv4 or IPv6 addresses and CIDR ranges, under the key's API restrictions, so that Coinbase honors its requests only from those addresses. Stendar sends the key's requests from the daemon on the server, so add the server's public outbound address. A thief who copies the key off the server then cannot use it from another address.

## Who can read what

| Who                                            | What it can read                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| An agent's account                             | Its own credential file, and what Stendar's tools return to it. Nothing under `/etc/stendar` or `/var/lib/stendar`.                                                                                                                                                                                                                                                                                     |
| You, root, and any account that can use `sudo` | Everything Stendar holds.                                                                                                                                                                                                                                                                                                                                                                               |
| The hosting company                            | Everything Stendar holds, while the server runs: its memory, its disk, its console, and any virtual TPM it provides. Neither unlock source protects against it.                                                                                                                                                                                                                                         |
| A copy of the disk, such as a backup           | With unattended start and no TPM2, everything, because the copy holds the host key that seals the unlock key. With unattended start and a TPM2, it depends on whether the provider's virtual TPM state travels with the copy. With a passphrase at each start, the copy holds the secret file, which it cannot open without your unlock passphrase, and the database, which the alpha does not encrypt. |

So on a VPS, you trust the hosting company with the exchange key and the Telegram bot token. A trade-only key on a portfolio of its own is what limits that trust.

## Install and set up

Unpack the release, then run:

```sh
sudo ./stendar-<version>/bin/stendar install --system
sudo stendar setup --system
```

Install creates the `stendar` account and the `stendar-clients` group, and enables nothing. Setup runs the setup ceremony at your terminal, then enables and starts `stendar.service`, so it starts at every boot.

Setup holds the system service lock from before it checks the unlock key until the service starts. While setup runs, `sudo stendar install --system`, `sudo stendar uninstall --system`, `sudo stendar daemon start` and `sudo stendar daemon unlock` refuse with `in-progress`, and setup refuses the same way while one of them runs. Each of them refuses with `lock-unavailable` when it cannot read the lock file `/opt/stendar/.install.lock`, for example because the file is damaged, and names that file. When a command cannot release that lock when it ends, it still finishes and warns, naming the file and the commands that refuse while it is there.

Before it enables the service, setup stops the daemon that ran the ceremony. When that daemon still runs 10 seconds after setup asks it to stop, or setup cannot tell whether it stopped, setup leaves the service off, names the process or file in the way, and says what to do before you run `sudo stendar setup --system` again.

Setup asks how the service unlocks custody after a restart. It preselects unattended start, and `--unlock-source unattended` or `--unlock-source passphrase` answers without the question. Choose once: setup cannot change the unlock source of existing custody.

Setup refuses, before it asks, when `/etc/credstore.encrypted/stendar.unlock-key` exists and no `/etc/stendar/custody.json` claims it, because that key may be the only one that opens custody whose record moved or was lost. It names the key and leaves it in place. Restore the custody record, or move the key aside as [Move to a new build](#move-to-a-new-build) does, then run setup again. Setup writes a new key only where no key is. When a key appears there while setup seals its own, setup refuses the same way. When setup sealed a new key and ends before any custody uses it, setup removes that key again, unless the file there is no longer the one it sealed.

| Unlock source            | What you get                                                                                                      | What it costs                                                                                                                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Unattended start         | Stendar comes back by itself after a reboot by the provider, a crash or `systemctl restart`, with nobody present. | `systemd-creds` seals the unlock key on the server. Root can unseal it. Without a TPM2, anyone with a copy of the disk can too. `sudo stendar doctor` shows `unattended_tpm2` or `unattended_host_key`.            |
| Passphrase at each start | The unlock secret never stays on the server.                                                                      | After every restart, including a crash or a reboot by the provider, the service waits locked. Nothing runs and nothing is sent until you run `sudo stendar daemon unlock` over SSH and type the unlock passphrase. |

Against an agent, the two sources are equal, because an agent's account can read neither the sealed key nor the secret file. The passphrase source keeps the unlock secret off the disk, so it protects against a copy of the disk. It does not protect against root, which can read the running service's memory or replace the `stendar` launcher before your next `sudo stendar daemon unlock`.

Run human commands, such as `stendar proposals decide` and `stendar messaging telegram connect`, from your own account. Add it to the group once, then log in again. Doctor treats every member of the group as an agent account, so when your account is in `sudo`, `sudo stendar doctor` reports it as `agent_account_privileged`. That warning is about an agent that would run as your account.

```sh
sudo usermod -aG stendar-clients <your-account>
```

Then connect Coinbase as the [Coinbase guide](/guides/coinbase/) describes, and check the install with `sudo stendar doctor`. It reports the `system` profile, the service state, the unlock source and the agent accounts, as [Troubleshooting](/guides/troubleshooting/#install-profile) explains.

## Give each agent its own account

Create an OS account for each agent, outside `sudo`, `wheel`, `adm`, `docker` and `lxd`, then issue its credential:

```sh
sudo useradd --create-home --shell /bin/bash <agent-user>
sudo stendar mcp setup <client> --for-user <agent-user>
```

`<client>` is `claude-code`, `codex`, `claude-desktop`, or `cursor`. Setup adds the account to `stendar-clients` and writes the credential into that account's home, readable by the account alone. The daemon binds the credential to the account and refuses it from any other. Setup always refuses root and the `stendar` account. It refuses an account in one of those groups, since an agent running as it can become root and read custody, unless you add `--accept-privileged-account`.

Setup then asks whether a person watches the client and answers its approval cards. Answer for each agent:

- **Watched.** An app you watch, such as Claude Code or Claude Desktop on your own computer. It gets the approval card, and your answer on the card counts as your approval. `--watched` answers without the question.
- **Unattended.** An agent nobody watches, such as a bot or a scheduled job on the server. It never gets the card scope, so a card answer from it decides nothing. Enter, `--unattended`, and a run with no terminal all choose this.

Start the MCP server as the agent's account. Never start it with `sudo -u stendar`, which would give the agent every file the service holds. The [MCP guide](/guides/mcp/#on-a-system-service) describes setup on a system service in full.

An agent that runs on someone else's computer, such as a hosted bot, cannot start the MCP server over SSH. [Remote agents](/guides/remote-agents/) shows how to serve it the MCP tools through your own tunnel, as the agent's account.

## Approve from a computer you watch, over SSH

An app on your own computer can start Stendar's MCP server on the server over SSH. MCP passes through SSH unchanged, so the approval card appears on your screen. Run setup with `--ssh`, naming the agent's account and the server:

```sh
sudo stendar mcp setup claude-code --for-user <agent-user> --watched --ssh <agent-user>@<host>
```

It prints the client entries for your computer, which run `ssh -T <agent-user>@<host> /usr/local/bin/stendar-mcp-stdio --credential <name>`, and one line for `authorized_keys`:

```text
restrict,command="/usr/local/bin/stendar-mcp-stdio --credential <name>" <public key>
```

1. On your computer, make an SSH key for this agent, such as `ssh-keygen -t ed25519 -f ~/.ssh/stendar-<agent-user>`. If it is not your default key, add a `Host <host>` block with `IdentityFile ~/.ssh/stendar-<agent-user>` to `~/.ssh/config`, so the printed entry finds it.
2. On the server, put the printed line in `/home/<agent-user>/.ssh/authorized_keys`, with the contents of the `.pub` file in place of `<public key>`. Keep the `.ssh` directory owned by the agent's account with mode `0700`, and the file with mode `0600`, since sshd ignores a key file that others can write. Keep the account's login shell, because sshd runs the forced command through it.
3. On your computer, add the printed entry to the app. For Claude Code, run the printed `claude mcp add` command, then check that `claude mcp list` lists `stendar`.

`restrict` turns off forwarding and the terminal for this key, and `command` runs the MCP server whatever command the client sends, as [sshd(8)](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT) describes under AUTHORIZED_KEYS FILE FORMAT. The key can start Stendar's server and nothing else. Stendar edits no app file and no SSH file.

The card trusts the computer where the app runs. An agent there that runs shell commands as you can use the same SSH key, start its own MCP client and answer the card, as [What a card trusts](/guides/financial-controls/#approve-on-a-card-in-your-agents-app) explains. Bound it the same way: keep standing authorizations and the card cap small.

If you run the app on the server itself, in an SSH session as the agent's account, answer `--watched` and leave out `--ssh`.

## Approve for unattended agents with Telegram

An unattended agent gets no card. A proposal outside your standing authorizations waits for you to decide it in Telegram or in the CLI. Connect Telegram from your own account, and turn approvals on with a cap:

```sh
stendar messaging telegram connect
stendar messaging telegram decisions --mode approve-and-reject --cap <usd>
```

[Telegram decisions](/guides/telegram-decisions/) explains each step and the weakness of a tap. Telegram adds protection only while it is not signed in on the server, so keep it on your phone. `stendar proposals decide <action-id>` over SSH, at a real terminal, works for every proposal.

When the server has no watched client, no Telegram channel and no paired phone that can approve, `sudo stendar mcp setup` says that a proposal outside your standing authorizations waits until it expires, and `sudo stendar setup --system` says so when it finishes. `stendar doctor` shows `no_off_host_approval_route`. Neither blocks anything. [Approval route](/guides/troubleshooting/#approval-route) says what counts as a route.

## Reboots, outages and a locked service

- **Reboot or crash.** With unattended start, the service starts by itself at boot, and systemd restarts it after a crash. With a passphrase at each start, it comes back locked. Telegram buttons from before the restart stop working, as [Sleep and restart](/guides/telegram-decisions/#sleep-and-restart) explains.
- **Locked.** The service opens no secret, starts no channel and sends nothing. Standing authorizations do not run. Agents get `runtime_locked`, whose next step is `sudo stendar daemon unlock`.
- **Stopped or failed.** Nothing runs, and agents get `runtime_unreachable`. `sudo stendar doctor` shows `service_failed` or `service_inactive`, and `sudo stendar daemon start` starts it again. The daemon log is `/var/lib/stendar/daemon-stderr.log`.
- **Telegram unreachable.** Proposals keep waiting, and a plan whose expiry passes fails closed. `stendar messaging status` and doctor show the time since the last successful poll. [Sleep and restart](/guides/telegram-decisions/#sleep-and-restart) says when earlier buttons stop working.
- **The SSH connection drops before you answer a card.** The card decides nothing, and the proposal keeps waiting for another route.

Stopping never waits for an approval. Obtain the authority to stop once, right after setup, with `stendar emergency authority --capability stop --scope global`, so that `stendar emergency stop --scope global` works from the CLI over SSH when you need it. [Emergency stop and resume](/guides/financial-controls/#emergency-stop-and-resume) lists the commands. `stendar credential revoke <credential-id>` cuts off one agent.

## Move to a new build

`sudo stendar install --system` refuses to install a newer or an older build over the installed one. It also refuses to install over the kept data in `/var/lib/stendar` and `/etc/stendar` that another build set up, with the refusals that [A headless Linux server](/getting-started/installation/#a-headless-linux-server) lists. A new build is a fresh install with fresh data, as [Move to a new alpha build](/getting-started/installation/#move-to-a-new-alpha-build) explains.

1. Settle or cancel any open Coinbase orders, and wait for any action you started to finish. If setup refused because systemd-creds cannot open the sealed unlock key, Stendar cannot reach that custody, so cancel open orders and check balances on Coinbase itself.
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

   Run the block as one paste. A move that fails stops the ones after it, so the sealed key never moves without its data. When the service waited for a passphrase there is no sealed key, so the last move says the file does not exist after the other two have moved, and that is expected. If another move fails, fix its cause, then run only the moves that did not run, in the same shell so that they reuse `$old`. Go on to step 4 only when `/etc/stendar`, `/var/lib/stendar` and `/etc/credstore.encrypted/stendar.unlock-key` are all gone. The old Coinbase API key stays live while you keep the old files. Revoke it at Coinbase when you no longer need them.

4. Install and set up the new build as in [Install and set up](#install-and-set-up), then run `sudo stendar mcp setup` again for each agent account, because the new install issues new credentials.

## Uninstall

```sh
sudo stendar uninstall --system
```

It stops and disables the service, and removes the unit, the release and the launcher links. It keeps `/etc/stendar`, `/var/lib/stendar`, the sealed unlock key, the `stendar` account and the `stendar-clients` group, so the kept data still opens. Remove the `stendar` entry from each app and the line from each agent's `authorized_keys`.

To remove your data as well, first settle or cancel open Coinbase orders, revoke the Coinbase key at Coinbase, and revoke the bot token with `@BotFather` if you connected Telegram. Then delete `/etc/stendar`, `/var/lib/stendar` and `/etc/credstore.encrypted/stendar.unlock-key`, and the `agent-credentials` directory under `~/.config/stendar` in each agent's home. Deleting them destroys the audit log, the books and the stored secrets for good.
