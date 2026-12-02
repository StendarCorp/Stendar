---
title: Get started with Stendar
description: Connect an agent to your trading account, set limits on its orders, and choose when to approve a trade. Stendar runs on your computer.
---

Stendar connects an agent to your trading account. The agent can propose market orders. You choose what it may trade, how much it may spend, and when it needs your approval. Stendar checks each proposal against those rules and keeps your exchange key and a record of each decision on your computer.

The current beta supports market orders on Coinbase Advanced Trade. [Paper trading is unavailable](/guides/live-controls/#no-paper-mode-on-coinbase). You can install Stendar and connect an AI client before adding an exchange account.

## Install and connect

1. [Install Stendar and connect your agent](/getting-started/). The quick start covers the release download, verification, and setup. See [supported platforms](/getting-started/installation/#supported-platforms) for Linux and Windows 11 with WSL 2.
2. [Connect Coinbase](/guides/coinbase/) with a key restricted to a dedicated portfolio. Give the key view permission to read balances. Add trade permission if you plan to trade. Live trading starts off.
3. If you want to trade, [set live trading limits](/guides/live-controls/) and choose [how orders are approved](/guides/financial-controls/#how-approvals-work).

:::caution
If you enable live trading, Stendar can place real orders using your funds. A filled order is final. Nothing in Stendar is financial, investment, legal, or tax advice. Read the [risks in the Stendar README](https://github.com/StendarCorp/Stendar#risks) before you connect an account.
:::

For client-specific configuration, see [MCP server setup](/guides/mcp/).

## Choose how to approve

Use the `stendar` command at a terminal you control. To decide away from the terminal, you can connect [your own Telegram bot](/guides/telegram-decisions/) or [pair a phone](/guides/paired-phones/). The optional Stendar-operated phone relay forwards encrypted traffic and sees connection metadata such as IP addresses. It stays off until you enable it.

## Run Stendar elsewhere

- [Run Stendar as a system service on a headless Linux server](/guides/headless-server/).
- [Connect an agent that runs on another computer](/guides/remote-agents/).
- [Understand the limits of running Stendar on an agent-controlled computer](/guides/agent-computer/).

## Look up a command or behavior

- Use the [CLI reference](/guides/cli/) or [troubleshoot with `stendar doctor`](/guides/troubleshooting/).
- [Manage account connections and read balances](/guides/connections/).
- Read the [security model](/guides/security/).
