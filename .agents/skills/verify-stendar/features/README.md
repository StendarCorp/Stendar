# Stendar verification feature map

This map lists the user-observable end states that `verify-stendar` proves without a live financial rail.

- [Isolated daemon and doctor](daemon-and-doctor.md)
- [Credential issuance and revocation](credential-revocation.md)
- [Human request decisions](request-decision.md)
- [Unavailable capability families](unavailable-capabilities.md)
- [Local audit integrity](audit-evidence.md)
- [Login passphrase terminal rule](terminal-rule.md)
- [Support bundle](support-bundle.md)
- [Release install and uninstall](release-install.md)
- [AI client setup](mcp-setup.md)
- [Remote agent endpoint](mcp-remote.md)
- [Quick start walkthrough](quick-start.md)
- [Deterministic-venue exchange lifecycle](exchange-lifecycle.md)
- [Telegram messaging channel](messaging-decision.md)
- [Paired phone through a relay](paired-phone.md)
- [Standing authorization consumption](standing-authorization.md)
- [Emergency stop](emergency-stop.md)
- [Proposal decisions](proposal-decision.md)
- [MCP stdio slice](mcp-stdio-slice.md)
- [Connector enrollment and observation](connection-enrollment-observation.md)
- [Coinbase market orders](coinbase-market-order.md)
- [Coinbase exchange lifecycle](coinbase-exchange-lifecycle.md)
- [Approval card](approval-card.md)

The full helper drives the features that apply to the selected build and platform in one isolated run. `daemon-and-doctor`, `credential-revocation`, `request-decision`, `unavailable-capabilities`, `paired-phone`, `audit-evidence`, `terminal-rule`, and `support-bundle` use the production entry, `apps/local-runtime/dist/composition/executable-entry.js`. `paired-phone` also starts a real `stendar-relay` on a loopback port and acts as the phone, because the relay is a separate program and not part of either entry. `release-install`, `mcp-setup`, `mcp-remote`, and `quick-start` also use the production entry and run only on an installed build. `exchange-lifecycle`, `messaging-decision`, `standing-authorization`, `emergency-stop`, `proposal-decision`, `mcp-stdio-slice`, `connection-enrollment-observation`, `coinbase-market-order`, `coinbase-exchange-lifecycle`, and `approval-card` each start the verification entry, `tooling/verification-venue/dist/entrypoint.js`, on fresh state. A source-only check does not count as feature coverage.

## Persistence and release coverage

`daemon-and-doctor` covers fresh setup and restarts on the same build. `release-install` and `quick-start` exercise the selected installed release in fresh homes. Upgrading existing state from one published release to another is outside the verifier's coverage.

Focused tests in [persistence-freeze.test.ts](../../../../apps/local-runtime/tests/redesign/persistence-freeze.test.ts) use fixture state to check row preservation and rollback. Search for these test titles.

- `a state directory at the frozen schema keeps its rows through an appended added-column unit and an appended rebuild of a referenced table`
- `an appended unit that would leave a dangling reference fails activation and commits nothing`

The tests in [doctor-command.test.ts](../../../../interfaces/cli/tests/doctor-command.test.ts) check Doctor's `migration_blocked` report and the guidance that `stendar daemon start` prints when migration history has changed. Search for these test titles.

- `records $reason when $when, and doctor shows the step of its row` with the `migration_blocked` case
- `tells the person which build to run, when to start over, and when to keep the state for support when it finds a changed migration history`
