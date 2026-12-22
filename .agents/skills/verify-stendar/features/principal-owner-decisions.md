# Owner decisions through an unrestricted association

A credential with an unrestricted owner association can make the owner's decision in the operations that allow it, when its own scopes reach them. The offer lists each such decision before the owner types `yes`, and says when each one asks the owner: clearing the restart hold and resuming after an emergency stop ask each time, and the others ask whenever the change would give any credential more, linked or not. The credential's resume becomes an ask that changes nothing, and the stop lifts only when the owner confirms the ask.

## Sub-features

- `stendar owner associations add --unrestricted` listing `authority.card-approval-cap.set` as a decision that asks only when it gives more authority, and `authority.emergency.resume` as one that asks the owner each time, before the prompt
- The agent setting the card approval cap through `authority.card-approval-cap.set` as the owner's decision, which the owner then sees with `stendar approval-settings card-cap show`
- The agent's `authority.emergency.resume` at its own self scope refused with `OWNER_CONFIRMATION_REQUIRED`, naming an ask, while the stop stays in place
- `stendar owner confirmations list` showing that ask, and `stendar owner confirmations confirm` running the resume once after the owner types `yes`
- A second confirm of the same ask answering `not-waiting`
- The decision recorded under the association, the ask recorded once, and the confirmation recorded under the owner

## How to get to it (user POV)

Run:

```bash
stendar credential issue --kind agent --name decider --scope approvals:set-card-cap --scope emergency:request-resume --output-fd 3
stendar owner associations add --credential <credential-id> --unrestricted
stendar emergency authority --capability stop --scope self:agent:<principal-id>
stendar emergency authority --capability resume --scope self:agent:<principal-id>
stendar emergency stop --scope self:agent:<principal-id>
stendar owner confirmations list
stendar owner confirmations confirm --confirmation <confirmation-id>
```

The agent accepts the offer and calls `authority.card-approval-cap.set` and `authority.emergency.resume` with `stendar invoke`.

## Driving it with the verification helper

After the runner's own setup, the helper issues an agent credential with `approvals:set-card-cap` and `emergency:request-resume` and reads the agent's principal ID. It runs `stendar owner associations add --unrestricted` in a pseudo-terminal, logs in and types `yes`, and the agent accepts with the shown digest. The agent reads the card approval cap and sets it to `unbounded` at that version, which means no cap, as an unset cap does. The owner reads the cap. The owner obtains stop and resume authority at the agent's self scope and stops it there. The agent asks to resume, and the owner lists the emergency stops and the waiting asks. The helper runs `stendar owner confirmations confirm` for the ask in a pseudo-terminal and types `yes`, lists the emergency stops again and confirms the same ask once more. Last, it reads every page of the member's audit.

The feature passes when all of these hold:

- The transcript lists `authority.card-approval-cap.set` with `, and asks you if it gives more authority` and `authority.emergency.resume` with `, and asks you each time` before the prompt.
- The agent accepts, reads the cap, and sets it as `set` with an `unbounded` cap, and the owner's `card-cap show` shows that cap.
- The owner's authority and stop commands exit `0`. The agent's resume is rejected with `OWNER_CONFIRMATION_REQUIRED` and an `oco_` ask, the stop at `self:agent:<principal-id>` is still listed, and the owner's waiting list holds that ask for `authority.emergency.resume`.
- The confirm exits `0` with `confirmed` and an invocation that `succeeded` with result `resumed`, the stop is no longer listed, and a second confirm exits `2` with `not-waiting`.
- The audit holds `identity.owner.association.decided` for the credential, each under the association, one `identity.owner.confirmation.requested` for the credential, and one `identity.owner.confirmation.confirmed` under the owner.

Evidence:

- `80-decisions-offer.json`
- `81-decisions-accept.json`
- `82-decisions-cap-set.json`
- `83-decisions-cap-shown.json`
- `84-decisions-stop.json`
- `85-decisions-agent-resume.json`
- `86-decisions-waiting.json`
- `87-decisions-confirm.json`
- `88-decisions-after-confirm.json`
- `89-decisions-member-audit.json`

## Focused coverage

Focused tests in [owner-confirmations.test.ts](../../../../apps/local-runtime/tests/redesign/owner-confirmations.test.ts) check the ask against a wrong input digest, a decline, a credential with no unrestricted association, card approvals turned on for a linked and an unlinked credential, every contract with an owner decision (the ones that ask confirmed by the owner), and the decisions an offer lists for a credential with every owner-decision scope and with none. A property test there runs random sequences of decisions by two linked credentials, with no answer from the owner, and checks that each one that would give any credential more, or move an effect type between its own setting and the installation-wide one, asks and changes nothing, and that the rest commit exactly. Another runs each decision that can ask against a fact the owner changes while the ask waits and one left alone: the changed one ends as outdated and changes nothing, the other runs once though two answers arrive together. [owner-answers-in-the-changing-write.test.ts](../../../../control/tests/owner-answers-in-the-changing-write.test.ts) checks that a storage failure at each step of the confirming write leaves the ask waiting and changes nothing, and [owner-standing.test.ts](../../../../control/tests/owner-standing.test.ts) checks the standing rule's code against its query on generated times. [owner-association-offers.test.ts](../../../../control/tests/owner-association-offers.test.ts) checks that a change to the listed decisions voids an offer, and that an offer written before decisions were listed still reads and ends when accepted.

## Gotchas

The card approval cap is installation-wide. The helper sets it to `unbounded`, which approves the same as an unset cap, so later scenarios see no change.

Do not inspect SQLite directly as the proof. Use the audit reads, the emergency list and the confirmations list.
