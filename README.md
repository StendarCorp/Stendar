<p align="center"><img src="https://raw.githubusercontent.com/StendarCorp/Stendar/main/.github/stendar-logo.png" alt="Stendar logo" width="120"></p>

# Stendar

Stendar is a local control plane for AI agents that trade. It runs on your machine and holds your exchange key. It checks each order an agent proposes against the policy and limits you set, asks you to decide what they do not allow, places the order, and records every step in an audit log on your machine. Agents connect through MCP. You decide through the `stendar` command.

> **Warning:** This software places real orders with real money on accounts you connect, when you or your agent tell it to. An order that fills cannot be undone. Read [Risks](#risks) before you connect an account. Nothing in Stendar is financial, investment, legal, or tax advice.

## What the alpha does

The current build is an alpha for linux-x64. It does these things:

- Runs a local daemon that keeps your secrets in an encrypted file. Your unlock passphrase decrypts that file each time the daemon starts.
- Enrolls you as the one human who decides, with a login passphrase and optional single-use recovery codes.
- Connects a Coinbase Advanced Trade account with an API key that you create. It refuses a key that can transfer funds unless you accept that risk with a flag.
- Gives AI clients eight MCP tools. An agent can plan an exchange order, propose it, ask you for a policy change or a new connection, cancel an action, and stop itself. A plan moves no money, and a request grants nothing until you accept it.
- Checks each proposal against your policy. The default policy sends every proposal to you for approval.
- Trades Coinbase market orders under capability controls and limits that you set. Every live control starts off, and no limit has a default amount.
- Takes your decision at the terminal, or from a Telegram bot that you own, under a per-action cap that you choose.
- Lets an agent act without asking you each time, inside a standing authorization whose limits you name.
- Stops an agent, a connection, or the whole installation with an emergency stop. An agent can stop itself. Only a human lifts a stop.
- Keeps a hash-chained audit log, and exports it with a signed evidence manifest.
- Reports the state of each part, with one next step for each problem, through `stendar doctor`.

The alpha supports Ubuntu 24.04 LTS and Debian 13 on linux-x64, and Ubuntu 24.04 in WSL 2 on Windows 11. It does not support macOS, native Windows, WSL 1, or linux-arm64. It has no paper mode on Coinbase and no other venue.

The [documentation](https://docs.stendar.com) has a guide for each task and a reference for every command.

## Who builds Stendar

Stendar Corp. builds and maintains Stendar, and [Licence](#licence) gives its licences. Stendar Corp. holds no funds or keys and places no orders. Your funds stay in your Coinbase account, and your keys stay on your machine. You or your agent propose each trade. The local daemon on your machine sends to Coinbase, with your own API key, each trade that your policy allows, a standing authorization covers, or you approve.

The only Stendar Corp. service the app can use is the optional Stendar-operated relay for a [paired phone](https://docs.stendar.com/guides/paired-phones/). It stays off unless you turn it on with `stendar relay enable --hosted`, it forwards end-to-end encrypted traffic that it cannot read, and it sees connection metadata such as IP addresses. Apart from that relay, the app sends Stendar Corp. nothing. Stendar Corp. shows no ads and sells no data, and it charges nothing for the software or the relay today.

## Install the alpha

Download the tarball `stendar-<version>-linux-x64.tar.gz` from a release on the [Stendar releases page](https://github.com/StendarCorp/Stendar/releases). A stable release is marked Latest. A nightly prerelease, tagged `nightly-<version>`, is built from `main` each day that `main` changes. The tarball holds its own Node runtime, the `stendar` command, the local daemon, and the `stendar-mcp-stdio` server that AI clients start. Installing it needs no root, no network, and no other Node.

An alpha build's version reads `0.1.0-beta.<n>`. An alpha install is not upgraded: each new alpha build is a fresh install with fresh data, and installing one over another is refused.

The release tarball ships the text of the GNU Affero General Public License, version 3 only, in `LICENSE`, its additional permission in `LICENSE-ADDITIONAL-PERMISSION`, and the licences of the bundled third-party software in `THIRD_PARTY_NOTICES.txt`. Setup prints the licence path.

The complete corresponding source of each build is public in [StendarCorp/Stendar](https://github.com/StendarCorp/Stendar) at the commit that its release page names. `stendar --version` prints a link to that commit.

### 1. Check the tarball

Before you unpack the tarball, check its GitHub build attestation with the [GitHub CLI](https://cli.github.com/):

```sh
gh attestation verify stendar-<version>-linux-x64.tar.gz --repo StendarCorp/Stendar
```

The command must report that verification succeeded. If it fails, delete the file and do not run it. To also confirm that the tarball is a stable release rather than a nightly prerelease, add `--signer-workflow StendarCorp/Stendar/.github/workflows/release.yml`. A passing check proves that a workflow run in the StendarCorp/Stendar repository built and published this exact file from the commit that the release page links. It does not prove that the code is free of bugs.

### 2. Unpack and install

```sh
tar -xzf stendar-<version>-linux-x64.tar.gz
./stendar-<version>/bin/stendar install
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

Setup refuses a login passphrase equal to the unlock passphrase. It warns about either one when it is shorter than fifteen characters or on the common-password list. Never give either passphrase, a recovery code, or an exchange key to an AI agent.

Under WSL, setup prints the `.wslconfig` setting below before it asks anything. Setup then starts the daemon and enrolls you.

### 5. Start the daemon after each boot

The daemon runs until you run `stendar daemon stop`, the machine restarts or shuts down, or the daemon hits a fatal error. Under WSL, `wsl --shutdown`, a WSL update, and a Windows restart also stop it. Sleep pauses it. Start it again after each of these:

```sh
stendar daemon start
stendar daemon status
```

`stendar daemon start` asks for the unlock passphrase.

### 6. Connect an AI client

```sh
stendar mcp setup claude-code
```

Use `claude-code`, `codex`, `claude-desktop`, or `cursor`. The `codex` entry also serves the ChatGPT desktop app. The command asks for your login passphrase, writes the client's credential to an owner-only file, and prints the command or configuration entry to add to that client. Stendar edits no client file.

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

`stendar uninstall` removes the program and the two links. It keeps your state in `~/.local/state/stendar` and your configuration in `~/.config/stendar`, and prints both paths. Remove the `stendar` entry from each AI client that you set up.

## Get help

When something goes wrong, run doctor first:

```sh
stendar doctor
```

Doctor prints a report and one next step for each part that needs action. Review the report before you send it to anyone.

To ask a question, post it in [Discussions Q&A](https://github.com/StendarCorp/Stendar/discussions/categories/q-a) or email support@stendar.com. To report a bug or ask for a feature, open a GitHub issue from one of the issue templates. Give the steps that reproduce the bug and the output of `stendar --version`. Never put a passphrase, a recovery code, an API key, a bot token, an agent credential, or an account identifier in an issue or a discussion.

If an exchange key or a bot token may be exposed, revoke it at Coinbase or with Telegram's BotFather first. Then tell us what happened.

To report a security vulnerability, open a private vulnerability report on GitHub, or email support@stendar.com if the form is unavailable or you cannot use GitHub, as [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md) describes. Do not open a public issue for it.

## Risks

Stendar gives you controls and information. It does not make any order a good one, and it does not protect you from loss. Use it only if you understand these risks and can afford to lose everything that you put at risk.

- **Markets.** Prices move fast, liquidity can disappear, and a market order can fill far from the price you expected. You can lose value quickly and completely.
- **Finality.** A filled order cannot be cancelled or reversed by you, by Stendar, or by anyone else.
- **Agents.** An AI agent can be wrong, can misread your intent, and can follow instructions injected into what it reads. You are responsible for every action of an agent that you authorize, including a standing authorization that lets it act without asking you.
- **Agents on your machine.** An agent with a shell on your OS account can do more than Stendar's commands allow. [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md) lists what it can still do in the alpha.
- **Your secrets.** You hold your passphrases, recovery codes, and exchange keys. In the alpha, recovery codes do not recover the unlock passphrase. If you forget it, you reinstall and lose the audit log and the books.
- **Software.** The alpha is early software and has defects. Policies, limits, approvals, and emergency stops can fail or be set wrong. You can turn any control off, and Stendar lets you.
- **Coinbase.** Coinbase can be slow, reject or delay orders, change its rules, go down, or return wrong data. Stendar does not control Coinbase.
- **Your machine.** You secure your device, your OS account, your backups, and your network. Malware on your machine can act as you.
- **Law and tax.** Rules for digital assets, automated trading, and AI agents differ between countries and change. You are responsible for your own compliance and taxes.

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

