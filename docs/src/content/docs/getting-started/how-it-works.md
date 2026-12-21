---
title: How Stendar works
description: The parts of Stendar, how they fit together, and what happens to one order from the agent's request to the audit log.
---

Stendar sits between an agent and your Coinbase account. The agent asks for an order. Stendar checks the order against your limits and your policy, asks you when it needs to, sends the order to Coinbase, and records what happened. Your exchange key, your rules, and the record of every decision stay on your computer.

This page names each part and follows one order through them. Each section links the guide that covers the details.

## The parts

### The daemon

The daemon is the Stendar program that runs in the background on your computer. It holds your secrets, applies your policy and limits, sends orders to Coinbase, and writes the books and the audit log. Every other part talks to the daemon.

`stendar setup` starts the daemon the first time. On a user install, you start it again after a reboot with `stendar daemon start`. The daemon keeps your secrets in an encrypted file, and the unlock passphrase decrypts that file each time the daemon starts. While the daemon is down, nothing in Stendar runs. [Installation](/getting-started/installation/) says when the daemon stops and what it writes.

### You and the `stendar` command

Setup enrolls you as the human who decides. You prove that you are that human with your login passphrase, which is a different secret from the unlock passphrase. You use the `stendar` command at a terminal to connect accounts, set limits, decide proposals, and read the record. [CLI commands](/guides/cli/) lists the commands.

### The AI client and its agent credential

An AI client is the program you work in, such as Claude Code, Codex CLI, Cursor, Claude Desktop, or the ChatGPT desktop app. The agent is the model working inside it on your behalf.

`stendar mcp setup <client>` gives the client an agent credential. The credential is a secret in an owner-only file on your computer. The daemon ties it to the agent and to the scopes the agent holds, such as planning and proposing orders. The client's configuration names the credential and never holds the secret. The agent never needs your exchange key or either passphrase. [Connect an AI client](/guides/mcp/) covers each client.

### The MCP server and its tools

The AI client starts `stendar-mcp-stdio`, Stendar's server for the Model Context Protocol, or MCP. The server reads the agent credential and passes the agent's tool calls to the daemon. It registers nine tools. Every agent gets the same eight:

- `stendar_capabilities` reports which tools the agent can use now.
- `stendar_query` reads records the agent may see, such as its own actions.
- `stendar_exchange_plan` stores an order plan. A plan moves no money.
- `stendar_plan_propose` submits a stored plan as a proposal.
- `stendar_control_request_create` asks you for a change, such as a standing authorization.
- `stendar_connection_request_create` asks you to connect an account.
- `stendar_action_cancel` asks to cancel an action that has not ended.
- `stendar_emergency_stop` stops work at a scope the agent may stop, such as its own. Only a human lifts a stop.
- `stendar_owner_association_accept` accepts an association you offered the agent's credential.

