<p align="center"><picture><img src="https://raw.githubusercontent.com/StendarCorp/Stendar/main/.github/stendar-readme-logo.png" alt="Stendar logo" width="160" height="160"></picture></p>

# Stendar

Stendar is open-source financial infrastructure for agents in AI clients such as Codex and Claude Code. When you delegate a financial task, you decide which agents can act, how much they can spend, and when they need your approval.

**We're starting with trading.** In the beta, your agent proposes market orders for your Coinbase Advanced Trade account. Your funds stay with Coinbase. Your exchange API key stays on a device you control.

Stendar runs on that device. It checks each proposal against your limits and approval rules, sends eligible orders to Coinbase, and records what happened in a local audit log.

> **Warning.** If you enable live trading, Stendar can place real orders using your funds. A filled order is final. Read [Risks](#risks) before you connect an account. Nothing in Stendar is financial, investment, legal, or tax advice.

<a name="what-the-alpha-does"></a>

<a name="what-the-beta-does"></a>

## What Stendar does

- Stendar stores your exchange key and other secrets in an encrypted file on your device. Its background service, the daemon, unlocks that file with your unlock passphrase when it starts.
- You enroll as the sole authorized user for your installation. Use your authorization passphrase to sign in, grant permissions, and decide which proposals to approve. Optional single-use recovery codes let you reset this passphrase if you forget it.
- Connect a supported trading account with an API key you create at your venue. A view-only key can read balances. Add trade permission to place orders. If the key can also transfer funds, Stendar warns you and requires your explicit authorization to use it.
- Your agent uses the Model Context Protocol (MCP) to plan a market order and propose it to Stendar. Planning an order moves no funds. The agent can also cancel a pending action, stop itself, or ask you to approve a policy change or a new connection.
- By default, Stendar asks you to approve each proposal that passes your policy and limits. You can allow matching proposals to proceed automatically with a policy rule or a standing authorization. Your trading limits still apply.
- Before Stendar can place a market order, you must manually enable live trading and set limits for the connection, including the maximum amount per order.
- Approve or reject proposals in the terminal, on a paired phone, through an enabled Telegram bot, or from an approval card in a supported app. Each option has its own setup requirements and risks.
- An emergency stop blocks new proposals and cancels work awaiting submission within the scope of the stop. An agent can stop itself. Only the authorized user can lift a stop.
- Stendar keeps a local, hash-chained audit log. You can export it to a file with `stendar audit export`. The export includes a signed manifest you can use to verify the records.
- Use `stendar doctor` to check your installation. For each problem it finds, the report tells you what to do next.

The beta supports Ubuntu 24.04 LTS and Debian 13 on linux-x64, and Ubuntu 24.04 in WSL 2 on Windows 11. The beta has no paper trading mode.

The [documentation](https://docs.stendar.com) covers setup and daily use. During prelaunch, use the installation steps below and `stendar --help` for the command list.

## Where we're going

Our goal is to let you set one spending limit across financial institutions. That limit should hold even if you switch AI clients or let one agent delegate to another.

Suppose two agents share a \$1,000 limit. One submits an order that could cost up to \$600, including fees. The exchange's reply never arrives. The other agent should have only \$400 left to spend while the order is unresolved, even if you replace the first agent.

## Engineering and verification

Stendar checks your rules on your device, independently of the AI model that proposed the order. Our [Coinbase verification tests](https://github.com/StendarCorp/Stendar/blob/main/tooling/verify-stendar/src/scenarios/coinbase-exchange-lifecycle.ts) use a simulated exchange and no real funds.

In one test, the exchange accepts an order, but its reply never reaches Stendar. After a restart, the test checks that Stendar finds the original order and records the fill once without submitting the order again.

## Who builds Stendar

Stendar Corp. builds and maintains Stendar. Stendar does not take custody of your funds. They remain in the accounts you connect. The daemon holds your API key on your device and uses it to submit orders directly to your venue. See [Licence](#licence) for the software licences.

Stendar Corp. offers an optional relay for [paired phones](https://docs.stendar.com/guides/paired-phones/). It is the app's only connection to Stendar Corp. and is off by default. You can enable it with `stendar relay enable --hosted`. Messages are encrypted end to end, so the relay cannot read their contents. It does see connection metadata such as IP addresses. With the relay off, the app sends nothing to Stendar Corp. The company shows no ads and sells no data. The software and relay are currently free.

- [Privacy Notice](https://stendar.com/legal/privacy/)
- [Terms](https://stendar.com/legal/terms)
- [Risk](https://stendar.com/legal/risk)

<a name="install-the-alpha"></a>

## Install the beta

Each beta build needs a fresh installation with fresh data. If you already use Stendar, follow [Move to a new beta build](https://docs.stendar.com/getting-started/installation/#move-to-a-new-beta-build) before replacing your installation. You can set up Stendar and connect an AI client before connecting a trading account.

### Install with one command

Open [Stendar releases](https://github.com/StendarCorp/Stendar/releases). Choose the stable release marked **Latest**, or the newest nightly if GitHub lists only prereleases. In your Linux or WSL terminal, run the install command shown on the release you chose. The installer downloads that release, checks its SHA-256 digest, and installs it under your user account.

<a name="1-check-the-tarball"></a>

<a name="2-unpack-and-install"></a>

To verify the install script before running it, follow the attestation instructions on the same release page. To install by hand, download the archive from that release and follow [Check the tarball](https://docs.stendar.com/getting-started/#1-check-the-tarball) and [Unpack and install](https://docs.stendar.com/getting-started/#2-unpack-and-install). Node, the daemon, the `stendar` command, and both MCP servers are included.

The release tarball ships the text of the GNU Affero General Public License, version 3 only, in `LICENSE`, its additional permission in `LICENSE-ADDITIONAL-PERMISSION`, and the licences of the bundled third-party software in `THIRD_PARTY_NOTICES.txt`. Setup prints the licence path.

The complete corresponding source of each build is public in [StendarCorp/Stendar](https://github.com/StendarCorp/Stendar) at the commit that its release page names. `stendar --version` prints a link to that commit.

<a name="3-put-localbin-on-path"></a>

### Put `~/.local/bin` on PATH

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

<a name="4-run-setup"></a>

### Run setup

```sh
stendar setup
```

During setup, you choose whether to receive approval requests that have no other route. Setup then asks you to choose two different passphrases and type each one twice.

- **Unlock passphrase.** When you run `stendar daemon start`, enter this passphrase to decrypt the file that holds your exchange key and other stored secrets.
- **Authorization passphrase.** Enter this at the CLI's `Login passphrase:` prompt to sign in as the authorized user. This is the passphrase you use at the terminal to view account details, connect an AI client, or approve a proposal.

Setup can also generate single-use recovery codes. Save them offline when they appear. If you forget your authorization passphrase, run `stendar recover` and use one code to set a new one. Recovery codes work only for that passphrase. Keep both passphrases, your codes, and your exchange key private. Never give them to an agent.

Under WSL, setup prints the `.wslconfig` setting below before it asks anything. Setup then starts the daemon and enrolls you.

<a name="5-check-the-daemon"></a>

### Check the daemon

Setup leaves the daemon running. Check that its `runState` line says `running`.

```sh
stendar daemon status
```

If the daemon stops, run `stendar daemon start` and enter your unlock passphrase. A restart, shutdown, fatal error, or `stendar daemon stop` stops it. Under WSL, `wsl --shutdown`, a WSL update, and a Windows restart also stop it. Sleep pauses a running daemon.

<a name="6-connect-an-ai-client"></a>

### Connect an AI client

```sh
stendar mcp setup claude-code
```

Use `claude-code`, `codex`, `claude-desktop`, or `cursor`. The `codex` entry also serves the ChatGPT desktop app. The command asks for your authorization passphrase, writes the client's credential to an owner-only file, and adds the `stendar` entry to the client. It runs `claude mcp add` for Claude Code and `codex mcp add` for Codex, and writes `~/.cursor/mcp.json` for Cursor. Check the entry with `claude mcp list` or `codex mcp list`, or restart Cursor. For Claude Desktop, or with `--print-only`, the command prints the entry for you to add and changes no client file.

### Keep WSL running

If you want Stendar to keep running after you close the last WSL terminal, configure WSL to keep idle distributions running. This setting applies to every WSL distribution on your machine.

Keep Stendar's configuration and state in your Linux home directory. In PowerShell, run `wsl --update`, then add these lines to `%USERPROFILE%\.wslconfig` on Windows.

```ini
[general]
instanceIdleTimeout=-1
```

Save the file, then run `wsl --shutdown` in PowerShell to apply the change. This stops all running WSL distributions. Reopen your Linux terminal and run `stendar daemon start` to start Stendar again. With the idle timeout disabled, running distributions keep their memory after you close the terminal. See [Keep WSL running](https://docs.stendar.com/getting-started/installation/#keep-wsl-running) for version requirements.

### Uninstall

```sh
stendar daemon stop
stendar uninstall
```

`stendar uninstall` removes the installed release and the three commands it linked into `~/.local/bin`. It keeps your state in `~/.local/state/stendar` and your configuration in `~/.config/stendar` by default, and prints both paths. Remove the `stendar` entry from each AI client that you set up.

## Get help

Run `stendar doctor` to check your installation. For each problem it finds, the report suggests a next step.

To contact Stendar Corp., use GitHub, email, or [@StendarCorp on X](https://x.com/StendarCorp). Stendar has no in-app support channel, remote support tunnel, or telemetry. Logs, crash information, and diagnostic reports stay on your device until you choose to share them. Review any output before you send it.

- **Ask a usage question.** Post in [GitHub Discussions Q&A](https://github.com/StendarCorp/Stendar/discussions/categories/q-a) or email [support@stendar.com](mailto:support@stendar.com).
- **Report a bug.** Open a [GitHub bug report](https://github.com/StendarCorp/Stendar/issues/new?template=bug_report.yml) or email [support@stendar.com](mailto:support@stendar.com). Include the output of `stendar --version`, what you expected, what happened, and the steps to reproduce it. For a feature suggestion, use the [feature request form](https://github.com/StendarCorp/Stendar/issues/new?template=feature_request.yml).
- **Report a security issue privately.** Open a [private vulnerability report](https://github.com/StendarCorp/Stendar/security/advisories/new) or email [security@stendar.com](mailto:security@stendar.com) if you cannot use the form. See the [security policy](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md).

Keep passphrases, recovery codes, API keys, bot tokens, agent credentials, and account identifiers out of reports. If an exchange API key may be exposed, revoke it at the venue that issued it. Revoke an exposed Telegram bot token through BotFather before contacting support.

## Risks

Stendar gives you controls and information. It does not make any order a good one, and it does not protect you from loss. Use it only if you understand these risks and can afford to lose everything that you put at risk.

- **Markets.** Prices move fast, liquidity can disappear, and a market order can fill far from the price you expected. You can lose value quickly and completely.
- **Finality.** A filled order cannot be cancelled or reversed by you, by Stendar, or by anyone else.
- **Agents.** An agent can be wrong, can misread your intent, and can follow instructions injected into what it reads. You are responsible for every action of an agent that you authorize, including a standing authorization that lets it act without asking you.
- **Agents on your machine.** An agent with a shell on your OS account can do more than Stendar's commands allow. [SECURITY.md](https://github.com/StendarCorp/Stendar/blob/main/SECURITY.md) lists what it can still do in the beta.
- **Your secrets.** You hold your passphrases, recovery codes, and exchange keys. Recovery codes let you reset your authorization passphrase. If you forget the unlock passphrase, you lose access to stored secrets and need a fresh setup.
- **Software.** The beta is early software and has defects. Policies, limits, approvals, and emergency stops can fail or be set wrong. You choose the policies and limits for your installation.
- **Trading venues.** Your venue may delay or reject an order, change its rules, go offline, or report incorrect data. Stendar has no control over how the venue processes orders.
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
