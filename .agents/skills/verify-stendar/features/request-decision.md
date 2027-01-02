# Human request decisions

An agent can create a control-change request to widen its own scopes. It cannot decide that request. The enrolled human accepts or rejects it, wait observes the version change, and only an accepted decision grants the new scope.

## Sub-features

- Control-change request creation
- Human request list of the pending request
- Agent decision rejected as unknown
- Human accept
- Wait observes the accepted version change
- Accepted `audit:verify` scope works
- Human reject
- Rejected scope change leaves prior scope intact
- Human receipt reads for issued, pending, and rejected requests

## How to get to it (user POV)

Issue an `audit:read` agent credential, then:

```bash
stendar invoke authority.control-change.create ...
stendar requests list
stendar requests receipt <id>
stendar wait authority.control-change-request:<id> --after <version> --for 5s
stendar requests decide <id> --accept
stendar requests decide <id> --reject
```

## Driving it with the verification helper

The helper issues a second agent credential scoped to `audit:read`. That credential creates a request to add `audit:verify`. The human CLI lists the pending request. The agent invoke of `authority.decision.accept` returns `OPERATION_UNKNOWN` before and after the human decision. The helper starts `stendar wait` on the request record, then the human accepts at a pseudo-terminal: it types the login passphrase and then `yes` after the CLI names the requesting agent and shows the proposed credential scopes. After the accepted wait, the credential can invoke `audit.verify`. A second request tries to drop back to `audit:read` only; the human rejects it, and `audit.verify` still works.

The feature passes when the pending request appears in the human list, both agent decisions are unknown, the accept transcript shows the `Proposed credential scopes` header and every requested scope before the accept prompt, the accept transcript shows `Requested by: agent "Verifier scope requester"` and the `Requester ID:` row with the request's requester ID before the accept prompt, the accept exits `0`, the accepted wait reports `record-changed` with an advanced version, the request reaches `accepted`, the added scope verifies the audit chain, the reject prints `decided`, the rejected wait reports `record-changed` with an advanced version, the rejected request reaches `rejected`, and the prior accepted scope still works.

The helper reads the generated credential's request with `stendar requests receipt`. The receipt must say `issued` and name the exact credential ID returned by `stendar credential issue`. The helper reads the second scope request before and after rejection. Its receipt must say `pending` before rejection and `not-issued` with state `rejected` afterward. The helper checks stdout and stderr for secret material and retains only the checked receipt fields, fixture IDs, and exit status.

Evidence:

- `40-request-create-accepted.json`
- `41-request-list-pending.json`
- `42-agent-decide-before.json`
- `43-human-accept.json`
- `44-request-wait-accepted.json`
- `45-request-read-accepted.json`
- `46-agent-decide-after.json`
- `47-scope-verify-accepted.json`
- `48-request-create-rejected.json`
- `49-human-reject.json`
- `50-request-wait-rejected.json`
- `51-request-read-rejected.json`
- `52-scope-verify-after-rejection.json`
- `53-request-receipt-issued.json`
- `54-request-receipt-pending.json`
- `55-request-receipt-not-issued.json`

## Gotchas

`requests decide --accept` of a credential scope change confirms only at a terminal, so the scenario declares `terminal: 'pseudo-terminal'`. Without util-linux `script`, the runner fails the scenario instead of running it. `--reject` asks for no confirmation, so it runs without a terminal when `--automation` lets the login passphrase come from stdin or a descriptor.

This feature proves authority over credential scope changes. It does not prove desktop approval dialogs or human-presence checks.

The agent decision path must fail as `OPERATION_UNKNOWN`. A successful agent decide is a product gap, not a map correction.