Through these tools, the agent cannot decide a proposal, accept its own request, or move funds out of an account. The tenth tool, `stendar_approval_card_answer`, carries your answer from an approval card. The card in your AI client calls it when you press Approve or Reject, and an AI client that follows MCP Apps does not list it to the agent. [Approve on a card](/guides/mcp/#approve-on-a-card) says what happens in other clients.

### The Coinbase connection

A connection links one Coinbase Advanced Trade portfolio to the daemon. You create the API key at Coinbase, restrict it to a portfolio of its own, and give it view and trade permission without transfer permission. You type the key into Stendar's own prompt, never into an AI chat. The daemon stores the key in the same encrypted file as your other secrets and uses it to sign each request to Coinbase. No connection record, audit record, command output, or diagnostic contains the key.

The key's permissions and the money in that portfolio are the limit that Coinbase enforces, whatever happens on your computer. [Connect Coinbase](/guides/coinbase/) walks through the key.

### Limits and policy

Two sets of rules decide what an order may do.

- The capability controls belong to one connection. They say whether live trading is on, which products the agent may trade, the most one order may cost, and how much and how many orders a day or another window allows. Live trading is off until you turn it on, and no limit has a default amount. [Live trading controls](/guides/live-controls/) explains each field.
- The policy decides what happens to a proposal that passes those controls: `allow`, `approval_required`, or `deny`. The default policy requires your approval for every order. [Financial controls](/guides/financial-controls/) covers policy rules.

### Standing authorizations

A standing authorization is a grant you accept once, at a terminal. It approves proposals inside its limits for you, such as small BTC buys up to an amount per day, so they run without asking you each time. It never overrides a `deny` rule. Any agent with a shell on your OS account can use a grant up to its limits, so keep them small. [Financial controls](/guides/financial-controls/) shows how to request and revoke one.

### Places to decide

When a proposal waits for you, you can decide it in any of these places:

- At a terminal, with `stendar proposals decide` or `stendar proposals review` and your login passphrase.
- On an approval card in a supported AI client, such as Claude Code or Claude Desktop.
- In a Telegram bot that you create and own, after you turn its decisions on.
- On a paired phone, after you register its passkey and turn its decisions on.

The first valid decision wins, wherever you make it. Each place trusts something different. [How approvals work](/guides/financial-controls/#how-approvals-work) compares them.

### The audit log and the books

The daemon writes every proposal, decision, and order to an audit log on your computer. Each record is chained to the one before it by a hash, so `stendar audit verify` can check that the chain is unbroken, and `stendar audit export` writes a copy with a signed evidence manifest. The books hold the orders, fills, and fees of your actions and the balances that the daemon reads from Coinbase.

### What reaches Stendar Corp.

Nothing reaches Stendar Corp. unless you send it. Stendar has no telemetry, crash reporting, update check, or upload. Your keys, orders, balances, and audit log stay on your computer.

The one exception is the optional Stendar-operated relay for a paired phone. It is off until you turn it on. It forwards end-to-end encrypted traffic between the daemon and your phone that it cannot read, and it sees connection metadata such as IP addresses. The same host serves the phone page, which reads what the daemon sends the phone. You can run your own relay instead. [Approve from your phone](/guides/paired-phones/) explains the relay.

## The life of one order

This is what happens when an agent buys on Coinbase under the default policy.

1. **The agent plans.** The agent calls `stendar_exchange_plan` with the connection, the product, and the amount. It may add a worst price. Without one, the daemon sets it from Coinbase's live price plus the margin in the capability controls. The daemon checks the capability controls, works out the most the order can cost with fees, and stores an inert plan. The agent gets the plan's ID, its digest, a preview of the terms, and a readiness check for each control.
2. **The agent proposes.** The agent calls `stendar_plan_propose` with the plan's ID and digest. The daemon records an action and checks your policy and your standing authorizations. A denied proposal stops here. A proposal that a standing authorization or an `allow` rule covers skips to step 4.
3. **The proposal waits for you.** Under the default policy, the action waits as `awaiting_approval`, and the agent's result names `stendar proposals decide` with the action ID. You read the terms in one of the places to decide and approve or reject. A rejected proposal stops here.
4. **The daemon sends the order.** The daemon checks the capability controls again when the order starts and just before it records a submission attempt. It reserves the order's worst-case cost against your rolling limits and asks Coinbase for the price, and for the fee rate when the plan names one. If the plan expired, or the order no longer fits a bound you approved, such as the worst price, the fee limit, or the worst-case total, the daemon sends nothing and the action ends as `plan_stale`. If Coinbase gives no price or no fee rate, the daemon records no attempt and sends nothing, and the action stays `scheduled` until it can ask again. Otherwise it records a submission attempt, moves the action to `executing`, and then sends one market order to Coinbase.
5. **Coinbase answers.** The daemon records the outcome once, with its fills and fees, and the books show them. The action ends as `succeeded`, `partially_succeeded`, or `failed`. If the daemon cannot settle the outcome, the action waits as `reconciliation_required` and the order may have executed. That happens when it does not know whether Coinbase has the order, or when Coinbase accepted the order but the daemon cannot settle what it executed, for example after a restart. The daemon never sends the order a second time. [What an order's record proves](/guides/live-controls/#what-an-orders-record-proves) says what a recorded attempt and each state show. [Follow the order](/getting-started/first-order/#6-follow-the-order) lists every state an action can end in.
6. **The audit log keeps the record.** Each step above adds a record to the audit log, including how each decision was made.

[Place your first order](/getting-started/first-order/) walks through these steps with a small real order.

## Where to read next

- [Security model](/guides/security/) says what Stendar protects and what an agent on your OS account can still do.
- [Glossary](/guides/glossary/) defines the terms these pages use.
- [FAQ](/guides/faq/) answers common questions before and after you install.
