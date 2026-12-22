---
title: Quick start
description: Install the Stendar beta on Linux or WSL, set it up, start the daemon, and connect an AI client.
sidebar:
  order: 1
---

By the end of this guide, the Stendar daemon runs on your computer and your AI client has its own credential. The daemon is the background program that stores your secrets, checks each proposal against your rules, and keeps the audit log. The credential is a secret that lets your AI client call the daemon under its own name. These steps need no exchange account.

You need a computer on one of the [supported platforms](/getting-started/installation/#supported-platforms): Linux, or Windows 11 with WSL 2. macOS support is coming soon. Each new beta build starts with fresh data, so read [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build) before you replace this install with a later one.

Open [Stendar releases](https://github.com/StendarCorp/Stendar/releases). If GitHub lists only prereleases, choose the newest nightly, a prerelease that GitHub Actions builds from `main`. If GitHub shows a stable release marked **Latest**, choose that release. The release page gives one command that installs it. [Install with one command](#install-with-one-command) explains that command. To install by hand, download `stendar-<version>-linux-x64.tar.gz` under **Assets** and follow steps 1 and 2. The tarball includes Node.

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

The release page gives a command like this one, for nightly `0.1.0-beta.566`:

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/StendarCorp/Stendar/releases/download/nightly-0.1.0-beta.566/install.sh | sh
```

Without `curl`, use `wget`:

```sh
wget -qO- https://github.com/StendarCorp/Stendar/releases/download/nightly-0.1.0-beta.566/install.sh | sh
```

`install.sh` downloads the tarball from the same release and checks it against the SHA-256 written into the script. It runs nothing from a tarball that does not match. It then runs `stendar install` from the tarball and deletes the download. It asks no questions, so your agent can run it.

GitHub attests `install.sh` the same way as the tarball. The script pins the tarball's SHA-256, so checking the script also checks the tarball it installs. To check the script before it runs, download it and verify it with the GitHub CLI. Run `gh auth login` first if you have not used the GitHub CLI here.

```sh
curl --proto '=https' --tlsv1.2 -fsSLO https://github.com/StendarCorp/Stendar/releases/download/nightly-0.1.0-beta.566/install.sh
gh attestation verify install.sh --repo StendarCorp/Stendar \
  --signer-workflow StendarCorp/Stendar/.github/workflows/nightly.yml
sh install.sh
```

For a stable release, use `StendarCorp/Stendar/.github/workflows/release.yml` as the signer workflow. Then go on to [step 3](#3-add-localbin-to-path).

## 1) Check the tarball

Open a terminal in the directory that contains the tarball. Set `version` to the version in your filename. The command below uses nightly `0.1.0-beta.566` as an example.

```sh
version=0.1.0-beta.566
```

Then check the tarball in one of two ways. The two checks prove different things:

- The attestation check shows that the file matches what the named GitHub workflow built, and from which source commit. It needs the GitHub CLI and a GitHub sign-in.
- The checksum check shows only that the file matches the `.sha256` file published beside it. It does not show who built the file. It needs only `sha256sum`, which Ubuntu and Debian include.

### Check the attestation with the GitHub CLI

Install the [GitHub CLI](https://cli.github.com/) in the Linux environment where you run these commands. If this is your first time using it there, run `gh auth login` and sign in to GitHub.

```sh
gh attestation verify "stendar-${version}-linux-x64.tar.gz" \
  --repo StendarCorp/Stendar \
  --signer-workflow StendarCorp/Stendar/.github/workflows/nightly.yml
```

Continue once verification succeeds. For a stable release marked **Latest**, use `StendarCorp/Stendar/.github/workflows/release.yml` as the signer workflow. See [what the attestation proves](/getting-started/installation/#what-the-attestation-proves) for what GitHub checks.

### Check the checksum without the GitHub CLI

From the same release, download `stendar-<version>-linux-x64.tar.gz.sha256` into the directory that holds the tarball. Then run:

```sh
sha256sum --check "stendar-${version}-linux-x64.tar.gz.sha256"
```

Continue once `sha256sum` prints the tarball's name followed by `OK`.

## 2) Unpack and install

```sh
tar -xzf "stendar-${version}-linux-x64.tar.gz"
"./stendar-${version}/bin/stendar" install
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

`command -v stendar` prints `/home/<you>/.local/bin/stendar`, and `stendar --version` prints the release version and its commit. The next line gives the SHA-256 of the phone page that this release expects a relay to serve to a paired phone. The lines after it give the copyright, the licence and where its files are, the no-warranty statement, and where to get the source. The licence is the GNU Affero General Public License, version 3 only, with an additional permission.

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

Setup refuses a login passphrase equal to the unlock passphrase. When it cannot use an answer, it says why and asks again. Press Ctrl-C to stop. Never give either passphrase, a recovery code, or an exchange key to an agent.

Setup then records encrypted-file custody, which means the daemon keeps your secrets in an encrypted file that the unlock passphrase decrypts. It starts the daemon and enrolls you, which registers you as the human who decides.

## 5) Check the daemon

Setup leaves the daemon running. Check that its `runState` line says `running`.

```sh
stendar daemon status
```

After a reboot, or if [something else stops the daemon](/getting-started/installation/#when-the-daemon-stops), run `stendar daemon start` and enter your unlock passphrase.

A daemon that starts again on the same boot keeps its confirmed clock and answers at once. After a reboot, or when the system clock changed while the daemon was stopped, the daemon confirms its clock again, which takes about a minute. Until it has, a command that asks for your login passphrase fails with `CLOCK_UNCERTAIN` and says how many seconds to wait. Run the command again after that.

**Under WSL.** `wsl --shutdown`, a WSL update, and a Windows restart stop the daemon too.

## 6) Set up an AI client

On this user install, `stendar mcp setup` turns on card approvals by default when it issues the first credential for a client name. While card approvals are on, anyone who holds that credential can answer a card without showing it to you. Stendar counts the answer as your decision.

The setting starts with no cap for this agent and no end time of its own. Any shared card cap and your other trading controls still apply. Add `--unattended` to the setup command to leave out permission to answer cards.

```sh
stendar mcp setup claude-code
```

Name your client: `claude-code`, `codex`, `claude-desktop`, or `cursor`. Use `codex` for Codex CLI and for the ChatGPT desktop app, which reads Codex's configuration. The command asks for your login passphrase, writes the client's credential to an owner-only file, and adds the `stendar` entry to the client. For Claude Code it runs `claude mcp add`, for Codex it runs `codex mcp add`, and for Cursor it writes `~/.cursor/mcp.json`. Check the entry:

```sh
claude mcp list
```

For Codex, run `codex mcp list`. For Cursor, restart Cursor or reload its MCP servers. For Claude Desktop, the command prints the entry, because Anthropic documents no Claude Desktop configuration file on Linux. Add `--print-only` to print the entry for any client and change no client file.

If the command cannot read the client's configuration, or finds no `claude` or `codex` program on PATH, it issues nothing, exits `2`, and says what to fix.

To change the setting, run `stendar credential list` and replace `<credential-id>` in the commands below with the client's credential ID.

- Set a cap with `stendar credential card-approvals <credential-id> --on --cap 100`. A card can approve a trade only if its worst-case notional is at most 100 USD. Add `--for 8h` to end card approvals after eight hours.
- Turn off card approvals with `stendar credential card-approvals <credential-id> --off`. You can still decide in the terminal.

See [Turn card approvals on or off for one agent](/guides/financial-controls/#turn-card-approvals-on-or-off-for-one-agent) for how setup carries the setting over when it replaces a credential.

**Under WSL.** For Claude Code and Codex, the command adds the Linux entry and prints the Windows form, which starts the server through `wsl.exe`, for the client on the Windows side. For Claude Desktop and Cursor, which run on Windows, it prints only the Windows form.

[Connect an AI client](/guides/mcp/#choose-an-ai-client) lists where each client keeps its configuration on Linux and on Windows, and what the command changes.

## 7) Check the installation

```sh
stendar doctor
```

Doctor reports the Node version, the platform, the daemon's run state, and under WSL the keep-alive setting. Each part that needs action names one next step. [Troubleshooting](/guides/troubleshooting/) explains the report.

## Next steps

- Get emergency authority before you trade. Nobody holds it after setup, you included, so `stendar emergency stop` refuses with `forbidden` and names the command to run. Run `stendar emergency authority --capability stop --scope global` and `stendar emergency authority --capability resume --scope global`, then check your grants with `stendar emergency list`. [Emergency stop and resume](/guides/financial-controls/#emergency-stop-and-resume) explains the scopes.
- To read balances, [connect Coinbase](/guides/coinbase/) with a view-only key for a dedicated portfolio.
- To place market orders, give the key view and trade permission. Leave transfer permission off. Review [how approvals work](/guides/financial-controls/#how-approvals-work) before [turning on live trading](/guides/live-controls/#turn-on-live-trading). The beta has [no paper trading mode](/guides/live-controls/#no-paper-mode-on-coinbase).
- Use the [installation reference](/getting-started/installation/) to find what Stendar writes, when the daemon stops, and how to uninstall.
- Look up a command in [CLI commands](/guides/cli/).

Your next step is [Place your first order](/getting-started/first-order/).
