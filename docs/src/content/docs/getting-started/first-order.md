---
title: Place your first order
description: Walk one small Coinbase market buy from your agent's request through the plan, the proposal, your approval, the fill, and the audit log.
---

In this tutorial your agent buys 10 USD of BTC on Coinbase. You turn on live trading for one product with small limits, ask your agent for the order, approve it at your terminal, and then find the fill, the fees, and the audit record. [How Stendar works](/getting-started/how-it-works/) explains the parts this page uses.

## Before you start

:::caution
This order uses real money. Live trading is off until you turn it on, and this tutorial turns it on. Stendar has no paper trading, so there is no practice order. A filled order is final. Read [Stendar's risks](https://stendar.com/legal/risk) before you go on.
:::

The default policy asks for your approval before every order, and this tutorial keeps it that way. You need:

- Stendar installed and the daemon running, as the [quick start](/getting-started/) leaves it.
- An AI client connected with `stendar mcp setup`, as [Connect an AI client](/guides/mcp/) describes.
- A Coinbase portfolio connected through a key with view and trade permission and no transfer permission, as [Connect Coinbase](/guides/coinbase/) describes. Fund the portfolio with a little more than 10 USD, or the same in USDC.
- Your login passphrase, and a terminal that you opened yourself. Never let the agent type the passphrase or a confirmation for you.

## 1) Find your connection and account

The agent needs two identifiers from you. Run these commands at your terminal:

```bash
stendar connections list
```

Syntax:

```bash
stendar books balances --connection CONNECTION_ID
```

`stendar connections list` shows each connection with its ID, which starts with `con_`. `stendar books balances` shows the portfolio's balances. Each row names the books account, in the form `coinbase:live:<portfolio-uuid>`, and the available amount of each asset. Check that the USD or USDC balance covers the order and its fee.

## 2) Turn on live trading for one product

Turn on live trading for BTC-USD market orders only, with small limits:

Syntax:

```bash
stendar capability-controls enable-live CONNECTION_ID \
  --order-types market \
  --instruments BTC-USD \
  --per-order 25 \
  --rolling-notional 50/1d \
  --rolling-orders 3/1d \
  --accept-weak-recovery
```

Limits compare against an order's worst-case notional: the most the order can cost at its worst price, plus the most its fee can be. These limits allow an order whose worst-case notional is at most 25 USD, at most 50 USD in a day, and at most three orders a day. `--accept-weak-recovery` is required on Coinbase, because Coinbase gives Stendar no reliable way to look up an order after a lost answer. [Weak recovery](/guides/live-controls/#weak-recovery) says what you accept.

The command asks for your login passphrase. It then prints the live trading disclosure and the weak recovery disclosure, and asks `Type enable to continue: `. Type `enable`. The command prints `capability-controls-changed`.

If it prints `capability-controls-pending` instead, the request went to another human or no approval route is set. [Live trading controls](/guides/live-controls/#turn-on-live-trading) explains that result.

## 3) Ask your agent for a plan

In your AI client, ask the agent in your own words, for example:

```text
Use Stendar to plan a market buy of 10 USD of BTC. Show me the plan. Do not propose it yet.
```

The agent finds your Coinbase connection and its account with a `connections.list` query, then calls `stendar_exchange_plan` with arguments like these:

```json
{
  "bindingId": "<connection-id>",
  "accountId": "coinbase:live:<portfolio-uuid>",
  "baseAsset": "BTC",
  "quoteAsset": "USD",
  "side": "buy",
  "orderType": "market",
  "timeInForce": "immediate_or_cancel",
  "executionPosture": "live_rail",
  "quoteNotional": "10"
}
```

The worst price is the highest price for one BTC that this buy accepts. The agent gave none, so Stendar reads the live price from Coinbase and sets the worst price to the ask plus 1%, the default [worst-price margin](/guides/live-controls/#capability-controls). Stendar divides your 10 USD by the worst price to set the quantity of BTC, so the order buys a little less than 10 USD of BTC at today's price. To choose the worst price yourself, give the agent a price and it adds `worstPrice`.

A plan places no order. When the result's `kind` is `planned`, the agent shows you the preview: the quantity of BTC, the price bound and the quote and margin Stendar set it from, the fee asset and the fee bound, the worst-case notional, and when the plan expires. A plan is valid for 15 minutes unless the agent asks for another validity.

Check the readiness list in the result. Each check reads `pass`, `fail`, or `informative`. The policy and standing authorization checks read `informative` until the agent proposes. Every other check should read `pass`. A `fail` names the control that will deny the proposal, and [What every live order must pass](/guides/live-controls/#what-every-live-order-must-pass) says what changes it.

If your portfolio settles in USDC, the plan also warns that USDC is valued at one US dollar. [The USDC rule](/guides/live-controls/#the-usdc-rule) explains the warning.

If the result is blocked, it names a code and the control that blocked it. Fix that control and ask the agent for a new plan.

## 4) Ask your agent to propose it

When the preview matches what you asked for, tell the agent to propose the plan. The agent calls `stendar_plan_propose` with the plan's ID, its digest, and a new idempotency key.

Under the default policy, the action waits for you as `awaiting_approval`. The result's `next` field carries this guidance, with the real action ID:

```text
A human decides with `stendar proposals decide ACTION_ID`, or in a messaging channel if one offers this decision.
```

If `next` names `stendar proposals retry-routing` instead, no approval route assigns the proposal to you. Run `stendar routes set global --primary self`, then the `retry-routing` command that `next` names.

Your AI client may show an approval card instead, such as a form in Claude Code or a card in Claude Desktop. A form card starts with `Stendar asks you to approve: Buy <quantity> BTC-USD`. You can approve on the card, or ignore it and approve at the terminal in the next step. Declining or dismissing the card decides nothing. [Approve on a card in your agent's app](/guides/financial-controls/#approve-on-a-card-in-your-agents-app) explains what a card answer trusts.

## 5) Approve at your terminal

List what waits for you, then approve the order by its action ID:

```bash
stendar proposals list
```

Syntax:

```bash
stendar proposals decide ACTION_ID --approve
```

The command asks `Login passphrase: `. It then shows the proposed action:

- The action ID, and the title, such as `Buy <quantity> BTC-USD`.
- One row for each term: the account, the instrument, the side, the quantity, the order type, the worst price, the quote and margin Stendar set the worst price from when the agent gave none, the time in force, the completion, the fee bound, the valuation, the worst-case notional, the execution binding, the execution posture, and when the plan expires.
- The consequences of approving, the fees, and when the request expires.

When the terms do not fit on one screen, the command asks `Press Enter to see more of the proposal, or type no to stop: `. Press Enter to read on. Check that the quantity, the worst price, and the worst-case notional match the plan you saw. The command then asks `Approve this proposal? Type yes to continue: `. Type `yes`.

The command prints a result whose `kind` is `decided`. To refuse the order instead, run `stendar proposals decide ACTION_ID --reject`.

Approve before the plan expires. An approval never extends the plan.

## 6) Follow the order

The daemon checks the capability controls again and reserves the worst-case notional against your limits. It then asks Coinbase for the price, and for the fee rate when the plan names one. If the order no longer fits a bound you approved, such as your worst price, the fee limit, or the worst-case total, the daemon does not send the order. Otherwise it records a submission attempt, moves the action from `scheduled` to `executing`, and then sends one market order to Coinbase. If Coinbase does not answer the price or fee request, the action stays `scheduled` and the daemon asks again. Read the action:

Syntax:

```bash
stendar actions show ACTION_ID
```

The result shows the action's `state`, its `terminalCause`, and its `attempts`. Stendar records a submission attempt before it sends an order, so an empty `attempts` list means Stendar sent nothing to Coinbase. A recorded attempt means only that Stendar may have sent the order. [What an order's record proves](/guides/live-controls/#what-an-orders-record-proves) says what each state shows.

An action that never reached `executing` sent no order. It ends in one of these states:

- `plan_stale`: the plan expired before the order started, with the cause `plan_expired`. Or the order no longer fit a bound you approved, such as your worst price, the fee limit, the worst-case total, or the plan's connection, with the cause `plan_out_of_envelope`.
- `denied`: your policy or an emergency stop refused the proposal, you rejected it or asked for changes, or your policy denied the action when the order started.
- `cancelled`: an emergency stop, an expired approval, the agent's withdrawal, or a cancellation such as `stendar actions cancel` ended the action before Stendar sent the order.

An action that reached `executing` has a recorded attempt, so Stendar may have sent one order to Coinbase. It ends in one of these states:

- `succeeded`: the order filled.
- `partially_succeeded`: part of the order filled.
- `failed`: the order ended before any fill. Coinbase refused it, or Stendar knows the request never reached Coinbase. It moved no money, and its reserved amount is free again.
- `cancelled`: the order ended with no fill, with the cause `cancellation_requested`. Coinbase reports a cancelled, expired, or failed order this way, so this state alone does not confirm that Coinbase cancelled it.

An action can also wait as `reconciliation_required` when Stendar cannot settle the outcome of the attempt. Sometimes Stendar does not know whether the order exists, because Coinbase's answer was lost or the daemon stopped before any answer. Sometimes Coinbase accepted the order, but Stendar cannot settle what it executed, for example because the daemon stopped while the action was `executing`. Either way, the order may have executed. Stendar never sends an order a second time. If the action shows `reconciliation_required`, do not ask the agent for the same order again. [Weak recovery](/guides/live-controls/#weak-recovery) says how Stendar finds the outcome.

The agent can follow the same action with `stendar_query`, using the `action.read` kind and the action ID.

## 7) Read the fill and the fees

```bash
stendar books orders
stendar books fills
stendar books fees
```

The books show the order, each fill with its quantity and price, and each fee. Stendar reads balances right after you connect an account, after each daemon start, and when you run `stendar connections refresh`. Refresh before you read the new balance:

Syntax:

```bash
stendar connections refresh CONNECTION_ID
stendar books balances --connection CONNECTION_ID
```

## 8) Check the audit record

```bash
stendar audit verify
stendar audit read --limit 50
```

`stendar audit verify` checks the whole hash chain and reports whether it verified. `stendar audit read` shows one page of records, oldest first. Pass each page's `nextCursor` as `--cursor` to reach the newest records. Your approval appears as an `authority.proposal-decision.decided` record, and the order's result as an `action.outcome.recorded` record.

## Next steps

- To lower or turn off live trading, run `stendar capability-controls narrow` or `stendar capability-controls disable`, as [Live trading controls](/guides/live-controls/) describes.
- To decide away from your terminal, connect a [Telegram bot](/guides/telegram-decisions/) or [pair a phone](/guides/paired-phones/).
- To let small orders run without asking you each time, read about standing authorizations in [Financial controls](/guides/financial-controls/).
