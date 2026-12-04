---
title: FAQ
description: Short answers to the questions people ask before and just after they install Stendar, with a link to the page behind each answer.
---

## Before you install

### What is Stendar and who is it for?

Stendar connects an agent to your trading account. The agent can propose market orders, and you choose what it may trade, how much it may spend, and when it needs your approval. Stendar is for people who want an agent in their AI client to trade on Coinbase under their own limits, with the key and the record kept on their own computer. [How Stendar works](/getting-started/how-it-works/) describes the parts.

### Can the agent withdraw or transfer my money?

The agent's tools can plan and propose exchange orders, and none of them transfers or withdraws funds. Connect a Coinbase key with view and trade permission and no transfer permission. Stendar refuses a key that can transfer funds unless you pass `--accept-withdrawal-risk`. A trade-only key can still lose money through bad trades, so fund its portfolio with only what you are willing to lose, as [Connect Coinbase](/guides/coinbase/) explains.

### Does Stendar Corp. see my keys, orders, or balances?

No. Your exchange key, your orders, your balances, and your audit log stay on your computer, and Stendar has no telemetry, crash reporting, update check, or upload. The one exception is the optional Stendar-operated relay for a paired phone, which is off until you turn it on. It forwards end-to-end encrypted traffic that it cannot read and sees connection metadata such as IP addresses, and the same host serves the phone page, which reads what the daemon sends the phone. [Approve from your phone](/guides/paired-phones/) explains the relay.

### What does it cost?

The beta is free to download and run. Its source is open under the licences that [Installation](/getting-started/installation/) names. Coinbase charges its own trading fees, and each plan shows the most its fee can be.

### Which exchanges and AI clients work?

The beta supports market orders on Coinbase Advanced Trade. It names five AI clients: Claude Code, Codex CLI, Cursor, Claude Desktop, and the ChatGPT desktop app. The ChatGPT desktop app has no Linux version, and on Windows it reads the same configuration as Codex CLI. [Connect an AI client](/guides/mcp/) covers each client.

### Is macOS supported?

macOS support is coming soon. Today Stendar runs on Linux and on Windows 11 with WSL 2. [Installation](/getting-started/installation/) lists the supported platforms.

### Can I practise without real money?

No. Stendar has no paper trading, and Coinbase's sandbox does not simulate fills. You can install Stendar and connect an AI client without an exchange account, and you can read balances with a view-only key. A plan places no order, so your agent can plan without trading. [Live trading controls](/guides/live-controls/) says what planning needs.

## After you install

### What happens when my computer is off or asleep?

While the daemon is down, nothing in Stendar runs. Proposals wait, standing authorizations do not run, messaging channels stop sending and reading messages, and your AI client gets a `runtime_unreachable` result. Sleep pauses the daemon, and a plan whose expiry passes while the computer sleeps fails closed. After a reboot, run `stendar daemon start` and type your unlock passphrase, as [Installation](/getting-started/installation/) explains.

### What if I forget a passphrase?

A recovery code replaces a forgotten login passphrase through `stendar recover`, if you have recovery codes. The beta cannot recover a forgotten unlock passphrase. Without it the daemon cannot decrypt its secrets, so you start again with a fresh install and lose its audit log and books. [Installation](/getting-started/installation/) explains both passphrases.

### Can the agent approve its own orders?

Through its tools, an agent cannot decide a proposal or accept its own request. An agent that can run code as you on your OS account can still do more, such as answer its own approval card. [Security model](/guides/security/) lists what such an agent can do and how a trade-only key bounds it.

### How do I approve an order when I am away from my computer?

Connect a [Telegram bot that you own](/guides/telegram-decisions/) or [pair a phone](/guides/paired-phones/), then turn on decisions for it with a cap you choose. The daemon must be running and awake to send the message and read your answer. [How approvals work](/guides/financial-controls/#how-approvals-work) compares what each place trusts.

### How do I update to a new build?

Each new beta build starts with fresh data, and Stendar does not check for updates itself. Watch the [releases page](https://github.com/StendarCorp/Stendar/releases). To move, stop the daemon, uninstall, install the new build with `--set-aside-old-data`, run setup, and set up each AI client again, as [Move to a new beta build](/getting-started/installation/#move-to-a-new-beta-build) describes.

### Where do I get help or report a bug or a vulnerability?

Run `stendar doctor` first, and read [Troubleshooting](/guides/troubleshooting/) for each cause it reports. [Get help](/guides/troubleshooting/#get-help) says where to ask a question and how to report a bug or a vulnerability.
