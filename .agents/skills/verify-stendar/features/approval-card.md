# Approval card

An agent whose credential holds `actions:approve-on-card` proposes through `stendar_plan_propose` in an app that declared form elicitation. A proposal that waits for the human asks on an approval card in the app before the tool returns. The human approves one proposal on the card, which then executes once on the venue. An app that declares MCP Apps instead gets the card as an MCP App, and an Approve from that app executes a second proposal once. The human then sets a card approval cap below the next trade. The card for that trade offers only Reject and names `stendar proposals decide`, an Approve sent anyway decides nothing, and a Reject on the card shown again denies the action.

## Sub-features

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
- Three `authority.proposal-decision.decided` audit events
- No credential secret in any session or stderr file
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll and issue an agent credential with the financial scopes and the card scope:

```bash
stendar setup --route global --recovery-codes decline
stendar credential issue --kind agent --name 'Verifier card agent' --scope exchange:plan --scope actions:propose --scope actions:read --scope actions:cancel --scope standing-authorizations:read --scope books:read --scope actions:approve-on-card --expires-in 90d --output-fd 3
```

`stendar mcp setup` grants the same card scope by default to a watched client, and never to an unattended one. Write the secret to `<config directory>/agent-credentials/verifier-card.credential` as in [MCP stdio slice](mcp-stdio-slice.md), and connect an MCP client that declares `elicitation.form`, or one that declares the `io.modelcontextprotocol/ui` extension with `text/html;profile=mcp-app`. The human sets and reads the cap with:

```bash
stendar approval-settings card-cap set --max 2
stendar approval-settings card-cap show
```

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage with the base venue configuration. No grant or policy change exists, so the built-in default sends every proposal to the human. Every proposal is a 4 BTC buy at 1 USD on binding `verification-venue`.

The helper enrolls, verifies the audit chain, issues the agent credential, and writes it to the owner-only credential file. It drives the built server over stdio with the MCP SDK client. A session that answers a form card declares `elicitation.form` and answers every card it is shown with the same reply. The app session declares only the MCP Apps extension. It acts as the host: for each result whose `_meta` holds `stendar/approval-card`, it reads `ui://stendar/approval-card` and calls `stendar_approval_card_answer` with the card's token, action ID, digests, and `approve`. Its evidence keeps the card without the token and records whether the token appeared in the result's text or structured content.

1. A 2026-07-28 session plans the buy with `stendar_exchange_plan`.
2. A 2026-07-28 session proposes that plan with idempotency key `card-approve-01` and answers the card with `approve`.
3. The helper waits through `stendar invoke action.read` until the action succeeds.
4. A 2025-06-18 session plans the buy again.
5. A 2025-06-18 app session proposes that plan with idempotency key `card-app-approve-01` and answers the app card with `approve`.
6. The helper waits until that action succeeds.
7. The human runs `stendar approval-settings card-cap set --max 2`, then `stendar approval-settings card-cap show`.
8. A 2025-06-18 session plans the buy again.
9. A 2025-06-18 session proposes that plan with idempotency key `card-capped-01` and answers the card with `approve`.
10. A 2025-06-18 session repeats that proposal with the same key and answers the card with `reject`.

The helper reads the rejected action, the venue record, and the audit event types, scans every session and stderr file for the secret, and verifies the audit chain.

The feature passes when:

- The audit chain verifies at the start and at the end.
- The first proposal shows one card on 2026-07-28. Its message starts `Stendar asks you to approve: ` and its `decision` field offers `approve` and `reject`.
- The first proposal succeeds with `replayed` false, `card` `decided` with outcome `approved_once` and the action `scheduled`, and `next` `null`. The action ends `succeeded` with 4 filled.
- The app session negotiates 2025-06-18, lists `stendar_approval_card_answer` with `ui` `{"resourceUri":"ui://stendar/approval-card","visibility":["app"]}`, and is asked no form. Its proposal succeeds and shows one app card for that action that offers `approve` and `reject`, the resource reads `text/html;profile=mcp-app` with a non-empty page, and the token never appears in the result's text or structured content.
- The app's answer reads `decided` with outcome `approved_once` and the action `scheduled`, with `next` `null`, and the action ends `succeeded` with 4 filled.
- `card-cap set` prints `set`, and `card-cap show` prints `cap` with a `bounded` cap of `2`.
- The capped proposal shows one card on 2025-06-18 whose `decision` field offers only `reject`, and whose message names `` `stendar proposals decide <actionId>` `` with the real action ID. Its result reads `card` `{"kind":"not_decided","reason":"above_cap"}`, the action `awaiting_approval`, and `next` the `human-step` for that decide command with the messaging channel sentence.
- The repeated capped proposal shows one card that offers only `reject`, returns the same action with `replayed` true, and reads `card` `decided` with outcome `rejected` and the action `denied`, with `next` `null`. The action reads `denied` with terminal cause `rejected`.
- The venue record holds exactly one `submit` request for each approved action, the form approval first.
- The audit log holds `authority.proposal-decision.decided` three times.
- No session evidence file and no stderr file contains the secret.

Evidence:

- `card-01-enrollment.json`
- `card-02-audit-initial.json`
- `card-03-credential-issue.json`
- `card-04-approve-plan-session.json`
- `card-05-approve-plan-stderr.log`
- `card-06-approve-session.json`
- `card-07-approve-stderr.log`
- `card-08-approved-final.json`
- `card-09-app-plan-session.json`
- `card-10-app-plan-stderr.log`
- `card-11-app-session.json`
- `card-12-app-stderr.log`
- `card-13-app-approved-final.json`
- `card-14-cap-set.json`
- `card-15-cap-show.json`
- `card-16-capped-plan-session.json`
- `card-17-capped-plan-stderr.log`
- `card-18-capped-approve-session.json`
- `card-19-capped-approve-stderr.log`
- `card-20-capped-reject-session.json`
- `card-21-capped-reject-stderr.log`
- `card-22-rejected-final.json`
- `card-23-venue-record.json`
- `card-24-audit-event-types.json`
- `card-25-audit-final.json`

## Gotchas

The client reports itself as `verify-stendar` version `1.0.0`, and the runtime records that name with the decision. The name is self-reported, so this feature proves the card route, not that a human answered. The caution in the financial controls guide says the same to users.

The card's action carries the state at the decision, so the approved card reads `scheduled` even though the action later succeeds.

The app session stands in for the host and its page: it calls the answer tool directly instead of rendering the HTML. The page itself is not driven here.

The approve on the capped card never reaches the runtime. The server refuses it because the card offered only Reject.

The scenario declares workspace build applicability, so an installed run skips it, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon after `mcp-stdio-slice` and declares no prerequisites.
