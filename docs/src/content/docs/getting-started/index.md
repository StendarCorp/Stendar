---
title: Quick Start
description: Install the Stendar alpha on Linux or WSL, set it up, start the daemon, and connect an AI client.
sidebar:
  order: 1
---

This page installs a Stendar alpha build from its release tarball, step by step. Each step gives the Linux command and, where it differs, what changes under WSL on Windows. [Installation](/getting-started/installation/) covers what each step leaves on your machine, when the daemon stops, and how to uninstall.

Download the tarball `stendar-<version>-linux-x64.tar.gz` from a release on the [Stendar releases page](https://github.com/StendarCorp/Stendar/releases). A stable release is marked Latest. A nightly prerelease, tagged `nightly-<version>`, is built from `main` each day that `main` changes. The tarball holds its own Node runtime, so you install nothing else first. Checking it needs the [GitHub CLI](https://cli.github.com/).

When you connect Coinbase after these steps, give Stendar a portfolio of its own and a key that can trade but not transfer. [Next steps](#next-steps) says why.

## Before you start on Windows

Stendar runs inside WSL 2. Native Windows is not supported yet.

1. In PowerShell, run `wsl --update`. If you have no Ubuntu distribution yet, run `wsl --install -d Ubuntu-24.04` too.
2. Open the Ubuntu terminal and run every command below there, from your Linux home directory. Keep the tarball in the Linux file system, such as `~/Downloads`, not under `/mnt/c`. Setup refuses a state or config directory on a Windows drive.
3. Keep the distribution running after you close its last window. Add these lines to `%USERPROFILE%\.wslconfig` on Windows, then run `wsl --shutdown` in PowerShell:

   ```ini
   [general]
   instanceIdleTimeout=-1
   ```

   With this setting, every WSL distribution stays running and keeps its memory until `wsl --shutdown` or a Windows restart. It needs WSL 2.5.4 or later, and older releases ignore it, which is why step 1 updates WSL. [Keep WSL running](/getting-started/installation/#keep-wsl-running) explains the cost.

## 1) Check the tarball

```sh
gh attestation verify stendar-<version>-linux-x64.tar.gz --repo StendarCorp/Stendar
```

The command must report that verification succeeded. If it fails, delete the file and do not run it. To also confirm that the tarball is a stable release rather than a nightly prerelease, add `--signer-workflow StendarCorp/Stendar/.github/workflows/release.yml`.

A passing check proves that a workflow run in the StendarCorp/Stendar repository built and published this exact file from the commit that the release page links. [What the attestation proves](/getting-started/installation/#what-the-attestation-proves) says what it does not prove.

## 2) Unpack and install

```sh
tar -xzf stendar-<version>-linux-x64.tar.gz
./stendar-<version>/bin/stendar install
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

`command -v stendar` prints `/home/<you>/.local/bin/stendar`, and `stendar --version` prints the release version and its commit. The next line gives the SHA-256 of the phone page that this release expects a relay to serve to a paired phone. The lines after it give the copyright, the licence (the GNU Affero General Public License, version 3 only, with an additional permission) and where its files are, the no-warranty statement, and where to get the source.

**Under WSL.** Windows interop can add Windows programs to your Linux PATH. If an older Windows install left a `stendar` on that PATH, make sure `~/.local/bin` comes before it.

## 4) Run setup

```sh
stendar setup
```

Setup first prints the path of the release's `LICENSE` file. Under WSL, it then prints the `.wslconfig` setting from [Before you start on Windows](#before-you-start-on-windows). It then asks two questions:

- Whether to route otherwise unmatched approvals to you. Answer `global` unless you plan to set routes yourself.
- Whether to create recovery codes. Recovery codes appear once. Store them offline.

Then setup asks for two different secrets, each twice, without echo:

- The **unlock passphrase** decrypts Stendar's stored secrets each time the daemon starts. It proves nothing about you and never approves anything.
- The **login passphrase** proves that you are the human who decides. Commands that read your account or decide something ask for it.

Setup refuses a login passphrase equal to the unlock passphrase. It warns about either passphrase when it is shorter than fifteen characters or on the common-password list, and asks whether to use it anyway. Never give either passphrase, a recovery code, or an exchange key to an AI agent.

Setup records encrypted-file custody, starts the daemon, and enrolls you.

## 5) Start the daemon

Setup leaves the daemon running. After a reboot, or anything else that stops it, start it again:

```sh
stendar daemon start
stendar daemon status
```

`stendar daemon start` asks for the unlock passphrase. A wrong one fails at once with `unlock passphrase rejected`. Once the daemon answers, `stendar daemon status` prints a JSON line with `"runState":"running"`. [When the daemon stops](/getting-started/installation/#when-the-daemon-stops) lists what stops it.

A daemon that starts again on the same boot keeps its confirmed clock and answers at once. After a reboot, or when the system clock changed while the daemon was stopped, the daemon confirms its clock again, which takes about a minute. Until it has, a command that asks for your login passphrase fails with `CLOCK_UNCERTAIN` and says how many seconds to wait. Run the command again after that.

**Under WSL.** `wsl --shutdown`, a WSL update, and a Windows restart stop the daemon too.

## 6) Set up an AI client

```sh
stendar mcp setup claude-code
```

Name your client: `claude-code`, `codex`, `claude-desktop`, or `cursor`. Use `codex` for Codex CLI and for the ChatGPT desktop app, which reads Codex's configuration. The command asks for your login passphrase, writes the client's credential to an owner-only file, and prints the command or configuration entry for that client. Run the printed command, or paste the printed entry into the client's configuration file. Stendar edits no client file.

**Under WSL.** For Claude Desktop and Cursor, the command prints the Windows form, which starts the server through `wsl.exe`. For Claude Code and Codex it prints the Windows form and the Linux form, because those clients run on either side. Use the form for the side where the client runs.

[MCP Server Setup](/guides/mcp/#choose-an-ai-client) lists where each client keeps its configuration on Linux and on Windows.

## 7) Check the installation

```sh
stendar doctor
```

Doctor reports the Node version, the platform, the daemon's run state, and under WSL the keep-alive setting. Each part that needs action names one next step. [Troubleshooting](/guides/troubleshooting/) explains the report.

## Next steps

- Connect Coinbase with a key that can trade but not transfer, restricted to a portfolio of its own that holds only what you are willing to lose. That key and portfolio bound what any agent, or anyone who controls one, can reach. [Start with a portfolio for Stendar](/guides/coinbase/#start-with-a-portfolio-for-stendar) says why and how. The alpha trades with market orders only, as [Live trading in the alpha](/getting-started/installation/#live-trading-in-the-alpha) explains.
- Which trades run on their own, how you approve the rest, and what each route protects against: [How approvals work](/guides/financial-controls/#how-approvals-work)
- What the install leaves on disk, the daemon's lifetime, and uninstall: [Installation](/getting-started/installation/)
- Standing authorizations, policy, and limits: [Financial controls](/guides/financial-controls/)
- Command reference: [CLI](/guides/cli/)
