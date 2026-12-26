# Stendar verification feature map

This map lists the user-observable end states that `verify-stendar` proves without a live financial rail.

- [Isolated daemon and doctor](daemon-and-doctor.md)
- [Credential issuance and revocation](credential-revocation.md)
- [Installation owner at setup](principal-owner-enrollment.md)
- [Installation owner after an upgrade](principal-owner-upgrade.md)
- [Agent credentials that read the owner's view](principal-owner-association.md)
- [Agent credentials with an unrestricted owner association](principal-owner-unrestricted.md)
- [Owner decisions through an unrestricted association](principal-owner-decisions.md)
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

The full helper runs the scenarios for the selected build and platform in isolation. The [scenario guide](../SKILL.md#drive) lists which daemon each scenario runs and how to prepare the [fake Coinbase exchange](../SKILL.md#scenarios-against-a-fake-coinbase-exchange). The paired phone scenario also starts a separate relay on a loopback port. A source-only check does not count as feature coverage.

## Persistence and release coverage

`daemon-and-doctor` covers fresh setup and restarts on the same build. `release-install` and `quick-start` exercise the selected installed release in fresh homes. Upgrading existing state from one published release to another is outside the verifier's coverage. The one exception is `principal-owner-upgrade`, which runs in its own installation and seeds the state from before the installation owner units through the runner's fixture-state hook, as its feature file describes.

Focused tests in [persistence-freeze.test.ts](../../../../apps/local-runtime/tests/redesign/persistence-freeze.test.ts) use fixture state to check row preservation and rollback. Search for these test titles.

- `a state directory at the frozen schema keeps its rows through an appended added-column unit and an appended rebuild of a referenced table`
- `an appended unit that would leave a dangling reference fails activation and commits nothing`

The tests in [doctor-command.test.ts](../../../../interfaces/cli/tests/doctor-command.test.ts) check Doctor's `migration_blocked` report and the guidance that `stendar daemon start` prints when migration history has changed. Search for these test titles.

- `records $reason when $when, and doctor shows the step of its row` with the `migration_blocked` case
- `tells the person which build to run, when to start over, and when to keep the state for support when it finds a changed migration history`

## Call record and diagnostics cleanup

The daemon keeps a local call record without request inputs. The following focused tests cover this behavior. The workspace and installed end-state runs do not check the call record itself.

- [Call record tests](../../../../apps/local-runtime/tests/redesign/call-record.test.ts) check that an answered call is recorded without its input and that crossing the size cap moves the active record to the previous file and starts a new one.
- [Listener tests](../../../../apps/local-runtime/tests/redesign/client-protocol-listener-call-record.test.ts) check which outcomes and refusals are recorded and what the record excludes.
- [Writer tests](../../../../apps/local-runtime/tests/redesign/call-record-writer.test.ts) check batching, bounded waits, and write failures.
- [Diagnostics command tests](../../../../interfaces/cli/tests/diagnostics-commands.test.ts) check that `stendar diagnostics clear` removes the current and previous call record files.

The diagnostics suite also checks that a diagnostic reference no longer resolves after clearing. The [daemon log tests](../../../../interfaces/cli/tests/daemon-log.test.ts) check that clearing empties the active daemon log in place, deletes its previous file, and leaves the daemon running.

The [support bundle](support-bundle.md) excludes the call record by design. Its verification scenario does not assert that exclusion.
