<p align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/StendarCorp/Stendar/main/.github/stendar-readme-logo-dark.png"><img src="https://raw.githubusercontent.com/StendarCorp/Stendar/main/.github/stendar-readme-logo.png" alt="Stendar logo" width="160" height="160"></picture></p>

# Stendar

Stendar is a local control plane for agents that trade. It holds your exchange key on your machine. When an agent proposes an order through the Model Context Protocol, or MCP, Stendar applies your policy and limits. It asks for approval when required, sends eligible orders to the exchange, and keeps an audit log on your machine.

> **Warning.** If you enable live trading, Stendar can place real orders using your funds. A filled order is final. Read [Risks](#risks) before you connect an account. Nothing in Stendar is financial, investment, legal, or tax advice.

<a name="what-the-alpha-does"></a>

## What the beta does

The current build is a beta for linux-x64. It does these things:

- Runs a local daemon that keeps your secrets in an encrypted file. Your unlock passphrase decrypts that file each time the daemon starts.
- Enrolls you as the one human who decides, with a login passphrase and optional single-use recovery codes.
- Connects Coinbase Advanced Trade with an API key you create. A view-only key can read balances. Add trade permission if you want to trade. Stendar refuses a key that can transfer funds unless you accept that risk with a flag.
- Gives AI clients eight MCP tools. An agent can plan an exchange order, propose it, ask you for a policy change or a new connection, cancel an action, and stop itself. A plan moves no money, and a request grants nothing until you accept it.
- Checks each proposal against your policy and limits. The default policy requires approval. An eligible proposal can proceed without a separate decision if your policy allows it or a standing authorization covers it.
- Places Coinbase market orders after you enable live trading and set its limits. Live trading is off until you turn it on, and no limit has a default amount.
- Lets you decide at the terminal, through an approval card in an app that supports it, or through an enabled Telegram bot or paired phone. Each route has its own requirements and risks.
- Denies new proposals and cancels unsubmitted work in the scope of an emergency stop. An agent can stop itself. Only a human lifts a stop.
- Keeps a hash-chained audit log, and exports it with a signed evidence manifest.
- Reports the state of each part, with one next step for each problem, through `stendar doctor`.

The beta supports Ubuntu 24.04 LTS and Debian 13 on linux-x64, and Ubuntu 24.04 in WSL 2 on Windows 11. Coinbase Advanced Trade is the beta's only venue. The beta has no paper trading mode.

The [documentation](https://docs.stendar.com) covers setup and daily use. During prelaunch, use the installation steps below and `stendar --help` for the command list.

## Who builds Stendar

Stendar Corp. builds and maintains Stendar. See [Licence](#licence) for the licences. Your funds stay at Coinbase, and your key stays on your machine. The local daemon uses your key to send orders to Coinbase.

The only Stendar Corp. service the app can use is the optional Stendar-operated relay for a [paired phone](https://docs.stendar.com/guides/paired-phones/). It stays off unless you turn it on with `stendar relay enable --hosted`, it forwards end-to-end encrypted traffic that it cannot read, and it sees connection metadata such as IP addresses. Apart from that relay, the app sends Stendar Corp. nothing. Stendar Corp. shows no ads and sells no data, and it charges nothing for the software or the relay today.

- [Privacy Notice](https://stendar.com/legal/privacy/)
- [Terms](https://stendar.com/legal/terms)
- [Risk](https://stendar.com/legal/risk)

<a name="install-the-alpha"></a>

## Install the beta

Open [Stendar releases](https://github.com/StendarCorp/Stendar/releases). Choose the stable release marked **Latest** when one is available. If GitHub lists only prereleases, choose the newest nightly. Install it with [one command](#install-with-one-command), or by hand from `stendar-<version>-linux-x64.tar.gz` under **Assets**. The tarball includes Node, the `stendar` command, the local daemon, and both MCP servers. A user install needs no root or network. You can install Stendar and connect an AI client without an exchange account.

Beta versions use `0.1.0-beta.<n>`. Each new build needs a fresh installation with fresh data. The installer refuses to install one build over another.

The release tarball ships the text of the GNU Affero General Public License, version 3 only, in `LICENSE`, its additional permission in `LICENSE-ADDITIONAL-PERMISSION`, and the licences of the bundled third-party software in `THIRD_PARTY_NOTICES.txt`. Setup prints the licence path.

The complete corresponding source of each build is public in [StendarCorp/Stendar](https://github.com/StendarCorp/Stendar) at the commit that its release page names. `stendar --version` prints a link to that commit.

### Install with one command

Each release page gives one command that installs that release. For nightly `0.1.0-beta.394` it reads:

```sh
curl --proto '=https' --tlsv1.2 -fsSL https://github.com/StendarCorp/Stendar/releases/download/nightly-0.1.0-beta.394/install.sh | sh
```

Without `curl`, use `wget`:

```sh
wget -qO- https://github.com/StendarCorp/Stendar/releases/download/nightly-0.1.0-beta.394/install.sh | sh
```

`install.sh` downloads the release tarball from the same release page and checks it against the SHA-256 written into the script. It runs nothing from a tarball that does not match. It then unpacks the tarball, runs `stendar install`, and deletes the download. It asks no questions, so an agent can run it for you.

GitHub attests `install.sh` the same way as the tarball, and because the script pins the tarball's SHA-256, checking the script also checks the tarball it installs. To check the script before it runs, download it and verify it with the [GitHub CLI](https://cli.github.com/). Run `gh auth login` first if you have not used the GitHub CLI in this Linux environment.

```sh
curl --proto '=https' --tlsv1.2 -fsSLO https://github.com/StendarCorp/Stendar/releases/download/nightly-0.1.0-beta.394/install.sh
gh attestation verify install.sh --repo StendarCorp/Stendar \
  --signer-workflow StendarCorp/Stendar/.github/workflows/nightly.yml
sh install.sh
```

For a stable release, use `--signer-workflow StendarCorp/Stendar/.github/workflows/release.yml`.

Then continue at [step 3](#3-put-localbin-on-path). To install by hand instead, follow steps 1 and 2.

### 1. Check the tarball

Before you unpack the tarball, check its GitHub build attestation with the [GitHub CLI](https://cli.github.com/). If this is your first time using the GitHub CLI in this Linux environment, run `gh auth login` and sign in to GitHub first. In the directory where you downloaded the tarball, set `version` to the version in its filename. This example uses nightly `0.1.0-beta.394`.

```sh
version=0.1.0-beta.394
gh attestation verify "stendar-${version}-linux-x64.tar.gz" --repo StendarCorp/Stendar \
  --signer-workflow StendarCorp/Stendar/.github/workflows/nightly.yml
```

For a stable release, use `StendarCorp/Stendar/.github/workflows/release.yml` as the signer workflow. Continue once verification succeeds. The attestation identifies the workflow and source commit that produced the file.

### 2. Unpack and install

```sh
tar -xzf "stendar-${version}-linux-x64.tar.gz"
"./stendar-${version}/bin/stendar" install
```

`stendar install` copies the release to `~/.local/share/stendar/releases/<version>`, points `~/.local/share/stendar/current` at it, and links `stendar`, `stendar-mcp-stdio` and `stendar-mcp-http` into `~/.local/bin`. It starts nothing. You can delete the unpacked directory afterwards.

### 3. Put `~/.local/bin` on PATH

When `~/.local/bin` is not on PATH, `stendar install` says so. On Ubuntu and Debian, the default `~/.profile` adds `~/.local/bin` when the directory exists, and a login shell reads `~/.profile`. Run `. ~/.profile`, or log out and back in. A new WSL terminal is a login shell, so opening one also works. If your `~/.profile` has no such lines, add this one and run `. ~/.profile`:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

Check that your shell finds the installed command:

```sh
command -v stendar
stendar --version
```

`command -v stendar` should print `/home/<you>/.local/bin/stendar`. Under WSL, a Windows program named `stendar` can reach your PATH through Windows interop, so make sure `~/.local/bin` comes first.

### 4. Run setup

```sh
stendar setup
```

Setup asks whether to route approvals to you and whether to create recovery codes. It then asks for two different secrets, each twice:

- The **unlock passphrase** decrypts Stendar's stored secrets each time the daemon starts. It proves nothing about you.
- The **login passphrase** proves that you are the human who decides. Commands that read your account or decide something ask for it.

Setup refuses a login passphrase equal to the unlock passphrase. It warns about either one when it is shorter than fifteen characters or on the common-password list. Never give either passphrase, a recovery code, or an exchange key to an agent.

Under WSL, setup prints the `.wslconfig` setting below before it asks anything. Setup then starts the daemon and enrolls you.

### 5. Check the daemon

Setup leaves the daemon running. Check that its `runState` line says `running`.

```sh
stendar daemon status
```

If the daemon stops, run `stendar daemon start` and enter your unlock passphrase. A restart, shutdown, fatal error, or `stendar daemon stop` stops it. Under WSL, `wsl --shutdown`, a WSL update, and a Windows restart also stop it. Sleep pauses a running daemon.

### 6. Connect an AI client

```sh
stendar mcp setup claude-code
```

Use `claude-code`, `codex`, `claude-desktop`, or `cursor`. The `codex` entry also serves the ChatGPT desktop app. The command asks for your login passphrase, writes the client's credential to an owner-only file, and adds the `stendar` entry to the client. It runs `claude mcp add` for Claude Code and `codex mcp add` for Codex, and writes `~/.cursor/mcp.json` for Cursor. Check the entry with `claude mcp list` or `codex mcp list`, or restart Cursor. For Claude Desktop, or with `--print-only`, the command prints the entry for you to add and changes no client file.

### Keep WSL running

Run Stendar inside a WSL 2 distribution, such as Ubuntu 24.04, from your Linux home directory. Setup refuses a state or config directory on a Windows drive such as `/mnt/c`.

WSL can stop a distribution after it goes idle with no Windows program using it. If it does, the daemon stops with it. WSL does not promise that a running daemon keeps the distribution from going idle. To keep the distribution running, run `wsl --update` in PowerShell, because the setting needs WSL 2.5.4 or later and older releases ignore it. WSL 2.3.26 ignored it in testing, and WSL 3.0.5 honored it. Then add these lines to `%USERPROFILE%\.wslconfig` and run `wsl --shutdown`:

```ini
[general]
instanceIdleTimeout=-1
```

With this setting, every WSL distribution stays running and keeps its memory until `wsl --shutdown` or a Windows restart.

### Uninstall

```sh
stendar daemon stop
stendar uninstall
```

`stendar uninstall` removes the installed program and its three launchers. It keeps your state in `~/.local/state/stendar` and your configuration in `~/.config/stendar` by default, and prints both paths. Remove the `stendar` entry from each AI client that you set up.

## Get help

When something goes wrong, run doctor first:

```sh
stendar doctor
```

Doctor prints a report and one next step for each part that needs action. Review the report before you send it to anyone.

To ask a question, post it in [Discussions Q&A](https://github.com/StendarCorp/Stendar/discussions/categories/q-a) or email support@stendar.com. To report a bug or ask for a feature, open a GitHub issue from one of the issue templates. Give the steps that reproduce the bug and the output of `stendar --version`. Never put a passphrase, a recovery code, an API key, a bot token, an agent credential, or an account identifier in an issue or a discussion.

If an exchange key or a bot token may be exposed, revoke it at Coinbase or with Telegram's BotFather first. Then tell us what happened.

To report a security vulnerability, open a private vulnerability report on GitHub, or email security@stendar.com if the form is unavailable or you cannot use GitHub, as [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md) describes. Do not open a public issue for it.

## Risks

Stendar gives you controls and information. It does not make any order a good one, and it does not protect you from loss. Use it only if you understand these risks and can afford to lose everything that you put at risk.

- **Markets.** Prices move fast, liquidity can disappear, and a market order can fill far from the price you expected. You can lose value quickly and completely.
- **Finality.** A filled order cannot be cancelled or reversed by you, by Stendar, or by anyone else.
- **Agents.** An agent can be wrong, can misread your intent, and can follow instructions injected into what it reads. You are responsible for every action of an agent that you authorize, including a standing authorization that lets it act without asking you.
- **Agents on your machine.** An agent with a shell on your OS account can do more than Stendar's commands allow. [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md) lists what it can still do in the beta.
- **Your secrets.** You hold your passphrases, recovery codes, and exchange keys. Recovery codes restore login access only. If you forget the unlock passphrase, you lose access to stored secrets and need a fresh setup.
- **Software.** The beta is early software and has defects. Policies, limits, approvals, and emergency stops can fail or be set wrong. You choose the policies and limits for your installation.
- **Coinbase.** Coinbase can be slow, reject or delay orders, change its rules, go down, or return wrong data. Stendar does not control Coinbase.
- **Your machine.** You secure your device, your OS account, your backups, and your network. Malware on your machine can act as you.
- **Law and tax.** Rules for digital assets, automated trading, and software agents differ between countries and change. You are responsible for your own compliance and taxes.

Past results, plans, and limits do not predict future results. Stendar makes no promise of profit, loss avoidance, execution quality, data accuracy, or uptime.

## Licence

Stendar is open source. The runtime is licensed under the GNU Affero General Public License, version 3 only (AGPL-3.0-only). The root [LICENSE](https://github.com/StendarCorp/Stendar/blob/main/LICENSE) holds its unmodified text. An additional permission under section 7 of that licence, in [LICENSE-ADDITIONAL-PERMISSION](https://github.com/StendarCorp/Stendar/blob/main/LICENSE-ADDITIONAL-PERMISSION), lets a program that reaches Stendar only through MCP, the `stendar` command, or the documented local API use any licence. Code copied from Stendar, and connectors that Stendar loads into its own process, stay under the AGPL. The SDK package `sdk/core` is licensed under the Apache License 2.0. It holds its own `LICENSE` file and says so in its `package.json`.

Copyright 2026 Stendar Corp. and contributors.

Stendar is a trademark of Stendar Corp. The [trademark policy](https://stendar.com/legal/trademark-policy) says how you may use the name, including for a fork or a connector.

## Contribute

Development happens in the public repository [StendarCorp/Stendar](https://github.com/StendarCorp/Stendar). Its GitHub releases carry the builds: nightly builds are prereleases tagged from `main`, and stable builds are tagged releases. [CONTRIBUTING.md](https://github.com/StendarCorp/Stendar/blob/main/CONTRIBUTING.md) says which contributions are open, where to send a pull request, and how to sign the contributor licence agreement.

To build from source, use the Node version in `.nvmrc` and the pnpm version in the root `package.json`:

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

[AGENTS.md](https://github.com/StendarCorp/Stendar/blob/main/AGENTS.md) holds the repository rules for people and coding agents.
