---
title: Stendar documentation
description: Connect an agent to your trading account, set limits on its orders, and choose when to approve a trade. Stendar runs on your computer.
---

Stendar connects an agent to your trading account. The agent can propose market orders. You choose what it may trade, how much it may spend, and when it needs your approval. Stendar checks each proposal against those rules and keeps your exchange key and a record of each decision on your computer.

The beta supports market orders on Coinbase Advanced Trade. [Paper trading is unavailable](/guides/live-controls/#no-paper-mode-on-coinbase). You can install Stendar and connect a [super intelligence (SI) client](/guides/glossary/#si-client) before adding an exchange account.

New to Stendar? [How Stendar works](/getting-started/how-it-works/) explains the parts and how they fit together. The [glossary](/guides/glossary/) defines the terms these pages use.

:::caution
If you enable live trading, Stendar can place real orders using your funds. A filled order is final. Nothing in Stendar is financial, investment, legal, or tax advice. Read the [Risk Disclosure](https://stendar.com/legal/risk/) before you connect an account.
:::

## Install and connect

1. [Install Stendar and connect your agent](/getting-started/). Check [supported platforms](/getting-started/installation/#supported-platforms) first. To identify an existing build, run `stendar --version`. For instructions specific to that build, see the README included with it.
2. [Connect Coinbase](/guides/coinbase/) with a key restricted to a dedicated portfolio. Give the key view permission to read balances. Add trade permission only if you plan to trade. Leave transfer permission off.
3. Live trading starts off. Before you enable it, [check who can stop trading](/guides/financial-controls/#emergency-stop-and-resume), review [how orders are approved](/guides/financial-controls/#how-approvals-work), and [set trading limits](/guides/live-controls/).
4. [Place your first order](/getting-started/first-order/).

To find where each SI client keeps its configuration, see [Connect an SI client](/guides/mcp/).

## Choose how to approve

Use the `stendar` command at a terminal you control. To decide away from the terminal, you can connect [your own Telegram bot](/guides/telegram-decisions/) or [pair a phone](/guides/paired-phones/). The optional Stendar-operated phone relay forwards encrypted traffic and sees connection metadata such as IP addresses. It stays off until you enable it.

## Run Stendar elsewhere

- [Run Stendar as a system service on a headless Linux server](/guides/headless-server/).
- [Connect an agent that runs on another computer](/guides/remote-agents/).
- [Understand the limits of running Stendar on an agent-controlled computer](/guides/agent-computer/).

## Look up a command or behavior

- Use [CLI commands](/guides/cli/) or [troubleshoot with `stendar doctor`](/guides/troubleshooting/).
- [Manage account connections and read balances](/guides/connections/).
- Read the [security model](/guides/security/).

## Get help

Read the [FAQ](/guides/faq/) and the [troubleshooting guide](/guides/troubleshooting/). [Get help](/guides/troubleshooting/#get-help) says where to ask a question and how to report a bug or a vulnerability.
