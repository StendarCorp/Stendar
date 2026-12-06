# Proposal decisions

A financial proposal that requires approval waits for the enrolled human. The agent cannot begin or decide the decision. The agent's wait on the action record observes the human's decision. The human approves one proposal, which then executes once on the venue, and rejects another, which never reaches the venue. Then one `proposals review` run, after one login, approves a third proposal and rejects a fourth, each with its own answer.

## Sub-features

- Proposal awaiting approval under `human_approval` coverage
- Human proposals list of the pending proposal
- Agent decision begin and decide rejected as unknown, before and after the human decision
- Wait on the action record observes the decision
- Human approval and one venue submission
- Human rejection with terminal cause `rejected`
- One review run that decides two proposals with two answers
- Audit chain verification at start and end

## How to get to it (user POV)

Enroll and issue an agent credential with the financial scopes:

```bash
stendar setup --route global --recovery-codes decline
stendar credential issue --kind agent --name 'Verifier proposal agent' --scope exchange:plan --scope actions:propose --scope actions:read --scope actions:cancel --scope standing-authorizations:read --scope books:read --expires-in 90d --output-fd 3
```

The agent drives `exchange.plan`, `action.propose`, and `action.read` through `stendar describe` and `stendar invoke`, and waits with:

```bash
stendar wait action:<action-id> --after <version> --for 15s
```

The human uses:

```bash
stendar proposals list
stendar proposals decide <action-id> --approve
stendar proposals decide <action-id> --reject
stendar proposals review
stendar audit read --limit 50 --cursor <nextCursor>
stendar audit verify
```

The human approves at a pseudo-terminal through util-linux `script`. It types the passphrase at `Login passphrase: `, presses Enter at each `Press Enter to see more of the proposal, or type no to stop: ` page, and types `yes` at `Approve this proposal? Type yes to continue: `. The rejection needs no terminal. The review runs at the same kind of terminal. After one passphrase, it types `yes` at the first `Type yes to approve, reject to reject, changes to request changes, or press Enter to skip: ` prompt and `reject` at the second.

## Driving it with the verification helper

The scenario launches the built verification entrypoint on a fresh verification lineage with the base venue configuration. No grant or policy change exists, so the built-in default sends every proposal to the human. Every proposal is a buy of 4 at limit 1.

The helper enrolls, verifies the audit chain, and issues the agent credential. The agent proposes P1, and the human lists proposals. The agent reads P1, then guesses `authority.proposal-decision.begin` and `authority.proposal-decision.approve` without describing them, with contract version 1 and digests of 64 `a`, `b`, and `c` characters. The guessed decide carries P1's version and plan digest from that read. The helper starts the agent's wait on the durable `action` record from the propose output, after the propose output's version. It does not await the wait before the human approves P1. After the wait returns, the agent reads P1 and guesses decide again with P1's current version, then waits until P1 is `succeeded`. The agent proposes P2, the human rejects it, and the agent reads P2. The agent then proposes P3 and P4, and the human runs `proposals review` once, answering `yes` for P3, the older, and `reject` for P4. The agent waits until P3 is `succeeded` and reads P4. Finally the helper reads the venue record and the audit event types and verifies the audit chain.

The feature passes when:

- The audit chain verifies at the start and at the end.
- P1 returned `awaiting_approval` with coverage kind `human_approval` and appears in the human's list before any decision.
- The guessed begin and decide before the decision and the guessed decide after it all return rejection code `OPERATION_UNKNOWN`.
- The wait returns `record-changed` with a version greater than the propose output's version.
- The approval printed `decided`, and P1 ends `succeeded` with 4 filled and one `submission` attempt.
- The rejection printed `decided`, and P2 reads `denied` with terminal cause `rejected`.
- The review printed `reviewed` and decided P3 as `approved_once` and P4 as `rejected`, in that order. P3 ends `succeeded` with 4 filled, P4 reads `denied` with terminal cause `rejected`, and the audit log holds `authority.proposal-decision.decided` four times.
- The venue record holds exactly two `submit` requests, one for P1 and then one for P3.

Evidence:

- `proposal-01-enrollment.json`
- `proposal-02-audit-initial.json`
- `proposal-03-credential-issue.json`
- `proposal-04-propose.json`
- `proposal-05-proposals-list.json`
- `proposal-06-agent-decide-before.json`
- `proposal-07-human-approve.json`
- `proposal-08-wait.json`
- `proposal-09-agent-decide-after.json`
- `proposal-10-approved-final.json`
- `proposal-11-human-reject.json`
- `proposal-12-rejected-final.json`
- `proposal-13-human-review.json`
- `proposal-14-reviewed-approved-final.json`
- `proposal-15-reviewed-rejected-final.json`
- `proposal-16-venue-record.json`
- `proposal-17-audit-event-types.json`
- `proposal-18-audit-final.json`

## Gotchas

The agent decision path must fail as `OPERATION_UNKNOWN`. A successful agent decision is a product gap, not a map correction. The M2 `request-decision` feature applies the same rule to control-change requests.

This feature proves the authenticated CLI decision only. Desktop and helper decision surfaces remain unproven.

The venue is a verification fixture, not evidence that any provider works.

`proposals decide --approve` and `proposals review` decide only at a terminal, so the scenario declares `terminal: 'pseudo-terminal'`. Without util-linux `script`, the runner fails the scenario instead of running it.

The scenario declares workspace build applicability, so an installed run skips it, as [Drive](../SKILL.md#drive) explains. It runs on its own daemon after `emergency-stop` and declares no prerequisites.
