# Emergency stop

Before anyone holds emergency authority, the enrolled human's global stop is refused, and the refusal names the authority command for that capability and scope. An agent with a proposal awaiting approval stops itself. The stop cancels that proposal with the stop as its cause, and the agent's next proposal becomes a durable denied action whose blocker names the stop. The agent cannot resume. The enrolled human obtains resume authority in one CLI session and resumes. The cancelled proposal stays cancelled, and a new proposal routes to the human again. The human then revokes their own resume authority, and a later resume is refused. Last, the human obtains stop authority at `global` and stops globally.

## Sub-features

- Agent self-stop of its own self scope
- Cancellation of the pending proposal with cause `emergency_stop`
- Durable denial of a new proposal with the `EMERGENCY_STOP` blocker
- Human stop and resume refused as `forbidden` before any grant, with the next command on stderr
- Agent resume rejected as unknown
- Human resume authority through one CLI session
- Human resume that names the stop it lifted, and an empty restriction list
- Cancelled work stays cancelled after resume, and new proposals route to the human
- Human revocation of their own resume authority, after which resume is forbidden
- Human stop authority at `global`, a global stop, and the restriction list showing it
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll and issue an agent credential with the financial scopes:

```bash
stendar setup --route global --recovery-codes decline
stendar credential issue --kind agent --name 'Verifier emergency agent' --scope exchange:plan --scope actions:propose --scope actions:read --scope actions:cancel --scope standing-authorizations:read --scope books:read --expires-in 90d --output-fd 3
```

The agent drives `identity.self.read`, `exchange.plan`, `action.propose`, `action.read`, and `authority.emergency.stop` through `stendar describe` and `stendar invoke`. The human uses:

```bash
stendar emergency stop --scope global
stendar emergency resume --scope self:agent:<principal-id>
stendar emergency authority --capability resume --scope self:agent:<principal-id>
stendar emergency resume --scope self:agent:<principal-id>
stendar emergency list
stendar proposals list
stendar emergency revoke-authority --capability resume --scope self:agent:<principal-id>
stendar emergency authority --capability stop --scope global
stendar emergency list
stendar audit read --limit 50 --cursor <nextCursor>
stendar audit verify
```

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage with the base venue configuration. No grant or policy change exists, so the built-in default sends every proposal to the human. Every proposal is a buy of 4 at limit 1.

The helper enrolls, verifies the audit chain, and issues the agent credential. The human runs `stendar emergency stop --scope global` before holding any grant. The helper reads the agent's principal ID. The agent proposes P1, which waits for approval. The agent invokes `authority.emergency.stop` for its self scope `{ kind: 'self', principalKind: 'agent', principalId }` and reads P1. It proposes P2 and reads it. It then guesses `authority.emergency.resume` without describing it, with contract version 1 and digests of 64 `a`, `b`, and `c` characters. The human runs `stendar emergency resume` at `self:agent:<principal-id>` before holding any grant, then requests resume authority at `self:agent:<principal-id>`, resumes that scope, and lists emergency restrictions. The agent reads P1 again and proposes P3, and the human lists proposals. The helper reads the venue record. The human then revokes their resume authority at `self:agent:<principal-id>` and runs the resume again. The helper reads the audit event types. The human then requests stop authority at `global`, stops at `global`, and lists emergency restrictions. Finally the helper verifies the audit chain and runs `stendar audit export`.

The feature passes when:

- The audit chain verifies at the start and at the end.
- The stop and the resume before any grant each print result `forbidden` and exit `2`, and stderr names `stendar emergency authority --capability stop --scope global` and `stendar emergency authority --capability resume --scope self:agent:<principal-id>` in turn.
- P1 was `awaiting_approval`, the stop returned `stopped` with scope key `self:agent:<principal-id>` and `cancelledActionIds` equal to exactly P1, and P1 then reads `cancelled` with terminal cause `emergency_stop`.
- P2 returned `accepted` with state `denied`, terminal cause `emergency_stop`, and blocker `EMERGENCY_STOP` with message `emergency stop at self:agent:<principal-id> is active`, and reading P2 returns the same.
- The guessed resume returns rejection code `OPERATION_UNKNOWN`.
- The authority command printed `emergency-authority-granted` with capability `resume`, the resume printed `resumed` and named the self-stop's restriction ID as the only stop it lifted, the emergency list shows no active restriction, and the audit log holds `authority.emergency.stopped` once and `authority.emergency.resume` once. The export file holds one resume record with the same lifted IDs and count, and the self-stop as the only stop at `self:agent:<principal-id>`.
- P1 still reads `cancelled` with cause `emergency_stop`, P3 returned `awaiting_approval` and appears in the human's proposals list, and the venue record holds no `submit` request.
- The revoke printed `revoked`, the resume after it answered with result `forbidden`, and the audit log holds `authority.emergency.grant.revoke` once.
- The stop authority command printed `emergency-authority-granted` with capability `stop`, the global stop printed `stopped` with scope key `global`, and the emergency list then shows `global` among the active restrictions.

Evidence:

- `emergency-01-enrollment.json`
- `emergency-02-audit-initial.json`
- `emergency-03-credential-issue.json`
- `emergency-04-fresh-owner-stop.json`
- `emergency-05-pending-proposal.json`
- `emergency-06-self-stop.json`
- `emergency-07-cancelled-read.json`
- `emergency-08-denied-proposal.json`
- `emergency-09-agent-resume.json`
- `emergency-10-fresh-owner-resume.json`
- `emergency-11-resume-authority.json`
- `emergency-12-human-resume.json`
- `emergency-13-emergency-list.json`
- `emergency-14-after-resume.json`
- `emergency-15-proposals-list.json`
- `emergency-16-venue-record.json`
- `emergency-17-revoke-authority.json`
- `emergency-18-resume-after-revoke.json`
- `emergency-19-audit-event-types.json`
- `emergency-20-stop-authority.json`
- `emergency-21-global-stop.json`
- `emergency-22-list-after-global-stop.json`
- `emergency-23-audit-final.json`
- `emergency-24-audit-export.json`

## Gotchas

A stop never claims reversal. It cancels work that has not recorded a submission attempt and denies new proposals in its scope. Work the venue may already hold keeps reconciling. This scenario stops before any submission, so it does not prove the reconciling case. The integration race tests own that case.

Resume reopens only future proposals. It never revives work the stop cancelled. A P1 that leaves `cancelled` after resume is a product defect, not a map correction.

The agent resume must fail as `OPERATION_UNKNOWN`. Agents cannot discover the human-only resume operation, so a guessed call is indistinguishable from an unknown one. A successful agent resume is a product gap.

Resume checks the caller's grant before it looks for a stop, so the resume after the revocation answers `forbidden` even though no stop is active. The same order makes the resume before any grant answer `forbidden` while the self-stop is active.

The audit event types are read before the global stop, so the counts above leave it out. The global stop comes last because it denies every later proposal.

The scenario declares workspace build applicability, so an installed run skips it, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon after `standing-authorization` and declares no prerequisites.
