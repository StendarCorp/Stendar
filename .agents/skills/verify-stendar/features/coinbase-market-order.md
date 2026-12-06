# Coinbase market orders

The human connects a Coinbase account with `stendar connections add coinbase` and turns live execution on for market orders only. The human then plans, proposes, and approves a market buy sized in US dollars and a market sell sized in bitcoin through `stendar exchange`, the way the live trading guide shows. Each order reaches the Coinbase protocol fixture as one smart order routed IOC order whose limit price is the worst price, and each fills. The human reads the actions and the books. A global emergency stop then denies the next proposal before any order reaches the fixture. After the human resumes, a proposal waits for approval and the human cancels it with `stendar actions cancel`.

The alpha supports market orders on Coinbase only, so this feature covers the path an alpha user takes to trade.

## Sub-features

- `stendar connections add coinbase` on the `verification_fixture` rail with the private key on a descriptor and USD settlement
- `stendar capability-controls enable-live --order-types market` confirmed with a typed `enable` at a terminal
- `stendar exchange plan --order-type market --quote-notional` sizing a buy from a US dollar amount and the worst price
- `stendar exchange plan --order-type market --quantity` sizing a sell in the base asset
- `stendar exchange propose` and `stendar proposals decide --approve` at a terminal
- The Coinbase order body `sor_limit_ioc` with the plan's base size and the worst price as `limit_price`
- `stendar actions show`, `stendar actions list`, `stendar books orders`, `stendar books fills`, and `stendar books fees`
- `stendar emergency authority`, `stendar emergency stop --scope global`, and `stendar emergency resume --scope global`
- `stendar actions cancel` on a proposal that waits for approval
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll, connect Coinbase, and allow live market orders:

```bash
stendar setup --route global --recovery-codes decline
stendar connections add coinbase --rail verification_fixture --label "Verifier market orders" --key-name <key-name> --settlement-asset USD --key-fd 3
stendar capability-controls enable-live <connection-id> --order-types market --instruments BTC-USD --per-order 5000 --rolling-notional 100000/1d --rolling-orders 20/1d --accept-weak-recovery
```

Plan, propose, and approve a market buy of 60.10 USD with a worst price of 60100, then a market sell of 0.001 BTC with a worst price of 59900:

```bash
stendar exchange plan --binding <connection-id> --account coinbase:fixture:<portfolio-uuid> --side buy --base BTC --quote USD --quote-notional 60.1 --order-type market --worst-price 60100 --time-in-force immediate_or_cancel --posture verification_fixture
stendar exchange propose <plan-id> --digest <plan-digest> --explanation "Verifier market buy"
stendar proposals decide <action-id> --approve
stendar actions show <action-id>
stendar exchange plan --binding <connection-id> --account coinbase:fixture:<portfolio-uuid> --side sell --base BTC --quote USD --quantity 0.001 --order-type market --worst-price 59900 --time-in-force immediate_or_cancel --posture verification_fixture
stendar actions list
stendar books orders
stendar books fills
stendar books fees
```

Stop everything, try another buy, resume, propose once more, and cancel it before deciding:

```bash
stendar emergency authority --capability stop --scope global
stendar emergency authority --capability resume --scope global
stendar emergency stop --scope global
stendar emergency resume --scope global
stendar actions cancel <action-id>
stendar audit verify
```

A live connection leaves out `--rail`, which defaults to `live_rail`, and plans with `--posture live_rail`. The fixture rail keeps this feature away from a live account.

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage with the base venue and a Coinbase fixture configuration. The runner writes that configuration to `coinbase.json` in the scenario scratch directory and names it in `STENDAR_VERIFICATION_COINBASE_CONFIG`.

The fixture serves portfolio `4f1c8a27-6d3e-4b95-a0c2-7e8d9b1f3a56` of type `DEFAULT` with view and trade permissions and no transfer permission. It holds 10000 USD and no BTC. `BTC-USD` has base increment and minimum 0.00000001, quote increment 0.01, a 59990 bid and a 60010 ask. The taker fee rate is 0.006. The first created order fills 0.001 at 60010 with commission 0.36006. The second fills 0.001 at 59990 with commission 0.35994.

