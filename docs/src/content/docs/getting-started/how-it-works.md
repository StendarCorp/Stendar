---
title: How Stendar works
description: The parts of Stendar, how they fit together, and what happens to one order from the agent's request to the audit log.
---

Stendar sits between your agent and your exchange account. The agent proposes an order. Stendar checks your rules, sends eligible orders to your exchange, and records what happened on the computer that runs Stendar.

This page names each part and follows one order through them. Each section links the guide that covers the details.

## The parts

### The daemon

The daemon is the Stendar program that runs in the background on your computer. It holds your secrets, applies your policy and limits, sends orders to your exchange, and writes the books and the audit log. Every other part talks to the daemon.

On a user install, `stendar setup` starts the daemon. Run `stendar daemon start` after a reboot and enter your unlock passphrase to open the encrypted secret file. A [system service](/guides/headless-server/#reboots-outages-and-a-locked-service) can unlock automatically. [Installation](/getting-started/installation/) explains when the daemon stops and what it writes.

### You and the `stendar` command

Setup enrolls you as the human who decides. You prove that you are that human with your login passphrase, which is a different secret from the unlock passphrase. You use the `stendar` command at a terminal to connect accounts, set limits, decide proposals, and read the record. [CLI commands](/guides/cli/) lists the commands.

<span id="the-ai-client-and-its-agent-credential"></span>
<span id="the-si-client-and-its-agent-credential"></span>

### The client and its agent credential

An agent client is the program you work in. The agent is the model working inside it on your behalf.

`stendar mcp setup <client>` gives the client an agent credential. The credential is a secret in an owner-only file on your computer. The daemon ties it to the agent and to the scopes the agent holds, such as planning and proposing orders. The client's configuration names the credential and never holds the secret. The agent never needs your exchange key or either passphrase. See [Connect an agent client](/guides/mcp/) for setup instructions.

### The MCP server and its tools

A local client starts `stendar-mcp-stdio`, Stendar's server for the Model Context Protocol (MCP). The server reads the agent credential and passes tool calls to the daemon. The [agent tools](/guides/mcp/#agent-tools) let the agent read records, plan and propose trades, and ask you for changes. The agent cannot use them to approve a proposal or withdraw funds.

A client with [card approvals](/guides/mcp/#approve-on-a-card) enabled can answer its own card without showing it to you. Stendar counts the answer as your decision and records that it came from the agent's app. Card approvals are off until you turn them on.

<span id="the-coinbase-connection"></span>

### The exchange connection

A connection links your exchange account to the daemon. Give the API key only the permissions Stendar needs. Leave transfers disabled. Your exchange enforces the key's permissions independently of Stendar. See [Connect your exchange account](/guides/coinbase/) for setup instructions.

Enter your key directly into Stendar's prompt. Never share it with your agent or paste it into a chat. The daemon stores the key in the same encrypted file as your other secrets and uses it to sign requests to your exchange. No connection record, audit record, command output, or diagnostic contains the key.

### Limits and policy

Two sets of rules decide what an order may do.

- The capability controls belong to one connection. They say whether live trading is on, which products the agent may trade, the most one order may cost, and how much and how many orders a day or another window allows. Live trading is off until you turn it on, and no limit has a default amount. [Live trading controls](/guides/live-controls/) explains each field.
- The policy decides what happens to a proposal that passes those controls: `allow`, `approval_required`, or `deny`. The default policy requires approval. A matching standing authorization can supply it. [Financial controls](/guides/financial-controls/) covers policy rules.

### Standing authorizations

A standing authorization is a grant you accept once, at a terminal. It approves proposals inside its limits for you, such as small BTC buys up to an amount per day, so they run without asking you each time. It never overrides a `deny` rule. Any agent with a shell on your OS account can use a grant up to its limits, so keep them small. [Financial controls](/guides/financial-controls/) shows how to request and revoke one.

### Places to decide

When a proposal waits for you, you can decide it in any of these places:

- At a terminal, with `stendar proposals decide` or `stendar proposals review` and your login passphrase.
- On an approval card in a [client that displays it](/guides/mcp/#approve-on-a-card), after you turn card approvals on for its credential.
- In a Telegram bot that you create and own, after you turn its decisions on.
- On a [paired phone](/guides/paired-phones/#check-the-page-the-relay-serves), after checking its page, registering a passkey, and turning on approvals.

The first valid decision wins, wherever you make it. Each place trusts something different. [How approvals work](/guides/financial-controls/#how-approvals-work) compares them.

### The audit log and the books

The daemon writes every proposal, decision, and order to an audit log on your computer. Each record is chained to the one before it by a hash, so `stendar audit verify` can check that the chain is unbroken, and `stendar audit export` writes a copy with a signed evidence manifest. The books hold the orders, fills, and fees of your actions and the balances that the daemon reads from your exchange.

### What reaches Stendar Corp.

The installed software sends no telemetry, crash reports, or automatic diagnostic uploads to Stendar Corp. Your exchange receives order requests, and the client or integrations you choose can receive financial details. See the [Privacy Policy](https://stendar.com/legal/privacy-policy/#8-third-party-services-you-use-with-stendar).

The optional Stendar-operated relay for a paired phone is off by default. It forwards end-to-end encrypted traffic between the daemon and your phone that it cannot read, and it sees connection metadata such as IP addresses. The same host serves the phone page, which reads what the daemon sends the phone. You can run your own relay instead. [Approve from your phone](/guides/paired-phones/) explains the relay.

## The life of one order

This example follows a buy order under the default policy.

1. **The agent plans.** The agent calls `stendar_exchange_plan` with the connection, the product, and the amount. It may add a worst price. Without one, the daemon sets it from the exchange's live price plus the margin in the capability controls. The daemon checks the capability controls, works out the most the order can cost with fees, and stores an inert plan. The agent gets the plan's ID, its digest, a preview of the terms, and a readiness check for each control.
2. **The agent proposes.** The agent calls `stendar_plan_propose` with the plan's ID and digest. The daemon records an action and checks your policy and your standing authorizations. A denied proposal stops here. A proposal that a standing authorization or an `allow` rule covers skips to step 4.
3. **The proposal waits for you.** Under the default policy, the action waits as `awaiting_approval`, and the agent's result names `stendar proposals decide` with the action ID. You read the terms in one of the places to decide and approve or reject. A rejected proposal stops here.
4. **The daemon sends the order.** The daemon checks the capability controls again when the order starts and just before it records a submission attempt. It reserves the order's worst-case cost against your rolling limits. It asks the exchange for the current price. If the plan specifies a fee rate, the daemon also asks the exchange for that rate. If the plan expired, or the order no longer fits a bound you approved, such as the worst price, the fee limit, or the worst-case total, the daemon sends nothing and the action ends as `plan_stale`. If the exchange does not provide the price or a required fee rate, the daemon records no attempt and sends nothing, and the action stays `scheduled` until it can ask again. Otherwise it records a submission attempt, moves the action to `executing`, and then sends one order to the exchange.
5. **The exchange responds.** The daemon records the outcome once, with its fills and fees, and the books show them. The action ends as `succeeded`, `partially_succeeded`, or `failed`. If the daemon cannot settle the outcome, the action waits as `reconciliation_required` and the order may have executed. For example, after a restart the daemon may be unable to tell whether the exchange received the order or how much of it the exchange filled. The daemon never sends the order a second time. [What an order's record proves](/guides/live-controls/#what-an-orders-record-proves) says what a recorded attempt and each state show. [Follow the order](/getting-started/first-order/#6-follow-the-order) lists every state an action can end in.
6. **The audit log keeps the record.** Each step above adds a record to the audit log, including how each decision was made.

[Place your first order](/getting-started/first-order/) walks through these steps with a small real order.

## Where to read next

- [Security model](/guides/security/) says what Stendar protects and what an agent on your OS account can still do.
- [Glossary](/guides/glossary/) defines the terms these pages use.
- [FAQ](/guides/faq/) answers common questions before and after you install.
