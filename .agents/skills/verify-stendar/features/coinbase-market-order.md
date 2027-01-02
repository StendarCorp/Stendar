# Coinbase market orders

The human connects a Coinbase account with `stendar connections add coinbase` and turns live execution on for market orders only. An agent then finds the connection and its account with `stendar_query` kind `connections.list`, reads the bid and ask with `stendar_query` kind `exchange.quote.read`, and plans and proposes a market buy sized in US dollars with no worst price through the MCP tools `stendar_exchange_plan` and `stendar_plan_propose`. Stendar sets the worst price from the ask plus the default 1% margin, and the approval terms say so. The human approves it. The human plans, proposes, and approves a market sell sized in bitcoin through `stendar exchange`. Each order reaches the Coinbase protocol fixture as one smart order routed IOC order whose limit price is the worst price, and each fills. The human reads the actions and the books. A global emergency stop then denies the next proposal before any order reaches the fixture. After the human resumes, a proposal waits for approval and the human cancels it with `stendar actions cancel`. Last, the human turns live trading off with `stendar capability-controls disable`, and the next proposal is denied before any order reaches the fixture.

The alpha supports market orders on Coinbase only, so this feature covers the path an alpha user takes to trade.

## Sub-features

- `stendar connections add coinbase` on the `live_rail` rail with the private key on a descriptor and USD settlement
- `stendar capability-controls enable-live --order-types market` confirmed with a typed `enable` at a terminal
- The MCP tool `stendar_query` with kinds `connections.list` and `exchange.quote.read`, called by an agent whose credential holds `connections:read` and `exchange:plan`
- The MCP tools `stendar_exchange_plan` with `orderType: "market"`, `quoteNotional`, and no `worstPrice`, and `stendar_plan_propose`, called by an agent through the built `stendar-mcp-stdio` server
- The worst price Stendar sets from the ask plus the capability controls' `worstPriceMargin`, rounded to the product's `price_increment`, the `priceBoundSetBy`, `priceBoundQuote`, and `priceBoundMargin` fields of the plan preview in the compact text result that a text-only MCP client reads, and the `Worst price set by` row of the approval terms
- `stendar exchange plan --order-type market --quantity` sizing a sell in the base asset, and `stendar exchange propose`
- `stendar proposals decide --approve` at a terminal
- The Coinbase order body `sor_limit_ioc` with the plan's base size and the worst price as `limit_price`
- `stendar actions show`, `stendar actions list`, `stendar books orders`, `stendar books fills`, and `stendar books fees`
- `stendar emergency authority`, `stendar emergency stop --scope global`, and `stendar emergency resume --scope global`
- `stendar actions cancel` on a proposal that waits for approval
- `stendar capability-controls disable` and the denial of the next proposal
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll, connect Coinbase, and allow live market orders:

```bash
stendar setup --route global --recovery-codes decline
stendar connections add coinbase --rail live_rail --label "Verifier market orders" --key-name <key-name> --settlement-asset USD --key-fd 3
stendar capability-controls enable-live <connection-id> --order-types market --instruments BTC-USD --per-order 5000 --rolling-notional 100000/1d --rolling-orders 20/1d --accept-weak-recovery
```

