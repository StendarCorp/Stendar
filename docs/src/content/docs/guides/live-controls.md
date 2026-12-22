---
title: Live trading controls
description: Enable live market orders, set limits, and understand what happens when Coinbase does not confirm an order.
sidebar:
  order: 20
---

This page covers the limits of one Coinbase connection: whether it may trade live, what it may trade, and how much. [Financial controls](/guides/financial-controls/) covers who approves each proposal within those limits, and a live order must pass both.

Live trading is off until you turn it on, and you turn it on for each Coinbase connection separately. Turn it on only if you want Stendar to be able to place real market orders. Set the products and limits you want to allow, then review [how proposals are approved](/guides/financial-controls/#how-approvals-work). If you only want to read balances, leave live trading off. The beta has [no paper trading mode](#no-paper-mode-on-coinbase).

Before you start, [connect a Coinbase account](/guides/coinbase/). Live orders need a key with the trade permission. Run every command on this page yourself, at a terminal, unless the page says an agent may use it. Never let an agent type the login passphrase or the word `enable` for you.

## Capability controls

Each Coinbase connection has one capability controls document. Its binding ID is the connection ID, `con_` followed by 32 lowercase hex characters, which `stendar connections list` prints. The document has these fields:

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

`worstPriceMargin` permits and denies nothing. Stendar uses it for a market plan that gives no worst price. It reads the live quote from Coinbase and sets the worst price to the ask plus the margin for a buy, or the bid minus the margin for a sell. It rounds that price to the product's price increment toward the quote, but a buy's worst price stays at or above the ask and a sell's stays at or below the bid. With the default `0.01` and an ask of 60010 USD, a buy's worst price is 60610.1 USD. When a sell's bid is below one price increment, that worst price would be zero, so the plan is blocked with `BID_BELOW_PRICE_INCREMENT` and asks you to give a worst price. When Coinbase gives no price increment for the product, Stendar cannot round a worst price, so the plan is blocked with `PRICE_INCREMENT_UNKNOWN` and asks you to give a worst price. A plan that gives its own worst price keeps it.

Amounts are in US dollars, the control currency. The per-order limit compares against the plan's worst-case notional, which includes the fee bound. Each rolling limit has a window, a whole number followed by `m`, `h`, or `d`, such as `1d`. The rolling limits count the orders on the same connection like this:

- When an order starts, Stendar reserves its worst-case notional and a count of one. The reservation stays counted until Stendar stops the order before sending it, or until the order reaches a final outcome. A final outcome is filled, partly filled, failed before Coinbase accepts it, or ended with no fill, for example when it was cancelled or expired. An order still open on Coinbase, or uncertain and waiting as `reconciliation_required`, keeps its reservation, and the window passing does not free it.
- A filled or partly filled outcome ends the reservation, and the order counts its actual usage instead: the filled notional plus fees, and a count of one.
- An order that Stendar stops before sending it ends the reservation and counts nothing. So does an order that fails before Coinbase accepts it or ends with no fill.
- When an order's reported fills exceed what Stendar reserved or recorded for it, the excess also counts as usage.

Usage stops counting once a full window has passed since Stendar recorded it.

Coinbase gives Stendar no reliable way to look up an order after a lost response, so every Coinbase plan needs `weakRecovery` set to `accepted`. [Weak recovery](#weak-recovery) explains what you accept.

### Turn on live trading

Syntax:

```bash
stendar capability-controls enable-live CONNECTION_ID \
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
- `--accept-weak-recovery` sets `weakRecovery` to `accepted`. Without it, the controls refuse weak recovery and every Coinbase plan stays blocked.
- `--worst-price-margin` sets `worstPriceMargin` from a percent such as `1%` or a decimal such as `0.01`, above 0 and below 100%. Without it, the current margin stays.

The command asks for your login passphrase, then prints the live-execution disclosure:

```text
Live trading can place Coinbase orders using real funds. By default, you approve each order unless a standing authorization covers it. You can set a policy to allow matching orders automatically. Your trading limits always apply.
```

See [how approvals work](/guides/financial-controls/#how-approvals-work) for details about policy rules and standing authorizations.

With `--accept-weak-recovery`, it also prints the weak-recovery disclosure, unless the current controls already accept weak recovery:

```text
If Coinbase's response to an order is lost, Stendar searches recent orders for the order's client order ID. If none is found, the order may or may not exist. Stendar never resubmits it and keeps its exposure reserved. Only provider evidence, such as the order a later search finds, or an uncertainty allowance restores capacity.
```

It then asks `Type enable to continue: `. The outcomes are:

- You type `enable`. The command creates the control-change request, accepts it in the same session, prints `capability-controls-changed`, and exits `0`.
- You type anything else. The command prints `enable-live-declined`, changes nothing, and exits `2`.
- No terminal can confirm it. The command prints `enable-live-declined`, says that a person must accept it at a terminal, and exits `2`.
- Stdin is a terminal but stderr is piped or redirected, as with `2>&1 | tee` or `2>/dev/null`. The command shows no disclosure, prints `enable-live-declined`, says that the terms are shown only on a terminal, and exits `2`.
- Typed input keeps arriving before the disclosure or the prompt appears, as the [terminal prompt rules](/guides/cli/#answer-a-prompt-at-the-terminal) describe. The command prints `enable-live-declined`, changes nothing, and exits `2`.
- The disclosure, the prompt, and the typed `enable` do not fit on the terminal, or no longer fit when you answer. The command prints `enable-live-declined`, says that the terminal is too small, and exits `2`.
- Your approval settings route the request to another human, or no approval route is configured. The command prints `capability-controls-pending` and exits `0`. Without a route, it also prints `Configure a route with: stendar routes set global --primary self`.

### Read the controls

Syntax:

```bash
stendar capability-controls show CONNECTION_ID
```

`show` prints the document, then one line for the binding, the version, and each field. The `worstPriceMargin` line gives the margin as a percent, so the document's `0.01` reads `1%`. Agents can read the controls through the `authority.capability-controls.read` operation.

### Narrow or turn off live trading

Narrowing and turning off take effect immediately, with no request and no confirmation.

Syntax:

```bash
stendar capability-controls disable CONNECTION_ID
stendar capability-controls narrow CONNECTION_ID --document controls.json
```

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

To widen a field after `enable-live`, request the new document and accept it at a terminal:

Syntax:

```bash
stendar capability-controls request CONNECTION_ID --document controls.json
stendar requests decide REQUEST_ID --accept
```

`request` prints `capability-controls-requested` with the request ID. An agent can also create this request. When you accept, `requests decide` does this:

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
| Weak recovery is accepted                                                     | `WEAK_RECOVERY_NOT_ACCEPTED` naming `weakRecovery`                                        | `enable-live --accept-weak-recovery`, `request`                                                 |
| The key can trade                                                             | `PROVIDER_PERMISSION_MISSING` naming `provider_permission`                                | a new Coinbase key with the trade permission                                                    |
| Your policy allows it, you approved it, or a standing authorization covers it | approval required, naming `standing_authorization`                                        | `stendar proposals decide`, `stendar standing-authorizations request`, `stendar policy request` |
| Your policy does not deny it                                                  | denial naming `policy_rule` or `default_decision`                                         | `stendar policy request`                                                                        |

Stendar checks the capability controls when it plans, when it accepts the proposal, when execution starts, and again just before it records the submission attempt. When you plan and propose, a rolling limit denies only when it is unset. Room in the window is checked when the scheduled order starts: an order with no room waits with `CAPABILITY_CONTROL_WITHDRAWN` and the message `<field> has no room for this order`. [Capability controls](#capability-controls) explains how the rolling limits count orders.

A plan shows each check under `Readiness:` as `pass`, `fail`, or `informative`. The standing authorization and policy checks stay `informative` until you propose. A failed capability control other than `weakRecovery` still produces a plan, and proposing it is denied with `CAPABILITY_CONTROL_DENIED`. A failed `weakRecovery` blocks the plan.

The key's permissions come from Coinbase. Credential replacement is unavailable, so to add the trade permission, disconnect and connect the account again with a new key, as the [connections guide](/guides/connections/#replace-a-key) describes. The [financial controls guide](/guides/financial-controls/) covers proposals, standing authorizations, and policy.

## The USDC rule

For a USD-quoted product, Stendar uses the [settlement asset recorded on your connection](/guides/coinbase/#choose-the-settlement-asset) as the fee asset. For a USDC-quoted product, it uses USDC. A product quoted in any other asset returns `VALUATION_UNAVAILABLE`.

Stendar's limits and budgets are in US dollars, so it must value USDC. The USDC rule values one USDC at one US dollar. It applies to Coinbase quote, fee, and settlement amounts only. It does not value holdings or any other stablecoin.

The rule is on by default. A plan that relies on it carries the warning `stablecoin_parity_assumed`, and the plan preview prints:

```text
USDC is valued at one US dollar for this plan. Turn this off with: stendar valuation parity off
```

A proposal for that plan has a `USDC valuation` terms line that gives the same warning in other words and names the same command, and its consequences say the same. A Telegram message shows that line whenever it shows the terms. These commands show and change the rule:

```bash
stendar valuation show
stendar valuation parity off
stendar valuation parity request-on
```

`show` prints whether the rule is on and its version. `parity off` turns the rule off immediately and prints `USDC parity valuation is off.` After that:

- A new plan that needs a USDC valuation returns `VALUATION_UNAVAILABLE`.
- Proposing a plan made while the rule was on is denied with `VALUATION_UNAVAILABLE`.
- A scheduled order that has not started waits with `VALUATION_WITHDRAWN` until the rule is back on or its plan expires.

`parity request-on` prints the warning, then creates a control-change request to turn the rule back on and accepts it in the same session. It prints `valuation-parity-pending` when another human must decide the request. When the rule is already on, it prints `USDC parity valuation is already on. Nothing changed.`

An agent can also create this request. When you accept one with `stendar requests decide REQUEST_ID --accept`, the command first prints the proposed setting: the asset, the connector, `Parity valuation: on`, and a line saying that every plan on this connector then values USDC at one US dollar until you turn it off. Then it asks you to type `yes`. Anything else, or input that ends before you answer, leaves the request undecided. The [terminal prompt rules](/guides/cli/#answer-a-prompt-at-the-terminal) apply. When typed input keeps arriving before the terms appear, the command exits `2` with `requests-decide-declined` and leaves the request undecided.

Stderr must be a terminal. When it is piped or redirected, as with `2>&1 | tee accept.log` or `2>/dev/null`, the command shows no terms. It says that the terms are shown only on a terminal, exits `2` with `requests-decide-declined`, and leaves the request undecided. Stdin must be a terminal too. When it comes from a pipe or a file, as with `echo yes |` or `< /dev/null`, the command shows no terms. It says that a person must accept it at a terminal, exits `2` with `requests-decide-declined`, and leaves the request undecided.

## What an order's record proves

`stendar actions show ACTION_ID` shows an action's `state` and its `attempts`. Stendar sends a live order in four steps, and the record shows the last step the order reached. A recorded attempt alone does not prove that Coinbase has the order.

1. **The final checks.** When a scheduled order starts, Stendar reads the price from Coinbase with read-only access. When the plan names a fee rate, it also reads the current fee rate. A quote places no order. Stendar sends the order only if it still fits every bound you approved: the plan's worst price, its fee limit, its worst-case total, and the connection the plan was made for. If the order no longer fits one of them, the action ends as `plan_stale`. If Coinbase gives no price or no fee rate, the action stays `scheduled`.
2. **The recorded attempt.** Stendar checks the capability controls again. It then records a submission attempt and moves the action to `executing` in one write to its database. It sends the order to Coinbase only after that write. So a recorded attempt means that Stendar may have sent one order. It does not prove that the request left your computer or that Coinbase received it.
3. **Provider evidence.** Coinbase's answer to the order, or the order that a later search finds, is provider evidence. Stendar records the outcome from that evidence once, with any fills and fees. Only provider evidence shows that the order exists at Coinbase. When Coinbase accepts the order before it finishes, the action stays `executing` and Stendar records Coinbase's order ID.
4. **An unresolved outcome.** When Stendar cannot settle the outcome of a recorded attempt, the action waits as `reconciliation_required`. That state covers two different cases:
   - **Unknown submission.** Stendar has no evidence that Coinbase has the order. Coinbase's answer was lost, Stendar could not match the answer to the order, or the daemon stopped after it recorded the attempt and before any answer. The order may or may not exist, and it may have executed.
   - **Known order, unsettled execution.** Coinbase accepted the order or returned it in a search, but Stendar cannot settle what it executed. The daemon stopped while the action was `executing`, or Coinbase returned the order with adjusted fills or with more than 1,000 fills. The order exists, and it may have filled in full, in part, or not at all.

   [Weak recovery](#weak-recovery) says how Stendar looks for the order in each case.

Each action state tells you whether a submission attempt can stand behind it:

| State                     | Attempt recorded | What the state shows                                                                                                                                                                                                                                             |
| ------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `awaiting_approval`       | No               | The proposal waits for a decision.                                                                                                                                                                                                                               |
| `scheduled`               | No               | The order waits to start, or waits for a price or fee rate from Coinbase.                                                                                                                                                                                        |
| `denied`                  | No               | Your policy, an emergency stop, or a person refused the order. Stendar sent nothing.                                                                                                                                                                             |
| `plan_stale`              | No               | The plan expired, or the order no longer fit a bound you approved, such as the worst price, the fee limit, or the worst-case total. Stendar sent nothing.                                                                                                        |
| `cancelled`               | Either           | With no attempt, the action ended before Stendar sent anything. With an attempt, provider evidence shows that the order ended with no fill. Coinbase reports a cancelled, expired, or failed order this way, so the state alone does not confirm a cancellation. |
| `executing`               | Yes              | Stendar may have sent the order, or Coinbase accepted it and it has not finished. There is no final outcome yet.                                                                                                                                                 |
| `reconciliation_required` | Yes              | Stendar cannot settle the outcome. Either it does not know whether the order exists, or the order exists and its execution is unsettled. It may have executed.                                                                                                   |
| `succeeded`               | Yes              | Provider evidence shows that the order filled.                                                                                                                                                                                                                   |
| `partially_succeeded`     | Yes              | Provider evidence shows that part of the order filled.                                                                                                                                                                                                           |
| `failed`                  | Yes              | The order ended before any fill. Coinbase refused it, or Stendar knows the request never reached Coinbase. It moved no money.                                                                                                                                    |

## Weak recovery

Coinbase returns the existing order when Stendar repeats a client order ID. Coinbase publishes no retention window for that behavior, and its order list has no client order ID filter, so a client order ID does not make a retry safe. Stendar treats Coinbase as offering no idempotency and no lookup.

Stendar never retries or resubmits a Coinbase order. When Stendar cannot settle the outcome of a recorded attempt, the action becomes `reconciliation_required` and keeps its exposure reserved. [What an order's record proves](#what-an-orders-record-proves) says when that happens. When Stendar has recorded Coinbase's order ID, it reads that order directly. Otherwise it searches recent orders for the order's client order ID, at most once every 30 seconds for each action:

- If Stendar finds the order, it records its outcome once, with its fills and fees. A found order with adjusted fills, or with more than 1,000 fills, is recorded as uncertain, and the action stays `reconciliation_required`.
- If no search finds it, the order may or may not exist. The request may never have reached Coinbase, or Coinbase may have the order but not yet return it. The action stays `reconciliation_required` and its exposure stays reserved.

Two things restore that capacity: provider evidence, such as the order a later search finds, and the uncertainty allowance. The uncertainty allowance is the `uncertainty` term of the standing authorization the action used. When it is `bounded` or `unbounded`, Stendar stops holding that grant's notional for the uncertain order after the grace period, within the allowance's notional. The order still counts against the grant's order-count limit until its outcome is known, so orders that stay unknown can use up that limit. To keep trading, revoke the grant and create one with room for new orders. The connection's rolling limits and your policy budgets still count the order. Only an order covered by a standing authorization can use that grant's uncertainty allowance.

Accepting weak recovery means accepting that an uncertain order may have executed. Stendar never records a made-up outcome for it, and no command lets you declare that an order was never submitted.

If the connection has open actions, `stendar connections disconnect` refuses, lists them, and prints the command to run with `--acknowledge-outstanding ACKNOWLEDGMENT`. That gives up automatic recovery for those actions, and their exposure stays reserved until provider evidence or the uncertainty allowance restores it.

## No paper mode on Coinbase

The beta supports market orders on a live Coinbase connection. The [Coinbase Advanced Trade sandbox](https://docs.cdp.coinbase.com/coinbase-app/advanced-trade-apis/sandbox) returns predefined responses for API testing. It does not simulate fills for the order you send. Stendar rejects `--posture paper_mode` on a Coinbase connection before making a request to Coinbase.

```text
Blocked: PAPER_UNAVAILABLE: paper mode is unavailable: sandbox_static_responses; the provider sandbox returns static responses and executes nothing
```

Stendar's verification fixtures are separate test installations. To explore Stendar without trading, connect an AI client without adding a Coinbase account, or read balances with a view-only key.

If you have already accepted weak recovery for a connection, you can turn live trading off and still plan an order if the other planning checks pass. The plan reports that live execution is disabled. A new connection with default controls blocks planning with `WEAK_RECOVERY_NOT_ACCEPTED`. A plan alone places no order.

## Trade on Coinbase

Plan an order first. The plan checks the controls and shows a worst-case estimate. Planning places no order.

Syntax:

```bash
stendar exchange plan \
  --binding CONNECTION_ID \
  --account coinbase:live:PORTFOLIO_UUID \
  --side buy \
  --base BTC \
  --quote USD \
  --quote-notional 50 \
  --order-type market \
  --worst-price 62000 \
  --time-in-force immediate_or_cancel \
  --posture live_rail
```

- `--account` is the books account that `stendar books balances` shows for the connection.
- Size the order with exactly one of `--quantity`, in the base asset, or `--quote-notional`, in the quote asset.
- A market order takes `immediate_or_cancel`, and `--worst-price` when you choose the worst price yourself. Without `--worst-price`, Stendar sets it from the live quote and the connection's [`worstPriceMargin`](#capability-controls). When Coinbase gives no quote, the plan is blocked with `QUOTE_UNAVAILABLE`. A limit order takes `--limit-price` and `good_til_cancelled`, but live limit orders are paused in the beta, so planning one with `--posture live_rail` returns `ORDER_TYPE_PAUSED`.
- `--posture` must be `live_rail` for a live connection.
- `--validity` takes a duration such as `15m`, `2h`, or `1d`.

A planned result prints the plan ID, the digest, the quantity, the price bound, the quote and margin Stendar set the price bound from when the plan gave none, the fee asset, rate, and bound, the worst-case notional, the expiry, the posture, the readiness checks, and the USDC warning when it applies. A blocked result prints the code, the message, and the control that failed.

When you intend to submit the plan for possible execution, propose it with the ID and digest the CLI printed.

Syntax:

```bash
stendar exchange propose PLAN_ID --digest PLAN_DIGEST --explanation "Buy BTC for the monthly allocation"
```

The proposal goes through your policy and your standing authorizations. When it needs your approval, decide it at a terminal with `stendar proposals decide ACTION_ID --approve`, which shows the order's terms and asks you to type `yes`, or with `--reject`. Follow the order with `stendar actions show ACTION_ID`, and read its fills and fees with `stendar books orders`, `stendar books fills`, and `stendar books fees`.

Agents plan and propose through the `exchange.plan` and `action.propose` operations, with the `exchange:plan` and `actions:propose` scopes. With `exchange:plan`, an agent also reads the bid and ask through `exchange.quote.read`. Only a human can turn on, narrow, or accept a change to the capability controls or the USDC rule, and you decide a proposal that still needs your decision in one of the [places to decide](/guides/financial-controls/#how-approvals-work).
