# Agent credentials that read the owner's view

The owner can associate one agent credential with themselves. The credential then reads the owner's view of audit records and actions, within the association's scopes and until its expiry. A limited association never makes an owner decision, so it never grants. Revoking the association returns the credential to its own view at once.

## Sub-features

- `stendar owner associations add` for an agent credential, within its own scopes
- The associated credential's `audit.read` showing records that aren't its own, such as the member's enrollment
- An unrelated credential with the same scope reading only its own records
- `stendar owner associations revoke`, after which the credential reads only its own records again
- Each read for the owner recorded as `identity.owner.association.used`, with the association as the actor and no member or agent named
- A new credential issued after the associated one is revoked reading only its own records, and the owner still listing the revoked association after a restart

## How to get to it (user POV)

Run:

```bash
stendar credential issue --kind agent --name reader --scope audit:read --output-fd 3
stendar owner associations add --credential <credential-id> --scopes audit:read --expires <time>
stendar owner associations list
stendar owner associations revoke --association <association-id>
stendar audit read
```

## Driving it with the verification helper

After the runner's own setup, the helper issues two agent credentials with `audit:read`. It associates the first with the owner and reads the audit with each credential through `stendar invoke audit.read`. It revokes the association and reads again with the first. It reads every page of the member's audit. It then revokes the first credential, issues a new one with the same name, reads with it, restarts the daemon and lists the associations.

The feature passes when all of these hold:

- The associated credential's read includes the member's `identity.human.enrolled` record, and the association lists `audit.read` as shared access.
- The unrelated credential's read holds only records that name it.
- After the revocation, the associated credential's read holds only records that name it.
- Every `identity.owner.association.used` record names the association as the actor and only the associated credential as the subject.
- The new credential's read holds only records that name it, and after the restart the list shows the one association, revoked.

Evidence:

- `50-association-issue-associated.json`
- `51-association-issue-unrelated.json`
- `52-association-add.json`
- `53-association-associated-read.json`
- `54-association-unrelated-read.json`
- `55-association-revoke.json`
- `56-association-revoked-read.json`
- `57-association-member-audit.json`
- `58-association-rotated-issue.json`
- `59-association-rotated-read.json`
- `60-association-list-after-restart.json`

## Focused coverage

Focused tests in [owner-credential-associations.test.ts](../../../../control/tests/owner-credential-associations.test.ts) check the narrow-only table, the refusals, expiry and revocation. [owner-view-dispatch.test.ts](../../../../control/tests/owner-view-dispatch.test.ts) checks that only the dispatcher sets the owner view and that a failed check refuses the read.

## Gotchas

`stendar owner associations add` needs a login from the last two minutes. The CLI logs in for each command, so run it on its own, not after a long wait in the same session.

Do not inspect SQLite directly as the proof. Use the audit reads and the association list.