Ask the agent for a market buy of 60.6101 USD. The agent calls `stendar_query` with kind `connections.list` and takes `connectionId` and `accountId` from the connection. It calls `stendar_query` with kind `exchange.quote.read` and the arguments `bindingId`, `accountId`, `baseAsset` `BTC`, and `quoteAsset` `USD`. It then calls `stendar_exchange_plan` with these arguments, then `stendar_plan_propose` with the plan's ID, its digest, and a new idempotency key:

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
  "quoteNotional": "60.6101"
}
```

Approve it, then plan, propose, and approve a market sell of 0.001 BTC with a worst price of 59900 yourself:

```bash
stendar proposals decide <action-id> --approve
stendar actions show <action-id>
stendar exchange plan --binding <connection-id> --account coinbase:live:<portfolio-uuid> --side sell --base BTC --quote USD --quantity 0.001 --order-type market --worst-price 59900 --time-in-force immediate_or_cancel --posture live_rail
stendar exchange propose <plan-id> --digest <plan-digest> --explanation "Verifier market sell"
stendar proposals decide <action-id> --approve
stendar actions list
stendar books orders
stendar books fills
stendar books fees
```

Stop everything and try another buy, then resume, propose once more, and cancel it before deciding:

```bash
stendar emergency authority --capability stop --scope global
stendar emergency authority --capability resume --scope global
stendar emergency stop --scope global
stendar exchange plan --binding <connection-id> --account coinbase:live:<portfolio-uuid> --side buy --base BTC --quote USD --quote-notional 60.1 --order-type market --worst-price 60100 --time-in-force immediate_or_cancel --posture live_rail
stendar exchange propose <plan-id> --digest <plan-digest> --explanation "Verifier market buy during a global stop"
stendar emergency resume --scope global
stendar exchange plan --binding <connection-id> --account coinbase:live:<portfolio-uuid> --side buy --base BTC --quote USD --quote-notional 60.1 --order-type market --worst-price 60100 --time-in-force immediate_or_cancel --posture live_rail
stendar exchange propose <plan-id> --digest <plan-digest> --explanation "Verifier market buy the human cancels"
stendar actions cancel <action-id>
```

Turn live trading off and try another buy:

```bash
stendar capability-controls disable <connection-id>
stendar exchange plan --binding <connection-id> --account coinbase:live:<portfolio-uuid> --side buy --base BTC --quote USD --quote-notional 60.1 --order-type market --worst-price 60100 --time-in-force immediate_or_cancel --posture live_rail
stendar exchange propose <plan-id> --digest <plan-digest> --explanation "Verifier market buy after live trading was disabled"
stendar audit verify
```

A user's connection leaves out `--rail`, which defaults to the same `live_rail`. Only the Coinbase hosts differ: the verifier's daemon reaches a fake exchange on loopback, and a user's reaches Coinbase.

## Driving it with the verification helper

The scenario launches the production daemon entry on fresh ordinary state, inside a private mount namespace where `api.coinbase.com` and `api.exchange.coinbase.com` resolve to a fake Coinbase exchange on port 443 of a loopback address the run picks inside `127.0.0.0/8`. The runner mints that exchange's certificate for both hosts and hands the daemon the run's CA in `NODE_EXTRA_CA_CERTS`, so the daemon's own HTTPS transport, its JWT signing, and the live rail carry every request. [Scenarios against a fake Coinbase exchange](../SKILL.md#scenarios-against-a-fake-coinbase-exchange) owns that launch. Outside continuous integration, a run that is not already root takes the root that launch needs only when it sets `STENDAR_VERIFY_ALLOW_SUDO=1`, and this scenario fails naming that variable otherwise. The exchange answers from the Coinbase protocol fixture, which the runner configures in `exchange.json` beside its state.

The fixture serves portfolio `4f1c8a27-6d3e-4b95-a0c2-7e8d9b1f3a56` of type `DEFAULT` with view and trade permissions and no transfer permission. It holds 10000 USD and no BTC. `BTC-USD` has base increment and minimum 0.00000001, quote increment 0.01, price increment 1, a 59990 bid and a 60010 ask. The price increment differs from the quote increment so that a worst price rounded to the wrong step fails the scenario. The taker fee rate is 0.006. The first created order fills 0.001 at 60010 with commission 0.36006. The second fills 0.001 at 59990 with commission 0.35994.

The verifier generates one P-256 key when it loads the scenario, puts only the public key in the configuration, and registers the private key, the key name, and the key fingerprint as run secrets.

The steps run in this order:

1. The helper enrolls and verifies the audit chain. It issues an agent credential with the financial agent scopes and `connections:read`, writes it to the scratch credential file `verifier-market-agent`, and uses it to wait for trusted time.
2. The human runs `connections add coinbase` with the passphrase on stdin and the private key on descriptor 3. The helper waits until `stendar connections show` reports a successful observation and reads the connection's books account and observation health.
3. The human runs `enable-live` at a pseudo-terminal through util-linux `script`. It types the passphrase at `Login passphrase: ` and `enable` at `Type enable to continue: `. The helper reads the controls.
4. The helper starts the built MCP stdio server with `--credential verifier-market-agent` and, as the agent, calls `stendar_query` for `connections.list` and `exchange.quote.read`, then `stendar_exchange_plan` with no worst price and `stendar_plan_propose` for the buy. The human approves at a pseudo-terminal the way [proposal decisions](proposal-decision.md) do, and the helper checks the terms shown there for the `Worst price set by` row. The helper polls `stendar actions show` until the action ends and reads the fixture's newest order.
5. The human plans, proposes, and approves the sell with `stendar exchange plan`, `stendar exchange propose`, and `stendar proposals decide`, and the helper reads the result the same way.
6. The human reads `stendar actions list`, `stendar actions show` for the buy, and the three books.
7. The human obtains stop and resume authority at `global`, stops at `global`, then plans and proposes another buy. The helper reads the action and counts the fixture's create requests before and after. The human resumes at `global`.
8. The human plans and proposes another buy, reads it while it waits, and cancels it with `stendar actions cancel`. The helper polls until the action ends and counts the fixture's create requests again.
9. The human runs `stendar capability-controls disable` and reads the controls, then plans and proposes another buy. The helper reads the action and counts the fixture's create requests before and after.
10. The helper verifies the audit chain at the end.

The feature passes when:

- `market-connection-added-and-enabled`: `connections add coinbase` exits 0, the connection is `active` on `live_rail`, its books account is `coinbase:live:4f1c8a27-6d3e-4b95-a0c2-7e8d9b1f3a56`, its observation is `healthy`, and `enable-live` asks for `enable`, exits 0 with `capability-controls-changed`, and leaves `market` as the only live order type.
- `market-agent-buy-by-quote-notional`: the agent's plan is `planned` with quantity 0.001, its proposal is `accepted`, the decision is `approved_once`, and the action ends `succeeded` with 0.001 filled. The fixture's order for it is a `BUY` `SOR_LIMIT_IOC` order of 0.001 with limit price 60610.
- `market-agent-finds-account-and-worst-price`: the agent's `connections.list` query gives the account `coinbase:live:4f1c8a27-6d3e-4b95-a0c2-7e8d9b1f3a56`, its `exchange.quote.read` query gives the bid 59990 and the ask 60010, the plan's text result gives the price bound 60610, the ask plus 1% rounded down to the price increment, with `priceBoundSetBy` `stendar`, `priceBoundQuote` 60010, and `priceBoundMargin` 0.01, and the approval terms show `Worst price set by: "Stendar, from the ask of 60010 USD plus a 1% margin"`.
- `market-human-sell-by-quantity`: the same holds for the human's sell, with a `SELL` order of 0.001 limited at 59900.
- `market-actions-and-books`: `actions list` shows two `succeeded` actions, `actions show` reads the buy as `succeeded`, and the books hold two orders, the fills 0.001 at 60010 and 0.001 at 59990, and the fees 0.36006 and 0.35994.
- `market-global-stop-denies`: both `emergency authority` commands print `emergency-authority-granted`, the stop prints `stopped`, the proposal under the stop is accepted and `denied` with `EMERGENCY_STOP`, the fixture receives no create request during the stop, and the resume prints `resumed`.
- `market-human-cancel`: the proposal after the resume is `awaiting_approval`, `actions cancel` exits 0, the action ends `cancelled`, and the fixture receives no create request for it.
- `market-live-disabled-denies`: `capability-controls disable` prints `narrowed`, the controls read `liveExecutionEnabled` false, the next proposal is accepted and `denied` with `CAPABILITY_CONTROL_DENIED` naming `liveExecutionEnabled`, and the fixture receives no create request for it.
- `market-audit-intact`: the audit chain verifies at the start and at the end.

Evidence:

- `market-01-enrollment.json`
- `market-02-audit-initial.json`
- `market-03-connection-add.json`
- `market-04-enable-live.json`
- `market-05-agent-buy-plan-propose.json`
- `market-05-agent-mcp-stderr.log`
- `market-06-buy-decide-final.json`
- `market-06-buy-worst-price.json`
- `market-07-human-sell-plan-propose.json`
- `market-08-sell-decide-final.json`
- `market-09-actions-books.json`
- `market-10-global-stop.json`
- `market-11-stopped-proposal.json`
- `market-12-global-resume.json`
- `market-13-human-cancel.json`
- `market-14-live-disabled.json`
- `market-15-disabled-proposal.json`
- `market-16-audit-final.json`

The evidence records command output, the agent's MCP tool results, and the fixture's order rows, never the key, the key name, the agent credential, or a JWT. The `enable-live` evidence records the exit status and stdout, not the terminal transcript. The approval evidence also records the redacted terminal transcript, as `stderr`.

## Gotchas

The Coinbase fixture answers in the formats Coinbase publishes. It proves Stendar's handling of those formats, not Coinbase's live matching, fees, or rate limits. The connection is on the live rail, so this feature does prove the live rail's posture checks, against a fake exchange rather than Coinbase. [Coinbase exchange lifecycle](coinbase-exchange-lifecycle.md) proves that a `live_rail` plan on a fixture-rail binding is refused.

`enable-live` and `proposals decide --approve` confirm only at a terminal, so the scenario declares `terminal: 'pseudo-terminal'`. Without util-linux `script`, the runner fails the scenario instead of running it.

The scenario applies to any build and is a required end state on the workspace and installed builds. On an installed build the daemon is the release's own program. It runs on its own daemon and declares no prerequisites. When the host redirect cannot be set up, the scenario fails with the missing capability named; the runner never skips it for that.
