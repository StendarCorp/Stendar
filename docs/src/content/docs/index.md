---
title: Stendar
description: A local control plane for AI agents that trade. It holds your exchange key, checks each order against your policy and limits, asks you to decide, and keeps an audit log on your machine.
---

Stendar is a local control plane for AI agents that trade. It runs on your machine and holds your exchange key. It checks each order an agent proposes against the policy and limits you set, asks you to decide what they do not allow, places the order, and records every step in an audit log on your machine. Agents connect through MCP. You decide through the `stendar` command.

:::caution
Stendar places real orders with real money. An order that fills cannot be undone. Nothing in Stendar is financial, investment, legal, or tax advice. Read the risks in the repository's `README.md` before you connect an account.
:::

## What the alpha does

The current build is an alpha for linux-x64. It connects one Coinbase Advanced Trade account and trades Coinbase market orders. Limit orders are paused in the alpha. It has no paper mode on Coinbase and no other venue. The only Stendar Corp. service the app can use is the optional Stendar-operated relay for a [paired phone](/guides/paired-phones/). It stays off unless you turn it on, it forwards end-to-end encrypted traffic that it cannot read, and it sees connection metadata such as IP addresses. Your funds stay in your Coinbase account, and your keys stay on your machine.

- Install it from the release tarball with [Quick start](/getting-started/). [Installation](/getting-started/installation/) says what the install leaves on your machine.
- Connect Coinbase with [Coinbase](/guides/coinbase/) and [Connections](/guides/connections/).
- Turn on and limit live trading with [Live trading controls](/guides/live-controls/).
- Decide proposals, set policy and standing authorizations, and stop work with [Financial controls](/guides/financial-controls/).
- Decide from a Telegram bot that you own with [Telegram decisions](/guides/telegram-decisions/), or from a phone with [Approve from your phone](/guides/paired-phones/).
- Connect an AI client with [MCP server setup](/guides/mcp/), and an agent that runs elsewhere with [Remote agents](/guides/remote-agents/).
- Run Stendar as a system service on a VPS with [Run Stendar on a headless Linux server](/guides/headless-server/).
- Run Stendar on a computer that an AI agent controls with [Stendar on an agent's own computer](/guides/agent-computer/).
- Look up a command in the [CLI](/guides/cli/) reference, and read a `stendar doctor` report with [Troubleshooting](/guides/troubleshooting/).
- Read what Stendar protects and what an agent on your OS account can still do in the [Security model](/guides/security/).
- Read the [Principles](/concepts/principles/) that shape every default and control.
