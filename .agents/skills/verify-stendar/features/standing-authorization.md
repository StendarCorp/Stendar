# Standing authorization consumption

The enrolled human grants an agent a standing authorization in the live smoke's shape. The live smoke is the release QA run on a live rail, and its grant allows 5 per order, 10 in total, two orders, one instrument, and expiry within two hours. A proposal the grant covers executes without a human interrupt and lowers the grant's remaining capacity. Two concurrent proposals that together exceed the remainder yield exactly one execution under the grant, and the other waits for the human. A second request for the same document while the grant stays active creates nothing. After revocation, the next proposal routes to the human.

## Sub-features

- Human standing authorization request, created and decided in one CLI session
- Agent list of its own grants with remaining capacity and active reservations
- Covered proposal scheduled under the grant and executed without a human decision
- Atomic reservation across two concurrent proposals
- Refusal of a second request for the document of an active grant
- Human revocation of a grant
- Proposal routing to the human after revocation
- Venue external record of each submission
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll and issue an agent credential with the financial scopes, including `standing-authorizations:read`:

```bash
stendar setup --route global --recovery-codes decline
stendar credential issue --kind agent --name 'Verifier standing agent' --scope exchange:plan --scope actions:propose --scope actions:read --scope actions:cancel --scope standing-authorizations:read --scope books:read --expires-in 90d --output-fd 3
```

The agent drives `identity.self.read`, `authority.standing-authorization.list`, `exchange.plan`, `action.propose`, and `action.read` through `stendar describe` and `stendar invoke`. The human uses:

```bash
stendar standing-authorizations request --file standing-g1.json
stendar standing-authorizations revoke <grant-id>
stendar proposals list
stendar audit verify
```

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage with the base venue configuration. The venue account `acct-1` holds 100 USD, and BTC trades against USD at bid 0.99 and ask 1 with a fee of 0.01 per fill and at most four fills per order.

The helper enrolls, verifies the audit chain, issues the agent credential, and reads the agent's principal ID. The human requests grant G1 for that agent: buys of `BTC-USD` on `acct-1` with posture `verification_fixture` through binding `verification-venue` revision 1, at most 5 per action, at most 10 and two actions in 24 hours, standalone only, no uncertainty allowance, and expiry one hour after the scenario starts. The agent lists its grants and keeps G1's ID.

Every proposal is a buy of 4 at limit 1. Its worst case is 4 × 1 + 0.01 × 4 = 4.04, within the per-action bound of 5. The venue fills 4 at the ask of 1 in one fill with fee 0.01, so each execution costs 4.01.

The agent plans and proposes the covered action and waits until it is `succeeded`. The human lists proposals, and the agent lists its grants. G1 then has 10 − 4.01 = 5.99 notional and one action left.

The agent plans twice and proposes both plans at once. Together they need 8.08, which exceeds 5.99, and only one action remains. The helper waits until each action is `succeeded` or `awaiting_approval` and tells them apart by state, never by proposal order. The human lists proposals, and the agent lists its grants. G1 then has 1.98 notional and no actions left.

With G1 exhausted but still active, the human requests G1's document again, and the agent lists its grants. The human then requests G2, which differs from G1 only in an expiry one minute later, and the agent lists its grants. The human revokes G2, and the agent lists its grants again. The next proposal can now be covered only by G2, so routing it to the human proves the revocation took effect. The agent plans and proposes it, and the human lists proposals. Finally the helper reads the venue record and verifies the audit chain.

The feature passes when:

- The audit chain verifies at the start and at the end.
- The G1 request printed `standing-authorization-created`, and the agent's first list shows exactly G1, `active`, with remaining notional 10 and count 2.
- The covered proposal returned `scheduled` under `standing_authorization` naming G1 and ended `succeeded`. It never appeared in a human proposals list. G1 then shows remaining notional 5.99 and count 1.
- Exactly one concurrent action ended `succeeded` under G1 and exactly one ended `awaiting_approval` under `human_approval`. The human list includes the waiting action. G1 then shows remaining notional 1.98, count 0, and no active reservation.
- The second request for G1's document printed `same-terms-grant-active` naming exactly G1, and the agent's list after it holds the same grants as before it.
- G2 was listed `active` with remaining notional 10 and count 2, the revoke printed `revoked`, and the next list shows G2 `revoked`. The proposal after revocation returned `awaiting_approval` under `human_approval` and appears in the human list.
- The venue record holds exactly two `submit` requests, correlated to the covered action and to the succeeded concurrent action.

Evidence:

- `standing-01-enrollment.json`
- `standing-02-audit-initial.json`
- `standing-03-credential-issue.json`
- `standing-04-grant-g1.json`
- `standing-05-list-initial.json`
- `standing-06-covered.json`
- `standing-07-list-after-covered.json`
- `standing-08-concurrent.json`
- `standing-09-list-after-concurrent.json`
- `standing-10-twin-refused.json`
- `standing-11-grant-g2.json`
- `standing-12-revoke-g2.json`
- `standing-13-after-revocation.json`
- `standing-14-proposals-list.json`
- `standing-15-venue-record.json`
- `standing-16-audit-final.json`

## Gotchas

The grant uses the live smoke's shape on the venue, so the live smoke rehearses a path this feature proves nightly.

The venue is a verification fixture, not evidence that any provider works. Paper and live rails, provider protocols and reconciliation, wallet signing, and chain submission remain unproven.

The scenario declares workspace build applicability, so an installed run skips it, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon after `exchange-lifecycle` and declares no prerequisites.

The feature does not race revocation, emergency stop, or cancellation against a standing commitment. The root integration tests prove those races through the real daemon.
