# Agent credentials with an unrestricted owner association

The owner can offer one agent credential an unrestricted association. The owner reads every owner-view operation the credential could use and types `yes` at a terminal. The offer lasts ten minutes and grants nothing until the agent credential accepts it, quoting the digest of the exact terms. Once accepted, the credential reads the owner's view in every operation its own scopes reach. It still makes no owner decision, so it never grants.

## Sub-features

- `stendar owner associations add --unrestricted` showing the agent name, both IDs, the issue date, the scopes, both expiries, every owner-view operation the credential could use and the same-computer confirmation before the prompt
- The agent reading its pending offer through `identity.owner.association.offer.inspect`, while it still reads only its own records and the owner lists no association for it
- Finding an offer without the answer that created it, in both outcomes: `stendar owner associations offers list --credential` shows it while it waits, and once accepted it is gone from there and `stendar owner associations list` shows the unrestricted association for that credential
- `identity.owner.association.offer.accept` refusing other terms and leaving the offer pending
- `identity.owner.association.offer.accept` with the shown digest, after which the credential's `audit.read` shows the member's enrollment
- The offer recorded under the owner, the acceptance under the agent, the association under the owner, and each read for the owner under the association

## How to get to it (user POV)

Run:

```bash
stendar credential issue --kind agent --name reader --scope audit:read --output-fd 3
stendar owner associations add --credential <credential-id> --unrestricted
stendar owner associations offers list --credential <credential-id>
stendar owner associations offers show --offer <offer-id>
stendar owner associations offers withdraw --offer <offer-id>
```

The agent accepts with the `stendar_owner_association_accept` MCP tool, or with `stendar invoke identity.owner.association.offer.accept`.

## Driving it with the verification helper

After the runner's own setup, the helper issues a seven-day agent credential with only `audit:read`. It looks up the credential ID with `stendar credential list` to get the principal ID and dates. It requests an association that ends 30 days after issuance. It runs `stendar owner associations add --unrestricted --expires <time>` in a pseudo-terminal, logs in and types `yes`. With the agent credential it inspects the offer and reads the audit, and the owner lists the associations and the offers that wait for that credential. The agent then accepts with a wrong digest and accepts with the shown digest. The owner lists the offers for that credential and the associations again, and the agent reads the audit again. Last, the helper reads every page of the member's audit.

The feature passes when all of these hold:

- Before the first prompt, the transcript shows the heading, the registered name, both IDs, the issue date, the scope and both expiries. It lists only `audit.read` and discloses same-computer confirmation. The pending offer matches the issued credential, the requested expiry and that one operation.
- Before acceptance the agent inspects the same pending offer that the owner lists for the credential. Both views show the original ID, digest, owner, authority epoch and confirmation method. Each matches the issued credential, the requested expiry and only `audit.read`. The agent reads only records that name it. The owner lists no association for the credential.
- The acceptance with a wrong digest is refused as `terms-digest-mismatch` and is not retryable.
- After acceptance the owner lists no waiting offers for the credential and one active, unrestricted association for the same agent and credential. The association has the accepted ID, the requested end date, the effective scope `audit:read` and only `audit.read` in `sharedAccess`. Its effective expiry is the earlier credential expiry. The credential's read includes the member's `identity.human.enrolled` record.
- The audit holds one owner, one `identity.owner.association.offer.created` under the owner, one `identity.owner.association.offer.accepted` under the principal that the inventory names for that credential, one `identity.owner.association.created` under the owner, and every `identity.owner.association.used` under the association.

Evidence:

- `70-unrestricted-issue.json`
- `70-unrestricted-inventory.json`
- `71-unrestricted-offer.json`
- `72-unrestricted-inspect.json`
- `73-unrestricted-read-before.json`
- `74-unrestricted-list-before.json`
- `74-unrestricted-offers-waiting.json`
- `75-unrestricted-wrong-digest.json`
- `76-unrestricted-accept.json`
- `76-unrestricted-offers-after-accept.json`
- `76-unrestricted-list-after-accept.json`
- `77-unrestricted-read-after.json`
- `78-unrestricted-member-audit.json`

## Focused coverage

Focused tests in [owner-association-offers.test.ts](../../../../control/tests/owner-association-offers.test.ts) check the offer terms, the ten-minute lifetime, withdrawal, the refusals, the offers that a change to the owner, the credential or the shown operations voids, the offer that a limited association of the same credential ends, the kept table, each scope limit on its own, that a repeated acceptance returns the first one only while its association is active, and the owner's list of waiting offers, which fills a page past expired offers.

The acceptance test compares the owner, passphrase authenticator, recovery set and all eight recovery code records before and after the offer.

## Gotchas

`stendar owner associations add --unrestricted` needs a login from the last two minutes and a terminal. With `--no-expiry` it first asks you to type `no expiry`.

Do not inspect SQLite directly as the proof. Use the audit reads and the association list.
