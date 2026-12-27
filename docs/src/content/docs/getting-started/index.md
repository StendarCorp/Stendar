---
title: Quick start
description: Install the Stendar beta on Linux or WSL, set it up, start the daemon, and connect your agent.
sidebar:
  order: 1
---

By the end of this guide, the Stendar daemon runs on your computer and your agent client has its own credential. The daemon is the background program that stores your secrets, checks each proposal against your rules, and keeps the audit log. The credential is a secret that lets the client call the daemon under its own name. These steps need no exchange account.

Check the [supported platforms](/getting-started/installation/#supported-platforms) before you download. Each new beta build starts with fresh data, so read [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build) before you replace this install with a later one.

On [Stendar releases](https://github.com/StendarCorp/Stendar/releases), choose the stable release marked **Latest**. If GitHub lists only prereleases, choose the newest nightly. Keep its release page open for the commands and files below.

## Before you start on Windows

Stendar runs inside WSL 2. Native Windows is not supported.

1. In PowerShell, run `wsl --update`. If you have no Ubuntu distribution yet, run `wsl --install -d Ubuntu-24.04` too.
2. Open the Ubuntu terminal and run every command below there, from your Linux home directory. If you install by hand, keep the tarball in the Linux file system, such as `~/Downloads`, not under `/mnt/c`. Setup refuses a state or config directory on a Windows drive.
3. Keep the distribution running after you close its last window. Add these lines to `%USERPROFILE%\.wslconfig` on Windows, then run `wsl --shutdown` in PowerShell:

   ```ini
   [general]
   instanceIdleTimeout=-1
   ```

   With this setting, every WSL distribution stays running and keeps its memory until `wsl --shutdown` or a Windows restart. It needs WSL 2.5.4 or later, and older releases ignore it, which is why step 1 updates WSL. [Keep WSL running](/getting-started/installation/#keep-wsl-running) explains the cost.

## Install with one command

Choose one installation method.

- To check the installer before you run it, download `install.sh` from **Assets**. Sign in to the [GitHub CLI](https://cli.github.com/) with `gh auth login`. In the download directory, run the `gh attestation verify install.sh` command from that release page. Only if verification succeeds, run `sh install.sh` and go to [step 3](#3-add-localbin-to-path).
- To install directly, run the `curl` or `wget` command on that release page. It runs `install.sh` immediately. The script checks the tarball against the SHA-256 built into the script before installation. This does not verify the script itself. Go to [step 3](#3-add-localbin-to-path).
- To install by hand, download `stendar-<version>-linux-x64.tar.gz` from **Assets**. The tarball includes Node. Follow steps 1 and 2.

## 1) Check the tarball

Open a terminal in the download directory. After `version=`, enter the part of the filename between `stendar-` and `-linux-x64.tar.gz`. Run the remaining steps in the same terminal.

```sh
version=
```

Then check the tarball in one of two ways. The two checks prove different things:

- The attestation check shows that the file matches what the named GitHub workflow built, and from which source commit. It needs the GitHub CLI and a GitHub sign-in.
- The checksum check shows only that the file matches the `.sha256` file published beside it. It does not show who built the file. It needs only `sha256sum`, which Ubuntu and Debian include.

### Check the attestation with the GitHub CLI

In the Linux environment where you downloaded the file, install the [GitHub CLI](https://cli.github.com/) and sign in with `gh auth login`. On the same release page, copy the `gh attestation verify` command that names your tarball. The command selects the signing workflow for that release.

Run the command in the download directory. Continue only if verification succeeds. See [what the attestation proves](/getting-started/installation/#what-the-attestation-proves).

### Check the checksum without the GitHub CLI

From the same release, download `stendar-<version>-linux-x64.tar.gz.sha256` into the directory that holds the tarball. Then run:

```sh
sha256sum --check "stendar-${version:?}-linux-x64.tar.gz.sha256"
```

Continue once `sha256sum` prints the tarball's name followed by `OK`.

## 2) Unpack and install

```sh
tar -xzf "stendar-${version:?}-linux-x64.tar.gz" &&
  "./stendar-${version:?}/bin/stendar" install
```

`stendar install` copies the release into `~/.local/share/stendar/releases/<version>` and links `stendar`, `stendar-mcp-stdio` and `stendar-mcp-http` into `~/.local/bin`. It needs no root and no network, and it starts nothing. You can delete the unpacked directory afterwards.

## 3) Add `~/.local/bin` to PATH

When `~/.local/bin` is not on PATH, `stendar install` says so. On Ubuntu and Debian, the default `~/.profile` adds `~/.local/bin` when the directory exists, and a login shell reads `~/.profile`. Run `. ~/.profile` in your terminal, or log out and back in. A new WSL terminal is a login shell, so opening one also works. If your `~/.profile` has no such lines, add this one and run `. ~/.profile`:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Check that your shell finds the installed command:

```sh
command -v stendar
stendar --version
```

`command -v stendar` should point to `~/.local/bin/stendar`. Check that `stendar --version` shows the build you chose.

**Under WSL.** Windows interop can add Windows programs to your Linux PATH. If an older Windows install left a `stendar` on that PATH, make sure `~/.local/bin` comes before it.

## 4) Run setup

```sh
stendar setup
```

Setup first prints the path of the release's `LICENSE` file. Under WSL, it then prints the `.wslconfig` setting from [Before you start on Windows](#before-you-start-on-windows). It then asks two questions:

- Whether to route otherwise unmatched approvals to you. An approval route names the person who decides a request, such as an agent's proposal or a request for a new credential. Answer `global` to create a global route that sends you every request that no other route covers. With `decline`, those requests wait with no one to decide them until you run `stendar routes set global --primary self`. Answer `global` unless you plan to set routes yourself.
- Whether to create recovery codes. Recovery codes appear once. Store them offline.

Then setup asks for two different secrets, each twice, without echo:

- The **unlock passphrase** decrypts Stendar's stored secrets each time the daemon starts. It proves nothing about you and never approves anything.
- The **login passphrase** proves that you are the human who decides. Commands that read your account or decide something ask for it.

Setup refuses a login passphrase equal to the unlock passphrase. Never give either passphrase, a recovery code, or an exchange key to an agent.

Setup then records encrypted-file custody, which means the daemon keeps your secrets in an encrypted file that the unlock passphrase decrypts. It starts the daemon and enrolls you, which registers you as the human who decides.

## 5) Check the daemon

Setup leaves the daemon running. Check that its `runState` line says `running`.

```sh
stendar daemon status
```

After a reboot, or if [something else stops the daemon](/getting-started/installation/#when-the-daemon-stops), run `stendar daemon start` and enter your unlock passphrase.

A daemon that starts again on the same boot keeps its confirmed clock and answers at once. After a reboot, or when the system clock changed while the daemon was stopped, the daemon confirms its clock again, which takes about a minute. Until it has, a command that asks for your login passphrase fails with `CLOCK_UNCERTAIN` and says how many seconds to wait. Run the command again after that.

**Under WSL.** `wsl --shutdown`, a WSL update, and a Windows restart stop the daemon too.

<span id="6-set-up-an-ai-client"></span>
<span id="6-set-up-an-si-client"></span>

## 6) Set up an agent client

On this user install, `stendar mcp setup` turns on card approvals by default when it issues the first credential for a client name. While card approvals are on, anyone who holds that credential can answer a card without showing it to you. Stendar counts the answer as your decision.

The setting starts with no cap for this agent and no end time of its own. Any shared card cap and your other trading controls still apply. Add `--unattended` to the setup command to leave out permission to answer cards.

For Claude Code in Linux, run the command below. For another client or a Windows app, follow [Connect an agent client](/guides/mcp/#choose-an-agent-client) for the setup name and configuration steps.

```sh
stendar mcp setup claude-code
```

Enter your login passphrase. Setup writes the credential to an owner-only file. If setup prints a configuration entry for you to add, follow the [client instructions](/guides/mcp/#print-the-entry-instead). For Claude Code, check that `claude mcp list` shows `stendar`.

Run `stendar credential list` to check the card setting for this client. You can [turn off card approvals, set a cap, or choose an end time](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent). With cards off, you can decide proposals [assigned to you](/guides/troubleshooting/#approval-route) at the terminal.

## 7) Check the installation

```sh
stendar doctor
```

Doctor reports the Node version, the platform, the daemon's run state, and under WSL the keep-alive setting. Each part that needs action names one next step. [Troubleshooting](/guides/troubleshooting/) explains the report.

## Next steps

- To read balances, [connect your exchange account](/guides/coinbase/) with a view-only key for a dedicated account or portfolio.
- To trade, use a key with view and trade permissions. Leave transfer permission off. The beta has [no paper trading mode](/guides/live-controls/#no-paper-mode-on-coinbase).
- Before [turning on live trading](/guides/live-controls/#turn-on-live-trading), [check your authority to stop and resume](/guides/financial-controls/#emergency-stop-and-resume) and review [how approvals work](/guides/financial-controls/#how-approvals-work).
- Use the [installation reference](/getting-started/installation/) to find what Stendar writes, when the daemon stops, and how to uninstall.
- Look up a command in [CLI commands](/guides/cli/).

If you choose to trade, follow [Place your first order](/getting-started/first-order/).
