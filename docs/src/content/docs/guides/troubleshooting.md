---
title: Troubleshooting
description: Find what stops work with stendar doctor, fix it, and share the report with support.
sidebar:
  order: 2
---

This page starts with the problems people hit most often and how to fix each one. When your problem is not there, run `stendar doctor` and look up what it reports under [Causes and next steps](#causes-and-next-steps). The page ends with [where to get help](#get-help).

## Common problems

### The phone page changed

If `stendar doctor` reports `phone_page_changed`, use [the terminal](/guides/financial-controls/#decide-proposals) for approvals. Run `stendar relay check-page` and follow [the page check instructions](/guides/paired-phones/#check-the-page-the-relay-serves) before you pair or approve from a phone.

<span id="the-ai-client-does-not-list-the-stendar-tools"></span>
<span id="the-si-client-does-not-list-the-stendar-tools"></span>

### The agent client does not list the Stendar tools

`stendar-mcp-stdio` starts without a running daemon, a trust record, or a credential, so a missing tool list points at the client's configuration.

1. Run `stendar mcp setup <client>`. It adds the `stendar` entry to Claude Code, Codex, or Cursor. For Claude Desktop, or when you ran it with `--print-only`, add the entry it prints in the place that [Choose an agent client](/guides/mcp/#choose-an-agent-client) names for your client.
2. Check that the client lists `stendar`: run `claude mcp list` or `codex mcp list`, or restart Cursor or reload its MCP servers.
3. On Windows, the client starts the server inside your WSL distribution through `wsl.exe`, and the server must run as the same Linux user as the daemon. Cursor 3.x's Agents Window does not run MCP servers from WSL, so use Cursor's Editor Window.

### Setup cannot add the entry to the client

`stendar mcp setup <client>` reads the client's configuration before it issues a credential. When it cannot, it exits `2`, issues nothing, and says what to fix:

- `MCP_CLIENT_NOT_FOUND` means no `claude` or `codex` program is on PATH. Install the client, or add the folder that holds the program to PATH, then run setup again.
- `MCP_CLIENT_CONFIG_UNREADABLE` means the client's file could not be read. For Claude Code and Cursor, the message names `~/.claude.json` or `~/.cursor/mcp.json` and the JSON error. For Codex, it holds what `codex mcp get stendar --json` printed, such as a TOML error in `~/.codex/config.toml`. Stendar never rewrites a file it cannot parse. Fix the file, or move it aside, then run setup again.
- `MCP_CLIENT_COMMAND_FAILED` means `claude` or `codex` did not start, did not finish within 30 seconds, or was stopped by a signal. It also means that `codex mcp get` exited non-zero for a reason other than its configuration, or printed no JSON. The message holds what the program printed.

To connect the client now without fixing its configuration, run the `--print-only` command that the message gives and add the printed entry yourself.

When setup issued the credential but the change then failed, it keeps the credential, prints the entry to add yourself, and exits `2`. The result's `clientConfig` has `kind` `not-written` and a `reason`. [When setup cannot add the entry](/guides/mcp/#when-setup-cannot-add-the-entry) lists the reasons. When `~/.cursor/mcp.json` existed, setup copied it to `mcp.json.stendar-backup` beside it before the change, or beside the file the link names when `mcp.json` is a symbolic link.

When the tools are listed but a call fails, the call returns a blocker with one next step. [Fix an adapter blocker](/guides/mcp/#fix-an-adapter-blocker) lists them.

### A command fails with a clock message

After a reboot, after a wake from sleep, or after the system clock changed while the daemon was stopped, the daemon needs about one minute to confirm its clock. Until then, a command that logs in exits `2` with `CLOCK_UNCERTAIN` and says `The daemon is still confirming its clock after it started, so it cannot authenticate yet.` The message ends with the number of seconds to wait. Wait that long, then run the command again. Doctor reports `login_refused` in that minute.

When the message says instead that the system clock reads earlier than the last time the daemon trusted it, correct the host clock, as the `clock_behind` cause says.

### The daemon is not running after a reboot

Outside the system service profile, Stendar does not start at boot. After a reboot, `stendar daemon status` reports `not_started_since_restart`. Run `stendar daemon start` and type the unlock passphrase. Until then, clients receive `runtime_unreachable`.

To bring the daemon back without a terminal, such as from a command that runs after a reboot, run `stendar daemon start --locked`. It reads no unlock passphrase. The daemon then runs locked. It opens no secret, starts no socket and sends nothing. `stendar daemon status` and `stendar doctor` report `locked`, and clients receive `runtime_locked` with the step `stendar daemon unlock`. Later, at a terminal, run `stendar daemon unlock` and type the unlock passphrase. It refuses a passphrase piped to it. Stendar does not set up a command that runs at boot for you.

Under WSL, `wsl --shutdown`, a WSL update, and a Windows restart also stop the daemon, and WSL can stop an idle distribution. [Keep WSL running](/getting-started/installation/#keep-wsl-running) shows the setting that prevents the idle stop.

On the [system service](/guides/headless-server/#reboots-outages-and-a-locked-service), unattended start brings the service back at boot. A service set up for a passphrase at each start comes back locked, and doctor reports `service_locked`. Run `sudo stendar daemon unlock` and type the unlock passphrase.

### An approval never arrives on the phone or in Telegram

Check these in order:

1. Run `stendar proposals list` to see whether the proposal waits for you. A proposal that your policy allows directly, or that a standing authorization covers, runs without asking.
2. Run `stendar daemon status`. Stendar sends nothing to Telegram or a phone while the daemon is stopped or the computer sleeps.
3. For Telegram, run `stendar messaging status`. It shows the channel's state, decision mode, last successful poll, and any conflict. In `notify` mode, messages carry no buttons. A conflict pauses decisions until you [replace the bot token](/guides/telegram-decisions/#replace-the-bot-token).
4. For a phone, run `stendar relay status` and check that the relay is on and the phone is listed. Notifications are off until you tap Notify me on the phone page, and on an iPhone or iPad they work only on a page opened from the Home Screen. A phone in `notify` mode shows the terms and decides nothing. [Set what a phone may decide](/guides/paired-phones/#set-what-a-phone-may-decide) changes that.

`stendar doctor` reports the messaging channel, the relay, and each paired phone in its own part.

### Install refuses because another build's data is there

Each beta build starts with fresh data, because `stendar install` does not upgrade an install in place. When the state or config directory holds data that another build set up, `stendar install` refuses and names `stendar install --set-aside-old-data`. Settle or cancel any open orders on your exchange first, then follow [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build).

### You forgot a passphrase

- **Login passphrase.** Run `stendar recover` in a terminal. It asks for one of the recovery codes that setup showed you, then for a new login passphrase twice. It uses up that code and ends every open session.
- **Unlock passphrase.** The beta has no way to recover it, and recovery codes do not recover it. Without it the daemon cannot decrypt its secrets, so you start again with fresh data and lose the install's audit log and books. Sign in to your exchange directly to cancel open orders, check balances, and revoke the old API key. Then follow [Uninstall](/getting-started/installation/#uninstall), set the state and config directories it prints aside or delete them, and install again.

## Run doctor

Run `stendar doctor` on the machine where Stendar runs. If the daemon is running, have your Stendar login passphrase ready.

```bash
stendar doctor
```

Start with the lines that name a problem and a next step. If a line shows a code you do not recognize, look it up under [Causes and next steps](#causes-and-next-steps). On a [system service install](#install-profile), run `sudo stendar doctor` to check the unlock source, agent accounts, and remote tokens too.

Doctor reads this machine and the local daemon. When the relay is on, doctor also [fetches the phone page files from the relay](#phone-page). If you need help, [review the report before sharing it](#share-the-report-with-support).

## What doctor checks

Doctor checks the host first. These checks need no daemon: the install profile, the Node version, the platform, the installation trust record, the state and config directory layout, and the daemon's run state. Under WSL, doctor also reports the distribution, the Linux user, and the WSL keep-alive setting.

When the daemon answers, doctor logs in as the member that `stendar setup` or `stendar owner select` last stored for this client, and adds the daemon's parts: the clock, enrollment, the installation owner, capability families, each connection, waiting connection and control-change requests, outstanding actions, the global approval route, an open messaging channel, each emergency stop, and the restart hold. When there are too many parts to fit, doctor counts the rest, as [Parts not shown](#parts-not-shown) describes. The login passphrase comes from the terminal prompt. A login passphrase on the file descriptor that `--secret-fd <fd>` names, or on standard input, needs `--automation`, as [Automation](/guides/cli/#automation) describes.

Doctor changes no product state, apart from what every login writes, such as the login throttle. It deletes no file and never applies a fix.

## Read the report

At a terminal, standard output shows the report one field per line, with each part under `parts`. Piped, redirected to a file, or with `--json`, it is one JSON line. Each part has a `kind` for the check, a `state` for its observed status, a `cause` code, and `needsAction`. Look for `step` when you need to know what to do. A part can also include `subjectId`, `subjectLabel`, `count`, and `ageSeconds`.

Standard error carries one readable line for each part that needs action. Each line gives `<kind> <cause>: <step>` or just `<kind> <cause>` when the part has no step. The last line is always `Review this report before you send it to anyone.`

A part can show a step without needing action. For example, a daemon you stopped reports `stopped` with the step to start it again.

A step that needs the login passphrase, the unlock passphrase, or a key ends with this text: "Run this yourself in a terminal. Never give the login passphrase, the unlock passphrase, or a key to an agent." Run those steps in your own terminal. An agent never needs those secrets.

## Exit codes

| Exit code | Meaning                                                           |
| --------- | ----------------------------------------------------------------- |
| `0`       | Doctor read the daemon's parts, and no part needs action.         |
| `5`       | A part needs action, or doctor could not read the daemon's parts. |

With exit code `0`, stdout prints the report alone. With exit code `5`, stdout prints it as the `result` of the `{"requestId", "result"}` envelope. Doctor does not use exit code `3`, which other CLI commands use for a protocol error. An unknown option prints `error: unknown option.` and the command that lists doctor's options, `stendar doctor --help`, and exits `1` before doctor runs any check.

Doctor exits `5` whenever the daemon is down, even when you stopped it on purpose, because it cannot read the daemon's parts. When the daemon starts after a reboot, or when the system clock changed while the daemon was stopped, the clock needs about one minute to stabilize. Logins are refused until then, so doctor reports `login_refused` and exits `5`. Run it again after a minute.

## Run states

The run state comes from the record that `stendar setup`, `stendar daemon start`, and `stendar daemon stop` write, and from a liveness check. `stendar daemon status` reports the same run state. No command deletes the record.

- `running`: the daemon answers liveness, whatever the record says.
- `never_started`: no run record exists.
- `not_started_since_restart`: the machine restarted after the daemon last ran, and nobody had stopped it.
- `stopped`: `stendar daemon stop` stopped the daemon.
- `exited_unexpectedly`: the recorded daemon process no longer exists, and nobody stopped it.
- `failed_to_start`: the last start failed. Doctor adds a `start_failure` part that names the reason.
- `locked`: `stendar daemon start --locked` started the recorded daemon process, and it waits for `stendar daemon unlock`.
- `not_responding`: the recorded daemon process exists but does not answer liveness.
- `record_unreadable`: the run record cannot be read.

## Causes and next steps

Each table lists every cause that a part can report. The next step is the exact text that doctor prints. When the step needs a secret, doctor adds the secret text after it. In a connection step, doctor fills `<connection ID>` with the connection's ID.

### Host

| Cause                       | Needs action | Next step                                                                                                                                                                                                                                                             | Needs a secret |
| --------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `node_supported`            | No           | None                                                                                                                                                                                                                                                                  | No             |
| `node_unsupported`          | Yes          | Install a supported Node version, as the install guide says.                                                                                                                                                                                                          | No             |
| `platform_reported`         | No           | None                                                                                                                                                                                                                                                                  | No             |
| `trust_record_valid`        | No           | None                                                                                                                                                                                                                                                                  | No             |
| `trust_record_absent`       | No           | None                                                                                                                                                                                                                                                                  | No             |
| `trust_record_invalid`      | Yes          | Send this report to support.                                                                                                                                                                                                                                          | No             |
| `layout_default`            | No           | None                                                                                                                                                                                                                                                                  | No             |
| `layout_override`           | No           | None                                                                                                                                                                                                                                                                  | No             |
| `layout_recorded`           | No           | None                                                                                                                                                                                                                                                                  | No             |
| `layout_override_invalid`   | Yes          | Set the state and config directory variables to absolute paths, or unset them.                                                                                                                                                                                        | No             |
| `profile_record_unreadable` | Yes          | Repair `install-profile.json` in the config directory, or remove it. On the agent's own computer profile, run `stendar setup --profile agent-computer` after you remove it, so Stendar finds the state folder of that profile again. Then run `stendar doctor` again. | No             |
| `windows_mounted_directory` | Yes          | Choose a directory in the Linux file system and set the state or config directory variable to it.                                                                                                                                                                     | No             |
| `wsl_distribution_reported` | No           | None                                                                                                                                                                                                                                                                  | No             |
| `wsl_user_reported`         | No           | None                                                                                                                                                                                                                                                                  | No             |
| `keep_alive_set`            | No           | None                                                                                                                                                                                                                                                                  | No             |
| `keep_alive_not_set`        | No           | Add `instanceIdleTimeout=-1` under `[general]` in `%USERPROFILE%\.wslconfig`, then run `wsl --shutdown`. The setting needs WSL 2.5.4 or later.                                                                                                                        | No             |
| `keep_alive_unreadable`     | No           | Add `instanceIdleTimeout=-1` under `[general]` in `%USERPROFILE%\.wslconfig`, then run `wsl --shutdown`. The setting needs WSL 2.5.4 or later.                                                                                                                        | No             |
| `keep_alive_unsupported`    | No           | Run `wsl --update` in Windows to get WSL 2.5.4 or later, then run `wsl --shutdown`. Older WSL versions ignore `instanceIdleTimeout`.                                                                                                                                  | No             |
| `keep_alive_unverified`     | No           | Run `wsl --version` in Windows. If WSL is older than 2.5.4, run `wsl --update`, then `wsl --shutdown`, because older versions ignore `instanceIdleTimeout`.                                                                                                           | No             |

A trust record that does not exist yet needs no action, because the run state gives the step. The keep-alive setting keeps every WSL distribution running until `wsl --shutdown` or a Windows restart. Without it, WSL can shut down an idle distribution, and the daemon with it. WSL does not promise that a running daemon keeps the distribution from going idle. The setting needs WSL 2.5.4 or later, and older versions ignore it. When `.wslconfig` has the setting, doctor runs `wsl.exe --version` from the `C:` drive through WSL interop to check the version. It reports `keep_alive_set` only for 2.5.4 or later, `keep_alive_unsupported` with the version in `subjectLabel` for an older one, and `keep_alive_unverified` when it cannot read the version.

### Install profile

| Cause                    | Needs action | Next step                                                                                       | Needs a secret |
| ------------------------ | ------------ | ----------------------------------------------------------------------------------------------- | -------------- |
| `profile_same_user`      | No           | None                                                                                            | No             |
| `profile_system`         | No           | None                                                                                            | No             |
| `profile_agent_computer` | No           | If no agent controls this computer, run `stendar setup --profile same-user` to switch profiles. | No             |

The `profile` part says whether Stendar runs as your own user, as the `stendar` system service that `sudo stendar install --system` installs on a headless Linux server, or on [the agent's own computer profile](/getting-started/installation/#the-agents-own-computer). On the system service profile, doctor ignores the state and config directory variables, reports no `layout` part, and reports a `service` part in place of the run state. On the agent's own computer profile, `subjectLabel` names the state directory relative to your home directory, and doctor prints the profile's four statements in short form before anything else. When the install profile record sets the state directory, the `layout` part reports `layout_recorded`.

### Service

| Cause              | Needs action | Next step                                                                                                                | Needs a secret |
| ------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------ | -------------- |
| `service_active`   | No           | None                                                                                                                     | No             |
| `service_starting` | No           | Wait a moment, then run `stendar doctor` again.                                                                          | No             |
| `service_locked`   | Yes          | Run `sudo stendar daemon unlock` and type the unlock passphrase.                                                         | Yes            |
| `service_inactive` | Yes          | Run `sudo stendar daemon start`.                                                                                         | No             |
| `service_failed`   | Yes          | Run `sudo stendar daemon start`. If it fails again, read the reason with `sudo tail /var/lib/stendar/daemon-stderr.log`. | No             |
| `service_unknown`  | Yes          | Run `systemctl status stendar.service`, then send this report to support.                                                | No             |

The `service` part reports what `systemctl is-active stendar.service` says, in `state`. An active service that waits for its unlock passphrase reports `service_locked` instead.

### Unlock source

| Cause                 | Needs action | Next step                                           | Needs a secret |
| --------------------- | ------------ | --------------------------------------------------- | -------------- |
| `unattended_tpm2`     | No           | None                                                | No             |
| `unattended_host_key` | No           | None                                                | No             |
| `unlock_passphrase`   | No           | None                                                | No             |
| `unlock_unknown`      | No           | Run `sudo stendar doctor` to see the unlock source. | No             |

On the system service profile, the `unlock` part says whether the service starts unattended with a sealed unlock key or waits for the unlock passphrase. For unattended start, `unattended_tpm2` means `systemd-creds has-tpm2` finds a TPM2, and `unattended_host_key` means the key is sealed with the host key alone, which anyone with root or a copy of the disk can use. Only root can see the sealed key, so doctor run without `sudo` reports `unlock_unknown`.

### Agent accounts

| Cause                               | Needs action | Next step                                                                                                                                                                                                     | Needs a secret |
| ----------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `agent_accounts_unknown`            | No           | Run `sudo stendar doctor` to check the agent accounts.                                                                                                                                                        | No             |
| `agent_account_root`                | Yes          | An agent running as root can read custody and every credential. Take root out of the stendar-clients group, and run the agent as its own account with `sudo stendar mcp setup <client> --for-user <account>`. | No             |
| `agent_account_privileged`          | Yes          | An agent running as an account in sudo, wheel, adm, docker or lxd can become root and read custody. Run the agent as an account outside those groups, or keep it if you accept that risk.                     | No             |
| `agent_account_reads_service_files` | Yes          | An agent running as this account can read /etc/stendar or /var/lib/stendar. Take the account out of the group that owns them, or run `sudo stendar install --system` again to restore their permissions.      | No             |

On the system service profile, the `agent_account` part checks each member of `stendar-clients`, the accounts that `stendar mcp setup --for-user` gave a credential. `subjectLabel` names the account, with the groups or directories that raised the warning. Doctor reports no `agent_account` part when every account is separate. The warnings block nothing.

### Remote tokens

| Cause                              | Needs action | Next step                                                                                                                                                                                                                                                                                                       | Needs a secret |
| ---------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `remote_tokens_unknown`            | No           | Run `sudo stendar doctor` to check the remote tokens of the agent accounts.                                                                                                                                                                                                                                     | No             |
| `remote_token_active`              | No           | None                                                                                                                                                                                                                                                                                                            | No             |
| `remote_token_expiring`            | Yes          | The token expires within 7 days. Run `stendar mcp remote rotate <name>` (with sudo and `--for-user <account>` on a system install) before then, and give the new token to the agent's host.                                                                                                                     | No             |
| `remote_token_expired`             | Yes          | The HTTP server refuses this token. Run `stendar mcp remote rotate <name>` (with sudo and `--for-user <account>` on a system install), and give the new token to the agent's host.                                                                                                                              | No             |
| `remote_token_credential_expiring` | Yes          | The credential behind this token expires within 7 days, and a rotated token cannot outlive it. Run `stendar mcp remote add <name>` again, with sudo and `--for-user <account>` on a system install and the flags you first gave it, for a new credential and token, and give the new token to the agent's host. | No             |
| `remote_token_credential_inactive` | Yes          | The token has no active credential behind it. Run `stendar mcp remote add <name>` to issue a new one, or `stendar mcp remote revoke <name>` if the agent no longer needs it. On a system install, run either with sudo and `--for-user <account>`.                                                              | No             |
| `remote_token_unreadable`          | Yes          | The HTTP server refuses every request while it cannot read the token. Run `stendar mcp remote rotate <name>` (with sudo and `--for-user <account>` on a system install) to write it again.                                                                                                                      | No             |

Each remote token that `stendar mcp remote add` wrote gets a `remote_token` part. `subjectLabel` names the agent, with its account on a system install, the day the token expires, and its credential: the credential ID and the day it expires. The `agent_card_approvals` part shows the credential's card setting. When doctor cannot read the daemon, the label says the credential was not checked. On the system service profile, doctor reads the tokens in the home of each member of `stendar-clients`, which only root can do, so doctor run without `sudo` reports `remote_tokens_unknown`. The [remote agents guide](/guides/remote-agents/) covers rotating a token.

### Run state

| Cause                       | Needs action | Next step                                                                  | Needs a secret |
| --------------------------- | ------------ | -------------------------------------------------------------------------- | -------------- |
| `running`                   | No           | None                                                                       | No             |
| `never_started`             | Yes          | Run `stendar setup` before enrollment, or `stendar daemon start` after it. | Yes            |
| `not_started_since_restart` | Yes          | Run `stendar daemon start`.                                                | Yes            |
| `locked`                    | Yes          | Run `stendar daemon unlock` and type the unlock passphrase.                | Yes            |
| `stopped`                   | No           | Run `stendar daemon start`.                                                | Yes            |
| `exited_unexpectedly`       | Yes          | Run `stendar daemon start`.                                                | Yes            |
| `failed_to_start`           | Yes          | None                                                                       | No             |
| `not_responding`            | Yes          | Run `stendar daemon stop`, then `stendar daemon start`.                    | Yes            |
| `record_unreadable`         | Yes          | Send this report to support.                                               | No             |

`failed_to_start` has no step of its own. Its `start_failure` part gives the step. Doctor reports no run state when the `layout` part says it cannot locate the installation, because it cannot find the run record.

### Start failure

| Cause                        | Needs action | Next step                                                                                                                                                                                                                                                                                                                  | Needs a secret |
| ---------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `unlock_passphrase_rejected` | Yes          | Run `stendar daemon start` with the right unlock passphrase.                                                                                                                                                                                                                                                               | Yes            |
| `custody_file_missing`       | Yes          | Send this report to support.                                                                                                                                                                                                                                                                                               | No             |
| `custody_unavailable`        | Yes          | Send this report to support.                                                                                                                                                                                                                                                                                               | No             |
| `installation_occupied`      | Yes          | Another daemon uses this installation. Run `stendar daemon stop`.                                                                                                                                                                                                                                                          | No             |
| `legacy_state_layout`        | Yes          | Send this report to support.                                                                                                                                                                                                                                                                                               | No             |
| `migration_blocked`          | Yes          | This build cannot open the stored state. If a newer build last ran this state, install that build again. If a build from before the beta wrote it, start over with the steps under "Start over on the same version" on the Installation page. Otherwise keep the state directory as it is and send this report to support. | Yes            |
| `lineage_mismatch`           | Yes          | Send this report to support.                                                                                                                                                                                                                                                                                               | No             |
| `database_files_refused`     | Yes          | The daemon did not open its database, because one of the product.sqlite files in the state directory is a link or a directory, has a second name, or belongs to another user. The daemon log names the file and the fault. Keep the files as they are and follow the Troubleshooting page.                                 | No             |
| `release_files_missing`      | Yes          | Install the release again.                                                                                                                                                                                                                                                                                                 | No             |
| `directory_refused`          | Yes          | Choose a directory in the Linux file system and set the state or config directory variable to it.                                                                                                                                                                                                                          | No             |
| `socket_in_use`              | Yes          | Another process holds the daemon socket. Run `stendar daemon stop`.                                                                                                                                                                                                                                                        | No             |
| `socket_not_private`         | Yes          | Remove the daemon socket directory that another user owns or others can open, then run `stendar daemon start`.                                                                                                                                                                                                             | No             |
| `start_in_progress`          | No           | Wait for the other start, then run `stendar doctor` again.                                                                                                                                                                                                                                                                 | No             |
| `readiness_timeout`          | Yes          | Run `stendar daemon start` again. If it fails again, send this report to support.                                                                                                                                                                                                                                          | Yes            |
| `untyped`                    | Yes          | Review the daemon log in the state directory, then send this report to support.                                                                                                                                                                                                                                            | No             |

For `migration_blocked`, the daemon opens state that any earlier build from the beta on wrote, even though `stendar install` still refuses to install one beta build over another. So the daemon refuses state only when a newer build ran it or a build from before the beta wrote it. Start over, as [Start over on the same version](/getting-started/installation/#start-over-on-the-same-version) describes, only when a build from before the beta wrote the state. Otherwise keep the state directory unchanged, because it holds the audit log and the books.

For `database_files_refused`, the last start in the daemon log names one of `product.sqlite`, `product.sqlite-wal`, `product.sqlite-shm` and `product.sqlite-journal`, followed by the fault:

- `not_a_real_file`: the name is a link or a directory. A link counts even when it points to nothing.
- `owned_by_another_user`: another user owns the file.
- `same_file_as_another`: the name leads to the same file as another of the four.
- `second_name`: the file has a hard link somewhere else. This applies to `product.sqlite-shm` alone, because SQLite writes to it even when it only reads. Copying the state directory with hard links, as `cp -al` does, causes it.

The daemon stops before it changes any of them. When the log names `product.sqlite-shm`, stop every daemon and close every other program that uses the state directory, remove that one name, and run `stendar daemon start`. SQLite makes the file again. In every other case keep the files as they are, because they can hold the audit log and the books, and send the report to support.

`untyped` means the daemon exited without reporting a reason. Doctor names the daemon log but does not print its path or any line from it. Review any log line before you share it, because logs can hold more than the report does.

One cause of `untyped` is too little memory. When a build starts on data that an older build wrote, it can index a whole table, and SQLite sorts that table in memory. In our tests that needed about 200 MB of extra memory for 1 million records, 600 MB for 3 million and 2 GB for 10 million, and about a third of that for short records. That comes on top of the memory that the daemon and the rest of the computer already use. The upgrade steps that finished are kept, and an unfinished one can be tried again when there is enough memory and the start checks allow it. Free some memory or use a computer with more, then run `stendar daemon start`.

### Login

Doctor reports every refused login as `login_refused`. If no terminal was available for the login prompt, run `stendar doctor` yourself in a terminal. The support advice in the table applies to other login refusals.

| Cause           | Needs action | Next step                                                                               | Needs a secret |
| --------------- | ------------ | --------------------------------------------------------------------------------------- | -------------- |
| `login_refused` | Yes          | Run `stendar doctor` again. If the login is refused again, send this report to support. | Yes            |

### Clock

| Cause               | Needs action | Next step               | Needs a secret |
| ------------------- | ------------ | ----------------------- | -------------- |
| `clock_trusted`     | No           | None                    | No             |
| `clock_stabilizing` | No           | Wait about one minute.  | No             |
| `clock_behind`      | Yes          | Correct the host clock. | No             |

### Enrollment

| Cause                          | Needs action | Next step                                        | Needs a secret |
| ------------------------------ | ------------ | ------------------------------------------------ | -------------- |
| `enrolled`                     | No           | None                                             | No             |
| `enrollment_uninitialized`     | Yes          | Run `stendar daemon stop`, then `stendar setup`. | Yes            |
| `enrollment_pending`           | Yes          | Finish `stendar setup`.                          | Yes            |
| `enrollment_recovery_required` | Yes          | Run `stendar recover`.                           | Yes            |

### Installation owner

| Cause               | Needs action | Next step                                                                                                | Needs a secret |
| ------------------- | ------------ | -------------------------------------------------------------------------------------------------------- | -------------- |
| `owner_confirmed`   | No           | None                                                                                                     | No             |
| `owner_unresolved`  | Yes          | Run `stendar owner select --code-fd <fd>` with one of your recovery codes, or `--state-proof` with none. | Yes            |
| `owner_unreachable` | Yes          | Run `stendar support-bundle <file>` and ask for support.                                                 | No             |

Setup records the member who finishes it as the installation's owner. Only the owner can grant authority, such as accepting a control-change request, setting an approval route or resuming after an emergency stop. Each of those operations checks, when it runs, that you are logged in as the owner with the passphrase recorded for the owner.

An installation set up before owners were recorded gets its owner when the daemon upgrades, if it has exactly one member, and that member is active and has a login passphrase. The first start after the upgrade records that owner in the audit log, with no member named as the actor. Otherwise ownership stays unresolved: nobody can grant authority, and every restriction, revoked credential and emergency stop stays as it is, and Doctor reports `owner_unresolved` with the state `no-owner-recorded`.

Doctor reports `owner_unreachable` instead when selection can't resolve ownership. Its `state` says why: `owner-inactive` or `owner-association-missing` when an owner is recorded but can no longer act as the owner, because the owner is recorded once and never replaced, `approvals-administrator-missing` when no active member holds the right to manage approval routes, `approvals-administrator-not-eligible` when the member who holds it can't be selected, because they are outside the default workspace or have no login passphrase, or `approvals-administrator-split` when more than one active member holds it, or when an active approval route, global or for one category, names a member other than the one who holds it. Ask for support with a [support bundle](#write-a-support-bundle). Nobody can grant authority meanwhile, and every restriction stays as it is.

To resolve it, the member who should own the installation runs `stendar owner select --code-fd <fd>`, adding `--member <id>` when the installation has more than one member. The command logs in with that member's own passphrase and reads one of their unused recovery codes from the descriptor. It accepts the selection only within two minutes of that login, uses up the code, and records the selection in the audit log. It names only the member who logs in and works only while no owner is recorded.

A member with no unused recovery codes runs `stendar owner select --state-proof` instead, as the operating-system account that runs Stendar. While ownership is unresolved, the daemon writes a one-time selection proof to `owner-selection-proof` in its state directory, readable only by that account, when it starts or when `stendar doctor` runs, and writes a new one when the file is missing. The command reads the proof from there and sends it with the same fresh login, within two minutes. The daemon accepts it only from a member with no unused recovery codes, and removes it once it's used and once ownership resolves. The audit log records that the selection used the proof, but never the proof itself, and neither the daemon nor the command logs or prints it.

Only the approvals administrator can be selected: the one active member who holds the right to manage approval routes, provided every active approval route, global or for one category, names that member. An installation with no active route yet counts, because setup gives its member that right without setting a route. Otherwise the owner couldn't accept the requests routed to someone else, nor move the route. When nobody can be selected, recover the installation directly instead: set it up again on a fresh state directory, or ask for support with a [support bundle](#write-a-support-bundle). Doctor never picks an owner by order, name, client or operating-system account. Only a passphrase login sees this part.

### Capability families

| Cause                | Needs action | Next step | Needs a secret |
| -------------------- | ------------ | --------- | -------------- |
| `family_active`      | No           | None      | No             |
| `family_unavailable` | No           | None      | No             |

Doctor counts the active capability families in one `family_active` part. Each family that is not active gets its own `family_unavailable` part, with the family in `subjectId` and its status in `state`.

### Connections

| Cause                                  | Needs action | Next step                                                                                                                                                                                                                                                    | Needs a secret |
| -------------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| `connection_healthy`                   | No           | None                                                                                                                                                                                                                                                         | No             |
| `connection_unobserved`                | No           | Run `stendar connections refresh <connection ID>`, then run `stendar doctor` again.                                                                                                                                                                          | Yes            |
| `provider_unreachable`                 | Yes          | Check this machine's network, then run `stendar connections refresh <connection ID>`, then run `stendar doctor` again.                                                                                                                                       | Yes            |
| `snapshot_too_large`                   | Yes          | Send this report to support.                                                                                                                                                                                                                                 | No             |
| `observation_clock_uncertain`          | No           | The clock part gives the step.                                                                                                                                                                                                                               | No             |
| `credential_rejected`                  | Yes          | Run `stendar connections disconnect <connection ID>`, then `stendar connections add coinbase` with a new key.                                                                                                                                                | Yes            |
| `account_binding_mismatch`             | Yes          | Run `stendar connections disconnect <connection ID>`, then `stendar connections add coinbase` with a new key.                                                                                                                                                | Yes            |
| `provider_permission_missing`          | No           | Create a key with trade permission, then disconnect and run `stendar connections add coinbase` with it.                                                                                                                                                      | Yes            |
| `key_connected_with_transfer_override` | No           | Replace the key: create a key with only view and trade permission, on a dedicated portfolio. Then run `stendar connections disconnect <connection ID>` and `stendar connections add coinbase` with the new key.                                              | Yes            |
| `key_without_transfer`                 | No           | None                                                                                                                                                                                                                                                         | No             |
| `key_with_transfer`                    | No           | Replace the key: create a key with only view and trade permission, on a dedicated portfolio. Then run `stendar connections disconnect <connection ID>` and `stendar connections add coinbase` with the new key.                                              | Yes            |
| `key_transfer_unreported`              | No           | Check the key's permissions at the venue. If it can transfer, create a key with only view and trade permission, on a dedicated portfolio. Then run `stendar connections disconnect <connection ID>` and `stendar connections add coinbase` with the new key. | Yes            |
| `connection_requests_waiting`          | No           | Run `stendar connections requests`.                                                                                                                                                                                                                          | No             |

Each connection gets its own `connection` part. For a human, doctor also reports each key's permissions as the venue last reported them, in `key_permissions` parts. Their `state` names view, trade and transfer, such as `view-trade-no_transfer`, or `transfer_unreported` in place of the transfer word. Keys that cannot transfer share one `key_without_transfer` part for each `state`, with their `count`, so the report stays short. A key that can transfer gets its own `key_with_transfer` part, and a connector that does not report whether its key can transfer gets `key_transfer_unreported`. Neither blocks anything. The key's permissions are the limit that still holds if this machine is compromised, so doctor tells you where you can check them. A connection whose key you kept with `--accept-withdrawal-risk` also gets a `transfer_override` part, as the [Coinbase guide](/guides/coinbase/) explains. Waiting connection requests appear as one `pending_requests` part with their `count`.

### Messaging channel

| Cause                              | Needs action | Next step                                                                                                 | Needs a secret |
| ---------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------- | -------------- |
| `messaging_awaiting_start`         | No           | Open the link that `stendar messaging telegram connect` printed and tap Start, or run that command again. | Yes            |
| `messaging_awaiting_confirmation`  | No           | Run `stendar messaging telegram connect` again to confirm the Telegram account.                           | Yes            |
| `messaging_active`                 | No           | Run `stendar messaging status` to see the decision mode.                                                  | Yes            |
| `messaging_poll_stale`             | Yes          | Check this machine's network, then run `stendar doctor` again.                                            | Yes            |
| `messaging_clock_uncertain`        | No           | The clock part gives the step.                                                                            | No             |
| `messaging_conflict_second_poller` | Yes          | Revoke the bot token in `@BotFather`, then run `stendar messaging telegram token replace`.                | Yes            |
| `messaging_conflict_webhook_set`   | Yes          | Revoke the bot token in `@BotFather`, then run `stendar messaging telegram token replace`.                | Yes            |

An open messaging channel gets one part. Its `subjectLabel` holds the channel kind, followed by the decision mode once the channel is active and has decision settings. Its `ageSeconds` holds the seconds since the last successful poll. [Telegram decisions](/guides/telegram-decisions/) explains the channel.

### Relay

| Cause              | Needs action | Next step                                                                                                                                                                       | Needs a secret |
| ------------------ | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `relay_off`        | No           | None                                                                                                                                                                            | No             |
| `relay_idle`       | No           | None                                                                                                                                                                            | No             |
| `relay_connected`  | No           | None                                                                                                                                                                            | No             |
| `relay_connecting` | Yes          | Check this machine's network and the relay address that `stendar relay status` shows, then run `stendar doctor` again.                                                          | Yes            |
| `relay_refused`    | Yes          | Run `stendar relay status` to see why the relay refused the daemon. For an admission refusal, run `stendar relay enable` again with the relay shared secret or admission token. | Yes            |

The relay gets one part for a human. Once the relay is on, its `subjectLabel` holds the relay kind, `stendar-operated` or `user-operated`, and a `relay_refused` part holds the refusal code in lowercase in its `state`. `relay_idle` means the relay is on and the daemon holds no link to it, because no phone is paired and no pairing is in progress. [Approve from your phone](/guides/paired-phones/) explains the relay.

### Paired phone

| Cause                   | Needs action | Next step                                                                                                                                                                                                               | Needs a secret |
| ----------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `phone_contacted`       | No           | None                                                                                                                                                                                                                    | No             |
| `phone_never_contacted` | No           | Open the phone page on the phone while the relay is on. If it was paired on a browser whose storage was cleared, revoke it with `stendar relay devices revoke <channelId>` and pair it again with `stendar relay pair`. | Yes            |

Each paired phone gets its own part, with its channel ID in `subjectId` and its name in `subjectLabel`. Its `state` is `online` or `offline`, and its `ageSeconds` holds the seconds since the phone last reached the daemon. A phone that never reached the daemon has the state `never` and no `ageSeconds`. Doctor leaves `ageSeconds` out while the clock is uncertain.

### Phone page

| Cause                     | Needs action | Next step                                                                                                                                                   | Needs a secret |
| ------------------------- | ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `phone_page_matches`      | No           | None                                                                                                                                                        | No             |
| `phone_page_not_recorded` | No           | Compare the SHA-256 that `stendar relay check-page` prints with the phone page SHA-256 on the release page.                                                 | Yes            |
| `phone_page_changed`      | Yes          | Do not approve from the phone. Run `stendar relay check-page` to see both hashes, then run your own relay or wait until the relay serves the expected page. | Yes            |
| `phone_page_unreachable`  | Yes          | Run `stendar relay check-page` to see which page file could not be read, then check the relay.                                                              | Yes            |

While the relay is on, doctor reads the phone page files from the relay and compares their SHA-256 with the hash this release records, the same check that `stendar relay check-page` runs. The part's `subjectLabel` holds the relay kind. A build that records no hash, such as one you built yourself, gets `phone_page_not_recorded`. While the relay is off, doctor sends no request and shows no phone page part.

### Work that can still settle

| Cause                             | Needs action | Next step                    | Needs a secret |
| --------------------------------- | ------------ | ---------------------------- | -------------- |
| `actions_awaiting_reconciliation` | Yes          | Run `stendar actions list`.  | No             |
| `control_changes_waiting`         | No           | Run `stendar requests list`. | No             |

An emergency stop can leave orders at the venue. The `actions` count includes each action in your workspace that is still `executing` or has an unknown outcome recorded as `reconciliation_required`. Either can still settle. Doctor exits `5` while this count is positive, even for a working order and even without a stop. Check the action before placing another order.

The `control_changes_waiting` count covers pending requests assigned to you. Doctor excludes expired requests when it trusts the clock. Otherwise it counts requests still recorded as pending. Reading the report leaves requests and assignments unchanged. Both counts disappear at zero.

### Approval route

`stendar doctor` checks whether the global route sends financial proposals to the person logged in. `route_missing` can mean there is no global route or that it names someone else. A route for one category of control changes cannot deliver financial proposals.

Only the [installation owner](#installation-owner) can change the route. Before following the step below, confirm that the owner should receive proposals. `--primary self` makes the person running the command the primary reviewer.

| Cause           | Needs action | Next step                                       | Needs a secret |
| --------------- | ------------ | ----------------------------------------------- | -------------- |
| `route_set`     | No           | None                                            | No             |
| `route_missing` | Yes          | Run `stendar routes set global --primary self`. | Yes            |

`stendar proposals list` shows proposals assigned to you. If an action reports `approval_destination_unavailable`, it can wait without an assigned reviewer. Once the global route is available, follow the `stendar proposals retry-routing <actionId>` instruction for that action.

### Off-host approvals

| Cause                        | Needs action | Next step                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Needs a secret |
| ---------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| `no_off_host_approval_route` | Yes          | No off-host approval route. Decide waiting proposals at the terminal before they expire. To approve away from the terminal, set up a watched client with `sudo stendar mcp setup <client> --for-user <agent-user> --watched --ssh <agent-user>@<host>`, connect Telegram with `stendar messaging telegram connect` and allow approvals there with `stendar messaging telegram decisions --mode approve-and-reject --cap <usd>`, or pair a phone with `stendar relay pair`, register a passkey on it, and allow approvals with `stendar relay devices decisions <channelId> --mode approve-and-reject --cap <usd>`. | Yes            |

On a system install, doctor checks for a [place to decide away from the server's terminal](/guides/headless-server/). An unrevoked, unexpired credential with `actions:approve-on-card` counts while its card approvals are on and have not ended. So does an active Telegram channel in `approve-and-reject` mode with no conflict. A paired phone also needs a registered passkey and an enabled relay. While the daemon's clock is untrusted and an agent's card approvals are on, doctor cannot tell whether they have ended, so it omits the off-host warning. You can decide a proposal assigned to you with `stendar proposals decide <actionId>` over SSH. Your agent does not see this warning.

### Agent card approvals

| Cause                          | Needs action | Next step | Needs a secret |
| ------------------------------ | ------------ | --------- | -------------- |
| `agent_card_approvals_on`      | No           | None      | No             |
| `agent_card_approvals_off`     | No           | None      | No             |
| `agent_card_approvals_ended`   | No           | None      | No             |
| `agent_card_approvals_unknown` | No           | None      | No             |

Each unrevoked, unexpired credential with `actions:approve-on-card` gets an `agent_card_approvals` part. `subjectId` is the credential ID, and `subjectLabel` names the agent and its setting: on or off, its own cap per card, and its end time. An ended setting decides nothing, the same as off. While the daemon's clock is untrusted, a setting that is on shows as `agent_card_approvals_unknown`, with the label saying it is paused until the clock is trusted, because doctor cannot tell whether its end time has passed and no card can approve until then. Change the setting with `stendar credential card-approvals <credentialId>`, as [approve on a card](/guides/mcp/#approve-on-a-card) describes. Only a human sees this part.

### Emergency stop

Before following a resume step, log in as the [installation owner](#installation-owner). You also need [resume authority for the stopped scope](/guides/financial-controls/#resume-trading).

| Cause                   | Needs action | Next step                                                                                                        | Needs a secret |
| ----------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------- | -------------- |
| `stop_by_human`         | No           | Run `stendar emergency resume --scope <scope>` when you want work to continue.                                   | No             |
| `stop_by_agent`         | Yes          | Run `stendar emergency resume --scope <scope>` when you want work to continue.                                   | No             |
| `stop_by_automation`    | Yes          | Run `stendar emergency resume --scope <scope>` when you want work to continue.                                   | No             |
| `stop_unreadable`       | Yes          | Run `stendar emergency stop --scope <scope>` to record the stop again. Resume it when you want work to continue. | No             |
| `stop_scope_unreadable` | Yes          | None                                                                                                             | No             |

Each active [emergency stop](/guides/financial-controls/#emergency-stop-and-resume) gets an `emergency_stop` part with the state `stopped`. `subjectId` holds the stop's scope, such as `global`, `workspace:<id>`, `connector:<bindingId>`, or `self:agent:<principalId>`, and doctor fills `<scope>` in the step with it. The cause says who placed the stop: a human, an agent, or an automation. Doctor never names who placed it. A stop is a deliberate state, so a stop you placed needs no action. A stop that an agent or an automation placed needs the owner's attention.

`stop_unreadable` names a scope whose stop Stendar cannot read in full. The state is `stopped` when Stendar still knows that the scope is stopped, and `unreadable` when it cannot tell. Either way nothing the stop covers starts. With `stop_scope_unreadable`, the scope itself cannot be read, so nothing starts at all until the product database is repaired.

### Restart hold

| Cause             | Needs action | Next step                                                          | Needs a secret |
| ----------------- | ------------ | ------------------------------------------------------------------ | -------------- |
| `restart_hold_on` | No           | Run `stendar restart-hold set --off` when you want work to resume. | No             |

While the [restart hold](/guides/financial-controls/#hold-work-across-restarts) is on, doctor shows a `restart_hold` part with the state `on`. The hold is a deliberate state, so it needs no action. Turn it off when you want unstarted work to advance after a restart again. Only a human sees this part.

### Records of amounts under limits

| Cause                     | Needs action | Next step                                               | Needs a secret |
| ------------------------- | ------------ | ------------------------------------------------------- | -------------- |
| `limit_record_unreadable` | Yes          | Run `stendar actions list` to see the orders that wait. | No             |

Stendar adds up what your orders hold and use under each limit from its stored records. While it cannot read one of them, no total can be trusted, so an order that counts toward any limit waits with the blocker `LIMITS_UNREADABLE` until the record can be read again. It ends when its plan or your approval runs out first. A proposal that asks for your approval says that the order would wait, and an approval you give still counts while it is valid. Orders that count toward no limit, cancellations, and emergency stops go on as usual.

Doctor shows one `limit_record` part with the state `unreadable` for each such record. `subjectId` names its table and row, and `subjectLabel` names the action when Stendar can still read it. Only a human sees this part.

### Parts not shown

| Kind                                                 | Next step                                                            | Needs a secret |
| ---------------------------------------------------- | -------------------------------------------------------------------- | -------------- |
| `emergency_stop`                                     | Run `stendar emergency list` to see every emergency stop.            | No             |
| `connection`, `key_permissions`, `transfer_override` | Run `stendar connections list` to see every connection.              | No             |
| `actions`                                            | Run `stendar actions list`.                                          | No             |
| `pending_requests` for control changes               | Run `stendar requests list`.                                         | No             |
| `pending_requests` for connections                   | Run `stendar connections requests`.                                  | No             |
| `agent_card_approvals`                               | Run `stendar credential list` to see card approvals for every agent. | No             |
| `messaging_channel`                                  | Run `stendar messaging status` to see every messaging channel.       | No             |
| `relay`                                              | Run `stendar relay status` to see the relay.                         | No             |
| `paired_phone`                                       | Run `stendar relay devices list` to see every paired phone.          | No             |
| Any other kind                                       | None                                                                 | No             |

The daemon's part of the report holds at most 256 parts and 64 KiB. When its parts would not fit, doctor gives each source of parts the same budget, the largest that fits. Within that budget a source keeps its parts that need action before the others, and the kept parts stay in the source's own order. For each kind with parts left out, doctor adds one part with the cause `not_shown` and the state `not_shown`. `count` says how many parts of that kind it left out. The part needs action when any part it counts needs action. When the kind has a step in the table above, the part's next step names the command that lists them all. An agent's view counts only the parts that the agent may see.

## What your agent sees

An agent reads its own doctor view with `stendar_query` of `doctor.read`. It needs no extra grant. The view has only the daemon parts that the agent's scopes allow. An agent with `actions:read` sees only its own outstanding actions. Without that scope, the count is absent. An agent without `connections:read` sees no connection parts. The agent view never includes host checks, messaging channels, approval routes, waiting requests, the transfer override part, or the restart hold. An agent sees only the emergency stops that `authority.emergency.list` shows it, without the step that resumes them. It always ends with the same line: "Some parts are visible only to a human. A human runs `stendar doctor` to see them."

When your agent's MCP server cannot reach the daemon, it returns the `runtime_unreachable` blocker with one next step for you. The blocker carries the daemon's run state, except when the daemon never published a trust record. The blocker never says why a start failed. Run `stendar doctor` yourself to see that reason. [Fix an adapter blocker](/guides/mcp/#fix-an-adapter-blocker) lists every blocker and its next step.

An agent relays your next steps. It never asks for your login passphrase, your unlock passphrase, or a key.

## Check what the daemon answered an agent

When an agent says that Stendar refused it, read the call record. The daemon writes one line to `calls.jsonl` in the state directory for each call that an authenticated client sends to describe an operation, invoke one, query, recover a record, or wait on a record. On a system service install the file is `/var/lib/stendar/calls.jsonl` and belongs to the `stendar` account, so read it with `sudo`.

```bash
tail ~/.local/state/stendar/calls.jsonl
```

Each line is a JSON object. Its `timestamp` is when the daemon wrote the line. That is when the call ended, except for a line of held waits, which the daemon writes up to about a minute after the latest of those waits ended. Its `context` holds:

- `facility`: `describe`, `invoke`, `query`, `recover`, or `wait`.
- `operation`: the operation the call named, or `recordType` and `recordId` for a wait. A request whose body is JSON but not a valid request names neither.
- `principalKind` and `principalId`: `human` with your human ID, or `agent` or `automation` with the agent's principal ID.
- `outcome`: `ok` for an answered call, `accepted` when the daemon accepted a durable operation and went on with it, `described` for a describe, `changed` or `wait-ended` for a wait that saw the record change or reached its time limit, and `recovered` or `record-unknown` for a recovery. A refusal holds its code. When the operation itself refused, the code is the reason it gave, such as `rail_not_allowed_in_lineage` or `EXECUTION_BINDING_UNKNOWN`, or else its result, such as `forbidden` or `not_stopped`. An audit read that the operation refused, for example for a cursor it cannot use, is written as `rejected`. An operation refusal whose code would read as one of the other outcomes here is written as `refused`. When the daemon refused the request itself, the code is one such as `MISSING_SCOPE`, `OPERATION_UNAVAILABLE`, `INPUT_INVALID`, `OUTPUT_INVALID`, or `MALFORMED_FRAME`. `client-closed` means the client left before a wait ended. `failed` means the daemon could not produce an answer.
- `durationMs`: the milliseconds from the request to the end of the call.
- `clientReceived`: the protocol error the daemon sent the client in place of the call's own answer. `REQUEST_TIMEOUT` means the daemon answered before the call ended, because the call passed the handler deadline or the connection stalled. `MALFORMED_RESPONSE` means the answer was larger than the response limit, or the daemon could not produce one. The `outcome` still says how the call ended, so an order whose client saw an error can show `accepted`. A `failed` line without this field means the daemon sent the client nothing, because the client had left or the daemon was stopping.
- `requestId` and `traceId`: the call's request ID and trace ID, when the request or the daemon's result has them.
- `folded`: how many other waits on the same record by the same principal this line stands for. A client that waits for a decision asks again each second. So the daemon writes the first `wait-ended` line for a principal and record at once, holds the `wait-ended` answers that follow for a minute, and then writes the latest of them with the count of the others. A client that keeps waiting gets one such line a minute. Any other outcome for that principal and record, and a wait whose client received an error, ends the minute early: the daemon writes the held line first, then the new call on its own line. When more than 256 principal and record pairs have an open minute, the daemon ends the oldest minute early and writes its held line, if it has one.

A line never holds the call's input, its output apart from a refusal's code, or a secret. Every value in it is an identifier, a code, or a number, and the daemon log's redaction of secret-shaped values runs over each line. The record leaves out liveness checks, capability lists, login and enrollment, and `RATE_LIMITED` answers. It also leaves out requests that the credential check refuses and requests refused before it, such as a body that is too large or is not JSON, because the daemon does not know who sent them. So a flood of refused requests cannot push the calls out of the file.

Only your OS account can read the file. When the next line would take it past 1 MiB, the daemon moves it to `calls.previous.jsonl`, replacing the older one, and starts a new `calls.jsonl`. One line takes about 350 bytes, so the two files keep between about 3,000 and 6,000 calls. A failed write to the file does not change or delay the answer the client receives, and the daemon log names each kind of failure once while the daemon runs. When a write stops partway, for example on a full disk, the next line starts on a new line, so only the cut line cannot be read. Lines and held waits that the daemon has not written when it stops are lost. `stendar diagnostics clear` deletes both files. The support bundle does not include them. Read the lines yourself, and send support only the ones you choose.

## Share the report with support

1. Run `stendar doctor`.
2. Review the whole report before you send it. Doctor leaves out names, labels you chose, account identifiers, balances, the host name, secrets, and file paths. Under WSL it includes the Linux user, so that support can compare it with your `wsl.exe -u` entry. No redaction catches every leak, so read it yourself.
3. Email the reviewed report to [support@stendar.com](mailto:support@stendar.com).

To save the report to a file, redirect stdout:

```bash
stendar doctor > doctor-report.json
```

The login passphrase prompt and the stderr lines still appear in your terminal.

### Write a support bundle

For a bug report, a support bundle holds more than the doctor report:

```bash
stendar support-bundle ~/stendar-support-bundle.json
```

The command writes one new file that only your OS account can read, and never replaces an existing file. Under WSL, a file on a Windows drive mount such as `/mnt/c` takes that drive's permissions instead. On a system service install, the daemon log belongs to the `stendar` account, so the command run as you holds no log lines. Run `sudo stendar support-bundle ~/stendar-support-bundle.json` to include them, then `sudo chown "$USER" ~/stendar-support-bundle.json`, because a file written under `sudo` belongs to root. The file holds:

- The Stendar version and the platform: the OS, the architecture, the kernel release, the Node version, and whether it runs under WSL.
- The `stendar doctor` report, without its `remote_token` parts, so the file names no remote agent or its credential. When the daemon answers, the command logs in the way doctor does.
- The newest 200 daemon log lines, after the same redaction the daemon log uses. Directory paths become `<state>`, `<config>`, and `<home>`, also inside a `file://` URL. A Windows path matches in any letter case and with either slash. When the log file cannot be read, such as when it is a link, is not a regular file, or another account owns it, the file holds the error code instead of log lines, and the rest of the bundle is still written. When Stendar cannot locate the installation, such as when the recorded install profile cannot be read, the file names that reason instead of log lines. Fix that first, as the `profile_record_unreadable` row above says, so the bundle can hold the log.
- The event types and times of the newest 50 audit records, without amounts, addresses, or account identifiers. It reads at most the oldest 5,000 audit records, so in a larger audit log they are the last 50 of those, and stderr says so. When the daemon is down, the login is refused, or Stendar cannot locate the installation, the file says so instead.

Stderr names the file, says what it holds, and says that Stendar sent nothing. Read the file, then email it to support@stendar.com if you choose to. Stendar has no command that sends a report for you, and no telemetry, crash reporting, or upload.

## Get help

- **Questions.** Ask in [GitHub Discussions Q&A](https://github.com/StendarCorp/Stendar/discussions/categories/q-a) or email [support@stendar.com](mailto:support@stendar.com). Discussions are public, so never post a passphrase, a recovery code, an API key, a bot token, an agent credential, or an account identifier.
- **Bugs.** Open a [GitHub issue](https://github.com/StendarCorp/Stendar/issues/new/choose) from one of the issue templates. Give the steps that reproduce the bug and the output of `stendar --version`. Keep full reports and support bundles private. Share only a reviewed excerpt with secrets and account identifiers removed. You can [send a reviewed report to support](#share-the-report-with-support) by email.
- **Security vulnerabilities.** Report them privately, as [Report a vulnerability](/guides/security/#report-a-vulnerability) describes. Do not open a public issue.
