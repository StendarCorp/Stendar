---
title: Place your first order
description: Plan a small order, review and approve it at the terminal, then check the outcome, fees, and audit log.
---

This tutorial uses Coinbase as an example. You'll ask your agent to plan a 10 USD purchase of BTC, review it at your terminal, and check the outcome and fees. [How Stendar works](/getting-started/how-it-works/) explains the steps.

## Before you start

:::caution
This order uses real money. Live trading is off until you turn it on, and this tutorial turns it on. Stendar has no paper trading, so there is no practice order. A filled order is final. Read [Stendar's risks](https://stendar.com/legal/risk/) before you go on.
:::

Gather what you need for the walkthrough.

- Stendar installed and the daemon running, as the [quick start](/getting-started/) leaves it.
- A client connected with `stendar mcp setup`, as [Connect an agent client](/guides/mcp/) describes.
- A Coinbase portfolio connected through a key with view and trade permission and no transfer permission, as [Connect Coinbase](/guides/coinbase/) describes. Fund the portfolio with a little more than 10 USD, or the same in USDC.
- Your login passphrase, and a terminal that you opened yourself. Never let the agent type the passphrase or a confirmation for you.
- [Emergency stop and resume permissions](/guides/financial-controls/#emergency-stop-and-resume). Check them before enabling trading. A stop blocks new proposals in its scope and cancels work without a submission attempt. Orders with a recorded attempt can still settle.

## 1) Find your connection and account

Run `stendar connections list`. Find the connection for your dedicated portfolio and put its ID after `connection=`. Use the same terminal for the rest of this tutorial.

```bash
connection=
stendar books balances --connection "${connection:?}"
```

Each row shows the books account in the form `coinbase:live:<portfolio-uuid>` and the available amount of each asset. Check that the USD or USDC balance covers the order and its fee.

## 2) Turn on live trading for one product

[Require approval for each trade](/guides/financial-controls/#require-approval-for-each-trade). Check your policy and standing authorizations. Keep card approvals off for this exercise, because a client can answer a card without showing it to you. Keep other decision channels in notify mode.

Review the connection ID and these limits. The command enables live trading for BTC-USD market orders only. Run it only if you accept [weak recovery](/guides/live-controls/#weak-recovery). An order may fill even if Coinbase's reply never reaches Stendar.

```bash
stendar capability-controls enable-live "${connection:?}" \
  --order-types market \
  --instruments BTC-USD \
  --per-order 25 \
  --rolling-notional 50/1d \
  --rolling-orders 3/1d \
  --accept-weak-recovery
```

These limits allow at most 25 USD per order, 50 USD in a rolling day, and three orders in a rolling day. The amount includes the fee bound.

Read the disclosures at your terminal. Type `enable` only if the settings match your intent. Wait for `capability-controls-changed` before continuing. If you see `capability-controls-pending`, follow [Live trading controls](/guides/live-controls/#turn-on-live-trading).

## 3) Ask your agent for a plan

Ask your agent to plan the order. You can use the following prompt or put it in your own words.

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

The worst price is the most this buy accepts per BTC. Without an explicit `worstPrice`, Stendar uses the current ask and the connection's [worst-price margin](/guides/live-controls/#capability-controls). It divides the 10 USD by that price to size the order. The [order sent to Coinbase](/guides/live-controls/#trade-on-coinbase) can fill partly or not at all.

A plan places no order. When the result's `kind` is `planned`, the agent shows you the preview: the quantity of BTC, the price bound and the quote and margin Stendar set it from, the fee asset and the fee bound, the worst-case notional, and when the plan expires. Check the expiry in the preview.

Check the readiness list in the result. Each check reads `pass`, `fail`, or `informative`. The policy and standing authorization checks read `informative` until the agent proposes. Every other check should read `pass`. A `fail` names the control that will deny the proposal, and [What every live order must pass](/guides/live-controls/#what-every-live-order-must-pass) says what changes it.

If your portfolio settles in USDC, the plan also warns that USDC is valued at one US dollar. [The USDC rule](/guides/live-controls/#the-usdc-rule) explains the warning.

If planning is blocked, check the reason before requesting another plan. Keep the controls you intended.

## 4) Ask your agent to propose it

Under an `allow` rule or matching standing authorization, a proposal can execute immediately. Confirm the [terminal approval settings](/guides/financial-controls/#require-approval-for-each-trade) still apply. If the preview matches what you intend to buy, ask the agent to propose that exact plan.

With those settings, the proposal should wait in `awaiting_approval`. If the result names `stendar proposals retry-routing`, [check the approval route](/guides/troubleshooting/#approval-route). If the result is missing or the order already advanced, [check the action](#6-follow-the-order). Do not propose a second order.

## 5) Approve at your terminal

Run `stendar proposals list`. Put the ID of the waiting proposal you just reviewed after `action=`. Check the terms at the terminal before confirming.

```bash
action=
stendar proposals decide "${action:?}" --approve
```

The command asks `Login passphrase: `. It then shows the proposed action:

- The action ID, and the title, such as `Buy <quantity> BTC-USD`.
- One row for each term: the account, the instrument, the side, the quantity, the order type, the worst price, the quote and margin Stendar set the worst price from when the agent gave none, the time in force, the completion, the fee bound, the valuation, the worst-case notional, the execution binding, the execution posture, and when the plan expires.
- The consequences of approving, the fees, and when the request expires.

Page through the terms if prompted. Check that the account, quantity, worst price, fees, and worst-case notional match the plan you saw. Type `yes` only if they match and you still want to place the order.

The command prints a result whose `kind` is `decided`. To refuse the order instead, run `stendar proposals decide <action-id> --reject`.

Approve before the plan expires. An approval never extends the plan.

## 6) Follow the order

Use the proposal's action ID. If the proposal response never arrived, look up the action with `stendar actions list` and set `action` to its ID first.

```bash
stendar actions show "${action:?}"
```

Read the `state`, `terminalCause`, and `attempts` fields. Stendar checks the order against the approved bounds and records an attempt before sending the order. [What an order's record proves](/guides/live-controls/#what-an-orders-record-proves) explains every state.

- If the action is `scheduled`, the order has not gone out yet. The daemon may still be waiting for a price or fee quote.
- In `executing`, an attempt exists. Only evidence from Coinbase confirms receipt.
- If you see `reconciliation_required`, the order may have filled. Check Coinbase and follow [weak recovery](/guides/live-controls/#weak-recovery). Do not ask for the order again.
- Check fills for `succeeded` or `partially_succeeded`. For `cancelled`, check the attempt and provider evidence before concluding why the order ended.

The agent can follow the same action with `stendar_query`, using the `action.read` kind and the action ID.

## 7) Read the fill and the fees

```bash
stendar books orders
stendar books fills
stendar books fees
```

The books show the order, each fill with its quantity and price, and each fee. Stendar reads balances right after you connect an account, after each daemon start, and when you run `stendar connections refresh`. Refresh before you read the new balance:

```bash
stendar connections refresh "${connection:?}" &&
  stendar books balances --connection "${connection:?}"
```

## 8) Check the audit record

```bash
stendar audit verify
stendar audit read --limit 50
```

`stendar audit verify` checks the whole hash chain and reports whether it verified. `stendar audit read` shows one page of records, oldest first. Pass each page's `nextCursor` as `--cursor` to reach the newest records. Your approval appears as an `authority.proposal-decision.decided` record with `decisionMethod` `secret-knowledge`, which means your login passphrase, and the order's result as an `action.outcome.recorded` record.

## Next steps

- To lower or turn off live trading, run `stendar capability-controls narrow` or `stendar capability-controls disable`, as [Live trading controls](/guides/live-controls/) describes.
- To decide away from your terminal, connect a [Telegram bot](/guides/telegram-decisions/) or [pair a phone](/guides/paired-phones/).
- To let small orders run without asking you each time, read about standing authorizations in [Financial controls](/guides/financial-controls/).
