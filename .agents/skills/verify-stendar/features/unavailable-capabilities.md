# Unavailable capability families

After M4, Stendar reports the families later units restore as unavailable. The agent-interfaces family reports active, because agents reach the client protocol through the MCP stdio server. On an installation with no Coinbase connection, exchange planning is available and the exchange-execution family reports active, but a plan names no binding it can use. One representative retired CLI command per remaining restoring unit rejects with that unit, and so does one command from each group that left M4 before the cutover: `broker`, `byo`, `package`, `commerce`, and `market-data`. The retired setup commands `stendar init`, `stendar migrate-strategy`, and `stendar local setup secret-store configure` reject with the retired result. The built MCP stdio child still starts without a daemon. With an agent credential file, its `stendar_exchange_plan` is refused with the runtime's `EXECUTION_BINDING_UNKNOWN` blocker, which names `stendar connections add coinbase`.

## Sub-features

- Capability placeholders for `workflow.run`, `wallet.custody`, and `governance.review`
- Lifecycle family status for workflows, wallets, access-review, holds, and evidence-export-requests
- Lifecycle family status `active` with no restoring unit for agent-interfaces
- `exchange.plan` available with no blocker, and the `exchange-execution` family active with no restoring unit
- Retired `stendar local trading order preview` and `stendar local broker list` until M5
- Retired `stendar local workflow list` until M6
- Retired `stendar local wallet signer-key list` until M7
- Retired `stendar local commerce list` until M11
- Retired `stendar local financial summary` until M12
- Retired `stendar local backtests list` and `stendar local market-data list` until M13
- Retired `stendar local byo list` and `stendar local package channel list` until M14
- Retired `stendar local config get` until M15
- Retired `stendar init`, `stendar migrate-strategy`, and `stendar local setup secret-store configure`, each with the retired result
- MCP stdio child start without daemon access
- `stendar_exchange_plan` over MCP stdio refused with `EXECUTION_BINDING_UNKNOWN` naming `stendar connections add coinbase`

## How to get to it (user POV)

After setup, run:

```bash
stendar capabilities --login
stendar status
stendar local trading order preview
stendar local broker list
stendar local workflow list
stendar local wallet signer-key list
stendar local commerce list
stendar local financial summary
stendar local backtests list
stendar local market-data list
stendar local byo list
stendar local package channel list
stendar local config get
stendar init
stendar migrate-strategy strategy.yaml
stendar local setup secret-store configure --mode encrypted-file
```

Start `stendar-mcp-stdio` without a live daemon to confirm the child process boots.

Then issue an agent credential with `stendar credential issue --kind agent --name 'Verifier MCP agent' --scope exchange:plan --output-fd 3`, write its secret to `<config directory>/agent-credentials/verifier-mcp.credential` with mode 0600 in a directory with mode 0700, start `stendar-mcp-stdio --credential verifier-mcp`, and call `stendar_exchange_plan`.

## Driving it with the verification helper

The helper reads `stendar capabilities --login` and `stendar status`. It expects each of the five families in the lifecycle status sub-feature to report `unavailable` with its restoring unit in the `stendar status` families list. For the three families with a placeholder operation, it also expects that operation to be `unavailable` with the same unit. Holds and evidence-export-requests have no operation, so the helper checks them only in the families list. It expects the agent-interfaces family to report `active` with no restoring unit.

It expects `exchange.plan` to be `available` with no restoring unit and no blocker, and the `exchange-execution` family to be `active` with no restoring unit.

The helper runs each command in the [`retiredCommands` list](../../../../tooling/verify-stendar/src/scenarios/unavailable-capabilities.ts). Each `unavailable` command must exit non-zero with the `unavailable` result for its restoring unit on stdout and `unavailable until` with that unit on stderr. The commands `stendar init`, `stendar migrate-strategy`, and `stendar local setup secret-store configure` must each exit non-zero with the `retired` result on stdout and `was retired` on stderr. The helper starts `ai/mcp/dist/bin/stdio.js`, or the release's `stendar-mcp-stdio` on an installed build, with no credential and no daemon, then checks that stdout stays empty and stderr includes `Stendar MCP stdio server starting`.

Last, it issues an agent credential with the financial agent scopes, writes it to the owner-only credential file, and drives the built server over stdio on MCP revision 2026-07-28. The session calls `stendar_exchange_plan` with a 1 BTC limit buy at 1 USD on binding `verification-venue` with execution posture `verification_fixture`. On `live_rail`, a limit order is refused with `ORDER_TYPE_PAUSED` before the binding is looked up. No Coinbase connection exists, so the result must be `isError` with outcome `refused`, a `blocked` result, code `EXECUTION_BINDING_UNKNOWN`, and the message `no execution binding with this ID is available; connect Coinbase with stendar connections add coinbase`.

The feature passes when the families, operations, and exchange blocker match, agent-interfaces reports active, the retired commands reject as expected, the MCP child starts cleanly without daemon access, and `stendar_exchange_plan` reports `EXECUTION_BINDING_UNKNOWN`.

Evidence:

- `20-unavailable-capabilities.json`
- `21-retired-commands.json`, one `{ command, expected, status, result, failures }` object per retired command
- `22-exchange-without-binding.json`, holding `{ availability, restoringUnit, blockerMessage, statusRow }` for `exchange.plan`
- `24-mcp-child-start.json`
- `25-mcp-exchange-plan-session.json` and `26-mcp-exchange-plan-stderr.log`, the MCP session evidence and its stderr

## Gotchas

This feature proves unavailability on an ordinary installation, and that exchange planning without a connection names how to connect one. It places no order and makes no provider request. The financial features place orders on the deterministic venue or a Coinbase fixture.

HTTP handlers for connectors and agent identities may still exist in local-runtime. The composed capability posture and retired CLI are the user-facing contract this verifier asserts.

Workflow runs stay unavailable on an ordinary installation until M6.
