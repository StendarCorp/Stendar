# Approval card

A user sets up a client with `stendar mcp setup`. Its credential holds `actions:approve-on-card`, and its card approvals are off. It proposes through `stendar_plan_propose` in an app that declared form elicitation. That first proposal shows no card, and the user rejects it at the terminal. The user then turns card approvals on for the credential, with an agent cap and an end time. A proposal that waits for a decision now asks on an approval card in the app before the tool returns. The human approves one proposal on the card, which then executes once on the venue. An app that declares MCP Apps instead gets the card as an MCP App, and an Approve from that app executes a second proposal once. The human then sets a card approval cap below the next trade. The card for that trade offers only Reject and names `stendar proposals decide`, an Approve sent anyway decides nothing, and a Reject on the card shown again denies the action. Last, the human turns card approvals off, and the next proposal through the same credential file shows no card. The audit log and `stendar actions show` tell the terminal decision from the card decisions.

## Sub-features

- A client from a default `stendar mcp setup` whose first proposal shows no card and waits, and `stendar proposals decide <actionId> --reject` for it
- `stendar credential card-approvals <credentialId> --on --cap 100 --for 1d`, with its warning before its result
- A card on 2026-07-28 that offers Approve and Reject
- A card approval relayed as `decided` `approved_once`, with `next` `null`
- The approved action executing once on the venue
- A 2025-06-18 session that declares MCP Apps and not form elicitation, where `stendar_plan_propose` returns the app card in `_meta` and lists `stendar_approval_card_answer` as app-only
- An Approve sent through `stendar_approval_card_answer`, relayed as `decided` `approved_once`, and that action executing once on the venue
- `stendar approval-settings card-cap set --max` and `card-cap show`
- A card on 2025-06-18 above the cap that offers only Reject and names the decide command
- An Approve on that card read `not_decided` `above_cap`, with the action still waiting and the decide command in `next`
- A repeated `stendar_plan_propose` with the same `idempotencyKey` that asks again
- A card rejection relayed as `decided` `rejected`, and the action denied with cause `rejected`
- `stendar credential card-approvals <credentialId> --off`, then a proposal through the same credential file that shows no card and waits for the human
- Four `authority.proposal-decision.decided` audit records, each with the `decisionMethod` that decided it
- `decisionMethod` in `stendar actions show` for the terminal decision and a card decision
- No credential secret in any session or stderr file
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll and set up a client:

```bash
stendar setup --route global --recovery-codes decline
stendar mcp setup codex --name verifier-card --print-only
```

Turn card approvals on for that credential:

```bash
stendar credential card-approvals <credentialId> --on --cap 100 --for 1d
```

`stendar mcp setup` grants the card scope by default to a watched client, never to an unattended one, and leaves card approvals off. It writes the secret to `<config directory>/agent-credentials/verifier-card.credential`. Connect an MCP client that declares `elicitation.form`, or one that declares the `io.modelcontextprotocol/ui` extension with `text/html;profile=mcp-app`. The human sets and reads the cap with:

```bash
stendar approval-settings card-cap set --max 2
stendar approval-settings card-cap show
```

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage with the base venue configuration. No grant or policy change exists, so the built-in default sends every proposal to the human. Every proposal is a 4 BTC buy at 1 USD on binding `verification-venue`.

The helper enrolls, verifies the audit chain, and sets up the client. It drives the built server over stdio with the MCP SDK client. A session that answers a form card declares `elicitation.form` and answers every card it is shown with the same reply. The app session declares only the MCP Apps extension. It acts as the host: for each result whose `_meta` holds `stendar/approval-card`, it reads `ui://stendar/approval-card` and calls `stendar_approval_card_answer` with the card's token, action ID, digests, and `approve`. Its evidence keeps the card without the token and records whether the token appeared in the result's text or structured content.

1. A 2026-07-28 session plans the buy with `stendar_exchange_plan`.
2. A 2026-07-28 session proposes that plan with idempotency key `card-fresh-01` and would answer a card with `approve`.
3. The human runs `stendar proposals decide <actionId> --reject` for that action.
4. The human runs `stendar credential card-approvals <credentialId> --on --cap 100 --for 1d`.
5. A 2026-07-28 session plans the buy again.
6. A 2026-07-28 session proposes that plan with idempotency key `card-approve-01` and answers the card with `approve`.
7. The helper waits through `stendar invoke action.read` until the action succeeds.
8. A 2025-06-18 session plans the buy again.
9. A 2025-06-18 app session proposes that plan with idempotency key `card-app-approve-01` and answers the app card with `approve`.
10. The helper waits until that action succeeds.
11. The human runs `stendar approval-settings card-cap set --max 2`, then `stendar approval-settings card-cap show`.
12. A 2025-06-18 session plans the buy again.
13. A 2025-06-18 session proposes that plan with idempotency key `card-capped-01` and answers the card with `approve`.
14. A 2025-06-18 session repeats that proposal with the same key and answers the card with `reject`.
15. The human runs `stendar credential card-approvals <credentialId> --off`.
16. A 2026-07-28 session plans the buy again.
17. A 2026-07-28 session proposes that plan with idempotency key `card-off-01` and would answer a card with `approve`.

The helper reads the rejected action, the venue record, the audit records, and `stendar actions show` for the terminal decision and the first card decision. It scans every session and stderr file for the secret, and verifies the audit chain.