The verifier generates one P-256 key when it loads the scenario, puts only the public key in the configuration, and registers the private key, the key name, and the key fingerprint as run secrets.

The steps run in this order:

1. The helper enrolls and verifies the audit chain. It issues an agent credential with only `actions:read` and uses it to wait for trusted time.
2. The human runs `connections add coinbase` with the passphrase on stdin and the private key on descriptor 3. The helper waits until `stendar connections show` reports a successful observation.
3. The human runs `enable-live` at a pseudo-terminal through util-linux `script`. It types the passphrase at `Login passphrase: ` and `enable` at `Type enable to continue: `. The helper reads the controls.
4. The human plans the buy, proposes it, and approves it at a pseudo-terminal the way [proposal decisions](proposal-decision.md) do. The helper polls `stendar actions show` until the action ends and reads the fixture's newest order.
5. The human does the same for the sell.
6. The human reads `stendar actions list`, `stendar actions show` for the buy, and the three books.
7. The human obtains stop and resume authority at `global`, stops at `global`, then plans and proposes another buy. The helper reads the action and counts the fixture's create requests before and after. The human resumes at `global`.
8. The human plans and proposes another buy, reads it while it waits, and cancels it with `stendar actions cancel`. The helper polls until the action ends and counts the fixture's create requests again.
9. The helper verifies the audit chain at the end.

The feature passes when:

- `market-connection-added-and-enabled`: `connections add coinbase` exits 0, the connection is `active` on `verification_fixture` and observes the fixture portfolio, and `enable-live` asks for `enable`, exits 0 with `capability-controls-changed`, and leaves `market` as the only live order type.
- `market-buy-by-quote-notional`: the buy plan is `planned` with quantity 0.001, its proposal is accepted, the decision is `approved_once`, and the action ends `succeeded` with 0.001 filled. The fixture's order for it is a `BUY` `SOR_LIMIT_IOC` order of 0.001 with limit price 60100.
- `market-sell-by-quantity`: the same holds for the sell, with a `SELL` order of 0.001 limited at 59900.
- `market-actions-and-books`: `actions list` shows two `succeeded` actions, `actions show` reads the buy as `succeeded`, and the books hold two orders, the fills 0.001 at 60010 and 0.001 at 59990, and the fees 0.36006 and 0.35994.
- `market-global-stop-denies`: both `emergency authority` commands print `emergency-authority-granted`, the stop prints `stopped`, the proposal under the stop is accepted and `denied` with `EMERGENCY_STOP`, the fixture receives no create request during the stop, and the resume prints `resumed`.
- `market-human-cancel`: the proposal after the resume is `awaiting_approval`, `actions cancel` exits 0, the action ends `cancelled`, and the fixture receives no create request for it.
- `market-audit-intact`: the audit chain verifies at the start and at the end.

Evidence:

- `market-01-enrollment.json`
- `market-02-audit-initial.json`
- `market-03-connection-add.json`
- `market-04-enable-live.json`
- `market-05-buy-plan-propose.json`
- `market-05-buy-decide-final.json`
- `market-07-sell-plan-propose.json`
- `market-07-sell-decide-final.json`
- `market-09-actions-books.json`
- `market-10-global-stop.json`
- `market-11-stopped-proposal.json`
- `market-12-global-resume.json`
- `market-13-human-cancel.json`
- `market-14-audit-final.json`

The evidence records command output and the fixture's order rows, never the key, the key name, or a JWT. The `enable-live` and approval evidence records the exit status and stdout, not the terminal transcript.

## Gotchas

The Coinbase fixture answers in the formats Coinbase publishes. It proves Stendar's handling of those formats, not Coinbase's live matching, fees, or rate limits. The fixture rail is not the live rail, so this feature does not prove a live connection's posture checks; [Coinbase exchange lifecycle](coinbase-exchange-lifecycle.md) proves that a `live_rail` plan on the fixture binding is refused.

`enable-live` and `proposals decide --approve` confirm only at a terminal, so the scenario declares `terminal: 'pseudo-terminal'`. Without util-linux `script`, the runner fails the scenario instead of running it.

The scenario declares workspace build applicability because installed packages exclude the verification entrypoint. It runs on its own daemon and declares no prerequisites.
