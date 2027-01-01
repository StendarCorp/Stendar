# Deterministic-venue exchange lifecycle

An agent plans and proposes a ten-unit limit buy, the enrolled human approves it, and the deterministic verification venue fills six. The agent requests cancellation and the venue confirms cancellation of four. Books, budget usage, idempotent proposals, and a restart while the venue holds its response then prove that each execution has one submission and one recorded outcome.

## Sub-features

- Rolling budget policy requested and accepted through the human CLI
- Agent plan and proposal awaiting approval
- Human proposal list and approval
- Six-of-ten partial fill and confirmed cancellation of four
- Books orders, fills, fees, and acquisitions
- Usage equal to actual cost, with the cancelled remainder released from the budget
- Venue external record of the submission, the order, and the cancellation
- Idempotent proposal replay and rejection of a reused key
- Restart while the venue holds a submission response, followed by an unavailable lookup
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll, request a policy, and issue an agent credential with the financial scopes:

```bash
stendar setup --route global --recovery-codes decline
stendar policy request --file exchange-policy.json
stendar credential issue --kind agent --name 'Verifier exchange agent' --scope exchange:plan --scope actions:propose --scope actions:read --scope actions:cancel --scope standing-authorizations:read --scope books:read --expires-in 90d --output-fd 3
```

The agent drives `exchange.plan`, `action.propose`, `action.read`, `action.cancel`, and `action.list` through `stendar describe` and `stendar invoke`. The human uses:

```bash
stendar proposals list
stendar proposals decide <action-id> --approve
stendar books orders
stendar books fills
stendar books fees
stendar books acquisitions
stendar audit read --limit 50 --cursor <nextCursor>
stendar audit verify
```

The human approves at a pseudo-terminal through util-linux `script`. It types the passphrase at `Login passphrase: `, presses Enter at each `Press Enter to see more of the proposal, or type no to stop: ` page, and types `yes` at `Approve this proposal? Type yes to continue: `.

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage. The venue account `acct-1` holds 100 USD, and BTC trades against USD at bid 0.99 and ask 1 with a fee of 0.01 per fill and at most four fills per order. The first submission fills 4 at 0.98 and 2 at 1 and stays open. The second submission holds its response for 8 seconds, below the action port timeout `ACTION_PORT_CALL_TIMEOUT_MILLISECONDS` in control, so only the restart can stop the response from arriving.

The helper enrolls, verifies the audit chain, and requests a policy whose default decision is `approval_required`, with one `rolling_budget` rule named `exchange-budget` that denies more than 16 USD of worst-case notional in 24 hours. It issues the agent credential.

The agent plans P1, a buy of 10 at limit 1, and proposes it with a fresh idempotency key. The human lists the proposal and approves it. The helper waits until P1 is `executing` with 6 filled, and the agent requests cancellation. P1 ends `partially_succeeded`. The human reads the four books lists.

The agent plans 10 at 1 and 10.5 at 1. P1 used 5.92 in fills plus 0.02 in fees, so 5.94. A plan of 10 has worst case 10.04 and stays within 16 at 15.98. A plan of 10.5 has worst case 10.54 and exceeds 16 at 16.48. The helper reads the venue record, repeats the P1 proposal with the same key and input, reuses that key with a new request ID for the plan of 10, and lists the agent's actions.

The helper counts `action.outcome.recorded` in the audit log, then the agent proposes P2 with the plan of 10 and the human approves it. The helper reads the venue record every 100 milliseconds until it holds the P2 `submit` request. P2 must still read `executing` with exactly one P2 `submit` request; otherwise the scenario fails with `restart precondition did not hold` and does not retry. The runner restarts its daemon on the same state. The verification venue returns `unavailable` on the first lookup for P2, then `found`. After a restart the daemon records no outcome until time is trusted again. The agent polls `lifecycle.status` until it reports `clock: "trusted"`, for at most the trusted-time stability window, `TRUSTED_TIME_STABILITY_WINDOW_MILLISECONDS` in control, plus 15 seconds. The helper then waits for P2 to reach `succeeded` with the usual action wait. Finally it reads the venue record and the audit event types and verifies the audit chain.

The feature passes when:

- The audit chain verifies at the start and at the end.
- P1 was `awaiting_approval` at proposal, the human decision returned `decided` with `approved_once`, the cancellation returned `requested`, and P1 ends `partially_succeeded` with 6 filled, 4 unfilled, fees 0.02, and the objective not met.
- Books show one order, fills of 4 at 0.98 and 2 at 1, two fees of 0.01, and one acquisition of 6, each with posture `verification_fixture`.
- The plan of 10 expects `approval_required` and the plan of 10.5 expects `deny` naming `exchange-budget`.
- After the flow, the venue record holds one `submit` request for P1, one order filled 6 and `cancelled`, and one cancellation `<P1>:1` `confirmed` for 4.
- The repeated proposal returns P1 with `replayed: true`, the reused key returns `rejected` with `idempotency-mismatch`, and `action.list` returns only P1.
- Before and after restart, the venue records a P2 limit buy of 10 BTC at 1 USD for `acct-1`. The submitted order names `BTC-USD`, sets `timeInForce` to `good_til_cancelled`, and leaves `worstPrice` null.
- P2 has one open submission attempt before restart. After restart, the first lookup for P2 returns `unavailable` and the last returns `found`.
- P2 ends `succeeded` with 10 filled. The resolved attempt has the same ordinal and creation time as the open attempt.
- The audit log holds `action.restart.classified` once and one more `action.outcome.recorded` than the baseline. The venue records one `submit` each for P1 and P2.

Evidence:

- `exchange-01-enrollment.json`
- `exchange-02-audit-initial.json`
- `exchange-03-policy-request.json`
- `exchange-04-credential-issue.json`
- `exchange-05-propose.json`
- `exchange-06-proposals-list.json`
- `exchange-07-decide.json`
- `exchange-08-cancel.json`
- `exchange-09-final-action.json`
- `exchange-10-books.json`
- `exchange-11-follow-up-plans.json`
- `exchange-12-venue-record-flow.json`
- `exchange-13-idempotency.json`
- `exchange-14-restart-precondition.json`
- `exchange-15-after-restart.json`
- `exchange-16-venue-record-restart.json`
- `exchange-17-audit-event-types.json`
- `exchange-18-audit-final.json`

## Gotchas

The venue is a verification fixture, not evidence that any provider works. Paper and live rails, provider protocols and reconciliation, wallet signing, and chain submission remain unproven.

`proposals decide --approve` approves only at a terminal, so the scenario declares `terminal: 'pseudo-terminal'`. Without util-linux `script`, the runner fails the scenario instead of running it.

The scenario declares workspace build applicability, so an installed run skips it, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon after the production group and declares no prerequisites.

A failed restart precondition means the held response arrived before the restart, or the venue recorded a second P2 submission. Treat it as a failure to investigate, not a timing flake. Do not lengthen the delay or retry the check.

Any financial scenario that restarts its daemon must wait for `lifecycle.status` to report trusted time before it expects a recorded outcome or a human login. Without that wait, the restarted action stays `reconciliation_required` past the 30-second action wait. A failure that names the daemon clock means time never became trusted after the restart, not that reconciliation was slow.