The feature passes when:

- The audit chain verifies at the start and at the end.
- `stendar mcp setup` reports `cardApprovals` `off`. The first proposal shows no card, has no `card` field, leaves the action `awaiting_approval`, and reads `next` the `human-step` for its decide command. The terminal rejection prints `decided` with outcome `rejected`.
- `credential card-approvals --on` exits 0 and prints `set` with approvals `on`, a `bounded` cap of `100` and an `endsAt` time. Its stderr prints the warning, which names a worst-case notional up to 100 for 1d, before the line `Card approvals for "verifier-card" (<credentialId>): ...`.
- The first proposal with cards on shows one card on 2026-07-28. Its message starts `Stendar asks you to approve: ` and its `decision` field offers `approve` and `reject`.
- That proposal succeeds with `replayed` false, `card` `decided` with outcome `approved_once` and the action `scheduled`, and `next` `null`. The action ends `succeeded` with 4 filled.
- The app session negotiates 2025-06-18, lists `stendar_approval_card_answer` with `ui` `{"resourceUri":"ui://stendar/approval-card","visibility":["app"]}`, and is asked no form. Its proposal succeeds and shows one app card for that action that offers `approve` and `reject`, the resource reads `text/html;profile=mcp-app` with a non-empty page, and the token never appears in the result's text or structured content.
- The app's answer reads `decided` with outcome `approved_once` and the action `scheduled`, with `next` `null`, and the action ends `succeeded` with 4 filled.
- `card-cap set` prints `set`, and `card-cap show` prints `cap` with a `bounded` cap of `2`.
- The capped proposal shows one card on 2025-06-18 whose `decision` field offers only `reject`, and whose message names `` `stendar proposals decide <actionId>` `` with the real action ID. Its result reads `card` `{"kind":"not_decided","reason":"above_cap"}`, the action `awaiting_approval`, and `next` the `human-step` for that decide command with the messaging channel sentence.
- The repeated capped proposal shows one card that offers only `reject`, returns the same action with `replayed` true, and reads `card` `decided` with outcome `rejected` and the action `denied`, with `next` `null`. The action reads `denied` with terminal cause `rejected`.
- `credential card-approvals --off` exits 0 and prints `set` with approvals `off`. The next proposal through the unchanged credential file shows no card, has no `card` field, leaves the action `awaiting_approval`, and reads `next` the `human-step` for its decide command.
- The venue record holds exactly one `submit` request for each approved action, the form approval first.
- The audit log holds four `authority.proposal-decision.decided` records, with `decisionMethod` `secret-knowledge` first and `agent-app-card` for the three card answers.
- `stendar actions show` gives `decisionMethod` `secret-knowledge` for the action rejected at the terminal and `agent-app-card` for the first action approved on a card.
- No session evidence file and no stderr file contains the secret.

Evidence:

- `card-01-enrollment.json`
- `card-02-audit-initial.json`
- `card-03-client-setup.json`
- `card-04-card-approvals-on.json`
- `card-05-approve-plan-session.json`
- `card-06-approve-plan-stderr.log`
- `card-07-approve-session.json`
- `card-08-approve-stderr.log`
- `card-09-approved-final.json`
- `card-10-app-plan-session.json`
- `card-11-app-plan-stderr.log`
- `card-12-app-session.json`
- `card-13-app-stderr.log`
- `card-14-app-approved-final.json`
- `card-15-cap-set.json`
- `card-16-cap-show.json`
- `card-17-capped-plan-session.json`
- `card-18-capped-plan-stderr.log`
- `card-19-capped-approve-session.json`
- `card-20-capped-approve-stderr.log`
- `card-21-capped-reject-session.json`
- `card-22-capped-reject-stderr.log`
- `card-23-rejected-final.json`
- `card-24-card-approvals-off.json`
- `card-25-off-plan-session.json`
- `card-26-off-plan-stderr.log`
- `card-27-off-session.json`
- `card-28-off-stderr.log`
- `card-29-venue-record.json`
- `card-30-audit-decision-methods.json`
- `card-31-audit-final.json`
- `card-32-fresh-plan-session.json`
- `card-33-fresh-plan-stderr.log`
- `card-34-fresh-session.json`
- `card-35-fresh-stderr.log`
- `card-36-terminal-reject.json`
- `card-37-shown-decision-methods.json`

## Gotchas

The client reports itself as `verify-stendar` version `1.0.0`, and the runtime records that name with the decision. The name is self-reported, so this feature proves the card route, not that a human answered. The caution in the financial controls guide says the same to users.

The card's action carries the state at the decision, so the approved card reads `scheduled` even though the action later succeeds.

The app session stands in for the host and its page: it calls the answer tool directly instead of rendering the HTML. The page itself is not driven here.

The approve on the capped card never reaches the runtime. The server refuses it because the card offered only Reject.

The agent cap of 100 sits above every buy here, so the shared cap of 2 is the lower cap that makes the third card reject-only. Unit tests in `apps/local-runtime/tests/redesign/coordination-card-decision.test.ts` prove the case where the agent cap is the lower one, and the end time.

While card approvals are off, the daemon answers a card read with `unknown`, so the server shows no card. The scenario reuses the credential file from the start, which proves that the change took effect without a new credential.

The scenario declares workspace build applicability, so an installed run skips it, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon after `mcp-stdio-slice` and declares no prerequisites.
