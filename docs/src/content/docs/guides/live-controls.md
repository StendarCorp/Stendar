---
title: Live trading controls
description: Enable live trading, set limits, and understand what happens when your exchange does not confirm an order.
sidebar:
  order: 20
---

For each exchange connection, you choose whether to allow live trading, which products your agent can trade, and how much it can spend. [Financial controls](/guides/financial-controls/) determine who can approve a proposal. A live order must pass both sets of checks.

Live trading is off by default. Turn it on separately for each connection where you want Stendar to place real orders. Set the products and limits you want to allow, then review [how proposals are approved](/guides/financial-controls/#how-approvals-work). If you only want to read balances, leave live trading off. The beta has [no paper trading mode](#no-paper-mode-on-coinbase).

Before you start, [connect your exchange account](/guides/coinbase/). Live orders require an API key with trade permission. Run every command on this page yourself, at a terminal, unless the page says an agent may use it. Never let an agent type the login passphrase or the word `enable` for you.

## Capability controls

Each exchange connection has one capability controls document. Its binding ID is the connection ID, `con_` followed by 32 lowercase hex characters, which `stendar connections list` prints. The document has these fields:

| Field                      | Values                                            | Default       |
| -------------------------- | ------------------------------------------------- | ------------- |
| `liveExecutionEnabled`     | `true` or `false`                                 | `false`       |
| `allowLiveTrading`         | `true` or `false`                                 | `false`       |
| `liveOrderTypes`           | a list of `limit`, `market`, or both              | an empty list |
| `instruments`              | a list of product IDs such as `BTC-USD`, or `any` | an empty list |
| `limits.perOrderNotional`  | an amount, or `unbounded`                         | unset         |
| `limits.rollingNotional`   | an amount over a window, or `unbounded`           | unset         |
| `limits.rollingOrderCount` | a count over a window, or `unbounded`             | unset         |
| `weakRecovery`             | `refused` or `accepted`                           | `refused`     |
| `worstPriceMargin`         | a decimal above 0 and below 1, such as `0.01`     | `0.01`        |

The defaults permit no live order. An unset limit denies every live proposal. There is no default amount for any limit. To have no limit, you set `unbounded` yourself.

`worstPriceMargin` permits and denies nothing. Stendar uses it for a market order plan that specifies no worst price. It reads the live quote from the exchange and sets the worst price to the ask plus the margin for a buy, or the bid minus the margin for a sell. It rounds that price to the product's price increment toward the quote, but a buy's worst price stays at or above the ask and a sell's stays at or below the bid. With the default `0.01` and an ask of 60010 USD, a buy's worst price is 60610.1 USD. When a sell's bid is below one price increment, that worst price would be zero, so the plan is blocked with `BID_BELOW_PRICE_INCREMENT` and asks you to give a worst price. When the exchange provides no price increment for the product, Stendar cannot round a worst price, so the plan is blocked with `PRICE_INCREMENT_UNKNOWN` and asks you to give a worst price. A plan that gives its own worst price keeps it.

Amounts are in US dollars, the control currency. The per-order limit compares against the plan's worst-case notional, which includes the fee bound. Each rolling limit has a window, a whole number followed by `m`, `h`, or `d`, such as `1d`. The rolling limits count the orders on the same connection like this:

- When an order starts, Stendar reserves its worst-case notional and a count of one. The reservation lasts until Stendar stops the order before sending it or the order reaches a final outcome. An open order keeps its reservation even after the window ends. The same applies to an order waiting in `reconciliation_required`.
- A filled or partly filled outcome ends the reservation, and the order counts its actual usage instead: the filled notional plus fees, and a count of one.
- If Stendar stops an order before sending it, the reservation ends and the order counts nothing. The same applies if the order fails before the exchange accepts it or ends with no fill, for example after cancellation or expiry.
- When an order's reported fills exceed what Stendar reserved or recorded for it, the excess also counts as usage.

Usage stops counting once a full window has passed since Stendar recorded it.

A lost reply can leave an order's outcome uncertain. If a connection cannot conclusively determine whether the exchange received an order, Stendar requires you to accept [weak recovery](#weak-recovery) before planning. This applies to Coinbase.

### Turn on live trading

Before you proceed, [review who can approve trades](/guides/financial-controls/#require-approval-for-each-trade) and [check your emergency permissions](/guides/financial-controls/#emergency-stop-and-resume). A proposal that meets your rules can execute as soon as trading is on.

Put the ID from `stendar connections list` after `connection=`. Review the example limits and set your own.

```bash
connection=
stendar capability-controls enable-live "${connection:?}" \
  --order-types market \
  --instruments BTC-USD,ETH-USD \
  --per-order 250 \
  --rolling-notional 1000/1d \
  --rolling-orders 10/1d \
  --accept-weak-recovery
```

`enable-live` turns on `liveExecutionEnabled` and `allowLiveTrading` and sets the other fields from its flags in one session. Every flag except `--accept-weak-recovery` and `--worst-price-margin` is required:

- `--order-types` lists `limit`, `market`, or both, separated by commas. The beta trades market orders only, so pass `--order-types market`. Listing `limit` does not unpause limit orders.
- `--instruments` lists product IDs separated by commas. Pass `--any-instrument` instead to allow every product. Pass exactly one of the two.
- `--per-order` takes an amount such as `250`, or `unbounded`.
- `--rolling-notional` takes an amount and a window such as `1000/1d`, or `unbounded`.
- `--rolling-orders` takes a count and a window such as `10/1d`, or `unbounded`.
- `--accept-weak-recovery` sets `weakRecovery` to `accepted`. If the connection requires weak recovery, Stendar blocks planning until you accept it.
- `--worst-price-margin` sets `worstPriceMargin` from a percent such as `1%` or a decimal such as `0.01`, above 0 and below 100%. Without it, the current margin stays.

Enter your login passphrase at the terminal. Read the live trading disclosure and any [weak recovery](#weak-recovery) warning. Type `enable` only if you accept the terms. The [terminal prompt rules](/guides/cli/#answer-a-prompt-at-the-terminal) apply.

- `capability-controls-changed` means Stendar applied the controls.
- `enable-live-declined` means nothing changed. Check that the terminal can display the full prompt and wait for it before typing.
- `capability-controls-pending` means the request still needs a decision. Check who can decide it and whether you have an [approval route](/guides/troubleshooting/#approval-route).

Check the active controls before proposing an order. A pending request can exit successfully without enabling trading.

### Read the controls

Use `stendar capability-controls show <connection-id>` with the ID from `stendar connections list`.

`show` prints the document, then one line for the binding, the version, and each field. The `worstPriceMargin` line gives the margin as a percent, so the document's `0.01` reads `1%`. Agents can read the controls through the `authority.capability-controls.read` operation.

### Narrow or turn off live trading

Narrowing and turning off take effect immediately, with no request and no confirmation.

- To disable live trading, use `stendar capability-controls disable <connection-id>`.
- To narrow the controls, use `stendar capability-controls narrow <connection-id> --document controls.json`.

`disable` sets `liveExecutionEnabled` and `allowLiveTrading` to `false` and keeps the other fields. `narrow` replaces the document with the one in the file. The file holds a whole document, for example:

```json
{
  "liveExecutionEnabled": true,
  "allowLiveTrading": true,
  "liveOrderTypes": ["market"],
  "instruments": { "kind": "list", "instrumentIds": ["BTC-USD"] },
  "limits": {
    "perOrderNotional": { "kind": "value", "notional": "100" },
    "rollingNotional": { "kind": "value", "notional": "500", "windowMilliseconds": 86400000 },
    "rollingOrderCount": { "kind": "value", "count": 5, "windowMilliseconds": 86400000 }
  },
  "weakRecovery": "accepted",
  "worstPriceMargin": "0.01"
}
```

In the file, a list of instruments is `{ "kind": "list", "instrumentIds": [...] }` and every product is `{ "kind": "any" }`. A limit is `{ "kind": "value", ... }`, `{ "kind": "unbounded" }`, or `{ "kind": "unset" }`, and windows are in milliseconds. A file without `worstPriceMargin` keeps the current margin.

Every field in the new document must be narrower than or equal to the current one:

- `false` is narrower than `true`, and `refused` is narrower than `accepted`.
- A list is narrower when every entry is already in the current list. Any list is narrower than `any`.
- For a limit, unset is narrower than an amount, and an amount is narrower than `unbounded`. A smaller amount or a longer window is narrower.
- A smaller `worstPriceMargin` is narrower.

Otherwise the command prints `not_narrower`, changes nothing, and exits `2`. On success it prints `narrowed` and the new controls.

A proposal that the narrowed controls no longer permit is denied with `CAPABILITY_CONTROL_DENIED`, naming the field. A scheduled order that has not started waits with `CAPABILITY_CONTROL_WITHDRAWN` until the controls permit it again or its plan expires.

### Widen the controls later

To widen a field after `enable-live`, run `stendar capability-controls request <connection-id> --document controls.json`. The command prints `capability-controls-requested` with the request ID. An agent can also create this request.

To review a request for acceptance at your terminal, use `stendar requests decide <request-id> --accept`. The command takes these steps.

1. It prints the proposed controls. Every field appears in the format `capability-controls show` uses, followed by the proposed binding ID. A list of more than eight instruments is printed in full above the other fields and counted on the `instruments` line.
2. It shows the disclosures that the daemon lists for the request and asks you to type `enable`. The daemon lists the live-execution disclosure, and the weak-recovery disclosure when the request changes `weakRecovery` to `accepted`. Check the binding ID and the controls before you type `enable`.

The command needs a terminal for the same reason as `enable-live`, and the [terminal prompt rules](/guides/cli/#answer-a-prompt-at-the-terminal) apply. When the request is assigned to another human, the command shows nothing, says that only the assigned human can accept it, exits `2` with `requests-decide-declined`, and leaves the request undecided. The rows after the instrument list, the disclosures, and the prompt must fit on one screen. When they do not, the command says that the terminal is too small, exits `2` with `requests-decide-declined`, and leaves the request undecided. When typed input keeps arriving before the terms or the prompt appear, it exits `2` with `requests-decide-declined` and leaves the request undecided.

Closed requests show their recorded outcome. Stendar does not store a transcript of the confirmation prompt with the decision.

## What every live order must pass

A live order runs only when all of these checks pass. If any check fails, Stendar stops the order with the result shown.

| Check                                                                         | Result when it fails                                                                      | What changes it                                                                                 |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| The order is a market order                                                   | `ORDER_TYPE_PAUSED`                                                                       | nothing in the beta                                                                             |
| The plan's posture is the connection's posture, `live_rail`                   | `PLAN_INPUT_INVALID` naming `requested_execution_posture`                                 | `--posture` on the plan                                                                         |
| Live execution is on                                                          | `CAPABILITY_CONTROL_DENIED` naming `liveExecutionEnabled`                                 | `enable-live`, `disable`                                                                        |
| Live trading is allowed                                                       | `CAPABILITY_CONTROL_DENIED` naming `allowLiveTrading`                                     | `enable-live`, `disable`                                                                        |
| The order type is listed                                                      | `CAPABILITY_CONTROL_DENIED` naming `liveOrderTypes`                                       | `enable-live --order-types`, `narrow`, `request`                                                |
| The product is permitted                                                      | `CAPABILITY_CONTROL_DENIED` naming `instruments`                                          | `enable-live --instruments`, `narrow`, `request`                                                |
| The per-order limit is set and covers the order                               | `CAPABILITY_CONTROL_DENIED` naming `limits.perOrderNotional`                              | `enable-live --per-order`, `narrow`, `request`                                                  |
| The rolling limits are set                                                    | `CAPABILITY_CONTROL_DENIED` naming `limits.rollingNotional` or `limits.rollingOrderCount` | `enable-live`, `narrow`, `request`                                                              |
| The rolling limits have room when the order starts                            | the scheduled order waits with `CAPABILITY_CONTROL_WITHDRAWN`                             | an order's final outcome, usage leaving the window, `request`                                   |
| Weak recovery is accepted if the connection requires it                       | `WEAK_RECOVERY_NOT_ACCEPTED` naming `weakRecovery`                                        | `enable-live --accept-weak-recovery`, `request`                                                 |
| The key can trade                                                             | `PROVIDER_PERMISSION_MISSING` naming `provider_permission`                                | a new API key with trade permission                                                             |
| Your policy allows it, you approved it, or a standing authorization covers it | approval required, naming `standing_authorization`                                        | `stendar proposals decide`, `stendar standing-authorizations request`, `stendar policy request` |
| Your policy does not deny it                                                  | denial naming `policy_rule` or `default_decision`                                         | `stendar policy request`                                                                        |

Stendar checks the capability controls when it plans, when it accepts the proposal, when execution starts, and again just before it records the submission attempt. When you plan and propose, a rolling limit denies only when it is unset. Room in the window is checked when the scheduled order starts: an order with no room waits with `CAPABILITY_CONTROL_WITHDRAWN` and the message `<field> has no room for this order`. [Capability controls](#capability-controls) explains how the rolling limits count orders.

A plan shows each check under `Readiness:` as `pass`, `fail`, or `informative`. The standing authorization and policy checks stay `informative` until you propose. A failed capability control other than `weakRecovery` still produces a plan, and proposing it is denied with `CAPABILITY_CONTROL_DENIED`. A failed `weakRecovery` blocks the plan.

Your exchange controls the permissions on your API key. Stendar cannot replace the key on an existing connection. To add trade permission, [disconnect and reconnect the account with a new key](/guides/connections/#replace-a-key). The [financial controls guide](/guides/financial-controls/) covers proposals, standing authorizations, and policy.

## The USDC rule

For a USD-quoted product, Stendar uses the [settlement asset recorded on your connection](/guides/coinbase/#choose-the-settlement-asset) as the fee asset. For a USDC-quoted product, it uses USDC. A product quoted in any other asset returns `VALUATION_UNAVAILABLE`.

Stendar's limits and budgets are in US dollars, so it must value USDC. The USDC rule values one USDC at one US dollar. It applies to Coinbase quote, fee, and settlement amounts only. It does not value holdings or any other stablecoin.

The rule is on by default. A plan that relies on it carries the warning `stablecoin_parity_assumed`, and the plan preview prints:

```text
USDC is valued at one US dollar for this plan. Turn this off with: stendar valuation parity off
```

A proposal for that plan and any Telegram message showing its terms include the same warning.

Check the rule and its version with `stendar valuation show`. To turn off the rule immediately, run `stendar valuation parity off`. The following changes take effect.

- A new plan that needs a USDC valuation returns `VALUATION_UNAVAILABLE`.
- Proposing a plan made while the rule was on is denied with `VALUATION_UNAVAILABLE`.
- A scheduled order that has not started waits with `VALUATION_WITHDRAWN` until the rule is back on or its plan expires.

To request that the rule be turned back on, run `stendar valuation parity request-on`. The command prints the warning, then creates a control-change request to turn the rule back on and accepts it in the same session. It prints `valuation-parity-pending` when another human must decide the request. When the rule is already on, it prints `USDC parity valuation is already on. Nothing changed.`

An agent can also create this request. When you accept one with `stendar requests decide <request-id> --accept`, the command first prints the proposed setting: the asset, the connector, `Parity valuation: on`, and a line saying that every plan on this connector then values USDC at one US dollar until you turn it off. Then it asks you to type `yes`. Anything else, or input that ends before you answer, leaves the request undecided. The [terminal prompt rules](/guides/cli/#answer-a-prompt-at-the-terminal) apply. When typed input keeps arriving before the terms appear, the command exits `2` with `requests-decide-declined` and leaves the request undecided.

Stderr must be a terminal. When it is piped or redirected, as with `2>&1 | tee accept.log` or `2>/dev/null`, the command shows no terms. It says that the terms are shown only on a terminal, exits `2` with `requests-decide-declined`, and leaves the request undecided. Stdin must be a terminal too. When it comes from a pipe or a file, as with `echo yes |` or `< /dev/null`, the command shows no terms. It says that a person must accept it at a terminal, exits `2` with `requests-decide-declined`, and leaves the request undecided.

## What an order's record proves

`stendar actions show <action-id>` shows an action's `state` and its `attempts`. For a decided proposal it also shows `decisionMethod`, which [says how it was decided](/guides/cli/#read-and-export-audit-evidence). An agent that reads its own action does not get that field. Stendar sends a live order in four steps, and the record shows the last step the order reached. A recorded attempt alone does not prove that the exchange received the order.

1. **The final checks.** When a scheduled order starts, Stendar reads the price from the exchange with read-only access. When the plan names a fee rate, it also reads the current fee rate. A quote places no order. Stendar sends the order only if it still fits every bound you approved: the plan's worst price, its fee limit, its worst-case total, and the connection the plan was made for. If the order no longer fits one of them, the action ends as `plan_stale`. If the exchange provides no price or omits a required fee rate, the action stays `scheduled`.
2. **The recorded attempt.** Stendar checks the capability controls again. It then records a submission attempt and moves the action to `executing` in one write to its database. It sends the order to the exchange only after that write. A recorded attempt means Stendar may have sent one order. It does not prove that the request left your computer or reached the exchange.
3. **Provider evidence.** Only a response from the exchange or an order found in a later search can confirm that the exchange received the order. Stendar uses that evidence to record the outcome once, including any fills and fees. If the exchange accepts an order that is still open, the action stays `executing` and Stendar records the exchange's order ID.
4. **An unresolved outcome.** When Stendar cannot settle the outcome of a recorded attempt, the action waits as `reconciliation_required`. That state covers two different cases:
   - **Unknown submission.** Stendar cannot confirm that the exchange received the order. The reply may have been lost, or Stendar may have been unable to match it to the order. The daemon may also have stopped after recording the attempt but before receiving the reply. The order may or may not exist, and it may have executed.
   - **Known order, unsettled execution.** The exchange accepted the order or returned it in a search, but Stendar cannot determine the final outcome. This can happen if the daemon stops while the action is `executing`. On Coinbase, it can also happen when the order has adjusted fills or more than 1,000 fills. The order exists, and it may have filled in full, in part, or not at all.

   [Weak recovery](#weak-recovery) says how Stendar looks for the order in each case.

Each action state tells you whether a submission attempt can stand behind it:

| State                     | Attempt recorded | What the state shows                                                                                                                                                                                                                                             |
| ------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `awaiting_approval`       | No               | The proposal waits for a decision.                                                                                                                                                                                                                               |
| `scheduled`               | No               | The order waits to start or for the exchange to provide a price or fee rate.                                                                                                                                                                                     |
| `denied`                  | No               | Your policy, an emergency stop, or a person refused the order. Stendar sent nothing.                                                                                                                                                                             |
| `plan_stale`              | No               | The plan expired, or the order no longer fit a bound you approved, such as the worst price, the fee limit, or the worst-case total. Stendar sent nothing.                                                                                                        |
| `cancelled`               | Either           | With no attempt, the action ended before Stendar sent anything. With an attempt, provider evidence shows that the order ended with no fill. Coinbase reports a cancelled, expired, or failed order this way, so the state alone does not confirm a cancellation. |
| `executing`               | Yes              | Stendar may have sent the order, or the exchange accepted it and the order is still open. There is no final outcome yet.                                                                                                                                         |
| `reconciliation_required` | Yes              | Stendar cannot settle the outcome. Either it does not know whether the order exists, or the order exists and its execution is unsettled. It may have executed.                                                                                                   |
| `succeeded`               | Yes              | Provider evidence shows that the order filled.                                                                                                                                                                                                                   |
| `partially_succeeded`     | Yes              | Provider evidence shows that part of the order filled.                                                                                                                                                                                                           |
| `failed`                  | Yes              | The order ended before any fill. The exchange refused it, or Stendar knows the request never reached the exchange. It moved no money.                                                                                                                            |

## Weak recovery

A lost reply can leave you unsure whether the exchange received an order. With weak recovery, a search that finds nothing cannot rule out a fill. Do not place the same order again while the outcome is uncertain.

Stendar never retries or resubmits an order. When Stendar cannot settle the outcome of a recorded attempt, the action becomes `reconciliation_required` and keeps its exposure reserved. [What an order's record proves](#what-an-orders-record-proves) says when that happens.

On Coinbase, Stendar reads the order directly if it has recorded the exchange's order ID. Otherwise, it searches recent orders for the client order ID at most once every 30 seconds per action.

- If Stendar finds the order, it records its outcome once, with its fills and fees. A found order with adjusted fills, or with more than 1,000 fills, is recorded as uncertain, and the action stays `reconciliation_required`.
- If no search finds it, the order may or may not exist. The request may never have reached the exchange, or the order may not appear in search results yet. The action stays `reconciliation_required` and its exposure stays reserved.

Check the action in Stendar and review orders and fills on your exchange before making a new commitment. Changing or replacing a standing authorization cannot settle an order or clear its use of the connection's rolling limits or your policy budgets.

Only a standing authorization can have an uncertainty allowance. Its `uncertainty` term can free some or all of that grant's reserved notional after the grace period. The order still counts against the grant's order-count limit until its outcome is known. Stendar never records an outcome without evidence.

[Disconnecting with open actions](/guides/connections/#disconnect) ends automatic recovery for them. It does not resolve those actions.

## No paper mode on Coinbase

Stendar uses a live Coinbase connection for orders. The [Coinbase Advanced Trade sandbox](https://docs.cdp.coinbase.com/coinbase-app/advanced-trade-apis/sandbox) returns predefined responses for API testing. It does not simulate fills for the order you send. Stendar rejects `--posture paper_mode` on a Coinbase connection before making a request to Coinbase.

```text
Blocked: PAPER_UNAVAILABLE: paper mode is unavailable: sandbox_static_responses; the provider sandbox returns static responses and executes nothing
```

Stendar's verification fixtures are separate test installations. To explore Stendar without trading, connect your agent without linking an exchange account. You can also read balances with a view-only key.

If you have already accepted weak recovery for a connection, you can turn live trading off and still plan an order if the other planning checks pass. The plan reports that live execution is disabled. On a new connection that requires weak recovery, the default controls block planning with `WEAK_RECOVERY_NOT_ACCEPTED`. A plan alone places no order.

## Trade on Coinbase

Plan an order first. Planning checks the controls and places no order. Enter the connection ID and the full books account ID after `connection=` and `account=`.

```bash
connection=
account=
stendar exchange plan \
  --binding "${connection:?}" \
  --account "${account:?}" \
  --side buy \
  --base BTC \
  --quote USD \
  --quote-notional 50 \
  --order-type market \
  --time-in-force immediate_or_cancel \
  --posture live_rail
```

- `--account` is the books account that `stendar books balances` shows for the connection.
- Size the order with exactly one of `--quantity`, in the base asset, or `--quote-notional`, in the quote asset.
- A market order takes `immediate_or_cancel`, and `--worst-price` when you choose the worst price yourself. Without `--worst-price`, Stendar sets it from the live quote and the connection's [`worstPriceMargin`](#capability-controls). When Coinbase gives no quote, the plan is blocked with `QUOTE_UNAVAILABLE`. A limit order takes `--limit-price` and `good_til_cancelled`, but live limit orders are paused in the beta, so planning one with `--posture live_rail` returns `ORDER_TYPE_PAUSED`.
- `--posture` must be `live_rail` for a live connection.
- `--validity` takes a duration such as `15m`, `2h`, or `1d`.

Stendar sends a market instruction to Coinbase as an immediate-or-cancel limit order (`sor_limit_ioc`) at the plan's worst price. This is why Coinbase can show a limit price. The order can fill in full, partly, or not at all. Coinbase cancels any unfilled quantity. You cannot use this to leave a resting limit order on the exchange.

A planned result prints the plan ID, the digest, the quantity, the price bound, the quote and margin Stendar set the price bound from when the plan gave none, the fee asset, rate, and bound, the worst-case notional, the expiry, the posture, the readiness checks, and the USDC warning when it applies. A blocked result prints the code, the message, and the control that failed.

A proposal can place a real order immediately if policy or a standing authorization allows it. Only when you intend to trade, enter the ID and digest from the plan you reviewed.

```bash
plan_id=
digest=
stendar exchange propose "${plan_id:?}" --digest "${digest:?}" --explanation "Buy BTC for the monthly allocation"
```

The proposal goes through your policy and your standing authorizations. When it needs your approval, decide it at a terminal with `stendar proposals decide <action-id> --approve`, which shows the order's terms and asks you to type `yes`, or with `--reject`. Follow the order with `stendar actions show <action-id>`, and read its fills and fees with `stendar books orders`, `stendar books fills`, and `stendar books fees`.

Agents plan and propose through the `exchange.plan` and `action.propose` operations, with the `exchange:plan` and `actions:propose` scopes. With `exchange:plan`, an agent also reads the bid and ask through `exchange.quote.read`. Only a human can turn on, narrow, or accept a change to the capability controls or the USDC rule, and you decide a proposal that still needs your decision in one of the [places to decide](/guides/financial-controls/#how-approvals-work).
