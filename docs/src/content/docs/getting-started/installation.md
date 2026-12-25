---
title: Installation
description: Supported platforms, where Stendar stores files, how the daemon runs, and how to move to a new build or uninstall.
sidebar:
  order: 2
---

[Quick start](/getting-started/) walks through the install. This page explains what each step leaves on your machine and what to expect afterwards.

## Supported platforms

The beta supports linux-x64 with glibc:

- Ubuntu 24.04 LTS and Debian 13, natively.
- Ubuntu 24.04 in WSL 2 on Windows 11.

Other glibc distributions may work, with no support promise. WSL 1, linux-arm64, and native Windows are not supported. macOS support is coming soon.

## What the attestation proves

Each release tarball has a GitHub build attestation. `gh attestation verify` checks that the file matches the artifact named in the attestation and identifies the signing workflow and source commit. Use the commit linked from the release page to inspect or rebuild the source. Review the [software risks](https://github.com/StendarCorp/Stendar#risks) before connecting an account.

Each release also has an `install.sh` with its own attestation. The script holds the SHA-256 of the release tarball and refuses any other tarball. Verifying the script therefore also pins the tarball it installs. [Install with one command](/getting-started/#install-with-one-command) shows how to run and check it.

GitHub Actions builds and publishes nightly prereleases. The stable release workflow accepts a commit that already passed a nightly build. The `.sha256` file beside each tarball lets you check the download with `sha256sum --check`. Use the attestation to check who built it.

## What the install writes

`stendar install` writes only these paths, and needs no root:

| Path                                        | What it holds                                                                                                                                                                                                            |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `~/.local/share/stendar/releases/<version>` | The release: the `stendar` program with Node, the CLI, the daemon and the MCP server built in, its two compiled addons in `lib/`, `LICENSE`, `LICENSE-ADDITIONAL-PERMISSION`, `THIRD_PARTY_NOTICES.txt`, and `README.md` |
| `~/.local/share/stendar/current`            | A link to the installed release                                                                                                                                                                                          |
| `~/.local/bin/stendar`                      | A link to the `stendar` program under `current`                                                                                                                                                                          |
| `~/.local/bin/stendar-mcp-http`             | A link to the `stendar-mcp-http` command under `current`, for an agent that runs elsewhere                                                                                                                               |
| `~/.local/bin/stendar-mcp-stdio`            | A link to the `stendar-mcp-stdio` command under `current`                                                                                                                                                                |

The release holds one executable, `bin/stendar`, which carries the Node runtime and every line of Stendar's own code inside it. `bin/stendar-mcp-http` and `bin/stendar-mcp-stdio` are links to that one file. Beside it, `lib/` holds the two compiled addons that the program loads from disk: the SQLite engine and the account check. Each command, the daemon it starts, and the MCP servers all run from that one file, so the computer needs no Node of its own and the release ships no JavaScript to read or replace.

`stendar install` copies only those files. It refuses with `not-a-release` when one is missing or is not what the release ships there: a regular file, one of the two command links to `stendar`, or the `bin` and `lib` folders. It fails with `INSTALL_FAILED`, and leaves no partial release, when a shipped file belongs to another user than the unpacked release folder. Each installed file gets a fixed mode: `0755` for the program and `0644` for the rest.

`LICENSE` holds the GNU Affero General Public License, version 3 only (AGPL-3.0-only), that covers Stendar. `LICENSE-ADDITIONAL-PERMISSION` holds an additional permission under its section 7: a program that uses Stendar only through the MCP server, the `stendar` command, or the documented local client protocol may be licensed on any terms. `stendar --version` prints where both files are. `THIRD_PARTY_NOTICES.txt` holds the licences of the bundled third-party software. It includes the licences of the code compiled into the bundled SQLite module. This documentation site lists the licences of the code it ships in [third-party-notices.txt](/third-party-notices.txt). `README.md` is the readme of the source commit this release was built from, with the install steps, the help, and the risks.

`XDG_DATA_HOME` replaces `~/.local/share` when you set it. Setup and the daemon then write your data:

| Path                     | What it holds                                                                                                       |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `~/.local/state/stendar` | The daemon's state, including the audit log, the books, the daemon log, and the call record                         |
| `~/.config/stendar`      | The installation's configuration, the encrypted secret file, and the agent credential files in `agent-credentials/` |

`XDG_STATE_HOME` and `XDG_CONFIG_HOME` replace `~/.local/state` and `~/.config`. `STENDAR_LOCAL_RUNTIME_STATE_DIR` and `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` set either directory directly, as an absolute path. Keep both in the Linux file system. Setup and `stendar daemon start` refuse a directory on a Windows drive mount such as `/mnt/c`, because those mounts cannot keep files owner-only.

A `stendar` command or daemon that you run from a source checkout, rather than from an installed release, uses `~/.local/state/stendar-dev` and `~/.config/stendar-dev` instead, so it keeps apart from the data of the installed release. A build is an installed release when it is the single executable that a release tarball ships, which carries its release stamp inside it. The two variables above still set the directories of either build, and a system install, which every `stendar` command on the computer uses, comes before both. From a source checkout, `stendar mcp setup` and `stendar mcp remote` refuse unless both builds resolve the same config directory, state directory and socket, such as when you set both `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` and `STENDAR_LOCAL_RUNTIME_STATE_DIR`, because the entries and services they write start the installed release. `stendar uninstall` removes the installed release from either build, so it checks that release's daemon first.

`stendar mcp setup <client>` also adds the `stendar` entry to the AI client's own configuration. It runs `claude mcp add` for Claude Code and `codex mcp add` for Codex, which write `~/.claude.json` and `~/.codex/config.toml`. For Cursor it writes `~/.cursor/mcp.json`. When they are missing, it creates `~/.cursor` with mode 0700 and the file with mode 0600. It keeps the old file as `mcp.json.stendar-backup` beside it, or beside the file the link names when `mcp.json` is a symbolic link. [What the setup command changes](/guides/mcp/#what-the-setup-command-changes) gives the details.

The release sends nothing to Stendar Corp. unless you turn on the Stendar-operated relay for a [paired phone](/guides/paired-phones/), which forwards end-to-end encrypted traffic that it cannot read and sees connection metadata such as IP addresses. It has no telemetry, crash upload, update check, or diagnostic submission. When you want help, run `stendar support-bundle <file>`, read the file it writes, and email it to support@stendar.com if you choose to. [Troubleshooting](/guides/troubleshooting/#share-the-report-with-support) describes what the file holds.

## A headless Linux server

On a headless Linux server where you have root, such as a VPS, install Stendar as a system service instead. The daemon then runs under systemd as its own `stendar` account, so an agent that runs as another account cannot read Stendar's files. [Run Stendar on a headless Linux server](/guides/headless-server/) walks through the setup, the places to decide away from the server, and what the hosting company can read. This section lists what the install writes and how the service behaves. The system service profile needs linux-x64 with glibc and systemd 251 or later, as on Ubuntu 24.04 and Debian 13. It refuses WSL.

```sh
sudo ./stendar-<version>/bin/stendar install --system
sudo stendar setup --system
```

`stendar install --system` creates the `stendar` system account and the `stendar-clients` group, and writes these paths. It enables nothing until setup.

| Path                                                                                            | Owner and mode                             | What it holds                                                                                |
| ----------------------------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------- |
| `/opt/stendar/releases/<version>`, `/opt/stendar/current`                                       | root, writable by root only                | The release                                                                                  |
| `/usr/local/bin/stendar`, `/usr/local/bin/stendar-mcp-stdio`, `/usr/local/bin/stendar-mcp-http` | root                                       | Links to the commands under `current`                                                        |
| `/etc/stendar`                                                                                  | `stendar`, `0700`                          | The configuration and the encrypted secret file                                              |
| `/var/lib/stendar`                                                                              | `stendar`, `0700`                          | The daemon's state, including the audit log, the daemon log, and the call record             |
| `/run/stendar`                                                                                  | `stendar`, group `stendar-clients`, `0750` | The socket, and copies of the trust record and the enrollment record, while the service runs |
| `/etc/systemd/system/stendar.service`                                                           | root                                       | The service unit                                                                             |
| `/etc/credstore.encrypted/stendar.unlock-key`                                                   | root, `0600`                               | The unlock key that systemd-creds sealed, when the service starts unattended                 |

`stendar setup --system` runs the setup ceremony at your terminal, then enables and starts `stendar.service`. While a system install exists, `stendar` and `stendar-mcp-stdio` ignore the state and config directory variables. They connect only to the socket in `/run/stendar`, and refuse it unless the `stendar` account owns it. To run human commands from your own account, add it to the `stendar-clients` group.

Setup asks how the service unlocks custody after a restart, and preselects unattended start. `--unlock-source unattended` or `--unlock-source passphrase` answers without the question.

- **Unattended start.** Setup makes a random 32-byte unlock key, uses it in place of an unlock passphrase, and seals it with `systemd-creds encrypt --with-key=auto` into `/etc/credstore.encrypted`. systemd decrypts it for the service at each start, so Stendar comes back by itself after a reboot, a crash or `systemctl restart`. With a TPM2, `--with-key=auto` seals the key to the TPM2 and the host key together. Without one, it uses only the host key in `/var/lib/systemd/credential.secret`, which only root can read, so anyone with root or a copy of the disk can open custody.
- **Passphrase at each start.** The service starts at boot but waits locked. While locked, it opens no secret, starts no channel and sends nothing, and AI clients get `runtime_locked`. Run `sudo stendar daemon unlock` and type the unlock passphrase at the terminal. It refuses a piped passphrase. It hands the passphrase to systemd as a credential in `/run/credstore` that only root can read, restarts the service, and removes the credential once the service is ready. A wrong passphrase leaves the service locked again.

Neither source proves who you are or decides anything. `sudo stendar daemon start` starts a stopped service and reads no secret, and `sudo stendar daemon stop` stops it. `stendar daemon status` reports its state and whether it is locked. The service writes the daemon log to `/var/lib/stendar/daemon-stderr.log`. The journal gets only systemd's start, stop and failure lines. `stendar doctor` reports the `system` profile, the service state and the unlock source.

Run each agent as its own OS account, outside `sudo`, `wheel`, `adm`, `docker` and `lxd`. Give it a credential with `sudo stendar mcp setup <client> --for-user <account>`. Setup then works like this:

- It adds the account to `stendar-clients` and writes the credential to `~/.config/stendar/agent-credentials/<name>.credential` in that account's home, owned by the account and readable by it alone.
- It refuses root and the `stendar` account.
- It refuses an account in one of those groups, since an agent running as it can become root, unless you add `--accept-privileged-account`.
- It asks whether a person watches the client. `--ssh <agent-user>@<host>` prints entries for a client on another computer, as [Connect an AI client](/guides/mcp/#on-a-system-service) explains.
- It prints the entry for the agent's client and changes no AI client file, because the client belongs to another account.

Start the MCP server as the agent's account, never with `sudo -u stendar`, which would give the agent the service's files. For an agent that runs on another platform, such as a hosted bot, `sudo stendar mcp remote add <name> --for-user <account>` gives the account a token for `stendar-mcp-http`, as the [remote agents guide](/guides/remote-agents/) explains.

The daemon reads which account opened each connection to its socket from the kernel, with `SO_PEERCRED`, and refuses a credential that a different account presents. The audit log records the account number and name each agent credential is bound to when it is issued, and each refusal with the account number that connected. This proves the account, not the program: any program the account runs can use its credential, and root can act as any account. `stendar doctor` warns when an account in `stendar-clients` is root, is in one of those groups, or can read anything under `/etc/stendar` or `/var/lib/stendar`.

On a computer that runs the service, `stendar install` without `--system` refuses, because every `stendar` command there uses the service. `sudo stendar uninstall --system` stops and disables the service. It removes the unit, the release and the launcher links. It keeps `/etc/stendar`, `/var/lib/stendar`, the sealed unlock key, the `stendar` account and the `stendar-clients` group. A newer build is a fresh install here too, as [Move to a new build](/guides/headless-server/#move-to-a-new-build) in the headless server guide explains.

`sudo stendar install --system` refuses, and changes nothing, in these cases:

- With `service-running` while the service runs. Stop it with `sudo stendar daemon stop` first.
- With `service-unsettled` while systemd reports a unit state that does not show whether the service runs, such as `activating`. Run `sudo stendar daemon stop`, then run the command again. `sudo stendar uninstall --system` refuses the same way when the service does not settle after its stop.
- With `daemon-lock-held` while a daemon runs outside the service, such as one that an earlier `sudo stendar setup --system` left running. The message gives the `sudo fuser` command that finds its process. `sudo stendar uninstall --system` refuses in the same case.
- With `daemon-lock-unreadable` when it cannot tell whether such a daemon runs, for example because the daemon lock file is a link. The message says how to clear it. `sudo stendar uninstall --system` refuses in the same case.
- With `socket-in-use` while a program outside the service answers on its socket, and with `socket-unsettled` when Stendar cannot tell whether one does. The message gives the `sudo fuser` command that finds the program. `sudo stendar uninstall --system` refuses in the same cases.
- With `kept-data-unknown`, `older-version` or `upgrade-unavailable`, as `stendar install` does, when another build set up the kept state in `/var/lib/stendar`, as `/etc/stendar/setup-release.json` records, or when that record is missing, unreadable, or names another state directory. With no database in `/var/lib/stendar`, it still refuses when that record names another build or cannot be read. [Move to a new build](/guides/headless-server/#move-to-a-new-build) moves the old data aside.
- With `daemon-starting` while a command that has not exited is starting a daemon in `/var/lib/stendar`, and with `start-lock-unavailable` when that directory exists and it cannot take the daemon start lock there. `sudo stendar uninstall --system` refuses in the same cases.

<span id="an-ai-agents-own-computer"></span>

## The agent's own computer

Some agents run on a computer of their own, such as Grok Bot's cloud computer. When you install Stendar there, the agent shares Stendar's OS account and may have sudo, so Stendar cannot keep its files away from that agent. On Linux, the agent's own computer profile tells you so and sets the defaults that still help:

```sh
stendar setup --profile agent-computer
```

On a fresh install at a terminal, when setup sees an environment variable that an AI client sets and no profile is recorded yet, it also asks once whether an agent controls this computer. Enter keeps the same-user profile, and `yes` picks this one. Setup describes the risks of sharing the agent's computer and asks you to type `yes` to continue. These are the practical limits of this profile.

- With the default policy, an eligible proposal waits for you unless a standing authorization covers it. If you change policy to allow an order directly, that order can run within your live trading limits. Stendar records the decision.
- A hostile agent, one that follows injected instructions and knows Stendar, is not stopped. It shares this OS account and may have sudo. It can read and rewrite `product.sqlite`, including your standing authorizations, the audit log and this profile setting, read every agent credential, run any `stendar` command, and replace the launcher to catch a passphrase.
- The provider that runs this computer can read everything on it.
- The only hard limit is at the venue. A trade-only Coinbase key that cannot transfer, on a portfolio that holds only what you accept losing, caps the loss. Nothing on this computer can raise that cap.

Setup records the profile in `install-profile.json` in the config directory. On a fresh install, it records the state directory `~/stendar/state` there too, because some agent computers, such as Grok Bot's, drop `~/.local/state` when they update. An install that already has state keeps its directory. `STENDAR_LOCAL_RUNTIME_STATE_DIR` still wins over the recorded directory, and setup refuses to change the profile while it is set. On this profile:

- `stendar mcp setup` sets up every new client as unattended, so no credential holds `actions:approve-on-card`. It refuses `--watched` and that scope.
- `stendar mcp setup` also gives each new credential `messaging:read`, so the agent can run the status commands in [Let the agent read status](/guides/agent-computer/#let-the-agent-read-status) without the login passphrase.
- `stendar proposals decide --approve` and `stendar proposals review` print a warning before they read the login passphrase: ask the agent for a sensitive handoff, such as during Grok Bot's Take control, and know that an agent sharing the account could have replaced the launcher. The usual terminal rule then applies, so a piped passphrase is refused.
- `stendar connections add coinbase` adds advice not to sign in to Coinbase in the computer's browser, where the agent could use the session to create its own key.
- Setup offers no stored unlock. You type the unlock passphrase at each start.
- On a fresh install the default policy asks for approval. If no standing authorization covers the proposal, decide it at a terminal you control or through a configured channel such as [Telegram](/guides/telegram-decisions/) before it expires.

`stendar doctor` reports the `agent-computer` profile first, with the state directory relative to your home, and repeats the four statements in short form. `stendar setup --profile same-user` switches back in one step and keeps the state where it is. It asks you to type `yes` at the terminal first, because a client that `stendar mcp setup` sets up after the switch can hold `actions:approve-on-card`. `stendar setup --profile agent-computer` on an enrolled install switches to this profile the same way. Credentials issued before the switch keep their scopes, so run `stendar credential list` and then `stendar mcp setup` again for each client. `stendar credential issue` and `stendar mcp remote add` warn when they grant `actions:approve-on-card` on this profile.

[Run Stendar on an agent's own computer](/guides/agent-computer/) walks through this profile on Grok Bot's computer, including what its updates and resets do and how to repair the install.

<span id="live-trading-in-the-alpha"></span>

## Live trading in the beta

The beta supports market orders on Coinbase Advanced Trade once you enable live trading for a connection. A live limit order plan returns `ORDER_TYPE_PAUSED`. A paper trade plan returns `PAPER_UNAVAILABLE`. See the [live trading controls guide](/guides/live-controls/) for setup, order planning, and limits.

## The two passphrases

Setup asks for two secrets, and they must differ:

- The **unlock passphrase** decrypts the stored secrets each time the daemon starts. It proves nothing about you and never decides a proposal or a control change. `stendar daemon start` asks for it and hands it to the daemon over an inherited file descriptor, never through an argument or an environment variable.
- The **login passphrase** proves that you are the human. Commands that read your account or decide something ask for it.

Never give either passphrase to an agent, and run any command that asks for one yourself in a terminal you opened. The [Security model](/guides/security/) says what an agent on your OS account can still do.

The beta has no way to recover a forgotten unlock passphrase. Without it the daemon cannot decrypt its secrets, so you start again with fresh data and lose the beta install's audit log and books.

## When the daemon stops

Outside the [system service profile](#a-headless-linux-server), the beta has no autostart. The daemon runs until one of these:

- `stendar daemon stop`
- a reboot or a shutdown
- a fatal error
- under WSL, `wsl --shutdown`, a WSL update, or a Windows restart

Closing the terminal that started the daemon does not stop it. Logging out of a Linux desktop session has not been tested with the beta yet. Run `stendar daemon start` again after any of these, and type the unlock passphrase once.

While the daemon is down, nothing in Stendar runs. AI clients get a `runtime_unreachable` result whose next step names the command to run, such as `stendar daemon start`. Standing authorizations do not run, approvals wait, and messaging channels stop sending and reading messages. A daemon that crashed stays down until you start it.

## Sleep pauses the daemon

Sleep pauses the daemon. It does not stop it, and you do not start it again after resume. Stendar does not keep the machine awake, and a Linux process inside WSL cannot keep Windows awake.

After resume the daemon can treat its clock as uncertain for about a minute, and then it recovers without you. A channel decision whose expiry passes while the machine sleeps fails closed, and a tap made while the machine slept decides nothing. [Telegram decisions](/guides/telegram-decisions/#sleep-and-restart) describes what the channel sends after a wake. If you want channel approvals around the clock, set the machine not to sleep.

## Keep WSL running

WSL can stop a distribution after it goes idle with no Windows program using it. If it does, the daemon stops with it. WSL does not promise that a running daemon keeps the distribution from going idle. To keep it running, update WSL with `wsl --update`, add the setting below to `%USERPROFILE%\.wslconfig`, and run `wsl --shutdown`:

```ini
[general]
instanceIdleTimeout=-1
```

The setting has a cost. Every WSL distribution, not only the one that runs Stendar, stays running and keeps its memory until `wsl --shutdown` or a Windows restart. The setting needs WSL 2.5.4 or later, and older releases ignore it, which is why you update first. WSL 2.3.26 ignored it in testing, and WSL 3.0.5 honored it. Setup prints the setting under WSL and says to update when your WSL is older. `stendar doctor` reports whether `.wslconfig` sets it and whether your WSL version honors it.

<span id="move-to-a-new-alpha-build"></span>

## Move to a new beta build

Each new beta build is a fresh install with fresh data, because `stendar install` does not upgrade an install in place. Set the old data aside to keep it for reference. `stendar install` refuses to replace one installed beta build with another. Install and uninstall each hold `~/.stendar-install.lock` while they work, so a second one started at the same time refuses with `in-progress` and changes nothing.

When `stendar daemon start` fails with `migration_blocked` on the version you already installed, follow [Start over on the same version](#start-over-on-the-same-version) instead.

To move to a new beta build:

1. Settle or cancel any open Coinbase orders, and wait for any action you started to finish.
2. Stop the daemon and uninstall:

   ```sh
   stendar daemon stop
   stendar uninstall
   ```

3. Install the new release and move the old data aside, so that the new build starts fresh and you keep the old files until you no longer need them.

   When you set `STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE`, do not run the command below. It moves only the two directories, and a secret file kept anywhere else stays where it is. Move the data by hand instead, as steps 2 and 3 of [Start over on the same version](#start-over-on-the-same-version) describe, then run `./stendar-<version>/bin/stendar install` from the unpacked release, without `--set-aside-old-data`.

   Otherwise, run this from the unpacked new release:

   ```sh
   ./stendar-<version>/bin/stendar install --set-aside-old-data
   ```

   It moves the state directory and the config directory to siblings whose names end in `-old`, such as `~/.config/stendar-old`, or `-old-2` when that name is taken. It keeps every file and reports each move on stderr as it makes it. It lists the moves under `setAside`, each with its `directory`, `from` and `to`, and then installs as a fresh install. When the state holds no database, it moves the config directory aside even when this build set it up. When state that this build set up is there, it moves nothing and repairs the install as plain `stendar install` does.

   It refuses, and moves nothing, while the old daemon runs or starts, with the refusals that [Uninstall](#uninstall) lists for `stendar install`. It moves the config directory first and the state directory last. When it cannot move the state directory, it moves the config directory back, changes no program file, and fails with `INSTALL_FAILED`.

   Once it has moved the state, it takes the daemon start lock again at the old state path and checks that path for a daemon before it changes any program file. When it finds one there, usually because a `stendar daemon start` took that path first, it refuses with the same refusals, changes no program file, and lists the moves it already made under `setAside`. Stop that daemon with `stendar daemon stop`, then run the command again.

   It refuses with `set-aside-unsafe` when a directory to move is or holds your home directory, the program files, the unpacked release, or the other data directory, such as a config directory set inside the state directory. It follows links when it checks this. Move those directories by hand, as steps 2 and 3 of [Start over on the same version](#start-over-on-the-same-version) describe. Then, instead of its step 4, run `./stendar-<version>/bin/stendar install` from the unpacked release, without `--set-aside-old-data`. The `--set-aside-old-data` flag cannot be combined with `--system`.

4. Run setup again from [Quick start](/getting-started/). On the agent's own computer profile, run `stendar setup --profile agent-computer`, because the profile record moved with the config directory, and `stendar install` says so. Run `stendar mcp setup` again for each AI client. For each remote agent, run `stendar mcp remote add <name>` again with the flags you first gave it, run the start commands it prints, and give the new token to the agent's host, as [Remote agents](/guides/remote-agents/) describes. The new install issues new credentials, so the old ones stop working. If you used Telegram or paired phones, connect Telegram again as [Telegram decisions](/guides/telegram-decisions/) describes, and turn the relay on and pair your phones again as [Approve from your phone](/guides/paired-phones/) describes, because the new state holds no messaging channel and no paired phone.

The old directories hold the encrypted secret file and the agent credential files. When you no longer need the old files, delete them. Revoke the old Coinbase API key at Coinbase at that point too, unless you connected the same key to the new install. The beta has no in-place upgrade or command to erase all local data.

### Start over on the same version

`stendar daemon start` fails with `migration_blocked` when the stored state does not match the tables this build expects. The daemon opens state that any earlier build from the beta on wrote, so this happens when a newer build ran the state or a build from before the beta wrote it. When a newer build ran it, install that build again and keep the state. Start over only when a build from before the beta wrote the state. In any other case, keep the state and send the doctor report to support. `stendar install --set-aside-old-data` moves nothing in this case, because the same version set up that state. Move the data aside yourself:

1. Check your open orders at Coinbase, and settle or cancel them there. The daemon cannot start, and the new state starts with empty books and an empty audit log.
2. Find the state and config directories. This block prints the two that a same-user install uses, the way Stendar picks them. Stendar needs `HOME` to be an absolute path even when you set the directories yourself, so the block checks it first. It uses `STENDAR_LOCAL_RUNTIME_STATE_DIR` and `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` when you set them. Otherwise it starts from `XDG_STATE_HOME` and `XDG_CONFIG_HOME`, or from `HOME` when one of those is empty, and takes `.` and `..` in that path as written, without following links, as Stendar does:

   ```sh
   stendar_lexical() {
     _rest=$1/ stendar_lexical=
     while [ -n "$_rest" ]; do
       _part=${_rest%%/*} _rest=${_rest#*/}
       case $_part in
         '' | .) ;;
         ..) stendar_lexical=${stendar_lexical%/*} ;;
         *) stendar_lexical=$stendar_lexical/$_part ;;
       esac
     done
     stendar_lexical=${stendar_lexical:-/}
   }
   stendar_plain() {
     case $2 in
       /*[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._-]) ;;
       /*) return 0 ;;
     esac
     printf 'not resolved: %s=%s is not an absolute path that ends in a letter, digit, /, ., _ or -\n' "$1" "$2" >&2
     return 1
   }
   stendar_dir() {
     stendar_dir=
     stendar_plain HOME "${HOME-}" || return 0
     if [ -n "$3" ]; then
       _path=$2
       while :; do case $_path in ?*/) _path=${_path%/} ;; *) break ;; esac; done
       case $_path in
         /*) ;;
         *)
           printf 'not resolved: %s=%s is not an absolute path\n' "$1" "$2" >&2
           return 0
           ;;
       esac
       stendar_lexical "$_path"
       if [ "$stendar_lexical" != "$_path" ]; then
         printf 'not resolved: %s=%s has ., .. or a repeated /\n' "$1" "$2" >&2
         return 0
       fi
       stendar_dir=$_path
     elif [ -n "$5" ]; then
       stendar_plain "$4" "$5" || return 0
       stendar_lexical "$5/stendar"
       stendar_dir=$stendar_lexical
     else
       stendar_lexical "$HOME$6/stendar"
       stendar_dir=$stendar_lexical
     fi
   }
   stendar_dir STENDAR_LOCAL_RUNTIME_STATE_DIR "${STENDAR_LOCAL_RUNTIME_STATE_DIR-}" \
     "${STENDAR_LOCAL_RUNTIME_STATE_DIR+set}" XDG_STATE_HOME "${XDG_STATE_HOME-}" /.local/state
   state=$stendar_dir
   stendar_dir STENDAR_LOCAL_RUNTIME_CONFIG_DIR "${STENDAR_LOCAL_RUNTIME_CONFIG_DIR-}" \
     "${STENDAR_LOCAL_RUNTIME_CONFIG_DIR+set}" XDG_CONFIG_HOME "${XDG_CONFIG_HOME-}" /.config
   config=$stendar_dir
   printf '%s\n' "$state" "$config"
   ```

   This block says `not resolved` and leaves that directory empty, so the next block refuses too, in two cases. The first is when `HOME`, `XDG_STATE_HOME` or `XDG_CONFIG_HOME`, where the block uses it, is not an absolute path or ends in anything other than a letter, a digit, `/`, `.`, `_` or `-`, such as a space. Stendar ignores spaces around those three, so remove them. The second is when `STENDAR_LOCAL_RUNTIME_STATE_DIR` or `STENDAR_LOCAL_RUNTIME_CONFIG_DIR` is not an absolute path or holds `.`, `..` or a repeated `/`. Stendar uses those two exactly as written. Stendar reads some files at such a path as written and others with those parts taken out, and the two can differ when a link is involved, so write the path without them. Then run this block again.

   When the config directory holds `install-profile.json` and you did not set `STENDAR_LOCAL_RUNTIME_STATE_DIR`, set `state` to its `stateDirectory` field, without a trailing slash. The agent's own computer profile records one, and a fresh install on that profile uses `~/stendar/state`.

   Then, in the same shell, find the encrypted secret file and where each path really is. When you set `STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE` to a relative path, Stendar reads it from the real state directory, after following its links, and not from the directory you run commands in. This block finds the same file. It also replaces the folders above each path with their real locations, so that step 3 can tell when one path is inside another. It keeps the last part of each path as it is, because moving a link renames the link and not the folder it points to. It passes every path along as written, backslashes and line breaks included:

   ```sh
   stendar_where() {
     stendar_where=$1 _dir=${1%/*} _base=${1##*/}
     if _real=$(cd -P -- "${_dir:-/}" 2>/dev/null && pwd -P && echo x); then
       _real=${_real%?x}
       stendar_where=${_real%/}/$_base
     fi
   }
   _why= secret=${STENDAR_LOCAL_RUNTIME_SECRET_STORE_FILE-}
   for _p in "$state" "$config"; do
     case $_p in
       /*) ;;
       *) printf 'not resolved: %s is not an absolute path\n' "${_p:-the empty path}" >&2 && _why=1 ;;
     esac
   done
   case $secret in
     '') ;;
     [!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._-]* | \
       *[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._-])
       printf 'not resolved: %s starts or ends with an unsupported character\n' "$secret" >&2
       _why=1
       ;;
     /*) ;;
     *)
       if _real=$(cd -P -- "$state" 2>/dev/null && pwd -P && echo x); then
         secret=${_real%?x}/$secret
       else
         printf 'not resolved: %s, because %s is not there\n' "$secret" "$state" >&2
         _why=1
       fi
       ;;
   esac
   if [ -n "$_why" ]; then
     state= config= secret=
   else
     if [ -n "$secret" ]; then
       stendar_lexical "$secret"
       stendar_where "$stendar_lexical"
       secret=$stendar_where
     fi
     stendar_where "$state"
     state=$stendar_where
     stendar_where "$config"
     config=$stendar_where
     printf '%s\n' "$state" "$config" ${secret:+"$secret"}
   fi
   ```

   It prints the state directory, the config directory and the secret file. It prints no secret file when you did not set the variable, because the file then sits in the config directory and moves with it.

   When it says `not resolved`, it clears the paths, so the move in step 3 refuses and moves nothing. It says so when the state or config path is empty or not absolute, when the state directory is not there for a relative secret file setting, and when the setting starts or ends with anything other than a letter, a digit, `/`, `.`, `_` or `-`, such as a space. Stendar ignores spaces around the setting, so remove them from it. Fix the path or the setting, then run both blocks of this step again.

3. Check the paths that step 2 printed. Do not move a directory that is or holds your home directory, `~/.local/bin`, the program files in `${XDG_DATA_HOME:-$HOME/.local/share}/stendar`, or the unpacked release, because the move would take those files too. Stendar could not run without the first three, and you could not run the install command from the unpacked release. Move only the Stendar files out of such a directory instead. Otherwise, in the same shell, pick one suffix with the current time for this start-over, and define the move:

   ```sh
   old=old-$(date -u +%Y%m%dT%H%M%SZ)
   stendar_outer() {
     _n=$1 _k=0 stendar_outer= stendar_outer_i=
     shift
     for _p; do
       _k=$((_k + 1))
       [ "$_k" = "$_n" ] && _me=$_p
     done
     _k=0
     for _p; do
       _k=$((_k + 1))
       case $_me in
         "$_p") [ "$_k" -lt "$_n" ] || continue ;;
         "$_p"/*) ;;
         *) continue ;;
       esac
       case $stendar_outer in
         '' | "$_p"/*) stendar_outer=$_p stendar_outer_i=$_k ;;
       esac
     done
     [ -n "$stendar_outer" ]
   }
   stendar_there() { [ -e "$1" ] || [ -L "$1" ]; }
   stendar_set_aside() {
     : "${old:?}"
     _stop= _i=0
     for from; do
       _i=$((_i + 1))
       if stendar_outer "$_i" "$@"; then
         _in=$from
         stendar_there "$stendar_outer" ||
           _in=$stendar_outer-$old${from#"$stendar_outer"}
         stendar_there "$_in" && continue
         printf 'not there: %s\n' "$from" >&2
       elif stendar_there "$from"; then
         stendar_there "$from-$old" || continue
         printf 'taken: %s already exists\n' "$from-$old" >&2
       elif ! stendar_there "$from-$old"; then
         printf 'not there: %s\n' "$from" >&2
       else
         continue
       fi
       _stop=1
     done
     if [ -n "$_stop" ]; then
       echo 'nothing moved' >&2
       return 1
     fi
     _left= _done= _i=0
     for from; do
       _i=$((_i + 1))
       stendar_outer "$_i" "$@" && continue
       if [ -n "$_left" ]; then
         printf 'left: %s did not move\n' "$from" >&2
       elif ! stendar_there "$from"; then
         printf 'already moved: %s -> %s\n' "$from" "$from-$old"
         _done="$_done $_i "
       elif mv "$from" "$from-$old"; then
         printf 'moved: %s -> %s\n' "$from" "$from-$old"
         _done="$_done $_i "
       else
         printf 'stopped: %s did not move\n' "$from" >&2
         _left=1
       fi
     done
     _i=0
     for from; do
       _i=$((_i + 1))
       stendar_outer "$_i" "$@" || continue
       case $_done in
         *" $stendar_outer_i "*) printf 'with: %s moved with %s\n' "$from" "$stendar_outer" ;;
         *) printf 'left: %s did not move\n' "$from" >&2 && _left=1 ;;
       esac
     done
     [ -z "$_left" ]
   }
   ```

   Then, in the same shell, move the state directory, the config directory and the secret file aside, in that order:

   ```sh
   stendar_set_aside "${state:?run step 2 again}" "${config:?}" ${secret:+"$secret"}
   ```

   Before it moves anything, it checks every path and every path it would move to. It moves nothing when one is missing or taken, so it never moves a directory into an earlier backup or replaces one. It prints one line for each path:
   - `moved` means it moved the path beside itself, with the suffix.
   - `already moved` means the path is gone and its backup with this suffix is there, as after an earlier run in this shell.
   - `with` means the path is the same as an earlier one or lies inside another one, and that other path moved or had already moved, so this path moved with it. When the config directory is inside the state directory, it ends up inside the moved state directory, such as `~/stendar/state-old-<time>/config`, and the same holds the other way round and for a secret file inside either directory.
   - `not there` means the path is missing and no backup with this suffix holds it. It lists every such path, then says `nothing moved`. Check the paths from step 2, fix them, then run both blocks of step 2 and both blocks of this step again.
   - `taken` means a path it would move to already exists. It lists every such path, then says `nothing moved`. Run the two blocks of this step again, so that they pick a new suffix.
   - `stopped` means a move failed, and `left` names each path that did not move after that, including a path inside one that did not move. The paths before it moved. Fix the cause, then run only the second block again in the same shell. It reuses `$old` and the paths from step 2, reports the moved paths as already moved and moves the rest beside them.

   When it stops with `state: run step 2 again` instead, step 2 said `not resolved` and cleared the paths, and it moved nothing.

   Go on to step 4 only when no line says `not there`, `taken`, `stopped` or `left`. Keep the old directories, because they hold the audit log and the encrypted secret file.

4. Run setup again from [Quick start](/getting-started/). On the agent's own computer profile, run `stendar setup --profile agent-computer`, because the profile record moved with the config directory. Run `stendar mcp setup` again for each AI client. For each remote agent, run `stendar mcp remote add <name>` again with the flags you first gave it, run the start commands it prints, and give the new token to the agent's host, as [Remote agents](/guides/remote-agents/) describes. The new install issues new credentials, so the old ones stop working. If you used Telegram or paired phones, connect Telegram again as [Telegram decisions](/guides/telegram-decisions/) describes, and turn the relay on and pair your phones again as [Approve from your phone](/guides/paired-phones/) describes, because the new state holds no messaging channel and no paired phone.

When you no longer need the old files, delete them. Revoke the old Coinbase API key at Coinbase at that point too, unless you connected the same key to the new install.

`stendar setup` refuses, and starts no daemon, when the state directory holds a database that no record in the config directory ties to this install. That happens when the config directory holds neither `setup-release.json` nor `enrollment-receipt.json`, as when only the config directory moved aside, when it cannot read one of those records, and when `setup-release.json` names another state directory. The refusal names the state directory and the record that does not tie it. Move that directory aside too, or restore the config directory that set it up, then run setup again.

## Uninstall

```sh
stendar daemon stop
stendar uninstall
```

`stendar uninstall` refuses while another install or uninstall holds the install lock `~/.stendar-install.lock`, and with `lock-unavailable` when it cannot read that file, for example because the file is damaged. Both refusals name the file. It removes the release directories, `current`, and the launchers in `~/.local/bin`. It keeps the state and config directories and prints both paths, so reinstalling the same build finds your installation intact. Remove the `stendar` entry from each AI client that you set up.

`stendar install` and `stendar uninstall` hold the daemon start lock in the state directory while they change the program files, so no daemon starts from files that are half replaced. They create the state directory to take that lock when it is not there yet, and remove it again when they leave it empty. When they cannot create it, a `stendar daemon start` fails there the same way, so they go on without that lock. The command also holds the daemon lock until it finishes, so no daemon can start in between.

Each refuses, and changes nothing, in these cases:

- With `daemon-running` while the recorded daemon runs. Stop it with `stendar daemon stop`.
- With `daemon-starting` while a `stendar daemon start` holds the state.
- With `daemon-lock-held` while another process holds the daemon lock, and with `daemon-lock-unreadable` when the lock file cannot be opened.
- With `socket-in-use` while a program answers on the state's socket, and with `socket-unsettled` when Stendar cannot tell whether one does.
- With `start-lock-unavailable` when it cannot take the daemon start lock, for example because the lock file is damaged.

Each message names the process or file in the way, or gives the command that finds the process, and says how to clear it, as [When a process is in the way](/guides/cli/#when-a-process-is-in-the-way) lists. When the daemon lock file is replaced while the command works, the command stops before its next change with `daemon-lock-lost`, says to find the program that replaces the file, and names each directory that it already moved aside, the account and the group that it created, and each program file that it already put in place or removed. Its last sentence gives the command to run next. `--system` commands stop the same way. On a computer with the system installation, `stendar uninstall` without `--system` removes only the program files in your home directory and says that the system installation stays.

When the command cannot release the start lock after it changed the program files, it still finishes, names the lock file, says that `stendar daemon start`, `stendar daemon stop`, `stendar setup`, `stendar install` and `stendar uninstall` refuse while that file is there, and says to remove it once no `stendar` command runs on the state. When it cannot release the install lock `~/.stendar-install.lock`, it finishes in the same way, names that file, and says to remove it once no `stendar install` or `stendar uninstall` runs.

When `stendar install` finds state and config there, it reports `repaired`, prints both paths again, and says to run `stendar daemon start`. It refuses in these cases:

- State is there, and another build set it up, as `setup-release.json` in the config directory records.
- State is there, and that record is missing, unreadable, or names another state directory.
- No state is there, and that record names another build or cannot be read.

Each of these refusals names `stendar install --set-aside-old-data`, which [Move to a new beta build](#move-to-a-new-beta-build) describes.

To remove your data as well, first settle or cancel open Coinbase orders and revoke the Coinbase API key at Coinbase. Then delete the state and config directories that `stendar uninstall` printed. Deleting them destroys the audit log, the books, and the stored secrets for good.
