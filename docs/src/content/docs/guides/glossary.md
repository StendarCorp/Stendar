---
title: Glossary
description: Short definitions of the terms the Stendar docs use, each with a link to the page that covers it.
---

The terms below appear across the Stendar docs. Each entry links the page that covers the term in full.

## Action

The record Stendar keeps for one proposed order, from the proposal to its outcome. An action has a state, such as `awaiting_approval`, `executing`, `succeeded`, or `denied`. `stendar actions show <action-id>` reads it. See [Financial controls](/guides/financial-controls/).

## Agent

The model that works in your AI client and calls Stendar's tools on your behalf. An agent reaches Stendar only with its own agent credential. See [How Stendar works](/getting-started/how-it-works/).

## Agent credential

A secret that names one agent to the daemon and lists its scopes. `stendar mcp setup` issues one for an AI client and writes it to an owner-only file. It lasts 90 days unless you choose a shorter lifetime. The client's configuration names the credential and never holds the secret. See [Connect an AI client](/guides/mcp/).

## AI client

The program you work in that runs an agent, such as Claude Code, Codex CLI, Cursor, Claude Desktop, or the ChatGPT desktop app. The client starts Stendar's MCP server. See [Connect an AI client](/guides/mcp/).

## Approval route

The rule that assigns a proposal or a request to the human who decides it. Setup can create a global route to you, and `stendar routes set global --primary self` creates one later. Without a route, a proposal waits with `approval_destination_unavailable`. The route names who decides, not where. One doctor cause keeps the word for a different check: `no_off_host_approval_route` means that no place to decide exists away from the terminal, as [Off-host approvals](/guides/troubleshooting/#off-host-approvals) explains. See [Financial controls](/guides/financial-controls/).

## Audit log

The record of every proposal, decision, and order, kept on your computer. Each record is chained to the one before it by a hash. `stendar audit verify` checks the chain, and `stendar audit export` writes a copy with a signed evidence manifest. See [CLI commands](/guides/cli/).

## Binding

The connection that a plan trades through. For Coinbase, the binding ID is the connection ID, which starts with `con_`. Plans name it as `bindingId` or `--binding`. See [Live trading controls](/guides/live-controls/).

## Books

The orders, fills, fees, acquisitions, and balances that Stendar records for your connections. `stendar books` reads them. A human reads every books fact, and an agent reads only those linked to its own actions. See [Financial controls](/guides/financial-controls/).

## Capability controls

The settings of one connection that every live order must pass: whether live trading is on, the order types, the products, the per-order limit, the rolling limits, and weak recovery. Their defaults permit no live order. See [Live trading controls](/guides/live-controls/).

## Card approval

An approval or rejection you give on an approval card that Stendar shows in your AI client. The card shows the order's terms and offers Approve and Reject. Card approvals are on or off for each agent credential, and you change them with `stendar credential card-approvals`. The shared card cap and the agent's own cap limit what a card can approve, and the lower one applies. An end time can turn an agent's card approvals off. See [Financial controls](/guides/financial-controls/).

## Connection

A link between one provider account, such as a Coinbase portfolio, and your daemon. Stendar stores the account's key and reads its balances through the connection. See [Connections](/guides/connections/).

## Control-change request

A request to change what agents may do, such as a standing authorization, a policy change, or wider capability controls. An agent can create one, and it grants nothing until a human accepts it with `stendar requests decide`. See [CLI commands](/guides/cli/).

## Custody

How the daemon holds your secrets, such as the Coinbase key and the Telegram bot token. They sit in an encrypted secret file that the unlock passphrase opens when the daemon starts. A system service can open it with a sealed unlock key instead. See [Installation](/getting-started/installation/).

## Daemon

The Stendar program that runs in the background on your computer. It holds your secrets, applies your policy and limits, sends orders, and writes the audit log. `stendar daemon start` starts it. See [Installation](/getting-started/installation/).

## Doctor

The `stendar doctor` command. It checks each part of the installation and prints one next step for each part that needs action. See [Troubleshooting](/guides/troubleshooting/).

## Emergency stop

A stop that cancels work that has not been sent and denies new proposals in its scope. An agent can stop itself. Only a human resumes. See [Financial controls](/guides/financial-controls/).

## Enrollment request

A request to connect a provider account. An agent can create one with `stendar_connection_request_create`. It holds no key, and you fulfill it with `stendar connections fulfill`, which reads the key at its own prompt. See [Connections](/guides/connections/).

## Financial controls

The commands and settings that govern agent proposals: policy, standing authorizations, decisions, approval settings, and emergency stops. See [Financial controls](/guides/financial-controls/).

## Idempotency key

A key that an agent sends with each call that changes state, such as a proposal. The same key returns the same record, so a repeated call makes no second action. See [Connect an AI client](/guides/mcp/).

## Live trading

Placing real orders on a connection. Live trading is off until you turn it on. `stendar capability-controls enable-live` turns it on with the products and limits you choose, and `stendar capability-controls disable` turns it off. See [Live trading controls](/guides/live-controls/).

## Login passphrase

The secret that proves you are the human who decides. Commands that read your account or decide something ask for it. It differs from the unlock passphrase. See [Installation](/getting-started/installation/).

## MCP

The Model Context Protocol, which AI clients use to call tools. Stendar's MCP server, `stendar-mcp-stdio`, registers ten tools: nine that the agent calls and one that only the approval card calls. See [Connect an AI client](/guides/mcp/).

## Notional

The value of an order in money. `quoteNotional` sizes an order in the quote asset, such as 10 USD of BTC. The worst-case notional is the most an order can cost at its worst price, plus its fee bound, in US dollars. Limits and caps compare against the worst-case notional. See [Live trading controls](/guides/live-controls/).

## Owner

The member who owns the installation. Setup records the member who finishes it, and only the owner can grant authority, such as accepting a control-change request or setting an approval route. An installation from before owners were recorded gets its owner on upgrade when the choice is certain, and otherwise reports it in [Troubleshooting](/guides/troubleshooting/#installation-owner) until a member selects themselves with `stendar owner select` and one of their recovery codes, or the daemon's selection proof when they have none.

## Owner association

A link from the owner to one agent credential that lets the credential read the owner's view of records, such as the whole audit log, instead of only its own. A limited association covers the scopes the owner lists. An unrestricted one covers every owner-view operation the credential's own scopes reach, and takes effect only when the agent accepts the owner's offer within ten minutes. An unrestricted one also lets the credential make the owner's decision in a few operations its scopes reach. Clearing the restart hold and resuming after an emergency stop ask the owner each time, and the others ask whenever the change would give any credential more, linked or not. A limited one never makes an owner decision. See [Let an agent credential read the owner's view](/guides/cli/#let-an-agent-credential-read-the-owners-view) and [Let a linked credential decide for you](/guides/cli/#let-a-linked-credential-decide-for-you).

## Paired phone

A phone that you link to the daemon with `stendar relay pair`. It shows waiting proposals and can stop everything. After you register its passkey and turn its decisions on, it can approve up to a cap you choose. See [Approve from your phone](/guides/paired-phones/).

## Plan

An order that Stendar has checked and stored but not sent. `stendar_exchange_plan` or `stendar exchange plan` creates one. A plan shows the order's terms and readiness, places no order, and expires, after 15 minutes by default. See [Live trading controls](/guides/live-controls/).

## Place to decide

Where you approve or reject a waiting proposal: the CLI at a terminal, an approval card in your AI client, a Telegram bot you own, or a paired phone. On a system service, doctor's `approval_route` part reports `no_off_host_approval_route` when you have no place to decide away from the server's terminal. See [How approvals work](/guides/financial-controls/#how-approvals-work).

## Policy

Your rules for proposals that pass the capability controls. A rule can `allow`, require approval with `approval_required`, or `deny`. The default policy requires approval for every order. See [Financial controls](/guides/financial-controls/).

## Posture

The kind of execution a plan asks for. A Coinbase plan on your real account uses `live_rail`. `paper_mode` returns `PAPER_UNAVAILABLE` on Coinbase, and `verification_fixture` belongs to Stendar's own test installations. See [Live trading controls](/guides/live-controls/).

## Proposal

A plan that an agent submits for a decision. Stendar records it as an action, then checks your policy and standing authorizations to allow it, deny it, or wait for you. See [How Stendar works](/getting-started/how-it-works/).

## Rail

The kind of account a connection reaches. An ordinary installation connects your real account on `live_rail`. A connection's balances and plans carry its rail as their posture. See [Connections](/guides/connections/).

## Readiness

The list of checks in a plan, one for each control, each reading `pass`, `fail`, or `informative`. The policy and standing authorization checks read `informative` until the agent proposes. See [Live trading controls](/guides/live-controls/).

## Recovery code

One of eight single-use codes that setup can create. `stendar recover` uses one to replace a forgotten login passphrase. A recovery code does not recover the unlock passphrase. See [CLI commands](/guides/cli/).

## Relay

The service that connects a paired phone to your daemon and serves the phone page. Use the Stendar-operated relay or run your own. It is off until you turn it on, forwards end-to-end encrypted traffic that it cannot read, and sees connection metadata such as IP addresses. See [Approve from your phone](/guides/paired-phones/).

## Scope

A permission that an agent credential holds, such as `exchange:plan`, `actions:propose`, or `actions:approve-on-card`. A call that needs a scope the credential lacks returns `MISSING_SCOPE`. See [Financial controls](/guides/financial-controls/).

## Settlement asset

The currency, USD or USDC, that Coinbase uses to settle a trade on a USD-quoted market. Stendar records it on the connection and books the fees of those trades in it. See [Connect Coinbase](/guides/coinbase/).

## Standing authorization

A grant that you accept once, at a terminal, to approve proposals inside its scope and limits. It ends after 30 days unless its file says otherwise. Any agent with a shell on your OS account can use it up to its limits. See [Financial controls](/guides/financial-controls/).

## System service

The install profile for a headless Linux server. The daemon runs under systemd as its own `stendar` account, and each agent runs as an account of its own. See [Run Stendar on a headless Linux server](/guides/headless-server/).

## Unlock passphrase

The secret that decrypts Stendar's stored secrets each time the daemon starts. It proves nothing about you and decides nothing. The beta cannot recover a forgotten unlock passphrase. See [Installation](/getting-started/installation/).

## Weak recovery

A capability control that every Coinbase plan needs set to `accepted`. Coinbase gives Stendar no reliable way to look up an order after a lost answer. Accepting weak recovery means accepting that such an order may have executed while Stendar waits to learn its outcome. See [Live trading controls](/guides/live-controls/).

## Worst price

The price bound of a market order. For a buy, it is the highest price per unit that the order accepts. For a sell, it is the lowest. Stendar uses it to size an order from a `quoteNotional` and to work out the worst-case notional. When a plan gives none, Stendar sets it from the live quote and the connection's `worstPriceMargin`. See [Live trading controls](/guides/live-controls/).
